import { z } from 'zod';
import { characterParts, evaluateFrame, easeAt } from './engine.js';
import type { Project } from './types.js';
import type { StorySpec } from './story.js';

const id=z.string().trim().min(1).max(80);
const coord=z.number().min(-100000).max(100000);
const size=z.number().positive().max(20000);
const color=z.string().regex(/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/);
const shape={kind:z.enum(['rect','ellipse']),x:coord,y:coord,w:size,h:size,fill:color,
  stroke:color.optional(),strokeWidth:z.number().min(0).max(200).optional(),radius:z.number().min(0).max(10000).optional()};
const plane=z.array(z.strictObject(shape)).max(60);
export const scenesSchema=z.array(z.strictObject({id,background:plane.optional(),midground:plane.optional(),
  foreground:plane.optional(),groundY:coord.optional()})).max(24);
export const propsSchema=z.array(z.strictObject({id,...shape,rotation:coord.optional(),scale:z.number().positive().max(20).optional(),
  depth:z.enum(['front','back']).optional()})).max(32);
export const cueSchema=z.strictObject({id,prop:id,frame:z.number().int().nonnegative(),action:z.enum(['pickUp','pass','release','putDown','move']),
  actor:id.optional(),toActor:id.optional(),role:id.optional(),offsetX:coord.optional(),offsetY:coord.optional(),
  x:coord.optional(),y:coord.optional(),rotation:coord.optional(),duration:z.number().int().min(1).max(600).optional(),locked:z.boolean().optional()});
export const cuePatch=z.strictObject({frame:cueSchema.shape.frame.optional(),duration:cueSchema.shape.duration,
  offsetX:coord.optional(),offsetY:coord.optional(),x:coord.optional(),y:coord.optional(),rotation:coord.optional()});
type Cue=z.infer<typeof cueSchema>;
type Prop=z.infer<typeof propsSchema>[number];
type Shape=z.infer<typeof plane>[number];
type Apply=(op:string,args:Record<string,unknown>)=>unknown;
export type StageIndex={id:string;layer:string;element:string}[];
const timeline=(s:StorySpec)=>s.shots.flatMap(shot=>shot.cues??[]).sort((a,b)=>a.frame-b.frame);

