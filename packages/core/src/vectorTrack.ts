/**
 * P7 · 缺口 4：描摹色块 → 跨帧部件对应 + 中间帧轮廓插值
 *
 * reference.ts 的 traceFrame() 把单帧像素变成一堆互不相认的 TracedRegion；
 * 本模块负责把「一堆色块」升级成「可动画的角色部件」：
 *   1) contourSimilarity 从 bbox IoU / 面积比 / 归一中心距 / 色差综合判断两块是否同一部件；
 *   2) resampleContour 把任意点数、任意起点的闭合轮廓统一成等弧长的 N 点环（控制柄一并重建）；
 *   3) interpolateContour 先做循环移位旋转对齐，再插值坐标与控制柄，得到任意中间帧轮廓；
 *   4) trackRegions 按帧升序做全局最优（成本升序贪心）二部匹配，产出带 role 的部件关键帧轨迹。
 *
 * 全部为纯函数：不读写磁盘、不依赖 MCP / Skia / ffmpeg，输入结构化数据、输出结构化数据。
 */

import type { PathPoint, TracedRegion } from './reference.js';

/** 单帧描摹结果（frame 为工程帧号，可跳帧） */
export interface FrameRegions {
  frame: number;
  regions: TracedRegion[];
}

export interface TrackOptions {
  /** 最多追踪部件数，默认 16 */
  maxParts?: number;
  /** 帧间中心距上限（像素），默认 120 */
  distanceThreshold?: number;
  /** RGB 欧氏色差上限，默认 60 */
  colorTolerance?: number;
  /** 轮廓等弧长重采样点数，默认 32 */
  resample?: number;
}

/** 部件在某一帧的几何关键帧（保留描摹原始 points，便于编辑） */
export interface PartKey {
  frame: number;
  points: PathPoint[];
  bbox: TracedRegion['bbox'];
  color: string;
}

/** 一个可动画角色部件：role 稳定、color 为创建帧的固有色、keys 按帧升序 */
export interface TrackedPart {
  role: string;
  color: string;
  keys: PartKey[];
}

type BBox = TracedRegion['bbox'];
type RGB = [number, number, number];

/** RGB 欧氏距离的理论上限：√3 × 255 */
const MAX_RGB_DIST = Math.sqrt(3) * 255;
/** Catmull-Rom → 三次贝塞尔控制柄强度（与 reference.ts 的 smoothClosed 语义一致，约 1/6） */
const HANDLE_FACTOR = 1 / 6;
const EPS = 1e-9;

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const finite = (v: number | undefined, fallback = 0): number =>
  v === undefined || !Number.isFinite(v) ? fallback : v;

/** 解析 #RGB / #RRGGBB（可带 #），失败按黑色处理 */
function parseColor(color: string): RGB {
  if (typeof color !== 'string') return [0, 0, 0];
  let s = color.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(s)) s = s[0]! + s[0]! + s[1]! + s[1]! + s[2]! + s[2]!;
  if (!/^[0-9a-fA-F]{6}$/.test(s)) return [0, 0, 0];
  return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)];
}

/** 颜色距离（RGB 欧氏，0..441.67） */
function colorDistance(a: string, b: string): number {
  const ca = parseColor(a), cb = parseColor(b);
  return Math.hypot(ca[0] - cb[0], ca[1] - cb[1], ca[2] - cb[2]);
}

function bboxCenter(b: BBox): { x: number; y: number } {
  return { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 };
}

function bboxArea(b: BBox): number {
  return Math.max(0, b.maxX - b.minX) * Math.max(0, b.maxY - b.minY);
}

/** 闭合折线的鞋带公式面积（忽略控制柄，只看锚点） */
function polygonArea(points: PathPoint[]): number {
  const n = points.length;
  if (n < 3) return 0;
  let s = 0;
  for (let i = 0; i < n; i++) {
    const p = points[i]!, q = points[(i + 1) % n]!;
    s += p.x * q.y - q.x * p.y;
  }
  return Math.abs(s) / 2;
}

/**
 * 轮廓相似度 0..1（1 最像）。
 * 加权：bbox IoU 0.34 + 面积比 0.20 + 中心距 0.26 + 颜色 0.20。
 * 中心距按「两区域并集 bbox 的对角线」归一（内核无画布尺寸，用并集包围盒近似画面对角线）。
 */
