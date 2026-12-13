import type {
  AnimElement, Asset, BoneSpec, CameraKey, ChangeRecord, DiffResult, ExecResult, Frame, Geometry,
  Issue, Layer, Marker, Matrix2D, Project, Session, Shot, SoundEvent, Transform, RigSpec,
} from './types.js';
import { applySkin, defaultRigBones, deformGeometry, evalRig, freeFormDeform, geometryBounds, solveIK, sortBones } from './rig.js';
import { expandFX, FX_CATALOG, FX_ACTIONS } from './fx.js';
import { evalCamera, expandCamera, FRAMINGS } from './camera.js';
import { SOUND_NAMES, soundCatalog, writeSoundtrack, expandAudioSync } from './audio.js';
import { applyStyle, auditStyle, styleCatalog, styleScript } from './style.js';
import { resolveRefs } from './refs.js';
import { HOLD_WINDOWS, loadRhythm, rhythmWindows, snapToBeat } from './rhythm.js';
import {
  MATERIALS, bounceTrajectory, getMaterial, jumpTrajectory, simulateRigidBodies,
  springFollowThrough,
} from './physics.js';
import type { PhysicsFrame, RigidBodySpec } from './physics.js';
import { buildCharacter } from './characters.js';
import {
  applyMesh, createHoseMesh, effectiveMesh, meshGeometryAt, meshPointsAt, meshPresetKeys,
  meshStateAt, MESH_PRESETS,
} from './mesh.js';
import type { MeshBinding, MeshJointKey, ReferenceSpec } from './types.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve as resolvePath } from 'node:path';
import {
  detectScenes, detectSilence, extractAudio, extractRGBA, frameToSec,
  probeVideo, quantizePalette, secToFrame, traceFrame,
} from './reference.js';
import type { PaletteColor, PathPoint, TracedRegion } from './reference.js';
import { traceAdaptiveFrame } from './adaptivePalette.js';
import type { AdaptivePaletteOptions, TilePalette } from './adaptivePalette.js';
import { shadeRegions } from './inkStyle.js';
import type { InkOptions } from './inkStyle.js';
import { interpolateContour, trackRegions } from './vectorTrack.js';
import type { FrameRegions, TrackOptions } from './vectorTrack.js';
import { buildAutoRig } from './autoRig.js';
import type { AutoBone, AutoRigOptions } from './autoRig.js';
import { paletteDrift, stabilizePalette } from './paletteTemporal.js';
import type { TemporalOptions } from './paletteTemporal.js';
import { estimateMotion, motionEnergy, warpContour } from './motionVector.js';
import type { MotionOptions, MotionVector } from './motionVector.js';
import {
  CONVERGENCE_TARGET, convergenceReport, emptyProgress, frameBatches,
  mergeProgress, planShots,
} from './replica.js';
import type { FrameBatch, ReplicaProgress, ShotPlan } from './replica.js';
import { encodeGIF, gifPlan, spriteSheet, toSVG } from './exportFormats.js';
import type { VectorShape } from './exportFormats.js';
import type { MeshPreset } from './mesh.js';
// P9：角色语义 ROI / 逐帧墨线节奏 / 全片成片编排
import {
  bindSemanticRoles, bindTrackedParts, roiReport,
} from './semanticRoi.js';
import type { SemanticRoiOptions, SemanticRoiResult, SemanticRole } from './semanticRoi.js';
import { deriveInkRhythm, inkCommands } from './inkRhythm.js';
import type { InkFrameKey, InkRhythmOptions } from './inkRhythm.js';
import { buildFilmPlan, concatListText, ffmpegConcatArgs, filmReport, validateContinuity } from './filmAssemble.js';
import type { FilmOptions, FilmShot } from './filmAssemble.js';

export const clone = <T>(value: T): T => structuredClone(value);

export function defaultTransform(x = 0, y = 0): Transform {
  return { x, y, scaleX: 1, scaleY: 1, rotation: 0, skewX: 0, skewY: 0, anchorX: 0, anchorY: 0 };
}

export function easeAt(name: string | undefined, t: number): number {
  const x = Math.max(0, Math.min(1, t));
  switch (name) {
    case 'easeIn': return x * x;
    case 'easeOut': return 1 - (1 - x) * (1 - x);
    case 'easeInOut': return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2;
    case 'steps': return Math.floor(x * 4) / 4;
    case 'bounceOut': {
      const n = 7.5625, d = 2.75;
      if (x < 1 / d) return n * x * x;
      if (x < 2 / d) { const v = x - 1.5 / d; return n * v * v + 0.75; }
      if (x < 2.5 / d) { const v = x - 2.25 / d; return n * v * v + 0.9375; }
      const v = x - 2.625 / d;
      return n * v * v + 0.984375;
    }
    default: return x;
  }
}

function nextId(project: Project, prefix: string): string {
  const n = (project.meta.counters[prefix] ?? 0) + 1;
  project.meta.counters[prefix] = n;
  return `${prefix}_${n}`;
}

const TRANSFORM_KEYS: Array<keyof Transform> = [
  'x', 'y', 'scaleX', 'scaleY', 'rotation', 'skewX', 'skewY', 'anchorX', 'anchorY',
];

function interpolateTransform(a: Transform, b: Transform, t: number): Transform {
  const out: Transform = { ...a };
  for (const key of TRANSFORM_KEYS) out[key] = a[key] + (b[key] - a[key]) * t;
  return out;
}

/** 本地变换 → 仿射矩阵。顺序与渲染器一致：T(x,y)·R·Skew·S·T(-anchor) */
export function transformToMatrix(t: Transform): Matrix2D {
  const r = (t.rotation * Math.PI) / 180;
  const c = Math.cos(r), s = Math.sin(r);
  const sx = t.scaleX, sy = t.scaleY, kx = t.skewX, ky = t.skewY;
  // R·K·S，K=[[1,kx],[ky,1]]
  const a = sx * (c - s * ky);
  const b = sx * (s + c * ky);
  const cc = sy * (c * kx - s);
  const d = sy * (s * kx + c);
  // T(x,y)·T(anchor)·(R·K·S)·T(-anchor)：绕 anchor 旋转而整体不平移
  const e = t.x + t.anchorX - a * t.anchorX - cc * t.anchorY;
  const f = t.y + t.anchorY - b * t.anchorX - d * t.anchorY;
  return [a, b, cc, d, e, f];
}

export function multiplyMatrix(m: Matrix2D, n: Matrix2D): Matrix2D {
  const [a, b, c, d, e, f] = m;
  const [A, B, C, D, E, F] = n;
  return [
    a * A + c * B, b * A + d * B,
    a * C + c * D, b * C + d * D,
    a * E + c * F + e, b * E + d * F + f,
  ];
}

export interface RenderLayer {
  id: string;
  name: string;
  opacity: number;
  blendMode: string;
  blur: number;
  parallax: number;
  elements: AnimElement[];
}

function keyframesOf(layer: Layer): Frame[] {
  return layer.frames.filter(f => f.type === 'keyframe').sort((a, b) => a.index - b.index);
}

/**
 * 求值某帧的元素集合。
 * skin=true 用于渲染求值（叠加骨骼蒙皮）；编辑路径必须传 { skin:false, clean:true }，
 * 否则蒙皮形变会被写回关键帧、下次求值再次叠加，造成几何逐帧漂移累积。
 * clean=true 会剥离 worldMatrix / effectiveOpacity 等只属于求值副本的派生字段。
 */
function evalElementsForLayer(
  project: Project, layer: Layer, time: number,
  opts: { skin?: boolean; clean?: boolean } = {},
): AnimElement[] {
  const keys = keyframesOf(layer);
  if (!keys.length) return [];
  let k0 = keys[0];
  for (const k of keys) if (k.index <= time) k0 = k; else break;
  const k1 = keys.find(k => k.index > time);
  const base = clone(k0.elements ?? []);
  if (k1) {
    const t = easeAt(k0.easing, (time - k0.index) / Math.max(1, k1.index - k0.index));
    for (const el of base) {
      const other = (k1.elements ?? []).find(e => e.id === el.id);
      if (!other) continue;
      el.transform = interpolateTransform(el.transform, other.transform, t);
      el.opacity = el.opacity + (other.opacity - el.opacity) * t;
    }
  }
  // 父链合成世界矩阵：子元素的本地变换叠加在父节点世界变换之上（支持骨架整体运动）
  const byId = new Map(base.map(el => [el.id, el]));
  const cache = new Map<string, Matrix2D>();
  const opacityCache = new Map<string, number>();
  const worldOf = (el: AnimElement, guard: Set<string>): Matrix2D => {
    const hit = cache.get(el.id);
    if (hit) return hit;
    const local = transformToMatrix(el.transform);
    let world = local;
    if (el.parentId && !guard.has(el.id)) {
      guard.add(el.id);
      const parent = byId.get(el.parentId);
      if (parent) world = multiplyMatrix(worldOf(parent, guard), local);
      guard.delete(el.id);
    }
    cache.set(el.id, world);
    return world;
  };
  // 不透明度也沿父链相乘（角色根节点淡出时，所有部件一起淡出）
  const effOpacityOf = (el: AnimElement, guard: Set<string>): number => {
    const hit = opacityCache.get(el.id);
    if (hit !== undefined) return hit;
    let o = el.opacity;
    if (el.parentId && !guard.has(el.id)) {
      guard.add(el.id);
      const parent = byId.get(el.parentId);
      if (parent) o *= effOpacityOf(parent, guard);
      guard.delete(el.id);
    }
    opacityCache.set(el.id, o);
    return o;
  };
  // L3 骨骼蒙皮 / P2 柔性网格都只在渲染求值副本上形变几何，
  // 文档本身始终保持可编辑的 rest 网格与关节角曲线，绝不累积变形结果。
  if (opts.skin !== false) {
    applySkin(project, base, time);
    applyMesh(project, base, time);
  }
  for (const el of base) {
    if (opts.clean) {
      delete el.worldMatrix;
      delete el.effectiveOpacity;
    } else {
      el.worldMatrix = worldOf(el, new Set());
      el.effectiveOpacity = Math.min(1, Math.max(0, effOpacityOf(el, new Set())));
    }
  }
  return base;
}

export function evaluateFrame(project: Project, frame: number): RenderLayer[] {
  const t = Math.max(0, Math.min(project.durationFrames - 1, frame));
  return [...project.layers]
    .sort((a, b) => a.index - b.index)
    .filter(layer => layer.visible)
    .map(layer => ({
      id: layer.id,
      name: layer.name,
      opacity: layer.opacity,
      blendMode: layer.blendMode,
      blur: layer.blur ?? 0,
      parallax: layer.parallax ?? 0,
      elements: evalElementsForLayer(project, layer, t),
    }));
}

function ensureKeyframe(project: Project, layer: Layer, frame: number): Frame {
  if (layer.locked) throw err('LOCKED', `图层 ${layer.name} 已锁定`, '先解锁图层再编辑');
  const existing = layer.frames.find(f => f.index === frame && f.type === 'keyframe');
  if (existing) return existing;
  const elements = evalElementsForLayer(project, layer, frame, { skin: false, clean: true });
  const created: Frame = { index: frame, type: 'keyframe', elements, easing: 'linear' };
  layer.frames = layer.frames.filter(f => f.index !== frame);
  layer.frames.push(created);
  layer.frames.sort((a, b) => a.index - b.index);
  return created;
}

function findElement(project: Project, id: string): { layer: Layer; frame: Frame; element: AnimElement } | null {
  for (const layer of project.layers) {
    for (const frame of layer.frames) {
      const element = frame.elements?.find(e => e.id === id);
      if (element) return { layer, frame, element };
    }
  }
  return null;
}

function findLayer(project: Project, id: string): Layer {
  const layer = project.layers.find(l => l.id === id);
  if (!layer) throw err('NOT_FOUND', `图层 ${id} 不存在`, '用 layer.list 查看可用图层 ID');
  return layer;
}

function findRig(project: Project, id: string): RigSpec {
  const rig = project.rigs?.find(r => r.id === id);
  if (!rig) throw err('NOT_FOUND', `骨架 ${id} 不存在`, '用 rig.list 查看可用骨架');
  return rig;
}

/**
 * 收集角色子树内的语义部件：沿 parentId 向上追溯，只要能到达 root 就算该角色部件。
 * 支持多层装配（面部部件挂 head、道具挂 head），不再假设所有部件都是 root 的直接子节点。
 */
export function characterParts(project: Project, rootId: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const layer of project.layers) {
    for (const frame of layer.frames) {
      const els = frame.elements ?? [];
      const byId = new Map(els.map(e => [e.id, e]));
      for (const el of els) {
        if (!el.role || el.id === rootId) continue;
        let cur = el, guard = 0, hit = false;
        while (guard++ < 16) {
          const pid = cur.parentId;
          if (!pid) break;
          if (pid === rootId) { hit = true; break; }
          const parent = byId.get(pid);
          if (!parent) break;
          cur = parent;
        }
        if (hit && out[el.role] === undefined) out[el.role] = el.id;
      }
    }
  }
  return out;
}

/** 一个元素在多个关键帧副本里都带网格绑定，写入时必须整体同步（与 rig.bind 同理） */
function allMeshBindings(project: Project, elementId: string): MeshBinding[] {
  const out: MeshBinding[] = [];
  for (const layer of project.layers) for (const f of layer.frames) for (const el of f.elements ?? []) {
    if (el.id === elementId && el.mesh) out.push(el.mesh);
  }
  return out;
}

/**
 * 关节角曲线只写文档级共享表 project.meshKeys[elementId] 一份。
 * 旧实现把曲线复制到每个关键帧副本，在 480 帧 × 10 肢体 × 数百关键帧时
 * 会膨胀成百万级 key 对象，拖垮 clone / 遍历 / 序列化。此处一并清掉旧副本里的 keys。
 */
export function writeMeshKeys(project: Project, elementId: string, keys: MeshJointKey[]): void {
  const frames = new Set(keys.map(k => k.frame));
  const map = (project.meshKeys ??= {});
  const prev = map[elementId] ?? [];
  map[elementId] = [...prev.filter(k => !frames.has(k.frame)), ...keys.map(k => clone(k))]
    .sort((a, b) => a.frame - b.frame);
  for (const mesh of allMeshBindings(project, elementId)) mesh.keys = [];
}

/** 在某骨架的关键帧上叠加角度增量（同帧合并） */
function writeRigKey(rig: RigSpec, frame: number, angles: Record<string, number>, easing?: string): void {
  const known = new Set(rig.bones.map(b => b.id));
  for (const id of Object.keys(angles)) {
    if (!known.has(id)) throw err('INVALID_PARAM', `骨架中不存在骨骼 ${id}`, `可用：${[...known].join('/')}`);
    angles[id] = Number(angles[id]);
    if (!Number.isFinite(angles[id])) throw err('INVALID_PARAM', `骨骼 ${id} 的角度必须是有限数字`);
  }
  const existing = rig.keys.find(k => k.frame === frame);
  if (existing) {
    Object.assign(existing.angles, angles);
    if (easing) existing.easing = easing;
  } else {
    rig.keys.push({ frame, angles, ...(easing ? { easing } : {}) });
    rig.keys.sort((a, b) => a.frame - b.frame);
  }
}

function err(code: string, message: string, hint?: string, retryable = false): Error {
  return Object.assign(new Error(message), { code, hint, retryable });
}

function requireNumber(value: unknown, name: string): number {
  const n = Number(value);
  if (!Number.isFinite(n)) throw err('INVALID_PARAM', `${name} 必须是有限数字`);
  return n;
}

function newElement(project: Project, layer: Layer, frame: number, geometry: Geometry, style: Record<string, unknown>, x = 0, y = 0): AnimElement {
  const kf = ensureKeyframe(project, layer, frame);
  const element: AnimElement = {
    id: nextId(project, 'el'),
    type: geometry.kind === 'text' ? 'text' : 'shape',
    visible: true,
    opacity: 1,
    transform: defaultTransform(x, y),
    geometry,
    style: {
      ...style,
      fill: typeof style.fill === 'string' ? style.fill : (style.gradient || style.radialGradient ? undefined : '#000000'),
      stroke: typeof style.stroke === 'string' ? style.stroke : undefined,
      strokeWidth: typeof style.strokeWidth === 'number' ? style.strokeWidth : undefined,
    } as AnimElement['style'],
  };
  kf.elements!.push(element);
  return element;
}

/** 把物理求解的逐帧轨迹烘焙成图层上的可编辑关键帧 */
function bakePhysicsFrames(
  project: Project,
  layer: Layer,
  elementId: string,
  frames: PhysicsFrame[],
  options: { useX: boolean; useY: boolean; useScale: boolean; useRotation: boolean },
): number {
  let baked = 0;
  for (const pose of frames) {
    if (pose.frame < 0 || pose.frame > project.durationFrames) continue;
    const kf = ensureKeyframe(project, layer, pose.frame);
    let element = kf.elements!.find(e => e.id === elementId);
    if (!element) {
      const evaluated = evalElementsForLayer(project, layer, pose.frame, { skin: false, clean: true }).find(e => e.id === elementId);
      if (!evaluated) continue;
      kf.elements!.push(evaluated);
      element = evaluated;
    }
    if (options.useX) element.transform.x = pose.x;
    if (options.useY) element.transform.y = pose.y;
    if (options.useScale) { element.transform.scaleX = pose.scaleX; element.transform.scaleY = pose.scaleY; }
    if (options.useRotation) element.transform.rotation = pose.rotation;
    baked++;
  }
  return baked;
}

