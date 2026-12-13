import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ACTIONS, ACTION_CHANNELS, expandAct, type LimbInfo } from './acting.js';
import { characterParts, clone, evaluateFrame, execute, validateProject, commitStory } from './engine.js';
import type { Project, Session, ExecResult } from './types.js';
import { scenesSchema, propsSchema, cueSchema, cuePatch, checkStage, bakeStage, inspectProp, type StageIndex } from './stage.js';

const id = z.string().trim().min(1).max(80);
const time = z.number().int().min(0).max(1000000);
const range = z.tuple([time,time]);
const coord = z.number().min(-100000).max(100000);
const params = z.strictObject({
  dx: coord.optional(), height: coord.nonnegative().optional(), intensity: z.number().min(0).max(3).optional(),
  step: z.number().int().min(1).max(24).optional(), period: z.number().positive().optional(),
  direction: z.enum(['left','right']).optional(), distance: coord.optional(), reset: z.boolean().optional(),
  expression: z.enum(['neutral','happy','angry','surprised','scared']).optional(), syllables: z.string().max(256).optional()
});
const eventSchema = z.strictObject({id, actor:id, action:z.enum(ACTIONS), range, params:params.optional(), locked:z.boolean().optional()});
export const storySchema = z.strictObject({
  schemaVersion:z.literal(1), fps:z.number().positive(), durationFrames:time.positive(),
  scenes:scenesSchema.optional(),props:propsSchema.optional(),
  shots:z.array(z.strictObject({id, range, camera:z.enum(['wide','medium','close','extremeClose','custom']),
    x:coord.optional(), y:coord.optional(), zoom:z.number().positive().max(10).optional(), note:z.string().max(500).optional(),
    scene:id.optional(),cues:z.array(cueSchema).max(100).optional(),events:z.array(eventSchema).max(100)})).min(1).max(100)
});
export const patchSchema = z.array(z.union([z.strictObject({event:id,set:z.strictObject({range:range.optional(),params:params.optional()})}),z.strictObject({cue:id,set:cuePatch})])).min(1).max(100);
export type StorySpec = z.infer<typeof storySchema>;
type Event = z.infer<typeof eventSchema>;
interface ShotIndex {
  id:string; input:string; commands:number;
  events:{id:string;actor:string;range:[number,number];commands:number;frames:number[]}[];
}
interface BakeIndex {compiler:string; baseline:string; shots:ShotIndex[];stage?:StageIndex}
export interface StoryState {spec:StorySpec; base:Omit<Project,'story'>; outputHash:string; expanded:number; index?:BakeIndex}
const hash = (x:unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
function fingerprint({version,story,...data}:Project) {return hash(data);}
function reject(code:string,message:string):never {throw Object.assign(new Error(message),{code});}
function check(spec:StorySpec,p:Project) {
  const issues:{path:string;message:string}[]=[];
  const add=(path:string,message:string)=>issues.push({path,message});
  if(spec.fps!==p.fps) add('/fps','帧率与工程不一致');
  if(spec.durationFrames!==p.durationFrames) add('/durationFrames','总长与工程不一致');
  const ids=new Set<string>();
  const unique=(key:string,path:string)=>{if(ids.has(key)) add(path+'/id','重复 ID: '+key); ids.add(key);};
  const roots=new Set(p.layers.flatMap(l=>l.frames.flatMap(f=>(f.elements??[]).filter(e=>e.role==='root'&&!l.locked).map(e=>e.id))));
  let cursor=0, frames=0, count=0;
  spec.shots.forEach((s,i)=>{
    const path='/shots/'+i; unique(s.id,path);
    const [a,b]=s.range;
    if(a!==cursor) add(path+'/range',a<cursor?'镜头重叠或乱序':'镜头间有空隙');
    if(b-a<2||b>spec.durationFrames) add(path+'/range','镜头至少两帧且不能超出工程');
    cursor=b;
    s.events.forEach((e,j)=>{
      const loc=path+'/events/'+j; unique(e.id,loc);
      const [u,v]=e.range; frames+=Math.max(0,v-u); count++;
      if(u<a||v>b||v-u<(e.params?.reset===false?3:4)) add(loc+'/range','事件必须在本镜头内，默认至少四帧（含复位），关闭复位至少三帧');
      if(!roots.has(e.actor)) add(loc+'/actor','角色根节点缺失或所在图层已锁定');
      for(const other of s.events.slice(0,j)) {
        if(other.actor===e.actor&&other.range[0]<v&&u<other.range[1]&&ACTION_CHANNELS[e.action].some(c=>ACTION_CHANNELS[other.action].includes(c)))
          add(loc+'/range','与 '+other.id+' 的表演通道冲突');
      }
    });
  });
  if(cursor!==spec.durationFrames) add('/shots','镜头未覆盖全片');
  if(count>200||frames>3000) add('/shots','单次最多 200 个事件、累计 3000 动作帧');
  checkStage(spec,p,ids,add);
  return issues;
}

// The document contains complete layer snapshots. Reuse those, not command arrays:
// replaying a cached walk would still run hundreds of expensive pose operations.
const compiler='story-3';
function boundary(p:Project, start:number) {
  // At this point all future keys are from the immutable baseline. The last
  // previous keys (including their times and easing) determine interpolation.
  const layers=p.layers.map(l=>[l.id,l.frames.filter(f=>f.type==='keyframe'&&f.index<start).at(-1)]);
  const mesh=Object.entries(p.meshKeys??{}).sort(([a],[b])=>a.localeCompare(b))
    .map(([id,keys])=>[id,keys.filter(k=>k.frame<start).at(-1)]);
  return hash([layers,mesh]);
}

function reuseTracks(p:Project, previous:Project, start:number,end:number) {
  const inside=(n:number)=>n>=start&&n<end;
  for(const [i,l] of p.layers.entries()) {
    const frames=previous.layers[i].frames.filter(f=>inside(f.index));
    l.frames=[...l.frames.filter(f=>!inside(f.index)),...clone(frames)].sort((a,b)=>a.index-b.index);
  }
  for(const [id,keys] of Object.entries(previous.meshKeys??{})) {
    const saved=keys.filter(k=>inside(k.frame));
    if(!saved.length) continue;
    const curves=p.meshKeys??={};
    curves[id]=[...(curves[id]??[]).filter(k=>!inside(k.frame)),...clone(saved)].sort((a,b)=>a.frame-b.frame);
  }
}

// A changed key can affect frames before AND after it via interpolation, even
// across a cut. Return conservative invalidation windows, not pixel claims.
function dirtyRanges(old:Project,next:Project) {
  const ranges:[number,number][]=[];
  function diff(a:Map<number,unknown>,b:Map<number,unknown>){
    const times=[...new Set([...a.keys(),...b.keys()])].sort((x,y)=>x-y);
    for(const [i,t] of times.entries()){
      if(a.has(t)&&b.has(t)&&hash(a.get(t))===hash(b.get(t))) continue;
      ranges.push([i?times[i-1]+1:0, times[i+1]??next.durationFrames]);
    }
  }
  const frames=(p:Project,i:number)=>new Map(p.layers[i].frames.filter(f=>f.type==='keyframe').map(f=>[f.index,f]));
  for(let i=0;i<next.layers.length;i++) diff(frames(old,i),frames(next,i));
  const curves=(p:Project,id:string)=>new Map((p.meshKeys?.[id]??[]).map(k=>[k.frame,k]));
  for(const id of new Set([...Object.keys(old.meshKeys??{}),...Object.keys(next.meshKeys??{})])) diff(curves(old,id),curves(next,id));
  const result:[number,number][]=[];
  for(const [a,b] of ranges.sort((x,y)=>x[0]-y[0])){
    const last=result.at(-1);
    if(last&&a<=last[1]) last[1]=Math.max(last[1],b);
    else result.push([a,b]);
  }
  return result;
}

// Compile on a detached document. Only the final pointer swap touches the live session.
function bake(source:Project,spec:StorySpec,previous?:Project) {
  const p=clone(source);
  const index:BakeIndex={compiler,baseline:hash(source),shots:[]};
  const prior=previous?.story?.index;
  const compatible=prior?.compiler===compiler&&prior.baseline===index.baseline;
  const rebuilt:string[]=[],reused:string[]=[];
  let skipped=0;
  const temp:Session={project:p,handle:'story',dirty:false,batchMode:true,undoStack:[],redoStack:[],changes:[],snapshots:new Map()};
  const changed=new Set(['story']); let expanded=0;
  function apply(op:string,args:Record<string,unknown>) {
    if(++expanded>50000) reject('LIMIT','原子命令超过 50000，请拆分工程');
    const result=execute(temp,{...args,op});
    if(!result.ok) reject(result.error?.code??'INVALID_PARAM',result.summary);
    result.changed.forEach(x=>changed.add(x));
    return result.value;
  }
  for(const [i,shot] of spec.shots.entries()){
    const [from,end]=shot.range;
    const {cues,scene,...actorShot}=shot;
    const input=hash([actorShot,boundary(p,from)]);
    const cached=compatible?prior.shots[i]:undefined;
    // Camera/marker IDs are allocated in sequence. Recreate this cheap metadata
    // for every shot to preserve the same counters as a clean build.
    apply('camera.shot',{name:shot.id,from,to:end-1,framing:shot.camera,x:shot.x,y:shot.y,zoom:shot.zoom,note:shot.note});
    if(previous&&cached?.id===shot.id&&cached.input===input){
      reuseTracks(p,previous,from,end);
      skipped+=cached.commands;
      reused.push(shot.id);
      index.shots.push(clone(cached));
      continue;
    }
    rebuilt.push(shot.id);
    const entry:ShotIndex={id:shot.id,input,commands:0,events:[]};
    index.shots.push(entry);
    for(const e of [...shot.events].sort((a,b)=>a.range[0]-b.range[0])){
      const [frame,until]=e.range;
      const parts=characterParts(p,e.actor);
      const elements=evaluateFrame(p,frame).flatMap(l=>l.elements??[]);
      const root=elements.find(el=>el.id===e.actor);
      if(!root) reject('NOT_FOUND',`${e.id}: 起始帧无可用角色`);
      const limbs:Record<string,LimbInfo>={};
      for(const el of elements) if(el.mesh&&el.role&&parts[el.role]===el.id)
        limbs[el.role]={segments:el.mesh.segments,kind:el.mesh.kind??'leg'};
      // expandAct samples both endpoints and emits the reset one frame later.
      const frames=until-frame-(e.params?.reset===false?1:2);
      const ops=expandAct({...e.params,action:e.action,frame,frames},{root:e.actor,parts,type:'',limbs,
        baseX:root.transform.x,baseY:root.transform.y,scale:root.transform.scaleX||1,fps:p.fps,maxFrame:until-1});
      if(!ops.length) reject('INVALID_PARAM',`${e.id}: 角色不支持该动作`);
      entry.commands+=ops.length;
      entry.events.push({id:e.id,actor:e.actor,range:e.range,commands:ops.length,
        frames:[...new Set(ops.map(([,args])=>Number(args.frame)))].sort((a,b)=>a-b)});
      for(const [op,args] of ops) {
        if(Number(args.frame)<frame||Number(args.frame)>=until) reject('INVALID_PARAM',e.id+' 动作越界');
        apply(op,args);
      }
    }
  }
  const beforeStage=expanded;
  index.stage=bakeStage(p,spec,apply);
  const stageCommands=expanded-beforeStage;
  if(expanded+skipped>50000) reject('LIMIT','原子命令超过 50000，请拆分工程');
  const valid=validateProject(p);
  if(!valid.ok) reject('INVALID_PROJECT',JSON.stringify(valid.issues.slice(0,3)));
  const dirty=previous?dirtyRanges(previous,p):[[0,spec.durationFrames]];
  return {p,index,expanded:expanded+skipped,changed:[...changed],stats:{rebuilt,reused,executed:expanded,stageCommands,skipped,dirtyRanges:dirty}};
}

export const storyActions=['validate','plan','compile','inspect','patch','previewPatch'] as const;
export function runStory(session:Session,args:Record<string,unknown>):ExecResult {
  const project=session.project, old=project.story;
  const ok=(summary:string,value:unknown,changed:string[]=[]):ExecResult=>({ok:true,summary,value,changed});
  try {
    const action=z.enum(storyActions).parse(args.action);
    if(action==='inspect') {
      if(args.prop!==undefined){
        const frame=time.parse(args.frame);
        const value=old&&inspectProp(project,old.spec,old.index?.stage??[],id.parse(args.prop),frame);
        if(!value) reject('NOT_FOUND','道具不存在或帧越界');
        return ok('道具位置与持有状态',value);
      }
      if(args.event!==undefined){
        for(const shot of old?.index?.shots??[]){
          const event=shot.events.find(e=>e.id===args.event);
          if(event) return ok('事件关键帧索引',{shot:shot.id,...event});
        }
        reject('NOT_FOUND','没有该事件的编译索引');
      }
      return ok('导演稿',{spec:old?.spec??null,expanded:old?.expanded,compiler:old?.index?.compiler,manualEdits:!!old&&old.outputHash!==fingerprint(project)});
    }
    const patching=action==='patch'||action==='previewPatch';
    if((action==='compile'||patching)&&args.expectVersion!==project.version) reject('VERSION_CONFLICT','请传入当前 expectVersion');
    let spec:StorySpec;
    if(patching){
      if(!old) reject('NOT_FOUND','先编译导演稿');
      spec=clone(old.spec);
      const events=new Map<string,Event>(spec.shots.flatMap(s=>s.events.map(e=>[e.id,e] as const)));
      const seen=new Set<string>();
      for(const change of patchSchema.parse(args.changes)){
        if('cue' in change){
          const cue=spec.shots.flatMap(sh=>sh.cues??[]).find(c=>c.id===change.cue);
          if(!cue) reject('NOT_FOUND',change.cue);
          if(cue.locked) reject('LOCK_CONFLICT',cue.id+' 已锁定');
          if(seen.has(cue.id)) reject('INVALID_PARAM','重复修改 '+cue.id);
          seen.add(cue.id);
          Object.assign(cue,change.set);
          continue;
        }
        const e=events.get(change.event);
        if(!e) reject('NOT_FOUND',change.event);
        if(e.locked) reject('LOCK_CONFLICT',e.id+' 已锁定');
        if(seen.has(e.id)) reject('INVALID_PARAM','重复修改 '+e.id);
        seen.add(e.id);
        if(change.set.range) e.range=change.set.range;
        if(change.set.params) e.params={...e.params,...change.set.params};
      }
      spec=storySchema.parse(spec);
    } else spec=storySchema.parse(args.spec);
    const base=old?.base??project;
    const issues=check(spec,base);
    if(!old&&(base.shots.length||base.camera.keys.length)) issues.push({path:'/shots',message:'已有相机轨，请从未编排的工程开始'});
    if(issues.length) return {ok:false,changed:[],summary:'导演稿校验失败',value:{issues},error:{code:'INVALID_PARAM',message:issues[0].message}};
    const planId=hash([session.handle,project.version,spec]);
    const plan={planId,shots:spec.shots.length,events:spec.shots.reduce((n,s)=>n+s.events.length,0),
      scenes:spec.scenes?.length??0,props:spec.props?.length??0,cues:spec.shots.reduce((n,s)=>n+(s.cues?.length??0),0),
      suggestedFrames:spec.shots.flatMap(({range:[a,b]})=>[a,Math.floor((a+b-1)/2),b-1])};
    if(action==='validate'||action==='plan') return ok('导演稿校验通过',plan);
    if(args.planId!==undefined&&args.planId!==planId) reject('PLAN_EXPIRED','计划已变化，请重新预检');
    if(old&&old.outputHash!==fingerprint(project)) reject('MANUAL_EDIT_CONFLICT','检测到手工编辑，拒绝覆盖');
    if(old&&hash(old.spec)===hash(spec)) return ok('导演稿未变，无需重建',{...plan,expanded:old.expanded,
      rebuilt:[],reused:spec.shots.map(s=>s.id),executed:0,stageCommands:0,skipped:old.expanded,dirtyRanges:[],reviewFrames:[]});
    if(old&&action==='compile') reject('CONFLICT','已存在导演稿，请用 patch 或在新工程编译');
    const {p,expanded,changed,index,stats}=bake(base,spec,old?project:undefined);
    const reviewFrames=[...new Set(stats.dirtyRanges.flatMap(([a,b])=>[a-1,a,Math.floor((a+b-1)/2),b-1,b]))]
      .filter(f=>f>=0&&f<spec.durationFrames).sort((a,b)=>a-b);
    const value={...plan,expanded,...stats,reviewFrames};
    if(action==='previewPatch') return ok('改稿预检完成，未写入工程',value);
    p.story={spec,base:clone(base),outputHash:fingerprint(p),expanded,index};
    const summary=`${plan.shots} 镜头 / ${plan.events} 事件 → ${expanded} 条可编辑命令，执行 ${stats.executed}，复用 ${stats.reused.length} 镜`;
    commitStory(session,p,changed,summary);
    return ok(summary,value,changed);
  }catch(error){
    const e=error as Error&{code?:string};
    const issues=e instanceof z.ZodError?e.issues.map(i=>({path:'/'+i.path.join('/'),message:i.message})):undefined;
    const message=issues?.[0]?.message??e.message;
    return {ok:false,summary:message,changed:[],value:{issues},error:{code:e.code??'INVALID_PARAM',message}};
  }
}
