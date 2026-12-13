/**
 * P7 · 缺口 5：SVG / 精灵图 / GIF 互导（内核能力，非一次性脚本）
 *
 * - toSVG：把内核的 PathPoint 矢量形状导出为可编辑 SVG path；
 * - spriteSheet：把逐帧位图排成同尺寸精灵图集并给出 cell 坐标表；
 * - gifPlan / encodeGIF：时间轴 → GIF89a 帧序列，含真实全局色板量化与标准 LZW 压缩。
 *
 * 控制柄语义与 reference.ts 的 smoothClosed 一致：inX/inY、outX/outY 是
 * **相对该锚点的偏移量**（smoothClosed 写入 outX=dx、inX=-dx），
 * 因此导出 SVG 三次贝塞尔时控制点要加上锚点坐标。
 *
 * 只依赖 node:fs / node:path 与 reference.ts 的类型，不调用 ffmpeg：
 * GIF 全程由内核自己编码，保证无外部工具也能产出标准解码器可读的文件。
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { PathPoint } from './reference.js';

/** ── SVG 导出 ─────────────────────────────────────────────────── */

export interface VectorShape {
  points: PathPoint[];
  fill: string;
  stroke?: string;
  strokeWidth?: number;
}

/** XML 属性值转义：& < > " ' 全部处理，防止颜色 / 名称里带特殊字符破坏文档 */
const escapeAttr = (s: string): string => String(s)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&apos;');

/** 数字紧凑化：去掉浮点尾噪，非有限数退化为 0，避免 d 属性出现 NaN */
const fmt = (v: number): string => String(Math.round((Number.isFinite(v) ? v : 0) * 1000) / 1000);

/** 单个闭合形状 → path 的 d 串；相邻锚点都有控制柄时用 C，否则退化成 L */
function pathData(points: PathPoint[]): string {
  if (!points.length) return 'M 0 0 Z';
  const parts: string[] = [`M ${fmt(points[0].x)} ${fmt(points[0].y)}`];
  const n = points.length;
  for (let i = 0; i < n; i++) {
    const p = points[i];
    const q = points[(i + 1) % n];
    const hasCubic =
      typeof p.outX === 'number' && typeof p.outY === 'number' &&
      typeof q.inX === 'number' && typeof q.inY === 'number';
    if (hasCubic) {
      // 控制柄是相对锚点的偏移：c1 = p + out，c2 = q + in
      parts.push(
        `C ${fmt(p.x + p.outX!)} ${fmt(p.y + p.outY!)} ` +
        `${fmt(q.x + q.inX!)} ${fmt(q.y + q.inY!)} ` +
        `${fmt(q.x)} ${fmt(q.y)}`,
      );
    } else {
      parts.push(`L ${fmt(q.x)} ${fmt(q.y)}`);
    }
  }
  parts.push('Z');
  return parts.join(' ');
}