export function checkStage(s:StorySpec,p:Project,ids:Set<string>,add:(path:string,message:string)=>void){
  const register=(id:string,path:string)=>{if(ids.has(id)) add(path+'/id','重复 ID: '+id);ids.add(id);};
  const scenes=new Map((s.scenes??[]).map((v,i)=>{register(v.id,`/scenes/${i}`);return [v.id,v];}));
  const props=new Set((s.props??[]).map((v,i)=>{register(v.id,`/props/${i}`);return v.id;}));
  const roots=new Set(p.layers.filter(l=>l.visible&&!l.parallax).flatMap(l=>l.frames.flatMap(f=>(f.elements??[]).filter(e=>e.role==='root').map(e=>e.id))));
  const state=new Map<string,{owner?:string;until:number}>();
  let total=0;
  s.shots.forEach((shot,i)=>{
    const scene=shot.scene?scenes.get(shot.scene):undefined;
    if(shot.scene&&!scene) add(`/shots/${i}/scene`,'场景不存在');
    let last=-1;
    shot.cues?.forEach((c,j)=>{
      const path=`/shots/${i}/cues/${j}`;register(c.id,path);total++;
      const bad=(msg:string)=>add(path,msg);
      if(!props.has(c.prop)) bad('道具不存在');
      const prev=state.get(c.prop);
      const end=c.frame+(c.duration??1);
      if(c.frame<last) bad('请按时间排序道具事件');last=c.frame;
      if(c.frame<shot.range[0]||end>shot.range[1]) bad('道具事件越过镜头边界');
      if(prev&&c.frame<prev.until) bad('同一道具的事件重叠');
      if(c.action!=='move'&&(!c.actor||!roots.has(c.actor))) bad('需要可见、无视差的角色根节点');
      if(c.action==='move'||c.action==='pickUp'){
        if(prev?.owner) bad('道具已被持有');
      }else if(!prev?.owner||prev.owner!==c.actor) bad('当前持有者不匹配');
      const target=c.action==='pass'?c.toActor:c.action==='pickUp'?c.actor:undefined;
      if(c.action==='pass'&&(!target||!roots.has(target)||target===c.actor)) bad('需要不同的有效接收角色');
      if(c.toActor&&c.action!=='pass') bad('仅 pass 支持 toActor');
      if(target&&c.role&&c.role!=='root'&&!Object.hasOwn(characterParts(p,target),c.role)) bad('接收部件不存在');
      if(!target&&(c.role||c.offsetX!==undefined||c.offsetY!==undefined)) bad('只有拿取和交接可指定握点');
      if(c.action==='move'&&(c.actor||c.x===undefined||c.y===undefined)) bad('自由移动需要 x、y，不能指定角色');
      if(c.action==='putDown'&&(c.x===undefined||(c.y===undefined&&scene?.groundY===undefined))) bad('放下需要 x 以及 y 或场景地面');
      if(c.action!=='move'&&c.action!=='putDown'&&(c.x!==undefined||c.y!==undefined)) bad('仅 move 和 putDown 支持世界坐标');
      if(c.action==='release'&&(c.duration??1)!==1) bad('release 为瞬时事件');
      state.set(c.prop,{owner:target,until:end});
    });
  });
  if(total>300) add('/shots','道具事件总数不得超过 300');
  if(props.size*s.durationFrames>12000) add('/props','每工程道具数量 × 总帧数不能超过 12000');
}

function draw(apply:Apply,layer:string,frame:number,v:Shape,center=false){
  const {kind,x,y,w,h,...style}=v;
  const ellipse=kind==='ellipse';
  return String(apply(ellipse?'shape.addEllipse':'shape.addRect',{...style,layer,frame,w,h,rx:w/2,ry:h/2,
    x:center?0:x+(ellipse?w/2:0),y:center?0:y+(ellipse?h/2:0)}));
}

// Build after character tracks: all source matrices include final interpolation,
// and generated stage layers cannot leak into the next incremental actor pass.
export function bakeStage(p:Project,s:StorySpec,apply:Apply):StageIndex {
  const index:StageIndex=[];
  const low=Math.min(0,...p.layers.map(l=>l.index)), high=Math.max(0,...p.layers.map(l=>l.index));
  const scenes=new Map(s.scenes?.map(v=>[v.id,v]));
  for(const [plane,z,parallax] of [['background',low-3,1],['midground',low-2,0.35],['foreground',high+2,0]] as const){
    if(!s.shots.some(sh=>sh.scene&&scenes.get(sh.scene)?.[plane]?.length)) continue;
    const layer=String(apply('layer.add',{name:`stage:${plane}`,index:z}));
    const l=p.layers.at(-1)!;l.parallax=parallax;
    let prior:string|undefined;
    for(const shot of s.shots){
      if(shot.range[0]&&prior===shot.scene) continue;
      prior=shot.scene;
      // Explicit empty keys stop drawings carrying through a cut to an empty set.
      l.frames.push({index:shot.range[0],type:'keyframe',elements:[]});
      if(prior) for(const v of scenes.get(prior)?.[plane]??[]) draw(apply,layer,shot.range[0],v);
    }
  }
  const cues=timeline(s);
  const cast={...p,layers:p.layers.filter(l=>l.frames.some(f=>f.elements?.some(e=>e.role==='root')))};
  for(const prop of s.props??[]){
    const layer=String(apply('layer.add',{name:`prop:${prop.id}`,index:prop.depth==='back'?low-1:high+1}));
    const element=draw(apply,layer,0,prop,true);
    index.push({id:prop.id,layer,element});
    const rect=prop.kind==='rect',scale=prop.scale??1;
    const el=p.layers.at(-1)!.frames[0].elements![0];
    if(rect&&el.geometry.kind==='rect'){el.geometry.x=-prop.w/2;el.geometry.y=-prop.h/2;}
    Object.assign(el.transform,{x:prop.x,y:prop.y,rotation:prop.rotation??0,scaleX:scale,scaleY:scale});
    bakeMotion(cast,s,prop,element,cues.filter(c=>c.prop===prop.id),apply);
  }
  return index;
}

