/**
 * P8 · 跨帧色板时间稳定（Palette Temporal Stability）
 *
 * 逐帧复刻时，`quantizePalette` 对每一帧独立选色：压缩噪点、光照微变、
 * 显著性选色的并列打分会让色板在相邻帧之间「跳变」——同一个角色固有色
 * 在第 10 帧是 #A 色板第 3 项，第 11 帧变成第 5 项，甚至被噪色挤出色板。
 * 描摹标注按色板下标取色，于是几何没动、颜色却在闪。
 *
 * 本模块把「时间」引入选色：
 *   - paletteDrift      用最优指派（小规模匈牙利）量化两帧色板的漂移量；
 *   - stabilizePalette  汇总全片候选色做时间维聚类，锁定一组全局主色，
 *                       并给出每帧色板 → 全局色板的确定性下标映射；
 *   - remapFramePalette 容差内一对一锁定、容差外兜底最近色；
 *   - smoothColorTrack  对单色随帧的 rgb 轨迹做中位/均值混合平滑，压掉单帧色偏。
 *
 * 全部为纯函数：不修改入参，不依赖 ffmpeg / MCP / Skia，也不读写工程状态。
 */

import type { PaletteColor } from './reference.js';

type RGB = [number, number, number];

export interface TemporalOptions {
  /** 全局锁定主色数，默认 8 */
  lockColors?: number;
  /** 色差容差（RGB 欧氏），默认 24；同时用于时间聚类的近色合并与逐帧重映射 */
  driftTolerance?: number;
  /** 时间平滑窗口（帧），默认 3；用于聚类中心的轨迹平滑 */
  window?: number;
}

const hex2 = (v: number): string => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
const toHex = (r: number, g: number, b: number): string => `#${hex2(r)}${hex2(g)}${hex2(b)}`.toUpperCase();

/** RGB 欧氏距离（0 ~ √3·255 ≈ 441.67） */
const rgbDist = (a: RGB, b: RGB): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** 未匹配惩罚取色空间最大距离：一个「凭空出现 / 消失」的色等价于最差的可能匹配 */
const UNMATCHED_PENALTY: number = Math.hypot(255, 255, 255);

/** 匈牙利算法规模上限；超出后退化为贪心最近色（色板通常 ≤ 32 色） */
const HUNGARIAN_LIMIT = 64;

const clampInt = (v: number | undefined, fallback: number, lo: number, hi: number): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : fallback;
  return Math.max(lo, Math.min(hi, n));
};

const clampNum = (v: number | undefined, fallback: number, lo: number): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  return Math.max(lo, n);
};

/** 防御式取色：非法 / 缺省 rgb 一律退化为黑色，不让脏数据把算法带成 NaN */
const rgbOf = (c: PaletteColor | undefined): RGB => {
  const v = c?.rgb;
  const ch = (x: number | undefined): number =>
    typeof x === 'number' && Number.isFinite(x) ? Math.max(0, Math.min(255, x)) : 0;
  return [ch(v?.[0]), ch(v?.[1]), ch(v?.[2])];
};

/** RGB 字典序，仅用于并列时保证结果确定（纯函数不应依赖对象插入顺序的偶然性） */
const cmpRgb = (a: RGB, b: RGB): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/**
 * 方阵最小权完美匹配（Kuhn–Munkres / 匈牙利，O(k³)）。
 * 返回最小总代价；p[j] 记录第 j 列匹配的行（1-indexed 势数组实现）。
 */
function hungarian(cost: number[][]): number {
  const n = cost.length;
  if (n === 0) return 0;
  const u = new Float64Array(n + 1);
  const v = new Float64Array(n + 1);
  const p = new Int32Array(n + 1);
  const way = new Int32Array(n + 1);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(n + 1).fill(Infinity);
    const used = new Uint8Array(n + 1);
    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = Infinity, j1 = 0;
      const row = cost[i0 - 1] ?? [];
      for (let j = 1; j <= n; j++) {
        if (used[j]) continue;
        const cur = (row[j - 1] ?? UNMATCHED_PENALTY) - u[i0] - v[j];
        if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
        if (minv[j] < delta) { delta = minv[j]; j1 = j; }
      }
      if (j1 === 0) break; // 防御：全为 Inf 时不应发生（代价矩阵有限）
      for (let j = 0; j <= n; j++) {
        if (used[j]) { u[p[j]] += delta; v[j] -= delta; }
        else minv[j] -= delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }
  let sum = 0;
  for (let j = 1; j <= n; j++) sum += cost[p[j] - 1]?.[j - 1] ?? UNMATCHED_PENALTY;
  return sum;
}

