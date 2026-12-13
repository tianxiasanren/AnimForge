/**
 * P7 · 缺口 1：分块自适应色板（Adaptive Palette）
 *
 * 动机：整帧单一色板的显著性选色仍会被大面积背景主导，小面积角色固有色
 * （眼白、口鼻、帽穗、高光）在压缩噪点与大色块夹击下拿不到名额。
 * 本模块把画面切成 tiles×tiles 网格，先在每块内部做局部显著性选色，
 * 保证「局部小但独特色」必然进入候选池；再把所有局部色板汇总成
 * 全画面唯一的统一色板，最后用统一色板对整帧做一次标注与轮廓矢量化。
 *
 * 关键约束：描摹阶段只用统一色板标注一次全图，绝不逐 tile 独立描摹，
 * 因此不会产生 tile 边界接缝；tiles 只影响「选色」不影响「几何」。
 *
 * 细节增强（可选）：detailBoost>0 时按 tile 边缘密度倾斜局部色板预算、
 * 把局部对比度并入全局显著性打分与区域保真排序、为小面积高对比色块
 * 保留名额，并多跑一次轮廓阶梯平滑。detailBoost=0 时全部新逻辑短路，
 * 与 v0.8.0 基线逐位等价。
 *
 * 全部为纯函数（Uint8Array 进、结构化数据出），不依赖 MCP / Skia / ffmpeg。
 */

import { refineRing } from './outlineRefine.js';
import {
  quantizePalette, labelImage, connectedDomains, domainOutline,
  smoothRing, rdp, smoothClosed,
  type PaletteColor, type PathPoint, type TracedRegion,
} from './reference.js';

export interface AdaptivePaletteOptions {
  /** 每轴 tile 数，默认 4（即 4×4=16 块） */
  tiles?: number;
  /** 每 tile 局部色板色数，默认 4 */
  colorsPerTile?: number;
  /** 合并后统一色板上限，默认 18 */
  totalColors?: number;
  /** 近色合并 RGB 欧氏距离，默认 22 */
  mergeDistance?: number;
  /** 连通域最小面积（像素），默认按画面比例自适应 */
  minArea?: number;
  /** 标注降噪次数，默认 2 */
  smoothPasses?: number;
  /** 轮廓阶梯平滑次数，默认 2 */
  outlineSmooth?: number;
  /** RDP 容差，默认 1.8 */
  epsilon?: number;
  /** Catmull-Rom 控制柄强度，默认 0.17 */
  smooth?: number;
  /** 描摹分辨率 → 工程画布的坐标缩放，默认 1 */
  scaleX?: number;
  scaleY?: number;
  /** 排除色（如背景色），大小写不敏感，默认空 */
  exclude?: string[];
  /** 输出色块上限，默认 48 */
  maxRegions?: number;
  /** 细节增强强度 0..1，默认 0（关闭，等价旧行为）；>0 时启用以下全部增强 */
  detailBoost?: number;
  /** 显著性里局部对比度权重，默认 0.35（仅 detailBoost>0 时生效） */
  edgeWeight?: number;
  /** 小面积高对比色块的最小保留面积（像素），默认 0 表示不启用 */
  smallAreaFloor?: number;
}

/** 单个 tile 的位置（整帧像素坐标）与其局部色板 */
export interface TilePalette {
  x: number;
  y: number;
  width: number;
  height: number;
  colors: PaletteColor[];
}

type RGB = [number, number, number];

/** 保真名额占比上限：最多 20% 的 maxRegions 名额留给小面积高对比色块 */
const DETAIL_RESERVE_RATIO = 0.2;
/** 小面积带上界相对 smallAreaFloor 的倍数（覆盖「最小保留面积」上下的细节碎片） */
const SMALL_AREA_SPAN = 8;
/** 区域 bbox 内梯度采样上限，保证大背景域不会拖慢单帧 */
const BBOX_SAMPLE_BUDGET = 512;

