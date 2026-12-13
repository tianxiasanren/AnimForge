/**
 * P8 · 专业画质度量（Professional Quality Metrics）
 *
 * 在 reference.compareFrames 的 MAE / RMSE / matchRatio 之上补齐三类「像不像」的感知指标：
 *   - ssim          局部结构化相似度（亮度均值 / 方差 / 协方差，标准 SSIM）；
 *   - perceptualMAE CIE76 ΔE（sRGB → 线性 RGB → XYZ → Lab，D65）逐像素色差均值；
 *   - edgeF1        Sobel 边缘二值图的 3×3 容差 precision / recall → F1；
 *   - mae           与 compareFrames 同定义的通道平均绝对误差（0–255），便于对齐旧基线。
 *
 * 全部为纯函数：输入 RGBA(Uint8Array) + 画布尺寸，输出数值；不写文件、不读全局可变状态。
 * 复杂度均为 O(w·h)（Sobel / 3×3 膨胀带常数 9 的系数），避免任何 O(n²) 与逐像素对象分配。
 *
 * ── 透明像素约定 ────────────────────────────────────────────────
 * 与 reference.ts 的 quantizePalette / labelImage 一致，以 alpha < 128 为界：
 * 透明像素一律视作「合成到黑底上的不透明黑 (0,0,0)」参与全部四种度量，
 * alpha >= 128 则直接采用其 RGB（不做半透明预乘）。两图采用同一规则，
 * 因此「透明对透明」误差为 0，「透明对有色」等价于黑对有色，不会出现
 * SSIM / 边缘 / 色差各自口径不一致的情况。
 */

/** richCompare 的可选参数 */
export interface MetricOptions {
  /** SSIM 局部块边长，默认 8（8×8），范围 1–64 */
  blockSize?: number;
  /** 边缘二值化阈值（Sobel 幅值，归一到约 0–255 尺度），默认 28 */
  edgeThreshold?: number;
}

/** 四项专业画质指标 */
export interface RichMetrics {
  /** 局部 SSIM 逐块平均，理论取值 [-1,1]，此处 clamp 到 [0,1]；1 为最像 */
  ssim: number;
  /** CIE76 ΔE 均值，0..100 量级（极大色差可超过 100）；0 为最像 */
  perceptualMAE: number;
  /** 边缘 F1，0..1；1 为最像 */
  edgeF1: number;
  /** 通道平均绝对误差，0..255；与 compareFrames.mae 同定义 */
  mae: number;
}

const DEFAULT_BLOCK = 8;
const DEFAULT_EDGE_THRESHOLD = 28;
const ALPHA_CUTOFF = 128;
/** 感知色差按 x/y 两个方向各隔 1 像素采样（步长 2 → 约 1/4 像素）：
 *  ΔE 涉及 pow/cbrt，采样把最重的一项压到 O(n/4)，320×180 仍在 200ms 内；
 *  对逐帧复刻对照而言，均匀空间采样足以代表整体色偏，注释在此明确口径。 */
const SAMPLE_STEP = 2;

/** sRGB → 线性 RGB 查表（0–255 整数输入走此表，避免每像素 Math.pow） */
const LINEAR_LUT = (() => {
  const t = new Float64Array(256);
  for (let i = 0; i < 256; i++) {
    const v = i / 255;
    t[i] = v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }
  return t;
})();