/**
 * 两色板之间的最优匹配后的平均色差 + 未匹配惩罚。
 *
 * 做法：补 Dummy 行/列成 k=max(|a|,|b|) 方阵，真实色对代价为 RGB 欧氏距离，
 * 任何涉及 Dummy 的匹配代价为 UNMATCHED_PENALTY；求最小权完美匹配后除以 k，
 * 即 (Σ匹配色差 + 未匹配槽位数×惩罚) / k。因此结果与色板排列顺序无关、
 * 对 a/b 对称；两色板完全一致时返回 0，一方为空时返回 UNMATCHED_PENALTY。
 * k > HUNGARIAN_LIMIT 时改用「按色距升序的贪心最近色一对一匹配」，语义一致。
 */
export function paletteDrift(a: PaletteColor[], b: PaletteColor[]): number {
  const left = a ?? [];
  const right = b ?? [];
  const n = left.length, m = right.length;
  const k = Math.max(n, m);
  if (k === 0) return 0;

  if (k > HUNGARIAN_LIMIT) {
    const pairs: Array<{ i: number; j: number; d: number }> = [];
    for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) {
      pairs.push({ i, j, d: rgbDist(rgbOf(left[i]), rgbOf(right[j])) });
    }
    pairs.sort((x, y) => x.d - y.d || x.i - y.i || x.j - y.j);
    const usedA = new Uint8Array(n), usedB = new Uint8Array(m);
    let sum = 0, matched = 0;
    for (const p of pairs) {
      if (usedA[p.i] || usedB[p.j]) continue;
      usedA[p.i] = 1; usedB[p.j] = 1; sum += p.d; matched++;
    }
    return (sum + (k - matched) * UNMATCHED_PENALTY) / k;
  }

  const cost: number[][] = [];
  for (let i = 0; i < k; i++) {
    const row = new Array<number>(k);
    for (let j = 0; j < k; j++) {
      row[j] = i < n && j < m
        ? rgbDist(rgbOf(left[i]), rgbOf(right[j]))
        : UNMATCHED_PENALTY;
    }
    cost.push(row);
  }
  return hungarian(cost) / k;
}

/**
 * 第 i 帧色板色 → 全局色板的下标映射，返回与 frame 等长的索引数组。
 *
 * 约定：**global 为空时返回与 frame 等长的全 -1 数组**（不是空数组），
 * 保证「每个色板色都有一个映射位」的不变量；调用方见到 -1 时跳过该色的描摹标注。
 * frame 为空则返回空数组。
 *
 * 两阶段：
 *   1) 容差内按色距升序做一对一贪心锁定（一个全局色最多被一帧内的一个色占用），
 *      让稳定的固有色始终拿到同一个下标，不会被同帧的近色噪点抢走；
 *   2) 未锁定（容差外或一对一竞争落败）的色兜底映射到最近全局色，
 *      永不返回 -1，避免描摹阶段出现无主色块。
 */
export function remapFramePalette(frame: PaletteColor[], global: PaletteColor[], tolerance = 24): number[] {
  const src = frame ?? [];
  const cols = global ?? [];
  if (!cols.length) return src.map(() => -1);
  const tol = clampNum(tolerance, 24, 0);

  const dists: number[][] = src.map(c => cols.map(g => rgbDist(rgbOf(c), rgbOf(g))));
  const out = new Array<number>(src.length).fill(-1);
  const taken = new Uint8Array(cols.length);
  const pairs: Array<{ i: number; j: number; d: number }> = [];
  for (let i = 0; i < src.length; i++) {
    for (let j = 0; j < cols.length; j++) {
      const d = dists[i]?.[j] ?? Infinity;
      if (d <= tol) pairs.push({ i, j, d });
    }
  }
  pairs.sort((x, y) => x.d - y.d || x.i - y.i || x.j - y.j);
  for (const p of pairs) {
    if (out[p.i] !== -1 || taken[p.j]) continue;
    out[p.i] = p.j; taken[p.j] = 1;
  }
  for (let i = 0; i < src.length; i++) {
    if (out[i] !== -1) continue;
    let best = 0, bd = Infinity;
    for (let j = 0; j < cols.length; j++) {
      const d = dists[i]?.[j] ?? Infinity;
      if (d < bd) { bd = d; best = j; }
    }
    out[i] = best;
  }
  return out;
}