/** 矢量形状数组 → 完整 SVG 文档字符串 */
export function toSVG(shapes: VectorShape[], width: number, height: number, background?: string): string {
  const w = fmt(width), h = fmt(height);
  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`,
  ];
  if (background !== undefined && background !== '') {
    lines.push(`  <rect x="0" y="0" width="${w}" height="${h}" fill="${escapeAttr(background)}"/>`);
  }
  for (const s of shapes) {
    let tag = `  <path d="${pathData(s.points)}" fill="${escapeAttr(s.fill)}"`;
    if (s.stroke !== undefined) {
      tag += ` stroke="${escapeAttr(s.stroke)}"`;
      tag += ` stroke-width="${fmt(s.strokeWidth ?? 1)}"`;
    } else if (s.strokeWidth !== undefined) {
      tag += ` stroke-width="${fmt(s.strokeWidth)}"`;
    }
    lines.push(`${tag}/>`);
  }
  lines.push('</svg>');
  return lines.join('\n');
}

/** ── 精灵图集布局 ─────────────────────────────────────────────── */

export interface SpriteCell {
  frame: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 按 columns 列、行优先排布；所有 cell 同尺寸（取首帧尺寸），padding 同时作为外边距与间距 */
export function spriteSheet(
  frames: Array<{ frame: number; width: number; height: number }>,
  opts?: { columns?: number; padding?: number },
): { width: number; height: number; columns: number; rows: number; cells: SpriteCell[] } {
  if (!frames.length) return { width: 0, height: 0, columns: 0, rows: 0, cells: [] };
  const padding = Math.max(0, Math.floor(opts?.padding ?? 0));
  const columns = Math.max(1, Math.floor(opts?.columns ?? Math.ceil(Math.sqrt(frames.length))));
  const cw = Math.max(0, Math.round(frames[0].width));
  const ch = Math.max(0, Math.round(frames[0].height));
  const rows = Math.ceil(frames.length / columns);
  const cells: SpriteCell[] = frames.map((f, i) => ({
    frame: f.frame,
    x: padding + (i % columns) * (cw + padding),
    y: padding + Math.floor(i / columns) * (ch + padding),
    width: cw,
    height: ch,
  }));
  return {
    width: columns * cw + (columns + 1) * padding,
    height: rows * ch + (rows + 1) * padding,
    columns,
    rows,
    cells,
  };
}

/** ── GIF 时间轴计划 ───────────────────────────────────────────── */

export interface GifPlan {
  frames: number[];
  delayMs: number;
  loop: number;
}

/** [from, from+step, ... <= to]，delayMs = round(1000/fps/step)，loop=0 表示无限循环 */
export function gifPlan(fps: number, from: number, to: number, step = 1): GifPlan {
  if (!(fps > 0)) throw new Error('gifPlan: fps 必须为正数');
  if (!(step > 0)) throw new Error('gifPlan: step 必须为正数');
  const frames: number[] = [];
  // 用 k*step 递推而非反复累加，避免浮点误差累积导致边界帧被吞掉
  for (let k = 0; from + k * step <= to + 1e-9 && frames.length < 100000; k++) {
    frames.push(Math.round((from + k * step) * 1e6) / 1e6);
  }
  return { frames, delayMs: Math.round(1000 / fps / step), loop: 0 };
}

/** ── GIF89a 编码器 ────────────────────────────────────────────── */

/** 顺序写字节的小工具；GIF 所有多字节整数都是 little-endian */
class ByteWriter {
  private readonly buf: number[] = [];
  u8(v: number): this { this.buf.push(v & 0xff); return this; }
  u16(v: number): this { this.buf.push(v & 0xff, (v >>> 8) & 0xff); return this; }
  raw(v: ArrayLike<number>): this { for (let i = 0; i < v.length; i++) this.buf.push(v[i] & 0xff); return this; }
  ascii(s: string): this { for (let i = 0; i < s.length; i++) this.buf.push(s.charCodeAt(i) & 0xff); return this; }
  bytes(): Uint8Array { return Uint8Array.from(this.buf); }
}

/** 一个色桶：该 RGB 区间的像素数与均值色（频次统计的结果） */
interface ColorBin { r: number; g: number; b: number; n: number }
interface ColorBox { entries: ColorBin[]; n: number }

const channel = (e: ColorBin, ch: number): number => ch === 0 ? e.r : ch === 1 ? e.g : e.b;

/** 找跨度最大的通道，作为中位切分的切分轴 */
function widestChannel(box: ColorBox): { ch: number; range: number } {
  let ch = 0, range = -1;
  for (let c = 0; c < 3; c++) {
    let lo = Infinity, hi = -Infinity;
    for (const e of box.entries) {
      const v = channel(e, c);
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (hi - lo > range) { range = hi - lo; ch = c; }
  }
  return { ch, range };
}

/**
 * 全局 256 色板：5bit 分桶频次统计 → 按加权中位切分把近色合并 / 切分到 ≤256 簇 →
 * 每簇取面积加权均值色 → 不足 256 色用已有色循环补齐（重复色不影响最近色映射，
 * 因为最近色搜索严格取更小距离、并列时保留先出现的真实色）。
 */
function buildPalette(frames: Uint8Array[], width: number, height: number): Array<[number, number, number]> {
  const BINS = 32 * 32 * 32;
  const cnt = new Int32Array(BINS);
  const sr = new Float64Array(BINS), sg = new Float64Array(BINS), sb = new Float64Array(BINS);
  const nPix = width * height;
  for (const frame of frames) {
    for (let i = 0; i < nPix; i++) {
      const o = i * 4;
      if (frame[o + 3] < 128) continue; // 透明像素不参与色板统计
      const r = frame[o], g = frame[o + 1], b = frame[o + 2];
      const k = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      cnt[k]++; sr[k] += r; sg[k] += g; sb[k] += b;
    }
  }
  const entries: ColorBin[] = [];
  let total = 0;
  for (let k = 0; k < BINS; k++) {
    if (!cnt[k]) continue;
    entries.push({ r: sr[k] / cnt[k], g: sg[k] / cnt[k], b: sb[k] / cnt[k], n: cnt[k] });
    total += cnt[k];
  }
  let boxes: ColorBox[] = entries.length ? [{ entries, n: total }] : [];
  // 中位切分：优先切「跨度 × sqrt(面积)」最大的盒子，兼顾大背景与小面积固有色
  while (boxes.length < 256) {
    let pick = -1, score = -1, axis = 0;
    for (let i = 0; i < boxes.length; i++) {
      const { ch, range } = widestChannel(boxes[i]);
      const s = range * Math.sqrt(boxes[i].n);
      if (range > 0 && s > score) { score = s; pick = i; axis = ch; }
    }
    if (pick < 0) break; // 已无可切分的盒子
    const box = boxes[pick];
    const sorted = box.entries.slice().sort((a, b) => channel(a, axis) - channel(b, axis));
    const half = box.n / 2;
    let cut = 0, cum = 0;
    for (; cut < sorted.length - 1; cut++) {
      cum += sorted[cut].n;
      if (cum >= half) { cut++; break; }
    }
    cut = Math.max(1, Math.min(sorted.length - 1, cut));
    const a = sorted.slice(0, cut), b = sorted.slice(cut);
    const sum = (list: ColorBin[]) => list.reduce((s, e) => s + e.n, 0);
    boxes.splice(pick, 1, { entries: a, n: sum(a) }, { entries: b, n: sum(b) });
  }
  const palette: Array<[number, number, number]> = boxes.map(box => {
    let r = 0, g = 0, b = 0, n = 0;
    for (const e of box.entries) { r += e.r * e.n; g += e.g * e.n; b += e.b * e.n; n += e.n; }
    return [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
  });
  // 保持中位切分产生的簇顺序：索引 0 为全色域主簇，透明像素也映射到索引 0
  const base = palette.length ? palette.slice() : [[0, 0, 0] as [number, number, number]];
  while (palette.length < 256) palette.push(base[palette.length % base.length]);
  return palette.slice(0, 256);
}

/** RGBA → 色板索引；最近色（RGB 欧氏距离平方），同色缓存避免逐像素 256 次比较 */
function mapIndices(
  rgba: Uint8Array, width: number, height: number,
  palette: Array<[number, number, number]>, cache: Map<number, number>,
): Uint8Array {
  const n = width * height;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    if (rgba[o + 3] < 128) { out[i] = 0; continue; }
    const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
    const key = (r << 16) | (g << 8) | b;
    let idx = cache.get(key);
    if (idx === undefined) {
      idx = 0;
      let best = Infinity;
      for (let c = 0; c < palette.length; c++) {
        const p = palette[c];
        const d = (r - p[0]) ** 2 + (g - p[1]) ** 2 + (b - p[2]) ** 2;
        if (d < best) { best = d; idx = c; if (d === 0) break; }
      }
      cache.set(key, idx);
    }
    out[i] = idx;
  }
  return out;
}

/**
 * 标准 GIF LZW：clear/end 码、字典增长、码长 9→12 位上限、字典满时发 clear 重置。
 * 采用 Acme/GIFEncoder 的成熟时序：先按当前码长输出 prefix，再添加字典项，
 * 之后若下一可用码超过当前码长上限再增码长（与解码器同步）。
 * 比特按 LSB-first 打包，末字节补 0。
 */
function lzwEncode(indices: Uint8Array, minCodeSize: number): Uint8Array {
  const clear = 1 << minCodeSize;
  const end = clear + 1;
  let nBits = minCodeSize + 1;
  let maxCode = (1 << nBits) - 1;
  let freeEnt = clear + 2;
  // key = prefix * 256 + 像素（prefix ≤ 4095，像素 ≤ 255，键 ≤ 1048575）
  let dict = new Map<number, number>();
  const out: number[] = [];
  let acc = 0, bits = 0;
  const write = (code: number, size: number): void => {
    acc |= code << bits;
    bits += size;
    while (bits >= 8) { out.push(acc & 0xff); acc >>>= 8; bits -= 8; }
  };
  write(clear, nBits);
  if (indices.length) {
    let ent: number = indices[0];
    for (let i = 1; i < indices.length; i++) {
      const c = indices[i];
      const key = ent * 256 + c;
      const found = dict.get(key);
      if (found !== undefined) { ent = found; continue; }
      // 时序关键：先按当前码长输出 prefix，再登记新字典项，最后判断码长增长。
      // 解码器的字典比编码器滞后一项，若先登记再输出会让码长提前一个码增加，
      // 标准解码器（ffmpeg）会报 LZW decode failed。
      write(ent, nBits);
      ent = c;
      if (freeEnt < 4096) {
        dict.set(key, freeEnt++);
      } else {
        write(clear, nBits);
        dict = new Map<number, number>();
        freeEnt = clear + 2;
        nBits = minCodeSize + 1;
        maxCode = (1 << nBits) - 1;
      }
      // freeEnt 是「下一个可用码」，比解码器已登记的字典领先一项；
      // 因此要用 freeEnt-1 与当前码长上限比较（等价于 freeEnt > maxCode+1），
      // 否则会在 9→10 位边界提前一个码增码长。
      if (freeEnt - 1 > maxCode) {
        nBits++;
        maxCode = nBits === 12 ? 4096 : (1 << nBits) - 1;
      }
    }
    write(ent, nBits);
  }
  write(end, nBits);
  if (bits > 0) out.push(acc & 0xff);
  return Uint8Array.from(out);
}

/** 图像数据分块：每块 ≤255 字节，前置长度字节，0x00 结束 */
function writeSubBlocks(w: ByteWriter, data: Uint8Array): void {
  let off = 0;
  while (off < data.length) {
    const n = Math.min(255, data.length - off);
    w.u8(n).raw(data.subarray(off, off + n));
    off += n;
  }
  w.u8(0);
}

/**
 * 真正的 GIF89a 编码：头部 + 逻辑屏幕描述符 + 256 色全局色表 +
 * Netscape 循环扩展 + 每帧（GCE / 图像描述符 / LZW 分块数据）+ 尾部 0x3B。
 * RGBA 一律视为不透明，alpha<128 映射为索引 0（不启用透明标志）。
 * 返回 outPath。
 */
export function encodeGIF(
  frames: Uint8Array[], width: number, height: number, delayMs: number, outPath: string,
): string {
  const w = Math.max(1, Math.min(65535, Math.round(width)));
  const h = Math.max(1, Math.min(65535, Math.round(height)));
  const need = w * h * 4;
  for (let i = 0; i < frames.length; i++) {
    if (frames[i].length < need) {
      throw new Error(`encodeGIF: 第 ${i} 帧数据不足，期望 ${need} 字节，得到 ${frames[i].length}`);
    }
  }
  const palette = buildPalette(frames, w, h);
  const cache = new Map<number, number>();
  const delay = Math.max(0, Math.min(65535, Math.round(delayMs / 10))); // GIF 延迟单位为 10ms
  const out = new ByteWriter();
  out.ascii('GIF89a');
  out.u16(w).u16(h);
  // 0x80 全局色表标志 | 0x70 颜色分辨率(7) | 0x07 色表大小字段（2^8-1=255，即 256 色）
  out.u8(0xf7).u8(0).u8(0); // 背景色索引 0、像素宽高比 0
  for (const [r, g, b] of palette) out.u8(r).u8(g).u8(b);
  // Netscape 2.0 应用扩展：循环次数 0 = 无限循环
  out.u8(0x21).u8(0xff).u8(0x0b).ascii('NETSCAPE2.0');
  out.u8(0x03).u8(0x01).u16(0).u8(0x00);
  for (const frame of frames) {
    const indices = mapIndices(frame, w, h, palette, cache);
    // 图形控制扩展：不启用透明标志，disposal=0，透明色索引字段填 0
    out.u8(0x21).u8(0xf9).u8(0x04).u8(0x00).u16(delay).u8(0x00).u8(0x00);
    // 图像描述符：全画布、无局部色表、非隔行
    out.u8(0x2c).u16(0).u16(0).u16(w).u16(h).u8(0x00);
    out.u8(8); // LZW 最小码长（256 色全局色表）
    writeSubBlocks(out, lzwEncode(indices, 8));
  }
  out.u8(0x3b);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, out.bytes());
  return outPath;
}