function linearChannel(v: number): number {
  if (!Number.isFinite(v)) return 0;
  if (Number.isInteger(v) && v >= 0 && v <= 255) return LINEAR_LUT[v];
  const c = Math.min(255, Math.max(0, v)) / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** CIELAB 的 f(t)：δ = 6/29，线性段用 (κt+16)/116 等价表达 */
const LAB_EPS = 216 / 24389;
const LAB_KAPPA = 24389 / 27;
const labF = (t: number): number => (t > LAB_EPS ? Math.cbrt(t) : (LAB_KAPPA * t + 16) / 116);

/** 线性 RGB(sRGB/D65) → XYZ → Lab，白点 Xn=0.95047, Yn=1, Zn=1.08883 */
function toLab(r: number, g: number, b: number): [number, number, number] {
  const lr = linearChannel(r), lg = linearChannel(g), lb = linearChannel(b);
  const X = (0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / 0.95047;
  const Y = (0.2126729 * lr + 0.7151522 * lg + 0.0721750 * lb);
  const Z = (0.0193339 * lr + 0.1191920 * lg + 0.9503041 * lb) / 1.08883;
  const fy = labF(Y);
  return [116 * fy - 16, 500 * (labF(X) - fy), 200 * (fy - labF(Z))];
}

/** 内部三通道版，供 deltaE 与逐像素循环共用 */
function deltaE3(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
  const [L1, a1, b1v] = toLab(r1, g1, b1);
  const [L2, a2, b2v] = toLab(r2, g2, b2);
  const dL = L1 - L2, da = a1 - a2, db = b1v - b2v;
  return Math.sqrt(dL * dL + da * da + db * db);
}

/**
 * CIE76 感知色差 ΔE（同色为 0，越大越不像；典型满饱和对立色约 170）。
 * 入参为 sRGB 0–255 三元组，越界值夹到 [0,255]。
 */
export function deltaE(rgb1: [number, number, number], rgb2: [number, number, number]): number {
  return deltaE3(rgb1[0], rgb1[1], rgb1[2], rgb2[0], rgb2[1], rgb2[2]);
}

/** 展平后的单图数据：亮度平面 + RGB 平面（已应用透明→黑底约定） */
interface Planar {
  luma: Float32Array;
  rgb: Uint8Array; // n*3，紧排 R,G,B
}

/** 一次性把 RGBA 展平成 luma / rgb 平面，后续四项指标全部复用，避免重复解 alpha */
function toPlanar(src: Uint8Array, w: number, h: number): Planar {
  const n = w * h;
  const luma = new Float32Array(n);
  const rgb = new Uint8Array(n * 3);
  const complete = src.length >= n * 4;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    let r = 0, g = 0, b = 0;
    if ((complete || o + 3 < src.length) && src[o + 3] >= ALPHA_CUTOFF) {
      r = src[o]; g = src[o + 1]; b = src[o + 2];
    }
    const p = i * 3;
    rgb[p] = r; rgb[p + 1] = g; rgb[p + 2] = b;
    // Rec.709 亮度（在 sRGB 编码值上计算，SSIM 惯例）；范围 0–255
    luma[i] = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  return { luma, rgb };
}

function normalizeBlock(v: number | undefined): number {
  const n = Math.floor(v ?? DEFAULT_BLOCK);
  return Number.isFinite(n) && n >= 1 ? Math.min(64, n) : DEFAULT_BLOCK;
}

function normalizeThreshold(v: number | undefined): number {
  const n = v ?? DEFAULT_EDGE_THRESHOLD;
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_EDGE_THRESHOLD;
}

/** 标准 SSIM 常数：K1=0.01, K2=0.03, L=255 */
const C1 = (0.01 * 255) ** 2;
const C2 = (0.03 * 255) ** 2;

/**
 * 局部块 SSIM：逐块用一阶/二阶矩算 μ、σ²、σxy，再取块均值。
 * 常数块 σ²=σxy=0 时公式退化为 (2μxμy+C1)/(μx²+μy²+C1)，分母含 C1/C2 恒正，
 * 因此不会出现 0/0 → NaN；浮点误差造成的极小负方差夹到 0。
 * 原始块值理论范围 [-1,1]，此处按工程可用性 clamp 到 [0,1]。
 */
function ssimFromLuma(x: Float32Array, y: Float32Array, w: number, h: number, block: number): number {
  let total = 0, blocks = 0;
  for (let by = 0; by < h; by += block) {
    const yEnd = Math.min(h, by + block);
    for (let bx = 0; bx < w; bx += block) {
      const xEnd = Math.min(w, bx + block);
      let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
      for (let j = by; j < yEnd; j++) {
        const row = j * w;
        for (let i = bx; i < xEnd; i++) {
          const xv = x[row + i], yv = y[row + i];
          sx += xv; sy += yv; sxx += xv * xv; syy += yv * yv; sxy += xv * yv; n++;
        }
      }
      if (n === 0) continue;
      const mx = sx / n, my = sy / n;
      const vx = Math.max(0, sxx / n - mx * mx);
      const vy = Math.max(0, syy / n - my * my);
      const cxy = sxy / n - mx * my;
      const num = (2 * mx * my + C1) * (2 * cxy + C2);
      const den = (mx * mx + my * my + C1) * (vx + vy + C2);
      total += den > 0 ? num / den : 1;
      blocks++;
    }
  }
  const raw = blocks > 0 ? total / blocks : 1;
  return Math.max(0, Math.min(1, raw));
}

/** 标准局部块 SSIM 均值（默认 8×8），返回 [0,1] */
export function ssim(a: Uint8Array, b: Uint8Array, w: number, h: number, blockSize?: number): number {
  if (w <= 0 || h <= 0) return 1;
  return ssimFromLuma(toPlanar(a, w, h).luma, toPlanar(b, w, h).luma, w, h, normalizeBlock(blockSize));
}

/** 采样 ΔE 均值：x/y 步长 SAMPLE_STEP（见文件头注释），返回 0..100 量级 */
function perceptualFromRGB(ra: Uint8Array, rb: Uint8Array, w: number, h: number, step: number): number {
  let sum = 0, count = 0;
  for (let y = 0; y < h; y += step) {
    const row = y * w;
    for (let x = 0; x < w; x += step) {
      const p = (row + x) * 3;
      sum += deltaE3(ra[p], ra[p + 1], ra[p + 2], rb[p], rb[p + 1], rb[p + 2]);
      count++;
    }
  }
  return count > 0 ? sum / count : 0;
}

/** 逐像素 CIE76 ΔE 的均值（均匀采样，步长 2），0 为完全一致 */
export function perceptualMAE(a: Uint8Array, b: Uint8Array, w: number, h: number): number {
  if (w <= 0 || h <= 0) return 0;
  const pa = toPlanar(a, w, h), pb = toPlanar(b, w, h);
  return perceptualFromRGB(pa.rgb, pb.rgb, w, h, SAMPLE_STEP);
}

/** 通道 MAE，与 reference.compareFrames 的 mae 完全同定义 */
function maeFromRGB(ra: Uint8Array, rb: Uint8Array): number {
  const n = ra.length / 3;
  let sum = 0;
  for (let p = 0; p < ra.length; p += 3) {
    sum += Math.abs(ra[p] - rb[p]) + Math.abs(ra[p + 1] - rb[p + 1]) + Math.abs(ra[p + 2] - rb[p + 2]);
  }
  return n > 0 ? sum / (3 * n) : 0;
}

/** Sobel 3×3 梯度幅值（边界 clamp 复制），除以 4 归一到约 0–255 尺度后二值化 */
function sobelEdges(luma: Float32Array, w: number, h: number, threshold: number): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = (y > 0 ? y - 1 : 0) * w, ym = y * w, y1 = (y < h - 1 ? y + 1 : h - 1) * w;
    for (let x = 0; x < w; x++) {
      const x0 = x > 0 ? x - 1 : 0, x1 = x < w - 1 ? x + 1 : w - 1;
      const tl = luma[y0 + x0], tm = luma[y0 + x], tr = luma[y0 + x1];
      const ml = luma[ym + x0], mr = luma[ym + x1];
      const bl = luma[y1 + x0], bm = luma[y1 + x], br = luma[y1 + x1];
      const gx = (tr + 2 * mr + br) - (tl + 2 * ml + bl);
      const gy = (bl + 2 * bm + br) - (tl + 2 * tm + tr);
      out[ym + x] = Math.hypot(gx, gy) / 4 >= threshold ? 1 : 0;
    }
  }
  return out;
}

