/**
 * L3 · 骨骼与形变（Rigging & Skinning）
 *
 * 能力属于内核，不写进一次性脚本：
 *   - 骨骼链（FK）：每根骨骼有 rest 姿态，按帧的 angles 增量驱动；
 *   - 线性混合蒙皮（LBS）：元素的几何顶点按 boneId 权重做 Σ wᵢ·Mᵢ(p) 混合，
 *     Mᵢ = Worldᵢ(current) · Worldᵢ(rest)⁻¹，因此未绑定的部件完全不受影响；
 *   - 自由形变（FFD）：把 bend/taper/wave 烘焙成该帧的可编辑几何关键帧；
 *   - 2-bone IK：给末端目标，解析求出关节角度并写成骨骼关键帧。
 *
 * 骨骼与部件几何共用「角色根节点局部坐标系」，所以求值层在 worldMatrix 之前
 * 对求值副本的 geometry 做形变即可，渲染器无需感知骨骼存在。
 */

import type { AnimElement, BoneSpec, Geometry, Matrix2D, Project, RigSpec } from './types.js';

const DEG = Math.PI / 180;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

type Pt = { x: number; y: number; inX?: number; inY?: number; outX?: number; outY?: number };
export type PointTransform = (x: number, y: number) => [number, number];

/** 2D 仿射工具（与引擎矩阵同构，独立实现避免循环依赖） */
function mat(originX: number, originY: number, degrees: number): Matrix2D {
  const r = degrees * DEG, c = Math.cos(r), s = Math.sin(r);
  return [c, s, -s, c, originX, originY];
}
function mul(m: Matrix2D, n: Matrix2D): Matrix2D {
  const [a, b, c, d, e, f] = m, [A, B, C, D, E, F] = n;
  return [a * A + c * B, b * A + d * B, a * C + c * D, b * C + d * D, a * E + c * F + e, b * E + d * F + f];
}
function inv(m: Matrix2D): Matrix2D {
  const [a, b, c, d, e, f] = m;
  const det = a * d - b * c || 1e-9;
  const A = d / det, B = -b / det, C = -c / det, D = a / det;
  return [A, B, C, D, -(A * e + C * f), -(B * e + D * f)];
}
function apply(m: Matrix2D, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}
const IDENTITY: Matrix2D = [1, 0, 0, 1, 0, 0];

export interface BoneWorld {
  id: string;
  ox: number;
  oy: number;
  ex: number;
  ey: number;
  dir: number;
  matrix: Matrix2D;
  delta: Matrix2D;
}

/** 求解某帧所有骨骼的世界姿态与形变增量矩阵 */
export function evalRig(rig: RigSpec, frame: number): BoneWorld[] {
  const angles = rigAnglesAt(rig, frame);
  const solve = (deltas: Record<string, number>): BoneWorld[] => {
    const out: BoneWorld[] = [];
    const byId = new Map<string, BoneWorld>();
    // bones 保证按父在前排列；createRig 会做拓扑排序
    for (const bone of rig.bones) {
      const parent = bone.parent ? byId.get(bone.parent) : undefined;
      const dir = (parent?.dir ?? 0) + bone.angle + (deltas[bone.id] ?? 0);
      let ox: number, oy: number;
      if (parent) {
        const pr = parent.dir * DEG;
        ox = parent.ex + Math.cos(pr) * bone.x - Math.sin(pr) * bone.y;
        oy = parent.ey + Math.sin(pr) * bone.x + Math.cos(pr) * bone.y;
      } else { ox = bone.x; oy = bone.y; }
      const matrix = mat(ox, oy, dir);
      const p = matrix;
      out.push({
        id: bone.id, ox, oy,
        ex: ox + p[0] * bone.length, ey: oy + p[1] * bone.length,
        dir, matrix, delta: IDENTITY,
      });
      byId.set(bone.id, out[out.length - 1]);
    }
    return out;
  };
  const rest = solve({});
  const cur = solve(angles);
  const restById = new Map(rest.map(b => [b.id, b]));
  for (const b of cur) b.delta = mul(b.matrix, inv(restById.get(b.id)!.matrix));
  return cur;
}

/** 骨骼角度按关键帧插值（增量角度，度） */
export function rigAnglesAt(rig: RigSpec, frame: number): Record<string, number> {
  const keys = [...rig.keys].sort((a, b) => a.frame - b.frame);
  if (!keys.length || frame < keys[0].frame) return {};   // 第一个关键帧之前保持 rest 姿态
  let k0 = keys[0];
  for (const k of keys) if (k.frame <= frame) k0 = k; else break;
  const k1 = keys.find(k => k.frame > frame);
  const t = k1 ? clamp((frame - k0.frame) / Math.max(1, k1.frame - k0.frame), 0, 1) : 0;
  const eased = k0.easing === 'easeInOut' ? (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2)
    : k0.easing === 'easeOut' ? 1 - (1 - t) * (1 - t)
      : k0.easing === 'easeIn' ? t * t : t;
  const out: Record<string, number> = {};
  const ids = new Set([...Object.keys(k0.angles), ...(k1 ? Object.keys(k1.angles) : [])]);
  for (const id of ids) out[id] = (k0.angles[id] ?? 0) + ((k1?.angles[id] ?? k0.angles[id] ?? 0) - (k0.angles[id] ?? 0)) * eased;
  return out;
}