const hex2 = (v: number): string => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
const toHex = (r: number, g: number, b: number): string => `#${hex2(r)}${hex2(g)}${hex2(b)}`.toUpperCase();

/** 防御式像素读取：兼容 noUncheckedIndexedAccess 与越界/短输入 */
const px = (a: Uint8Array, i: number): number => a[i] ?? 0;

const rgbDist = (a: RGB, b: RGB): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

const clampInt = (v: number | undefined, fallback: number, lo: number, hi: number): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : fallback;
  return Math.max(lo, Math.min(hi, n));
};

const clampNum = (v: number | undefined, fallback: number, lo: number): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  return Math.max(lo, n);
};

/** 0..1 限幅：detailBoost 等归一化参数 */
const clampUnit = (v: number | undefined, fallback: number): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  return Math.max(0, Math.min(1, n));
};

/** 从整帧 RGBA 裁出矩形子图（不修改输入） */
function cropRGBA(rgba: Uint8Array, width: number, x0: number, y0: number, tw: number, th: number): Uint8Array {
  const out = new Uint8Array(tw * th * 4);
  for (let y = 0; y < th; y++) {
    const src = ((y0 + y) * width + x0) * 4;
    out.set(rgba.subarray(src, src + tw * 4), y * tw * 4);
  }
  return out;
}

/**
 * 简化梯度图：每像素与右邻、下邻的 RGB 平均绝对差（6 个通道差取均值，量纲 0..255）。
 * 边缘密度用它除以 255；局部/区域对比度直接用它，与「最小色距」量纲一致。
 */
function gradientMap(rgba: Uint8Array, w: number, h: number): Float32Array {
  const grad = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x, o = i * 4;
      const ro = x < w - 1 ? o + 4 : o;
      const bo = y < h - 1 ? o + w * 4 : o;
      const r = px(rgba, o), g = px(rgba, o + 1), b = px(rgba, o + 2);
      const dx = Math.abs(r - px(rgba, ro)) + Math.abs(g - px(rgba, ro + 1)) + Math.abs(b - px(rgba, ro + 2));
      const dy = Math.abs(r - px(rgba, bo)) + Math.abs(g - px(rgba, bo + 1)) + Math.abs(b - px(rgba, bo + 2));
      grad[i] = (dx + dy) / 6;
    }
  }
  return grad;
}

/** tile 边界（整帧像素坐标），与 buildAdaptivePalette 的切分规则一致 */
function tileRects(w: number, h: number, tiles: number): Array<{ x0: number; y0: number; tw: number; th: number }> {
  const rects: Array<{ x0: number; y0: number; tw: number; th: number }> = [];
  for (let ty = 0; ty < tiles; ty++) {
    const y0 = Math.floor((ty * h) / tiles), y1 = Math.floor(((ty + 1) * h) / tiles);
    for (let tx = 0; tx < tiles; tx++) {
      const x0 = Math.floor((tx * w) / tiles), x1 = Math.floor(((tx + 1) * w) / tiles);
      rects.push({ x0, y0, tw: x1 - x0, th: y1 - y0 });
    }
  }
  return rects;
}

/** 采样步长：把矩形内采样点压到 budget 以内 */
function sampleStep(tw: number, th: number, budget: number): number {
  return Math.max(1, Math.ceil(Math.sqrt((tw * th) / budget)));
}

/**
 * 细节 tile 加权：先算每 tile 的边缘密度（梯度均值 / 255，采样），
 * 高密度 tile 按 round(colorsPerTile*(1+detailBoost*density*2)) 多给色数，
 * 低于均值的 tile 少给；色数恒在 1..colorsPerTile*3，预算整体倾斜给细节区。
 */