/** 3×3 膨胀：把「容差匹配」变成 O(9n) 的位图查表，避免逐边缘点嵌套搜索 */
function dilate3(edge: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(edge.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let hit = 0;
      for (let dy = -1; dy <= 1 && !hit; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        const row = yy * w;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx >= 0 && xx < w && edge[row + xx]) { hit = 1; break; }
        }
      }
      out[y * w + x] = hit;
    }
  }
  return out;
}

/**
 * 容差边缘 F1：a 的边缘命中 3×3 膨胀后的 b → 召回；b 的边缘命中膨胀后的 a → 精确率。
 * 膨胀含中心点，因此同图 p=r=1 → F1=1；两图均无边缘约定为 1，单边无边缘 F1=0。
 */
function edgeF1From(ea: Uint8Array, eb: Uint8Array, w: number, h: number): number {
  const dilB = dilate3(eb, w, h), dilA = dilate3(ea, w, h);
  let countA = 0, countB = 0, hitA = 0, hitB = 0;
  for (let i = 0; i < ea.length; i++) {
    if (ea[i]) { countA++; if (dilB[i]) hitA++; }
    if (eb[i]) { countB++; if (dilA[i]) hitB++; }
  }
  const precision = countB > 0 ? hitB / countB : 1;
  const recall = countA > 0 ? hitA / countA : 1;
  return precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
}

/** Sobel 边缘 + 3×3 容差匹配的 F1，threshold 默认 28，返回 0..1 */
export function edgeF1(a: Uint8Array, b: Uint8Array, w: number, h: number, threshold?: number): number {
  if (w <= 0 || h <= 0) return 1;
  const t = normalizeThreshold(threshold);
  return edgeF1From(
    sobelEdges(toPlanar(a, w, h).luma, w, h, t),
    sobelEdges(toPlanar(b, w, h).luma, w, h, t),
    w, h,
  );
}

/**
 * 一次展平 + 合理复用给出全部四项指标：
 * RGBA → (luma, rgb) 各一遍，Sobel 两遍，SSIM / ΔE采样 / MAE / 边缘计数各一遍，总 O(w·h)。
 */
export function richCompare(
  a: Uint8Array, b: Uint8Array, w: number, h: number, opts: MetricOptions = {},
): RichMetrics {
  if (w <= 0 || h <= 0) return { ssim: 1, perceptualMAE: 0, edgeF1: 1, mae: 0 };
  const block = normalizeBlock(opts.blockSize);
  const threshold = normalizeThreshold(opts.edgeThreshold);
  const pa = toPlanar(a, w, h), pb = toPlanar(b, w, h);
  const ea = sobelEdges(pa.luma, w, h, threshold);
  const eb = sobelEdges(pb.luma, w, h, threshold);
  return {
    ssim: ssimFromLuma(pa.luma, pb.luma, w, h, block),
    perceptualMAE: perceptualFromRGB(pa.rgb, pb.rgb, w, h, SAMPLE_STEP),
    edgeF1: edgeF1From(ea, eb, w, h),
    mae: maeFromRGB(pa.rgb, pb.rgb),
  };
}
