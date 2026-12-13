/**
 * P2 · 柔性网格形变（Rubber-hose / Quad Mesh Skinning）
 *
 * 与 v0.3.0 的刚体级 LBS 不同，这里把部件变成沿轴参数化的 quad 网格：
 *   - 每个顶点有 (u, v)：u 沿轴 0(根)→1(末端)，v 横向 -1→+1；
 *   - 关节角曲线 angles[]（每段一个增量角，度）决定中心线方向 φ(u)；
 *   - 中心线由数值积分 P(u) = origin + ∫₀ᵘ (cos φ, sin φ)·L ds 得到；
 *   - 顶点 = P(u) + n(u)·v·halfWidth(u)，因此能弯、能折、能卷成圆盘；
 *   - stretch / squash 分别缩放轴向长度与横向宽度，配合 areaPreserve 近似面积守恒；
 *   - 可选叠加 rig 的逐顶点权重 LBS（每个顶点独立权重，而非整元素一个权重）。
 *
 * 关键架构约束（沿用 v0.3.0 修复的 P0 缺陷）：
 * 文档只保存 rest 网格参数与关节角关键帧；求值层 applyMesh 每帧从 rest 重新计算，
 * 只改求值副本的 geometry，绝不把变形结果写回文档，避免任何累积漂移。
 * mesh.bake 是唯一显式把某帧变形烘焙成普通可编辑 path 的入口。
 */

import type { Geometry, MeshBinding, MeshJointKey, Project, AnimElement } from './types.js';
import { evalRig } from './rig.js';

const DEG = Math.PI / 180;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

type Pt = { x: number; y: number; inX?: number; inY?: number; outX?: number; outY?: number };

export interface HoseOptions {
  origin?: { x: number; y: number };
  angle?: number;
  length: number;
  widthRoot?: number;
  widthTip?: number;
  segments?: number;
  smooth?: boolean;
  rig?: string;
  /** 肢体语义，供表演层选择膝/肘/尾巴的关节曲线 */
  kind?: 'leg' | 'arm' | 'tail';
  /** 末端圆帽（卡通手脚），默认关闭以保持 mesh.limb 的通用性 */
  roundCap?: boolean;
}

/** 顶点索引：一侧(v=+1，偶数索引) i=0..seg 正序，另一侧(v=-1，奇数索引) i=seg..0 倒序，构成闭合轮廓 */
export function hoseOutline(segments: number): number[] {
  const cols = segments + 1;
  const out: number[] = [];
  for (let i = 0; i < cols; i++) out.push(i * 2);              // 左列
  for (let i = cols - 1; i >= 0; i--) out.push(i * 2 + 1);     // 右列倒序
  return out;
}

/** 生成一条橡皮管 quad 网格的 rest 绑定，并给出对应的闭合 path 几何 */
export function createHoseMesh(opts: HoseOptions): { binding: MeshBinding; geometry: Geometry } {
  const segments = Math.max(3, Math.round(opts.segments ?? 8));
  const binding: MeshBinding = {
    origin: opts.origin ?? { x: 0, y: 0 },
    angle: opts.angle ?? -90,
    length: Math.max(1, opts.length),
    widthRoot: opts.widthRoot ?? Math.max(2, opts.length * 0.12),
    widthTip: opts.widthTip ?? Math.max(2, opts.length * 0.09),
    segments,
    keys: [],
    smooth: opts.smooth ?? true,
    rig: opts.rig,
    ...(opts.kind ? { kind: opts.kind } : {}),
    ...(opts.roundCap ? { roundCap: true } : {}),
  };
  return { binding, geometry: { kind: 'path', points: meshPointsAt(binding, -1), closed: true } };
}

