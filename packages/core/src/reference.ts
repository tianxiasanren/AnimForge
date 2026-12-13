/**
 * P6 · 参考视频复刻闭环（Reference / Rotoscope）
 *
 * 能力属于内核而不是一次性脚本：
 *   - 视频探针：解析画布 / fps / 时长 / 音轨，供工程 1:1 对齐；
 *   - 逐帧 RGBA：任意时间码的确定性像素访问（复刻的最小单位）；
 *   - 场景切分与静音停顿：自动拆镜头表与节奏轨；
 *   - 音轨提取：把参考片连续配乐变成工程可挂载的音轨；
 *   - 色板量化 + 连通域轮廓矢量化：把参考帧转成可编辑的 path 几何关键帧；
 *   - 逐帧差异度量：量化「复刻到什么程度」，而不是靠肉眼说像不像。
 *
 * 所有几何与差异算法都是纯函数（Buffer/Uint8Array 进、结构化数据出），
 * ffmpeg 只负责解码与编码，不参与任何动画语义决策。
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import ffmpeg from '@ffmpeg-installer/ffmpeg';

const MB = 1024 * 1024;

/** 运行 ffmpeg 并取回文本输出（元数据 / 滤镜日志在 stderr） */
function ffText(args: string[], maxBuffer = 64 * MB): string {
  const r = spawnSync(ffmpeg.path, ['-hide_banner', ...args], { encoding: 'utf8', maxBuffer });
  if (r.error) throw new Error(`ffmpeg 启动失败: ${r.error.message}`);
  return `${r.stderr ?? ''}${r.stdout ?? ''}`;
}

/** 运行 ffmpeg 并取回二进制 stdout（rawvideo / PCM） */
function ffRaw(args: string[], maxBuffer = 128 * MB): Buffer {
  const r = spawnSync(ffmpeg.path, ['-hide_banner', ...args], { maxBuffer });
  if (r.error) throw new Error(`ffmpeg 启动失败: ${r.error.message}`);
  return Buffer.from(r.stdout ?? Buffer.alloc(0));
}

export interface VideoMeta {
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  frames: number;
  hasAudio: boolean;
  audioSampleRate?: number;
  videoCodec?: string;
  audioCodec?: string;
}

function timecodeToSec(s: string): number {
  const p = s.split(':').map(Number);
  if (p.length !== 3 || p.some(Number.isNaN)) return 0;
  return p[0] * 3600 + p[1] * 60 + p[2];
}

/** 解析视频元数据：只解码 1 帧，靠 ffmpeg 的 banner 拿 Duration / Stream 信息 */
export function probeVideo(videoPath: string): VideoMeta {
  const text = ffText(['-i', videoPath, '-frames:v', '1', '-f', 'null', '-']);
  const dur = /Duration:\s*(\d{2}:\d{2}:\d{2}\.\d+)/.exec(text);
  const durationSec = dur ? timecodeToSec(dur[1]) : 0;
  const vStream = /Stream #\d+:\d+.*?Video:\s*([\w\d]+).*?,\s*(\d{2,5})x(\d{2,5})/.exec(text);
  const fpsM = /,\s*(\d+(?:\.\d+)?)\s*fps/.exec(text) ?? /(\d+(?:\.\d+)?)\s*tbr/.exec(text);
  const aStream = /Stream #\d+:\d+.*?Audio:\s*([\w\d]+).*?,\s*(\d{3,6})\s*Hz/.exec(text);
  const width = vStream ? Number(vStream[2]) : 1280;
  const height = vStream ? Number(vStream[3]) : 720;
  const fps = fpsM ? Number(fpsM[1]) : 30;
  return {
    width, height, fps, durationSec,
    frames: Math.round(durationSec * fps),
    hasAudio: !!aStream,
    audioSampleRate: aStream ? Number(aStream[2]) : undefined,
    videoCodec: vStream?.[1], audioCodec: aStream?.[1],
  };
}