/** 拓扑排序，保证父骨骼先于子骨骼 */
export function sortBones(bones: BoneSpec[]): BoneSpec[] {
  const out: BoneSpec[] = [];
  const done = new Set<string>();
  let guard = 0;
  while (out.length < bones.length && guard++ < bones.length * 3) {
    for (const b of bones) {
      if (done.has(b.id)) continue;
      if (!b.parent || done.has(b.parent)) { out.push(b); done.add(b.id); }
    }
  }
  for (const b of bones) if (!done.has(b.id)) out.push({ ...b, parent: undefined });
  return out;
}

/** 依据角色类型生成默认四足骨架（根节点在双脚之间的地面点） */
export function defaultRigBones(type: string): BoneSpec[] {
  const cat = type === 'mouse'
    ? { hipY: -28, spineL: 32, headL: 24, legY: 10, legL: 22, tailL: 44, earL: 16 }
    : { hipY: -74, spineL: 66, headL: 44, legY: 16, legL: 44, tailL: 82, earL: 30 };
  const y = cat.hipY;
  return sortBones([
    { id: 'hip', x: 0, y, angle: 0, length: 1 },
    { id: 'spine', parent: 'hip', x: -1, y: 0, angle: -72, length: cat.spineL },
    { id: 'head', parent: 'spine', x: 0, y: 0, angle: -18, length: cat.headL },
    { id: 'earL', parent: 'head', x: -6, y: -4, angle: -28, length: cat.earL },
    { id: 'earR', parent: 'head', x: 6, y: -4, angle: 28, length: cat.earL },
    { id: 'tail', parent: 'hip', x: -2, y: 0, angle: 150, length: cat.tailL },
    { id: 'legBL', parent: 'hip', x: -34, y: 60, angle: 90, length: cat.legL },
    { id: 'legBR', parent: 'hip', x: -8, y: 60, angle: 90, length: cat.legL },
    { id: 'legFL', parent: 'hip', x: 22, y: 60, angle: 90, length: cat.legL },
    { id: 'legFR', parent: 'hip', x: 48, y: 60, angle: 90, length: cat.legL },
  ]);
}

/** 把几何统一转成可逐点变换的形式，再烘焙回可编辑几何 */
export function deformGeometry(geometry: Geometry, fn: PointTransform): Geometry {
  const [ox, oy] = fn(0, 0);
  const linear = (dx: number, dy: number): [number, number] => {
    const [x, y] = fn(dx, dy);
    return [x - ox, y - oy];
  };
  const movePt = (p: Pt): Pt => {
    const [nx, ny] = fn(p.x, p.y);
    const out: Pt = { x: nx, y: ny };
    if (p.inX !== undefined || p.inY !== undefined) {
      const [ix, iy] = linear(p.inX ?? 0, p.inY ?? 0);
      out.inX = ix; out.inY = iy;
    }
    if (p.outX !== undefined || p.outY !== undefined) {
      const [hx, hy] = linear(p.outX ?? 0, p.outY ?? 0);
      out.outX = hx; out.outY = hy;
    }
    return out;
  };
  if (geometry.kind === 'path') return { ...geometry, points: geometry.points.map(movePt) };
  if (geometry.kind === 'line') {
    const [x1, y1] = fn(geometry.x1, geometry.y1);
    const [x2, y2] = fn(geometry.x2, geometry.y2);
    return { ...geometry, x1, y1, x2, y2 };
  }
  if (geometry.kind === 'ellipse') {
    const k = 0.5523, { x: cx, y: cy, rx, ry } = geometry;
    const pts: Pt[] = [
      { x: cx + rx, y: cy, inX: 0, inY: -k * ry, outX: 0, outY: k * ry },
      { x: cx, y: cy + ry, inX: k * rx, inY: 0, outX: -k * rx, outY: 0 },
      { x: cx - rx, y: cy, inX: 0, inY: k * ry, outX: 0, outY: -k * ry },
      { x: cx, y: cy - ry, inX: -k * rx, inY: 0, outX: k * rx, outY: 0 },
    ].map(movePt);
    return { kind: 'path', points: pts, closed: true };
  }
  if (geometry.kind === 'rect') {
    const { x, y, w, h } = geometry;
    const pts: Pt[] = [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }].map(p => movePt(p));
    return { kind: 'path', points: pts, closed: true };
  }
  return geometry;
}