export function newProject(name: string, width: number, height: number, fps: number, durationFrames: number): Project {
  if (!(width > 0 && height > 0) || !(fps > 0) || !(durationFrames > 0)) {
    throw err('INVALID_PARAM', 'width / height / fps / durationFrames 必须为正数');
  }
  const id = `proj_${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
  return {
    id, name, version: 0,
    canvas: { width, height, background: '#FFFFFF' },
    fps, durationFrames,
    layers: [], markers: [], assets: [],
    rigs: [], meshKeys: {}, camera: { keys: [] }, shots: [],
    audio: { events: [], sampleRate: 22050 },
    meta: { counters: { layer: 0, el: 0, marker: 0, asset: 0, rig: 0, shot: 0, sound: 0 } },
  };
}

export function validateProject(project: Project): { ok: boolean; issues: Issue[] } {
  const issues: Issue[] = [];
  const ids = new Set<string>();
  const checkId = (id: string) => {
    if (ids.has(id)) issues.push({ severity: 'error', code: 'DUPLICATE_ID', message: `重复 ID: ${id}` });
    ids.add(id);
  };
  checkId(project.id);
  for (const layer of project.layers) {
    checkId(layer.id);
    if (layer.opacity < 0 || layer.opacity > 1) issues.push({ severity: 'error', code: 'BAD_OPACITY', message: `图层 ${layer.name} 不透明度越界` });
    for (const frame of layer.frames) {
      if (frame.index < 0 || frame.index > project.durationFrames) {
        issues.push({ severity: 'error', code: 'FRAME_OUT_OF_RANGE', message: `图层 ${layer.name} 的帧 ${frame.index} 越界` });
      }
      const frameIds = new Set<string>();
      for (const el of frame.elements ?? []) {
        if (frameIds.has(el.id)) issues.push({ severity: 'error', code: 'DUPLICATE_ID', message: `帧 ${frame.index} 中重复元素 ID: ${el.id}` });
        frameIds.add(el.id);
        if (el.opacity < 0 || el.opacity > 1) issues.push({ severity: 'error', code: 'BAD_OPACITY', message: `元素 ${el.id} 不透明度越界` });
        if (el.style.strokeWidth !== undefined && el.style.strokeWidth < 0) {
          issues.push({ severity: 'warning', code: 'BAD_STROKE', message: `元素 ${el.id} 描边宽度为负` });
        }
      }
    }
  }
  for (const marker of project.markers) {
    checkId(marker.id);
    if (marker.frame < 0 || marker.frame >= project.durationFrames) {
      issues.push({ severity: 'warning', code: 'MARKER_OUT_OF_RANGE', message: `标记 ${marker.label} 越界` });
    }
  }
  for (const asset of project.assets) checkId(asset.id);
  return { ok: !issues.some(i => i.severity === 'error'), issues };
}

function entityMap(project: Project): Map<string, string> {
  const map = new Map<string, string>();
  map.set(project.id, JSON.stringify({ canvas: project.canvas, fps: project.fps, durationFrames: project.durationFrames }));
  for (const layer of project.layers) {
    map.set(layer.id, JSON.stringify({ ...layer, frames: undefined }));
    for (const frame of layer.frames) {
      for (const el of frame.elements ?? []) map.set(el.id, JSON.stringify(el));
    }
  }
  for (const marker of project.markers) map.set(marker.id, JSON.stringify(marker));
  for (const asset of project.assets) map.set(asset.id, JSON.stringify(asset));
  for (const rig of project.rigs ?? []) map.set(rig.id, JSON.stringify(rig));
  map.set('camera', JSON.stringify(project.camera ?? { keys: [] }));
  map.set('shots', JSON.stringify(project.shots ?? []));
  map.set('audio', JSON.stringify(project.audio ?? { events: [] }));
  return map;
}

export function diffProjects(before: Project, after: Project): DiffResult {
  const a = entityMap(before), b = entityMap(after);
  const added: string[] = [], removed: string[] = [], modified: string[] = [];
  for (const [id, value] of b) {
    if (!a.has(id)) added.push(id);
    else if (a.get(id) !== value) modified.push(id);
  }
  for (const id of a.keys()) if (!b.has(id)) removed.push(id);
  return { added, removed, modified };
}

/** 快照保留策略：doc.diff 只需少量近期版本，undo 靠独立 undoStack。限制数量避免长工程 OOM。 */
const SNAPSHOT_LIMIT = 60;

function record(session: Session, before: Project, changed: string[], summary: string): void {
  session.undoStack.push(clone(before));
  if (session.undoStack.length > 100) session.undoStack.shift();
  session.redoStack = [];
  session.project.version += 1;
  session.snapshots.set(session.project.version, clone(session.project));
  if (session.snapshots.size > SNAPSHOT_LIMIT) {
    const oldest = [...session.snapshots.keys()].sort((a, b) => a - b);
    for (const v of oldest.slice(0, session.snapshots.size - SNAPSHOT_LIMIT)) {
      if (v !== 0 && v !== session.project.version) session.snapshots.delete(v);
    }
  }
  const change: ChangeRecord = { version: session.project.version, changed, summary };
  session.changes.push(change);
  if (session.changes.length > 200) session.changes.shift();
  session.dirty = true;
}

export function commitStory(session: Session, next: Project, changed: string[], summary: string): void {
  const before = session.project;
  next.version = before.version;
  session.project = next;
  record(session, before, changed, summary);
}

const MUTATING = new Set([
  'layer.add', 'layer.remove', 'layer.reorder', 'layer.setProps',
  'frame.insert', 'frame.delete', 'frame.setDuration', 'marker.add', 'marker.remove',
  'shape.addRect', 'shape.addEllipse', 'shape.addLine', 'shape.addPath',
  'shape.setFill', 'shape.setStroke', 'brush.draw',
  'text.add', 'text.setContent', 'text.setFont', 'text.setStyle',
  'element.transform', 'element.setOpacity', 'element.setBlend', 'element.setVisible',
  'element.setZ', 'element.duplicate',
  'keyframe.set', 'keyframe.remove', 'keyframe.copy',
  'tween.setEasing', 'undo', 'redo',
  'asset.add', 'asset.remove',
  'physics.bakeBounce', 'physics.bakeJump', 'physics.bakeSpring', 'physics.simulate',
  'character.create', 'character.pose', 'character.posePart',
  'rig.create', 'rig.pose', 'rig.bind', 'rig.deform', 'rig.ik',
  'mesh.limb', 'mesh.create', 'mesh.pose', 'mesh.poseBatch', 'mesh.preset', 'mesh.weights', 'mesh.bake',
  'fx.speedLines', 'fx.smear', 'fx.dust', 'fx.flash', 'fx.groundShadow', 'fx.ink',
  'camera.set', 'camera.shot', 'camera.shake', 'camera.push', 'camera.pull', 'camera.pan',
  'camera.guides', 'camera.parallax',
  'audio.add', 'audio.remove', 'audio.build', 'audio.sync', 'rhythm.load',
  'style.apply',
  'reference.load', 'reference.align', 'reference.trace', 'reference.traceRange',
  'reference.traceAdaptive', 'reference.traceAdaptiveRange', 'reference.ink', 'reference.track',
  'reference.plan', 'reference.progress', 'reference.export',
  // P8：自动骨架 / 跨帧稳定色板 / 运动补偿（三者均登记为写操作）
  'reference.autoRig', 'reference.stabilize', 'reference.motion',
  // P9：语义 ROI 绑定 / 逐帧墨线节奏 / 全片成片编排 / 单帧墨线关键帧
  'reference.roi', 'reference.roiRange', 'reference.inkRhythm', 'reference.film', 'style.inkFrame',
]);

const FX_OPS = new Set((FX_ACTIONS as readonly string[]).filter(a => a !== 'list').map(a => `fx.${a}`));
const COMPILED_OPS = new Set([...FX_OPS, 'camera.shake', 'camera.push', 'camera.pull', 'camera.pan', 'audio.sync']);

function compileOp(op: string, cmd: Record<string, unknown>, project: Project): Array<[string, Record<string, unknown>, { as?: string }?]> {
  if (FX_OPS.has(op)) return expandFX({ ...cmd, action: op.replace(/^fx\./, '') }, project);
  if (op.startsWith('camera.')) return expandCamera(op, cmd, project);
  if (op === 'audio.sync') return expandAudioSync(cmd, project);
  return [];
}

/**
 * 执行入口：FX 语义指令先由内核编译成原子 DSL（与 anim.act 同构），
 * 再逐条执行；整批只记录一次 undo，失败整体回滚。
 */
export function execute(session: Session, cmd: Record<string, unknown>): ExecResult {
  const op = String(cmd.op ?? cmd.action ?? '');
  if (!COMPILED_OPS.has(op)) return executeCore(session, cmd);
  const before = session.batchMode ? null : clone(session.project);
  const prevBatch = session.batchMode;
  session.batchMode = true;
  const names = new Map<string, unknown>();
  const results: Array<{ value?: unknown }> = [];
  const changed: string[] = [];
  try {
    const cmds = compileOp(op, cmd, session.project);
    for (const [command, args, meta] of cmds) {
      const resolved = (resolveRefs(args ?? {}, names, results) ?? {}) as Record<string, unknown>;
      const r = executeCore(session, { op: command, ...resolved });
      if (!r.ok) throw err(r.error?.code ?? 'FX_FAILED', r.summary, r.error?.hint);
      for (const id of r.changed) if (!changed.includes(id)) changed.push(id);
      results.push({ value: r.value ?? r.changed[0] ?? true });
      if (meta?.as) names.set(meta.as.replace(/^\$/, ''), results[results.length - 1].value);
    }
    const summary = `${op} → ${cmds.length} 条可编辑原子命令`;
    session.batchMode = prevBatch;
    if (before) record(session, before, changed, summary);
    return { ok: true, changed, summary, value: { action: op, commands: cmds.length, elements: results.length } };
  } catch (error) {
    session.batchMode = prevBatch;
    if (before) session.project = before;
    const e = error as Error & { code?: string; hint?: string };
    return {
      ok: false, changed: [], summary: e.message,
      error: { code: e.code ?? 'FX_FAILED', message: e.message, hint: e.hint },
    };
  }
}

interface TraceOneResult {
  frame: number; time: number; layerId: string; ids: string[];
  palette: Array<{ hex: string; pixels: number }>;
  regions: Array<{ color: string; area: number; points: number; bbox: { minX: number; minY: number; maxX: number; maxY: number } }>;
  totalRegions: number;
}

interface AdaptiveOneResult extends Omit<TraceOneResult, 'palette'> {
  palette: PaletteColor[];
  tiles: TilePalette[];
}

/** 取得或创建参考轨工作层（描摹层 / 墨线层 / 补间层），同名层复用，避免每帧建层。 */
function referenceLayer(project: Project, defaultName: string, cmd: Record<string, unknown>): Layer {
  let layer = cmd.layerId ? project.layers.find(l => l.id === String(cmd.layerId)) : undefined;
  const name = String(cmd.layerName ?? defaultName);
  if (!layer) layer = project.layers.find(l => l.name === name);
  if (!layer) {
    layer = {
      id: nextId(project, 'layer'), name, type: 'normal',
      index: project.layers.length, visible: true, locked: false, opacity: 1,
      blendMode: 'normal', frames: [],
    };
    project.layers.push(layer);
  }
  return layer;
}

/** 逐帧替换语义：传统动画逐格绘制，清空该帧关键帧，防止前一帧色块累积叠成一团。 */
function resetFrame(project: Project, layer: Layer, frame: number): void {
  const kf = ensureKeyframe(project, layer, frame);
  kf.elements = [];
}

/** 描摹结果 → 可编辑 path 关键帧：trace / traceRange / traceAdaptive / traceAdaptiveRange 共用内核。 */
function writeTracedFrame(
  project: Project, ref: ReferenceSpec, frame: number, cmd: Record<string, unknown>,
  source: { palette: PaletteColor[]; regions: TracedRegion[]; totalRegions?: number },
): TraceOneResult {
  const layer = referenceLayer(project, '描摹层', cmd);
  resetFrame(project, layer, frame);
  const ids: string[] = [];
  for (const region of source.regions) {
    const el = newElement(project, layer, frame,
      { kind: 'path', points: region.points, closed: true },
      { fill: region.color, fixedColor: true }, 0, 0);
    ids.push(el.id);
  }
  ref.tracedFrames[String(frame)] = ids;
  return {
    frame, time: frameToSec(frame, ref.fps), layerId: layer.id, ids,
    palette: source.palette.map(p => ({ hex: p.hex, pixels: p.pixels })),
    regions: source.regions.map(r => ({
      color: r.color, area: Math.round(r.area), points: r.points.length, bbox: r.bbox,
    })),
    totalRegions: source.totalRegions ?? source.regions.length,
  };
}

/** 单帧描摹：参考像素 → 可编辑 path 关键帧。trace / traceRange 共用同一套内核逻辑。 */
function traceOneFrame(project: Project, ref: ReferenceSpec, frame: number, cmd: Record<string, unknown>): TraceOneResult {
  if (frame < 0 || frame > ref.frames) throw err('INVALID_PARAM', `帧号 ${frame} 超出参考片范围`);
  const time = frameToSec(frame, ref.fps);
  const { data } = extractRGBA(ref.videoPath, time, ref.traceWidth, ref.traceHeight);
  const traced = traceFrame(data, ref.traceWidth, ref.traceHeight, {
    maxColors: Number(cmd.maxColors ?? 10),
    mergeDistance: cmd.mergeDistance !== undefined ? Number(cmd.mergeDistance) : undefined,
    smoothPasses: cmd.smoothPasses !== undefined ? Number(cmd.smoothPasses) : undefined,
    outlineSmooth: cmd.outlineSmooth !== undefined ? Number(cmd.outlineSmooth) : undefined,
    minArea: cmd.minArea !== undefined ? Number(cmd.minArea) : undefined,
    epsilon: cmd.epsilon !== undefined ? Number(cmd.epsilon) : undefined,
    smooth: cmd.smooth !== undefined ? Number(cmd.smooth) : undefined,
    exclude: Array.isArray(cmd.exclude) ? (cmd.exclude as unknown[]).map(String) : undefined,
    scaleX: ref.width / ref.traceWidth, scaleY: ref.height / ref.traceHeight,
  });
  const limit = Number(cmd.maxRegions ?? 36);
  return writeTracedFrame(project, ref, frame, cmd, {
    palette: traced.palette,
    regions: traced.regions.slice(0, limit),
    totalRegions: traced.regions.length,
  });
}

/** 从命令参数构造 AdaptivePaletteOptions：只在字段有值时赋值，保留模块默认值。 */
function adaptiveOptions(cmd: Record<string, unknown>, ref: ReferenceSpec): AdaptivePaletteOptions {
  const opts: AdaptivePaletteOptions = {
    // 描摹分辨率 → 工程画布的坐标映射，与 traceOneFrame 保持一致；cmd 可显式覆盖
    scaleX: ref.width / ref.traceWidth, scaleY: ref.height / ref.traceHeight,
  };
  const numeric: Array<keyof AdaptivePaletteOptions> = [
    'tiles', 'colorsPerTile', 'totalColors', 'mergeDistance', 'minArea',
    'smoothPasses', 'outlineSmooth', 'epsilon', 'smooth', 'scaleX', 'scaleY', 'maxRegions',
    'detailBoost', 'edgeWeight', 'smallAreaFloor',
  ];
  for (const key of numeric) {
    if (cmd[key] !== undefined) (opts as Record<string, unknown>)[key] = Number(cmd[key]);
  }
  // maxColors 为旧命令兼容名：仅在没有显式 totalColors 时映射
  if (cmd.totalColors === undefined && cmd.maxColors !== undefined) opts.totalColors = Number(cmd.maxColors);
  if (Array.isArray(cmd.exclude)) opts.exclude = (cmd.exclude as unknown[]).map(String);
  return opts;
}

/** 分块自适应色板单帧描摹：traceAdaptive / traceAdaptiveRange 共用。 */
function traceAdaptiveOneFrame(
  project: Project, ref: ReferenceSpec, frame: number, cmd: Record<string, unknown>,
): AdaptiveOneResult {
  if (frame < 0 || frame > ref.frames) throw err('INVALID_PARAM', `帧号 ${frame} 超出参考片范围`);
  const time = frameToSec(frame, ref.fps);
  const { data } = extractRGBA(ref.videoPath, time, ref.traceWidth, ref.traceHeight);
  const traced = traceAdaptiveFrame(data, ref.traceWidth, ref.traceHeight, adaptiveOptions(cmd, ref));
  const result = writeTracedFrame(project, ref, frame, cmd, traced);
  return {
    ...result, palette: traced.palette, tiles: traced.tiles,
  };
}

/** path 元素 → TracedRegion：面积用鞋带公式还原，bbox 由锚点计算。 */
function elementToRegion(element: AnimElement): TracedRegion | null {
  const geo = element.geometry;
  if (geo.kind !== 'path' || !Array.isArray(geo.points) || geo.points.length < 3) return null;
  const pts = geo.points;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, cross = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i] ?? { x: 0, y: 0 };
    const q = pts[(i + 1) % pts.length] ?? { x: 0, y: 0 };
    minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
    cross += p.x * q.y - q.x * p.y;
  }
  if (!Number.isFinite(minX)) return null;
  const fill = element.style.fill;
  return {
    color: typeof fill === 'string' ? fill : '#000000',
    points: pts.map(p => ({ ...p })),
    area: Math.abs(cross) / 2,
    bbox: { minX, minY, maxX, maxY },
  };
}

/** 取某帧描摹出的区域：优先 tracedFrames 中登记的元素 ID，回退到描摹层该帧关键帧。 */
function frameRegions(project: Project, frame: number, layerName: string): TracedRegion[] {
  const pool: Array<{ layer: Layer; element: AnimElement }> = [];
  for (const layer of project.layers) {
    const kf = layer.frames.find(f => f.index === frame && f.type === 'keyframe');
    for (const element of kf?.elements ?? []) pool.push({ layer, element });
  }
  const ids = project.reference?.tracedFrames[String(frame)] ?? [];
  const wanted = pool.filter(p => ids.includes(p.element.id) && p.element.geometry.kind === 'path');
  const chosen = wanted.length
    ? ids.map(id => wanted.find(p => p.element.id === id)).filter((p): p is { layer: Layer; element: AnimElement } => !!p)
    : pool.filter(p => p.layer.name === layerName && p.element.geometry.kind === 'path');
  const out: TracedRegion[] = [];
  for (const p of chosen) {
    const region = elementToRegion(p.element);
    if (region) out.push(region);
  }
  return out;
}

/** 从命令参数构造 InkOptions：只对传入字段赋值。 */
function inkOptions(cmd: Record<string, unknown>): InkOptions {
  const opts: InkOptions = {};
  const numeric: Array<keyof InkOptions> = [
    'lightDir', 'shadowStrength', 'highlightStrength', 'baseWidth',
    'widthVariance', 'creaseThreshold', 'maxShades',
  ];
  for (const key of numeric) {
    if (cmd[key] !== undefined) (opts as Record<string, unknown>)[key] = Number(cmd[key]);
  }
  if (cmd.inkColor !== undefined) opts.inkColor = String(cmd.inkColor);
  return opts;
}

/** 从命令参数构造 TrackOptions：只对传入字段赋值。 */
function trackOptions(cmd: Record<string, unknown>): TrackOptions {
  const opts: TrackOptions = {};
  const numeric: Array<keyof TrackOptions> = ['maxParts', 'distanceThreshold', 'colorTolerance', 'resample'];
  for (const key of numeric) {
    if (cmd[key] !== undefined) (opts as Record<string, unknown>)[key] = Number(cmd[key]);
  }
  return opts;
}

/** 参考轨命令的帧号解析：frame 优先，否则由 time 秒换算。 */
function referenceFrame(ref: ReferenceSpec, cmd: Record<string, unknown>): number {
  return cmd.frame !== undefined
    ? requireNumber(cmd.frame, 'frame')
    : secToFrame(Number(cmd.time ?? 0), ref.fps);
}

/** 参考轨命令的帧区间解析，统一做边界收敛与步长下限。 */
function referenceRange(ref: ReferenceSpec, cmd: Record<string, unknown>, defaultStep: number, defaultSpan: number): { from: number; to: number; step: number } {
  const from = Math.max(0, Math.floor(Number(cmd.from ?? 0)));
  const to = Math.min(ref.frames - 1, Math.floor(Number(cmd.to ?? from + defaultSpan)));
  const step = Math.max(1, Math.floor(Number(cmd.step ?? defaultStep)));
  if (to < from) throw err('INVALID_PARAM', 'to 必须不小于 from');
  return { from, to, step };
}

/* ── P8 内核接入辅助 ─────────────────────────────────────────── */

/** 从命令参数构造 AutoRigOptions：只对传入字段赋值，保留模块默认值。 */
function autoRigOptions(cmd: Record<string, unknown>): AutoRigOptions {
  const opts: AutoRigOptions = {};
  for (const key of ['maxBones', 'minKeyCount', 'angleScale'] as Array<keyof AutoRigOptions>) {
    if (cmd[key] !== undefined) (opts as Record<string, unknown>)[key] = Number(cmd[key]);
  }
  if (cmd.rootByArea !== undefined) {
    opts.rootByArea = cmd.rootByArea === true || cmd.rootByArea === 'true' || cmd.rootByArea === 1;
  }
  return opts;
}

/** 从命令参数构造 TemporalOptions：只对传入字段赋值。 */
function temporalOptions(cmd: Record<string, unknown>): TemporalOptions {
  const opts: TemporalOptions = {};
  for (const key of ['lockColors', 'driftTolerance', 'window'] as Array<keyof TemporalOptions>) {
    if (cmd[key] !== undefined) (opts as Record<string, unknown>)[key] = Number(cmd[key]);
  }
  return opts;
}

/** 从命令参数构造 MotionOptions：只对传入字段赋值。 */
function motionOptions(cmd: Record<string, unknown>): MotionOptions {
  const opts: MotionOptions = {};
  for (const key of ['blockSize', 'searchRadius', 'step', 'madThreshold'] as Array<keyof MotionOptions>) {
    if (cmd[key] !== undefined) (opts as Record<string, unknown>)[key] = Number(cmd[key]);
  }
  return opts;
}

/* ── P9 内核接入辅助 ─────────────────────────────────────────── */

/** 从命令参数构造 SemanticRoiOptions：只对传入字段赋值。 */
function semanticOptions(cmd: Record<string, unknown>): SemanticRoiOptions {
  const opts: SemanticRoiOptions = {};
  for (const key of ['minArea', 'maxRois', 'clusterGap', 'backgroundRatio', 'colorTolerance', 'headRatio'] as Array<keyof SemanticRoiOptions>) {
    if (cmd[key] !== undefined) (opts as Record<string, unknown>)[key] = Number(cmd[key]);
  }
  return opts;
}

/** 从命令参数构造 InkRhythmOptions：只对传入字段赋值。 */
function inkRhythmOptions(cmd: Record<string, unknown>): InkRhythmOptions {
  const opts: InkRhythmOptions = {};
  for (const key of ['baseWidth', 'widthRange', 'foldStrength', 'holdFrames', 'smoothing', 'motionScale', 'maxKeys'] as Array<keyof InkRhythmOptions>) {
    if (cmd[key] !== undefined) (opts as Record<string, unknown>)[key] = Number(cmd[key]);
  }
  return opts;
}

/** 跨帧部件轨迹 → 逐帧运动能量（相邻 key 的 bbox 中心位移，按区间最大值归一）。 */
function motionFromParts(parts: NonNullable<ReferenceSpec['trackedParts']>): Array<{ frame: number; energy: number }> {
  const acc = new Map<number, number>();
  for (const part of parts) {
    const keys = [...(part.keys ?? [])].sort((a, b) => a.frame - b.frame);
    for (let i = 1; i < keys.length; i++) {
      const a = keys[i - 1], b = keys[i];
      if (!a || !b) continue;
      const ax = (a.bbox.minX + a.bbox.maxX) / 2, ay = (a.bbox.minY + a.bbox.maxY) / 2;
      const bx = (b.bbox.minX + b.bbox.maxX) / 2, by = (b.bbox.minY + b.bbox.maxY) / 2;
      const d = Math.hypot(bx - ax, by - ay);
      acc.set(b.frame, Math.max(acc.get(b.frame) ?? 0, d));
    }
  }
  const max = [...acc.values()].reduce((m, d) => Math.max(m, d), 0) || 1;
  return [...acc.entries()].sort((a, b) => a[0] - b[0])
    .map(([frame, d]) => ({ frame, energy: d / max }));
}

/** 从命令参数构造 FilmOptions：只对传入字段赋值。 */
function filmOptions(cmd: Record<string, unknown>, ref: ReferenceSpec): FilmOptions {
  const opts: FilmOptions = { width: ref.width, height: ref.height, fps: ref.fps };
  for (const key of ['width', 'height', 'fps'] as Array<'width' | 'height' | 'fps'>) {
    if (cmd[key] !== undefined) opts[key] = Number(cmd[key]);
  }
  if (typeof cmd.outPath === 'string' && cmd.outPath) opts.outPath = cmd.outPath;
  if (typeof cmd.audioPath === 'string' && cmd.audioPath) opts.audioPath = cmd.audioPath;
  else if (ref.audioPath) opts.audioPath = ref.audioPath;
  return opts;
}

/** 与 autoRig.ts 的 baseOf 同规则：role → 合法 $ref 基名。 */
function refBase(role: string): string {
  return String(role ?? '').replace(/[^A-Za-z0-9_]/g, '_').replace(/^_+/, '');
}

/**
 * 工程内真实 element id 索引：占位名（root / 净化后的 role / 元素 id）→ id。
 * 同一元素在多个关键帧副本中出现时只登记一次；同 role 的多个元素依次登记为
 * base、base_1、base_2…，与 autoRig.ts 的 unique() 去重规则对应。
 */
function elementRefIndex(project: Project): Map<string, string> {
  const out = new Map<string, string>();
  const seen = new Map<string, number>();
  const visited = new Set<string>();
  let rootId = '';
  for (const layer of project.layers) {
    for (const frame of layer.frames) {
      for (const el of frame.elements ?? []) {
        if (visited.has(el.id)) continue;
        visited.add(el.id);
        out.set(el.id, el.id);
        if (el.role === 'root' && !rootId) rootId = el.id;
        if (!el.role) continue;
        const base = refBase(el.role);
        if (!base) continue;
        const n = seen.get(base) ?? 0;
        const key = n === 0 ? base : `${base}_${n}`;
        seen.set(base, n + 1);
        if (!out.has(key)) out.set(key, el.id);
        if (!out.has(el.role)) out.set(el.role, el.id);
      }
    }
  }
  // $root 优先指向真正的角色根节点（rig.create 要求 element.role === 'root'）
  if (rootId) out.set('root', rootId);
  return out;
}

/** 布尔参数统一解析（MCP 侧可能传布尔、'true' 字符串或 1）。 */
function boolParam(value: unknown): boolean {
  return value === true || value === 'true' || value === 1;
}

function executeCore(session: Session, cmd: Record<string, unknown>): ExecResult {
  const op = String(cmd.op ?? cmd.action ?? '');
  const project = session.project;
  const changed: string[] = [];
  // 批处理模式不做逐命令工程克隆（大工程下 O(n²) 内存），由 runDSL 整批记录一次 undo
  const before = MUTATING.has(op) && !session.batchMode ? clone(project) : null;
  let summary = '';
  let value: unknown;

  const mark = (...ids: string[]) => { for (const id of ids) if (!changed.includes(id)) changed.push(id); };

  try {
    switch (op) {
      case 'layer.add': {
        const layer: Layer = {
          id: nextId(project, 'layer'),
          name: String(cmd.name ?? 'Layer'),
          type: (cmd.type as Layer['type']) ?? 'normal',
          index: Number(cmd.index ?? project.layers.length),
          visible: cmd.visible !== false,
          locked: cmd.locked === true,
          opacity: Number(cmd.opacity ?? 1),
          blendMode: (cmd.blendMode as Layer['blendMode']) ?? 'normal',
          frames: [],
        };
        project.layers.push(layer);
        mark(layer.id);
        summary = `新增图层 ${layer.name}`;
        value = layer.id;
        break;
      }
      case 'layer.remove': {
        const id = String(cmd.id ?? cmd.layerId);
        const layer = findLayer(project, id);
        if (layer.locked && cmd.force !== true) throw err('LOCKED', `图层 ${layer.name} 已锁定`);
        project.layers = project.layers.filter(l => l.id !== id);
        mark(id);
        summary = `删除图层 ${layer.name}`;
        break;
      }
      case 'layer.reorder': {
        const layer = findLayer(project, String(cmd.id ?? cmd.layerId));
        layer.index = requireNumber(cmd.toIndex, 'toIndex');
        mark(layer.id);
        summary = `调整图层 ${layer.name} 的 z 序为 ${layer.index}`;
        break;
      }
      case 'layer.setProps': {
        const layer = findLayer(project, String(cmd.id ?? cmd.layerId));
        const props = (cmd.props ?? {}) as Record<string, unknown>;
        for (const key of ['name', 'visible', 'locked', 'opacity', 'blendMode'] as const) {
          if (key in props) (layer as unknown as Record<string, unknown>)[key] = props[key];
        }
        mark(layer.id);
        summary = `更新图层 ${layer.name} 属性`;
        break;
      }
      case 'layer.get': {
        const layer = findLayer(project, String(cmd.id ?? cmd.layerId));
        value = cmd.detail === 'frames' ? layer : { ...layer, frames: layer.frames.map(f => ({ index: f.index, type: f.type })) };
        summary = `读取图层 ${layer.name}`;
        break;
      }
      case 'layer.list': {
        value = project.layers.map(l => ({ id: l.id, name: l.name, type: l.type, index: l.index, visible: l.visible, locked: l.locked, opacity: l.opacity, frameCount: l.frames.length }));
        summary = `列出 ${project.layers.length} 个图层`;
        break;
      }
      case 'frame.insert': {
        const layer = findLayer(project, String(cmd.layerId ?? cmd.id));
        const frame = requireNumber(cmd.frame, 'frame');
        if (frame < 0 || frame > project.durationFrames) throw err('INVALID_PARAM', '帧号越界');
        for (const f of layer.frames) if (f.index >= frame) f.index += 1;
        layer.frames.push({ index: frame, type: (cmd.type as Frame['type']) ?? 'empty', duration: Number(cmd.duration ?? 1) });
        layer.frames.sort((a, b) => a.index - b.index);
        mark(layer.id);
        summary = `在图层 ${layer.name} 的第 ${frame} 帧插入帧`;
        break;
      }
      case 'frame.delete': {
        const layer = findLayer(project, String(cmd.layerId ?? cmd.id));
        const frame = requireNumber(cmd.frame, 'frame');
        const count = Number(cmd.count ?? 1);
        layer.frames = layer.frames.filter(f => f.index < frame || f.index >= frame + count)
          .map(f => (f.index >= frame + count ? { ...f, index: f.index - count } : f));
        mark(layer.id);
        summary = `删除图层 ${layer.name} 第 ${frame} 帧起的 ${count} 帧`;
        break;
      }
      case 'frame.setDuration': {
        const layer = findLayer(project, String(cmd.layerId ?? cmd.id));
        const frame = layer.frames.find(f => f.index === Number(cmd.frame));
        if (!frame) throw err('NOT_FOUND', `第 ${cmd.frame} 帧不存在`);
        frame.duration = requireNumber(cmd.duration, 'duration');
        mark(layer.id);
        summary = `设置帧持续时长为 ${frame.duration}`;
        break;
      }
      case 'marker.add': {
        const marker: Marker = { id: nextId(project, 'marker'), frame: requireNumber(cmd.frame, 'frame'), label: String(cmd.label ?? ''), color: typeof cmd.color === 'string' ? cmd.color : undefined };
        project.markers.push(marker);
        mark(marker.id);
        summary = `新增标记 ${marker.label}`;
        value = marker.id;
        break;
      }
      case 'marker.remove': {
        const id = String(cmd.id ?? cmd.markerId);
        const marker = project.markers.find(m => m.id === id);
        if (!marker) throw err('NOT_FOUND', `标记 ${id} 不存在`);
        project.markers = project.markers.filter(m => m.id !== id);
        mark(id);
        summary = `删除标记 ${marker.label}`;
        break;
      }
      case 'shape.addRect':
      case 'shape.addEllipse':
      case 'shape.addLine':
      case 'shape.addPath':
      case 'text.add': {
        const layer = findLayer(project, String(cmd.layerId ?? cmd.layer));
        const frame = requireNumber(cmd.frame, 'frame');
        const style = (cmd.style ?? { fill: cmd.fill, stroke: cmd.stroke, strokeWidth: cmd.strokeWidth }) as Record<string, unknown>;
        let geometry: Geometry;
        let x = Number(cmd.x ?? 0), y = Number(cmd.y ?? 0);
        if (op === 'shape.addRect') {
          geometry = { kind: 'rect', x: 0, y: 0, w: requireNumber(cmd.w ?? cmd.width, 'w'), h: requireNumber(cmd.h ?? cmd.height, 'h'), radius: Number(cmd.radius ?? 0) };
        } else if (op === 'shape.addEllipse') {
          geometry = { kind: 'ellipse', x: 0, y: 0, rx: requireNumber(cmd.rx, 'rx'), ry: requireNumber(cmd.ry, 'ry') };
        } else if (op === 'shape.addLine') {
          geometry = { kind: 'line', x1: Number(cmd.x1 ?? 0), y1: Number(cmd.y1 ?? 0), x2: Number(cmd.x2 ?? 0), y2: Number(cmd.y2 ?? 0) };
          x = 0; y = 0;
        } else if (op === 'shape.addPath') {
          const points = (cmd.points ?? []) as Array<{ x: number; y: number; inX?: number; inY?: number; outX?: number; outY?: number }>;
          if (!Array.isArray(points) || points.length < 2) throw err('INVALID_PARAM', '路径至少需要 2 个点');
          geometry = { kind: 'path', points: clone(points), closed: cmd.closed === true };
          x = 0; y = 0;
        } else {
          geometry = { kind: 'text', content: String(cmd.content ?? ''), fontFamily: typeof cmd.fontFamily === 'string' ? cmd.fontFamily : undefined, fontSize: Number(cmd.fontSize ?? 24), align: (cmd.align as 'left' | 'center' | 'right') ?? 'left' };
        }
        const element = newElement(project, layer, frame, geometry, style, x, y);
        if (cmd.fxRole) element.fxRole = String(cmd.fxRole);
        if (cmd.role) element.role = String(cmd.role);
        mark(layer.id, element.id);
        summary = `新增 ${geometry.kind} 元素`;
        value = element.id;
        break;
      }
      case 'character.create': {
        const layer = findLayer(project, String(cmd.layerId ?? cmd.layer));
        const frame = requireNumber(cmd.frame, 'frame');
        const spec = buildCharacter(String(cmd.type ?? cmd.characterType ?? 'cat'));
        const root = newElement(project, layer, frame, { kind: 'group' }, {}, Number(cmd.x ?? 0), Number(cmd.y ?? 0));
        root.type = 'group';
        root.role = 'root';
        if (cmd.scale !== undefined) root.transform.scaleX = root.transform.scaleY = Number(cmd.scale);
        if (cmd.flipX === true) root.transform.scaleX *= -1;
        const parts: Record<string, string> = { root: root.id };
        const created: Array<{ part: (typeof spec.parts)[number]; el: AnimElement }> = [];
        for (const part of spec.parts) {
          const el = newElement(project, layer, frame, part.geometry, part.style as Record<string, unknown>);
          el.parentId = root.id;
          el.role = part.role;
          if (part.transform) Object.assign(el.transform, part.transform);
          // P5：角色自带的可变形肢体（rest 网格 + 关节角曲线），随角色一起创建
          if (part.mesh) el.mesh = clone(part.mesh);
          parts[part.role] = el.id;
          created.push({ part, el });
        }
        // 层级装配：面部部件与道具挂到 head 之下，头部旋转/位移时整体跟随，避免五官漂浮
        for (const { part, el } of created) {
          if (part.attachTo && parts[part.attachTo]) el.parentId = parts[part.attachTo];
        }
        mark(layer.id, root.id);
        // 关键帧保存的是「完整元素集合快照」。若角色创建时图层已存在更晚的关键帧，
        // 只把元素加进当前帧会让角色在后续帧凭空消失（anim.act 报「角色在该帧不存在」）。
        // 因此把整棵角色子树补进所有 index >= frame 的既有关键帧（保留各帧已有的变换）。
        const born = [root, ...created.map(({ el }) => el)];
        for (const f of layer.frames) {
          if (f.type !== 'keyframe' || f.index <= frame) continue;
          const have = new Set((f.elements ?? []).map(e => e.id));
          for (const el of born) {
            if (!have.has(el.id)) {
              (f.elements ??= []).push(clone(el));
              have.add(el.id);
            }
          }
        }
        const limbs = created.filter(({ el }) => el.mesh).map(({ part, el }) => ({
          role: part.role, element: el.id, kind: part.mesh?.kind ?? null, segments: part.mesh?.segments ?? 0,
        }));
        summary = `创建角色 ${spec.name}（${spec.parts.length} 部件 / ${limbs.length} 条柔性网格肢体）`;
        value = { root: root.id, parts, type: spec.type, name: spec.name, height: spec.height, limbs };
        break;
      }
      case 'character.pose': {
        const rootId = String(cmd.root ?? cmd.character ?? cmd.id ?? cmd.element);
        const hit = findElement(project, rootId);
        if (!hit) throw err('NOT_FOUND', `角色根节点 ${rootId} 不存在`);
        const frame = Number(cmd.frame ?? hit.frame.index);
        const kf = ensureKeyframe(project, hit.layer, frame);
        let root = kf.elements!.find(e => e.id === rootId);
        if (!root) {
          const evaluated = evalElementsForLayer(project, hit.layer, frame, { skin: false, clean: true }).find(e => e.id === rootId);
          if (!evaluated) throw err('NOT_FOUND', `角色在该帧不存在`);
          kf.elements!.push(evaluated);
          root = evaluated;
        }
        for (const key of ['x', 'y', 'scaleX', 'scaleY', 'rotation', 'skewX', 'skewY', 'anchorX', 'anchorY'] as Array<keyof Transform>) {
          if (cmd[key] !== undefined) root.transform[key] = Number(cmd[key]);
        }
        if (cmd.opacity !== undefined) root.opacity = Number(cmd.opacity);
        if (cmd.easing !== undefined) kf.easing = String(cmd.easing);
        mark(hit.layer.id, rootId);
        summary = `设置角色位姿 @${frame}`;
        break;
      }
      case 'character.posePart': {
        const rawPart = cmd.part ?? cmd.element ?? cmd.id;
        const partId = rawPart === undefined || rawPart === null ? '' : String(rawPart);
        const role = typeof cmd.role === 'string' ? cmd.role : undefined;
        const rootId = String(cmd.root ?? cmd.character ?? '');
        const frame = requireNumber(cmd.frame, 'frame');
        // 允许用 role 定位：在角色子树内查找（兼容挂到 head 下的面部部件）
        let target = partId;
        if (role && !partId) {
          const found = characterParts(project, rootId)[role];
          if (!found) throw err('NOT_FOUND', `角色 ${rootId} 的部件 ${role} 不存在`);
          target = found;
        }
        if (!target) throw err('INVALID_PARAM', 'posePart 需要 part（部件ID）或 root+role');
        const hit = findElement(project, target);
        if (!hit) throw err('NOT_FOUND', `部件 ${target} 不存在`);
        const kf = ensureKeyframe(project, hit.layer, frame);
        let el = kf.elements!.find(e => e.id === target);
        if (!el) {
          const evaluated = evalElementsForLayer(project, hit.layer, frame, { skin: false, clean: true }).find(e => e.id === target);
          if (!evaluated) throw err('NOT_FOUND', `部件在该帧不存在`);
          kf.elements!.push(evaluated);
          el = evaluated;
        }
        for (const key of ['x', 'y', 'scaleX', 'scaleY', 'rotation', 'skewX', 'skewY', 'anchorX', 'anchorY'] as Array<keyof Transform>) {
          if (cmd[key] !== undefined) el.transform[key] = Number(cmd[key]);
        }
        if (cmd.easing !== undefined) kf.easing = String(cmd.easing);
        mark(hit.layer.id, target);
        summary = `设置部件位姿 ${el.role ?? target} @${frame}`;
        break;
      }
      // ── L3 骨骼与形变 ──────────────────────────────────────────────
      case 'rig.create': {
        const rootId = String(cmd.root ?? cmd.character ?? '');
        const hit = findElement(project, rootId);
        if (!hit || hit.element.role !== 'root') {
          throw err('NOT_FOUND', `角色根节点 ${rootId} 不存在`, '先用 character.create 创建角色，再传 root');
        }
        let type = typeof cmd.preset === 'string' ? cmd.preset : (cmd.type ? String(cmd.type) : 'auto');
        if (type === 'auto') {
          const body = (hit.frame.elements ?? []).find(e => e.parentId === rootId && e.role === 'body');
          const g = body?.geometry;
          let h = 0;
          if (g?.kind === 'ellipse') h = g.ry * 2;
          else if (g?.kind === 'path') { const ys = g.points.map(p => p.y); h = Math.max(...ys) - Math.min(...ys); }
          else if (g?.kind === 'rect') h = g.h;
          type = h > 70 ? 'cat' : 'mouse';
        }
        const bones = Array.isArray(cmd.bones)
          ? sortBones(clone(cmd.bones as BoneSpec[]))
          : defaultRigBones(type);
        const rig: RigSpec = {
          id: String(cmd.id ?? nextId(project, 'rig')),
          name: String(cmd.name ?? `${type} 骨架`),
          // frame 0 写入 rest 关键帧，后续 rig.pose 自动从 rest 插值
          root: rootId, bones, keys: [{ frame: 0, angles: {} }],
        };
        project.rigs.push(rig);
        mark(rig.id);
        summary = `创建骨架 ${rig.name}（${bones.length} 根骨骼）`;
        value = {
          rig: rig.id, bones: bones.map(b => b.id), type,
          rest: evalRig(rig, 0).map(b => ({ id: b.id, ox: b.ox, oy: b.oy, ex: b.ex, ey: b.ey, dir: b.dir })),
        };
        break;
      }
      case 'rig.list': {
        value = project.rigs.map(r => ({ id: r.id, name: r.name, root: r.root, bones: r.bones.map(b => b.id), keys: r.keys.map(k => k.frame) }));
        summary = `列出 ${project.rigs.length} 副骨架`;
        break;
      }
      case 'rig.eval': {
        const rig = findRig(project, String(cmd.rig ?? cmd.id));
        const frame = Number(cmd.frame ?? 0);
        value = { frame, rig: rig.id, bones: evalRig(rig, frame).map(b => ({ id: b.id, ox: b.ox, oy: b.oy, ex: b.ex, ey: b.ey, dir: b.dir })) };
        summary = `求值骨架 @${frame}`;
        break;
      }
      case 'rig.pose': {
        const rig = findRig(project, String(cmd.rig ?? cmd.id));
        const frame = requireNumber(cmd.frame, 'frame');
        let angles: Record<string, number> = {};
        if (cmd.angles && typeof cmd.angles === 'object') angles = { ...(cmd.angles as Record<string, number>) };
        else if (cmd.bone !== undefined && cmd.angle !== undefined) angles[String(cmd.bone)] = Number(cmd.angle);
        if (!Object.keys(angles).length) throw err('INVALID_PARAM', 'rig.pose 需要 angles 对象或 bone+angle');
        writeRigKey(rig, frame, angles, cmd.easing ? String(cmd.easing) : undefined);
        mark(rig.id);
        summary = `设置骨骼角度 @${frame}（${Object.keys(angles).join(',')}）`;
        value = { rig: rig.id, frame, angles };
        break;
      }
      case 'rig.ik': {
        const rig = findRig(project, String(cmd.rig ?? cmd.id));
        const leaf = String(cmd.leaf ?? cmd.bone ?? '');
        const x = requireNumber(cmd.x ?? cmd.targetX, 'x');
        const y = requireNumber(cmd.y ?? cmd.targetY, 'y');
        const angles = solveIK(rig, leaf, x, y);
        if (!angles) throw err('INVALID_PARAM', `骨骼 ${leaf} 不是二级链末端`, 'IK 需要 parent 存在的骨骼，如 tail / head / legFL');
        const frame = requireNumber(cmd.frame, 'frame');
        writeRigKey(rig, frame, angles, cmd.easing ? String(cmd.easing) : undefined);
        mark(rig.id);
        summary = `IK 解算 ${leaf} → (${x},${y}) @${frame}`;
        value = { rig: rig.id, frame, leaf, target: { x, y }, angles };
        break;
      }
      case 'rig.bind': {
        const rig = findRig(project, String(cmd.rig ?? cmd.id));
        let elementId = String(cmd.element ?? cmd.part ?? cmd.partId ?? '');
        if (!elementId && cmd.role) elementId = characterParts(project, rig.root)[String(cmd.role)] ?? '';
        if (!elementId) throw err('INVALID_PARAM', 'rig.bind 需要 element（部件 ID）或 role');
        let weights: Record<string, number>;
        if (cmd.weights && typeof cmd.weights === 'object') weights = { ...(cmd.weights as Record<string, number>) };
        else if (cmd.bone) weights = { [String(cmd.bone)]: 1 };
        else throw err('INVALID_PARAM', 'rig.bind 需要 weights 或 bone');
        const known = new Set(rig.bones.map(b => b.id));
        for (const id of Object.keys(weights)) if (!known.has(id)) throw err('INVALID_PARAM', `骨架中不存在骨骼 ${id}`);
        let count = 0;
        for (const layer of project.layers) {
          for (const f of layer.frames) {
            for (const el of f.elements ?? []) {
              if (el.id === elementId) { el.skin = { rig: rig.id, weights }; count++; }
            }
          }
        }
        if (!count) throw err('NOT_FOUND', `部件 ${elementId} 不存在`);
        mark(rig.id, elementId);
        summary = `蒙皮绑定 ${elementId} → ${Object.keys(weights).join('+')}（${count} 个关键帧副本）`;
        value = { element: elementId, weights, keyframes: count };
        break;
      }
      case 'rig.deform': {
        const id = String(cmd.element ?? cmd.elementId ?? cmd.id ?? cmd.part ?? '');
        const hit = findElement(project, id);
        if (!hit) throw err('NOT_FOUND', `元素 ${id} 不存在`);
        const frame = requireNumber(cmd.frame, 'frame');
        const kf = ensureKeyframe(project, hit.layer, frame);
        let el = kf.elements!.find(e => e.id === id);
        if (!el) {
          const evaluated = evalElementsForLayer(project, hit.layer, frame, { skin: false, clean: true }).find(e => e.id === id);
          if (!evaluated) throw err('NOT_FOUND', `元素在该帧不存在`);
          kf.elements!.push(evaluated);
          el = evaluated;
        }
        const fn = freeFormDeform(el.geometry, {
          bend: cmd.bend as number | undefined, taper: cmd.taper as number | undefined,
          wave: cmd.wave as number | undefined, axis: cmd.axis as 'x' | 'y' | undefined,
          frequency: cmd.frequency as number | undefined,
        });
        el.geometry = deformGeometry(el.geometry, fn);
        mark(hit.layer.id, id);
        summary = `FFD 自由形变 ${id} @${frame}`;
        value = { element: id, frame, geometry: el.geometry };
        break;
      }
      // ── P2 柔性网格形变（quad mesh + 逐顶点权重 + 关节角曲线） ────────
      case 'mesh.list': {
        const seen = new Set<string>();
        const bindings: Array<Record<string, unknown>> = [];
        for (const layer of project.layers) for (const f of layer.frames) for (const el of f.elements ?? []) {
          if (el.mesh && !seen.has(el.id)) {
            seen.add(el.id);
            bindings.push({ element: el.id, role: el.role, kind: el.mesh.kind ?? null, segments: el.mesh.segments, keys: (project.meshKeys?.[el.id] ?? el.mesh.keys).length, rig: el.mesh.rig ?? null, roundCap: el.mesh.roundCap ?? false });
          }
        }
        value = { presets: [...MESH_PRESETS], bindings };
        summary = `列出 ${bindings.length} 个网格绑定 / ${MESH_PRESETS.length} 种形变预设`;
        break;
      }
      case 'mesh.limb': {
        const layer = findLayer(project, String(cmd.layerId ?? cmd.layer));
        const frame = requireNumber(cmd.frame, 'frame');
        const { binding, geometry } = createHoseMesh({
          angle: Number(cmd.angle ?? -90),
          length: requireNumber(cmd.length, 'length'),
          widthRoot: cmd.widthRoot !== undefined ? Number(cmd.widthRoot) : undefined,
          widthTip: cmd.widthTip !== undefined ? Number(cmd.widthTip) : undefined,
          segments: cmd.segments !== undefined ? Number(cmd.segments) : undefined,
          smooth: cmd.smooth !== false,
          rig: cmd.rig ? String(cmd.rig) : undefined,
          ...(cmd.kind ? { kind: String(cmd.kind) as 'leg' | 'arm' | 'tail' } : {}),
          ...(cmd.roundCap === true ? { roundCap: true } : {}),
        });
        const el = newElement(project, layer, frame, geometry, (cmd.style ?? { fill: cmd.fill, stroke: cmd.stroke, strokeWidth: cmd.strokeWidth }) as Record<string, unknown>, Number(cmd.x ?? 0), Number(cmd.y ?? 0));
        el.mesh = binding;
        if (cmd.role) el.role = String(cmd.role);
        if (cmd.fxRole) el.fxRole = String(cmd.fxRole);
        if (cmd.parentId) el.parentId = String(cmd.parentId);
        else if (cmd.root) el.parentId = String(cmd.root);
        mark(layer.id, el.id);
        summary = `新建橡皮管肢体 ${el.id}（${binding.segments} 段 quad mesh）`;
        value = { element: el.id, segments: binding.segments, role: el.role ?? null };
        break;
      }
      case 'mesh.create': {
        const id = String(cmd.element ?? cmd.elementId ?? cmd.id ?? cmd.part ?? '');
        const hit = findElement(project, id);
        if (!hit) throw err('NOT_FOUND', `元素 ${id} 不存在`);
        const box = geometryBounds(hit.element.geometry);
        const h = Math.max(1, box.maxY - box.minY), w = Math.max(1, box.maxX - box.minX);
        const { binding, geometry } = createHoseMesh({
          origin: { x: (box.minX + box.maxX) / 2, y: box.maxY },
          angle: Number(cmd.angle ?? -90),
          length: Number(cmd.length ?? h),
          widthRoot: cmd.widthRoot !== undefined ? Number(cmd.widthRoot) : w / 2,
          widthTip: cmd.widthTip !== undefined ? Number(cmd.widthTip) : w / 2 * 0.8,
          segments: cmd.segments !== undefined ? Number(cmd.segments) : undefined,
          smooth: cmd.smooth !== false,
          rig: cmd.rig ? String(cmd.rig) : undefined,
        });
        let count = 0;
        for (const layer of project.layers) for (const f of layer.frames) for (const el of f.elements ?? []) {
          if (el.id === id) { el.mesh = clone(binding); el.geometry = clone(geometry); count++; }
        }
        if (project.meshKeys) delete project.meshKeys[id];
        mark(id);
        summary = `为 ${id} 绑定 ${binding.segments} 段柔性网格（${count} 个关键帧副本）`;
        value = { element: id, segments: binding.segments, keyframes: count };
        break;
      }
      case 'mesh.pose': {
        const id = String(cmd.element ?? cmd.elementId ?? cmd.id ?? cmd.part ?? '');
        const hit = findElement(project, id);
        if (!hit?.element.mesh) throw err('NOT_FOUND', `元素 ${id} 未绑定柔性网格`);
        const frame = requireNumber(cmd.frame, 'frame');
        const seg = hit.element.mesh.segments;
        const raw = Array.isArray(cmd.angles) ? (cmd.angles as unknown[]).map(Number) : [];
        const angles = new Array(seg).fill(0).map((_, i) => raw[i] ?? 0);
        const key: MeshJointKey = {
          frame, angles,
          stretch: cmd.stretch !== undefined ? Number(cmd.stretch) : undefined,
          squash: cmd.squash !== undefined ? Number(cmd.squash) : undefined,
          easing: cmd.easing ? String(cmd.easing) : undefined,
        };
        writeMeshKeys(project, id, [key]);
        mark(id);
        summary = `网格关节角 @${frame}（${angles.filter(a => a !== 0).length}/${seg} 段弯曲）`;
        value = { element: id, frame, ...meshStateAt(effectiveMesh(project, hit.element)!, frame) };
        break;
      }
      case 'mesh.poseBatch': {
        const entries = Array.isArray(cmd.poses) ? cmd.poses as Array<Record<string, unknown>> : [];
        if (!entries.length) { value = { count: 0 }; summary = '批量关节曲线：空批次'; break; }
        // 只操作文档级共享曲线表，不扫描元素副本；angles 长度即网格分段数（由编译器保证）
        const map = (project.meshKeys ??= {});
        const frame = requireNumber(cmd.frame, 'frame');
        let count = 0;
        for (const e of entries) {
          const id = String(e.element ?? e.id ?? '');
          if (!id) continue;
          const raw = Array.isArray(e.angles) ? (e.angles as unknown[]).map(Number) : [];
          const key: MeshJointKey = {
            frame: requireNumber(e.frame ?? frame, 'frame'),
            angles: raw,
            stretch: e.stretch !== undefined ? Number(e.stretch) : undefined,
            squash: e.squash !== undefined ? Number(e.squash) : undefined,
          };
          const prev = map[id] ?? [];
          map[id] = [...prev.filter(k => k.frame !== key.frame), key].sort((a, b) => a.frame - b.frame);
          mark(id);
          count++;
        }
        summary = `批量写入 ${count} 条关节角曲线 @${frame}`;
        value = { count };
        break;
      }
      case 'mesh.preset': {
        const id = String(cmd.element ?? cmd.elementId ?? cmd.id ?? cmd.part ?? '');
        const hit = findElement(project, id);
        if (!hit?.element.mesh) throw err('NOT_FOUND', `元素 ${id} 未绑定柔性网格`);
        const preset = String(cmd.preset ?? 'rug') as MeshPreset;
        if (!(MESH_PRESETS as readonly string[]).includes(preset)) throw err('INVALID_PARAM', `未知形变预设 ${preset}`);
        const frame = requireNumber(cmd.frame, 'frame');
        const keys = meshPresetKeys(preset, frame, Math.max(4, Number(cmd.frames ?? 12)), hit.element.mesh.segments,
          Number(cmd.intensity ?? 1), cmd.areaPreserve !== false);
        writeMeshKeys(project, id, keys);
        mark(id);
        summary = `极限形变 ${preset} @${frame}（${keys.length} 个关节曲线关键帧，含 2 次回弹）`;
        value = { element: id, preset, keys: keys.map(k => k.frame) };
        break;
      }
      case 'mesh.weights': {
        const id = String(cmd.element ?? cmd.elementId ?? cmd.id ?? cmd.part ?? '');
        const hit = findElement(project, id);
        if (!hit?.element.mesh) throw err('NOT_FOUND', `元素 ${id} 未绑定柔性网格`);
        const mesh = hit.element.mesh;
        if (cmd.weights && Array.isArray(cmd.weights)) {
          mesh.weights = (cmd.weights as Array<Record<string, number>>).map(w => ({ ...w }));
        } else if (cmd.boneA && cmd.boneB) {
          const a = String(cmd.boneA), b = String(cmd.boneB);
          const n = (mesh.segments + 1) * 2;
          mesh.weights = [];
          for (let i = 0; i < n; i++) {
            const u = Math.floor(i / 2) / mesh.segments;
            mesh.weights.push({ [a]: 1 - u, [b]: u });
          }
        } else throw err('INVALID_PARAM', 'mesh.weights 需要 weights 数组或 boneA + boneB');
        if (cmd.rig) mesh.rig = String(cmd.rig);
        // 绑定信息在多个关键帧副本中存在，必须整体同步
        for (const m of allMeshBindings(project, id)) {
          m.weights = clone(mesh.weights);
          m.rig = mesh.rig;
        }
        mark(id);
        summary = `写入 ${mesh.weights.length} 个逐顶点骨骼权重`;
        value = { element: id, vertices: mesh.weights.length, rig: mesh.rig ?? null };
        break;
      }
      case 'mesh.bake': {
        const id = String(cmd.element ?? cmd.elementId ?? cmd.id ?? cmd.part ?? '');
        const hit = findElement(project, id);
        if (!hit?.element.mesh) throw err('NOT_FOUND', `元素 ${id} 未绑定柔性网格`);
        const frame = requireNumber(cmd.frame, 'frame');
        const geometry = meshGeometryAt(effectiveMesh(project, hit.element)!, frame, project);
        const kf = ensureKeyframe(project, hit.layer, frame);
        let el = kf.elements!.find(e => e.id === id);
        if (!el) {
          const evaluated = evalElementsForLayer(project, hit.layer, frame, { skin: false, clean: true }).find(e => e.id === id);
          if (!evaluated) throw err('NOT_FOUND', `元素 ${id} 在该帧不存在`);
          kf.elements!.push(evaluated);
          el = evaluated;
        }
        // 唯一显式烘焙入口：写成普通可编辑 path，并移除所有副本的网格绑定
        let count = 0;
        for (const layer of project.layers) for (const f of layer.frames) for (const e of f.elements ?? []) {
          if (e.id === id && e.mesh) { delete e.mesh; count++; }
        }
        if (project.meshKeys) delete project.meshKeys[id];
        el.geometry = geometry;
        mark(hit.layer.id, id);
        summary = `烘焙网格形变 ${id} @${frame} → 可编辑 path（清除 ${count} 处绑定）`;
        value = { element: id, frame, points: (geometry as { points: unknown[] }).points.length };
        break;
      }
      case 'mesh.eval': {
        const id = String(cmd.element ?? cmd.elementId ?? cmd.id ?? cmd.part ?? '');
        const hit = findElement(project, id);
        if (!hit?.element.mesh) throw err('NOT_FOUND', `元素 ${id} 未绑定柔性网格`);
        const frame = requireNumber(cmd.frame, 'frame');
        const binding = effectiveMesh(project, hit.element)!;
        const points = meshPointsAt(binding, frame, project).map(p => ({ x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100 }));
        value = { element: id, frame, state: meshStateAt(binding, frame), points };
        summary = `求值网格 ${id} @${frame}（${points.length} 轮廓点）`;
        break;
      }
      // ── L4 渲染质感（批量线宽/柔光） ──────────────────────────────
      case 'fx.list': {
        value = { actions: [...FX_ACTIONS, 'ink'], catalog: FX_CATALOG, implemented: [...FX_ACTIONS, 'ink'] };
        summary = `列出 ${FX_CATALOG.length} 种特效`;
        break;
      }
      case 'fx.ink': {
        const layerFilter = cmd.layer ? String(cmd.layer) : undefined;
        const roleFilter = cmd.role ? String(cmd.role) : undefined;
        const patch: Record<string, unknown> = {};
        if (cmd.strokeWidthVar !== undefined) patch.strokeWidthVar = Number(cmd.strokeWidthVar);
        if (cmd.blur !== undefined) patch.blur = Number(cmd.blur);
        if (cmd.glow !== undefined && typeof cmd.glow === 'object') patch.glow = cmd.glow;
        if (cmd.strokeWidth !== undefined) patch.strokeWidth = Number(cmd.strokeWidth);
        if (cmd.stroke !== undefined) patch.stroke = String(cmd.stroke);
        if (!Object.keys(patch).length) throw err('INVALID_PARAM', 'fx.ink 需要 strokeWidthVar / blur / glow / strokeWidth / stroke 之一');
        let count = 0;
        for (const layer of project.layers) {
          if (layerFilter && layer.id !== layerFilter) continue;
          for (const f of layer.frames) {
            for (const el of f.elements ?? []) {
              if (roleFilter && el.role !== roleFilter && el.fxRole !== roleFilter) continue;
              Object.assign(el.style, patch);
              count++;
            }
          }
        }
        mark(...(layerFilter ? [layerFilter] : project.layers.map(l => l.id)));
        summary = `更新 ${count} 个元素副本的线条与柔光风格`;
        value = { updated: count, patch };
        break;
      }
      // ── L5 相机与镜头叙事 ─────────────────────────────────────────
      case 'camera.set': {
        const frame = requireNumber(cmd.frame, 'frame');
        const existing = project.camera.keys.find(k => k.frame === frame);
        const patch: CameraKey = {
          frame,
          x: Number(cmd.x ?? existing?.x ?? project.canvas.width / 2),
          y: Number(cmd.y ?? existing?.y ?? project.canvas.height / 2),
          zoom: Math.max(0.05, Number(cmd.zoom ?? existing?.zoom ?? 1)),
          rotation: Number(cmd.rotation ?? existing?.rotation ?? 0),
          shake: Math.max(0, Number(cmd.shake ?? existing?.shake ?? 0)),
        };
        if (cmd.easing) patch.easing = String(cmd.easing);
        if (existing) Object.assign(existing, patch);
        else { project.camera.keys.push(patch); project.camera.keys.sort((a, b) => a.frame - b.frame); }
        mark('camera');
        summary = `设置相机关键帧 @${frame}（zoom ${patch.zoom.toFixed(2)}）`;
        value = patch;
        break;
      }
      case 'camera.list': {
        value = { keys: project.camera.keys, shots: project.shots, framings: FRAMINGS, guides: project.camera.guides ?? false };
        summary = `${project.camera.keys.length} 个相机关键帧 / ${project.shots.length} 个镜头`;
        break;
      }
      case 'camera.eval': {
        value = evalCamera(project, Number(cmd.frame ?? 0));
        summary = '求值相机状态';
        break;
      }
      case 'camera.shot': {
        const from = requireNumber(cmd.from ?? cmd.frame, 'from');
        const to = requireNumber(cmd.to, 'to');
        if (to <= from) throw err('INVALID_PARAM', 'to 必须大于 from');
        const framing = String(cmd.framing ?? 'medium') as Shot['framing'];
        const preset = FRAMINGS[framing] ?? FRAMINGS.custom;
        const zoom = Number(cmd.zoom ?? preset.zoom);
        const x = Number(cmd.x ?? project.canvas.width / 2);
        const y = Number(cmd.y ?? project.canvas.height / 2);
        const shot = {
          id: nextId(project, 'shot'),
          name: String(cmd.name ?? `${preset.label} ${project.shots.length + 1}`),
          from, to, framing,
          note: cmd.note ? String(cmd.note) : undefined,
        };
        project.shots.push(shot);
        const push = cmd.transition === 'push' || cmd.transition === 'pull';
        const endZoom = cmd.transition === 'pull' ? zoom * 0.75 : push ? zoom * 1.35 : zoom;
        for (const [f, z] of [[from, zoom], [to, endZoom]] as const) {
          const key: CameraKey = { frame: f, x, y, zoom: z, rotation: 0, shake: 0, easing: cmd.easing ? String(cmd.easing) : undefined };
          const existing = project.camera.keys.find(k => k.frame === f);
          if (existing) Object.assign(existing, key);
          else project.camera.keys.push(key);
        }
        project.camera.keys.sort((a, b) => a.frame - b.frame);
        const marker: Marker = { id: nextId(project, 'marker'), frame: from, label: `镜头: ${shot.name}`, color: '#8E44AD' };
        project.markers.push(marker);
        mark('camera', 'shots', shot.id, marker.id);
        summary = `新增镜头「${shot.name}」${from}–${to}（${preset.label}, zoom ${zoom.toFixed(2)}）`;
        value = shot;
        break;
      }
      case 'camera.guides': {
        project.camera.guides = cmd.enabled !== false;
        mark('camera');
        summary = `构图辅助线 ${project.camera.guides ? '开启' : '关闭'}`;
        break;
      }
      case 'camera.parallax': {
        const layer = findLayer(project, String(cmd.layerId ?? cmd.layer ?? cmd.id));
        const p = Math.max(0, Math.min(1, Number(cmd.parallax ?? cmd.value ?? 0)));
        layer.parallax = p;
        if (cmd.blur !== undefined) layer.blur = Math.max(0, Number(cmd.blur));
        mark(layer.id);
        summary = `图层 ${layer.name} 视差 ${p}${layer.blur ? ` / 模糊 ${layer.blur}px` : ''}`;
        value = { layer: layer.id, parallax: p, blur: layer.blur ?? 0 };
        break;
      }
      // ── L6 音频与口型同步 ─────────────────────────────────────────
      case 'audio.list': {
        value = {
          sounds: soundCatalog(), events: project.audio.events,
          sampleRate: project.audio.sampleRate ?? 22050,
          wavPath: project.audio.wavPath, beats: project.audio.beats ?? [],
        };
        summary = `${soundCatalog().length} 种程序化音效 / ${project.audio.events.length} 个音轨事件`;
        break;
      }
      case 'audio.add': {
        const sound = String(cmd.sound ?? '');
        if (!SOUND_NAMES.includes(sound)) throw err('INVALID_PARAM', `未知音效 ${sound}`, `可用：${SOUND_NAMES.join('/')}`);
        const event: SoundEvent = {
          id: String(cmd.id ?? nextId(project, 'sound')),
          frame: requireNumber(cmd.frame, 'frame'),
          sound,
          ...(cmd.volume !== undefined ? { volume: Math.max(0, Math.min(2, Number(cmd.volume))) } : {}),
          ...(cmd.pitch !== undefined ? { pitch: Math.max(0.1, Number(cmd.pitch)) } : {}),
          ...(cmd.duration !== undefined ? { duration: Math.max(0.01, Number(cmd.duration)) } : {}),
        };
        project.audio.events.push(event);
        project.audio.events.sort((a, b) => a.frame - b.frame);
        mark('audio', event.id);
        summary = `音轨事件 ${sound} @${event.frame}`;
        value = event;
        break;
      }
      case 'audio.remove': {
        const id = String(cmd.id ?? cmd.event ?? '');
        const before = project.audio.events.length;
        project.audio.events = project.audio.events.filter(e => e.id !== id);
        if (project.audio.events.length === before) throw err('NOT_FOUND', `音轨事件 ${id} 不存在`);
        mark('audio', id);
        summary = `删除音轨事件 ${id}`;
        break;
      }
      case 'audio.build': {
        const outPath = String(cmd.outPath ?? cmd.path ?? `out/${project.id}.wav`);
        const track = writeSoundtrack(project, outPath);
        project.audio.wavPath = track.path;
        project.audio.beats = track.beats;
        mark('audio');
        summary = `合成音轨 ${track.path}（${track.events} 个事件 / ${(track.durationMs / 1000).toFixed(1)}s / ${track.beats.length} 个节拍）`;
        value = { path: track.path, events: track.events, durationMs: track.durationMs, beats: track.beats, sampleRate: track.sampleRate };
        break;
      }
      case 'audio.beats': {
        value = { beats: project.audio.beats ?? [], events: project.audio.events.map(e => ({ frame: e.frame, sound: e.sound })) };
        summary = `${(project.audio.beats ?? []).length} 个节拍帧`;
        break;
      }
      // ── P4 节奏轨 ────────────────────────────────────────────────
      case 'rhythm.load': {
        const raw = Array.isArray(cmd.windows) ? cmd.windows as Array<[number, number]> : undefined;
        const windows = raw ?? [...HOLD_WINDOWS];
        const res = loadRhythm(project, windows);
        mark('audio', 'markers');
        summary = `载入节奏轨：${res.windows.length} 个 HOLD 窗口 → ${res.markers} 个标记 / ${res.beats.length} 个节拍帧`;
        value = { windows: res.windows, markers: res.markers, beats: res.beats };
        break;
      }
      case 'rhythm.list': {
        const windows = rhythmWindows(project, Array.isArray(cmd.windows) ? cmd.windows as Array<[number, number]> : HOLD_WINDOWS);
        value = { beats: project.audio.beats ?? [], markers: project.markers.filter(m => m.id.startsWith('rhythm_')), windows };
        summary = `${(project.audio.beats ?? []).length} 个节拍帧 / ${windows.length} 个停顿窗口`;
        break;
      }
      case 'rhythm.snap': {
        const frame = requireNumber(cmd.frame, 'frame');
        const res = snapToBeat(project.audio.beats, frame, Number(cmd.tolerance ?? 3));
        value = res;
        summary = res.beat === null ? `帧 ${frame} 不在节拍容差内` : `帧 ${frame} → 节拍 ${res.beat}（差 ${res.delta} 帧）`;
        break;
      }
      // ── L7 风格库与美术方向 ───────────────────────────────────────
      case 'style.list': {
        value = { presets: styleCatalog(), current: project.style };
        summary = `${styleCatalog().length} 套风格预设，当前 ${project.style ?? '未设置'}`;
        break;
      }
      case 'style.apply': {
        const name = String(cmd.name ?? cmd.preset ?? 'americanCartoon');
        const result = applyStyle(project, name);
        mark('camera', ...project.layers.map(l => l.id));
        summary = `应用风格「${result.label}」→ ${result.elements} 个元素副本`;
        value = result;
        break;
      }
      case 'style.script': {
        const name = String(cmd.name ?? cmd.preset ?? project.style ?? 'americanCartoon');
        value = { name, script: styleScript(name) };
        summary = `生成 ${name} 配色脚本`;
        break;
      }
      case 'style.audit': {
        const result = auditStyle(project);
        value = result;
        summary = result.ok ? `风格一致性通过（${result.inkWidths.length} 档线宽）` : `发现 ${result.offPalette.length} 个越界墨线`;
        break;
      }
      case 'shape.setFill':
      case 'shape.setStroke': {
        const hit = findElement(project, String(cmd.elementId ?? cmd.id ?? cmd.element));
        if (!hit) throw err('NOT_FOUND', '元素不存在');
        if (hit.layer.locked) throw err('LOCKED', '图层已锁定');
        if (op === 'shape.setFill') hit.element.style.fill = String(cmd.fill ?? cmd.color ?? '#000000');
        else {
          hit.element.style.stroke = String(cmd.stroke ?? cmd.color ?? '#000000');
          hit.element.style.strokeWidth = Number(cmd.width ?? cmd.strokeWidth ?? 1);
        }
        mark(hit.layer.id, hit.element.id);
        summary = op === 'shape.setFill' ? '更新填充' : '更新描边';
        break;
      }
      case 'text.setContent':
      case 'text.setFont':
      case 'text.setStyle': {
        const hit = findElement(project, String(cmd.elementId ?? cmd.id ?? cmd.element));
        if (!hit || hit.element.geometry.kind !== 'text') throw err('NOT_FOUND', '文本元素不存在');
        const g = hit.element.geometry;
        if (op === 'text.setContent') g.content = String(cmd.content ?? '');
        else if (op === 'text.setFont') { g.fontFamily = String(cmd.fontFamily ?? g.fontFamily); g.fontSize = Number(cmd.fontSize ?? g.fontSize); }
        else {
          g.align = (cmd.align as 'left' | 'center' | 'right') ?? g.align;
          if (cmd.fill !== undefined) hit.element.style.fill = String(cmd.fill);
        }
        mark(hit.layer.id, hit.element.id);
        summary = '更新文本';
        break;
      }
      case 'element.transform':
      case 'keyframe.set': {
        const id = String(cmd.elementId ?? cmd.id ?? cmd.element);
        const hit = findElement(project, id);
        if (!hit) throw err('NOT_FOUND', `元素 ${id} 不存在`);
        const frame = Number(cmd.frame ?? hit.frame.index);
        const layer = hit.layer;
        const kf = ensureKeyframe(project, layer, frame);
        let element = kf.elements!.find(e => e.id === id);
        if (!element) {
          const evaluated = evalElementsForLayer(project, layer, frame, { skin: false, clean: true }).find(e => e.id === id);
          if (evaluated) { kf.elements!.push(evaluated); element = evaluated; }
          else {
            // 显式对该元素设关键帧 = 让它从这一帧开始存在；
            // 从任意关键帧取元素定义克隆进来（FX 的淡入帧需要这种语义）
            let template: AnimElement | undefined;
            for (const f of layer.frames) {
              const t = (f.elements ?? []).find(e => e.id === id);
              if (t) { template = t; break; }
            }
            if (!template) throw err('NOT_FOUND', `元素 ${id} 在该帧不存在`);
            const fresh = clone(template);
            kf.elements!.push(fresh);
            element = fresh;
          }
        }
        if (cmd.transform && typeof cmd.transform === 'object') {
          Object.assign(element.transform, cmd.transform as Partial<Transform>);
        }
        if (cmd.dx !== undefined) element.transform.x += Number(cmd.dx);
        if (cmd.dy !== undefined) element.transform.y += Number(cmd.dy);
        if (cmd.opacity !== undefined) element.opacity = Number(cmd.opacity);
        if (cmd.easing !== undefined) kf.easing = String(cmd.easing);
        if (cmd.geometry && typeof cmd.geometry === 'object') element.geometry = clone(cmd.geometry as Geometry);
        if (cmd.style && typeof cmd.style === 'object') Object.assign(element.style, cmd.style);
        mark(layer.id, element.id);
        summary = `在第 ${frame} 帧设置关键帧`;
        break;
      }
      case 'keyframe.remove': {
        const layer = findLayer(project, String(cmd.layerId ?? cmd.id));
        const frame = Number(cmd.frame);
        const beforeCount = layer.frames.length;
        layer.frames = layer.frames.filter(f => !(f.index === frame && f.type === 'keyframe'));
        if (layer.frames.length === beforeCount) throw err('NOT_FOUND', `第 ${frame} 帧不是关键帧`);
        mark(layer.id);
        summary = `删除第 ${frame} 帧关键帧`;
        break;
      }
      case 'keyframe.copy': {
        const hit = findElement(project, String(cmd.elementId ?? cmd.id));
        if (!hit) throw err('NOT_FOUND', '元素不存在');
        const to = requireNumber(cmd.to ?? cmd.frame, 'to');
        const kf = ensureKeyframe(project, hit.layer, to);
        const copy = clone(hit.element);
        copy.id = nextId(project, 'el');
        kf.elements!.push(copy);
        mark(hit.layer.id, copy.id);
        summary = `复制关键帧到第 ${to} 帧`;
        value = copy.id;
        break;
      }
      case 'element.setOpacity': {
        const hit = findElement(project, String(cmd.id ?? cmd.elementId));
        if (!hit) throw err('NOT_FOUND', '元素不存在');
        hit.element.opacity = Number(cmd.opacity);
        mark(hit.layer.id, hit.element.id);
        summary = '更新元素不透明度';
        break;
      }
      case 'element.setVisible': {
        const hit = findElement(project, String(cmd.id ?? cmd.elementId));
        if (!hit) throw err('NOT_FOUND', '元素不存在');
        hit.element.visible = cmd.visible !== false;
        mark(hit.layer.id, hit.element.id);
        summary = '更新元素可见性';
        break;
      }
      case 'element.setBlend': {
        const layer = findLayer(project, String(cmd.layerId ?? cmd.id));
        layer.blendMode = String(cmd.blendMode ?? 'normal') as Layer['blendMode'];
        mark(layer.id);
        summary = '更新混合模式';
        break;
      }
      case 'element.setZ': {
        const hit = findElement(project, String(cmd.id ?? cmd.elementId));
        if (!hit) throw err('NOT_FOUND', '元素不存在');
        const target = Number(cmd.z ?? cmd.index ?? 0);
        const list = hit.frame.elements ?? [];
        const current = list.indexOf(hit.element);
        if (current >= 0) {
          list.splice(current, 1);
          list.splice(Math.max(0, Math.min(list.length, target)), 0, hit.element);
        }
        mark(hit.layer.id, hit.element.id);
        summary = '更新元素绘制顺序';
        break;
      }
      case 'element.duplicate': {
        const hit = findElement(project, String(cmd.id ?? cmd.elementId));
        if (!hit) throw err('NOT_FOUND', '元素不存在');
        const copy = clone(hit.element);
        copy.id = nextId(project, 'el');
        if (cmd.fxRole) { copy.fxRole = String(cmd.fxRole); copy.role = undefined; }
        copy.transform.x += Number(cmd.dx ?? 10);
        copy.transform.y += Number(cmd.dy ?? 10);
        hit.frame.elements!.push(copy);
        mark(hit.layer.id, copy.id);
        summary = '复制元素';
        value = copy.id;
        break;
      }
      case 'asset.add': {
        const asset: Asset = {
          id: String(cmd.id ?? nextId(project, 'asset')),
          type: (cmd.type as Asset['type']) ?? 'image',
          uri: String(cmd.uri ?? ''),
          name: String(cmd.name ?? 'asset'),
        };
        project.assets.push(asset);
        mark(asset.id);
        summary = `导入资产 ${asset.name}`;
        value = asset.id;
        break;
      }
      case 'asset.remove': {
        const id = String(cmd.id ?? cmd.assetId);
        const asset = project.assets.find(a => a.id === id);
        if (!asset) throw err('NOT_FOUND', `资产 ${id} 不存在`);
        project.assets = project.assets.filter(a => a.id !== id);
        mark(id);
        summary = `删除资产 ${asset.name}`;
        break;
      }
      case 'asset.list': {
        value = project.assets;
        summary = `列出 ${project.assets.length} 个资产`;
        break;
      }
      /** ── P6 参考视频复刻闭环 ───────────────────────────────── */
      case 'reference.load': {
        const video = String(cmd.video ?? cmd.path ?? '');
        if (!video) throw err('INVALID_PARAM', 'reference.load 需要 video 参数（参考视频路径）');
        const meta = probeVideo(video);
        if (!meta.width || !meta.fps || !meta.durationSec) throw err('PROBE_FAILED', `无法解析视频元数据: ${video}`);
        const traceWidth = Number(cmd.traceWidth ?? 320), traceHeight = Number(cmd.traceHeight ?? 180);
        const framesDir = String(cmd.framesDir ?? `out/ref/${meta.width}x${meta.height}_${Math.round(meta.fps)}fps`);
        mkdirSync(framesDir, { recursive: true });
        const scenes = detectScenes(video, Number(cmd.sceneThreshold ?? 0.35));
        const silences = detectSilence(video, Number(cmd.silenceDb ?? -32), Number(cmd.silenceMin ?? 0.25));
        let audioPath: string | undefined;
        if (meta.hasAudio) audioPath = extractAudio(video, resolvePath(framesDir, 'reference.wav'), Number(cmd.sampleRate ?? 22050));
        const spec: ReferenceSpec = {
          id: `ref_${Date.now().toString(36)}`, videoPath: video,
          width: meta.width, height: meta.height, fps: meta.fps,
          durationSec: meta.durationSec, frames: meta.frames, hasAudio: meta.hasAudio,
          audioCodec: meta.audioCodec, videoCodec: meta.videoCodec,
          framesDir, audioPath, scenes, silences,
          traceWidth, traceHeight, tracedFrames: {},
        };
        project.reference = spec;
        mark(project.id);
        value = { ...spec };
        summary = `导入参考片 ${meta.width}×${meta.height} / ${meta.fps}fps / ${meta.durationSec.toFixed(2)}s / ${meta.frames} 帧；${scenes.length} 镜头、${silences.length} 停顿窗${audioPath ? ' + 连续音轨' : ''}`;
        break;
      }
      case 'reference.align': {
        const ref = project.reference;
        if (!ref) throw err('NOT_FOUND', '先执行 reference.load 导入参考片', 'anim.reference({action:"reference.load",video:"..."})');
        project.canvas.width = ref.width;
        project.canvas.height = ref.height;
        project.fps = ref.fps;
        project.durationFrames = ref.frames;
        // 镜头表：场景切分点按参考片 fps 换算成工程帧
        const edges = [...ref.scenes.filter(s => s > 0), ref.durationSec];
        let from = 0;
        project.shots = edges.map((end, i) => {
          const to = Math.min(ref.frames, secToFrame(end, ref.fps));
          const shot = { id: nextId(project, 'shot'), name: `镜头 ${i + 1} · ${from / ref.fps}s`, from, to, framing: 'wide' as const };
          from = to;
          return shot;
        }).filter(s => s.to > s.from);
        // 停顿窗 → markers + 节拍帧（hold 笑点与预备动作）
        const beats: number[] = [];
        for (const w of ref.silences) {
          const f = Math.min(ref.frames - 1, secToFrame(w.start, ref.fps));
          project.markers.push({ id: nextId(project, 'marker'), frame: f, label: `hold ${w.start}s`, color: '#E8A33D' });
          beats.push(f);
        }
        project.audio.beats = beats;
        if (ref.audioPath) project.audio.wavPath = ref.audioPath;
        mark(project.id);
        value = { canvas: project.canvas, fps: project.fps, durationFrames: project.durationFrames, shots: project.shots.length, markers: project.markers.length, beats: beats.length, audio: project.audio.wavPath ?? null };
        summary = `工程对齐参考片：${ref.width}×${ref.height} / ${ref.fps}fps / ${ref.frames} 帧，导入 ${project.shots.length} 镜头 + ${beats.length} 节拍帧`;
        break;
      }
      case 'reference.trace': {
        const ref = project.reference;
        if (!ref) throw err('NOT_FOUND', '先执行 reference.load 导入参考片');
        const frame = cmd.frame !== undefined ? Number(cmd.frame) : secToFrame(Number(cmd.time ?? 0), ref.fps);
        const r = traceOneFrame(project, ref, frame, cmd);
        mark(project.id, r.layerId);
        value = {
          frame: r.frame, time: r.time, layer: r.layerId, elements: r.ids,
          palette: r.palette, regions: r.regions, totalRegions: r.totalRegions,
        };
        summary = `第 ${r.frame} 帧描摹：${r.palette.length} 色板 → ${r.ids.length} 个可编辑 path 关键帧（共检出 ${r.totalRegions} 个色块）`;
        break;
      }
      case 'reference.traceRange': {
        const ref = project.reference;
        if (!ref) throw err('NOT_FOUND', '先执行 reference.load 导入参考片');
        const from = Math.max(0, Number(cmd.from ?? 0));
        const to = Math.min(ref.frames - 1, Number(cmd.to ?? from + 90));
        const step = Math.max(1, Number(cmd.step ?? 3));
        if (to < from) throw err('INVALID_PARAM', 'to 必须不小于 from');
        const frames: number[] = [];
        let elements = 0, lastLayer = '';
        for (let f = from; f <= to; f += step) {
          const r = traceOneFrame(project, ref, f, cmd);
          frames.push(f); elements += r.ids.length; lastLayer = r.layerId;
        }
        if (lastLayer) mark(project.id, lastLayer);
        value = { from, to, step, frames: frames.length, elements, sampledFrames: frames };
        summary = `逐格复刻 ${from}–${to} 帧（步长 ${step}，共 ${frames.length} 帧）→ ${elements} 个可编辑 path 关键帧`;
        break;
      }
      case 'reference.list': {
        const ref = project.reference;
        value = ref ? {
          ...ref,
          tracedFrameCount: Object.keys(ref.tracedFrames).length,
          tracedElementCount: Object.values(ref.tracedFrames).reduce((s, a) => s + a.length, 0),
        } : null;
        summary = ref ? `参考轨：${ref.fps}fps / ${ref.frames} 帧 / ${ref.scenes.length} 镜头 / ${ref.silences.length} 停顿窗` : '工程尚未导入参考片';
        break;
      }
      /** ── P7 内核接入：自适应色板 / 上墨 / 部件追踪 / 分段复刻 / 互导 ── */
      case 'reference.traceAdaptive': {
        const ref = project.reference;
        if (!ref) throw err('NOT_FOUND', '先执行 reference.load 导入参考片');
        const frame = referenceFrame(ref, cmd);
        const r = traceAdaptiveOneFrame(project, ref, frame, cmd);
        mark(project.id, r.layerId);
        value = {
          frame: r.frame, time: r.time, layer: r.layerId, ids: r.ids,
          palette: r.palette, tiles: r.tiles, regions: r.regions, totalRegions: r.totalRegions,
        };
        summary = `第 ${r.frame} 帧分块自适应描摹：${r.palette.length} 色统一色板 / ${r.tiles.length} 分块 → ${r.ids.length} 个可编辑 path（共 ${r.totalRegions} 个色块）`;
        break;
      }
      case 'reference.traceAdaptiveRange': {
        const ref = project.reference;
        if (!ref) throw err('NOT_FOUND', '先执行 reference.load 导入参考片');
        const { from, to, step } = referenceRange(ref, cmd, 1, 90);
        let count = 0, regions = 0, lastLayer = '';
        for (let f = from; f <= to; f += step) {
          const r = traceAdaptiveOneFrame(project, ref, f, cmd);
          count++; regions += r.regions.length; lastLayer = r.layerId;
        }
        if (lastLayer) mark(project.id, lastLayer);
        const avgRegions = count > 0 ? regions / count : 0;
        value = { count, from, to, step, avgRegions };
        summary = `分块逐格复刻 ${from}–${to} 帧（步长 ${step}，共 ${count} 帧），平均 ${avgRegions.toFixed(1)} 个色块/帧`;
        break;
      }
      case 'reference.ink': {
        const ref = project.reference;
        if (!ref) throw err('NOT_FOUND', '先执行 reference.load 导入参考片');
        const frame = referenceFrame(ref, cmd);
        const regions = frameRegions(project, frame, String(cmd.layerName ?? '描摹层'));
        const inked = shadeRegions(regions, inkOptions(cmd));
        // 墨线层独立于描摹层；源图层的 layerId/layerName 不能误用到目标层
        const layer = referenceLayer(project, '墨线层', {
          layerId: cmd.inkLayerId,
          layerName: cmd.inkLayerName ?? '墨线层',
        });
        resetFrame(project, layer, frame);
        let added = 0, shades = 0, creases = 0;
        for (const ink of inked) {
          for (const layerShape of ink.shades) {
            // 点数等于原轮廓点数 = 闭合色阶；点数很少 = 折痕线
            const closed = layerShape.points.length === ink.region.points.length;
            const style: Record<string, unknown> = closed
              ? { fill: layerShape.color, fixedColor: true }
              : {
                fill: 'none', stroke: layerShape.color,
                strokeWidth: Math.max(0.1, ink.strokeWidth * 0.6), fixedColor: true,
              };
            newElement(project, layer, frame,
              { kind: 'path', points: layerShape.points, closed }, style, 0, 0);
            added++;
            if (closed) shades++; else creases++;
          }
        }
        mark(project.id, layer.id);
        value = { frame, added, shades, creases };
        summary = `第 ${frame} 帧上墨：${shades} 层色阶 + ${creases} 条折痕，写入「${layer.name}」共 ${added} 个 path`;
        break;
      }
      case 'reference.track': {
        const ref = project.reference;
        if (!ref) throw err('NOT_FOUND', '先执行 reference.load 导入参考片');
        const { from, to, step } = referenceRange(ref, cmd, 1, 90);
        const layerName = String(cmd.layerName ?? '描摹层');
        const frames: FrameRegions[] = [];
        for (let f = from; f <= to; f += step) {
          frames.push({ frame: f, regions: frameRegions(project, f, layerName) });
        }
        const opts = trackOptions(cmd);
        const { parts, unmatched } = trackRegions(frames, opts);
        ref.trackedParts = parts;
        mark(project.id);
        let interpolated = 0;
        if (cmd.fillGaps === true || cmd.fillGaps === 'true' || cmd.fillGaps === 1) {
          const resample = cmd.resample !== undefined ? Number(cmd.resample) : 32;
          // 先按帧归集所有部件的补间轮廓，再逐帧一次性清空写入，避免多部件互相覆盖
          const byFrame = new Map<number, Array<{ points: PathPoint[]; color: string; role: string }>>();
          for (const part of parts) {
            for (let i = 0; i + 1 < part.keys.length; i++) {
              const a = part.keys[i], b = part.keys[i + 1];
              if (!a || !b) continue;
              const span = b.frame - a.frame;
              if (span <= 1) continue;
              for (let f = Math.floor(a.frame) + 1; f < Math.ceil(b.frame); f++) {
                const pts = interpolateContour(a.points, b.points, (f - a.frame) / span, resample);
                const list = byFrame.get(f) ?? [];
                list.push({ points: pts, color: part.color, role: part.role });
                byFrame.set(f, list);
              }
            }
          }
          const tweenLayer = referenceLayer(project, '补间层', {
            layerId: cmd.tweenLayerId,
            layerName: cmd.tweenLayerName ?? '补间层',
          });
          for (const f of [...byFrame.keys()].sort((a, b) => a - b)) {
            resetFrame(project, tweenLayer, f);
            for (const item of byFrame.get(f) ?? []) {
              const el = newElement(project, tweenLayer, f,
                { kind: 'path', points: item.points, closed: true },
                { fill: item.color, fixedColor: true }, 0, 0);
              el.role = item.role;
              interpolated++;
            }
          }
          if (byFrame.size) mark(tweenLayer.id);
        }
        value = {
          parts: parts.map(p => ({ role: p.role, color: p.color, keyCount: p.keys.length })),
          unmatched, interpolated,
        };
        summary = `跨帧追踪 ${frames.length} 帧 → ${parts.length} 个部件 / ${unmatched} 个未匹配区域 / ${interpolated} 个补间 path`;
        break;
      }
      case 'reference.plan': {
        const ref = project.reference;
        if (!ref) throw err('NOT_FOUND', '先执行 reference.load 导入参考片');
        const step = Math.max(1, Math.floor(Number(cmd.step ?? 1)));
        const batchSize = Number(cmd.batchSize ?? 60);
        const shots: ShotPlan[] = planShots(ref.scenes, ref.fps, ref.frames, step);
        const batches: FrameBatch[] = [];
        for (const shot of shots) batches.push(...frameBatches(shot, batchSize));
        project.replica = mergeProgress(project.replica ?? emptyProgress(), {
          completed: [], failed: [], metrics: [], plan: shots,
        });
        mark(project.id);
        value = { shots, batches, totalFrames: ref.frames, shotCount: shots.length, batchCount: batches.length };
        summary = `全片分段编排：${shots.length} 个镜头 / ${batches.length} 个批次，覆盖 ${ref.frames} 帧（步长 ${step}）`;
        break;
      }
      case 'reference.progress': {
        const patch: ReplicaProgress = { completed: [], failed: [], metrics: [] };
        if (Array.isArray(cmd.completed)) patch.completed = (cmd.completed as unknown[]).map(String);
        if (Array.isArray(cmd.failed)) patch.failed = (cmd.failed as unknown[]).map(String);
        if (Array.isArray(cmd.metrics)) {
          for (const item of cmd.metrics) {
            if (!item || typeof item !== 'object') continue;
            const m = item as Record<string, unknown>;
            const frame = Number(m.frame), mae = Number(m.mae), matchRatio = Number(m.matchRatio);
            if (!Number.isFinite(frame) || !Number.isFinite(mae) || !Number.isFinite(matchRatio)) continue;
            patch.metrics.push({ frame, mae, matchRatio });
          }
        }
        const progress = mergeProgress(project.replica ?? emptyProgress(), patch);
        project.replica = progress;
        const raw = cmd.target && typeof cmd.target === 'object'
          ? cmd.target as Record<string, unknown> : {};
        const report = convergenceReport(progress, {
          maxMAE: raw.maxMAE !== undefined ? Number(raw.maxMAE) : CONVERGENCE_TARGET.maxMAE,
          minMatch: raw.minMatch !== undefined ? Number(raw.minMatch) : CONVERGENCE_TARGET.minMatch,
        });
        mark(project.id);
        value = { progress, report };
        summary = `复刻进度合并：${progress.completed.length} 完成 / ${progress.failed.length} 失败 / ${progress.metrics.length} 指标；平均 MAE ${report.avgMAE.toFixed(2)}、匹配 ${report.avgMatch.toFixed(3)}，收敛=${report.converged}`;
        break;
      }
      case 'reference.export': {
        const ref = project.reference;
        if (!ref) throw err('NOT_FOUND', '先执行 reference.load 导入参考片');
        const format = String(cmd.format ?? 'svg');
        if (format !== 'svg' && format !== 'sprite' && format !== 'gif') {
          throw err('INVALID_PARAM', `format 必须是 svg / sprite / gif，得到 ${format}`);
        }
        const defaultName = format === 'svg' ? 'export.svg'
          : format === 'sprite' ? 'export_sprite.json' : 'export.gif';
        const outPath = cmd.outPath !== undefined
          ? String(cmd.outPath) : resolvePath(ref.framesDir, defaultName);
        mkdirSync(dirname(outPath), { recursive: true });
        if (format === 'svg') {
          const frame = cmd.frame !== undefined ? Math.floor(Number(cmd.frame)) : 0;
          const shapes: VectorShape[] = [];
          for (const renderLayer of evaluateFrame(project, frame)) {
            for (const el of renderLayer.elements) {
              if (!el.visible || el.geometry.kind !== 'path') continue;
              const style = el.style;
              const shape: VectorShape = {
                points: el.geometry.points,
                fill: typeof style.fill === 'string' ? style.fill : '#000000',
              };
              if (typeof style.stroke === 'string') shape.stroke = style.stroke;
              if (typeof style.strokeWidth === 'number') shape.strokeWidth = style.strokeWidth;
              shapes.push(shape);
            }
          }
          writeFileSync(outPath, toSVG(shapes, ref.width, ref.height, project.canvas.background), 'utf8');
          value = { format, path: outPath, frame, shapes: shapes.length, width: ref.width, height: ref.height };
          summary = `导出第 ${frame} 帧 SVG：${shapes.length} 个 path → ${outPath}`;
        } else if (format === 'sprite') {
          const { from, to, step } = referenceRange(ref, cmd, 1, 30);
          const frameList = Array.isArray(cmd.frames)
            ? (cmd.frames as unknown[]).map(Number).filter(Number.isFinite)
            : gifPlan(ref.fps, from, to, step).frames;
          const cellW = Number(cmd.width ?? cmd.w ?? ref.width);
          const cellH = Number(cmd.height ?? cmd.h ?? ref.height);
          const sheetOpts: { columns?: number; padding?: number } = {};
          if (cmd.columns !== undefined) sheetOpts.columns = Number(cmd.columns);
          if (cmd.padding !== undefined) sheetOpts.padding = Number(cmd.padding);
          const layout = spriteSheet(frameList.map(f => ({ frame: f, width: cellW, height: cellH })), sheetOpts);
          writeFileSync(outPath, JSON.stringify({
            format: 'sprite',
            description: '精灵图集布局：cells 中每项给出帧号对应的左上角坐标与单元格尺寸，位图由调用方按此排布。',
            source: ref.videoPath, ...layout,
          }, null, 2), 'utf8');
          value = { format, path: outPath, ...layout, frameCount: frameList.length };
          summary = `导出精灵图集布局：${frameList.length} 帧 / ${layout.columns}×${layout.rows} → ${outPath}`;
        } else {
          // GIF 抽帧逐格调用 ffmpeg，默认只导出 1 秒预览，避免未给 to 时全片数千次抽帧；
          // 需要长片段时由 cmd.from / cmd.to / cmd.step 显式指定。
          const { from, to, step } = referenceRange(ref, cmd, 1, Math.max(0, Math.round(ref.fps) - 1));
          const plan = gifPlan(ref.fps, from, to, step);
          const w = Math.max(1, Math.floor(Number(cmd.width ?? cmd.w ?? 160)));
          const h = Math.max(1, Math.floor(Number(cmd.height ?? cmd.h ?? 90)));
          const pixels: Uint8Array[] = [];
          for (const f of plan.frames) {
            const { data } = extractRGBA(ref.videoPath, frameToSec(f, ref.fps), w, h);
            pixels.push(data);
          }
          encodeGIF(pixels, w, h, plan.delayMs, outPath);
          value = { format, path: outPath, frames: pixels.length, delayMs: plan.delayMs };
          summary = `导出 GIF：${pixels.length} 帧 / ${w}×${h} / ${plan.delayMs}ms 帧间隔 → ${outPath}`;
        }
        mark(project.id);
        break;
      }
      /** ── P8 内核接入：自动骨架绑定 / 跨帧稳定色板 / 运动矢量补间 ── */
      case 'reference.autoRig': {
        const ref = project.reference;
        if (!ref) throw err('NOT_FOUND', '先执行 reference.load 导入参考片');
        // 优先复用 reference.track 的结果；为空时才按帧区间描摹区域重新追踪
        let parts = ref.trackedParts ?? [];
        if (!parts.length) {
          const { from, to, step } = referenceRange(ref, cmd, 3, 120);
          const layerName = String(cmd.layerName ?? '描摹层');
          const frames: FrameRegions[] = [];
          for (let f = from; f <= to; f += step) {
            frames.push({ frame: f, regions: frameRegions(project, f, layerName) });
          }
          parts = trackRegions(frames, trackOptions(cmd)).parts;
        }
        const rigResult = buildAutoRig(parts, { ...autoRigOptions(cmd), roleMap: ref.partRoles });
        const apply = boolParam(cmd.apply);
        const skipped: Array<{ op: string; reason: string }> = [];
        let executed = 0;
        if (apply && rigResult.commands.length) {
          // 逐条 executeCore 执行；批处理模式下避免每命令克隆工程造成 O(n²) 内存
          const prevBatch = session.batchMode;
          session.batchMode = true;
          try {
            // rig id 固定 autoRig，重复 apply 时改名，避免 project.rigs 内出现同名骨架
            let rigId = 'autoRig';
            if (session.project.rigs.some(r => r.id === rigId)) {
              let n = 2;
              while (session.project.rigs.some(r => r.id === `autoRig_${n}`)) n++;
              rigId = `autoRig_${n}`;
            }
            const index = elementRefIndex(session.project);
            const rootId = index.get('root') ?? '';
            for (const [cmdName, rawArgs] of rigResult.commands) {
              const args: Record<string, unknown> = { ...rawArgs };
              let reason = '';
              if (cmdName === 'rig.create') {
                const raw = String(args.root ?? '');
                const id = raw.startsWith('$') ? (index.get(raw.slice(1)) ?? '') : raw;
                const hit = id ? findElement(session.project, id) : null;
                if (!hit || hit.element.role !== 'root') reason = `占位 ${raw} 未找到角色根节点`;
                else { args.root = id; args.id = rigId; }
              } else if (cmdName === 'mesh.weights') {
                const raw = String(args.element ?? '');
                const id = raw.startsWith('$') ? (index.get(raw.slice(1)) ?? '') : raw;
                const hit = id ? findElement(session.project, id) : null;
                if (!hit) reason = `占位 ${raw} 未找到工程元素`;
                else if (!hit.element.mesh) reason = `元素 ${id} 未绑定柔性网格`;
                else args.element = id;
                args.rig = rigId;
              } else if (cmdName === 'rig.bind') {
                const role = String(args.role ?? '');
                // 描摹部件的 role（part_N）通常不在角色子树内，engine 的 role 解析会落空，
                // 此时按注释约定改传 element 真实 id；角色子树内命中则保留原生 role 解析。
                const viaRole = rootId ? characterParts(session.project, rootId)[role] : undefined;
                if (!viaRole) {
                  const id = index.get(role) ?? index.get(refBase(role)) ?? '';
                  if (!id || !findElement(session.project, id)) reason = `role ${role} 未匹配到工程元素`;
                  else { delete args.role; args.element = id; }
                }
                args.rig = rigId;
              } else if (cmdName === 'rig.pose') {
                args.rig = rigId;
              }
              if (reason) { skipped.push({ op: cmdName, reason }); continue; }
              const r = executeCore(session, { ...args, op: cmdName });
              if (!r.ok) { skipped.push({ op: cmdName, reason: r.error?.message ?? r.summary }); continue; }
              mark(...r.changed);
              executed++;
            }
          } finally {
            session.batchMode = prevBatch;
          }
        }
        const bones: AutoBone[] = rigResult.bones.map(b => ({
          id: b.id,
          ...(b.parentId !== undefined ? { parentId: b.parentId } : {}),
          role: b.role,
          rest: { x: b.rest.x, y: b.rest.y },
          length: b.length,
          keys: b.keys.map(k => ({ frame: k.frame, angle: k.angle })),
        }));
        mark(session.project.id);
        value = {
          bones, commands: rigResult.commands, bindings: rigResult.bindings,
          rootRole: rigResult.rootRole, applied: apply,
          ...(skipped.length ? { skipped } : {}),
          partCount: parts.length,
        };
        summary = `自动骨架：${parts.length} 个部件 → ${bones.length} 根骨 / ${rigResult.commands.length} 条命令`
          + (apply ? `，已执行 ${executed} 条、跳过 ${skipped.length} 条` : '（仅返回计划，未写入工程）');
        break;
      }
      case 'reference.stabilize': {
        const ref = project.reference;
        if (!ref) throw err('NOT_FOUND', '先执行 reference.load 导入参考片');
        // 默认以最近描摹帧（或 cmd.frame）为锚，只取前 12 帧；显式 from/to/step 时同样上限 12 帧
        const traced = Object.keys(ref.tracedFrames).map(Number).filter(Number.isFinite);
        const anchor = cmd.frame !== undefined
          ? Math.floor(requireNumber(cmd.frame, 'frame'))
          : traced.reduce((a, b) => Math.max(a, b), 0);
        const MAX_SAMPLES = 12;
        const { from, to, step } = referenceRange(ref, {
          ...cmd,
          from: cmd.from ?? Math.max(0, anchor - (MAX_SAMPLES - 1)),
          to: cmd.to ?? anchor,
          step: cmd.step ?? 1,
        }, 1, MAX_SAMPLES - 1);
        const sampled: number[] = [];
        for (let f = from; f <= to && sampled.length < MAX_SAMPLES; f += step) sampled.push(f);
        const palettes: PaletteColor[][] = sampled.map(f => {
          const { data } = extractRGBA(ref.videoPath, frameToSec(f, ref.fps), ref.traceWidth, ref.traceHeight);
          return quantizePalette(
            data, ref.traceWidth, ref.traceHeight,
            cmd.maxColors !== undefined ? Number(cmd.maxColors) : 10,
            cmd.mergeDistance !== undefined ? Number(cmd.mergeDistance) : 34,
          );
        });
        const stabilized = stabilizePalette(palettes, temporalOptions(cmd));
        const drift: number[] = [];
        for (let i = 1; i < palettes.length; i++) {
          drift.push(paletteDrift(palettes[i - 1] ?? [], palettes[i] ?? []));
        }
        const avgDrift = drift.length ? drift.reduce((s, d) => s + d, 0) / drift.length : 0;
        ref.stablePalette = stabilized.palette;
        mark(session.project.id);
        value = {
          frames: sampled.length, palette: stabilized.palette, perFrame: stabilized.perFrame,
          drift, avgDrift, sampledFrames: sampled,
        };
        summary = `色板时间稳定：采样 ${sampled.length} 帧（${from}–${to}，步长 ${step}）→ ${stabilized.palette.length} 个锁定主色，平均漂移 ${avgDrift.toFixed(2)}`;
        break;
      }
      case 'reference.motion': {
        const ref = project.reference;
        if (!ref) throw err('NOT_FOUND', '先执行 reference.load 导入参考片');
        const frame = cmd.frame !== undefined ? Math.floor(requireNumber(cmd.frame, 'frame')) : 1;
        if (frame < 1 || frame > ref.frames - 1) throw err('INVALID_PARAM', `帧号 ${frame} 超出参考片可估计运动的范围`);
        const w = Math.max(1, Math.floor(Number(cmd.width ?? cmd.w ?? ref.traceWidth)));
        const h = Math.max(1, Math.floor(Number(cmd.height ?? cmd.h ?? ref.traceHeight)));
        // 只抽 2 帧：frame−1 与 frame
        const prev = extractRGBA(ref.videoPath, frameToSec(frame - 1, ref.fps), w, h).data;
        const cur = extractRGBA(ref.videoPath, frameToSec(frame, ref.fps), w, h).data;
        const vectors = estimateMotion(prev, cur, w, h, motionOptions(cmd));
        const energy = motionEnergy(vectors);
        const avgConfidence = vectors.length
          ? vectors.reduce((s, v) => s + v.confidence, 0) / vectors.length : 0;
        const warped: {
          applied: boolean; frame: number; layer?: string; ids: string[];
          contours: number; points: number; t: number;
        } = { applied: false, frame, ids: [], contours: 0, points: 0, t: 0.5 };
        if (boolParam(cmd.fillGaps)) {
          // 矢量网格在 w×h 分辨率上，描摹轮廓在工程画布坐标系：先按同一比例放大网格，
          // 再把位移减半（t=0.5）推进 frame−1 的轮廓，得到中间帧几何。
          const sx = ref.width / w, sy = ref.height / h;
          const halfVectors: MotionVector[] = vectors.map(v => ({
            x: v.x * sx, y: v.y * sy,
            dx: v.dx * sx * 0.5, dy: v.dy * sy * 0.5,
            confidence: v.confidence,
          }));
          const regions = frameRegions(project, frame - 1, String(cmd.layerName ?? '描摹层'));
          const layer = referenceLayer(project, '运动补偿层', {
            layerId: cmd.motionLayerId ?? cmd.layerId,
            layerName: cmd.motionLayerName ?? '运动补偿层',
          });
          resetFrame(project, layer, frame);
          for (const region of regions) {
            const pts = warpContour(region.points, halfVectors, ref.width, ref.height);
            if (!pts.length) continue;
            const el = newElement(project, layer, frame,
              { kind: 'path', points: pts, closed: true },
              { fill: region.color, fixedColor: true }, 0, 0);
            warped.ids.push(el.id);
            warped.points += pts.length;
          }
          warped.applied = true;
          warped.layer = layer.id;
          warped.contours = warped.ids.length;
          mark(layer.id);
        }
        mark(session.project.id);
        value = {
          frame, vectors: vectors.slice(0, 40), count: vectors.length, total: vectors.length,
          shown: Math.min(40, vectors.length), energy, avgConfidence,
          // warped 是生成的可编辑 path 数（便于 AI 直接判断与断言），细节放 warpDetail
          warped: warped.contours, warpDetail: warped,
        };
        summary = `第 ${frame} 帧运动估计：${vectors.length} 个块矢量（能量 ${energy.toFixed(2)}，平均置信 ${avgConfidence.toFixed(3)}）`
          + (warped.applied ? `；运动补偿层写入 ${warped.contours} 条中间帧 path` : '');
        break;
      }
      /** ── P9 内核接入：语义 ROI 绑定 / 逐帧墨线节奏 / 全片成片编排 ── */
      case 'reference.roi': {
        const ref = project.reference;
        if (!ref) throw err('NOT_FOUND', '先执行 reference.load 导入参考片');
        const traced = Object.keys(ref.tracedFrames).map(Number).filter(Number.isFinite);
        const frame = cmd.frame !== undefined
          ? Math.floor(requireNumber(cmd.frame, 'frame'))
          : traced.reduce((a, b) => Math.max(a, b), 0);
        const layerName = String(cmd.layerName ?? '描摹层');
        const regions = frameRegions(project, frame, layerName);
        const opts = semanticOptions(cmd);
        const result = bindSemanticRoles(regions, opts);
        const partRoles = ref.trackedParts?.length ? bindTrackedParts(ref.trackedParts, opts) : [];
        ref.semanticRoles = result;
        // 跨帧部件的语义名映射是文档级共享数据，autoRig 用它把 part_N 骨骼命名成 head/eye/tail
        ref.partRoles = Object.fromEntries(partRoles.map(p => [p.role, p.semanticRole])) as Record<string, SemanticRole>;
        mark(project.id);
        let applied = 0;
        if (boolParam(cmd.apply)) {
          const ids = ref.tracedFrames[String(frame)] ?? [];
          const roleById = new Map<string, SemanticRole>();
          for (const b of result.bindings) {
            const id = ids[b.regionIndex];
            if (id) roleById.set(id, b.role);
          }
          // 同一元素 id 在多个关键帧副本中出现，role 是语义身份，须全帧同步
          for (const layer of project.layers) {
            for (const kf of layer.frames) {
              for (const el of kf.elements ?? []) {
                const r = roleById.get(el.id);
                if (r) { el.role = r; applied++; }
              }
            }
          }
          if (applied) mark(project.id);
        }
        value = {
          frame, regions: regions.length, rois: result.rois,
          bindings: result.bindings, roles: result.roles,
          hierarchy: result.hierarchy, confidence: result.confidence,
          partRoles, report: roiReport(result), applied,
        };
        summary = `语义 ROI：第 ${frame} 帧 ${regions.length} 个描摹色块 → ${result.rois.length} 个角色 ROI / ${result.roles.length} 类语义部件`
          + `，平均置信度 ${result.confidence.toFixed(3)}`
          + (boolParam(cmd.apply) ? `，已把 role 写入 ${applied} 个元素副本` : '（仅返回绑定计划，未写入工程）');
        break;
      }
      case 'reference.roiRange': {
        const ref = project.reference;
        if (!ref) throw err('NOT_FOUND', '先执行 reference.load 导入参考片');
        const { from, to, step } = referenceRange(ref, cmd, 1, 29);
        const opts = semanticOptions(cmd);
        const layerName = String(cmd.layerName ?? '描摹层');
        // 一次建帧号 → 元素数组索引，避免逐帧遍历全部关键帧造成 O(帧数²)
        const byFrame = new Map<number, AnimElement[]>();
        for (const layer of project.layers) {
          for (const kf of layer.frames) {
            const list = byFrame.get(kf.index) ?? [];
            for (const el of kf.elements ?? []) list.push(el);
            byFrame.set(kf.index, list);
          }
        }
        const byRole: Record<string, number> = {};
        let frames = 0, bindings = 0, applied = 0;
        let last: SemanticRoiResult | null = null;
        const apply = boolParam(cmd.apply);
        for (let f = from; f <= to; f += step) {
          const regions = frameRegions(project, f, layerName);
          if (!regions.length) continue;
          const result = bindSemanticRoles(regions, opts);
          last = result;
          frames++;
          for (const b of result.bindings) {
            bindings++;
            byRole[b.role] = (byRole[b.role] ?? 0) + 1;
          }
          if (apply) {
            const ids = ref.tracedFrames[String(f)] ?? [];
            const roleById = new Map<string, SemanticRole>();
            for (const b of result.bindings) {
              const id = ids[b.regionIndex];
              if (id) roleById.set(id, b.role);
            }
            for (const el of byFrame.get(f) ?? []) {
              const r = roleById.get(el.id);
              if (r) { el.role = r; applied++; }
            }
          }
        }
        if (last) ref.semanticRoles = last;
        mark(project.id);
        value = { from, to, step, frames, bindings, byRole, applied, roles: Object.keys(byRole) };
        summary = `语义 ROI 批量绑定：${from}–${to}（步长 ${step}）扫描 ${frames} 个描摹帧 / ${bindings} 条绑定`
          + `，识别 ${Object.keys(byRole).length} 类语义部件` + (apply ? `，写入 ${applied} 个元素的 role` : '（仅返回统计）');
        break;
      }
      case 'reference.inkRhythm': {
        const ref = project.reference;
        if (!ref) throw err('NOT_FOUND', '先执行 reference.load 导入参考片');
        const { from, to } = referenceRange(ref, cmd, 1, 119);
        const beats = Array.from(new Set([
          ...(project.audio?.beats ?? []),
          ...(project.markers ?? []).map(m => m.frame),
        ].filter(Number.isFinite))).sort((a, b) => a - b);
        const motion = Array.isArray(cmd.motion)
          ? (cmd.motion as unknown[]).map(m => ({
            frame: Number((m as Record<string, unknown>).frame ?? 0),
            energy: Number((m as Record<string, unknown>).energy ?? 0),
          })).filter(m => Number.isFinite(m.frame) && Number.isFinite(m.energy))
          : motionFromParts(ref.trackedParts ?? []);
        const curve = deriveInkRhythm(
          { from, to, fps: ref.fps, motion, beats, parts: ref.trackedParts },
          inkRhythmOptions(cmd),
        );
        ref.inkCurve = curve;
        mark(project.id);
        const commands = inkCommands(curve, { step: Math.max(1, Math.floor(Number(cmd.step ?? 2))) });
        let executed = 0;
        const skipped: Array<{ op: string; reason: string }> = [];
        if (boolParam(cmd.apply) && commands.length) {
          const prevBatch = session.batchMode;
          session.batchMode = true;
          try {
            for (const [cmdName, args] of commands) {
              const r = executeCore(session, { ...args, op: cmdName });
              if (!r.ok) { skipped.push({ op: cmdName, reason: r.error?.message ?? r.summary }); continue; }
              mark(...r.changed);
              executed++;
            }
          } finally { session.batchMode = prevBatch; }
        }
        value = {
          from, to, keys: curve.keys.length, avgWidth: curve.avgWidth, avgFold: curve.avgFold,
          holds: curve.holds, motionPoints: motion.length, beats: beats.length,
          commands, applied: boolParam(cmd.apply), executed, skipped,
        };
        summary = `逐帧墨线节奏：${from}–${to} 帧 → ${curve.keys.length} 个关键帧（平均线宽 ${curve.avgWidth.toFixed(2)}、折痕 ${curve.avgFold.toFixed(3)}、保持帧 ${curve.holds.length}）`
          + (boolParam(cmd.apply) ? `，已写入 ${executed} 条 style.inkFrame` : '（曲线已存 reference.inkCurve，渲染层按帧取值）');
        break;
      }
      case 'style.inkFrame': {
        // inkCommands 的执行落点：把单帧线宽/折痕节奏合并进文档级共享曲线
        const ref = project.reference;
        if (!ref) throw err('NOT_FOUND', '先执行 reference.load 导入参考片');
        const frame = Math.max(0, Math.floor(requireNumber(cmd.frame, 'frame')));
        const key: InkFrameKey = {
          frame,
          strokeWidth: Number(cmd.strokeWidth ?? 3),
          foldIntensity: Number(cmd.foldIntensity ?? 0),
          creaseThreshold: Number(cmd.creaseThreshold ?? 0.62),
          inkAlpha: Number(cmd.inkAlpha ?? 1),
          motion: Number(cmd.motion ?? 0),
        };
        let curve = ref.inkCurve;
        if (!curve) {
          curve = { keys: [], from: frame, to: frame, avgWidth: key.strokeWidth, avgFold: key.foldIntensity, holds: [] };
          ref.inkCurve = curve;
        }
        const idx = curve.keys.findIndex(k => k.frame === frame);
        if (idx >= 0) curve.keys[idx] = key; else curve.keys.push(key);
        curve.keys.sort((a, b) => a.frame - b.frame);
        curve.from = Math.min(curve.from, frame);
        curve.to = Math.max(curve.to, frame);
        curve.avgWidth = curve.keys.reduce((s, k) => s + k.strokeWidth, 0) / curve.keys.length;
        curve.avgFold = curve.keys.reduce((s, k) => s + k.foldIntensity, 0) / curve.keys.length;
        mark(project.id);
        value = { frame, key, keys: curve.keys.length };
        summary = `写入第 ${frame} 帧墨线节奏：线宽 ${key.strokeWidth} / 折痕 ${key.foldIntensity}`;
        break;
      }
      case 'reference.film': {
        const ref = project.reference;
        if (!ref) throw err('NOT_FOUND', '先执行 reference.load 导入参考片');
        const plans = planShots(ref.scenes, ref.fps, ref.frames, 1);
        const shots: FilmShot[] = plans.map((p, i) => ({
          index: i, from: p.from, to: p.to, label: p.label,
          projectPath: cmd.projectPattern !== undefined
            ? String(cmd.projectPattern).replace('{n}', String(i))
            : `out/full_replica/shot${i}_project.json`,
        }));
        const plan = buildFilmPlan(shots, filmOptions(cmd, ref));
        project.film = plan;
        mkdirSync(dirname(plan.concatList), { recursive: true });
        writeFileSync(plan.concatList, concatListText(plan), 'utf8');
        mark(project.id);
        const continuity = validateContinuity(plan);
        value = {
          plan, report: filmReport(plan), continuity,
          concatList: plan.concatList, ffmpeg: ffmpegConcatArgs(plan, plan.outPath),
        };
        summary = `全片成片编排：${plan.shots.length} 个镜头 / ${plan.frames} 帧 / ${filmReport(plan).durationSec.toFixed(2)} 秒`
          + `，连续性 ${continuity.ok ? '无空档无重叠' : `${continuity.gaps.length} 空档 / ${continuity.overlaps.length} 重叠`}`
          + (plan.audioPath ? '，已挂载连续配乐' : '，无音轨');
        break;
      }
      case 'tween.setEasing': {
        const layer = findLayer(project, String(cmd.layerId ?? cmd.id));
        const frame = layer.frames.find(f => f.index === Number(cmd.frame));
        if (!frame) throw err('NOT_FOUND', '帧不存在');
        frame.easing = String(cmd.easing ?? 'linear');
        frame.type = 'tween';
        mark(layer.id);
        summary = `设置缓动 ${frame.easing}`;
        break;
      }
      case 'physics.materials': {
        value = Object.values(MATERIALS).map(m => ({
          name: m.name, label: m.label, restitution: m.restitution,
          reboundHeightRatio: Math.round(m.restitution * m.restitution * 1000) / 1000,
          friction: m.friction, squash: m.squash,
        }));
        summary = `列出 ${Object.values(MATERIALS).length} 种材料预设（弹起高度 = e² × 落下高度）`;
        break;
      }
      case 'physics.bakeBounce': {
        const id = String(cmd.elementId ?? cmd.element ?? cmd.id ?? '');
        const hit = findElement(project, id);
        if (!hit) throw err('NOT_FOUND', `元素 ${id} 不存在`, '先用 shape.addEllipse 创建小球并记下返回的 ID');
        const startY = Number(cmd.startY ?? hit.element.transform.y);
        const restY = requireNumber(cmd.restY ?? cmd.groundY, 'restY');
        const result = bounceTrajectory({
          fps: project.fps, frames: Number(cmd.frames ?? project.durationFrames),
          startX: Number(cmd.startX ?? hit.element.transform.x),
          x: Number(cmd.x ?? hit.element.transform.x),
          vx: Number(cmd.vx ?? 0),
          startY, restY,
          material: cmd.material as string | undefined,
          restitution: cmd.restitution as number | undefined,
          gravity: cmd.gravity as number | undefined,
          initialVy: cmd.initialVy as number | undefined,
          squash: cmd.squash as number | undefined,
          stretch: cmd.stretch as number | undefined,
          contactFrames: cmd.contactFrames as number | undefined,
          minBounceVy: cmd.minBounceVy as number | undefined,
          offsetX: cmd.offsetX as number | undefined,
          offsetY: cmd.offsetY as number | undefined,
        });
        const baked = bakePhysicsFrames(project, hit.layer, id, result.frames, {
          useX: cmd.bakeX !== false, useY: true,
          useScale: cmd.bakeScale !== false, useRotation: false,
        });
        mark(hit.layer.id, id);
        value = { baked, metrics: result.metrics };
        summary = `烘焙弹跳：${baked} 帧，首次弹起高度 ${result.metrics.firstReboundHeight.toFixed(1)}px (= e² × 落下高度)，共 ${result.metrics.bounceCount} 次弹跳`;
        break;
      }
      case 'physics.bakeJump': {
        const id = String(cmd.elementId ?? cmd.element ?? cmd.id ?? '');
        const hit = findElement(project, id);
        if (!hit) throw err('NOT_FOUND', `元素 ${id} 不存在`);
        const frames = jumpTrajectory({
          fps: project.fps, frames: Number(cmd.frames ?? 30),
          startX: Number(cmd.startX ?? hit.element.transform.x),
          startY: Number(cmd.startY ?? hit.element.transform.y),
          endX: requireNumber(cmd.endX, 'endX'), endY: requireNumber(cmd.endY, 'endY'),
          gravity: cmd.gravity as number | undefined,
          apexHeight: cmd.apexHeight as number | undefined,
          rotation: cmd.rotation as number | undefined,
          squash: cmd.squash as number | undefined,
          offsetX: cmd.offsetX as number | undefined,
          offsetY: cmd.offsetY as number | undefined,
        });
        const baked = bakePhysicsFrames(project, hit.layer, id, frames, {
          useX: true, useY: true, useScale: true, useRotation: cmd.rotation !== undefined,
        });
        mark(hit.layer.id, id);
        value = { baked, frames: frames.length };
        summary = `烘焙跳跃抛物线：${baked} 帧`;
        break;
      }
      case 'physics.bakeSpring': {
        const id = String(cmd.elementId ?? cmd.element ?? cmd.id ?? '');
        const hit = findElement(project, id);
        if (!hit) throw err('NOT_FOUND', `元素 ${id} 不存在`);
        const total = Number(cmd.frames ?? 30);
        let targets = cmd.targets as Array<{ x: number; y: number }> | undefined;
        if (!targets) {
          const sourceId = String(cmd.followElement ?? cmd.follow ?? '');
          const sourceHit = findElement(project, sourceId);
          if (!sourceHit) throw err('NOT_FOUND', `跟随目标 ${sourceId} 不存在`, '提供 targets 数组或 followElement');
          targets = [];
          for (let f = 0; f < total; f++) {
            const rendered = evaluateFrame(project, f).flatMap(l => l.elements).find(e => e.id === sourceId);
            targets.push(rendered ? { x: rendered.transform.x, y: rendered.transform.y } : { x: 0, y: 0 });
          }
        }
        const frames = springFollowThrough({
          fps: project.fps, frames: total, targets,
          stiffness: cmd.stiffness as number | undefined,
          damping: cmd.damping as number | undefined,
          amplitude: cmd.amplitude as number | undefined,
        });
        const baked = bakePhysicsFrames(project, hit.layer, id, frames, {
          useX: true, useY: true, useScale: false, useRotation: false,
        });
        mark(hit.layer.id, id);
        value = { baked };
        summary = `烘焙弹簧跟随：${baked} 帧`;
        break;
      }
      case 'physics.simulate': {
        // 多刚体碰撞：创建刚体对应图层与元素，模拟后烘焙
        const specs = (cmd.bodies ?? []) as RigidBodySpec[];
        if (!Array.isArray(specs) || specs.length === 0) throw err('INVALID_PARAM', 'bodies 必须是非空数组');
        const total = Number(cmd.frames ?? 60);
        const startFrame = Math.max(0, Number(cmd.startFrame ?? 0));
        const sim = simulateRigidBodies(specs, {
          fps: project.fps, frames: total,
          gravityY: cmd.gravityY as number | undefined,
          groundY: cmd.groundY as number | undefined,
          groundWidth: cmd.groundWidth as number | undefined,
        });
        const created: string[] = [];
        for (const spec of specs) {
          if (spec.isStatic) continue;
          const layer: Layer = {
            id: nextId(project, 'layer'), name: `${spec.id} (phys)`, type: 'normal',
            index: project.layers.length, visible: true, locked: false, opacity: 1,
            blendMode: 'normal', frames: [],
          };
          project.layers.push(layer);
          const geometry: Geometry = spec.shape === 'circle'
            ? { kind: 'ellipse', x: 0, y: 0, rx: spec.radius ?? 20, ry: spec.radius ?? 20 }
            : { kind: 'rect', x: -(spec.width ?? 40) / 2, y: -(spec.height ?? 40) / 2, w: spec.width ?? 40, h: spec.height ?? 40 };
          // 元素在帧 0 创建但先隐藏，仅在模拟区间可见
          const element = newElement(project, layer, 0, geometry, { fill: cmd.fill ?? '#3498db' }, spec.x, spec.y);
          element.visible = false;
          const frames: PhysicsFrame[] = sim.frames.map((snap, f) => {
            const pose = snap[spec.id];
            return {
              frame: startFrame + f, x: pose.x, y: pose.y, vx: 0, vy: 0,
              scaleX: 1, scaleY: 1,
              rotation: pose.angle * 180 / Math.PI, contact: false,
            };
          });
          const baked = bakePhysicsFrames(project, layer, element.id, frames, {
            useX: true, useY: true, useScale: false, useRotation: true,
          });
          // 起始帧设为可见，模拟结束后再隐藏
          const startKf = ensureKeyframe(project, layer, startFrame);
          const visibleEl = startKf.elements?.find(e => e.id === element.id);
          if (visibleEl) visibleEl.visible = true;
          const endFrame = Math.min(project.durationFrames, startFrame + total);
          if (endFrame < project.durationFrames) {
            const after = ensureKeyframe(project, layer, endFrame);
            const hiddenEl = after.elements?.find(e => e.id === element.id);
            if (hiddenEl) hiddenEl.visible = false;
          }
          mark(layer.id, element.id);
          created.push(element.id);
          value = { ...(value as object ?? {}), [spec.id]: { element: element.id, baked } };
        }
        summary = `刚体模拟 ${specs.length} 个物体 × ${total} 帧，烘焙 ${created.length} 个可编辑元素`;
        value = { ...(value as object ?? {}), durationMs: sim.durationMs };
        break;
      }
      case 'doc.get': {
        if (cmd.depth === 'summary') {
          value = { ...project, layers: project.layers.map(l => ({ ...l, frames: l.frames.map(f => ({ index: f.index, type: f.type })) })) };
        } else value = project;
        summary = '读取文档';
        break;
      }
      case 'doc.diff': {
        const from = Number(cmd.from ?? Math.max(0, project.version - 1));
        const snap = session.snapshots.get(from);
        if (!snap) throw err('NOT_FOUND', `版本 ${from} 的快照不存在`, '用 state.get 查看可用版本');
        value = diffProjects(snap, project);
        summary = `对比版本 ${from} 与 ${project.version}`;
        break;
      }
      case 'state.get': {
        const since = Number(cmd.since ?? 0);
        const snap = session.snapshots.get(since);
        const diff = snap ? diffProjects(snap, project) : { added: [], removed: [], modified: [] };
        value = {
          version: project.version,
          since,
          changed: [...diff.added, ...diff.modified, ...diff.removed],
          diff,
          recentChanges: session.changes.filter(c => c.version > since),
        };
        summary = `当前版本 ${project.version}`;
        break;
      }
      case 'doc.validate': {
        const validation = validateProject(project);
        value = validation;
        summary = validation.ok ? '校验通过' : '校验发现问题';
        break;
      }
      case 'preview.frame': {
        value = { frame: Number(cmd.frame ?? 0), version: project.version };
        summary = '读取预览帧数据';
        break;
      }
      case 'undo': {
        const previous = session.undoStack.pop();
        if (!previous) throw err('NOT_FOUND', '没有可撤销的操作');
        session.redoStack.push(clone(project));
        const restored = clone(previous);
        const targetVersion = project.version + 1;
        restored.version = targetVersion;
        session.project = restored;
        session.snapshots.set(targetVersion, clone(restored));
        if (session.snapshots.size > SNAPSHOT_LIMIT) {
          const oldest = [...session.snapshots.keys()].sort((a, b) => a - b);
          for (const v of oldest.slice(0, session.snapshots.size - SNAPSHOT_LIMIT)) {
            if (v !== 0 && v !== targetVersion) session.snapshots.delete(v);
          }
        }
        const diff = diffProjects(project, restored);
        mark(...diff.added, ...diff.modified, ...diff.removed);
        summary = `撤销到第 ${previous.version} 版的内容`;
        break;
      }
      case 'redo': {
        const next = session.redoStack.pop();
        if (!next) throw err('NOT_FOUND', '没有可重做的操作');
        session.undoStack.push(clone(project));
        const restored = clone(next);
        const targetVersion = project.version + 1;
        restored.version = targetVersion;
        session.project = restored;
        session.snapshots.set(targetVersion, clone(restored));
        if (session.snapshots.size > SNAPSHOT_LIMIT) {
          const oldest = [...session.snapshots.keys()].sort((a, b) => a - b);
          for (const v of oldest.slice(0, session.snapshots.size - SNAPSHOT_LIMIT)) {
            if (v !== 0 && v !== targetVersion) session.snapshots.delete(v);
          }
        }
        const diff = diffProjects(project, restored);
        mark(...diff.added, ...diff.modified, ...diff.removed);
        summary = '重做';
        break;
      }
      default:
        throw err('UNKNOWN_OP', `尚不支持的操作: ${op}`, '用 anim.discover 查看 P0 可用命令');
    }

    if (session.batchMode && MUTATING.has(op) && op !== 'undo' && op !== 'redo') {
      // 批处理轻量递增：只改数字，不做工程克隆；undo 由 runDSL 整批记录
      session.project.version += 1;
    } else if (before && MUTATING.has(op) && op !== 'undo' && op !== 'redo') {
      record(session, before, changed, summary);
    } else if ((op === 'undo' || op === 'redo') && before) {
      const change: ChangeRecord = { version: session.project.version, changed, summary };
      session.changes.push(change);
      session.dirty = true;
    }

    return { ok: true, changed, summary, value };
  } catch (error) {
    if (before) session.project = before;
    const e = error as Error & { code?: string; hint?: string; retryable?: boolean };
    return {
      ok: false,
      changed: [],
      summary: e.message,
      error: {
        code: e.code ?? 'INTERNAL_ERROR',
        message: e.message,
        hint: e.hint,
        retryable: e.retryable ?? false,
      },
    };
  }
}

export function createSession(handle: string, project: Project): Session {
  return {
    handle,
    project,
    undoStack: [],
    redoStack: [],
    snapshots: new Map([[project.version, clone(project)]]),
    changes: [],
    dirty: false,
  };
}