function tileColorBudgets(
  grad: Float32Array, w: number, rects: ReturnType<typeof tileRects>,
  colorsPerTile: number, detailBoost: number,
): number[] {
  const densities = rects.map(({ x0, y0, tw, th }) => {
    if (tw < 1 || th < 1) return 0;
    const step = sampleStep(tw, th, 256);
    let sum = 0, count = 0;
    for (let y = 0; y < th; y += step) {
      for (let x = 0; x < tw; x += step) { sum += grad[(y0 + y) * w + x0 + x] ?? 0; count++; }
    }
    return count > 0 ? sum / count / 255 : 0;
  });
  const maxD = Math.max(0, ...densities);
  const avgD = densities.length ? densities.reduce((s, d) => s + d, 0) / densities.length : 0;
  return densities.map(d => {
    const rel = avgD > 0 ? d / avgD : 1;
    const norm = maxD > 0 ? d / maxD : 0;
    const raw = rel >= 1
      ? colorsPerTile * (1 + detailBoost * norm * 2)
      : colorsPerTile * (1 - detailBoost * (1 - rel) * 0.5);
    return Math.max(1, Math.min(colorsPerTile * 3, Math.round(raw)));
  });
}

/**
 * tile 内每个局部色的局部对比度：把采样像素归到最近局部色桶，
 * 取桶内平均梯度（0..255）。这是「颜色分桶像素周围的平均梯度」的简单近似，
 * 让眼睛、口鼻、胡须这类小面积高对比固有色在全局选色时获得额外显著性。
 */
function tileColorContrast(
  rgba: Uint8Array, grad: Float32Array, w: number,
  x0: number, y0: number, tw: number, th: number, colors: PaletteColor[],
): number[] {
  if (!colors.length || tw < 1 || th < 1) return [];
  const sums = new Float64Array(colors.length);
  const counts = new Float64Array(colors.length);
  const step = sampleStep(tw, th, 1024);
  for (let y = 0; y < th; y += step) {
    for (let x = 0; x < tw; x += step) {
      const o = ((y0 + y) * w + x0 + x) * 4;
      if (px(rgba, o + 3) < 128) continue;
      const r = px(rgba, o), g = px(rgba, o + 1), b = px(rgba, o + 2);
      let bi = 0, bd = Infinity;
      for (let k = 0; k < colors.length; k++) {
        const c = colors[k];
        if (!c) continue;
        const d = (r - c.rgb[0]) ** 2 + (g - c.rgb[1]) ** 2 + (b - c.rgb[2]) ** 2;
        if (d < bd) { bd = d; bi = k; }
      }
      sums[bi] = (sums[bi] ?? 0) + (grad[(y0 + y) * w + x0 + x] ?? 0);
      counts[bi] = (counts[bi] ?? 0) + 1;
    }
  }
  return colors.map((_, k) => {
    const n = counts[k] ?? 0;
    return n > 0 ? Math.min(255, (sums[k] ?? 0) / n) : 0;
  });
}

/** 合并内部状态：以面积（像素数）为权重累加通道值 */
interface MergeBin { n: number; r: number; g: number; b: number }

/**
 * 近色合并：按面积降序贪心，距离小于 mergeDistance 的色并入已有桶，
 * 桶内按面积加权平均得到代表色，pixels 为被合并色的面积之和。
 */
function mergeNearColors(colors: PaletteColor[], mergeDistance: number): PaletteColor[] {
  const bins: MergeBin[] = [];
  for (const c of [...colors].sort((a, b) => b.pixels - a.pixels)) {
    const [r, g, b] = c.rgb;
    const n = Math.max(0, c.pixels);
    const near = mergeDistance > 0
      ? bins.find(m => rgbDist([m.r / m.n, m.g / m.n, m.b / m.n] as RGB, [r, g, b]) < mergeDistance)
      : undefined;
    if (near) {
      near.n += n;
      near.r += r * n; near.g += g * n; near.b += b * n;
    } else {
      bins.push({ n: Math.max(1, n), r: r * n, g: g * n, b: b * n });
    }
  }
  return bins.map(e => {
    const d = Math.max(1, e.n);
    const r = Math.round(e.r / d), g = Math.round(e.g / d), b = Math.round(e.b / d);
    return { rgb: [r, g, b] as RGB, hex: toHex(r, g, b), pixels: e.n };
  });
}

