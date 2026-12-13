/**
 * P7 · 描摹路径后处理：折痕阴影 / 受光调子 / 手绘线宽节奏
 *
 * 输入是 traceFrame() 产出的 TracedRegion[]（闭合轮廓 + 固有色），输出 InkRegion[]：
 * 每个区域附带若干内部色阶层与（可选）一条折痕线，全部以 PathPoint[] 表达，
 * 引擎可直接逐个转成 shape.addPath 元素，无需二次几何计算。
 *
 * 纯函数内核：不依赖 MCP、Skia、DOM 或 ffmpeg；所有几何基于相邻点差分，
 * 对控制柄只做等比缩放（控制柄是相对偏移量，不是绝对坐标）。
 */

import type { PathPoint, TracedRegion } from './reference.js';

export interface InkOptions {
  lightDir?: number;          // 受光方向（弧度），默认 -Math.PI/4（左上）
  shadowStrength?: number;     // 暗部强度 0..1，默认 0.28
  highlightStrength?: number;  // 亮部强度 0..1，默认 0.16
  baseWidth?: number;          // 基础线宽，默认 3
  widthVariance?: number;      // 曲率调制幅度 0..1，默认 0.45
  inkColor?: string;           // 描边色，默认 '#1A1A1A'
  creaseThreshold?: number;    // 凹曲率折痕阈值（0..1 归一化），默认 0.62
  maxShades?: number;          // 每个区域最多生成内部色阶层数，默认 2
}