/** 关节角曲线按帧插值（与 rigAnglesAt 同构；首帧之前保持 rest） */
export function meshStateAt(binding: MeshBinding, frame: number): { angles: number[]; stretch: number; squash: number } {
  const keys = [...binding.keys].sort((a, b) => a.frame - b.frame);
  const zero = { angles: new Array(binding.segments).fill(0) as number[], stretch: 1, squash: 1 };
  if (!keys.length || frame < keys[0].frame) return zero;
  let k0 = keys[0];
  for (const k of keys) if (k.frame <= frame) k0 = k; else break;
  const k1 = keys.find(k => k.frame > frame);
  const t = k1 ? clamp((frame - k0.frame) / Math.max(1, k1.frame - k0.frame), 0, 1) : 0;
  const eased = k0.easing === 'easeInOut' ? (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2)
    : k0.easing === 'easeOut' ? 1 - (1 - t) * (1 - t)
      : k0.easing === 'easeIn' ? t * t : t;
  const lerp = (a: number, b: number) => a + (b - a) * eased;
  const a0 = k0.angles, a1 = k1?.angles ?? a0;
  const angles: number[] = [];
  for (let i = 0; i < binding.segments; i++) angles.push(lerp(a0[i] ?? 0, a1[i] ?? 0));
  return {
    angles,
    stretch: lerp(k0.stretch ?? 1, k1?.stretch ?? k0.stretch ?? 1),
    squash: lerp(k0.squash ?? 1, k1?.squash ?? k0.squash ?? 1),
  };
}

/** 段内线性累积的方向角（弧度），保证分段关节角平滑过渡而非阶跃 */
function directionAt(u: number, dir0: number, angles: number[], segments: number): number {
  const pos = clamp(u, 0, 1) * segments;
  const idx = Math.min(segments - 1, Math.floor(pos));
  const frac = pos - idx;
  let acc = 0;
  for (let i = 0; i < idx; i++) acc += angles[i] ?? 0;
  acc += (angles[idx] ?? 0) * frac;
  return dir0 + acc * DEG;
}