/** 求值阶段：对绑定了骨骼的元素做线性混合蒙皮（只改求值副本） */
export function applySkin(project: Project, elements: AnimElement[], frame: number): void {
  const bound = elements.filter(e => e.skin);
  if (!bound.length || !project.rigs?.length) return;
  const rigMap = new Map(project.rigs.map(r => [r.id, r]));
  const deltaCache = new Map<string, Map<string, Matrix2D>>();
  for (const el of bound) {
    const rig = rigMap.get(el.skin!.rig);
    if (!rig) continue;
    let deltas = deltaCache.get(rig.id);
    if (!deltas) {
      deltas = new Map(evalRig(rig, frame).map(b => [b.id, b.delta]));
      deltaCache.set(rig.id, deltas);
    }
    const raw = Object.entries(el.skin!.weights).filter(([, w]) => w > 0);
    if (!raw.length) continue;
    const total = raw.reduce((s, [, w]) => s + w, 0) || 1;
    const entries = raw.map(([id, w]) => ({ m: deltas.get(id) ?? IDENTITY, w: w / total }));
    const fn: PointTransform = (x, y) => {
      let px = 0, py = 0;
      for (const { m, w } of entries) {
        const [ax, ay] = apply(m, x, y);
        px += ax * w; py += ay * w;
      }
      return [px, py];
    };
    el.geometry = deformGeometry(el.geometry, fn);
  }
}

/** FFD 自由形变：bend / taper / wave，输出一个点变换函数，供 rig.deform 烘焙 */
export function freeFormDeform(
  geometry: Geometry,
  options: { bend?: number; taper?: number; wave?: number; axis?: 'x' | 'y'; frequency?: number },
): PointTransform {
  const box = geometryBounds(geometry);
  const cy = (box.minY + box.maxY) / 2;
  const span = Math.max(1, box.maxY - box.minY);
  const axis = options.axis ?? 'y';
  const bend = options.bend ?? 0;
  const taper = options.taper ?? 0;
  const wave = options.wave ?? 0;
  const freq = options.frequency ?? 2;
  return (x, y) => {
    const u = clamp((y - box.minY) / span, 0, 1);
    const t = (axis === 'y' ? y - cy : x - box.minX) / span;
    const scale = 1 + taper * u;
    let nx = x * scale;
    let ny = y;
    if (bend) nx += bend * t * t * span * 0.5;
    if (wave) ny += wave * Math.sin(u * Math.PI * 2 * freq) * span * 0.06;
    return axis === 'x' ? [x + ny - y, ny] : [nx, ny];
  };
}

export function geometryBounds(g: Geometry): { minX: number; minY: number; maxX: number; maxY: number } {
  let xs: number[] = [], ys: number[] = [];
  if (g.kind === 'path') { xs = g.points.map(p => p.x); ys = g.points.map(p => p.y); }
  else if (g.kind === 'rect') { xs = [g.x, g.x + g.w]; ys = [g.y, g.y + g.h]; }
  else if (g.kind === 'ellipse') { xs = [g.x - g.rx, g.x + g.rx]; ys = [g.y - g.ry, g.y + g.ry]; }
  else if (g.kind === 'line') { xs = [g.x1, g.x2]; ys = [g.y1, g.y2]; }
  else return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
}

/**
 * CCD 逆运动学：把 leafId 及其祖先组成链，迭代旋转关节使骨骼末端逼近目标。
 * 返回可直接写入 rig.pose 的角度增量（度）。支持任意链长，不依赖解析解的二骨假设。
 */
export function solveIK(rig: RigSpec, leafId: string, targetX: number, targetY: number): Record<string, number> | null {
  const chain: BoneSpec[] = [];
  let cursor = rig.bones.find(b => b.id === leafId);
  while (cursor && chain.length < 6) {
    chain.unshift(cursor);
    cursor = cursor.parent ? rig.bones.find(b => b.id === cursor!.parent) : undefined;
  }
  if (chain.length < 2) return null;
  const deltas: Record<string, number> = {};
  const joints = chain.slice(0, -1);           // 末端骨骼自身不旋转（末端点由父关节决定）
  const leafWorldId = chain[chain.length - 1].id;
  for (let iter = 0; iter < 32; iter++) {
    const probe: RigSpec = { ...rig, keys: [{ frame: 0, angles: { ...deltas } }] };
    const world = evalRig(probe, 0);
    for (let j = joints.length - 1; j >= 0; j--) {
      const bone = joints[j];
      const w = world.find(b => b.id === bone.id)!;
      const tip = world.find(b => b.id === leafWorldId)!;
      const a1 = Math.atan2(tip.ey - w.oy, tip.ex - w.ox);
      const a2 = Math.atan2(targetY - w.oy, targetX - w.ox);
      let diff = a2 - a1;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      deltas[bone.id] = (deltas[bone.id] ?? 0) + diff / DEG * 0.65;
      // 用更新后的角度重算，供同一轮更靠近根的关节使用
      const w2 = evalRig({ ...rig, keys: [{ frame: 0, angles: { ...deltas } }] }, 0);
      for (const b of world) {
        const n = w2.find(x => x.id === b.id)!;
        b.ox = n.ox; b.oy = n.oy; b.ex = n.ex; b.ey = n.ey; b.dir = n.dir;
      }
    }
  }
  for (const id of Object.keys(deltas)) deltas[id] = Math.round(deltas[id] * 100) / 100;
  return deltas;
}