/** 任意时间码的确定性 RGBA 帧（降采样由 scale 参数控制，用于描摹计算） */
export function extractRGBA(
  videoPath: string, timeSec: number, width: number, height: number,
): { data: Uint8Array; width: number; height: number } {
  const buf = ffRaw([
    '-y', '-loglevel', 'error', '-ss', String(timeSec), '-i', videoPath,
    '-frames:v', '1', '-vf', `scale=${width}:${height}`,
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-',
  ], width * height * 4 + MB);
  if (buf.length !== width * height * 4) {
    throw new Error(`抽帧失败 @${timeSec}s：期望 ${width * height * 4} 字节，得到 ${buf.length}`);
  }
  return { data: new Uint8Array(buf), width, height };
}

/** 场景切分：ffmpeg scene filter 返回镜头起始时间码（秒） */
export function detectScenes(videoPath: string, threshold = 0.35): number[] {
  const text = ffText([
    '-i', videoPath, '-an',
    '-vf', `select='gt(scene,${threshold})',showinfo`,
    '-f', 'null', '-',
  ], 128 * MB);
  const out: number[] = [0];
  for (const m of text.matchAll(/pts_time:\s*(\d+(?:\.\d+)?)/g)) {
    const t = Number(m[1]);
    if (t > 0.05 && (out.length === 0 || t - out[out.length - 1] > 0.2)) out.push(Math.round(t * 1000) / 1000);
  }
  return out;
}

export interface SilenceWindow { start: number; end: number }

/** 停顿 / 定格窗口：silencedetect 实测，对应 hold 笑点与预备动作 */
export function detectSilence(videoPath: string, noiseDb = -32, minDuration = 0.25): SilenceWindow[] {
  const text = ffText([
    '-i', videoPath, '-vn',
    '-af', `silencedetect=noise=${noiseDb}dB:d=${minDuration}`,
    '-f', 'null', '-',
  ], 128 * MB);
  const starts = [...text.matchAll(/silence_start:\s*(\d+(?:\.\d+)?)/g)].map(m => Number(m[1]));
  const ends = [...text.matchAll(/silence_end:\s*(\d+(?:\.\d+)?)/g)].map(m => Number(m[1]));
  const out: SilenceWindow[] = [];
  for (let i = 0; i < starts.length; i++) {
    const end = ends.find(e => e > starts[i]) ?? starts[i] + minDuration;
    out.push({ start: Math.round(starts[i] * 1000) / 1000, end: Math.round(end * 1000) / 1000 });
  }
  return out;
}

/** 提取连续配乐为工程可挂载的 WAV（单声道，帧级对齐用） */
export function extractAudio(videoPath: string, outPath: string, sampleRate = 22050): string {
  mkdirSync(dirname(outPath), { recursive: true });
  ffText(['-y', '-loglevel', 'error', '-i', videoPath, '-vn', '-ac', '1', '-ar', String(sampleRate), '-c:a', 'pcm_s16le', outPath]);
  return outPath;
}