/** 计算某帧变形后的轮廓顶点（可选叠加逐顶点骨骼权重 LBS） */
export function meshPointsAt(binding: MeshBinding, frame: number, project?: Project): Pt[] {
  const { angles, stretch, squash } = meshStateAt(binding, frame);
  const { origin, angle, length, widthRoot, widthTip, segments } = binding;
  const dir0 = angle * DEG;
  const L = length * Math.max(0.02, stretch);
  const cols = segments + 1;
  let outline = hoseOutline(segments);

  // 中心线数值积分：步数取分段数的 6 倍，方向由关节角曲线给出
  const steps = segments * 6;
  const ds = L / steps;
  const centers: Array<{ x: number; y: number; phi: number }> = [];
  let cx = origin.x, cy = origin.y;
  for (let s = 0; s <= steps; s++) {
    const u = s / steps;
    const phi = directionAt(u, dir0, angles, segments);
    centers.push({ x: cx, y: cy, phi });
    cx += Math.cos(phi) * ds;
    cy += Math.sin(phi) * ds;
  }
  const centerAt = (u: number) => centers[Math.min(steps, Math.round(clamp(u, 0, 1) * steps))];

  const verts: Pt[] = [];
  for (let i = 0; i < cols; i++) {
    const u = i / segments;
    const c = centerAt(u);
    // 急弯处自动收窄半宽，避免内轮廓自交（折叠/卷曲时保持赛璐璐轮廓干净）
    const du = 0.5 / segments;
    const curvature = Math.abs(directionAt(u + du, dir0, angles, segments) - directionAt(u - du, dir0, angles, segments));
    const pinch = clamp(1 - curvature * 0.75, 0.42, 1);
    const half = (widthRoot + (widthTip - widthRoot) * u) * Math.max(0.02, squash) * pinch;
    const nx = -Math.sin(c.phi), ny = Math.cos(c.phi);
    verts.push({ x: c.x + nx * half, y: c.y + ny * half });   // v = +1
    verts.push({ x: c.x - nx * half, y: c.y - ny * half });   // v = -1
  }

  // 末端圆帽：从末端两侧顶点推出半圆，向轴向外侧凸出。
  // 平切末端会让橡皮管肢体读成「桶/折纸块」，圆头才是赛璐璐卡通的手脚质感。
  if (binding.roundCap) {
    const a = verts[segments * 2], b = verts[segments * 2 + 1];
    const capCx = (a.x + b.x) / 2, capCy = (a.y + b.y) / 2;
    const hx = (a.x - b.x) / 2, hy = (a.y - b.y) / 2;
    const phi = centers[steps].phi;
    const dx = Math.cos(phi), dy = Math.sin(phi);
    const capIdx: number[] = [];
    for (const th of [Math.PI / 4, Math.PI / 2, (3 * Math.PI) / 4]) {
      capIdx.push(verts.length);
      verts.push({
        x: capCx + hx * Math.cos(th) + dx * Math.hypot(hx, hy) * Math.sin(th),
        y: capCy + hy * Math.cos(th) + dy * Math.hypot(hx, hy) * Math.sin(th),
      });
    }
    const at = segments + 1;
    outline = [...outline.slice(0, at), ...capIdx, ...outline.slice(at)];
  }

  // 可选：逐顶点骨骼权重，叠加 LBS 增量矩阵（每顶点权重不同）
  if (binding.rig && binding.weights?.length && project?.rigs?.length) {
    const rig = project.rigs.find(r => r.id === binding.rig);
    if (rig) {
      const deltas = new Map(evalRig(rig, Math.max(0, frame)).map(b => [b.id, b.delta]));
      const apply = (m: number[], x: number, y: number): [number, number] =>
        [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
      const I = [1, 0, 0, 1, 0, 0];
      for (let vi = 0; vi < verts.length; vi++) {
        // 圆帽顶点沿用末端顶点的权重，随手脚一起被骨骼带动
        const w = binding.weights[vi] ?? binding.weights[segments * 2];
        if (!w) continue;
        const entries = Object.entries(w).filter(([, n]) => n > 0);
        if (!entries.length) continue;
        const total = entries.reduce((s, [, n]) => s + n, 0) || 1;
        let px = 0, py = 0;
        for (const [id, n] of entries) {
          const [ax, ay] = apply(deltas.get(id) ?? I, verts[vi].x, verts[vi].y);
          px += ax * n / total; py += ay * n / total;
        }
        verts[vi] = { x: px, y: py };
      }
    }
  }

  const pts = outline.map(i => ({ ...verts[i] }));
  return binding.smooth === false ? pts : smoothClosed(pts, binding.roundCap ? 0.15 : 0.17);
}

/** Catmull-Rom → 贝塞尔控制柄（相对偏移，与渲染器的 inX/outX 语义一致） */
export function smoothClosed(pts: Pt[], factor = 0.17): Pt[] {
  const n = pts.length;
  return pts.map((p, i) => {
    const prev = pts[(i - 1 + n) % n], next = pts[(i + 1) % n];
    const dx = (next.x - prev.x) * factor, dy = (next.y - prev.y) * factor;
    return { x: p.x, y: p.y, outX: dx, outY: dy, inX: -dx, inY: -dy };
  });
}

export function meshGeometryAt(binding: MeshBinding, frame: number, project?: Project): Geometry {
  return { kind: 'path', points: meshPointsAt(binding, frame, project), closed: true };
}

/**
 * 取元素在当前工程下的有效网格绑定：优先文档级共享曲线 project.meshKeys[elementId]，
 * 兼容旧工程里把 keys 存在每份元素副本上的做法。
 */
export function effectiveMesh(project: Project | undefined, el: AnimElement): MeshBinding | null {
  if (!el.mesh) return null;
  const shared = project?.meshKeys?.[el.id];
  return shared ? { ...el.mesh, keys: shared } : el.mesh;
}

/** 求值阶段：把 rest 网格重算成当前帧的闭合 path（只改求值副本） */
export function applyMesh(project: Project, elements: AnimElement[], frame: number): void {
  for (const el of elements) {
    let binding = effectiveMesh(project, el);
    if (!binding) continue;
    // 若该部件同时被 rig.bind 绑定了 LBS 蒙皮，且网格自身没有逐顶点权重，
    // 则把整元素权重作为每个顶点的权重传给网格求值，避免 applySkin 结果被覆盖丢失。
    if (el.skin && !binding.rig && !binding.weights?.length) {
      const n = (binding.segments + 1) * 2;
      binding = { ...binding, rig: el.skin.rig, weights: Array.from({ length: n }, () => ({ ...el.skin!.weights })) };
    }
    el.geometry = meshGeometryAt(binding, frame, project);
  }
}

/** ── 极限形变预设：直接对应 docs/10 §3 的量化观察 ───────────────── */
export const MESH_PRESETS = ['rug', 'ribbon', 'bow', 'disc', 'accordion', 'stretchArm'] as const;
export type MeshPreset = typeof MESH_PRESETS[number];

function presetShape(preset: MeshPreset, segments: number, intensity: number): { angles: number[]; stretch: number; squash: number } {
  const I = clamp(intensity, 0, 2);
  const angles = new Array(segments).fill(0) as number[];
  switch (preset) {
    case 'rug': return { angles, stretch: 1 + 1.2 * I, squash: 1 / (1 + 0.95 * I) };
    case 'ribbon': return { angles, stretch: 1 + 2.0 * I, squash: 1 / (1 + 1.8 * I) };
    case 'stretchArm': return { angles, stretch: 1 + 0.9 * I, squash: 1 / (1 + 0.35 * I) };
    case 'bow': {
      const a = 60 * I, c = Math.floor(segments / 2);
      for (let i = c - 1; i <= c + 1; i++) if (i >= 0 && i < segments) angles[i] = a;
      return { angles, stretch: 1, squash: 1 };
    }
    case 'accordion': {
      const a = 70 * I;
      // 正角保留 60% 回折，净方向不抵消，才能形成可见的手风琴折痕
      for (let i = 0; i < segments; i++) angles[i] = i % 2 === 0 ? a : -a * 0.6;
      return { angles, stretch: 0.9, squash: 1 };
    }
    case 'disc': {
      const a = (330 / segments) * I;
      for (let i = 0; i < segments; i++) angles[i] = a;
      return { angles, stretch: 0.8, squash: 1.1 };
    }
  }
}

/**
 * 生成一条完整的形变关键帧曲线：峰值 → 2 次递减回弹 → rest。
 * 对应参考片「快出慢回 + 8 帧恢复 + overshoot」的节奏。
 */
export function meshPresetKeys(
  preset: MeshPreset, frame: number, frames: number,
  segments: number, intensity = 1, areaPreserve = false,
): MeshJointKey[] {
  const peak = presetShape(preset, segments, intensity);
  const squash = areaPreserve
    ? 1 / Math.pow(peak.stretch, 0.85)
    : peak.squash;
  // timeK 决定时间位置（单调递增），ampK 决定形变幅度（可为负 = 反向 overshoot）
  const at = (timeK: number, ampK: number, easing?: string): MeshJointKey => ({
    frame: Math.round(frame + frames * timeK),
    angles: peak.angles.map(a => Math.round(a * ampK * 100) / 100),
    stretch: 1 + (peak.stretch - 1) * ampK,
    squash: 1 + (squash - 1) * ampK,
    easing,
  });
  const rest = (f: number, easing?: string): MeshJointKey => ({
    frame: f, angles: new Array(segments).fill(0), stretch: 1, squash: 1, easing,
  });
  return [
    rest(Math.max(0, frame - 1)),
    at(0.15, 0.6, 'easeOut'),
    at(0.28, 1, 'linear'),      // 峰值：快出
    at(0.55, -0.18, 'easeInOut'), // 第一次回弹：反向 overshoot
    at(0.78, 0.09, 'easeInOut'),  // 第二次回弹：幅度递减
    rest(Math.round(frame + frames), 'easeInOut'),
  ];
}