/** 时间聚类的内部状态：以 pixels 为权重累加通道值，并按帧留痕 */
interface FrameBin { n: number; r: number; g: number; b: number }
interface Cluster {
  n: number; r: number; g: number; b: number;
  frames: Set<number>;
  perFrame: Map<number, FrameBin>;
}

const meanRgb = (c: Cluster): RGB => {
  const d = Math.max(1, c.n);
  return [Math.round(c.r / d), Math.round(c.g / d), Math.round(c.b / d)];
};

function addCandidate(c: Cluster, rgb: RGB, weight: number, frame: number): void {
  const [r, g, b] = rgb;
  c.n += weight; c.r += r * weight; c.g += g * weight; c.b += b * weight;
  c.frames.add(frame);
  const e = c.perFrame.get(frame) ?? { n: 0, r: 0, g: 0, b: 0 };
  e.n += weight; e.r += r * weight; e.g += g * weight; e.b += b * weight;
  c.perFrame.set(frame, e);
}

function mergeClusters(target: Cluster, source: Cluster): void {
  target.n += source.n; target.r += source.r; target.g += source.g; target.b += source.b;
  for (const f of source.frames) target.frames.add(f);
  for (const [f, e] of source.perFrame) {
    const t = target.perFrame.get(f) ?? { n: 0, r: 0, g: 0, b: 0 };
    t.n += e.n; t.r += e.r; t.g += e.g; t.b += e.b;
    target.perFrame.set(f, t);
  }
}

/** 单色轨迹的窗口内中位/均值混合平滑：端点保持，用于消除单帧色偏 */
function medianOf(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * 对单色随帧的 rgb 轨迹做时间平滑，返回**同长度、同顺序**的新数组（不修改入参）。
 *
 * 窗口以「帧号距离」定义：radius = floor(window/2)，只纳入 |frame_j - frame_i| ≤ radius
 * 的轨迹点，因此抽帧稀疏 / 跳帧不会把远处颜色拉进来。window ≤ 2 或长度 < 3 时原样返回。
 * 按帧序的首尾两点始终原样保留（端点保持，避免镜头首尾被邻帧污染）。
 * 每个通道取窗口内 0.65×中位数 + 0.35×均值：中位数抗单帧离群色偏，均值保留渐变趋势。
 */
export function smoothColorTrack(
  track: Array<{ frame: number; rgb: RGB }>, window = 3,
): Array<{ frame: number; rgb: RGB }> {
  const src = Array.isArray(track) ? track : [];
  // 深拷贝：纯函数，返回对象与 rgb 数组都不与入参共享引用
  const out: Array<{ frame: number; rgb: RGB }> = src.map(t => ({
    frame: Number.isFinite(t?.frame) ? t.frame : 0,
    rgb: rgbOf({ rgb: t?.rgb } as PaletteColor),
  }));
  const w = clampInt(window, 3, 1, 31);
  const radius = Math.floor(w / 2);
  if (out.length < 3 || radius < 1) return out;

  const order = out.map((_, i) => i).sort((x, y) => out[x].frame - out[y].frame || x - y);
  for (let s = 1; s < order.length - 1; s++) {
    const i = order[s];
    const f = out[i].frame;
    const vals: [number[], number[], number[]] = [[], [], []];
    for (let t = 0; t < out.length; t++) {
      if (Math.abs(out[t].frame - f) > radius) continue;
      for (let c = 0; c < 3; c++) vals[c].push(out[t].rgb[c]);
    }
    for (let c = 0; c < 3; c++) {
      const arr = vals[c];
      const mean = arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);
      out[i].rgb[c] = Math.round(0.65 * medianOf(arr) + 0.35 * mean);
    }
  }
  return out;
}

