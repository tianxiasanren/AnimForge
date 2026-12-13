/**
 * P9 · 逐帧水墨节奏（Ink Rhythm）
 *
 * 定位：P7 的 `reference.ink` / `inkStyle.ts` 只能按「单帧曲率」给一条静态线宽与折痕，
 * 本模块把它升级为「逐帧节奏」——把运动能量、参考片停顿窗（rhythm.ts 的实测 hold）与
 * 跨帧部件位移（vectorTrack.ts 的 TrackedPart）合成一条可插值的 InkRhythmCurve，
 * 再由 inkCommands 输出 `style.inkFrame` 命令，交给引擎 / 渲染层与 style.* / fx.ink 打通。
 *
 * ── 为什么「快动作要细线 + 强折痕」──────────────────────────────
 * 动画 12 原则里的 squash & stretch（挤压与拉伸）要求物体在高速形变时体积守恒、
 * 轮廓被拉长，视觉上笔画会「变瘦」；同时高速帧只占 1 帧曝光，人眼感知到的是
 * motion blur / smear（拖影），墨迹来不及压实，靠折痕与断层来暗示速度线。
 * 因此快动作帧：strokeWidth 收细（线被拉长）、foldIntensity 升高、
 * creaseThreshold 降低（折痕更容易出现，充当拖影/速度线）、inkAlpha 略降（墨未落定）；
 * 停顿保持帧（hold）反过来：motion 被压到 0.15 倍，线更粗更稳、alpha 精确 1.0，
 * 便于观众读清造型。两者交替就是「松—紧—松」的手绘节奏感。
 *
 * 纯函数内核：确定性、无随机、无 IO、不依赖 MCP / Skia / ffmpeg；
 * 只 type-only 引入同层模块类型，运行时零依赖；所有数值四舍五入到 4 位。
 */

import type { TrackedPart } from './vectorTrack.js';

/* ── 公开类型 ─────────────────────────────────────────────────── */

export interface InkRhythmOptions {
  /** 基础线宽，默认 3 */
  baseWidth?: number;
  /** 快动作收细幅度 0..1，默认 0.55 */
  widthRange?: number;
  /** 折痕（creaseThreshold 下压）强度 0..1，默认 1 */
  foldStrength?: number;
  /** 停顿帧向两侧扩展的帧数，默认 3 */
  holdFrames?: number;
  /** 运动包络滑动平均窗口，默认 3（<=1 表示不平滑） */
  smoothing?: number;
  /** motion → foldIntensity 的增益，默认 0.8 */
  motionScale?: number;
  /** 最大 key 数，0 表示自适应为区间长度（默认） */
  maxKeys?: number;
}

/** 一帧的节奏通道；frame 之外的 5 个通道供 inkAt 线性插值 */
export interface InkFrameKey {
  frame: number;
  strokeWidth: number;
  foldIntensity: number;
  creaseThreshold: number;
  inkAlpha: number;
  motion: number;
}

export interface InkRhythmCurve {
  keys: InkFrameKey[];
  from: number;
  to: number;
  avgWidth: number;
  avgFold: number;
  holds: number[];
}

export interface InkRhythmInput {
  from: number;
  to: number;
  fps: number;
  /** 稀疏运动能量点（如 motionVector.motionEnergy 的逐帧标量），帧号可跳帧 */
  motion?: Array<{ frame: number; energy: number }>;
  /** 停顿 / 节拍帧号（rhythm.ts 实测窗口写入的 audio.beats） */
  beats?: number[];
  /** 跨帧部件轨迹，用于补充 bbox 中心位移能量 */
  parts?: TrackedPart[];
}

/* ── 默认值与工具 ─────────────────────────────────────────────── */

/** Resolved 默认值常量（maxKeys=0 为「按区间全长」哨兵，resolveInkOptions 会解释） */
export const INK_RHYTHM_DEFAULTS: Readonly<Required<InkRhythmOptions>> = Object.freeze({
  baseWidth: 3,
  widthRange: 0.55,
  foldStrength: 1,
  holdFrames: 3,
  smoothing: 3,
  motionScale: 0.8,
  maxKeys: 0,
});