/**
 * 全局显著性选色：从所有 tile 局部色板出发，
 * 以 √面积 × 与已选色的最小色距 做贪心最远点采样，取 top totalColors。
 * 首色取面积最大者；sep 为 0 的重复候选得分为 0，不会被再次选中。
 * 传入 contrasts（与 candidates 平行的局部对比度数组，0..255）时升级为
 * √面积 × (最小色距 + edgeWeight × 局部对比度)；不传时与旧算法逐位一致。
 */
function selectGlobalColors(
  candidates: PaletteColor[], totalColors: number, edgeWeight = 0, contrasts: number[] | null = null,
): PaletteColor[] {
  if (!candidates.length || totalColors < 1) return [];
  const chosen: PaletteColor[] = [candidates.reduce((a, b) => (b.pixels > a.pixels ? b : a))];
  while (chosen.length < totalColors && chosen.length < candidates.length) {
    let best = -1, bestScore = 0;
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      if (!c || chosen.includes(c)) continue;
      let sep = Infinity;
      for (const s of chosen) sep = Math.min(sep, rgbDist(s.rgb, c.rgb));
      const dist = Number.isFinite(sep) ? sep : 0;
      const score = Math.sqrt(Math.max(0, c.pixels)) * (contrasts ? dist + edgeWeight * (contrasts[i] ?? 0) : dist);
      if (score > bestScore) { bestScore = score; best = i; }
    }
    const pick = best >= 0 ? candidates[best] : undefined;
    if (!pick) break;
    chosen.push(pick);
  }
  return chosen;
}

/** 区域保真打分结果 */
interface RegionScore { score: number; contrast: number; smallHigh: boolean }
interface RegionOrdering {
  /** 保真名额优先、其余按 score 降序的域顺序 */
  order: number[][];
}

/**
 * 区域排序改为保真排序：score = area^0.7 × (1 + edgeWeight × regionContrast)，
 * regionContrast 为 bbox 内相邻像素梯度均值（0..255，按 bbox 面积自适应采样）。
 * 面积 < smallAreaFloor×8 且对比度高于全帧均值的小色块，最多占用 20% 名额，
 * 且排在名额最前，避免被大背景色块整体挤掉。
 */
function prepareRegionOrdering(
  domains: number[][], grad: Float32Array, w: number,
  edgeWeight: number, smallAreaFloor: number, limit: number,
): number[][] {
  const scores = new Map<number[], RegionScore>();
  let contrastSum = 0;
  for (const cells of domains) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const i of cells) {
      const x = i % w, y = (i / w) | 0;
      minX = Math.min(minX, x); minY = Math.min(minY, y);
      maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
    }
    let contrast = 0;
    if (Number.isFinite(minX)) {
      const bw = maxX - minX + 1, bh = maxY - minY + 1;
      const step = sampleStep(bw, bh, BBOX_SAMPLE_BUDGET);
      let sum = 0, count = 0;
      for (let y = minY; y <= maxY; y += step) {
        for (let x = minX; x <= maxX; x += step) { sum += grad[y * w + x] ?? 0; count++; }
      }
      contrast = count > 0 ? Math.min(255, sum / count) : 0;
    }
    contrastSum += contrast;
    scores.set(cells, {
      score: Math.pow(cells.length, 0.7) * (1 + edgeWeight * contrast),
      contrast, smallHigh: false,
    });
  }
  const avg = domains.length ? contrastSum / domains.length : 0;
  const smallBand = Math.max(smallAreaFloor * SMALL_AREA_SPAN, smallAreaFloor);
  for (const [cells, s] of scores) {
    if (smallAreaFloor > 0 && cells.length < smallBand && s.contrast > avg) s.smallHigh = true;
  }
  const byScore = (a: number[], b: number[]): number =>
    (scores.get(b)?.score ?? 0) - (scores.get(a)?.score ?? 0) || b.length - a.length;
  const sorted = [...domains].sort(byScore);
  const reserved = smallAreaFloor > 0
    ? sorted.filter(c => scores.get(c)?.smallHigh).slice(0, Math.ceil(limit * DETAIL_RESERVE_RATIO))
    : [];
  const reservedSet = new Set(reserved);
  return [...reserved, ...sorted.filter(c => !reservedSet.has(c))];
}