/** 把 raw RGBA 写成 PNG，供并排对照图 / 洋葱皮底图使用 */
export function encodePNG(rgba: Uint8Array, width: number, height: number, outPath: string): string {
  mkdirSync(dirname(outPath), { recursive: true });
  const r = spawnSync(ffmpeg.path, [
    '-hide_banner', '-y', '-loglevel', 'error',
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${width}x${height}`, '-i', 'pipe:0',
    '-frames:v', '1', outPath,
  ], { input: Buffer.from(rgba), maxBuffer: 16 * MB });
  if (r.error) throw new Error(`PNG 编码失败: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`PNG 编码失败: ${String(r.stderr ?? '').slice(-200)}`);
  return outPath;
}

/** ── 像素 → 矢量：色板量化 ───────────────────────────────────── */

export interface PaletteColor { hex: string; rgb: [number, number, number]; pixels: number }

const hex2 = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
const toHex = (r: number, g: number, b: number) => `#${hex2(r)}${hex2(g)}${hex2(b)}`.toUpperCase();

export interface PaletteOptions {
  maxColors?: number;
  /** 色板合并距离：小于该 RGB 欧氏距离的近色合并为一色，消除压缩噪点造成的近色交错条纹 */
  mergeDistance?: number;
}

/**
 * 颜色分桶 + 显著性选色 + 近色合并。
 * 不能只按像素数取 topN：背景会吃掉全部名额，角色的小面积固有色（白口鼻、棕毛、学士帽）
 * 会全部丢失。用 sqrt(面积) × 与已选色的最小色距 做贪心最远点采样，兼顾覆盖率与独特性。
 */
export function quantizePalette(
  rgba: Uint8Array, width: number, height: number, maxColors = 10, mergeDistance = 34,
): PaletteColor[] {
  const step = 20;
  const bins = new Map<number, { n: number; r: number; g: number; b: number }>();
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    if (rgba[o + 3] < 128) continue;
    const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
    const key = (Math.floor(r / step) << 9) | (Math.floor(g / step) << 4) | Math.floor(b / step);
    const e = bins.get(key);
    if (e) { e.n++; e.r += r; e.g += g; e.b += b; }
    else bins.set(key, { n: 1, r, g, b });
  }
  const centers = [...bins.values()].map(e => ({
    n: e.n, rgb: [Math.round(e.r / e.n), Math.round(e.g / e.n), Math.round(e.b / e.n)] as [number, number, number],
  }));
  if (!centers.length) return [];
  const dist = (a: [number, number, number], b: [number, number, number]) =>
    Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  // 贪心显著性选色
  const chosen: typeof centers = [centers.reduce((a, b) => (b.n > a.n ? b : a))];
  while (chosen.length < maxColors && chosen.length < centers.length) {
    let best = -1, score = -1;
    for (let i = 0; i < centers.length; i++) {
      const c = centers[i];
      if (chosen.includes(c)) continue;
      const sep = Math.min(...chosen.map(s => dist(s.rgb, c.rgb)));
      const s = Math.sqrt(c.n) * (sep + 1);
      if (s > score) { score = s; best = i; }
    }
    if (best < 0) break;
    chosen.push(centers[best]);
  }
  // 近色合并：按面积加权平均，避免压缩噪点被拆成多个近色层
  const merged: Array<{ n: number; r: number; g: number; b: number }> = [];
  for (const c of chosen.sort((a, b) => b.n - a.n)) {
    const [r, g, b] = c.rgb;
    const near = merged.find(m => {
      const mr = m.r / m.n, mg = m.g / m.n, mb = m.b / m.n;
      return Math.hypot(mr - r, mg - g, mb - b) < mergeDistance;
    });
    if (near) { near.n += c.n; near.r += r * c.n; near.g += g * c.n; near.b += b * c.n; }
    else merged.push({ n: c.n, r: r * c.n, g: g * c.n, b: b * c.n });
  }
  return merged.map(e => {
    const r = Math.round(e.r / e.n), g = Math.round(e.g / e.n), b = Math.round(e.b / e.n);
    return { rgb: [r, g, b], hex: toHex(r, g, b), pixels: e.n };
  });
}

export type PathPoint = { x: number; y: number; inX?: number; inY?: number; outX?: number; outY?: number };

export interface TracedRegion {
  color: string;
  points: PathPoint[];
  area: number;
  bbox: { minX: number; minY: number; maxX: number; maxY: number };
}

export interface TraceOptions {
  maxColors?: number;
  /** 近色合并距离（RGB 欧氏） */
  mergeDistance?: number;
  /** 标注降噪的 4 邻域多数滤波次数 */
  smoothPasses?: number;
  /** 轮廓阶梯平滑次数（像素轮廓 → 圆润曲线） */
  outlineSmooth?: number;
  /** 连通域最小面积（像素），默认按画面比例自适应 */
  minArea?: number;
  /** RDP 抽稀容差（像素） */
  epsilon?: number;
  /** Catmull-Rom 控制柄强度，0 表示折线 */
  smooth?: number;
  /** 输出坐标缩放（描摹分辨率 → 工程画布） */
  scaleX?: number;
  scaleY?: number;
  /** 排除的色板色（如背景色） */
  exclude?: string[];
}