/**
 * 预平滑：先按「相邻帧最近色」把逐帧候选色串成单色轨迹，再用 smoothColorTrack 压掉单帧色偏。
 *
 * 这是消除闪烁的关键一步：抖动幅度大于 driftTolerance 的固有色若直接聚类，
 * 会被拆成「主簇 + 若干单帧极端簇」，锁定主色里出现多个近似色，逐帧重映射时
 * 下标仍会在它们之间跳。先按时间轨迹平滑，极端帧被拉回邻帧水平，
 * 于是同一固有色自然归入一个簇、拿到唯一全局下标。
 * linkRadius 取 2.5×driftTolerance：容得下连续帧的正常抖动，又不会把真正不同的两大色连成一轨。
 */
function temporalCandidates(
  src: PaletteColor[][], tol: number, window: number,
): Array<{ rgb: RGB; weight: number; frame: number }> {
  const raw: Array<{ rgb: RGB; weight: number; frame: number }> = [];
  for (let f = 0; f < src.length; f++) {
    for (const c of src[f] ?? []) {
      raw.push({ rgb: rgbOf(c), weight: clampNum(c?.pixels, 1, 1), frame: f });
    }
  }
  const w = clampInt(window, 3, 1, 31);
  if (w <= 2 || !raw.length) return raw;
  const linkRadius = Math.max(2.5 * tol, 1);

  const tracks: Array<{ rgb: RGB[]; frames: number[]; weights: number[]; last: RGB }> = [];
  for (let f = 0; f < src.length; f++) {
    const colors = raw.filter(c => c.frame === f);
    const pairs: Array<{ ci: number; ti: number; d: number }> = [];
    for (let ci = 0; ci < colors.length; ci++) {
      for (let ti = 0; ti < tracks.length; ti++) {
        const d = rgbDist(colors[ci].rgb, tracks[ti].last);
        if (d <= linkRadius) pairs.push({ ci, ti, d });
      }
    }
    pairs.sort((a, b) => a.d - b.d || a.ci - b.ci || a.ti - b.ti);
    const usedC = new Uint8Array(colors.length), usedT = new Uint8Array(tracks.length);
    const assigned = new Array<number>(colors.length).fill(-1);
    for (const p of pairs) {
      if (usedC[p.ci] || usedT[p.ti]) continue;
      usedC[p.ci] = 1; usedT[p.ti] = 1; assigned[p.ci] = p.ti;
    }
    for (let ci = 0; ci < colors.length; ci++) {
      const c = colors[ci];
      let ti = assigned[ci];
      if (ti < 0) {
        ti = tracks.length;
        tracks.push({ rgb: [], frames: [], weights: [], last: c.rgb });
      }
      const tr = tracks[ti];
      tr.rgb.push(c.rgb); tr.frames.push(f); tr.weights.push(c.weight); tr.last = c.rgb;
    }
  }

  const out: Array<{ rgb: RGB; weight: number; frame: number }> = [];
  for (const tr of tracks) {
    const rgbList = tr.rgb.length >= 3
      ? smoothColorTrack(tr.rgb.map((rgb, i) => ({ frame: tr.frames[i] ?? i, rgb })), w).map(p => p.rgb)
      : tr.rgb;
    for (let i = 0; i < tr.rgb.length; i++) {
      out.push({ rgb: rgbList[i] ?? tr.rgb[i], weight: tr.weights[i] ?? 1, frame: tr.frames[i] ?? 0 });
    }
  }
  return out;
}

/** 用 window 平滑聚类中心的逐帧轨迹，再按帧面积加权还原代表色（单帧色偏不污染全局色板） */
function temporalCenter(c: Cluster, window: number): RGB {
  const w = clampInt(window, 3, 1, 31);
  if (w <= 2 || c.frames.size < 3) return meanRgb(c);
  const entries = [...c.perFrame.entries()].sort((a, b) => a[0] - b[0]);
  const track = entries.map(([frame, e]) => ({
    frame,
    rgb: [e.r / Math.max(1, e.n), e.g / Math.max(1, e.n), e.b / Math.max(1, e.n)] as RGB,
  }));
  const smoothed = smoothColorTrack(track, w);
  let n = 0, r = 0, g = 0, b = 0;
  for (let i = 0; i < smoothed.length; i++) {
    const e = entries[i]?.[1];
    if (!e) continue;
    const weight = Math.max(1, e.n);
    n += weight;
    r += smoothed[i].rgb[0] * weight;
    g += smoothed[i].rgb[1] * weight;
    b += smoothed[i].rgb[2] * weight;
  }
  return n > 0 ? [Math.round(r / n), Math.round(g / n), Math.round(b / n)] : meanRgb(c);
}