export function contourSimilarity(a: TracedRegion, b: TracedRegion): number {
  const ba = a?.bbox, bb = b?.bbox;
  if (!ba || !bb) return 0;

  // 1) bbox IoU
  const ix = Math.max(0, Math.min(ba.maxX, bb.maxX) - Math.max(ba.minX, bb.minX));
  const iy = Math.max(0, Math.min(ba.maxY, bb.maxY) - Math.max(ba.minY, bb.minY));
  const inter = ix * iy;
  const sa = bboxArea(ba), sb = bboxArea(bb);
  const union = sa + sb - inter;
  const ca = bboxCenter(ba), cb = bboxCenter(bb);
  const centerDist = Math.hypot(ca.x - cb.x, ca.y - cb.y);
  const iou = union > EPS ? clamp01(inter / union) : (centerDist < EPS ? 1 : 0);

  // 2) 面积比（面积缺失时回退到 bbox 面积）
  const aa = finite(a.area) > EPS ? finite(a.area) : sa;
  const ab = finite(b.area) > EPS ? finite(b.area) : sb;
  const hi = Math.max(aa, ab), lo = Math.min(aa, ab);
  const areaRatio = hi > EPS ? clamp01(lo / hi) : 1;

  // 3) 归一中心距
  const uw = Math.max(ba.maxX, bb.maxX) - Math.min(ba.minX, bb.minX);
  const uh = Math.max(ba.maxY, bb.maxY) - Math.min(ba.minY, bb.minY);
  const diag = Math.max(Math.hypot(uw, uh), EPS);
  const centerSim = 1 - clamp01(centerDist / diag);

  // 4) 颜色
  const colorSim = 1 - clamp01(colorDistance(a?.color ?? '', b?.color ?? '') / MAX_RGB_DIST);

  const score = 0.34 * iou + 0.20 * areaRatio + 0.26 * centerSim + 0.20 * colorSim;
  return clamp01(score);
}

/** 用相邻点 Catmull-Rom 估计，补齐缺失/非法的控制柄分量（偏移式：in = -out） */
function fillHandles(pts: PathPoint[]): void {
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const p = pts[i]!;
    const prev = pts[(i - 1 + n) % n]!;
    const next = pts[(i + 1) % n]!;
    const dx = (next.x - prev.x) * HANDLE_FACTOR;
    const dy = (next.y - prev.y) * HANDLE_FACTOR;
    if (p.outX === undefined || !Number.isFinite(p.outX)) p.outX = dx;
    if (p.outY === undefined || !Number.isFinite(p.outY)) p.outY = dy;
    if (p.inX === undefined || !Number.isFinite(p.inX)) p.inX = -dx;
    if (p.inY === undefined || !Number.isFinite(p.inY)) p.inY = -dy;
  }
}

/** 控制柄分量线性插值（端点缺失视为 0 长度柄） */
function lerpHandle(a: number | undefined, b: number | undefined, t: number): number {
  const x = finite(a), y = finite(b);
  return x + (y - x) * t;
}

/**
 * 闭合轮廓等弧长重采样为 n 个点。
 * - 累计弧长包含「末点 → 首点」的闭合段，采样距离 j·L/n（j=0..n-1，不含 L，保证周期性）；
 * - 段内线性插值坐标；索引对 m 取模即「点数不足时循环补足」；
 * - 控制柄优先沿用原轮廓（按局部弧长比例缩放），缺失时用相邻重采样点 Catmull-Rom 重建；
 * - 退化轮廓（空 / 全部重合 / 周长≈0）返回 n 个质心点、零长度柄。
 */