/** 一层内部色阶：颜色 + 闭合（或折线）轮廓点集 */
export interface ShadeLayer { color: string; points: PathPoint[] }
/** 描摹区域的上墨结果：固有色填充、描边、色阶与折痕 */
export interface InkRegion {
  region: TracedRegion;
  fill: string;
  stroke: string;
  strokeWidth: number;
  shades: ShadeLayer[];
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const finiteOr = (v: number | undefined, d: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : d;

/** 参数归一：任何越界值都夹到合法域，保证内核对脏配置也确定性输出 */
function resolve(opts: InkOptions): Required<InkOptions> {
  return {
    lightDir: finiteOr(opts.lightDir, -Math.PI / 4),
    shadowStrength: clamp(finiteOr(opts.shadowStrength, 0.28), 0, 1),
    highlightStrength: clamp(finiteOr(opts.highlightStrength, 0.16), 0, 1),
    baseWidth: Math.max(0, finiteOr(opts.baseWidth, 3)),
    widthVariance: clamp(finiteOr(opts.widthVariance, 0.45), 0, 1),
    inkColor: typeof opts.inkColor === 'string' && opts.inkColor ? opts.inkColor : '#1A1A1A',
    creaseThreshold: clamp(finiteOr(opts.creaseThreshold, 0.62), 0, 1),
    maxShades: clamp(Math.floor(finiteOr(opts.maxShades, 2)), 0, 32),
  };
}

/**
 * 固有色线性向白 / 黑混合。amount > 0 提亮、< 0 压暗，|amount| 为混合比例（0..1）。
 * 支持 #RGB / #RRGGBB（大小写均可），非法输入按中性灰 #808080 处理，返回大写 6 位 hex。
 */
export function shadeColor(hex: string, amount: number): string {
  let h = String(hex ?? '').trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(h)) h = h.split('').map((c) => c + c).join('');
  if (!/^[0-9a-fA-F]{6}$/.test(h)) h = '808080';
  const rgb = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
  const t = clamp(Number.isFinite(amount) ? Math.abs(amount) : 0, 0, 1);
  const mix = amount >= 0
    ? (c: number): number => c + (255 - c) * t   // 提亮：向白
    : (c: number): number => c * (1 - t);        // 压暗：向黑
  return `#${rgb.map((c) => Math.round(clamp(mix(c), 0, 255)).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

/**
 * 手绘线宽节奏：闭合轮廓逐点转角 → 归一化曲率 → 单一线宽。
 *
 * 用相邻点差分求边向量 e1 = p_i - p_{i-1}、e2 = p_{i+1} - p_i，
 * 转角 theta = |atan2(cross, dot)|，离散曲率 kappa = theta / 局部平均边长。
 * 以「同周长正圆」的曲率 k0 = 2π/P 归一化（尺度无关）：平缓轮廓 r≈1，
 * 尖角 / 凹口 r≫1。取曲率最高的 1/3 点作代表，压到 0..1 后映射：
 *   width = base × (1 + variance × (1 - 2k))，即高曲率处细、平缓处粗。
 *
 * in/out 控制柄在此忽略：描摹轮廓的控制柄来自 Catmull-Rom 平滑，
 * 用折线差分更抗锯齿噪声；控制柄仅在色阶缩进时做等比缩放。
 * 点太少 / 零周长 / 退化轮廓返回 base，结果夹在 [base×0.2, base×2.5]。
 */
export function curvatureWidth(points: PathPoint[], base: number, variance: number): number {
  const b = Math.max(0, finiteOr(base, 3));
  const v = clamp(finiteOr(variance, 0.45), 0, 1);
  if (b <= 0) return 0;
  const n = Array.isArray(points) ? points.length : 0;
  if (n < 3) return b;

  const edges: Array<{ x: number; y: number; len: number }> = [];
  let perimeter = 0;
  for (let i = 0; i < n; i++) {
    const a = points[i], c = points[(i + 1) % n];
    const x = c.x - a.x, y = c.y - a.y;
    const len = Math.hypot(x, y);
    edges.push({ x, y, len });
    perimeter += len;
  }
  if (perimeter < 1e-6) return b;

  const k0 = (2 * Math.PI) / perimeter;
  const ratios: number[] = [];
  for (let i = 0; i < n; i++) {
    const e1 = edges[(i - 1 + n) % n], e2 = edges[i];
    if (e1.len < 1e-6 || e2.len < 1e-6) { ratios.push(0); continue; }
    const cross = e1.x * e2.y - e1.y * e2.x;
    const dot = e1.x * e2.x + e1.y * e2.y;
    const turn = Math.abs(Math.atan2(cross, dot));
    const local = (e1.len + e2.len) / 2;
    ratios.push((turn / local) / k0);
  }
  const top = [...ratios].sort((a, c) => c - a).slice(0, Math.max(1, Math.ceil(n / 3)));
  const peak = top.reduce((s, x) => s + x, 0) / top.length;
  const k = clamp(peak / (peak + 2.5), 0, 1);
  return clamp(b * (1 + v * (1 - 2 * k)), b * 0.2, b * 2.5);
}

/** 轮廓几何缓存：面积质心、绕向、逐点外向法线与向光权重、归一化凹曲率 */
interface OutlineGeom {
  cx: number;
  cy: number;
  winding: number;
  lit: number[];
  concave: number[];
}

function outlineGeom(points: PathPoint[], region: TracedRegion, light: { x: number; y: number }): OutlineGeom {
  const n = points.length;
  const bbox = region?.bbox;
  const bx0 = finiteOr(bbox?.minX, 0), by0 = finiteOr(bbox?.minY, 0);
  const bx1 = finiteOr(bbox?.maxX, 0), by1 = finiteOr(bbox?.maxY, 0);

  // 鞋带公式求面积加权质心，退化时退回顶点均值，最后夹进 bbox
  let a2 = 0, sx = 0, sy = 0;
  for (let i = 0; i < n; i++) {
    const p = points[i], q = points[(i + 1) % n];
    const cr = p.x * q.y - q.x * p.y;
    a2 += cr;
    sx += (p.x + q.x) * cr;
    sy += (p.y + q.y) * cr;
  }
  let cx: number, cy: number;
  if (Math.abs(a2) > 1e-9) { cx = sx / (3 * a2); cy = sy / (3 * a2); }
  else { cx = points.reduce((s, p) => s + p.x, 0) / n; cy = points.reduce((s, p) => s + p.y, 0) / n; }
  cx = clamp(Number.isFinite(cx) ? cx : (bx0 + bx1) / 2, Math.min(bx0, bx1), Math.max(bx0, bx1));
  cy = clamp(Number.isFinite(cy) ? cy : (by0 + by1) / 2, Math.min(by0, by1), Math.max(by0, by1));
  const winding = a2 >= 0 ? 1 : -1;

  const lit: number[] = [];
  const concave: number[] = [];
  for (let i = 0; i < n; i++) {
    const prev = points[(i - 1 + n) % n], next = points[(i + 1) % n], p = points[i];
    // 中心差分切线 → 外向法线（用「点 - 质心」定向，凹形也成立）
    const tx = next.x - prev.x, ty = next.y - prev.y;
    const tl = Math.hypot(tx, ty);
    let nx: number, ny: number;
    if (tl > 1e-6) { nx = -ty / tl; ny = tx / tl; }
    else {
      const d = Math.hypot(p.x - cx, p.y - cy) || 1;
      nx = (p.x - cx) / d; ny = (p.y - cy) / d;
    }
    if ((p.x - cx) * nx + (p.y - cy) * ny < 0) { nx = -nx; ny = -ny; }
    lit.push(clamp(nx * light.x + ny * light.y, -1, 1));

    // 有符号转角：与整体绕向相反者即为凹曲率，按 π 归一化到 0..1
    const e1x = p.x - prev.x, e1y = p.y - prev.y;
    const e2x = next.x - p.x, e2y = next.y - p.y;
    const turn = Math.atan2(e1x * e2y - e1y * e2x, e1x * e2x + e1y * e2y);
    concave.push(clamp((-winding * turn) / Math.PI, 0, 1));
  }
  return { cx, cy, winding, lit, concave };
}

/** 向质心按逐点收缩因子缩进轮廓；控制柄等比缩放，坐标夹进 bbox 保证不越界 */
function insetOutline(
  points: PathPoint[], geom: OutlineGeom, region: TracedRegion,
  factor: (i: number, lit: number) => number, off: { x: number; y: number },
): PathPoint[] {
  const b = region?.bbox;
  const x0 = Math.min(finiteOr(b?.minX, 0), finiteOr(b?.maxX, 0));
  const x1 = Math.max(finiteOr(b?.minX, 0), finiteOr(b?.maxX, 0));
  const y0 = Math.min(finiteOr(b?.minY, 0), finiteOr(b?.maxY, 0));
  const y1 = Math.max(finiteOr(b?.minY, 0), finiteOr(b?.maxY, 0));
  const span = Math.max(x1 - x0, y1 - y0, 1);
  const hCap = span * 0.25;
  return points.map((p, i) => {
    const f = clamp(factor(i, geom.lit[i]), 0.4, 0.98);
    const q: PathPoint = {
      x: clamp(geom.cx + (p.x - geom.cx) * f + off.x, x0, x1),
      y: clamp(geom.cy + (p.y - geom.cy) * f + off.y, y0, y1),
    };
    if (typeof p.outX === 'number' && Number.isFinite(p.outX)) q.outX = clamp(p.outX * f, -hCap, hCap);
    if (typeof p.outY === 'number' && Number.isFinite(p.outY)) q.outY = clamp(p.outY * f, -hCap, hCap);
    if (typeof p.inX === 'number' && Number.isFinite(p.inX)) q.inX = clamp(p.inX * f, -hCap, hCap);
    if (typeof p.inY === 'number' && Number.isFinite(p.inY)) q.inY = clamp(p.inY * f, -hCap, hCap);
    return q;
  });
}

/**
 * 折痕线：找归一化凹曲率的局部峰值（≥ creaseThreshold），
 * 取峰值附近 3～5 个轮廓点向质心非等距缩进，形成沿轮廓内侧的短 V 形折线。
 * 只取最强的一处，作为单个额外 ShadeLayer 返回；无凹口则返回 null。
 */
function creaseLayer(
  points: PathPoint[], geom: OutlineGeom, region: TracedRegion, threshold: number, color: string,
): ShadeLayer | null {
  const n = points.length;
  if (n < 3) return null;
  let best = -1, peak = -1;
  for (let i = 0; i < n; i++) {
    const c = geom.concave[i];
    if (c < threshold || c < geom.concave[(i - 1 + n) % n] || c < geom.concave[(i + 1) % n]) continue;
    if (c > peak) { peak = c; best = i; }
  }
  if (best < 0) return null;
  const half = n >= 8 ? 2 : 1;
  const factors = half === 2 ? [0.86, 0.78, 0.60, 0.78, 0.86] : [0.82, 0.62, 0.82];
  const indices: number[] = [];
  for (let k = -half; k <= half; k++) indices.push((best + k + n) % n);
  const pts: PathPoint[] = [];
  for (let k = 0; k < indices.length; k++) {
    const p = points[indices[k]], f = factors[k];
    pts.push({
      x: clamp(geom.cx + (p.x - geom.cx) * f, Math.min(region.bbox.minX, region.bbox.maxX), Math.max(region.bbox.minX, region.bbox.maxX)),
      y: clamp(geom.cy + (p.y - geom.cy) * f, Math.min(region.bbox.minY, region.bbox.maxY), Math.max(region.bbox.minY, region.bbox.maxY)),
    });
  }
  return { color, points: pts };
}

/**
 * 描摹区域 → 上墨区域。
 *
 * 1) 受光：lightDir 按数学惯例（y 向上）描述光线传播方向，屏幕坐标 y 向下故 D=(cosθ,-sinθ)；
 *    朝向光源向量 L = -D，默认 -π/4 → 光源在左上。外向法线与 L 的点积把轮廓分成向光侧 / 背光侧。
 * 2) 调子：最多 maxShades 层闭合色阶，轮廓按收缩因子向质心缩进，且受光 / 背光顶点不对称
 *    （亮层贴向光边、暗层贴背光边），颜色由 shadeColor(color, ±strength) 得到；默认 2 层 = 1 亮 + 1 暗。
 * 3) 折痕：凹曲率峰值超过 creaseThreshold 时追加 1 层暗色短折线（额外层，不计入 maxShades）。
 * 4) 描边：stroke = inkColor，strokeWidth = curvatureWidth(...)，fill = 固有色。
 */
export function shadeRegions(regions: TracedRegion[], opts: InkOptions = {}): InkRegion[] {
  const o = resolve(opts ?? {});
  const theta = o.lightDir;
  const dx = Math.cos(theta), dy = -Math.sin(theta);
  const light = { x: -dx, y: -dy };  // 朝向光源的单位向量
  const out: InkRegion[] = [];
  const list = Array.isArray(regions) ? regions : [];

  for (const region of list) {
    if (!region) continue;
    const points = Array.isArray(region.points) ? region.points : [];
    const fill = typeof region.color === 'string' ? region.color : '#000000';
    const result: InkRegion = {
      region, fill, stroke: o.inkColor,
      strokeWidth: curvatureWidth(points, o.baseWidth, o.widthVariance),
      shades: [],
    };
    if (points.length < 3) { out.push(result); continue; }

    const geom = outlineGeom(points, region, light);
    const b = region.bbox;
    const span = Math.max(
      Math.abs(finiteOr(b?.maxX, 0) - finiteOr(b?.minX, 0)),
      Math.abs(finiteOr(b?.maxY, 0) - finiteOr(b?.minY, 0)), 1,
    );
    const offScale = span * 0.025;
    const shades: ShadeLayer[] = [];
    const count = o.maxShades;
    for (let j = 0; j < count; j++) {
      // t=0 亮层（最外、贴向光侧），t=1 暗层（更内、贴背光侧）；只有 1 层时给暗部
      const t = count === 1 ? 1 : j / (count - 1);
      const amount = (1 - t) * o.highlightStrength - t * o.shadowStrength;
      const dir = 1 - 2 * t;
      const layer = insetOutline(
        points, geom, region,
        (_i, hl) => (0.88 - 0.10 * t) + 0.10 * dir * hl,
        { x: light.x * offScale * dir, y: light.y * offScale * dir },
      );
      shades.push({ color: shadeColor(fill, amount), points: layer });
    }
    const crease = creaseLayer(points, geom, region, o.creaseThreshold, shadeColor(fill, -o.shadowStrength));
    if (crease) shades.push(crease);
    result.shades = shades;
    out.push(result);
  }
  return out;
}