const EPS = 1e-9;
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const clamp01 = (v: number): number => clamp(v, 0, 1);
const finiteOr = (v: number | undefined, d: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : d;
const clampInt = (v: number | undefined, d: number, lo: number, hi: number): number =>
  clamp(Math.round(finiteOr(v, d)), lo, hi);
/** 4 位四舍五入：-0 归一为 0，保证脏配置下输出字符串稳定 */
const r4 = (v: number): number => {
  const x = Math.round((Number.isFinite(v) ? v : 0) * 1e4) / 1e4;
  return Object.is(x, -0) ? 0 : x;
};

function invalid(message: string): Error {
  const e = new Error(message) as Error & { code: string };
  e.code = 'INVALID_PARAM';
  return e;
}

/** 参数 clamp / 有限性兜底：任何脏配置都得到确定的合法参数集 */
export function resolveInkOptions(opts?: InkRhythmOptions): Required<InkRhythmOptions> {
  const o = opts ?? {};
  return {
    baseWidth: clamp(finiteOr(o.baseWidth, INK_RHYTHM_DEFAULTS.baseWidth), 0.1, 100),
    widthRange: clamp01(finiteOr(o.widthRange, INK_RHYTHM_DEFAULTS.widthRange)),
    foldStrength: clamp01(finiteOr(o.foldStrength, INK_RHYTHM_DEFAULTS.foldStrength)),
    holdFrames: clampInt(o.holdFrames, INK_RHYTHM_DEFAULTS.holdFrames, 0, 1000),
    smoothing: clampInt(o.smoothing, INK_RHYTHM_DEFAULTS.smoothing, 1, 101),
    motionScale: clamp(finiteOr(o.motionScale, INK_RHYTHM_DEFAULTS.motionScale), 0, 4),
    maxKeys: clampInt(o.maxKeys, INK_RHYTHM_DEFAULTS.maxKeys, 0, 1_000_000),
  };
}

/** 区间/帧率校验：from>to 或 fps<=0（含非有限值）统一抛 code='INVALID_PARAM' */
function checkRange(from: number, to: number, fps?: number): void {
  if (!Number.isFinite(from) || !Number.isFinite(to) || Math.round(from) > Math.round(to)) {
    throw invalid(`INVALID_PARAM: invalid frame range [${from}, ${to}]`);
  }
  if (fps !== undefined && (!Number.isFinite(fps) || fps <= 0)) {
    throw invalid(`INVALID_PARAM: fps must be > 0, got ${fps}`);
  }
}

/* ── 稀疏能量 → 逐帧包络 ──────────────────────────────────────── */

/** 稀疏点清洗：去掉非法项、同帧取最大能量、按帧升序（energy 负值为 0） */
function sparsePoints(points: Array<{ frame: number; energy: number }> | undefined): Array<{ frame: number; energy: number }> {
  const src = Array.isArray(points) ? points : [];
  const map = new Map<number, number>();
  for (const p of src) {
    if (!p || !Number.isFinite(p.frame) || !Number.isFinite(p.energy)) continue;
    const f = Math.round(p.frame);
    const e = Math.max(0, p.energy);
    const prev = map.get(f);
    if (prev === undefined || e > prev) map.set(f, e);
  }
  return [...map.entries()]
    .map(([frame, energy]) => ({ frame, energy }))
    .sort((a, b) => a.frame - b.frame);
}

/** 线性插值到 [from,to] 每帧一个值；区间外按端点钳制，长度恒为 to-from+1 */
function interpolateSparse(points: Array<{ frame: number; energy: number }>, from: number, to: number): number[] {
  const n = Math.max(1, to - from + 1);
  const out = new Array<number>(n).fill(0);
  const pts = sparsePoints(points);
  if (!pts.length) return out;
  const m = pts.length;
  let j = 0;
  for (let i = 0; i < n; i++) {
    const f = from + i;
    while (j < m - 2 && pts[j + 1]!.frame < f) j++;
    const a = pts[j]!, b = pts[Math.min(j + 1, m - 1)]!;
    if (f <= a.frame || b.frame <= a.frame) out[i] = a.energy;
    else if (f >= b.frame) out[i] = b.energy;
    else out[i] = a.energy + (b.energy - a.energy) * ((f - a.frame) / (b.frame - a.frame));
  }
  return out;
}

/** 区间最大值归一：最大值 <=0 时全 0 */
function normalize(env: number[]): number[] {
  let max = 0;
  for (const v of env) if (v > max) max = v;
  if (!(max > EPS)) return env.map(() => 0);
  return env.map(v => clamp01(v / max));
}

/** 窗口滑动平均，边界用钳制索引（不是补零），结果仍落在 0..1 */
function smoothEnvelope(env: number[], smoothing?: number): number[] {
  const w = clampInt(smoothing, INK_RHYTHM_DEFAULTS.smoothing, 1, 101);
  const r = Math.floor(w / 2);
  if (r === 0) return env.map(clamp01);
  const n = env.length;
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - r), hi = Math.min(n - 1, i + r);
    let s = 0;
    for (let k = lo; k <= hi; k++) s += env[k]!;
    out[i] = clamp01(s / (hi - lo + 1));
  }
  return out;
}