export function resampleContour(points: PathPoint[], n: number): PathPoint[] {
  const N = Math.max(1, Math.floor(Number.isFinite(n) ? n : 32));
  const src: PathPoint[] = Array.isArray(points)
    ? points.filter((p): p is PathPoint => !!p && Number.isFinite(p.x) && Number.isFinite(p.y))
    : [];
  const zero = (x: number, y: number): PathPoint => ({ x, y, inX: 0, inY: 0, outX: 0, outY: 0 });
  if (!src.length) return Array.from({ length: N }, () => zero(0, 0));

  let cx = 0, cy = 0;
  for (const p of src) { cx += p.x; cy += p.y; }
  cx /= src.length; cy /= src.length;

  const m = src.length;
  const cum = new Array<number>(m + 1).fill(0);
  for (let i = 0; i < m; i++) {
    const p = src[i]!, q = src[(i + 1) % m]!;
    cum[i + 1] = cum[i]! + Math.hypot(q.x - p.x, q.y - p.y);
  }
  const total = cum[m]!;
  if (!(total > EPS)) return Array.from({ length: N }, () => zero(cx, cy));
  const spacing = total / N;

  const out: PathPoint[] = [];
  let seg = 0;
  for (let j = 0; j < N; j++) {
    const s = j * spacing;
    while (seg < m - 1 && cum[seg + 1]! <= s) seg++;
    const p = src[seg]!, q = src[(seg + 1) % m]!;
    const segLen = cum[seg + 1]! - cum[seg]!;
    const w = segLen > 1e-12 ? clamp01((s - cum[seg]!) / segLen) : 0;
    const pt: PathPoint = { x: p.x + (q.x - p.x) * w, y: p.y + (q.y - p.y) * w };
    // 切线方向：p 的 out 柄 → q 的 in 柄取反；按新旧弧长间距比例缩放柄长
    const scale = Math.min(100, spacing / Math.max(segLen, EPS));
    const blend = (pa: number | undefined, pb: number | undefined): number | undefined =>
      pa === undefined || pb === undefined || !Number.isFinite(pa) || !Number.isFinite(pb)
        ? undefined : pa + (pb - pa) * w;
    const tx = blend(p.outX, q.inX === undefined ? undefined : -q.inX);
    const ty = blend(p.outY, q.inY === undefined ? undefined : -q.inY);
    if (tx !== undefined) { pt.outX = tx * scale; pt.inX = -tx * scale; }
    if (ty !== undefined) { pt.outY = ty * scale; pt.inY = -ty * scale; }
    out.push(pt);
  }
  fillHandles(out);
  return out;
}

/**
 * 中间帧轮廓插值：先把 a、b 各重采样为 resample 点，
 * 再穷举循环移位 s，取 Σ|A[i] − B[(i+s)%N]|² 最小者消除起点 / 描摹方向差异，
 * 最后按 t 线性插值锚点与 in/out 控制柄。t 会 clamp 到 [0,1]，返回恰好 resample 个点。
 */
export function interpolateContour(
  a: PathPoint[], b: PathPoint[], t: number, resample = 32,
): PathPoint[] {
  const N = Math.max(1, Math.floor(Number.isFinite(resample) ? resample : 32));
  const k = clamp01(Number.isFinite(t) ? t : 0);
  const A = resampleContour(a, N);
  const B = resampleContour(b, N);

  // 旋转对齐：O(N²) 的循环移位穷举，带提前剪枝
  let bestShift = 0, bestCost = Infinity;
  for (let s = 0; s < N; s++) {
    let cost = 0;
    for (let i = 0; i < N; i++) {
      const p = A[i]!, q = B[(i + s) % N]!;
      cost += (p.x - q.x) ** 2 + (p.y - q.y) ** 2;
      if (cost >= bestCost) break;
    }
    if (cost < bestCost) { bestCost = cost; bestShift = s; }
  }

  const out: PathPoint[] = [];
  for (let i = 0; i < N; i++) {
    const p = A[i]!, q = B[(i + bestShift) % N]!;
    out.push({
      x: p.x + (q.x - p.x) * k,
      y: p.y + (q.y - p.y) * k,
      inX: lerpHandle(p.inX, q.inX, k),
      inY: lerpHandle(p.inY, q.inY, k),
      outX: lerpHandle(p.outX, q.outX, k),
      outY: lerpHandle(p.outY, q.outY, k),
    });
  }
  return out;
}

/** PartKey → 用于相似度比较的 TracedRegion（面积由锚点鞋带公式还原） */
function keyToRegion(key: PartKey, N: number): TracedRegion {
  const pts = resampleContour(key.points, N);
  return {
    color: key.color,
    points: pts,
    area: polygonArea(key.points) || polygonArea(pts),
    bbox: { ...key.bbox },
  };
}

function regionToComparable(r: TracedRegion, N: number): TracedRegion {
  return {
    color: r.color,
    points: resampleContour(r.points, N),
    area: finite(r.area) > EPS ? finite(r.area) : (polygonArea(r.points) || bboxArea(r.bbox)),
    bbox: { ...r.bbox },
  };
}