/**
 * 分块自适应色板：tiles×tiles 局部显著性选色 → 全局显著性排序 → 近色合并。
 * 返回统一色板与每 tile 的位置/局部色板（供引擎做分块调色 UI 或调试可视化）。
 */
export function buildAdaptivePalette(
  rgba: Uint8Array, width: number, height: number, opts: AdaptivePaletteOptions = {},
): { palette: PaletteColor[]; tiles: TilePalette[] } {
  const w = clampInt(width, 0, 0, 1 << 20);
  const h = clampInt(height, 0, 0, 1 << 20);
  if (w < 1 || h < 1 || rgba.length < w * h * 4) return { palette: [], tiles: [] };

  const tiles = clampInt(opts.tiles, 4, 1, 16);
  const colorsPerTile = clampInt(opts.colorsPerTile, 4, 1, 32);
  const totalColors = clampInt(opts.totalColors, 18, 1, 256);
  const mergeDistance = clampNum(opts.mergeDistance, 22, 0);
  const detailBoost = clampUnit(opts.detailBoost, 0);
  const edgeWeight = clampNum(opts.edgeWeight, 0.35, 0);
  const enhance = detailBoost > 0;

  const rects = tileRects(w, h, tiles);
  const grad = enhance ? gradientMap(rgba, w, h) : null;
  const budgets = grad ? tileColorBudgets(grad, w, rects, colorsPerTile, detailBoost) : null;

  const result: TilePalette[] = [];
  const candidates: PaletteColor[] = [];
  const contrasts: number[] = [];
  for (let t = 0; t < rects.length; t++) {
    const rect = rects[t];
    if (!rect) continue;
    const { x0, y0, tw, th } = rect;
    if (tw < 1 || th < 1) continue;
    // 局部不做近色合并（mergeDistance=0）：保留最多 budget 个独特色，
    // 近色合并统一放到全局阶段，避免局部小色被同块大色提前吞掉。
    const budget = budgets ? (budgets[t] ?? colorsPerTile) : colorsPerTile;
    const crop = cropRGBA(rgba, w, x0, y0, tw, th);
    const colors = quantizePalette(crop, tw, th, budget, 0);
    result.push({ x: x0, y: y0, width: tw, height: th, colors });
    const localContrast = grad ? tileColorContrast(rgba, grad, w, x0, y0, tw, th, colors) : null;
    for (let k = 0; k < colors.length; k++) {
      const c = colors[k];
      if (!c) continue;
      candidates.push(c);
      if (localContrast) contrasts.push(localContrast[k] ?? 0);
    }
  }
  if (!candidates.length) return { palette: [], tiles: result };
  const palette = mergeNearColors(
    selectGlobalColors(candidates, totalColors, enhance ? edgeWeight : 0, enhance ? contrasts : null),
    mergeDistance,
  );
  return { palette, tiles: result };
}

/**
 * 分块自适应色板 + 整帧矢量化。
 * 区域裁剪必须用整个画面的统一色板标注（此处只调用一次 labelImage），
 * 逐 tile 独立描摹会在块边界产生接缝，故禁止。
 */