/** 最近调色板色标注 + 多次 4 邻域多数滤波降噪（消除单像素色斑） */
export function labelImage(rgba: Uint8Array, width: number, height: number, palette: PaletteColor[], smoothPasses = 2): Int16Array {
  const n = width * height;
  const labels = new Int16Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    if (rgba[o + 3] < 128) continue;
    const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
    let best = 0, bd = Infinity;
    for (let c = 0; c < palette.length; c++) {
      const [pr, pg, pb] = palette[c].rgb;
      const d = (r - pr) ** 2 + (g - pg) ** 2 + (b - pb) ** 2;
      if (d < bd) { bd = d; best = c; }
    }
    labels[i] = best;
  }
  let filtered = new Int16Array(labels);
  for (let pass = 0; pass < smoothPasses; pass++) {
    const src = filtered;
    const next = new Int16Array(src);
    for (let y = 1; y < height - 1; y++) for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const votes = new Map<number, number>();
      for (const j of [i - width, i + width, i - 1, i + 1, i]) {
        const v = src[j];
        votes.set(v, (votes.get(v) ?? 0) + (j === i ? 2 : 1));
      }
      let best = src[i], bn = -1;
      for (const [v, c] of votes) if (c > bn) { bn = c; best = v; }
      next[i] = best;
    }
    filtered = next;
  }
  return filtered;
}

/** 连通域 BFS，返回每个域的像素索引数组（按面积降序） */
export function connectedDomains(labels: Int16Array, width: number, height: number, minArea: number): number[][] {
  const n = width * height;
  const seen = new Uint8Array(n);
  const queue = new Int32Array(n);
  const domains: number[][] = [];
  for (let s = 0; s < n; s++) {
    if (seen[s] || labels[s] < 0) continue;
    const color = labels[s];
    let head = 0, tail = 0;
    queue[tail++] = s; seen[s] = 1;
    const cells: number[] = [];
    while (head < tail) {
      const i = queue[head++];
      cells.push(i);
      const x = i % width, y = (i / width) | 0;
      const nb = [
        x > 0 ? i - 1 : -1, x < width - 1 ? i + 1 : -1,
        y > 0 ? i - width : -1, y < height - 1 ? i + width : -1,
      ];
      for (const j of nb) if (j >= 0 && !seen[j] && labels[j] === color) { seen[j] = 1; queue[tail++] = j; }
    }
    if (cells.length >= minArea) domains.push(cells);
  }
  return domains.sort((a, b) => b.length - a.length);
}

/**
 * 由域像素生成闭合轮廓：收集前景像素的四条外边（有向），串成环，取面积最大环。
 * 比 Moore 邻域追踪更稳，能处理凹形且自然产生多个环（孔洞取外环）。
 */
export function domainOutline(cells: number[], width: number, height: number): Array<[number, number]> {
  const inside = new Set(cells);
  const edges = new Map<number, Array<[number, number]>>(); // 起点 key -> 终点列表
  const key = (x: number, y: number) => y * (width + 1) + x;
  const add = (x0: number, y0: number, x1: number, y1: number) => {
    const k = key(x0, y0);
    const arr = edges.get(k) ?? [];
    arr.push([x1, y1]);
    edges.set(k, arr);
  };
  for (const i of cells) {
    const x = i % width, y = (i / width) | 0;
    if (!inside.has(y > 0 ? i - width : -1)) add(x, y, x + 1, y);                 // 上
    if (!inside.has(x < width - 1 ? i + 1 : -1)) add(x + 1, y, x + 1, y + 1);     // 右
    if (!inside.has(y < height - 1 ? i + width : -1)) add(x + 1, y + 1, x, y + 1); // 下
    if (!inside.has(x > 0 ? i - 1 : -1)) add(x, y + 1, x, y);                     // 左
  }
  const used = new Set<string>();
  const ekey = (x0: number, y0: number, x1: number, y1: number) => `${x0},${y0}>${x1},${y1}`;
  const rings: Array<Array<[number, number]>> = [];
  for (const [k, targets] of edges) {
    const sx = k % (width + 1), sy = (k / (width + 1)) | 0;
    for (const [tx, ty] of targets) {
      if (used.has(ekey(sx, sy, tx, ty))) continue;
      const ring: Array<[number, number]> = [];
      let cx = sx, cy = sy, nx = tx, ny = ty;
      let guard = 0;
      while (guard++ < width * height * 4) {
        used.add(ekey(cx, cy, nx, ny));
        ring.push([cx, cy]);
        const next = (edges.get(key(nx, ny)) ?? []).find(([ax, ay]) => !used.has(ekey(nx, ny, ax, ay)));
        if (!next || (nx === sx && ny === sy)) break;
        cx = nx; cy = ny; nx = next[0]; ny = next[1];
      }
      if (ring.length >= 8) rings.push(ring);
    }
  }
  if (!rings.length) return [];
  const area = (r: Array<[number, number]>) => {
    let a = 0;
    for (let i = 0; i < r.length; i++) {
      const [x0, y0] = r[i], [x1, y1] = r[(i + 1) % r.length];
      a += x0 * y1 - x1 * y0;
    }
    return Math.abs(a) / 2;
  };
  return rings.sort((a, b) => area(b) - area(a))[0];
}

