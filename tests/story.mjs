import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { Canvas, loadImage } from 'skia-canvas';
const dir=await mkdtemp(join(tmpdir(),'anim-story-'));
const child=spawn(process.execPath,[fileURLToPath(new URL('../dist/packages/cli/src/index.js',import.meta.url)),'--stdio','--workspace',dir],{stdio:['pipe','pipe','inherit']});
const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
let seq=0,project;
async function rpc(method,params={}){
  const id=++seq;
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params:{...params,_meta:{'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientInfo':{name:'p10-test',version:'1'},'io.modelcontextprotocol/clientCapabilities':{}}}})+'\n');
  for(;;){const line=await lines.next();assert(!line.done);const m=JSON.parse(line.value);if(m.id!==id) continue;assert(!m.error,JSON.stringify(m.error));return m.result;}
}
async function call(name,args={},error){
  const result=await rpc('tools/call',{name,arguments:{project,...args}});
  const sc=result.structuredContent;
  assert(sc,result.content?.[0]?.text);
  assert.equal(sc.error?.code,error,`${name}: ${sc.summary} ${JSON.stringify(sc.error)}`);
  assert.equal(sc.ok,!error);return sc;
}
const story=(action,args={},error)=>call('anim.story',{action,...args},error);
const image=async (frame,handle=project)=>{
  const res=await rpc('tools/call',{name:'anim.preview',arguments:{project:handle,action:'preview.frame',frame,scale:0.5}});
  const data=res.content.find(x=>x.type==='image')?.data;assert(data?.startsWith('iVBOR'));return data;
};
const timer=setTimeout(()=>child.kill(),180000);
try{
  const tools=(await rpc('tools/list')).tools;
  assert(tools.some(t=>t.name==='anim.story'));assert.equal((await call('anim.capabilities')).value.tools,tools.length);
  project=(await call('anim.project',{action:'create',name:'P10',width:960,height:540,fps:24,durationFrames:72})).value.project;
  const setup=await call('anim.exec',{ops:[['layer.add',{name:'cast'},{as:'$L'}],['character.create',{type:'cat',layer:'$L',frame:0,x:380,y:420,scale:1}]]});
  const actor=setup.value[1].value.root, v=setup.version;
  const baseline=(await call('anim.project',{action:'clone'})).value.project;
  const cleanCopy=async()=> (await call('anim.project',{project:baseline,action:'clone'})).value.project;
  async function compareClean(handle,stats){
    const current=(await story('inspect',{project:handle})).value.spec;
    const clean=await cleanCopy();
    const full=await story('compile',{project:clean,spec:current,expectVersion:0});
    assert.equal(full.value.executed,stats.expanded);
    for(let f=0;f<72;f++) assert((await image(f,handle))===(await image(f,clean)),`clean build differs at ${f}`);
    await call('anim.project',{action:'close',project:clean});
  }
  const spec={schemaVersion:1,fps:24,durationFrames:72,shots:[
    {id:'A',camera:'wide',range:[0,24],events:[{id:'move',actor,action:'walk',range:[0,24],params:{dx:90},locked:true}]},
    {id:'B',camera:'close',range:[24,48],events:[{id:'glance',actor,action:'look',range:[30,48],params:{direction:'left'}}]},
    {id:'C',camera:'medium',range:[48,72],events:[{id:'hop',actor,action:'jump',range:[48,72],params:{dx:100,height:80}}]}
  ]};
  const bad=structuredClone(spec);bad.shots[1].range[0]++;bad.shots[1].events[0].actor='missing';
  const invalid=await story('validate',{spec:bad},'INVALID_PARAM');assert.equal(invalid.value.issues.length,2);
  const collision=structuredClone(spec);collision.shots[1].events.push({id:'duplicate',actor,action:'blink',range:[31,43]});
  await story('compile',{spec:collision,expectVersion:v},'INVALID_PARAM');
  const plan=await story('plan',{spec});assert.equal(plan.version,v);assert.equal(plan.value.events,3);
  await story('compile',{spec,expectVersion:v,planId:'stale'},'PLAN_EXPIRED');
  await story('compile',{spec,expectVersion:v-1},'VERSION_CONFLICT');
  const baked=await story('compile',{spec,expectVersion:v,planId:plan.value.planId});assert.equal(baked.version,v+1);assert(baked.value.expanded>100);
  console.log('✓ plan / validation / conflicts / compile:',baked.summary);
  assert.equal((await story('compile',{spec,expectVersion:v+1})).version,v+1);
  const outside=Array.from({length:48},(_,i)=>i<24?i:i+24);
  const before=new Map();
  for(const f of [...outside,33]) before.set(f,await image(f));
  await call('anim.project',{action:'close'});await call('anim.project',{action:'open'});
  assert.deepEqual((await story('inspect')).value.spec,spec);
  await story('patch',{expectVersion:v+1,changes:[{event:'move',set:{params:{dx:1}}}]},'LOCK_CONFLICT');
  await story('patch',{expectVersion:v+1,changes:[{event:'glance',set:{range:[23,48]}}]},'INVALID_PARAM');
  const changes=[{event:'glance',set:{range:[24,48],params:{direction:'right'}}}];
  const preview=await story('previewPatch',{expectVersion:v+1,changes});
  assert.equal(preview.version,v+1);assert.deepEqual(preview.changed,[]);
  assert.deepEqual((await story('inspect')).value.spec,spec);
  assert((await image(33))===before.get(33));
  await story('patch',{expectVersion:v+1,changes:[{event:'glance',set:{range:[28,48]}}],planId:preview.value.planId},'PLAN_EXPIRED');
  const patched=await story('patch',{expectVersion:v+1,changes,planId:preview.value.planId});
  assert.deepEqual(patched.value,preview.value);
  assert(patched.value.reviewFrames.includes(24));
  assert.equal(patched.version,v+2);
  const info=patched.value;
  console.log('incremental',JSON.stringify(info));
  assert.deepEqual(info.rebuilt,['B']);assert.deepEqual(info.reused,['A','C']);
  assert(info.skipped>0);assert.equal(info.executed+info.skipped,info.expanded);
  assert(info.dirtyRanges.some(([a,b])=>a<=33&&33<b));
  const idx=(await story('inspect',{event:'glance'})).value;
  assert.equal(idx.shot,'B');assert.equal(idx.frames[0],24);assert.equal(idx.frames.at(-1),47);
  assert.equal(idx.commands+3,info.executed);
  const noop=await story('patch',{expectVersion:v+2,changes:[{event:'glance',set:{range:[24,48]}}]});
  assert.equal(noop.version,v+2);assert.equal(noop.value.executed,0);
  await compareClean(project,info);
  for(const f of outside) assert((await image(f))===before.get(f),`unexpected change at frame ${f}`);
  assert((await image(33))!==before.get(33),'B did not change');
  console.log('✓ reopen / locks / patch / 48 unchanged PNGs outside B, frame 33 changed');
  await call('anim.exec',{ops:[['undo']]});assert((await image(33))===before.get(33));
  await call('anim.exec',{ops:[['redo']]});assert((await image(33))!==before.get(33));
  const edit=await call('anim.exec',{ops:[['layer.add',{name:'hand-edit'}]]});
  await story('patch',{expectVersion:edit.version,changes:[{event:'glance',set:{range:[28,48]}}]},'MANUAL_EDIT_CONFLICT');
  assert((await call('anim.state',{action:'doc.validate'})).value.ok);
  console.log('✓ undo / redo / manual edit protection / doc.validate');
  // A root displacement must propagate through a facial-only shot into the jump.
  const moving=await cleanCopy();
  const free=structuredClone(spec);delete free.shots[0].events[0].locked;
  await story('compile',{project:moving,spec:free,expectVersion:0});
  const landing=await image(68,moving);
  const shift=await story('patch',{project:moving,expectVersion:1,changes:[{event:'move',set:{params:{dx:160}}}]});
  assert.deepEqual(shift.value.rebuilt,['A','B','C']);assert.equal(shift.value.skipped,0);
  assert((await image(68,moving))!==landing);
  await compareClean(moving,shift.value);
  // A second edit after a propagated rebuild reuses both the prefix and its mesh curves.
  const tail=await story('patch',{project:moving,expectVersion:2,changes:[{event:'hop',set:{params:{height:135}}}]});
  assert.deepEqual(tail.value.reused,['A','B']);assert.deepEqual(tail.value.rebuilt,['C']);
  await compareClean(moving,tail.value);
  console.log('✓ clean build comparison: 3 × 72 PNG frames; displacement propagated; tail reused A/B');
  const stage=await cleanCopy();
  const second=await call('anim.exec',{project:stage,ops:[['layer.add',{name:'partner'},{as:'$L'}],['character.create',{layer:'$L',frame:0,type:'mouse',x:620,y:420,scale:0.8}]]});
  const partner=second.value[1].value.root;
  const fresh=(await call('anim.project',{project:stage,action:'clone'})).value.project;
  const sampleStory=JSON.parse((await readFile(new URL('../examples/stage.story.json',import.meta.url),'utf8')).replaceAll('<A>',actor).replaceAll('<B>',partner));
  const demo=(await call('anim.project',{project:fresh,action:'clone'})).value.project;
  await story('compile',{project:demo,spec:sampleStory,expectVersion:0});
  assert.equal((await story('inspect',{project:demo,prop:'parcel',frame:71})).value.x,740);
  const staged=structuredClone(free);
  const sky=fill=>({kind:'rect',x:0,y:0,w:960,h:540,fill});
  staged.scenes=[{id:'garden',groundY:420,background:[sky('#b7d9ec')],midground:[{...sky('#85b994'),y:420}],foreground:[{kind:'ellipse',x:10,y:500,w:180,h:70,fill:'#367476'}]},
    {id:'meadow',groundY:430,background:[sky('#f6df9a')]}];
  staged.props=[{id:'parcel',kind:'rect',w:40,h:20,x:280,y:410,fill:'#ee5544',scale:1.5},
    {id:'ball',kind:'ellipse',w:20,h:20,x:0,y:200,fill:'#155599',depth:'back'}];
  const [A,B,C]=staged.shots;A.scene=B.scene='garden';C.scene='meadow';
  A.cues=[{id:'take',action:'pickUp',actor,prop:'parcel',frame:4,duration:5,offsetX:45,offsetY:-80},
    {id:'roll',action:'move',prop:'ball',frame:10,duration:6,x:200,y:410,locked:true}];
  B.cues=[{id:'give',action:'pass',prop:'parcel',actor,toActor:partner,frame:34,duration:6,offsetX:-50,offsetY:-100}];
  C.cues=[{id:'down',action:'putDown',actor:partner,prop:'parcel',frame:52,duration:5,x:630,rotation:90},
    {id:'catch',action:'pickUp',actor,role:'head',prop:'ball',frame:58,duration:3,offsetY:-100},
    {id:'letGo',action:'release',actor,prop:'ball',frame:65}];
  const badOwner=structuredClone(staged);badOwner.shots[2].cues[0].actor=actor;
  const error=await story('compile',{project:stage,spec:badOwner,expectVersion:second.version},'INVALID_PARAM');
  assert.equal(error.value.issues[0].path,'/shots/2/cues/0');
  const built=await story('compile',{project:stage,spec:staged,expectVersion:second.version});
  assert.equal(built.value.cues,6);assert.equal(built.value.props,2);
  async function sample(handle,frame,x,y){
    const png=await loadImage(Buffer.from(await image(frame,handle),'base64'));
    const ctx=new Canvas(png.width,png.height).getContext('2d');ctx.drawImage(png,0,0);
    return Buffer.from(ctx.getImageData(x,y,1,1).data).subarray(0,3).toString('hex');
  }
  async function pixel(frame,x,y,expected){
    const rgb=await sample(stage,frame,x,y);
    assert.equal(rgb,expected,`frame ${frame} (${x},${y}): ${rgb} expected ${expected}`);
  }
  await pixel(47,5,5,'b7d9ec'); await pixel(48,5,5,'f6df9a');
  await pixel(0,162,190,'ee5544'); await pixel(56,326,210,'ee5544');
  const at=async(frame,prop='parcel')=>(await story('inspect',{project:stage,prop,frame})).value;
  assert.equal((await at(3)).x,280);assert.equal((await at(4)).transitioning,true);
  assert.equal((await at(23)).owner,actor);assert.equal((await at(24)).owner,actor);
  assert((await at(22)).x>(await at(8)).x);
  assert.equal((await at(39)).x,580);assert.equal((await at(39)).y,340);
  assert.equal((await at(48)).scene,'meadow');assert.equal((await at(48)).owner,partner);
  assert.equal((await at(56)).owner,null);assert.equal((await at(56)).y,400);
  assert.equal((await at(15,'ball')).x,200);assert.equal((await at(64,'ball')).owner,actor);
  assert.equal((await at(65,'ball')).owner,null);assert.equal((await at(64,'ball')).x,(await at(71,'ball')).x);
  await call('anim.project',{project:stage,action:'close'});await call('anim.project',{project:stage,action:'open'});
  assert.equal((await at(48)).owner,partner);
  await story('patch',{project:stage,expectVersion:built.version,changes:[{cue:'roll',set:{x:1}}]},'LOCK_CONFLICT');
  const update={project:stage,expectVersion:built.version,changes:[{cue:'down',set:{x:740}}]};
  const planned=await story('previewPatch',update);assert.equal((await at(71)).x,630);
  const edited=await story('patch',{...update,planId:planned.value.planId});
  assert.equal((await at(71)).x,740);assert.deepEqual(edited.value.reused,['A','B','C']);
  // The original parcel overlaps the partner, so compare against a prop-free rendering.
  const bare=(await call('anim.project',{project:fresh,action:'clone'})).value.project;
  const noProps=structuredClone(staged);delete noProps.props;for(const sh of noProps.shots) delete sh.cues;
  await story('compile',{project:bare,spec:noProps,expectVersion:0});
  const underneath=await sample(bare,56,326,210);assert.notEqual(underneath,'ee5544');
  await pixel(56,389,210,'ee5544');await pixel(56,326,210,underneath);
  console.log('✓ rendered pixels: scene cut, parcel start, old/new landing, uncovered scene matches prop-free control');
  assert(edited.value.dirtyRanges.some(([a,b])=>a<=56&&56<b));
  C.cues[0].x=740;
  await story('compile',{project:fresh,spec:staged,expectVersion:0});
  for(let f=0;f<72;f++) assert((await image(f,stage))===(await image(f,fresh)),`stage frame ${f}`);
  const moved=await story('patch',{project:stage,expectVersion:edited.version,changes:[{event:'move',set:{params:{dx:160}}}]});
  assert.equal(moved.value.rebuilt.length,3);assert.equal((await at(48)).x,580);
  await call('anim.exec',{project:stage,ops:[['undo']]});assert.equal((await at(56)).x,740);
  console.log('✓ P10.3: layers / two actors / six cues / ownership / ground / release / reopen / patch / 72 PNGs');
}finally{clearTimeout(timer);child.kill();await rm(dir,{recursive:true,force:true,maxRetries:3});}