export function traceAdaptiveFrame(
  rgba: Uint8Array, width: number, height: number, opts: AdaptivePaletteOptions = {},
): { palette: PaletteColor[]; tiles: TilePalette[]; regions: TracedRegion[] } {
  const { palette, tiles } = buildAdaptivePalette(rgba, width, height, opts);
  if (!palette.length) return { palette, tiles, regions: [] };

  const w = clampInt(width, 0, 0, 1 << 20);
  const h = clampInt(height, 0, 0, 1 << 20);
  const labels = labelImage(rgba, w, h, palette, clampInt(opts.smoothPasses, 2, 0, 8));
  const minArea = opts.minArea ?? Math.max(16, Math.round(w * h * 0.0003));
  const detailBoost = clampUnit(opts.detailBoost, 0);
  const edgeWeight = clampNum(opts.edgeWeight, 0.35, 0);
  const smallAreaFloor = clampInt(opts.smallAreaFloor, 0, 0, 4096);
  const enhance = detailBoost > 0;
  // 启用最小保留面积时，连通域下限降到该值，让小面积高对比固有色能成域
  const domainMinArea = enhance && smallAreaFloor > 0
    ? Math.max(1, Math.min(minArea, smallAreaFloor))
    : Math.max(1, minArea);
  const domains = connectedDomains(labels, w, h, domainMinArea);

  const exclude = new Set((opts.exclude ?? []).map(c => c.toUpperCase()));
  const sx = clampNum(opts.scaleX, 1, 0);
  const sy = clampNum(opts.scaleY, 1, 0);
  const eps = clampNum(opts.epsilon, 1.8, 0);
  const smooth = clampNum(opts.smooth, 0.17, 0);
  const outlinePasses = clampInt(opts.outlineSmooth, 2, 0, 8);
  const limit = clampInt(opts.maxRegions, 48, 0, 4096);
  // 锯齿抑制：细节增强时轮廓阶梯环多跑一次平滑，不动 smooth/epsilon 语义
  const ringPasses = outlinePasses + (enhance ? 1 : 0);

  const ordering = enhance
    ? prepareRegionOrdering(domains, gradientMap(rgba, w, h), w, edgeWeight, smallAreaFloor, limit)
    : null;
  const ordered = ordering ?? domains;

  const regions: TracedRegion[] = [];
  for (const cells of ordered) {
    if (regions.length >= limit) break;
    if (!cells.length) continue;
    const first = cells[0] ?? -1;
    const ci = first >= 0 ? (labels[first] ?? -1) : -1;
    const color = ci >= 0 && ci < palette.length ? (palette[ci]?.hex ?? '#000000') : '#000000';
    if (exclude.has(color)) continue;
    const ring = domainOutline(cells, w, h);
    if (ring.length < 8) continue;
    // P8 保真补丁：仅细节增强启用时做形态学闭合 / 45° 阶梯消除，默认路径逐位保持旧行为
    const base = enhance
      ? refineRing(ring, { closeRadius: 1, smoothPasses: 1, stairRemoval: true, subPixel: false })
      : ring;
    const reduced = rdp(smoothRing(base, ringPasses), eps);
    if (reduced.length < 4) continue;
    const pts: PathPoint[] = reduced.map(([x, y]) => ({ x: x * sx, y: y * sy }));
    const points = smoothClosed(pts, smooth);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of pts) {
      minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
    }
    if (!Number.isFinite(minX)) continue;
    regions.push({ color, points, area: cells.length * sx * sy, bbox: { minX, minY, maxX, maxY } });
  }
  return { palette, tiles, regions };
}

/** 计算统一色板对整帧的像素覆盖率（最近色 RGB 欧氏距离 ≤ threshold 视为被覆盖） */
export function paletteCoverage(
  rgba: Uint8Array, width: number, height: number, palette: PaletteColor[], threshold = 34,
): number {
  const n = width * height;
  if (n < 1 || !palette.length) return 0;
  const t2 = threshold * threshold;
  let opaque = 0, covered = 0;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    if (px(rgba, o + 3) < 128) continue;
    opaque++;
    const r = px(rgba, o), g = px(rgba, o + 1), b = px(rgba, o + 2);
    let bd = Infinity;
    for (const c of palette) {
      const [pr, pg, pb] = c.rgb;
      const d = (r - pr) ** 2 + (g - pg) ** 2 + (b - pb) ** 2;
      if (d < bd) bd = d;
    }
    if (bd <= t2) covered++;
  }
  return opaque > 0 ? covered / opaque : 0;
}
