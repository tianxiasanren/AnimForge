/**
 * P8 · 轮廓精修与边缘度量内核（Outline Refine / Edge Metrics）
 *
 * 承接 reference.ts 的 domainOutline：像素轮廓天生带 45°「像素楼梯」与描摹断点，
 * 直接送进 smoothRing + rdp 会把阶梯折角误当成真实造型特征。本模块在矢量化前
 * 做一轮几何精修（补缺口 → 消阶梯 → 平滑 → 可选亚像素重心 → 抽稀），并提供
 * 两套纯函数边缘度量：分块 edgeDensity 用于「细节在哪」，区域 regionContrast
 * 用于「这块值不值得精修 / 该给多大 RDP 容差」。
 *
 * 全部为纯函数：Uint8Array / 点数组进，新数组或数值出，绝不修改入参；
 * 与 adaptivePalette.ts 的 TracedRegion.bbox、reference.ts 的 PathPoint 保持结构兼容。
 * 度量按步长 2 采样，单次全图（320×180）约 1.4 万个采样点，可高频调用。
 */

import { smoothRing } from './reference.js';
import type { TracedRegion } from './reference.js';

/** 与 TracedRegion.bbox 同一形状，便于集成层直接把色块包围盒传入 regionContrast */
type BBox = TracedRegion['bbox'];

/** 环点的紧凑表示（与 reference.ts 的 ring 约定一致：闭合、按序、末点连回首点） */
type Ring = Array<[number, number]>;

/** 抽稀硬上限与最小点距：保证点数不随输入规模无限增长 */
const MAX_RING_POINTS = 4096;
const MIN_SPACING = 0.3;
/** 阶梯判定：只处理像素级短步，避免把真实拐角（长直线相交）当成锯齿 */
const STAIR_MAX_STEP = 2.5;
const STAIR_TOL = 0.35;