/**
 * 稀疏 {frame,energy} → [from,to] 每帧 0..1 归一化能量：
 * 线性插值 → 按该区间 energy 最大值归一（最大值 <=0 时全 0）→ 窗口平滑（默认 3）。
 */
export function motionEnvelope(
  motion: Array<{ frame: number; energy: number }>, from: number, to: number, smoothing?: number,
): number[] {
  checkRange(from, to);
  const a = Math.round(from), b = Math.round(to);
  return smoothEnvelope(normalize(interpolateSparse(motion, a, b)), smoothing).map(r4);
}

/** bbox 中心（脏 bbox 兜底为 0） */
function bboxCenter(b: { minX?: number; minY?: number; maxX?: number; maxY?: number } | undefined): { x: number; y: number } {
  const minX = finiteOr(b?.minX, 0), minY = finiteOr(b?.minY, 0);
  const maxX = finiteOr(b?.maxX, 0), maxY = finiteOr(b?.maxY, 0);
  return { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
}

/**
 * 部件跨帧位移能量：相邻 key 的 bbox 中心位移按帧差归一（稀疏 key 可比），
 * 全体段位移最大值作为归一尺度；每个 part 单独插值 + 平滑，逐帧取所有 part 的最大值。
 */
function partEnergyEnvelope(
  parts: TrackedPart[] | undefined, from: number, to: number, smoothing: number,
): number[] {
  const n = Math.max(1, to - from + 1);
  const acc = new Array<number>(n).fill(0);
  if (!Array.isArray(parts) || !parts.length) return acc;

  const perPart: Array<Array<{ frame: number; energy: number }>> = [];
  let maxD = 0;
  for (const part of parts) {
    const keys = (Array.isArray(part?.keys) ? part.keys : [])
      .filter(k => !!k && Number.isFinite(k.frame))
      .slice()
      .sort((p, q) => p.frame - q.frame);
    const segs: Array<{ frame: number; energy: number }> = [];
    // 首个 key 帧补 0：位移从「尚未开始」起算，避免单段时能量被前向外推成常数
    if (keys.length) segs.push({ frame: keys[0]!.frame, energy: 0 });
    for (let i = 1; i < keys.length; i++) {
      const p = keys[i - 1]!, q = keys[i]!;
      const c0 = bboxCenter(p.bbox), c1 = bboxCenter(q.bbox);
      const df = Math.max(1, q.frame - p.frame);
      const d = Math.hypot(c1.x - c0.x, c1.y - c0.y) / df;
      if (!Number.isFinite(d)) continue;
      if (d > maxD) maxD = d;
      segs.push({ frame: q.frame, energy: d }); // 位移能量记在后一个 key 帧
    }
    if (segs.length) perPart.push(segs);
  }
  if (!(maxD > EPS)) return acc;
  for (const segs of perPart) {
    const norm = segs.map(s => ({ frame: s.frame, energy: s.energy / maxD }));
    const env = smoothEnvelope(interpolateSparse(norm, from, to), smoothing);
    for (let i = 0; i < n; i++) acc[i] = Math.max(acc[i]!, env[i]!);
  }
  return acc;
}

/**
 * 停顿帧集合：beats（帧号）按 hold 向两侧各扩展 hold 帧，去重升序，钳制 >=0。
 * fps 用于参数合法性校验（fps<=0 抛 INVALID_PARAM），节拍本身已是帧号不做换算。
 */
export function holdFrames(beats: number[], fps: number, hold?: number): number[] {
  if (!Number.isFinite(fps) || fps <= 0) throw invalid(`INVALID_PARAM: fps must be > 0, got ${fps}`);
  const h = clampInt(hold, INK_RHYTHM_DEFAULTS.holdFrames, 0, 1000);
  const set = new Set<number>();
  const list = Array.isArray(beats) ? beats : [];
  for (const raw of list) {
    if (!Number.isFinite(raw)) continue;
    const c = Math.round(raw);
    for (let f = c - h; f <= c + h; f++) if (f >= 0) set.add(f);
  }
  return [...set].sort((a, b) => a - b);
}

/* ── 曲线合成 ─────────────────────────────────────────────────── */

/**
 * 合成逐帧节奏曲线：
 *   motion = max(运动包络, 部件位移包络)，hold 帧压到 0.15 倍；
 *   strokeWidth = baseWidth × (1 − widthRange × motion)，clamp 到 [0.4, baseWidth×1.6]；
 *   foldIntensity = clamp(motionScale × motion, 0, 1)；
 *   creaseThreshold = 0.85 − 0.5 × foldStrength × foldIntensity，范围 0.35..0.85（折痕更易出现）；
 *   inkAlpha = hold 帧 1.0，其余 1 − 0.18 × motion（快动作最低 0.82）。
 * 超过 maxKeys 时等间隔抽稀并强制保留 from/to 两端；avgWidth/avgFold 为抽稀后 keys 的均值。
 */
export function deriveInkRhythm(input: InkRhythmInput, opts?: InkRhythmOptions): InkRhythmCurve {
  const src = input ?? ({} as InkRhythmInput);
  checkRange(src.from, src.to, src.fps);
  const from = Math.round(src.from), to = Math.round(src.to);
  const o = resolveInkOptions(opts);
  const L = to - from + 1;

  const motionEnv = motionEnvelope(src.motion ?? [], from, to, o.smoothing);
  const partEnv = partEnergyEnvelope(src.parts, from, to, o.smoothing);
  const holds = holdFrames(src.beats ?? [], src.fps, o.holdFrames);
  const holdSet = new Set(holds.filter(f => f >= from && f <= to));

  let keys: InkFrameKey[] = [];
  for (let i = 0; i < L; i++) {
    const frame = from + i;
    const isHold = holdSet.has(frame);
    // 快动作 → 细线 + 强折痕（squash/stretch 与拖影）；hold → 粗线、稳墨
    let m = clamp01(Math.max(motionEnv[i] ?? 0, partEnv[i] ?? 0));
    if (isHold) m *= 0.15;
    m = r4(m);
    const strokeWidth = r4(clamp(o.baseWidth * (1 - o.widthRange * m), 0.4, o.baseWidth * 1.6));
    const foldIntensity = r4(clamp(o.motionScale * m, 0, 1));
    const creaseThreshold = r4(clamp(0.85 - 0.5 * o.foldStrength * foldIntensity, 0.35, 0.85));
    const inkAlpha = isHold ? 1 : r4(clamp(1 - 0.18 * m, 0.82, 1));
    keys.push({ frame, strokeWidth, foldIntensity, creaseThreshold, inkAlpha, motion: m });
  }

  const cap = o.maxKeys > 0 ? Math.max(2, Math.min(o.maxKeys, L)) : L;
  if (keys.length > cap) {
    const idx = new Set<number>();
    const n = Math.max(2, cap);
    for (let i = 0; i < n; i++) idx.add(Math.round(i * (keys.length - 1) / (n - 1)));
    idx.add(0);                    // 保留 from 端
    idx.add(keys.length - 1);      // 保留 to 端
    keys = [...idx].sort((a, b) => a - b).map(i => keys[i]!);
  }

  let sw = 0, sf = 0;
  for (const k of keys) { sw += k.strokeWidth; sf += k.foldIntensity; }
  return {
    keys,
    from,
    to,
    avgWidth: r4(keys.length ? sw / keys.length : o.baseWidth),
    avgFold: r4(keys.length ? sf / keys.length : 0),
    holds,
  };
}

/** inkAt 空 keys 时的默认 key：粗线、无折痕、墨色实、零运动 */
function defaultKey(frame: number): InkFrameKey {
  return {
    frame,
    strokeWidth: INK_RHYTHM_DEFAULTS.baseWidth,
    foldIntensity: 0,
    creaseThreshold: 0.85,
    inkAlpha: 1,
    motion: 0,
  };
}

/**
 * 查询任意帧的节奏：frame 钳制到 [from,to]，在相邻 keys 间线性插值 5 个数值通道，
 * 返回新对象（只读 curve，不做任何修改）；空 keys 时返回默认 key。
 */
export function inkAt(curve: InkRhythmCurve, frame: number): InkFrameKey {
  const c = curve ?? ({} as InkRhythmCurve);
  const lo = Number.isFinite(c.from) ? c.from : 0;
  const hi = Number.isFinite(c.to) ? Math.max(lo, c.to) : lo;
  const f = clamp(finiteOr(frame, lo), lo, hi);
  const ks = (Array.isArray(c.keys) ? c.keys : [])
    .filter(k => !!k && Number.isFinite(k.frame))
    .slice()
    .sort((a, b) => a.frame - b.frame);
  if (!ks.length) return defaultKey(f);

  const num = (v: unknown, d: number): number => finiteOr(typeof v === 'number' ? v : undefined, d);
  if (f <= ks[0]!.frame || ks.length === 1) {
    const a = ks[0]!;
    return {
      frame: f,
      strokeWidth: num(a.strokeWidth, INK_RHYTHM_DEFAULTS.baseWidth),
      foldIntensity: num(a.foldIntensity, 0),
      creaseThreshold: num(a.creaseThreshold, 0.85),
      inkAlpha: num(a.inkAlpha, 1),
      motion: num(a.motion, 0),
    };
  }
  if (f >= ks[ks.length - 1]!.frame) {
    const a = ks[ks.length - 1]!;
    return {
      frame: f,
      strokeWidth: num(a.strokeWidth, INK_RHYTHM_DEFAULTS.baseWidth),
      foldIntensity: num(a.foldIntensity, 0),
      creaseThreshold: num(a.creaseThreshold, 0.85),
      inkAlpha: num(a.inkAlpha, 1),
      motion: num(a.motion, 0),
    };
  }
  // 二分找到 a.frame <= f <= b.frame
  let l = 0, r = ks.length - 1;
  while (r - l > 1) {
    const m = (l + r) >> 1;
    if (ks[m]!.frame <= f) l = m; else r = m;
  }
  const a = ks[l]!, b = ks[r]!;
  const span = b.frame - a.frame;
  const t = span > EPS ? clamp01((f - a.frame) / span) : 0;
  const lerp = (x: unknown, y: unknown, d: number): number => r4(num(x, d) + (num(y, d) - num(x, d)) * t);
  return {
    frame: f,
    strokeWidth: lerp(a.strokeWidth, b.strokeWidth, INK_RHYTHM_DEFAULTS.baseWidth),
    foldIntensity: lerp(a.foldIntensity, b.foldIntensity, 0),
    creaseThreshold: lerp(a.creaseThreshold, b.creaseThreshold, 0.85),
    inkAlpha: lerp(a.inkAlpha, b.inkAlpha, 1),
    motion: lerp(a.motion, b.motion, 0),
  };
}

/**
 * 曲线 → `style.inkFrame` 命令计划：从 from 起每 step（默认 2）帧取一个 inkAt，
 * 并强制补上末帧 to。只返回计划，不修改工程；主代理把命令接进 anim.exec / 渲染层。
 */
export function inkCommands(curve: InkRhythmCurve, opts?: { step?: number }): Array<[string, Record<string, unknown>]> {
  const c = curve ?? ({} as InkRhythmCurve);
  const from = Number.isFinite(c.from) ? Math.round(c.from) : 0;
  const to = Number.isFinite(c.to) ? Math.max(from, Math.round(c.to)) : from;
  const step = clampInt(opts?.step, 2, 1, 100000);
  const frames: number[] = [];
  for (let f = from; f < to; f += step) frames.push(f);
  frames.push(to);
  return frames.map((frame): [string, Record<string, unknown>] => {
    const k = inkAt(c, frame);
    return ['style.inkFrame', {
      frame,
      strokeWidth: k.strokeWidth,
      foldIntensity: k.foldIntensity,
      creaseThreshold: k.creaseThreshold,
      inkAlpha: k.inkAlpha,
    }];
  });
}