function toKey(frame: number, r: TracedRegion): PartKey {
  return {
    frame,
    points: r.points.map(p => ({ ...p })),
    bbox: { ...r.bbox },
    color: r.color,
  };
}

function roleIndex(role: string): number {
  const n = Number(/^part_(\d+)$/.exec(role)?.[1] ?? NaN);
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}

/**
 * 跨帧部件对应。
 * 每帧与已有部件轨迹做「成本升序贪心」二部匹配（小规模下等价于最优匹配）：
 *   成本 = 中心距/阈值 + 色差/容差 + (1 − contourSimilarity)
 * 中心距超 distanceThreshold 或色差超 colorTolerance 直接判不可匹配。
 * 匹配上追加 PartKey；未匹配区域在 maxParts 允许时开启新 role（part_0、part_1…）；
 * 消失的部件不删除、也不追加 key，轨迹保留以便后续帧重新接上。
 * unmatched 统计所有「未被匹配到已有部件」的区域数（含因 maxParts 被丢弃的）。
 */
export function trackRegions(
  frames: FrameRegions[], opts: TrackOptions = {},
): { parts: TrackedPart[]; unmatched: number } {
  const maxParts = Math.max(0, Math.floor(finite(opts.maxParts, 16)));
  const distTh = Math.max(EPS, finite(opts.distanceThreshold, 120));
  const colorTol = Math.max(0, finite(opts.colorTolerance, 60));
  const tolDiv = Math.max(EPS, colorTol);
  const N = Math.max(1, Math.floor(finite(opts.resample, 32)));
  if (!Array.isArray(frames) || maxParts === 0) return { parts: [], unmatched: 0 };

  const ordered = frames
    .filter((f): f is FrameRegions => !!f && Number.isFinite(f.frame) && Array.isArray(f.regions))
    .slice()
    .sort((p, q) => p.frame - q.frame);

  const parts: TrackedPart[] = [];
  let nextRole = 0;
  let unmatched = 0;

  for (const fr of ordered) {
    const regions = fr.regions;
    const usedParts = new Set<number>();
    const usedRegions = new Set<number>();
    const pairs: Array<{ pi: number; ri: number; cost: number }> = [];

    for (let pi = 0; pi < parts.length; pi++) {
      const part = parts[pi]!;
      const last = part.keys[part.keys.length - 1];
      if (!last) continue;
      const prevRegion = keyToRegion(last, N);
      const pc = bboxCenter(prevRegion.bbox);
      for (let ri = 0; ri < regions.length; ri++) {
        const r = regions[ri]!;
        const rc = bboxCenter(r.bbox);
        const centerDist = Math.hypot(pc.x - rc.x, pc.y - rc.y);
        if (centerDist > distTh) continue; // 位移过大：不可匹配
        const cd = colorDistance(part.color, r.color);
        if (cd > colorTol) continue;       // 固有色突变：不可匹配
        const sim = contourSimilarity(prevRegion, regionToComparable(r, N));
        pairs.push({ pi, ri, cost: centerDist / distTh + cd / tolDiv + (1 - sim) });
      }
    }

    // 全局成本升序贪心：成本低者先占，保证一对一
    pairs.sort((p, q) => p.cost - q.cost || p.pi - q.pi || p.ri - q.ri);
    for (const pair of pairs) {
      if (usedParts.has(pair.pi) || usedRegions.has(pair.ri)) continue;
      usedParts.add(pair.pi);
      usedRegions.add(pair.ri);
      parts[pair.pi]!.keys.push(toKey(fr.frame, regions[pair.ri]!));
    }

    for (let ri = 0; ri < regions.length; ri++) {
      if (usedRegions.has(ri)) continue;
      unmatched++;
      if (parts.length >= maxParts) continue; // 超出部件上限：仅计入 unmatched
      const r = regions[ri]!;
      parts.push({ role: `part_${nextRole++}`, color: r.color, keys: [toKey(fr.frame, r)] });
    }
  }

  // 主部件在前：keys 长度降序，同长度按 role 创建顺序稳定排列
  parts.sort((p, q) => q.keys.length - p.keys.length || roleIndex(p.role) - roleIndex(q.role));
  return { parts, unmatched };
}