const finite = (v: number, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** 清洗环点：丢弃 NaN / Infinity，从源头杜绝后续运算产生 NaN */
function sanitizeRing(ring: Ring): Ring {
  const out: Ring = [];
  for (const p of ring) {
    if (!p) continue;
    if (Number.isFinite(p[0]) && Number.isFinite(p[1])) out.push([p[0], p[1]]);
  }
  return out;
}

/**
 * 闭合环缺口补齐：相邻点（含末点→首点的闭合边）间距 > radius×2 时线性内插补点。
 * radius=0 表示不补；radius 夹到 [0,8]；每处缺口与整环总点数均设上限。
 */
export function closeRingGaps(ring: Array<[number, number]>, radius: number): Array<[number, number]> {
  const r = clamp(finite(radius, 0), 0, 8);
  const src = sanitizeRing(ring);
  const n = src.length;
  if (n < 4 || r === 0) return src;

  const gap = 2 * r;
  // 上限至少覆盖全部原始点（不能因截断丢环），但不允许放大超过 8 倍 + 64
  const maxTotal = Math.max(n + 64, Math.min(8192, n * 8 + 64));
  const maxPerGap = 64;
  const out: Ring = [];
  for (let i = 0; i < n; i++) {
    const a = src[i]!, b = src[(i + 1) % n]!;
    if (out.length >= maxTotal) break;
    out.push([a[0], a[1]]);
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const d = Math.hypot(dx, dy);
    if (d <= gap) continue;
    // 目标间距 2r：seg 段 ⇒ seg-1 个内插点；预算不足时不补
    const seg = Math.min(maxPerGap + 1, Math.max(2, Math.ceil(d / gap)), maxTotal - out.length);
    if (seg < 2) continue;
    for (let k = 1; k < seg; k++) {
      const t = k / seg;
      out.push([a[0] + dx * t, a[1] + dy * t]);
    }
  }
  return out;
}

/**
 * 45° 阶梯判定：a→b→c→d 中，d1 与 d3 是同向轴对齐短步，d2 是与之垂直的
 * 轴对齐短步，典型为 (x,y)→(x+1,y)→(x+1,y+1)→(x+2,y+1)。
 * 长度上限 2.5px 保证真实造型拐角（长直角边）不会被误合并。
 */
function isStairStep(
  a: [number, number], b: [number, number], c: [number, number], d: [number, number],
): boolean {
  const d1x = b[0] - a[0], d1y = b[1] - a[1];
  const d2x = c[0] - b[0], d2y = c[1] - b[1];
  const d3x = d[0] - c[0], d3y = d[1] - c[1];
  const l1 = Math.hypot(d1x, d1y), l2 = Math.hypot(d2x, d2y), l3 = Math.hypot(d3x, d3y);
  if (l1 < STAIR_TOL || l2 < STAIR_TOL || l3 < STAIR_TOL) return false;
  if (l1 > STAIR_MAX_STEP || l2 > STAIR_MAX_STEP || l3 > STAIR_MAX_STEP) return false;
  const axisAligned = (dx: number, dy: number): boolean => Math.abs(dx) <= STAIR_TOL || Math.abs(dy) <= STAIR_TOL;
  if (!axisAligned(d1x, d1y) || !axisAligned(d2x, d2y) || !axisAligned(d3x, d3y)) return false;
  // d1 与 d3 同向平行，d1 与 d2 垂直
  if (Math.abs(d1x * d3y - d1y * d3x) > 0.6 || d1x * d3x + d1y * d3y <= 0) return false;
  if (Math.abs(d1x * d2x + d1y * d2y) > 0.6) return false;
  return Math.max(l1, l2, l3) - Math.min(l1, l2, l3) <= 0.9;
}

/** 阶梯消除：把 b、c 两个直角顶点用其中点合并为一次斜向移动的点，保持环闭合与点序 */
function removeStairs(ring: Ring): Ring {
  const n = ring.length;
  if (n < 4) return ring.slice();
  const out: Ring = [];
  let i = 0;
  while (i < n) {
    const b = ring[i]!, c = ring[(i + 1) % n]!;
    // 接缝处（i=n-1，c 指向已输出的首点）不合并，避免重复吞点破坏闭合
    if (i + 1 < n) {
      const a = ring[(i - 1 + n) % n]!, d = ring[(i + 2) % n]!;
      if (isStairStep(a, b, c, d)) {
        out.push([(b[0] + c[0]) / 2, (b[1] + c[1]) / 2]);
        i += 2;
        continue;
      }
    }
    out.push([b[0], b[1]]);
    i += 1;
  }
  return out.length >= 4 ? out : ring.slice();
}

/** 3 点加权重心平滑：[1,2,1]/4 的重心做半强度位移，坐标保留亚像素精度 */
function subPixelCentroid(ring: Ring): Ring {
  const n = ring.length;
  if (n < 4) return ring.slice();
  const out: Ring = new Array(n);
  for (let i = 0; i < n; i++) {
    const a = ring[(i - 1 + n) % n]!, b = ring[i]!, c = ring[(i + 1) % n]!;
    const cx = (a[0] + 2 * b[0] + c[0]) / 4;
    const cy = (a[1] + 2 * b[1] + c[1]) / 4;
    out[i] = [b[0] * 0.5 + cx * 0.5, b[1] * 0.5 + cy * 0.5];
  }
  return out;
}

/** 适度抽稀：先按硬上限等距取样，再去掉间距过小的点（含闭合边末点） */
function decimateRing(ring: Ring, minDist: number, maxPoints: number): Ring {
  let pts = ring;
  if (pts.length > maxPoints) {
    const next: Ring = [];
    for (let k = 0; k < maxPoints; k++) {
      const p = pts[Math.floor((k * pts.length) / maxPoints)]!;
      next.push([p[0], p[1]]);
    }
    pts = next;
  }
  const n = pts.length;
  if (n < 4) return pts;
  const t2 = minDist * minDist;
  const out: Ring = [];
  for (let i = 0; i < n; i++) {
    const p = pts[i]!;
    const last = out[out.length - 1];
    if (last) {
      const dx = p[0] - last[0], dy = p[1] - last[1];
      if (dx * dx + dy * dy < t2) continue;
    }
    out.push([p[0], p[1]]);
  }
  while (out.length > 4) {
    const a = out[out.length - 1]!, b = out[0]!;
    const dx = a[0] - b[0], dy = a[1] - b[1];
    if (dx * dx + dy * dy >= t2) break;
    out.pop();
  }
  return out.length >= 4 ? out : pts;
}

export interface RefineOptions {
  /** 形态学闭合半径（像素），默认 1 */
  closeRadius?: number;
  /** 阶梯平滑次数，默认 1 */
  smoothPasses?: number;
  /** 消除 45° 阶梯锯齿，默认 true */
  stairRemoval?: boolean;
  /** 亚像素重心平滑，默认 false */
  subPixel?: boolean;
}

/**
 * 轮廓精修主链：closeRingGaps → 阶梯消除 → smoothRing → 可选亚像素重心 → 抽稀。
 * 输入点数 < 4 原样返回；返回新数组，闭合环的点序与首尾相连关系不变。
 */
export function refineRing(ring: Array<[number, number]>, opts: RefineOptions = {}): Array<[number, number]> {
  const clean = sanitizeRing(ring);
  if (clean.length < 4) return clean;
  const closeRadius = clamp(finite(opts.closeRadius ?? 1, 1), 0, 8);
  const passes = clamp(Math.floor(finite(opts.smoothPasses ?? 1, 1)), 0, 8);
  const stairRemoval = opts.stairRemoval !== false;
  const subPixel = opts.subPixel === true;

  let pts = closeRingGaps(clean, closeRadius);
  if (stairRemoval && pts.length >= 4) pts = removeStairs(pts);
  pts = smoothRing(pts, passes);
  if (subPixel) pts = subPixelCentroid(pts);
  pts = sanitizeRing(pts);
  if (pts.length < 4) return pts;
  return decimateRing(pts, MIN_SPACING, MAX_RING_POINTS);
}

/**
 * 步长 2 的 RGB 梯度均值（右/下开区间，坐标已夹到整帧范围）。
 * 每个采样点取与左右、上下 4 邻像素的 3 通道绝对差（双向差分），
 * 步长 2 时恰好覆盖全部像素边界，不会漏掉落在奇数坐标上的细边缘；
 * 均值除以 12×255（4 方向 × 3 通道）归一到 0..1。
 * 越界邻居夹到自身（等同于零梯度），不做任何图像分配。
 */
function gradientMean(rgba: Uint8Array, w: number, h: number, x0: number, y0: number, x1: number, y1: number): number {
  if (x1 <= x0 || y1 <= y0) return 0;
  const stride = w * 4;
  const lastRow = h - 1, lastCol = w - 1;
  let sum = 0, cnt = 0;
  for (let sy = y0; sy < y1; sy += 2) {
    const row = sy * stride;
    const rowDown = (sy < lastRow ? sy + 1 : sy) * stride;
    const rowUp = (sy > 0 ? sy - 1 : sy) * stride;
    for (let sx = x0; sx < x1; sx += 2) {
      const o = row + sx * 4;
      const oxr = row + (sx < lastCol ? sx + 1 : sx) * 4;
      const oxl = row + (sx > 0 ? sx - 1 : sx) * 4;
      const oyd = rowDown + sx * 4;
      const oyu = rowUp + sx * 4;
      for (let c = 0; c < 3; c++) {
        const p = rgba[o + c];
        sum += Math.abs(rgba[oxr + c] - p) + Math.abs(p - rgba[oxl + c]);
        sum += Math.abs(rgba[oyd + c] - p) + Math.abs(p - rgba[oyu + c]);
      }
      cnt++;
    }
  }
  return cnt > 0 ? clamp(sum / (cnt * 12 * 255), 0, 1) : 0;
}

/** 帧尺寸 / 缓冲区的统一防御：无效尺寸或短缓冲一律返回 0 */
function frameBounds(rgba: Uint8Array, w: number, h: number): { w: number; h: number } | null {
  const iw = clamp(Math.floor(finite(w, 0)), 0, 1 << 20);
  const ih = clamp(Math.floor(finite(h, 0)), 0, 1 << 20);
  if (iw < 1 || ih < 1 || rgba.length < iw * ih * 4) return null;
  return { w: iw, h: ih };
}

/**
 * tile 边缘密度：矩形 (x,y,tw,th) 内按步长 2 采样水平/垂直 RGB 梯度幅值均值 / 255，
 * 返回 0..1；越界自动 clamp 到画面内；空区域返回 0。
 */
export function edgeDensity(rgba: Uint8Array, w: number, h: number, x: number, y: number, tw: number, th: number): number {
  const f = frameBounds(rgba, w, h);
  if (!f) return 0;
  const ax = finite(x, 0), ay = finite(y, 0), atw = finite(tw, 0), ath = finite(th, 0);
  const x0 = clamp(Math.floor(ax), 0, f.w);
  const y0 = clamp(Math.floor(ay), 0, f.h);
  const x1 = clamp(Math.floor(ax + atw), 0, f.w);
  const y1 = clamp(Math.floor(ay + ath), 0, f.h);
  return gradientMean(rgba, f.w, f.h, x0, y0, x1, y1);
}

/**
 * 区域对比度：bbox 内按步长 2 采样梯度均值 / 255，返回 0..1。
 * bbox 端点按包含处理并夹到画面内；字段非有限、max < min、空区域一律返回 0。
 */
export function regionContrast(
  rgba: Uint8Array, w: number, h: number,
  bbox: { minX: number; minY: number; maxX: number; maxY: number },
): number {
  const f = frameBounds(rgba, w, h);
  if (!f) return 0;
  const box: BBox = bbox;
  const { minX, minY, maxX, maxY } = box;
  if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) return 0;
  if (maxX < minX || maxY < minY) return 0;
  const x0 = clamp(Math.floor(minX), 0, f.w);
  const y0 = clamp(Math.floor(minY), 0, f.h);
  const x1 = clamp(Math.floor(maxX) + 1, 0, f.w);
  const y1 = clamp(Math.floor(maxY) + 1, 0, f.h);
  return gradientMean(rgba, f.w, f.h, x0, y0, x1, y1);
}