/** 闭合环的加权移动平均：把像素阶梯压成圆润轮廓，再做 RDP 不会丢失大形 */
export function smoothRing(ring: Array<[number, number]>, passes: number): Array<[number, number]> {
  let pts = ring;
  for (let p = 0; p < passes; p++) {
    const n = pts.length;
    pts = pts.map((cur, i) => {
      const a = pts[(i - 1 + n) % n], b = pts[(i + 1) % n];
      return [
        (a[0] + 2 * cur[0] + b[0]) / 4,
        (a[1] + 2 * cur[1] + b[1]) / 4,
      ] as [number, number];
    });
  }
  return pts;
}

export function rdp(points: Array<[number, number]>, eps: number): Array<[number, number]> {
  if (points.length < 4) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = 1; keep[points.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, points.length - 1]];
  const dist = (p: [number, number], a: [number, number], b: [number, number]) => {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    if (len2 === 0) return Math.hypot(p[0] - a[0], p[1] - a[1]);
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
    return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
  };
  while (stack.length) {
    const [lo, hi] = stack.pop()!;
    let far = -1, idx = -1;
    for (let i = lo + 1; i < hi; i++) {
      const d = dist(points[i], points[lo], points[hi]);
      if (d > far) { far = d; idx = i; }
    }
    if (far > eps && idx > 0) {
      keep[idx] = 1;
      stack.push([lo, idx], [idx, hi]);
    }
  }
  return points.filter((_, i) => keep[i] === 1);
}

/** 闭合折线 → Catmull-Rom 控制柄（与角色造型共用同一套平滑语义） */
export function smoothClosed(points: PathPoint[], factor: number): PathPoint[] {
  const n = points.length;
  if (n < 3 || factor <= 0) return points;
  return points.map((p, i) => {
    const prev = points[(i - 1 + n) % n], next = points[(i + 1) % n];
    const dx = (next.x - prev.x) * factor, dy = (next.y - prev.y) * factor;
    return { x: p.x, y: p.y, outX: dx, outY: dy, inX: -dx, inY: -dy };
  });
}

/**
 * 参考帧 → 可编辑矢量色块。输出坐标已按 scaleX/scaleY 映射到工程画布。
 * 这是「复刻」的最小闭环：像素不再是不可编辑的位图，而是 path 几何关键帧。
 */
export function traceFrame(
  rgba: Uint8Array, width: number, height: number, opts: TraceOptions = {},
): { palette: PaletteColor[]; regions: TracedRegion[] } {
  const maxColors = opts.maxColors ?? 10;
  const palette = quantizePalette(rgba, width, height, maxColors, opts.mergeDistance ?? 34);
  if (!palette.length) return { palette, regions: [] };
  const labels = labelImage(rgba, width, height, palette, opts.smoothPasses ?? 2);
  const minArea = opts.minArea ?? Math.max(16, Math.round(width * height * 0.0003));
  const domains = connectedDomains(labels, width, height, minArea);
  const exclude = new Set((opts.exclude ?? []).map(c => c.toUpperCase()));
  const sx = opts.scaleX ?? 1, sy = opts.scaleY ?? 1;
  const eps = opts.epsilon ?? 1.8;
  const smooth = opts.smooth ?? 0.17;
  const outlinePasses = opts.outlineSmooth ?? 2;
  const regions: TracedRegion[] = [];
  for (const cells of domains) {
    const color = palette[labels[cells[0]]]?.hex ?? '#000000';
    if (exclude.has(color)) continue;
    const ring = domainOutline(cells, width, height);
    if (ring.length < 8) continue;
    const reduced = rdp(smoothRing(ring, outlinePasses), eps);
    if (reduced.length < 4) continue;
    const pts: PathPoint[] = reduced.map(([x, y]) => ({ x: x * sx, y: y * sy }));
    const points = smoothClosed(pts, smooth);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of pts) { minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y); }
    regions.push({ color, points, area: cells.length * sx * sy, bbox: { minX, minY, maxX, maxY } });
  }
  return { palette, regions };
}