function bakeMotion(cast:Project,s:StorySpec,v:Prop,element:string,cues:Cue[],apply:Apply){
  let pose={x:v.x,y:v.y,rotation:v.rotation??0};
  let anchor:string|undefined;
  let active:Cue|undefined;
  let start=pose;
  let next=0, last=0, ground=0;
  const key=(frame:number)=>{apply('keyframe.set',{element,frame,transform:{...pose},easing:'linear'});last=frame;};
  for(let frame=0;frame<s.durationFrames;frame++){
    if(cues[next]?.frame===frame){
      if(last<frame-1) key(frame-1);
      active=cues[next++];start=pose;
      const owner=active.action==='pickUp'?active.actor:active.action==='pass'?active.toActor:undefined;
      anchor=owner&&active.role&&active.role!=='root'?characterParts(cast,owner)[active.role]:owner;
      const shot=s.shots.find(sh=>sh.range[0]<=frame&&frame<sh.range[1]);
      ground=s.scenes?.find(sc=>sc.id===shot?.scene)?.groundY??0;
    }
    if(!active) continue;
    const c=active;
    const angle=(c.rotation??start.rotation)*Math.PI/180;
    const halfX=v.w*Math.sin(angle)/2,halfY=v.h*Math.cos(angle)/2;
    const support=(v.kind==='ellipse'?Math.hypot(halfX,halfY):Math.abs(halfX)+Math.abs(halfY))*(v.scale??1);
    let x=c.x??start.x,y=c.y??(c.action==='putDown'?ground-support:start.y);
    if(anchor){
      const m=evaluateFrame(cast,frame).flatMap(l=>l.elements).find(e=>e.id===anchor)?.worldMatrix;
      if(!m) throw new Error(`${c.id}: 第 ${frame} 帧缺少握点`);
      const dx=c.offsetX??0,dy=c.offsetY??0;
      x=m[0]*dx+m[2]*dy+m[4];y=m[1]*dx+m[3]*dy+m[5];
    }
    const t=easeAt('easeInOut',(frame-c.frame+1)/(c.duration??1));
    pose={x:start.x+(x-start.x)*t,y:start.y+(y-start.y)*t,rotation:start.rotation+((c.rotation??start.rotation)-start.rotation)*t};
    key(frame);
    if(!anchor&&t>=1) active=undefined;
  }
}

export function inspectProp(p:Project,s:StorySpec,index:StageIndex,prop:string,frame:number){
  const track=index.find(t=>t.id===prop);
  if(!track||frame>=p.durationFrames) return undefined;
  const cue=timeline(s).filter(c=>c.prop===prop&&c.frame<=frame).at(-1);
  const owner=cue?.action==='pickUp'?cue.actor:cue?.action==='pass'?cue.toActor:null;
  const el=evaluateFrame(p,frame).flatMap(l=>l.elements).find(e=>e.id===track.element);
  if(!el) return undefined;
  const {x,y,rotation,scaleX}=el.transform;
  const shot=s.shots.find(sh=>sh.range[0]<=frame&&frame<sh.range[1]);
  return {...track,frame,shot:shot?.id,scene:shot?.scene??null,owner,event:cue?.id??null,
    transitioning:!!cue&&frame+1<cue.frame+(cue.duration??1),x,y,rotation,scale:scaleX};
}