/**
 * 全片色板时间稳定化。
 *
 * 1. 汇总所有帧的候选色（权重 = pixels），先按相邻帧最近色串成单色轨迹并用
 *    smoothColorTrack(window) 预平滑，压掉幅度大于容差的单帧色偏。
 * 2. 平滑后的候选按权重降序做时间维聚类：与聚类「面积加权中心」距离
 *    < driftTolerance 的近色并入并按面积加权平均；再做一轮中心距
 *    < driftTolerance 的簇间合并，收敛抖动被拆开的簇。
 * 3. 每个簇的逐帧轨迹再次按帧面积加权得代表色（时间平滑后的中心）。
 * 4. 按「覆盖帧数最多 → 累计权重最高 → RGB 字典序」排序，取前 lockColors
 *    作为全局锁定主色；palette 的 pixels 为累计权重（跨帧像素数之和）。
 * 5. perFrame[i] = remapFramePalette(frames[i], palette, driftTolerance)，
 *    与第 i 帧色板等长，容差外仍映射到最近色。
 */
export function stabilizePalette(
  frames: PaletteColor[][], opts: TemporalOptions = {},
): { palette: PaletteColor[]; perFrame: number[][] } {
  const src = Array.isArray(frames) ? frames : [];
  const lock = clampInt(opts?.lockColors, 8, 1, 256);
  const tol = clampNum(opts?.driftTolerance, 24, 0);
  const window = clampInt(opts?.window, 3, 1, 31);

  const candidates = temporalCandidates(src, tol, window);
  if (!candidates.length) {
    return { palette: [], perFrame: src.map(f => (f ?? []).map(() => -1)) };
  }

  // 1) 权重降序贪心聚类（中心随合并更新），大色块先定锚，小噪色被吸进近邻
  candidates.sort((a, b) => b.weight - a.weight || a.frame - b.frame || cmpRgb(a.rgb, b.rgb));
  const clusters: Cluster[] = [];
  for (const c of candidates) {
    let near = tol > 0
      ? clusters.find(cl => {
        const d = Math.max(1, cl.n);
        return rgbDist([cl.r / d, cl.g / d, cl.b / d], c.rgb) < tol;
      })
      : undefined;
    if (!near) {
      near = { n: 0, r: 0, g: 0, b: 0, frames: new Set(), perFrame: new Map() };
      clusters.push(near);
    }
    addCandidate(near, c.rgb, c.weight, c.frame);
  }

  // 2) 簇间近色合并：处理「抖动被拆成两簇」的情形，合并后中心为面积加权平均
  if (tol > 0 && clusters.length > 1 && clusters.length <= 256) {
    let merged = true;
    while (merged && clusters.length > 1) {
      merged = false;
      let bi = -1, bj = -1, bd = tol;
      for (let i = 0; i < clusters.length; i++) {
        for (let j = i + 1; j < clusters.length; j++) {
          const d = rgbDist(meanRgb(clusters[i]), meanRgb(clusters[j]));
          if (d < bd) { bd = d; bi = i; bj = j; }
        }
      }
      if (bi >= 0) {
        mergeClusters(clusters[bi], clusters[bj]);
        clusters.splice(bj, 1);
        merged = true;
      }
    }
  }

  // 3) 时间平滑 + 覆盖度排序取锁定主色
  const ranked = clusters.map(cl => ({
    center: temporalCenter(cl, window),
    coverage: cl.frames.size,
    weight: Math.max(1, cl.n),
  })).sort((x, y) => y.coverage - x.coverage || y.weight - x.weight || cmpRgb(x.center, y.center));

  const palette: PaletteColor[] = ranked.slice(0, lock).map(e => {
    const [r, g, b] = e.center;
    return { rgb: [r, g, b], hex: toHex(r, g, b), pixels: Math.round(e.weight) };
  });
  const perFrame = src.map(f => remapFramePalette(f ?? [], palette, tol));
  return { palette, perFrame };
}