/** ── 逐帧量化对照 ────────────────────────────────────────────── */

export interface CompareResult {
  width: number;
  height: number;
  /** 平均绝对误差（0–255，越小越像） */
  mae: number;
  rmse: number;
  /** 逐像素色差小于阈值的比例（0–1） */
  matchRatio: number;
  /** 分块（16×16）差异，用于定位哪里没复刻到 */
  worstBlocks: Array<{ x: number; y: number; mae: number }>;
}

export function compareFrames(
  a: Uint8Array, b: Uint8Array, width: number, height: number, threshold = 48,
): CompareResult {
  const n = width * height;
  let sum = 0, sq = 0, match = 0;
  const block = 16;
  const bw = Math.ceil(width / block), bh = Math.ceil(height / block);
  const bsum = new Float64Array(bw * bh), bcnt = new Uint32Array(bw * bh);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const d = (Math.abs(a[o] - b[o]) + Math.abs(a[o + 1] - b[o + 1]) + Math.abs(a[o + 2] - b[o + 2])) / 3;
    sum += d; sq += d * d;
    if (d < threshold) match++;
    const x = i % width, y = (i / width) | 0;
    const bi = ((y / block) | 0) * bw + ((x / block) | 0);
    bsum[bi] += d; bcnt[bi]++;
  }
  const blocks = [...bsum].map((s, i) => ({ x: (i % bw) * block, y: ((i / bw) | 0) * block, mae: s / Math.max(1, bcnt[i]) }));
  return {
    width, height,
    mae: sum / n, rmse: Math.sqrt(sq / n), matchRatio: match / n,
    worstBlocks: blocks.sort((p, q) => q.mae - p.mae).slice(0, 8),
  };
}

/** 盒式降采样：把工程画布 RGBA 缩到描摹分辨率，便于与参考帧逐像素比对 */
export function downsampleRGBA(src: Uint8Array, sw: number, sh: number, dw: number, dh: number): Uint8Array {
  const out = new Uint8Array(dw * dh * 4);
  const bx = sw / dw, by = sh / dh;
  for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) {
    const x0 = Math.floor(x * bx), x1 = Math.max(x0 + 1, Math.floor((x + 1) * bx));
    const y0 = Math.floor(y * by), y1 = Math.max(y0 + 1, Math.floor((y + 1) * by));
    let r = 0, g = 0, b = 0, a = 0, n = 0;
    for (let sy = y0; sy < y1 && sy < sh; sy++) for (let sx = x0; sx < x1 && sx < sw; sx++) {
      const o = (sy * sw + sx) * 4;
      r += src[o]; g += src[o + 1]; b += src[o + 2]; a += src[o + 3]; n++;
    }
    const o = (y * dw + x) * 4;
    out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = a / n;
  }
  return out;
}

/** 参考帧与工程帧横向拼接（raw RGBA），用于逐格并排对照表 */
export function sideBySide(
  a: Uint8Array, b: Uint8Array, width: number, height: number,
): Uint8Array {
  const out = new Uint8Array(width * 2 * height * 4);
  for (let y = 0; y < height; y++) {
    const src = y * width * 4, dst = y * width * 2 * 4;
    out.set(a.subarray(src, src + width * 4), dst);
    out.set(b.subarray(src, src + width * 4), dst + width * 4);
  }
  return out;
}

/** 洋葱皮：把参考帧按 alpha 混合成底图，便于逐帧描摹 */
export function onionSkin(rgba: Uint8Array, alpha: number): Uint8Array {
  const out = new Uint8Array(rgba.length);
  out.set(rgba);
  for (let i = 3; i < out.length; i += 4) out[i] = Math.round(out[i] * Math.max(0, Math.min(1, alpha)));
  return out;
}

/** 时间码 ↔ 帧号换算（复刻工程按参考片 fps 对齐后使用） */
export const secToFrame = (sec: number, fps: number): number => Math.round(sec * fps);
export const frameToSec = (frame: number, fps: number): number => frame / fps;
