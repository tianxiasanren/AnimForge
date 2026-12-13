import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { extname, isAbsolute, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/server';
import {
  ACTION_CATALOG, ACTION_CHANNELS, ROLE_CHANNEL, channelRest,
  characterParts, clone, createSession, DocumentStore, evaluateFrame, execute,
  expandAct, listCharacterTypes, MATERIALS, newProject,
  FX_CATALOG, FX_ACTIONS, FRAMINGS, soundCatalog, styleCatalog, evalCamera,
  MESH_PRESETS, snapToBeat, HOLD_WINDOWS,
  extractRGBA, encodePNG, onionSkin, sideBySide, compareFrames, richCompare, downsampleRGBA,
  frameToSec, secToFrame,
  storyActions, storySchema, patchSchema, runStory,
} from '../../core/src/index.js';
import type { ExecResult, Session } from '../../core/src/index.js';
import { renderPNG as drawPNG, renderMP4 as encodeMP4, renderSequence as encodeSequence, renderRGBA } from '../../render/src/index.js';

export interface ServerOptions {
  workspace: string;
  exposure?: 'compact' | 'full';
  compat?: boolean;
}

type Content = any;
type ToolResult = any;

const loose = <T extends z.ZodRawShape>(shape: T) => z.object(shape).loose();
const projectArg = { project: z.string().describe('工程句柄，来自 anim.project') };

function makeResult(exec: ExecResult, extra: Content[] = [], meta: Record<string, unknown> = {}): ToolResult {
  return {
    content: [{ type: 'text', text: exec.summary }, ...extra],
    structuredContent: {
      ok: exec.ok,
      version: meta.version as number | undefined,
      changed: exec.changed,
      summary: exec.summary,
      value: exec.value,
      error: exec.error,
      ...meta,
    },
    isError: !exec.ok,
  };
}

function fail(code: string, message: string, hint?: string): ExecResult {
  return { ok: false, changed: [], summary: message, error: { code, message, hint } };
}

const CATALOG = [
  { group: 'S', id: 'anim.story', phase: 'P10-preview' },
  { group: 'A', id: 'project.create', phase: 'P0' },
  { group: 'A', id: 'project.open', phase: 'P0' },
  { group: 'A', id: 'project.save', phase: 'P0' },
  { group: 'A', id: 'project.list', phase: 'P0' },
  { group: 'B', id: 'asset.import', phase: 'P1' },
  { group: 'C', id: 'layer.add', phase: 'P0' },
  { group: 'C', id: 'layer.remove', phase: 'P0' },
  { group: 'C', id: 'layer.reorder', phase: 'P0' },
  { group: 'C', id: 'layer.setProps', phase: 'P0' },
  { group: 'C', id: 'layer.list', phase: 'P0' },
  { group: 'C', id: 'frame.insert', phase: 'P0' },
  { group: 'C', id: 'frame.delete', phase: 'P0' },
  { group: 'C', id: 'marker.add', phase: 'P0' },
  { group: 'D', id: 'shape.addRect', phase: 'P0' },
  { group: 'D', id: 'shape.addEllipse', phase: 'P0' },
  { group: 'D', id: 'shape.addLine', phase: 'P0' },
  { group: 'D', id: 'shape.addPath', phase: 'P0' },
  { group: 'D', id: 'shape.setFill', phase: 'P0' },
  { group: 'D', id: 'shape.setStroke', phase: 'P0' },
  { group: 'E', id: 'text.add', phase: 'P1' },
  { group: 'F', id: 'element.transform', phase: 'P0' },
  { group: 'F', id: 'element.setOpacity', phase: 'P0' },
  { group: 'F', id: 'element.setVisible', phase: 'P0' },
  { group: 'F', id: 'element.setZ', phase: 'P0' },
  { group: 'F', id: 'element.duplicate', phase: 'P0' },
  { group: 'G', id: 'rig.create', phase: 'P3' },
  { group: 'G', id: 'rig.list', phase: 'P3' },
  { group: 'G', id: 'rig.eval', phase: 'P3' },
  { group: 'G', id: 'rig.pose', phase: 'P3' },
  { group: 'G', id: 'rig.ik', phase: 'P3' },
  { group: 'G', id: 'rig.bind', phase: 'P3' },
  { group: 'G', id: 'rig.deform', phase: 'P3' },
  { group: 'H', id: 'rig.deform(FFD)', phase: 'P3' },
  { group: 'I', id: 'keyframe.set', phase: 'P0' },
  { group: 'I', id: 'keyframe.remove', phase: 'P0' },
  { group: 'I', id: 'keyframe.copy', phase: 'P0' },
  { group: 'I', id: 'tween.setEasing', phase: 'P1' },
  { group: 'R', id: 'character.list', phase: 'P1' },
  { group: 'R', id: 'character.create', phase: 'P1' },
  { group: 'R', id: 'character.pose', phase: 'P1' },
  { group: 'R', id: 'character.posePart', phase: 'P1' },
  { group: 'P', id: 'physics.materials', phase: 'P1' },
  { group: 'P', id: 'physics.bakeBounce', phase: 'P1' },
  { group: 'P', id: 'physics.bakeJump', phase: 'P1' },
  { group: 'P', id: 'physics.bakeSpring', phase: 'P1' },
  { group: 'P', id: 'physics.simulate', phase: 'P1' },
  { group: 'J', id: 'camera.set', phase: 'P3' },
  { group: 'J', id: 'camera.list', phase: 'P3' },
  { group: 'J', id: 'camera.eval', phase: 'P3' },
  { group: 'J', id: 'camera.shot', phase: 'P3' },
  { group: 'J', id: 'camera.shake', phase: 'P3' },
  { group: 'J', id: 'camera.push', phase: 'P3' },
  { group: 'J', id: 'camera.pull', phase: 'P3' },
  { group: 'J', id: 'camera.pan', phase: 'P3' },
  { group: 'J', id: 'camera.guides', phase: 'P3' },
  { group: 'J', id: 'camera.parallax', phase: 'P3' },
  { group: 'K', id: 'fx.speedLines', phase: 'P3' },
  { group: 'K', id: 'fx.smear', phase: 'P3' },
  { group: 'K', id: 'fx.dust', phase: 'P3' },
  { group: 'K', id: 'fx.flash', phase: 'P3' },
  { group: 'K', id: 'fx.groundShadow', phase: 'P3' },
  { group: 'K', id: 'fx.ink', phase: 'P3' },
  { group: 'K', id: 'fx.puff', phase: 'P3' },
  { group: 'K', id: 'fx.particles', phase: 'P3' },
  { group: 'K', id: 'fx.emotionCloud', phase: 'P3' },
  { group: 'K', id: 'fx.list', phase: 'P3' },
  { group: 'X', id: 'mesh.limb', phase: 'P3' },
  { group: 'X', id: 'mesh.create', phase: 'P3' },
  { group: 'X', id: 'mesh.pose', phase: 'P3' },
  { group: 'X', id: 'mesh.poseBatch', phase: 'P5' },
  { group: 'X', id: 'mesh.preset', phase: 'P3' },
  { group: 'X', id: 'mesh.weights', phase: 'P3' },
  { group: 'X', id: 'mesh.bake', phase: 'P3' },
  { group: 'X', id: 'mesh.eval', phase: 'P3' },
  { group: 'X', id: 'mesh.list', phase: 'P3' },
  { group: 'Y', id: 'rhythm.load', phase: 'P4' },
  { group: 'Y', id: 'rhythm.list', phase: 'P4' },
  { group: 'Y', id: 'rhythm.snap', phase: 'P4' },
  { group: 'L', id: 'audio.add', phase: 'P4' },
  { group: 'L', id: 'audio.remove', phase: 'P4' },
  { group: 'L', id: 'audio.list', phase: 'P4' },
  { group: 'L', id: 'audio.build', phase: 'P4' },
  { group: 'L', id: 'audio.beats', phase: 'P4' },
  { group: 'L', id: 'audio.sync', phase: 'P4' },
  { group: 'V', id: 'style.list', phase: 'P4' },
  { group: 'V', id: 'style.apply', phase: 'P4' },
  { group: 'V', id: 'style.script', phase: 'P4' },
  { group: 'V', id: 'style.audit', phase: 'P4' },
  { group: 'M', id: 'preview.frame', phase: 'P0' },
  { group: 'M', id: 'preview.contactSheet', phase: 'P4' },
  { group: 'N', id: 'render.video', phase: 'P0' },
  { group: 'N', id: 'render.sequence', phase: 'P0' },
  { group: 'N', id: 'render.status', phase: 'P0' },
  { group: 'O', id: 'anim.exec(DSL)', phase: 'P0' },
  { group: 'O', id: 'undo', phase: 'P0' },
  { group: 'O', id: 'redo', phase: 'P0' },
  { group: 'O', id: 'doc.get', phase: 'P0' },
  { group: 'O', id: 'doc.diff', phase: 'P0' },
  { group: 'O', id: 'doc.validate', phase: 'P0' },
  { group: 'O', id: 'state.get', phase: 'P0' },
  { group: 'O', id: 'template.apply', phase: 'P2' },
  { group: 'Q', id: 'act.walk/run/sneak', phase: 'P1' },
  { group: 'Q', id: 'act.jump/land/anticipate/settle', phase: 'P1' },
  { group: 'Q', id: 'act.blink/look/express/speak', phase: 'P1' },
  { group: 'Q', id: 'act.reaction/breathe/point', phase: 'P1' },
  { group: 'R', id: 'reference.load', phase: 'P6' },
  { group: 'R', id: 'reference.align', phase: 'P6' },
  { group: 'R', id: 'reference.trace', phase: 'P6' },
  { group: 'R', id: 'reference.traceRange', phase: 'P6' },
  { group: 'R', id: 'reference.list', phase: 'P6' },
  { group: 'S', id: 'reference.traceAdaptive', phase: 'P7' },
  { group: 'S', id: 'reference.traceAdaptiveRange', phase: 'P7' },
  { group: 'S', id: 'reference.ink', phase: 'P7' },
  { group: 'S', id: 'reference.track', phase: 'P7' },
  { group: 'S', id: 'reference.plan', phase: 'P7' },
  { group: 'S', id: 'reference.progress', phase: 'P7' },
  { group: 'S', id: 'reference.export', phase: 'P7' },
  { group: 'T', id: 'reference.autoRig', phase: 'P8' },
  { group: 'T', id: 'reference.stabilize', phase: 'P8' },
  { group: 'T', id: 'reference.motion', phase: 'P8' },
  { group: 'U', id: 'reference.roi', phase: 'P9' },
  { group: 'U', id: 'reference.roiRange', phase: 'P9' },
  { group: 'U', id: 'reference.inkRhythm', phase: 'P9' },
  { group: 'U', id: 'reference.film', phase: 'P9' },
  { group: 'U', id: 'style.inkFrame', phase: 'P9' },
];

const DSL_DOC = `# 批处理 DSL（v1）
顶层: { v:1, project:"p_xxx", expectVersion?:number, atomic?:boolean, ops:[...] }
单条命令: [command, args, meta?]
引用: "$name" 指向 meta.as 命名的结果；"@last" 上一条结果；"@n" 第 n 条结果。
P0 可用命令: layer.add/remove/reorder/setProps/list, frame.insert/delete/setDuration, marker.add/remove,
shape.addRect/addEllipse/addLine/addPath/setFill/setStroke, text.add/setContent,
element.transform/setOpacity/setVisible/setZ/duplicate, keyframe.set/remove/copy,
tween.setEasing, asset.add/list/remove, preview.frame, render.video/sequence/status,
doc.get/diff/validate, state.get, undo/redo, template.apply(bounce/fadeIn/fadeOut/shake)。
物理(P1): physics.materials(材料预设表), physics.bakeBounce(重力精确弹跳,弹起高度=e²×落下高度),
physics.bakeJump(抛物线跳跃), physics.bakeSpring(尾巴/头发弹簧跟随), physics.simulate(多刚体碰撞)。
角色(P1): character.list(可用木偶类型), character.create(创建矢量角色,返回 root/parts 映射),
character.pose(对根节点设整体位姿: x/y/scaleX/scaleY/rotation), character.posePart(对单个部件设局部位姿:
用 part=部件ID 或 root+role=语义名, 支持 rotation 做尾巴/四肢次级动作)。
角色部件几何已含局部位置,整体移动只 pose 根节点即可,不会散架。
表演层(P1, 推荐用 anim.act 而不是手写关键帧): 语义动作会自动编译成符合动画 12 原则的关键帧
(预备/缓冲/弧线/跟随与重叠/面积守恒挤压拉伸/节奏间距/次级动作)。
anim.act 的 action: walk,run,sneak,jump,land,anticipate,settle,blink,look,express,speak,reaction,breathe,point,list。
常用参数: root(角色根节点),frame,frames,dx,height,intensity,expression,direction,syllables,step(采样间隔,默认2=一拍二)。
示例: anim.act({action:"jump",root:"$C",frame:60,frames:36,dx:260,height:150}) 一条调用=约200条关键帧命令。
示例: [["layer.add",{"name":"Cast"},{"as":"$L"}],["character.create",{"layer":"$L","frame":0,"type":"cat","x":320,"y":460},{"as":"$C"}],["character.pose",{"root":"$C","frame":30,"x":640,"y":460,"easing":"linear"}],["character.posePart",{"root":"$C","role":"tail","frame":30,"rotation":12}]]
骨骼(P3,L3): rig.create(按角色生成骨架,返回 rig/bones), rig.list, rig.eval, rig.pose({rig,frame,angles:{bone:deg}}),
rig.ik({rig,frame,leaf,x,y}), rig.bind({rig,role|element,weights|bone}), rig.deform({element,frame,bend,taper,wave})。
蒙皮在求值阶段对几何顶点做线性混合形变，文档保持可编辑 rest 网格。
相机(P3,L5): camera.set({frame,x,y,zoom,rotation,shake}), camera.list, camera.eval,
camera.shot({from,to,framing:wide|medium|close|extremeClose,name,transition:cut|push}),
camera.shake / camera.push / camera.pull / camera.pan(编译成原子相机关键帧), camera.guides,
camera.parallax({layer,parallax:0..1,blur})。parallax=1 为固定远景。
特效(P3,L4): fx.speedLines({frame,x,y,direction,count,length}), fx.smear({element,frame,copies,dx}),
fx.dust({frame,x,y,count}), fx.flash({frame,x,y,radius}), fx.groundShadow({element,from,to,groundY}),
fx.ink({strokeWidthVar,blur,glow,role}), fx.list。特效编译成普通元素+关键帧，全部可编辑。
音频(P4,L6): audio.list, audio.add({frame,sound,volume,pitch}), audio.remove, audio.build({outPath}),
audio.beats, audio.sync({root,from,to,step})。build 合成 PCM WAV，render.video 自动混入音轨。
风格(P4,L7): style.list, style.apply({name}), style.script, style.audit。切换预设可逆。
示例: [["rig.create",{"root":"$C"},{"as":"$R"}],["rig.bind",{"rig":"$R","role":"legFL","bone":"legFL"}],["rig.pose",{"rig":"$R","frame":20,"angles":{"legFL":-40}}]]
示例: [["camera.shot",{"from":0,"to":36,"framing":"wide"}],["fx.speedLines",{"frame":40,"x":400,"y":260,"direction":180}],["audio.add",{"frame":40,"sound":"whoosh"}]]
参考视频复刻(P6): reference.load({video,traceWidth,traceHeight,sceneThreshold,silenceDb}),
reference.align(把画布/fps/总帧数/镜头表/节拍帧对齐参考片), reference.list,
reference.trace({frame|time,layerName,maxColors,maxRegions,epsilon,smooth,mergeDistance,smoothPasses,outlineSmooth,exclude}) 把该帧像素色块矢量化成可编辑 path 关键帧。
reference.traceRange({from,to,step,...trace参数}) 逐格描摹整段镜头（step=1 即 30fps 1:1 逐帧复刻）。
呈现分支在 anim.reference 工具: frame(看参考帧)、onion(洋葱皮)、compare(并排对照 + MAE/匹配率)。
示例: [["reference.load",{"video":"reference.mp4"}],["reference.align",{}],["reference.trace",{"frame":792,"maxRegions":24}]]
参考片 1:1 复刻内核(P7): 五个内核模块 adaptivePalette / inkStyle / vectorTrack / replica / exportFormats。
reference.traceAdaptive({frame|time,layerName,maxColors,tiles,colorsPerTile,totalColors,mergeDistance,minArea,smoothPasses,outlineSmooth,epsilon,smooth,scaleX,scaleY,exclude,maxRegions})
  分块自适应色板：tiles×tiles 局部选色汇成唯一统一色板，再对整帧标注一次，无 tile 接缝。
reference.traceAdaptiveRange({from,to,step,...同上}) 按镜头区间逐格分块描摹（step=1 即 30fps 1:1 复刻）。
reference.ink({frame|time,lightDir,shadowStrength,highlightStrength,baseWidth,widthVariance,inkColor,creaseThreshold,maxShades})
  给描摹路径补折痕阴影、受光调子与曲率调制的手绘线宽节奏。
reference.track({from,to,step,maxParts,distanceThreshold,colorTolerance,resample,fillGaps})
  跨帧色块二部匹配成稳定 role 部件轨迹，并可插值补齐中间帧轮廓。
reference.plan({step,batchSize}) 按 shots 切分批次；reference.progress({completed,failed,metrics,target}) 断点续跑与收敛报告，
  默认收敛阈值 CONVERGENCE_TARGET={maxMAE:15,minMatch:0.9}；compare 的 mae/matchRatio 写入 metrics。
reference.export({format:'svg'|'sprite'|'gif',frame?,frames?,outPath?,columns?,padding?,from?,to?,step?}) SVG/精灵图/GIF 互导。
原则: 复刻能力属于内核，产出可编辑矢量元素与关键帧，不是把视频当位图贴上去，也不是视频生成。
P7 示例: anim.exec({ops:[["reference.plan",{"step":1,"batchSize":60}],["reference.traceAdaptiveRange",{"from":720,"to":839,"step":1,"tiles":4,"totalColors":18}],["reference.ink",{"frame":720,"maxShades":2}],["reference.track",{"from":720,"to":839,"step":1,"fillGaps":true}],["reference.progress",{"completed":["shot0:720-839"],"failed":[],"metrics":[]}],["reference.export",{"format":"gif","from":720,"to":839,"step":2,"outPath":"out/clip.gif"}]]})
参考片 1:1 复刻质量深化(P8): 五个内核模块 autoRig / paletteTemporal / compareMetrics / motionVector / variableWidth。
reference.autoRig({apply?,from,to,step?,maxBones,minKeyCount,rootByArea,angleScale}) 把跨帧部件轨迹自动编译成可编辑骨架与 FK 关节角关键帧；
reference.stabilize({from,to,step?,lockColors,driftTolerance,window}) 跨帧锁定主色、抑制色板漂移与闪烁，产出统一全局色板；
reference.motion({frame,fillGaps?,blockSize,searchRadius,step,madThreshold,width,height}) 块匹配估计帧间运动矢量并补齐空洞，用于轮廓形变插值。
reference.compare 在 MAE/匹配率之上追加 SSIM / 感知MAE(CIE76 ΔE) / 边缘F1 三项专业度量；render 层以 variableWidth 真·带宽多边形实现可变线宽描边。
原则: 能力属于内核，全部产出可编辑矢量元素与关键帧，不是把视频当位图贴上去，也不是视频生成。
P8 示例: anim.exec({ops:[["reference.stabilize",{"from":720,"to":839,"step":1,"lockColors":8,"driftTolerance":24,"window":3}],["reference.motion",{"frame":730,"blockSize":16,"searchRadius":12,"step":2,"madThreshold":24,"fillGaps":true,"width":640,"height":360}],["reference.autoRig",{"from":720,"to":839,"step":1,"maxBones":12,"minKeyCount":2,"rootByArea":true,"angleScale":1,"apply":true}]]})
参考片复刻收官(P9): 三个内核模块 semanticRoi / inkRhythm / filmAssemble + 渲染层逐帧墨线节奏。
reference.roi({frame?,layerName?,apply?,minArea?,maxRois?,clusterGap?,backgroundRatio?,colorTolerance?,headRatio?})
  把描摹色块聚类成角色 ROI 并按 head/eye/pupil/mouth/ear/body/arm/leg/tail/hand/foot/prop 等语义角色绑定；
  apply:true 把 role 写进工程元素（posePart/rig.bind 可直接按语义名操纵），并把跨帧 trackedParts 一并映射。
reference.roiRange({from,to,step?,apply?,...SemanticRoiOptions}) 按帧区间批量做语义 ROI 绑定并把 role 写回各帧描摹元素，产出逐角色计数统计。
reference.inkRhythm({from,to,baseWidth?,widthRange?,foldStrength?,holdFrames?,smoothing?,motionScale?,maxKeys?,apply?,step?})
  由运动能量包络 + 节拍保持帧推导逐帧线宽/折痕/墨色透明度曲线，存 reference.inkCurve（文档级共享），渲染层每帧读取；
  apply:true 额外执行 inkCommands 生成的 style.inkFrame 原子命令。
style.inkFrame({frame,strokeWidth,foldIntensity,creaseThreshold,inkAlpha,motion?}) 合并单帧墨线关键帧进共享曲线。
reference.film({outPath?,audioPath?,width?,height?,fps?,projectPattern?}) 按 8 镜头生成全片成片编排：
  连续性校验(空档/重叠) + concat 清单 + ffmpeg 拼接与连续配乐混流参数，存 project.film。
P9 示例: anim.exec({ops:[["reference.roiRange",{"from":790,"to":796,"step":1,"apply":true}],["reference.inkRhythm",{"from":780,"to":839,"apply":true,"step":2}],["reference.film",{"outPath":"out/full_film/full_film.mp4"}]]})
原则: 全片成片必须是软件从可编辑工程渲染出的帧，不得把参考视频帧当素材贴上去。
`;

export function createServer(options: ServerOptions): McpServer {
  const store = new DocumentStore({ workspace: options.workspace });
  const tasks = new Map<string, { status: string; path?: string; frames?: number }>();
  let taskCounter = 0;

  const server = new McpServer(
    { name: 'anim-mcp', version: '0.9.0' },
    {
      capabilities: { tools: { listChanged: true }, resources: {}, prompts: {} },
      cacheHints: {
        'tools/list': { ttlMs: 300000, cacheScope: 'private' },
        'resources/list': { ttlMs: 300000, cacheScope: 'private' },
        'prompts/list': { ttlMs: 300000, cacheScope: 'private' },
        'resources/read': { ttlMs: 60000, cacheScope: 'private' },
        'server/discover': { ttlMs: 3600000, cacheScope: 'public' },
      },
    },
  );

  const getSession = (handle: string): Session => store.get(handle);

  function versionMeta(session: Session): Record<string, unknown> {
    return { version: session.project.version };
  }

  function withVersion(session: Session, exec: ExecResult, extra: Content[] = []): ToolResult {
    return makeResult(exec, extra, versionMeta(session));
  }

  function guardVersion(session: Session, expected: unknown): ExecResult | null {
    if (expected === undefined || expected === null) return null;
    const n = Number(expected);
    if (n !== session.project.version) {
      return {
        ok: false,
        changed: [],
        summary: `版本冲突：请求基于 ${n}，当前为 ${session.project.version}`,
        error: {
          code: 'VERSION_CONFLICT',
          message: `工程版本已变为 ${session.project.version}`,
          hint: '用 anim.state 的 state.get 重读版本后重试',
          retryable: true,
        },
      };
    }
    return null;
  }

  async function importAsset(session: Session, args: Record<string, unknown>): Promise<ExecResult> {
    const rawPath = String(args.path ?? args.uri ?? '');
    if (!rawPath) return fail('INVALID_PARAM', '缺少 path', '提供工作区内的文件路径');
    const root = resolve(options.workspace);
    const target = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath);
    if (target !== root && !target.startsWith(root + sep)) {
      return fail('PATH_OUT_OF_SANDBOX', '路径越出工作区', '使用工作区内的相对路径');
    }
    try {
      const data = await readFile(target);
      const hash = createHash('sha256').update(data).digest('hex').slice(0, 16);
      const assetsDir = join(root, '.anif', 'assets');
      await mkdir(assetsDir, { recursive: true });
      const stored = join(assetsDir, `${hash}${extname(target)}`);
      await copyFile(target, stored);
      const type = (args.type as 'image' | 'svg' | 'audio' | 'font' | 'json') ?? 'image';
      return execute(session, {
        op: 'asset.add', id: `asset_${hash}`, name: String(args.name ?? rawPath.split(/[\\/]/).pop() ?? 'asset'),
        type, uri: stored,
      });
    } catch (error) {
      return fail('ASSET_IMPORT_FAILED', `资产导入失败: ${(error as Error).message}`);
    }
  }

  async function renderVideo(session: Session, args: Record<string, unknown>): Promise<ExecResult> {
    const outPath = String(args.outPath ?? args.path ?? join(options.workspace, 'out', `${session.project.id}.mp4`));
    try {
      const result = await encodeMP4(session.project, {
        range: args.range as number[] | undefined,
        outPath,
        fps: args.fps as number | undefined,
        crf: args.crf as number | undefined,
        audioPath: (args.audioPath as string | undefined) ?? session.project.audio?.wavPath,
      });
      const task = `task_${++taskCounter}`;
      tasks.set(task, { status: 'completed', path: result.path, frames: result.frames });
      return {
        ok: true, changed: [], summary: `渲染完成：${result.path}（${result.frames} 帧）`,
        value: { task, path: result.path, frames: result.frames },
      };
    } catch (error) {
      return fail('RENDER_FAILED', (error as Error).message, '检查输出路径与 ffmpeg 是否可用');
    }
  }

  async function renderFrames(session: Session, args: Record<string, unknown>): Promise<ExecResult> {
    const dir = String(args.dir ?? join(options.workspace, 'out', `${session.project.id}_frames`));
    try {
      const result = await encodeSequence(session.project, { range: args.range as number[] | undefined, dir, scale: args.scale as number | undefined });
      return { ok: true, changed: [], summary: `导出 ${result.count} 帧到 ${dir}`, value: result };
    } catch (error) {
      return fail('RENDER_FAILED', (error as Error).message);
    }
  }

  async function applyTemplate(session: Session, args: Record<string, unknown>): Promise<ExecResult> {
    const name = String(args.name ?? '');
    const element = String(args.element ?? args.elementId ?? '');
    const changed: string[] = [];
    const frames = Number(args.frames ?? 30);
    if (name === 'bounce') {
      const from = Number(args.fromY ?? 40), to = Number(args.toY ?? 320);
      const steps = [
        { frame: 0, y: from, easing: 'easeIn' },
        { frame: Math.floor(frames / 2), y: to, easing: 'bounceOut' },
        { frame: frames, y: from, easing: 'linear' },
      ];
      for (const step of steps) {
        const r = execute(session, { op: 'keyframe.set', elementId: element, frame: step.frame, transform: { y: step.y }, easing: step.easing });
        if (!r.ok) return r;
        changed.push(...r.changed);
      }
      return { ok: true, changed, summary: `套用 bounce 模板（${frames} 帧）` };
    }
    if (name === 'fadeIn' || name === 'fadeOut') {
      const steps = name === 'fadeIn' ? [[0, 0], [frames, 1]] : [[0, 1], [frames, 0]];
      for (const [frame, opacity] of steps) {
        const r = execute(session, { op: 'keyframe.set', elementId: element, frame: Number(frame), opacity: Number(opacity) });
        if (!r.ok) return r;
        changed.push(...r.changed);
      }
      return { ok: true, changed, summary: `套用 ${name} 模板` };
    }
    if (name === 'shake') {
      const amplitude = Number(args.amplitude ?? 8);
      for (let f = 0; f <= frames; f += 3) {
        const dx = Math.sin(f * 1.7) * amplitude;
        const dy = Math.cos(f * 2.3) * amplitude;
        const r = execute(session, { op: 'keyframe.set', elementId: element, frame: f, transform: { x: dx, y: dy } });
        if (!r.ok) return r;
        changed.push(...r.changed);
      }
      return { ok: true, changed, summary: `套用 shake 模板` };
    }
    return fail('NOT_IMPLEMENTED', `模板 ${name} 尚未实现`, 'P0 支持 bounce / fadeIn / fadeOut / shake');
  }

  async function dispatch(session: Session, raw: Record<string, unknown>): Promise<ExecResult> {
    const op = String(raw.op ?? raw.action ?? '');
    if (op === 'render.video') return renderVideo(session, raw);
    if (op === 'render.sequence') return renderFrames(session, raw);
    if (op === 'asset.import') return importAsset(session, raw);
    if (op === 'template.apply') return applyTemplate(session, raw);
    if (op === 'render.status') {
      const rawTask = raw.task;
      const task = typeof rawTask === 'object' && rawTask !== null
        ? String((rawTask as Record<string, unknown>).task ?? '')
        : String(rawTask ?? '');
      const found = tasks.get(task);
      return found
        ? { ok: true, changed: [], summary: `任务 ${task}: ${found.status}`, value: found }
        : fail('NOT_FOUND', `任务 ${task} 不存在`);
    }
    if (op === 'preview.frame') {
      const frame = Number(raw.frame ?? 0);
      try {
        const png = drawPNG(session.project, frame, Number(raw.scale ?? 1));
        return { ok: true, changed: [], summary: `第 ${frame} 帧预览`, value: { frame, bytes: png.length } };
      } catch (error) {
        return fail('RENDER_FAILED', (error as Error).message);
      }
    }
    const normalized: Record<string, unknown> = { ...raw };
    if (normalized.layerId === undefined && normalized.layer !== undefined) normalized.layerId = normalized.layer;
    if (normalized.elementId === undefined && normalized.element !== undefined) normalized.elementId = normalized.element;
    if (normalized.id === undefined && normalized.asset !== undefined) normalized.id = normalized.asset;
    return execute(session, normalized);
  }

  function resolveRefs(value: unknown, names: Map<string, unknown>, results: Array<{ value?: unknown }>): unknown {
    if (typeof value === 'string') {
      if (/^\$[A-Za-z0-9_]+$/.test(value)) return names.get(value.slice(1));
      if (value === '@last') return results.length ? results[results.length - 1].value : undefined;
      const indexed = /^@(\d+)$/.exec(value);
      if (indexed) return results[Number(indexed[1])]?.value;
      return value;
    }
    if (Array.isArray(value)) return value.map(v => resolveRefs(v, names, results));
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[k] = resolveRefs(v, names, results);
      return out;
    }
    return value;
  }

  async function runDSL(args: Record<string, unknown>): Promise<ToolResult> {
    const handle = String(args.project ?? '');
    const session = getSession(handle);
    const conflict = guardVersion(session, args.expectVersion);
    if (conflict) return makeResult(conflict, [], versionMeta(session));
    const ops = args.ops as unknown[];
    if (!Array.isArray(ops) || ops.length === 0 || ops.length > 5000) {
      return makeResult(fail('INVALID_PARAM', 'ops 必须是 1–5000 条命令的数组'), [], versionMeta(session));
    }
    const atomic = args.atomic !== false;
    // 性能优化：undoStack / snapshots 中的工程对象是不可变快照，永远不会被原地修改，
    // 因此容器只需浅拷贝。之前全量深拷贝在 2500+ 版本时造成 O(n²) 内存并导致 OOM。
    const beforeProject = clone(session.project);
    const working: Session = {
      handle,
      project: clone(session.project),
      undoStack: [...session.undoStack],
      redoStack: [...session.redoStack],
      snapshots: new Map(session.snapshots),
      changes: [...session.changes],
      dirty: session.dirty,
      batchMode: true,   // 整批只记录一次 undo，避免大工程逐条克隆
    };
    const names = new Map<string, unknown>();
    const results: Array<{ op: number; command: string; ok: boolean; summary: string; value?: unknown; error?: unknown; changed?: string[] }> = [];
    let allOk = true;
    let lastImage: Content | null = null;

    for (let i = 0; i < ops.length; i++) {
      const entry = ops[i];
      if (!Array.isArray(entry) || entry.length < 1) {
        results.push({ op: i, command: String(entry), ok: false, summary: '命令格式错误，应为 [command, args?, meta?]' });
        allOk = false;
        break;
      }
      const [command, rawArgs, meta] = entry as [unknown, unknown, { as?: string } | undefined];
      const resolved = (resolveRefs(rawArgs ?? {}, names, results) ?? {}) as Record<string, unknown>;
      const exec = await dispatch(working, { op: String(command), ...resolved });
      results.push({ op: i, command: String(command), ok: exec.ok, summary: exec.summary, value: exec.value, error: exec.error, changed: exec.changed });
      if (!exec.ok) {
        allOk = false;
        if (args.stopOnError !== false) break;
        continue;
      }
      const value = exec.value ?? exec.changed[0] ?? true;
      results[results.length - 1].value = value;
      if (meta?.as) names.set(meta.as.replace(/^\$/, ''), value);
      if (command === 'preview.frame') {
        try {
          const png = drawPNG(working.project, Number(resolved.frame ?? 0), Number(resolved.scale ?? 1));
          lastImage = { type: 'image', data: png.toString('base64'), mimeType: 'image/png' };
        } catch { /* ignore */ }
      }
    }

    if (!atomic || allOk) {
      // 整批只追加一次 undo 快照并递增版本（batchMode 下逐命令 record 被跳过）
      const hasMutating = results.some(r => r.ok && (r.changed?.length ?? 0) > 0);
      if (allOk && hasMutating) {
        working.undoStack.push(beforeProject);
        if (working.undoStack.length > 100) working.undoStack.shift();
        working.redoStack = [];
        working.snapshots.set(working.project.version, clone(working.project));
        if (working.snapshots.size > 60) {
          const old = [...working.snapshots.keys()].sort((a, b) => a - b).slice(0, working.snapshots.size - 60);
          for (const v of old) if (v !== 0 && v !== working.project.version) working.snapshots.delete(v);
        }
        working.changes.push({ version: working.project.version, changed: [...new Set(results.flatMap(r => (r as { changed?: string[] }).changed ?? []))], summary: `批处理 ${results.length} 命令` });
        working.dirty = true;
      }
      Object.assign(session, working);
    }
    const changed = [...new Set(results.flatMap(r => (r as { changed?: string[] }).changed ?? []))];
    const exec: ExecResult = {
      ok: allOk,
      changed,
      summary: allOk ? `批处理完成（${results.length} 条命令）` : '批处理失败，已回滚',
      value: results,
      error: allOk ? undefined : (results.find(r => !r.ok)?.error as ExecResult['error']),
    };
    return makeResult(exec, lastImage ? [lastImage] : [], versionMeta(session));
  }

  server.registerTool(
    'anim.capabilities',
    {
      title: '查询能力',
      description: '返回服务端版本、支持的协议版本、已实现阶段、限额与可用模板。调用它可了解当前软件能做到什么。',
      inputSchema: loose({}),
    },
    async () => makeResult({
      ok: true, changed: [],
      summary: 'anim-mcp 0.9.0 · L1–L7 + P2–P8 + P9 语义角色/逐帧墨线/全片成片',
      value: {
        version: '0.9.0',
        protocolVersions: ['2026-07-28', '2025-11-25'],
        phase: 'L7+P2/P3/P4/P5/P6/P7/P8/P9',
        ladder: ['L1 表演层', 'L2 面部表演', 'L3 骨骼与形变', 'L4 渲染质感', 'L5 镜头叙事', 'L6 音频口型', 'L7 风格库', 'P2 柔性 quad mesh', 'P3 团块特效/粒子', 'P4 节奏轨', 'P5 网格化角色肢体/关节曲线', 'P6 参考视频复刻闭环', 'P7 参考片分块复刻/全片编排/跨帧部件追踪/格式互导', 'P8 描摹自动骨架/跨帧色板稳定/运动矢量/专业度量/可变线宽', 'P9 角色语义ROI/逐帧墨线节奏/全片成片与配乐混流'],
        tools: 24,
        story: { tool: 'anim.story', phase: 'P10.3-preview', actions: storyActions, schemaVersion: 1, incremental: 'shot', eventIndex:true, stage:{planes:['background','midground','foreground'], cues:['move','pickUp','pass','putDown','release']} },
        resources: 17,
        dsl: 'v1',
        templates: ['bounce', 'fadeIn', 'fadeOut', 'shake'],
        characters: listCharacterTypes(),
        physics: { materials: Object.keys(MATERIALS), formula: "弹起高度 = e² × 落下高度", engine: '解析式(可随机访问) + Matter.js(多刚体)' },
        acting: { actions: ACTION_CATALOG.map(a => a.name), principles: ['anticipation', 'slowInOut', 'arcs', 'followThrough', 'squashStretch(areaPreserving)', 'secondaryAction', 'timing', 'staging', 'exaggeration'], tool: 'anim.act', channels: ACTION_CHANNELS, channelResource: 'anim://schema/channels', autoReset: true },
        rig: { tool: 'anim.rig', actions: ['create', 'list', 'eval', 'pose', 'ik', 'bind', 'deform'], skinning: 'LBS 线性混合蒙皮 + FFD 自由形变 + CCD 逆运动学' },
        camera: { tool: 'anim.camera', framings: Object.keys(FRAMINGS), features: ['景别', '推轨', '摇镜', '震动', '分镜表', '多平面视差', '构图辅助'] },
        fx: { tool: 'anim.fx', actions: [...FX_ACTIONS, 'ink'], catalog: FX_CATALOG.map(f => f.name) },
        audio: { tool: 'anim.audio', sounds: soundCatalog().map(s => s.name), sync: '帧级事件时间轴 + viseme 映射' },
        style: { tool: 'anim.style', presets: styleCatalog().map(s => ({ name: s.name, label: s.label })) },
        mesh: { tool: 'anim.mesh', actions: ['limb', 'create', 'pose', 'preset', 'weights', 'bake', 'eval', 'list'], presets: MESH_PRESETS, skinning: '沿轴 quad mesh 数值积分中心线 + 逐顶点骨骼权重 LBS + 关节角曲线', noAccumulation: '求值层每帧从 rest 重算，仅 mesh.bake 写回可编辑 path' },
        limbs: { phase: 'P5', builtIn: true, kinds: ['leg', 'arm', 'tail'], compiler: 'core/limbs.ts', integration: 'anim.act 自动编译逐段关节角曲线（膝/肘弯曲 + 尾巴行波 + 面积守恒 stretch/squash）', roleResource: 'anim://schema/limbs' },
        rhythm: { tool: 'anim.rhythm', actions: ['load', 'list', 'snap'], holdWindows: HOLD_WINDOWS.length, snap: 'anim.act({...,snap:true}) 把动作起始帧吸附到节拍' },
        reference: { tool: 'anim.reference', actions: ['load', 'align', 'trace', 'traceRange', 'list', 'frame', 'onion', 'compare', 'traceAdaptive', 'traceAdaptiveRange', 'ink', 'track', 'plan', 'progress', 'export', 'autoRig', 'stabilize', 'motion', 'roi', 'roiRange', 'inkRhythm', 'film'], phase: 'P9', source: 'reference.mp4', pipeline: '探针/镜头切分/停顿检测/音轨提取 → 工程对齐 → 分块自适应矢量化描摹 → 全片分段编排与部件追踪 → 逐帧量化对照/格式互导', vectorization: '色板量化 + 连通域边界环 + RDP 抽稀 + Catmull-Rom 平滑 → 可编辑 path 关键帧', metric: 'MAE / RMSE / 逐像素匹配率 / 最差分块', p7: {
          principle: '复刻能力属于内核：P7 由纯函数内核模块实现，经引擎命令产出可编辑矢量元素与关键帧，不把视频当位图贴上去，也不是视频生成',
          modules: {
            adaptivePalette: 'core/adaptivePalette.ts · 分块自适应色板：tiles 局部显著性选色 → 唯一统一色板 → 整帧标注一次（无 tile 接缝）→ 轮廓矢量化；命令 traceAdaptive / traceAdaptiveRange',
            inkStyle: 'core/inkStyle.ts · 描摹路径后处理：折痕阴影、受光色阶、曲率调制手绘线宽节奏；命令 ink',
            vectorTrack: 'core/vectorTrack.ts · 跨帧色块二部匹配成稳定 role 部件轨迹 + 等弧长重采样与中间帧轮廓插值；命令 track',
            replica: 'core/replica.ts · 按 shots 分段编排、批次拆分、断点续跑与收敛报告；命令 plan / progress',
            exportFormats: 'core/exportFormats.ts · 可编辑 SVG / 精灵图集 / 内核自编码 GIF89a 格式互导；命令 export',
          },
          convergenceTarget: { maxMAE: 15, minMatch: 0.9 },
          schemaResource: 'anim://schema/p7',
        }, p8: {
          principle: '复刻能力属于内核：P8 由 5 个纯函数内核模块实现，经引擎命令产出可编辑矢量元素与关键帧，compare 呈现分支在旧 MAE/匹配率之上补齐专业感知度量；不把视频当位图贴上去，也不是视频生成',
          modules: {
            autoRig: 'core/autoRig.ts · 描摹自动骨架：跨帧部件轨迹评分取前 maxBones、按面积定根、换算相对父骨的 FK 局部旋转增量（乘 angleScale）；命令 reference.autoRig',
            paletteTemporal: 'core/paletteTemporal.ts · 跨帧色板稳定：锁定主色、漂移容差与滑动窗口聚类，抑制逐帧色板跳变与闪烁；命令 reference.stabilize',
            compareMetrics: 'core/compareMetrics.ts · 专业画质度量：SSIM / 感知 MAE(CIE76 ΔE) / 边缘 F1 / 通道 MAE 四项纯函数 O(w·h)；接入 reference.compare 呈现分支',
            motionVector: 'core/motionVector.ts · 块匹配运动矢量：blockSize/searchRadius/step/madThreshold 逐块估计帧间位移并做邻域一致性投票，fillGaps 补洞；命令 reference.motion',
            variableWidth: 'packages/render/src/variableWidth.ts · 真·带宽多边形可变线宽：drawVariableStroke / variableStrokeSamples 生成描边带宽多边形，已接入 render.ts 的 path 描边（非简单 stroke 缩放）',
          },
          metrics: ['ssim', 'perceptualMAE', 'edgeF1', 'mae'],
          schemaResource: 'anim://schema/p8',
        }, p9: {
          principle: '从「描摹色块」升级为「可动画角色部件」，并把上墨节奏与全片成片打通；全部属于内核能力，成片帧必须由可编辑工程渲染',
          modules: {
            semanticRoi: 'core/semanticRoi.ts · 角色 ROI 语义绑定：bbox 聚类 → 相对面积/纵向位置/长宽比/明暗/包含关系打分 → head/eye/mouth/ear/body/arm/leg/tail 等 role 与父层级；reference.roi 把 role 写回描摹元素，并把 part_N 轨迹映射成文档级 reference.partRoles，autoRig 据此把骨骼命名成语义角色',
            inkRhythm: 'core/inkRhythm.ts · 逐帧墨线节奏：运动能量包络 + 节拍保持帧 → 线宽/折痕/墨色透明度曲线（文档级共享 reference.inkCurve），渲染层 inkAt 按帧取值；命令 reference.inkRhythm / style.inkFrame',
            filmAssemble: 'core/filmAssemble.ts · 全片成片编排：8 镜头连续性校验、concat 清单、ffmpeg 拼接与连续配乐混流参数；命令 reference.film',
            fullFilm: 'examples/full_film.mjs · 从 shotN_project.json 渲染帧 → 拼接 → 混流连续音轨 → out/full_film/full_film.mp4 + film_report.json',
          },
          commands: ['reference.roi', 'reference.roiRange', 'reference.inkRhythm', 'reference.film', 'style.inkFrame'],
          roles: ['background', 'body', 'head', 'eye', 'pupil', 'mouth', 'ear', 'nose', 'brow', 'arm', 'leg', 'hand', 'foot', 'tail', 'prop', 'fx'],
          schemaResource: 'anim://schema/p9',
        } },
        limits: { maxOpsPerBatch: 5000, maxUndoDepth: 100 },
      },
    }),
  );

  server.registerTool(
    'anim.discover',
    {
      title: '发现完整功能目录',
      description: '按功能组返回所有功能 ID、阶段与状态；传 command 可查看单个命令的用法。在不确定命令名时先调用它。',
      inputSchema: loose({ group: z.string().optional(), command: z.string().optional() }),
    },
    async ({ group, command }) => {
      const filtered = CATALOG.filter(c => (!group || c.group === group) && (!command || c.id === command));
      return makeResult({
        ok: true, changed: [], summary: `找到 ${filtered.length} 个功能`,
        value: { commands: filtered, dsl: DSL_DOC },
      });
    },
  );

  server.registerTool(
    'anim.project',
    {
      title: '工程管理',
      description: '创建、打开、保存、关闭、克隆或列出工程。create 会返回后续所有工具都要用的工程句柄。',
      inputSchema: loose({
        action: z.enum(['create', 'open', 'save', 'close', 'list', 'clone', 'info']),
        project: z.string().optional(), name: z.string().optional(),
        width: z.number().optional(), height: z.number().optional(),
        fps: z.number().optional(), durationFrames: z.number().optional(),
      }),
    },
    async (args) => {
      try {
        switch (args.action) {
          case 'create': {
            const session = await store.create(args as { name: string });
            return withVersion(session, {
              ok: true, changed: [], summary: `创建工程 ${session.project.name}`,
              value: { project: session.handle, version: session.project.version },
            });
          }
          case 'open': {
            const session = await store.open(String(args.project ?? ''));
            return withVersion(session, { ok: true, changed: [], summary: `打开工程 ${session.project.name}`, value: { project: session.handle } });
          }
          case 'save': {
            const session = getSession(String(args.project ?? ''));
            const path = await store.save(session.handle);
            return withVersion(session, { ok: true, changed: [], summary: `工程已保存到 ${path}`, value: { path } });
          }
          case 'close': {
            const handle = String(args.project ?? '');
            const session = getSession(handle);
            await store.close(handle, args.save !== false);
            return withVersion(session, { ok: true, changed: [], summary: `关闭工程 ${handle}` });
          }
          case 'clone': {
            const source = getSession(String(args.project ?? ''));
            const created = await store.create({ name: String(args.name ?? `${source.project.name} copy`), width: source.project.canvas.width, height: source.project.canvas.height, fps: source.project.fps, durationFrames: source.project.durationFrames });
            created.project = clone(source.project);
            created.project.version = 0;
            created.snapshots = new Map([[0, clone(created.project)]]);
            await store.save(created.handle);
            return withVersion(created, { ok: true, changed: [], summary: '工程已克隆', value: { project: created.handle } });
          }
          case 'list': {
            const list = await store.list();
            return makeResult({ ok: true, changed: [], summary: `共 ${list.length} 个工程`, value: list });
          }
          case 'info': {
            const session = getSession(String(args.project ?? ''));
            return makeResult({ ok: true, changed: [], summary: '工程信息', value: {
              id: session.project.id, name: session.project.name, version: session.project.version,
              canvas: session.project.canvas, fps: session.project.fps, durationFrames: session.project.durationFrames,
              layers: session.project.layers.length, assets: session.project.assets.length,
            } });
          }
          default: return makeResult(fail('INVALID_PARAM', '未知 action'));
        }
      } catch (error) {
        const e = error as Error & { code?: string };
        return makeResult(fail(e.code ?? 'PROJECT_ERROR', e.message));
      }
    },
  );

  server.registerTool(
    'anim.assets',
    {
      title: '资产管理',
      description: '导入、列出或删除图片/SVG/音频等资产。import 只接受工作区内的路径。',
      inputSchema: loose({ action: z.enum(['import', 'list', 'get', 'remove']), ...projectArg, path: z.string().optional(), id: z.string().optional(), type: z.string().optional(), name: z.string().optional() }),
    },
    async (args) => {
      const session = getSession(String(args.project));
      const conflict = guardVersion(session, args.expectVersion);
      if (conflict) return makeResult(conflict, [], versionMeta(session));
      let exec: ExecResult;
      if (args.action === 'import') exec = await importAsset(session, args as Record<string, unknown>);
      else exec = execute(session, { op: `asset.${args.action}`, id: args.id });
      return withVersion(session, exec);
    },
  );

  const domainTools: Array<{ name: string; title: string; description: string }> = [
    { name: 'anim.scene', title: '图层与时间轴', description: '操作图层、帧与标记：layer.add/remove/reorder/setProps/list、frame.insert/delete/setDuration、marker.add/remove。' },
    { name: 'anim.draw', title: '绘制与文本', description: '创建形状与文本：shape.addRect/addEllipse/addLine/addPath/setFill/setStroke、text.add/setContent。' },
    { name: 'anim.edit', title: '元素编辑', description: '变换与合成：element.transform/setOpacity/setVisible/setZ/duplicate。' },
    { name: 'anim.animate', title: '关键帧与补间', description: '设置关键帧与缓动：keyframe.set/remove/copy、tween.setEasing。' },
  ];

  for (const tool of domainTools) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: `${tool.description} 参数 action 填功能 ID，其余参数按功能规格传入；先用 anim.discover 查命令。`,
        inputSchema: loose({ action: z.string(), ...projectArg, expectVersion: z.number().optional() }),
      },
      async (args) => {
        const session = getSession(String(args.project));
        const conflict = guardVersion(session, args.expectVersion);
        if (conflict) return makeResult(conflict, [], versionMeta(session));
        const { action, project: _project, expectVersion: _version, ...rest } = args as Record<string, unknown>;
        const exec = await dispatch(session, { op: String(action), ...rest });
        return withVersion(session, exec);
      },
    );
  }

  /** L3–L7 专用工具：action 用短名，服务端补齐命令前缀 */
  const advancedTools: Array<{ name: string; prefix: string; title: string; description: string; actions: string[] }> = [
    {
      name: 'anim.rig', prefix: 'rig', title: '骨骼与形变（L3）',
      description: 'create 按角色生成骨架并返回 bone 列表；pose 写骨骼角度关键帧；ik 用 CCD 解算末端目标；bind 做线性混合蒙皮；deform 做 FFD 自由形变烘焙；list/eval 查询。常用参数：root、rig、frame、angles、bone、role、element、weights、bend、taper、wave、leaf、x、y。',
      actions: ['create', 'list', 'eval', 'pose', 'ik', 'bind', 'deform'],
    },
    {
      name: 'anim.camera', prefix: 'camera', title: '相机与镜头叙事（L5）',
      description: 'set 写相机关键帧；shot 定义分镜（景别 wide/medium/close/extremeClose + cut/push 转场）；shake/push/pull/pan 编译成原子关键帧；parallax 设多平面视差与景深模糊；guides 开构图三分线；list/eval 查询。常用参数：frame、from、to、framing、x、y、zoom、zoomTo、amplitude、frames、layer、parallax、blur。',
      actions: ['set', 'list', 'eval', 'shot', 'shake', 'push', 'pull', 'pan', 'guides', 'parallax'],
    },
    {
      name: 'anim.fx', prefix: 'fx', title: '动势特效与线条质感（L4）',
      description: 'speedLines 速度线、smear 多重曝光残影、dust 落地烟尘、flash 冲击闪光、groundShadow 接地阴影跟踪、ink 批量线宽节奏与柔光、list 目录。特效编译成普通元素+关键帧，全部可编辑。常用参数：frame、frames、x、y、element、count、direction、length、copies、dx、radius、groundY、strokeWidthVar、blur、glow、role。',
      actions: [...FX_ACTIONS, 'ink'],
    },
    {
      name: 'anim.audio', prefix: 'audio', title: '音频与口型同步（L6）',
      description: 'add/remove/list 管理帧级音效事件；build 程序化合成 PCM WAV 且 render.video 自动混入 MP4；beats 返回撞击节拍帧；sync 按事件生成 viseme 口型关键帧与节拍标记。可用音效见 audio.list。常用参数：frame、sound、volume、pitch、outPath、root、from、to、step。',
      actions: ['list', 'add', 'remove', 'build', 'beats', 'sync'],
    },
    {
      name: 'anim.mesh', prefix: 'mesh', title: '柔性网格形变（P2 橡皮管 / quad mesh）',
      description: 'limb 新建可弯曲肢体（quad mesh 参数化顶点）、create 给已有元素绑定网格、pose 写关节角曲线 angles[] + stretch/squash、poseBatch 一次写同帧多条肢体（anim.act 内部使用）、preset 一键极限形变（rug/ribbon/bow/disc/accordion/stretchArm，含反向 overshoot 与 2 次回弹）、weights 逐顶点骨骼权重、bake 烘焙成可编辑 path、eval 查询变形轮廓、list 目录。形变在求值层每帧从 rest 重算，不写回文档。常用参数：element、frame、frames、angles、stretch、squash、poses、preset、intensity、segments、length、widthRoot、widthTip、angle、boneA、boneB、areaPreserve。',
      actions: ['limb', 'create', 'pose', 'poseBatch', 'preset', 'weights', 'bake', 'eval', 'list'],
    },
    {
      name: 'anim.rhythm', prefix: 'rhythm', title: '节奏轨（P4 定格笑点）',
      description: 'load 把参考片实测的 24 个 HOLD 停顿窗口写成 markers + audio.beats（可传 windows 自定义，单位秒）；list 查询；snap 返回最近节拍帧。配合 anim.act 的 snap:true 让动作起始帧自动对齐节拍。常用参数：windows、frame、tolerance。',
      actions: ['load', 'list', 'snap'],
    },
    {
      name: 'anim.style', prefix: 'style', title: '美术方向与风格库（L7）',
      description: 'list 列出预设；apply 一键把配色脚本/线宽/描边/渐变/背景映射到全工程且可逆切换；script 输出配色脚本；audit 自检线宽与墨线一致性。预设：americanCartoon / animeLimited / flatMinimal / handPainted。常用参数：name。',
      actions: ['list', 'apply', 'script', 'audit'],
    },
  ];

  for (const tool of advancedTools) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: `${tool.description} action 用短名，其余参数按功能规格传入；先用 anim.discover 查命令。`,
        inputSchema: loose({
          action: z.enum(tool.actions as [string, ...string[]]),
          ...projectArg, expectVersion: z.number().optional(),
          frame: z.number().optional(), frames: z.number().optional(), from: z.number().optional(), to: z.number().optional(),
          x: z.number().optional(), y: z.number().optional(), zoom: z.number().optional(), zoomTo: z.number().optional(),
          amplitude: z.number().optional(), step: z.number().optional(), name: z.string().optional(),
          root: z.string().optional(), rig: z.string().optional(), element: z.string().optional(),
          role: z.string().optional(), part: z.string().optional(), bone: z.string().optional(), leaf: z.string().optional(),
          layer: z.string().optional(), layerId: z.string().optional(), parallax: z.number().optional(),
          blur: z.number().optional(), strokeWidthVar: z.number().optional(), glow: z.any().optional(),
          count: z.number().optional(), copies: z.number().optional(), direction: z.number().optional(),
          length: z.number().optional(), dx: z.number().optional(), dy: z.number().optional(),
          radius: z.number().optional(), groundY: z.number().optional(), framing: z.string().optional(),
          transition: z.string().optional(), enabled: z.boolean().optional(), easing: z.string().optional(),
          sound: z.string().optional(), volume: z.number().optional(), pitch: z.number().optional(),
          outPath: z.string().optional(), bend: z.number().optional(), taper: z.number().optional(),
          wave: z.number().optional(), angles: z.any().optional(), weights: z.any().optional(),
          bones: z.any().optional(), preset: z.string().optional(), type: z.string().optional(),
          amount: z.number().optional(), guides: z.boolean().optional(),
          segments: z.number().optional(), widthRoot: z.number().optional(), widthTip: z.number().optional(),
          angle: z.number().optional(), stretch: z.number().optional(), squash: z.number().optional(),
          areaPreserve: z.boolean().optional(), smooth: z.boolean().optional(), intensity: z.number().optional(),
          boneA: z.string().optional(), boneB: z.string().optional(), tolerance: z.number().optional(),
          colors: z.array(z.string()).optional(), speed: z.number().optional(), gravity: z.number().optional(),
          life: z.number().optional(), lobes: z.number().optional(), levels: z.number().optional(),
          rise: z.number().optional(), opacity: z.number().optional(), spread: z.number().optional(),
          rays: z.number().optional(), windows: z.array(z.any()).optional(), snap: z.boolean().optional(),
          attachTo: z.string().optional(), parentId: z.string().optional(), style: z.any().optional(),
          poses: z.any().optional(), roundCap: z.boolean().optional(), kind: z.string().optional(),
        }),
      },
      async (args) => {
        const session = getSession(String(args.project));
        const conflict = guardVersion(session, args.expectVersion);
        if (conflict) return makeResult(conflict, [], versionMeta(session));
        const { action, project: _project, expectVersion: _version, ...rest } = args as Record<string, unknown>;
        const exec = await dispatch(session, { op: `${tool.prefix}.${String(action)}`, ...rest });
        return withVersion(session, exec);
      },
    );
  }

  server.registerTool(
    'anim.physics',
    {
      title: '物理引擎',
      description: '物理模拟并烘焙成可编辑关键帧。materials 列出材料预设；bakeBounce 重力精确弹跳（弹起高度 = e²×落下高度，自动烘焙 squash & stretch）；bakeJump 抛物线跳跃；bakeSpring 尾巴/头发跟随；simulate 多刚体碰撞。',
      inputSchema: loose({
        action: z.enum(['materials', 'bakeBounce', 'bakeJump', 'bakeSpring', 'simulate']),
        ...projectArg, expectVersion: z.number().optional(),
        element: z.string().optional(), material: z.string().optional(),
        startY: z.number().optional(), restY: z.number().optional(),
        restitution: z.number().optional(), gravity: z.number().optional(),
        gravityY: z.number().optional(), squash: z.number().optional(),
        stretch: z.number().optional(), frames: z.number().optional(),
        startX: z.number().optional(), x: z.number().optional(), vx: z.number().optional(),
        initialVy: z.number().optional(), endX: z.number().optional(), endY: z.number().optional(),
        apexHeight: z.number().optional(), rotation: z.number().optional(),
        followElement: z.string().optional(), targets: z.array(z.any()).optional(),
        stiffness: z.number().optional(), damping: z.number().optional(), amplitude: z.number().optional(),
        bodies: z.array(z.any()).optional(), groundY: z.number().optional(), startFrame: z.number().optional(),
      }),
    },
    async (args) => {
      const { action, project: _p, expectVersion: _v, ...rest } = args as Record<string, unknown>;
      // materials 是静态查询，不需要工程句柄
      if (action === 'materials') {
        return makeResult(execute(createSession('static', newProject('materials', 1, 1, 1, 1)), { op: 'physics.materials' }));
      }
      const session = getSession(String(args.project));
      const conflict = guardVersion(session, args.expectVersion);
      if (conflict) return makeResult(conflict, [], versionMeta(session));
      const exec = await dispatch(session, { op: `physics.${action}`, ...rest });
      return withVersion(session, exec);
    },
  );

  server.registerTool(
    'anim.character',
    {
      title: '矢量角色木偶',
      description: '创建并操纵专业矢量角色。list 列出可用木偶；create 创建角色（返回 root 与 parts 映射，部件挂在根节点下不会散架）；pose 设置整体位姿（x/y/scaleX/scaleY/rotation，做挤压拉伸与移动）；posePart 设置单个语义部件的局部位姿（tail/legL/head 等，做尾巴摆动、迈腿等次级动作）。角色自带描边、渐变与完整五官。',
      inputSchema: loose({
        action: z.enum(['list', 'create', 'pose', 'posePart']),
        project: z.string().optional(), expectVersion: z.number().optional(),
        layer: z.string().optional(), frame: z.number().optional(),
        type: z.string().optional(), x: z.number().optional(), y: z.number().optional(),
        scale: z.number().optional(), flipX: z.boolean().optional(),
        root: z.string().optional(), character: z.string().optional(),
        part: z.string().optional(), role: z.string().optional(),
        scaleX: z.number().optional(), scaleY: z.number().optional(),
        rotation: z.number().optional(), skewX: z.number().optional(), skewY: z.number().optional(),
        anchorX: z.number().optional(), anchorY: z.number().optional(),
        opacity: z.number().optional(), easing: z.string().optional(),
      }),
    },
    async (args) => {
      const { action, ...rest } = args as Record<string, unknown>;
      if (action === 'list') {
        return makeResult({ ok: true, changed: [], summary: '列出矢量木偶', value: { types: listCharacterTypes() } });
      }
      const session = getSession(String(args.project));
      const conflict = guardVersion(session, args.expectVersion);
      if (conflict) return makeResult(conflict, [], versionMeta(session));
      const exec = await dispatch(session, { op: `character.${action}`, ...rest });
      return withVersion(session, exec);
    },
  );

  server.registerTool('anim.story', {
    title: '剧情导演与分镜编排',
    description: 'validate/plan 只读；compile 提交 spec 和 expectVersion。actor 是已有角色 root，区间为绝对帧 [起,止)。scenes 定义三层布景，props 定义中心定位的道具，镜头 scene 引用布景，cues 按绝对帧拿取/交接/移动/放下。inspect 传 event 查关键帧或 prop+frame 查持有者与位置。previewPatch 只读试编译，patch 提交 changes（event 或 cue），可校验 planId；均需 expectVersion。角色轨增量编译，布景道具重建。',
    inputSchema: z.strictObject({project:z.string(),action:z.enum(storyActions),expectVersion:z.number().int().optional(),
      spec:storySchema.optional(),changes:patchSchema.optional(),planId:z.string().optional(),event:z.string().optional(),prop:z.string().optional(),frame:z.number().int().nonnegative().optional()})
  }, async args => {
    const session=getSession(args.project);
    const result=runStory(session,args);
    const reply=withVersion(session,result);
    reply.content[0].text=JSON.stringify(reply.structuredContent);
    return reply;
  });

  server.registerTool(
    'anim.act',
    {
      title: '语义表演动作',
      description: '把动画师知识编译成关键帧：一条语义指令即可生成符合动画 12 原则的动作（预备/缓冲/弧线/跟随与重叠/面积守恒挤压拉伸/节奏间距/次级动作），以及眨眼、视线、表情、口型等面部表演。action=list 查看全部动作与默认参数；其余动作需给 root（角色根节点 ID）与 frame。生成的是可编辑关键帧，不是视频。',
      inputSchema: loose({
        action: z.string(),
        project: z.string().optional(), expectVersion: z.number().optional(),
        root: z.string().optional(), character: z.string().optional(),
        frame: z.number().optional(), frames: z.number().optional(),
        x: z.number().optional(), y: z.number().optional(), dx: z.number().optional(),
        height: z.number().optional(), intensity: z.number().optional(),
        step: z.number().optional(), period: z.number().optional(),
        direction: z.union([z.enum(['left', 'right']), z.number()]).optional(),
        expression: z.string().optional(), syllables: z.union([z.string(), z.array(z.number())]).optional(),
        distance: z.number().optional(), reset: z.boolean().optional(),
        snap: z.boolean().optional(), tolerance: z.number().optional(),
      }),
    },
    async (args) => {
      const action = String(args.action ?? '');
      if (action === 'list') {
        return makeResult({ ok: true, changed: [], summary: '列出语义表演动作', value: { actions: ACTION_CATALOG } });
      }
      const session = getSession(String(args.project));
      const conflict = guardVersion(session, args.expectVersion);
      if (conflict) return makeResult(conflict, [], versionMeta(session));
      const rootId = String(args.root ?? args.character ?? '');
      if (!rootId) return makeResult(fail('INVALID_PARAM', '需要 root（角色根节点 ID，来自 anim.character create）'), [], versionMeta(session));

      // 收集该角色子树内所有语义部件（支持多层装配）与根节点基准位姿
      const parts = characterParts(session.project, rootId);
      // P5：探测该角色内已绑定 quad mesh 的肢体，动作编译器据此生成逐段关节角曲线
      const limbs: Record<string, { segments: number; kind: 'leg' | 'arm' | 'tail' }> = {};
      for (const layer of session.project.layers) {
        for (const f of layer.frames) {
          for (const el of f.elements ?? []) {
            if (el.mesh && el.role && parts[el.role] === el.id && !limbs[el.role]) {
              limbs[el.role] = { segments: el.mesh.segments, kind: el.mesh.kind ?? 'leg' };
            }
          }
        }
      }
      let rootEl: { transform: { x: number; y: number; scaleX: number } } | undefined;
      for (const layer of session.project.layers) {
        for (const f of layer.frames) {
          for (const el of f.elements ?? []) {
            if (el.id === rootId && el.role === 'root') rootEl = el;
          }
        }
      }
      if (!rootEl) return makeResult(fail('NOT_FOUND', `角色根节点 ${rootId} 不存在`), [], versionMeta(session));
      let baseX = rootEl.transform.x, baseY = rootEl.transform.y, scale = rootEl.transform.scaleX;
      let frame = Math.max(0, Math.round(Number(args.frame ?? 0)));
      let snapInfo: { frame: number; beat: number | null; delta: number } | null = null;
      if (args.snap === true) {
        snapInfo = snapToBeat(session.project.audio.beats, frame, Number(args.tolerance ?? 3));
        frame = snapInfo.frame;
      }
      try {
        for (const l of evaluateFrame(session.project, frame)) {
          const r = l.elements?.find(e => e.id === rootId);
          if (r) { baseX = r.transform.x; baseY = r.transform.y; scale = r.transform.scaleX; break; }
        }
      } catch { /* 用文档中的基准值 */ }

      const spec: Record<string, unknown> = { action, frame };
      for (const k of ['frames', 'x', 'y', 'dx', 'height', 'intensity', 'step', 'period', 'direction', 'expression', 'syllables', 'distance', 'reset']) {
        if (args[k] !== undefined) spec[k] = args[k];
      }
      let cmds: Array<[string, Record<string, unknown>]>;
      try {
        cmds = expandAct(spec as never, {
          root: rootId, parts, type: '', scale: scale === 0 ? 1 : scale,
          baseX, baseY, fps: session.project.fps, maxFrame: session.project.durationFrames - 1,
          limbs,
        });
      } catch (e) {
        return makeResult(fail('INVALID_PARAM', (e as Error).message, '用 anim.act({action:"list"}) 查看可用动作'), [], versionMeta(session));
      }
      const result = await runDSL({ project: String(args.project), ops: cmds, atomic: true, expectVersion: args.expectVersion });
      result.structuredContent.action = action;
      result.structuredContent.expanded = cmds.length;
      result.structuredContent.limbKeys = cmds.reduce((n, c) => n + (c[0] === 'mesh.poseBatch'
        ? (Array.isArray(c[1].poses) ? c[1].poses.length : 0) : c[0] === 'mesh.pose' ? 1 : 0), 0);
      result.structuredContent.principles = ['anticipation', 'slowInOut', 'arcs', 'followThrough', 'squashStretch(areaPreserving)', 'secondaryAction', 'timing', 'jointCurves'];
      if (snapInfo) result.structuredContent.snap = snapInfo;
      return result;
    },
  );

  server.registerTool(
    'anim.preview',
    {
      title: '预览与播放头',
      description: '渲染指定帧为 PNG 并作为图片内容返回；也可定位播放头。preview.frame 是迭代时查看效果的主要方式。',
      inputSchema: loose({ action: z.enum(['preview.frame', 'playhead.set', 'preview.contactSheet']), ...projectArg, frame: z.number().optional(), scale: z.number().optional(), from: z.number().optional(), to: z.number().optional(), step: z.number().optional() }),
    },
    async (args) => {
      const session = getSession(String(args.project));
      if (args.action === 'playhead.set') {
        return withVersion(session, { ok: true, changed: [], summary: `播放头定位到第 ${Number(args.frame ?? 0)} 帧`, value: { frame: Number(args.frame ?? 0) } });
      }
      if (args.action === 'preview.contactSheet') {
        const from = Math.max(0, Number(args.from ?? 0));
        const to = Math.min(session.project.durationFrames - 1, Number(args.to ?? Math.min(from + 60, session.project.durationFrames - 1)));
        const step = Math.max(1, Number(args.step ?? Math.max(1, Math.round((to - from) / 8))));
        const images: Content[] = [];
        const scale = Number(args.scale ?? 0.5);
        for (let f = from; f <= to && images.length < 12; f += step) {
          images.push({ type: 'image', data: drawPNG(session.project, f, scale).toString('base64'), mimeType: 'image/png' });
        }
        return withVersion(session, {
          ok: true, changed: [], summary: `联系表 ${from}–${to} 共 ${images.length} 帧`,
          value: { from, to, step, frames: images.length },
        }, images);
      }
      const frame = Number(args.frame ?? 0);
      try {
        const png = drawPNG(session.project, frame, Number(args.scale ?? 1));
        return withVersion(session, {
          ok: true, changed: [], summary: `第 ${frame} 帧预览`,
          value: { frame, width: png.length, version: session.project.version },
        }, [{ type: 'image', data: png.toString('base64'), mimeType: 'image/png' }]);
      } catch (error) {
        return withVersion(session, fail('RENDER_FAILED', (error as Error).message));
      }
    },
  );

  server.registerTool(
    'anim.render',
    {
      title: '渲染与导出',
      description: '将工程渲染为 MP4 或 PNG 序列。range 为 [起始帧, 结束帧]，outPath 为输出路径。渲染不改变文档版本。',
      inputSchema: loose({ action: z.enum(['render.video', 'render.sequence', 'render.status', 'render.cancel']), ...projectArg, range: z.array(z.number()).optional(), outPath: z.string().optional(), dir: z.string().optional(), fps: z.number().optional(), crf: z.number().optional(), task: z.string().optional(), audioPath: z.string().optional() }),
    },
    async (args) => {
      const session = getSession(String(args.project));
      let exec: ExecResult;
      if (args.action === 'render.video') exec = await renderVideo(session, args as Record<string, unknown>);
      else if (args.action === 'render.sequence') exec = await renderFrames(session, args as Record<string, unknown>);
      else if (args.action === 'render.status') {
        const task = tasks.get(String(args.task ?? ''));
        exec = task
          ? { ok: true, changed: [], summary: `任务状态：${task.status}`, value: task }
          : fail('NOT_FOUND', '任务不存在');
      } else {
        const task = tasks.get(String(args.task ?? ''));
        exec = task
          ? (task.status = 'cancelled', { ok: true, changed: [], summary: `任务 ${args.task} 已标记取消`, value: task })
          : fail('NOT_FOUND', '任务不存在');
      }
      return withVersion(session, exec);
    },
  );

  server.registerTool(
    'anim.exec',
    {
      title: '批处理执行',
      description: '首选动画创作入口：用紧凑 DSL 在一条调用中完成建层、绘制、关键帧、模板与渲染。比逐条调用更省 token，支持原子回滚与结果引用。',
      inputSchema: loose({
        project: z.string(), expectVersion: z.number().optional(),
        atomic: z.boolean().optional(), stopOnError: z.boolean().optional(),
        ops: z.array(z.any()).min(1).max(5000),
      }),
    },
    async (args) => runDSL(args as Record<string, unknown>),
  );

  server.registerTool(
    'anim.state',
    {
      title: '文档状态与校验',
      description: '读取文档、比较版本差异、查看自 since 版本以来的增量变更、运行不变量校验。交付前请调用 doc.validate。',
      inputSchema: loose({ action: z.enum(['doc.get', 'doc.diff', 'state.get', 'doc.validate']), ...projectArg, depth: z.enum(['summary', 'full']).optional(), from: z.number().optional(), since: z.number().optional() }),
    },
    async (args) => {
      const session = getSession(String(args.project));
      const exec = execute(session, { op: String(args.action), depth: args.depth, from: args.from, since: args.since });
      return makeResult(exec, [], versionMeta(session));
    },
  );

  server.registerTool(
    'anim.reference',
    {
      title: '参考视频复刻闭环',
      description: '把参考视频变成可编辑的 2D 动画工程，并量化复刻程度（P6 + P7 内核）。P6：load 解析元数据/镜头切分/停顿窗/连续音轨；align 把画布、fps、总帧数、镜头表与节拍帧对齐参考片；trace 把指定帧像素色块矢量化为可编辑 path 关键帧；traceRange 逐格描摹整段；frame 直接返回参考帧图片供 AI 观看；onion 返回半透明洋葱皮；compare 渲染工程帧与参考帧并排对照并给出 MAE/匹配率；list 查看参考轨。P7 新增 7 个 action：traceAdaptive 用分块自适应色板描摹单帧（tiles 局部显著性选色汇成唯一统一色板，整帧只标注一次，避免大面积背景吃掉角色细节）；traceAdaptiveRange 按 from/to/step 对整段镜头逐格分块描摹（step=1 即 30fps 1:1 复刻）；ink 给描摹路径补折痕阴影、受光色阶与曲率调制的手绘线宽节奏；track 跨帧色块二部匹配成稳定 role 部件轨迹，并可用 fillGaps 插值补齐中间帧轮廓；plan 按 shots 生成 step/batchSize 分段批次，供全片编排与断点续跑；progress 汇总 completed/failed/metrics 判定收敛（默认 maxMAE 15、minMatch 0.9）；export 把工程帧互导为 svg / sprite / gif 三种格式。复刻能力属于内核：产出可编辑矢量元素与关键帧，不把视频当位图贴上去，也不是视频生成。P8 新增 3 个 action：reference.autoRig 把跨帧部件轨迹自动编译成可编辑骨架与 FK 关节角关键帧（apply/from/to/step/maxBones/minKeyCount/rootByArea/angleScale）；reference.stabilize 跨帧锁定主色、抑制色板漂移与闪烁（from/to/step/lockColors/driftTolerance/window）；reference.motion 块匹配估计帧间运动矢量并补齐空洞（frame/fillGaps/blockSize/searchRadius/step/madThreshold/width/height）。compare 另在 MAE/匹配率之上追加 SSIM/感知MAE/边缘F1 三项专业度量。P9 新增 4 个 action：reference.roi 把描摹色块聚类成角色 ROI 并绑定 head/eye/mouth/ear/body/arm/leg/tail 等语义 role（apply 可写回工程元素，使 posePart/rig.bind 能按语义名操纵），同时把 trackedParts 映射为语义部件；reference.roiRange 按 from/to/step 对整段描摹帧批量绑定并写回 role；reference.inkRhythm 由运动能量包络与节拍保持帧推导逐帧线宽/折痕/墨色透明度曲线，存 reference.inkCurve 供渲染层按帧取值（apply 可执行 style.inkFrame 原子命令）；reference.film 按 8 镜头生成全片成片编排、连续性校验、concat 清单与连续配乐混流参数，存 project.film。',
      inputSchema: loose({
        action: z.enum([
          'reference.load', 'reference.align', 'reference.trace', 'reference.traceRange',
          'reference.list', 'reference.frame', 'reference.onion', 'reference.compare',
          'reference.traceAdaptive', 'reference.traceAdaptiveRange', 'reference.ink',
          'reference.track', 'reference.plan', 'reference.progress', 'reference.export',
          'reference.autoRig', 'reference.stabilize', 'reference.motion',
          'reference.roi', 'reference.roiRange', 'reference.inkRhythm', 'reference.film',
        ]),
        ...projectArg, expectVersion: z.number().optional(),
        from: z.number().optional(), to: z.number().optional(), step: z.number().optional(),
        video: z.string().optional(), path: z.string().optional(),
        framesDir: z.string().optional(), traceWidth: z.number().optional(), traceHeight: z.number().optional(),
        sceneThreshold: z.number().optional(), silenceDb: z.number().optional(), silenceMin: z.number().optional(),
        sampleRate: z.number().optional(),
        frame: z.number().optional(), time: z.number().optional(),
        layerId: z.string().optional(), layerName: z.string().optional(),
        maxColors: z.number().optional(), minArea: z.number().optional(), epsilon: z.number().optional(),
        smooth: z.number().optional(), maxRegions: z.number().optional(),
        mergeDistance: z.number().optional(), smoothPasses: z.number().optional(), outlineSmooth: z.number().optional(),
        exclude: z.array(z.string()).optional(),
        alpha: z.number().optional(), outPath: z.string().optional(),
        // P7 · 分块自适应色板（AdaptivePaletteOptions）
        tiles: z.number().optional(), colorsPerTile: z.number().optional(), totalColors: z.number().optional(),
        detailBoost: z.number().optional(), edgeWeight: z.number().optional(), smallAreaFloor: z.number().optional(),
        scaleX: z.number().optional(), scaleY: z.number().optional(),
        // P7 · 描摹路径上墨（InkOptions）
        lightDir: z.number().optional(), shadowStrength: z.number().optional(), highlightStrength: z.number().optional(),
        baseWidth: z.number().optional(), widthVariance: z.number().optional(), inkColor: z.string().optional(),
        creaseThreshold: z.number().optional(), maxShades: z.number().optional(),
        // P7 · 跨帧部件追踪（TrackOptions）
        maxParts: z.number().optional(), distanceThreshold: z.number().optional(),
        colorTolerance: z.number().optional(), resample: z.number().optional(),
        fillGaps: z.boolean().optional().describe('track 部件轨迹 / motion 运动矢量是否插值补齐中间帧或空洞'),
        // P7 · 分段编排、断点续跑与收敛报告
        batchSize: z.number().optional().describe('plan 每批实际采样帧数'),
        completed: z.array(z.string()).optional().describe('已完成的批次标识，如 shot0:720-839'),
        failed: z.array(z.string()).optional().describe('失败的批次标识'),
        metrics: z.array(z.object({ frame: z.number(), mae: z.number(), matchRatio: z.number() }).loose()).optional().describe('compare 得到的逐帧量化结果'),
        target: z.object({ maxMAE: z.number().optional(), minMatch: z.number().optional() }).loose().optional().describe('收敛目标，默认 {maxMAE:15,minMatch:0.9}'),
        // P7 · 格式互导
        format: z.enum(['svg', 'sprite', 'gif']).optional().describe('export 目标格式'),
        frames: z.array(z.any()).optional().describe('export 指定帧号列表'),
        columns: z.number().optional(), padding: z.number().optional(),
        // P8 · 描摹自动骨架（AutoRigOptions + 引擎写回开关）
        apply: z.boolean().optional().describe('autoRig 是否把生成的骨架与 FK 关节角关键帧写回工程'),
        maxBones: z.number().optional().describe('autoRig 最多骨骼数，默认 12'),
        minKeyCount: z.number().optional().describe('autoRig 部件最少关键帧数，默认 2'),
        rootByArea: z.boolean().optional().describe('autoRig 是否以最大面积部件作根，默认 true'),
        angleScale: z.number().optional().describe('autoRig FK 关节角缩放，默认 1'),
        // P8 · 跨帧色板稳定（TemporalOptions）
        lockColors: z.number().optional().describe('stabilize 锁定的主色数，默认 8'),
        driftTolerance: z.number().optional().describe('stabilize 色板漂移容差，默认 24'),
        window: z.number().optional().describe('stabilize 滑动窗口帧数，默认 3'),
        // P8 · 运动矢量（MotionOptions + 画布尺寸；step/frame/fillGaps 复用上方参数）
        blockSize: z.number().optional().describe('motion 块边长，默认 16'),
        searchRadius: z.number().optional().describe('motion 搜索半径，默认 12'),
        madThreshold: z.number().optional().describe('motion MAD 归一化上限，默认 24'),
        width: z.number().optional().describe('motion 输出画布宽'),
        height: z.number().optional().describe('motion 输出画布高'),
        // P9 · 角色 ROI 语义绑定（SemanticRoiOptions）
        maxRois: z.number().optional().describe('roi 最多角色 ROI 数，默认 6'),
        clusterGap: z.number().optional().describe('roi bbox 聚类间距（工程像素），默认 24'),
        backgroundRatio: z.number().optional().describe('roi 判定为背景的面积占比阈值，默认 0.55'),
        headRatio: z.number().optional().describe('roi 头部判定的纵向比例阈值'),
        // P9 · 逐帧墨线节奏（InkRhythmOptions）
        widthRange: z.number().optional().describe('inkRhythm 快动作线宽收窄幅度 0..1，默认 0.55'),
        foldStrength: z.number().optional().describe('inkRhythm 折痕强度'),
        holdFrames: z.number().optional().describe('inkRhythm 节拍保持帧半径，默认 3'),
        smoothing: z.number().optional().describe('inkRhythm 运动能量滑动平均窗口，默认 3'),
        motionScale: z.number().optional().describe('inkRhythm 折痕随运动的增益，默认 0.8'),
        maxKeys: z.number().optional().describe('inkRhythm 曲线最多关键帧数'),
        motion: z.array(z.any()).optional().describe('inkRhythm 外部运动能量序列 [{frame,energy}]'),
        // P9 · 全片成片编排
        projectPattern: z.string().optional().describe('film 镜头工程路径模板，含 {n} 占位'),
      }),
    },
    async (args) => {
      const session = getSession(String(args.project));
      const action = String(args.action);
      const present = action === 'reference.frame' || action === 'reference.onion' || action === 'reference.compare';
      if (!present) {
        const exec = execute(session, { op: action, ...(args as Record<string, unknown>) });
        return withVersion(session, exec);
      }
      const ref = session.project.reference;
      if (!ref) return withVersion(session, fail('NOT_FOUND', '先执行 reference.load 导入参考片'));
      const frame = args.frame !== undefined ? Number(args.frame) : secToFrame(Number(args.time ?? 0), ref.fps);
      const time = frameToSec(frame, ref.fps);
      try {
        const a = extractRGBA(ref.videoPath, time, ref.traceWidth, ref.traceHeight).data;
        if (action === 'reference.frame') {
          const png = encodePNG(a, ref.traceWidth, ref.traceHeight, String(args.outPath ?? resolve(ref.framesDir, `ref_${frame}.png`)));
          return withVersion(session, {
            ok: true, changed: [], summary: `参考片第 ${frame} 帧（${time.toFixed(2)}s）`,
            value: { frame, time, width: ref.traceWidth, height: ref.traceHeight, path: png },
          }, [{ type: 'image', data: readFileSync(png).toString('base64'), mimeType: 'image/png' }]);
        }
        if (action === 'reference.onion') {
          const skin = onionSkin(a, Number(args.alpha ?? 0.45));
          const png = encodePNG(skin, ref.traceWidth, ref.traceHeight, String(args.outPath ?? resolve(ref.framesDir, `onion_${frame}.png`)));
          return withVersion(session, {
            ok: true, changed: [], summary: `第 ${frame} 帧洋葱皮（alpha ${Number(args.alpha ?? 0.45)}）`,
            value: { frame, time, path: png },
          }, [{ type: 'image', data: readFileSync(png).toString('base64'), mimeType: 'image/png' }]);
        }
        const own = renderRGBA(session.project, frame);
        const b = downsampleRGBA(new Uint8Array(own.data), own.width, own.height, ref.traceWidth, ref.traceHeight);
        const cmp = compareFrames(a, b, ref.traceWidth, ref.traceHeight);
        const rich = richCompare(a, b, ref.traceWidth, ref.traceHeight);
        const sbs = sideBySide(a, b, ref.traceWidth, ref.traceHeight);
        const png = encodePNG(sbs, ref.traceWidth * 2, ref.traceHeight, String(args.outPath ?? resolve(ref.framesDir, `compare_${frame}.png`)));
        return withVersion(session, {
          ok: true, changed: [],
          summary: `第 ${frame} 帧对照：MAE ${cmp.mae.toFixed(1)} / SSIM ${rich.ssim.toFixed(3)} / 匹配率 ${(cmp.matchRatio * 100).toFixed(1)}%`,
          value: { frame, time, ...cmp, ssim: rich.ssim, perceptualMAE: rich.perceptualMAE, edgeF1: rich.edgeF1, path: png },
        }, [{ type: 'image', data: readFileSync(png).toString('base64'), mimeType: 'image/png' }]);
      } catch (error) {
        return withVersion(session, fail('REFERENCE_FAILED', (error as Error).message));
      }
    },
  );

  server.registerResource(
    'dsl-schema',
    'anim://schema/dsl',
    { title: '批处理 DSL 语法', description: '动画批处理 DSL v1 语法与示例', mimeType: 'text/markdown' },
    async uri => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: DSL_DOC }] }),
  );

  server.registerResource(
    'tool-catalog',
    'anim://schema/tools',
    { title: '完整命令目录', description: '所有功能 ID、阶段与 DSL 命令说明', mimeType: 'application/json' },
    async uri => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({ commands: CATALOG, dsl: DSL_DOC }, null, 2) }] }),
  );

  server.registerResource(
    'physics-presets',
    'anim://schema/physics',
    { title: '物理材料预设', description: '材料恢复系数与弹起高度对照表', mimeType: 'application/json' },
    async uri => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({
      formula: '弹起高度 = e² × 落下高度',
      gravity: 'px/s²，卡通感推荐 1800–2600',
      materials: Object.values(MATERIALS).map(m => ({
        name: m.name, label: m.label, restitution: m.restitution,
        reboundHeightRatio: Math.round(m.restitution * m.restitution * 1000) / 1000,
      })),
    }, null, 2) }] }),
  );

  server.registerResource(
    'acting-actions',
    'anim://schema/actions',
    { title: '语义表演动作目录', description: '动画 12 原则驱动的动作编译器：动作名、说明与默认参数', mimeType: 'application/json' },
    async uri => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({
      tool: 'anim.act',
      principles: ['Squash & Stretch(面积守恒)', 'Anticipation', 'Staging', 'Slow In / Slow Out', 'Arcs',
        'Follow Through & Overlapping Action', 'Secondary Action', 'Timing & Spacing', 'Exaggeration', 'Solid Drawing', 'Appeal'],
      usage: 'anim.act({action, root, frame, frames?, dx?, height?, intensity?, expression?, direction?, syllables?, step?})',
      actions: ACTION_CATALOG,
    }, null, 2) }] }),
  );

  server.registerResource(
    'acting-channels',
    'anim://schema/channels',
    { title: '部件通道与次级动作门控', description: '哪些动作允许驱动哪些部件（耳朵只在受冲击/急停事件里动）、通道复位规则', mimeType: 'application/json' },
    async uri => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({
      principle: '次级动作由物理事件触发并阻尼衰减到静止；一个语义动作只写自己拥有的部件通道，动作结束自动复位。',
      channels: ACTION_CHANNELS,
      roleChannel: ROLE_CHANNEL,
      restExample: { transformPart: channelRest('head'), mouth: channelRest('mouthOpen') },
      optOut: 'anim.act({...,reset:false}) 可保留动作末姿态（默认 true，自动写复位关键帧）',
    }, null, 2) }] }),
  );

  server.registerResource(
    'project-document',
    new ResourceTemplate('anim://project/{handle}/doc', { list: undefined }),
    { title: '工程文档', description: '按工程句柄读取完整文档', mimeType: 'application/json' },
    async (uri, variables) => {
      const session = getSession(String(variables.handle));
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(session.project, null, 2) }] };
    },
  );

  server.registerResource(
    'rig-schema', 'anim://schema/rig',
    { title: '骨骼与形变命令目录', description: 'L3 rig.* 命令、默认骨架、蒙皮与 IK 用法', mimeType: 'application/json' },
    async uri => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({
      tool: 'anim.rig',
      actions: ['create', 'list', 'eval', 'pose', 'ik', 'bind', 'deform'],
      defaultBones: ['hip', 'spine', 'head', 'earL', 'earR', 'tail', 'legBL', 'legBR', 'legFL', 'legFR'],
      skinning: 'LBS: p\' = Σ wᵢ · (Worldᵢ(cur) · Worldᵢ(rest)⁻¹) · p',
      ffd: ['bend', 'taper', 'wave'],
      ik: 'CCD 迭代逆运动学，支持任意链长',
      usage: '[["rig.create",{"root":"$C"},{"as":"$R"}],["rig.bind",{"rig":"$R","role":"legFL","bone":"legFL"}],["rig.pose",{"rig":"$R","frame":20,"angles":{"legFL":-40}}]]',
    }, null, 2) }] }),
  );

  server.registerResource(
    'mesh-schema', 'anim://schema/mesh',
    { title: '柔性网格形变命令目录', description: 'P2 quad mesh、关节角曲线、逐顶点权重与极限形变预设', mimeType: 'application/json' },
    async uri => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({
      tool: 'anim.mesh',
      actions: ['limb', 'create', 'pose', 'preset', 'weights', 'bake', 'eval', 'list'],
      presets: MESH_PRESETS,
      principle: '顶点 = P(u) + n(u)·v·halfWidth(u)；P(u) = origin + ∫₀ᵘ (cos φ, sin φ)·L ds，φ 由关节角曲线累计',
      skinning: '可选逐顶点骨骼权重叠加 LBS；求值层每帧从 rest 网格重算，绝不写回文档',
      usage: '[["mesh.limb",{"layerId":"$L","frame":0,"x":320,"y":460,"length":140,"segments":10},{"as":"$M"}],["mesh.preset",{"element":"$M","preset":"bow","frame":20,"frames":24}]]',
      bakeOnlyWrite: 'mesh.bake 是唯一把某帧形变写成普通可编辑 path 的入口',
    }, null, 2) }] }),
  );

  server.registerResource(
    'limbs-schema', 'anim://schema/limbs',
    { title: 'P5 网格化角色肢体与关节曲线', description: '经典角色自带的 quad mesh 四肢/尾巴、语义动作如何编译膝肘弯曲与尾巴行波', mimeType: 'application/json' },
    async uri => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({
      phase: 'P5',
      builtIn: '自定义网格角色 的 legFL/legFR(arm)、legBL/legBR(leg)、tail 由 createHoseMesh 生成，document 只存 rest 网格与关节角关键帧',
      kinds: { arm: '肘部，focus=0.48', leg: '膝部，focus=0.55', tail: '沿轴行波，尾尖相位滞后' },
      compiler: 'core/limbs.ts jointProfile / tailWave / gaitDrive / compileLimb',
      integration: 'anim.act 探测角色内的 mesh 绑定，自动为每个动作生成 mesh.pose 命令（angles[] + stretch + squash），动作结束自动复位到 rest',
      areaConservation: 'squash = 1 / stretch^0.85',
      actions: ['walk', 'run', 'sneak', 'jump', 'land', 'anticipate', 'settle', 'reaction', 'breathe', 'point'],
      inspect: 'anim.mesh({action:"eval", element, frame}) 查看该帧变形轮廓；anim.mesh({action:"list"}) 查看绑定目录',
      manual: 'anim.mesh({action:"pose", element, frame, angles:[...], stretch, squash}) 可手工覆盖某帧关节角',
      usage: 'anim.character({action:"create", type:"cat"}) → anim.act({action:"run", root, frame:0, frames:36, dx:200}) → 四肢自动带膝肘弯曲与尾巴行波',
    }, null, 2) }] }),
  );

  server.registerResource(
    'reference-schema', 'anim://schema/reference',
    { title: 'P6 参考视频复刻闭环', description: '参考视频 → 可编辑工程的工具链：对齐、描摹、洋葱皮、逐帧量化对照', mimeType: 'application/json' },
    async uri => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({
      phase: 'P6', tool: 'anim.reference',
      principle: '复刻能力属于内核：软件提供逐帧参照、色块矢量化与量化对照，AI 用可编辑关键帧重建画面；不是把视频当位图贴上去，也不是视频生成',
      actions: {
        load: 'probeVideo + detectScenes(scene filter) + detectSilence(silencedetect) + extractAudio(连续配乐 WAV) → project.reference',
        align: '画布 / fps / 总帧数 / 镜头表 shots / 停顿 markers / audio.beats / audio.wavPath 与参考片 1:1 对齐',
        trace: 'extractRGBA → quantizePalette(显著性选色+近色合并) → 连通域边界环 → 轮廓平滑 → RDP 抽稀 → Catmull-Rom → shape.addPath 可编辑关键帧',
        traceRange: '按 from/to/step 逐格描摹整段镜头；逐帧替换语义，每帧只保留本帧色块，杜绝元素累积',
        frame: '把任意参考帧作为图片返回，AI 可直接看见并据此作画',
        onion: '半透明洋葱皮底图，用于逐帧描摹',
        compare: '工程帧与参考帧并排图 + MAE / RMSE / 匹配率 / 最差分块',
        list: '查看参考轨状态与已描摹帧',
      },
      parameters: { traceWidth: 320, traceHeight: 180, maxColors: 10, maxRegions: 36, mergeDistance: 34, smoothPasses: 2, outlineSmooth: 2, epsilon: 1.8, smooth: 0.17, sceneThreshold: 0.35, silenceDb: -32, silenceMin: 0.25 },
      workflow: 'load → align → frame(看参考) → trace / anim.act / shape.addPath(逐帧重建) → compare(量化) → 迭代到 MAE 收敛',
      editable: 'trace 产出的是普通 path 元素，可用 element.transform / shape.setFill / keyframe.set / mesh.* / rig.* 继续编辑',
      limits: '按需逐帧描摹；全片 5066 帧一次性全部矢量化会撑爆文档，故不默认全片 trace',
    }, null, 2) }] }),
  );

  server.registerResource(
    'rhythm-schema', 'anim://schema/rhythm',
    { title: '节奏轨与定格窗口', description: 'P4 参考片实测的 24 个 HOLD 停顿窗与节拍吸附', mimeType: 'application/json' },
    async uri => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({
      tool: 'anim.rhythm', actions: ['load', 'list', 'snap'],
      holdWindows: HOLD_WINDOWS,
      method: 'silencedetect=noise=-32dB:d=0.25，窗口是定格笑点与预备动作，不是音频缺失',
      usage: 'anim.rhythm({action:"load"}) → anim.act({...,snap:true,tolerance:3})',
    }, null, 2) }] }),
  );

  server.registerResource(
    'camera-schema', 'anim://schema/camera',
    { title: '相机与分镜命令目录', description: 'L5 camera.* 命令、景别预设与多平面视差', mimeType: 'application/json' },
    async uri => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({
      tool: 'anim.camera', framings: FRAMINGS,
      actions: ['set', 'list', 'eval', 'shot', 'shake', 'push', 'pull', 'pan', 'guides', 'parallax'],
      parallax: '0=完全随相机（前景），1=固定（远景）',
    }, null, 2) }] }),
  );

  server.registerResource(
    'fx-schema', 'anim://schema/fx',
    { title: '特效目录', description: 'L4 fx.* 语义特效与默认参数', mimeType: 'application/json' },
    async uri => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({
      tool: 'anim.fx', actions: [...FX_ACTIONS, 'ink'], catalog: FX_CATALOG,
      renderQualities: ['可变线宽描边', '高斯模糊/发光', '图层景深', '接地阴影', '构图辅助线'],
    }, null, 2) }] }),
  );

  server.registerResource(
    'audio-schema', 'anim://schema/audio',
    { title: '音效预设', description: 'L6 程序化音效目录与音轨时间轴', mimeType: 'application/json' },
    async uri => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({
      tool: 'anim.audio', sounds: soundCatalog(), format: '16-bit PCM WAV, 22050Hz, 单声道',
      sync: '事件按帧对齐，撞击帧与音效峰值误差 ≤1 帧；audio.sync 生成 viseme 口型',
    }, null, 2) }] }),
  );

  server.registerResource(
    'style-schema', 'anim://schema/styles',
    { title: '风格预设与配色脚本', description: 'L7 四套美术方向、配色与造型比例规范', mimeType: 'application/json' },
    async uri => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({
      tool: 'anim.style', presets: styleCatalog(),
      actions: ['list', 'apply', 'script', 'audit'],
      reversible: true,
    }, null, 2) }] }),
  );

  server.registerResource(
    'p7-schema', 'anim://schema/p7',
    { title: 'P7 参考片 1:1 复刻内核', description: '五个内核模块、七个新命令、参数默认值与收敛目标（复刻能力属于内核）', mimeType: 'application/json' },
    async uri => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({
      phase: 'P7',
      tool: 'anim.reference',
      catalogGroup: 'S',
      principle: '复刻能力属于内核：P7 的五个纯函数内核模块经引擎命令暴露，产出可编辑矢量元素、关键帧与稳定部件轨迹；不把视频当位图贴上去，不是视频生成，也不是一次性脚本。',
      modules: {
        adaptivePalette: {
          file: 'packages/core/src/adaptivePalette.ts',
          role: '分块自适应色板：tiles×tiles 局部显著性选色 → 全局显著性排序 + 近色合并 → 唯一统一色板；描摹阶段整帧只标注一次，绝不逐 tile 独立描摹，故无 tile 边界接缝',
          commands: ['reference.traceAdaptive', 'reference.traceAdaptiveRange'],
          defaults: { tiles: 4, colorsPerTile: 4, totalColors: 18, mergeDistance: 22, minArea: '自适应 max(16, w*h*0.0003)', smoothPasses: 2, outlineSmooth: 2, epsilon: 1.8, smooth: 0.17, scaleX: 1, scaleY: 1, exclude: [], maxRegions: 48 },
        },
        inkStyle: {
          file: 'packages/core/src/inkStyle.ts',
          role: '描摹路径后处理：折痕阴影、受光色阶、曲率调制的手绘线宽节奏，输出可直接转 shape.addPath 的 InkRegion[]',
          commands: ['reference.ink'],
          defaults: { lightDir: -Math.PI / 4, shadowStrength: 0.28, highlightStrength: 0.16, baseWidth: 3, widthVariance: 0.45, inkColor: '#1A1A1A', creaseThreshold: 0.62, maxShades: 2 },
        },
        vectorTrack: {
          file: 'packages/core/src/vectorTrack.ts',
          role: '跨帧色块 → 稳定 role 部件轨迹：轮廓相似度、等弧长重采样、循环移位对齐插值、全局最优（成本升序贪心）二部匹配',
          commands: ['reference.track'],
          defaults: { maxParts: 16, distanceThreshold: 120, colorTolerance: 60, resample: 32 },
        },
        replica: {
          file: 'packages/core/src/replica.ts',
          role: '全片 1:1 分段编排：按 scenes 生成 ShotPlan、按 batchSize 拆 FrameBatch、断点进度合并（completed/failed/metrics）与收敛报告',
          commands: ['reference.plan', 'reference.progress'],
          defaults: { step: 1, batchSize: 60, target: 'CONVERGENCE_TARGET' },
        },
        exportFormats: {
          file: 'packages/core/src/exportFormats.ts',
          role: '格式互导：可编辑 SVG path、精灵图集与 cell 坐标表、内核自编码 GIF89a（真实全局色板量化 + 标准 LZW，不依赖 ffmpeg）',
          commands: ['reference.export'],
          defaults: { format: 'svg', columns: 'ceil(sqrt(帧数))', padding: 0, step: 1, loop: 0 },
        },
      },
      actions: {
        'reference.traceAdaptive': '单帧分块自适应色板描摹：frame|time, layerName, maxColors + AdaptivePaletteOptions',
        'reference.traceAdaptiveRange': '按 from/to/step 逐格分块描摹整段镜头：from, to, step + 同上参数',
        'reference.ink': '给描摹路径补折痕阴影/受光调子/手绘线宽节奏：frame|time + InkOptions',
        'reference.track': '跨帧色块部件对应与中间帧轮廓插值：from/to/step + TrackOptions + fillGaps',
        'reference.plan': '按 shots 生成分段批次：step, batchSize',
        'reference.progress': '断点续跑与收敛报告：completed:string[], failed:string[], metrics:{frame,mae,matchRatio}[], target?:{maxMAE,minMatch}',
        'reference.export': 'SVG / 精灵图 / GIF 互导：format:svg|sprite|gif, frame?, frames?, outPath?, columns?, padding?, from?, to?, step?',
      },
      defaults: {
        tiles: 4, colorsPerTile: 4, totalColors: 18, mergeDistance: 22,
        minArea: '自适应 max(16, w*h*0.0003)', smoothPasses: 2, outlineSmooth: 2,
        epsilon: 1.8, smooth: 0.17, scaleX: 1, scaleY: 1, exclude: [], maxRegions: 48,
        lightDir: -Math.PI / 4, shadowStrength: 0.28, highlightStrength: 0.16,
        baseWidth: 3, widthVariance: 0.45, inkColor: '#1A1A1A', creaseThreshold: 0.62, maxShades: 2,
        maxParts: 16, distanceThreshold: 120, colorTolerance: 60, resample: 32, fillGaps: false,
        step: 1, batchSize: 60, completed: [], failed: [], metrics: [],
        format: 'svg', columns: 'ceil(sqrt(帧数))', padding: 0, loop: 0,
      },
      CONVERGENCE_TARGET: { maxMAE: 15, minMatch: 0.9 },
      workflow: 'reference.load → reference.align → reference.plan → 逐批 reference.traceAdaptiveRange（可叠加 reference.ink / reference.track）→ reference.compare 把 mae/matchRatio 写入 reference.progress 的 metrics → 迭代到 CONVERGENCE_TARGET={maxMAE:15,minMatch:0.9} 收敛 → reference.export',
    }, null, 2) }] }),
  );

  server.registerResource(
    'p8-schema', 'anim://schema/p8',
    { title: 'P8 复刻质量深化内核', description: '五个内核模块、三个新命令、默认参数、可变线宽渲染接入点、四项专业度量与「能力属于内核」原则', mimeType: 'application/json' },
    async uri => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({
      phase: 'P8',
      tool: 'anim.reference',
      catalogGroup: 'T',
      principle: '能力属于内核：P8 的五个纯函数内核模块经引擎命令暴露，产出可编辑矢量元素与关键帧；compare 在旧 MAE/匹配率之上补齐专业感知度量；不把视频当位图贴上去，不是视频生成，也不是一次性脚本。',
      modules: {
        autoRig: {
          file: 'packages/core/src/autoRig.ts',
          role: '描摹自动骨架：跨帧部件轨迹按「平均面积 + 轨迹长度×对角线」评分取前 maxBones，按面积定根，换算相对父骨的 FK 局部旋转增量（乘 angleScale），产出可编辑 rig/关键帧',
          commands: ['reference.autoRig'],
          defaults: { apply: false, from: 0, to: 0, step: 1, maxBones: 12, minKeyCount: 2, rootByArea: true, angleScale: 1 },
        },
        paletteTemporal: {
          file: 'packages/core/src/paletteTemporal.ts',
          role: '跨帧色板稳定：滑动窗口内以漂移容差聚类固有色、按覆盖帧数与面积锁定主色，perFrame 重映射消除逐帧色板跳变与闪烁',
          commands: ['reference.stabilize'],
          defaults: { from: 0, to: 0, step: 1, lockColors: 8, driftTolerance: 24, window: 3 },
        },
        compareMetrics: {
          file: 'packages/core/src/compareMetrics.ts',
          role: '专业画质度量：一次展平给出 SSIM（8×8 局部块）/ 感知 MAE（CIE76 ΔE，步长 2 采样）/ 边缘 F1（Sobel + 3×3 容差）/ 通道 MAE 四项，纯函数 O(w·h)，透明像素统一按黑底不透明处理',
          integration: '由 anim.reference 的 reference.compare 呈现分支调用 richCompare(a, b, w, h)，把 ssim / perceptualMAE / edgeF1 并进 value（保留 MAE/RMSE/匹配率/最差分块等旧字段）',
        },
        motionVector: {
          file: 'packages/core/src/motionVector.ts',
          role: '块匹配运动矢量：prev 块在 cur 的 ±searchRadius 内穷举最小 SAD 位移，MAD 归一化置信 + 邻域一致性投票，fillGaps 借相邻矢量补齐空洞，供轮廓形变插值',
          commands: ['reference.motion'],
          defaults: { frame: 0, fillGaps: false, blockSize: 16, searchRadius: 12, step: 2, madThreshold: 24, width: 0, height: 0 },
        },
        variableWidth: {
          file: 'packages/render/src/variableWidth.ts',
          role: '真·带宽多边形可变线宽：drawVariableStroke / variableStrokeSamples 按曲率与压力生成描边带宽多边形（非简单 stroke 缩放）',
          integration: 'packages/render/src/render.ts 顶部 import { drawVariableStroke, variableStrokeSamples }，在 renderCanvas 的 path 描边阶段调用，随 renderPNG / renderRGBA / renderSequence / renderMP4 全链路生效',
        },
      },
      actions: {
        'reference.autoRig': '把跨帧部件轨迹编译成可编辑骨架与 FK 关节角关键帧：apply?, from?, to?, step?, maxBones, minKeyCount, rootByArea, angleScale',
        'reference.stabilize': '跨帧锁定主色、抑制色板漂移与闪烁：from?, to?, step?, lockColors, driftTolerance, window',
        'reference.motion': '块匹配估计帧间运动矢量并补齐空洞：frame, fillGaps?, blockSize, searchRadius, step, madThreshold, width, height',
      },
      defaults: {
        autoRig: { apply: false, step: 1, maxBones: 12, minKeyCount: 2, rootByArea: true, angleScale: 1 },
        stabilize: { step: 1, lockColors: 8, driftTolerance: 24, window: 3 },
        motion: { fillGaps: false, blockSize: 16, searchRadius: 12, step: 2, madThreshold: 24 },
      },
      renderIntegration: {
        module: 'packages/render/src/variableWidth.ts',
        entry: 'packages/render/src/render.ts · import { drawVariableStroke, variableStrokeSamples }；renderCanvas 的 path 描边阶段',
        note: '可变线宽在渲染层以带宽多边形实现，属内核能力而非贴一张位图；与 reference.ink 的手绘线宽节奏参数配合',
      },
      metrics: {
        source: 'core/compareMetrics.ts · richCompare(a, b, w, h): RichMetrics',
        items: ['ssim', 'perceptualMAE', 'edgeF1', 'mae'],
        meaning: { ssim: '局部结构化相似度 [0,1]，1 最像', perceptualMAE: 'CIE76 ΔE 均值，0 最像', edgeF1: 'Sobel 边缘 3×3 容差 F1 [0,1]，1 最像', mae: '通道平均绝对误差 0–255，与 compareFrames.mae 同定义，用于对齐旧基线' },
        compareValueAdded: ['ssim', 'perceptualMAE', 'edgeF1'],
      },
      workflow: 'reference.load → reference.align → reference.traceAdaptive/traceAdaptiveRange 描摹 → reference.stabilize 稳色板 → reference.motion 估计运动矢量 → reference.autoRig 生成可编辑骨架 → reference.compare 读 MAE/SSIM/感知MAE/边缘F1 → 迭代收敛 → reference.export',
    }, null, 2) }] }),
  );

  server.registerResource(
    'p9-schema', 'anim://schema/p9',
    { title: 'P9 语义角色/逐帧墨线/全片成片内核', description: '三个内核模块、四条新命令、语义角色表、默认参数、渲染层接入点与全片成片工作流', mimeType: 'application/json' },
    async uri => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({
      phase: 'P9',
      tool: 'anim.reference',
      catalogGroup: 'U',
      principle: '从「描摹色块」升级为「可动画角色部件」，把上墨节奏与全片成片打通；全片成片帧必须由软件从可编辑工程渲染，不得把参考视频帧当素材贴上去。',
      modules: {
        semanticRoi: {
          file: 'packages/core/src/semanticRoi.ts',
          role: '角色 ROI 语义绑定：剔除超大背景/极碎小域后按 bbox 扩张聚类连通域，再按相对面积、纵向位置、长宽比、明暗、包含关系打分得到语义角色与父层级；bindTrackedParts 把 part_N 轨迹映射为语义部件，结果存 reference.partRoles 供 autoRig 命名骨骼',
          functions: ['detectRois', 'classifyRole', 'bindSemanticRoles', 'bindTrackedParts', 'roleHierarchy', 'roiReport', 'ROLE_PARENT'],
          commands: ['reference.roi', 'reference.roiRange'],
          defaults: { minArea: 0, maxRois: 6, clusterGap: 24, backgroundRatio: 0.55, colorTolerance: 60, headRatio: 0.35, apply: false },
        },
        inkRhythm: {
          file: 'packages/core/src/inkRhythm.ts',
          role: '逐帧墨线节奏：运动能量包络（稀疏能量线性插值 + 滑动平均）+ 节拍保持帧 → 线宽/折痕强度/折痕阈值/墨色透明度曲线；曲线只存一份 reference.inkCurve，渲染层 inkAt 按帧取值',
          functions: ['deriveInkRhythm', 'inkAt', 'holdFrames', 'motionEnvelope', 'inkCommands', 'INK_RHYTHM_DEFAULTS', 'resolveInkOptions'],
          commands: ['reference.inkRhythm', 'style.inkFrame'],
          defaults: { baseWidth: 3, widthRange: 0.55, foldStrength: 0.8, holdFrames: 3, smoothing: 3, motionScale: 0.8 },
        },
        filmAssemble: {
          file: 'packages/core/src/filmAssemble.ts',
          role: '全片成片编排：8 镜头帧区间连续性校验（空档/重叠）、ffmpeg concat 清单、拼接与连续配乐混流参数、时长分段报告',
          functions: ['buildFilmPlan', 'validateContinuity', 'concatListText', 'ffmpegConcatArgs', 'filmReport', 'loadShotsFromReport'],
          commands: ['reference.film'],
          runner: 'examples/full_film.mjs · --out/--shots/--scale/--fps/--no-audio/--plan-only',
        },
      },
      roles: ['background', 'body', 'head', 'eye', 'pupil', 'mouth', 'ear', 'nose', 'brow', 'arm', 'leg', 'hand', 'foot', 'tail', 'prop', 'fx'],
      actions: {
        'reference.roi': '把描摹色块聚类成角色 ROI 并绑定语义 role：frame?, layerName?, apply?, minArea?, maxRois?, clusterGap?, backgroundRatio?, colorTolerance?, headRatio?',
        'reference.roiRange': '按 from/to/step 对整段描摹帧批量做语义 ROI 绑定并写回 role：from, to, step?, apply?, 同上 SemanticRoiOptions',
        'reference.inkRhythm': '由运动能量与节拍推导逐帧墨线曲线：from, to, baseWidth?, widthRange?, foldStrength?, holdFrames?, smoothing?, motionScale?, maxKeys?, apply?, step?, motion?',
        'reference.film': '按 8 镜头生成全片成片编排：outPath?, audioPath?, width?, height?, fps?, projectPattern?',
        'style.inkFrame': '合并单帧墨线关键帧进文档级共享曲线：frame, strokeWidth, foldIntensity, creaseThreshold, inkAlpha, motion?',
      },
      renderIntegration: {
        entry: 'packages/render/src/render.ts · inkModulation(project, frame) → paint(..., ink)',
        note: '以曲线平均线宽为基准做比例缩放，快动作细线/停顿粗线；折痕强度放大 strokeWidthVar，inkAlpha 只作用于描边阶段，不写进元素或关键帧副本',
      },
      workflow: 'reference.load → reference.align → reference.traceAdaptiveRange(逐镜头 step=1) → reference.track → reference.roi(apply:true) → reference.inkRhythm(apply:true) → reference.film → examples/full_film.mjs 渲染帧+拼接+混流连续配乐 → reference.compare 迭代收敛',
    }, null, 2) }] }),
  );

  server.registerPrompt(
    'anim_production_guide',
    {
      title: '商业级动画制作流程（L1–L7 + P2/P3/P4）',
      description: '教 AI 组合柔性网格、骨骼、相机、团块特效、节奏轨与风格预设，做出有表演、有镜头、有质感的成片',
    },
    async () => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text: `# 从「能画」到「能看」的完整制作流程
1) 美术方向先行：anim.style({action:'apply',name:'americanCartoon'}) 统一线宽/配色/背景；用 style.script 拿配色脚本。
2) 角色与表演：anim.character create 建木偶 → anim.act 用语义动作（jump/walk/express/speak/reaction），不要手写线性位移。
3) 柔性形变（P2）：anim.mesh limb 建橡皮管四肢 → pose 用 angles[] 关节角曲线让肢体弯曲、stretch/squash 挤压拉伸；
   preset 一键 rug/ribbon/bow/disc/accordion 极限形变（自带反向 overshoot 与 2 次回弹）；weights 写逐顶点骨骼权重。
   验收：手臂拉长时末端保持原尺寸、头部豁免、折叠成弓形，且 mesh.eval 的轮廓每帧可复现。
4) 骨骼与形变：anim.rig create 生成骨架 → bind 绑定四肢/躯干 → pose 写关节角度，或用 ik 把末端指向目标；rig.deform 做局部 bend/taper 形变。
   验收：挥手时只有手臂弯曲，落地时腹部压扁、耳朵继续下压再回弹。
5) 镜头叙事：anim.camera shot 定义景别，**以稳定固定机位全景为主**，只做少量短推近（参考片几乎不频繁变焦）；
   camera.parallax 给背景层 0.7 视差 + 轻微 blur 造景深。镜头切换点要落在动作节拍上。
6) 动势与质感：快跑加 fx.speedLines 与 fx.smear，落地加 fx.puff 团块烟尘与 fx.flash，碎屑/彩球用 fx.particles 通用发射器，
   惊恐定格用 fx.emotionCloud；跳跃用 fx.groundShadow 让阴影缩小变淡；fx.ink 设 strokeWidthVar≈0.5 得到手绘线宽节奏。
7) 节奏与音频：anim.rhythm load 载入实测 HOLD 停顿窗 → anim.act 用 snap:true 把动作起始帧吸附到节拍 →
   anim.audio add 按帧写脚步/撞击/滑音 → build 合成 WAV（render.video 自动混入 MP4）→ audio.sync 生成 viseme 口型；
   audio.beats 核对撞击帧与音效峰值。
8) 自检与交付：anim.state doc.validate → anim.preview contactSheet 抽帧看构图 → anim.render video 导出 → anim.style audit 查一致性。
所有能力都生成可编辑的元素/关键帧/相机关键帧，不产出不可控的视频帧。` } }] }),
  );

  server.registerPrompt(
    'anim_quickstart',
    {
      title: '动画创作快速上手',
      description: '教 AI 如何发现能力、创建工程、用批处理 DSL 创作动画并渲染交付',
    },
    async () => ({
      messages: [{
        role: 'user' as const,
        content: { type: 'text' as const, text: '使用动画 MCP 创作动画：先调用 anim.capabilities 与 anim.discover 了解能力，再用 anim.project 的 create 拿到工程句柄，然后用一条 anim.exec 提交批处理 DSL 完成绘制、关键帧与渲染，最后调用 anim.state 的 doc.validate 自检，并把渲染出的文件路径告诉我。' },
      }],
    }),
  );

  server.registerPrompt(
    'anim_acting_guide',
    {
      title: '让动画好看的表演规则',
      description: '教 AI 用语义动作而不是手写线性关键帧，说明动画 12 原则如何映射到 API 参数',
    },
    async () => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text: `# 创作有观赏性的动画（不要手写线性位移）
1) 先用 anim.character create 创建矢量木偶，拿到 root 与 parts。
2) 位移/步态/跳跃一律用 anim.act，不要用逐帧 character.pose 线性插值：
   - 行走/奔跑: anim.act({action:'walk'|'run'|'sneak', root, frame, frames, dx})，自动带四肢交替相位、重心起伏、尾巴延迟跟随；耳朵按通道门控保持静止，只有落地/受惊/急停才抖动。
   - 跳跃: anim.act({action:'jump', root, frame, frames:36, dx, height:150})，自动做预备下蹲→拉伸起跳→抛物线→落地压扁→阻尼回稳，且挤压拉伸面积守恒。
   - 反应与表情: anim.act({action:'reaction'|'express', root, frame, expression:'surprised'|'angry'|'happy'|'scared'|'smug'|'dizzy'})。
   - 眼神/口型: anim.act({action:'look', root, frame, direction:'left'}) 与 anim.act({action:'speak', root, frame, frames, syllables:[0.9,0.2,0.7,0.1]})。
   - 待机不要静止: anim.act({action:'breathe', ...}) 或 blink。
3) 节奏：关键动作前后加 anticipate / settle；快动作把 step 设为 1，常规用默认 2（一拍二）。
4) intensity 控制夸张程度，商业卡通常取 1–1.6。
5) 复杂动作可叠加：同一帧区间内先 act 步态，再 act 表情（作用于不同部件，互不覆盖）。
6) 最后 anim.state doc.validate + anim.preview 抽帧自检，再 anim.render video 导出。
动作目录: anim://schema/actions；可用动作: anim.act({action:'list'})。` } }] }),
  );

  server.registerPrompt(
    'anim_batch_pattern',
    {
      title: '批处理 DSL 写法',
      description: '给出 DSL 的结构、引用语法与一个可运行的弹跳球示例',
    },
    async () => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text: DSL_DOC } }] }),
  );

  return server;
}
