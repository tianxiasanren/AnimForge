/**
 * P8 · 块匹配运动矢量（Block-Matching Motion Estimation）
 *
 * 定位：为「参考视频复刻 / 中间帧补间 / 动作节奏分析」提供帧间稠密运动场。
 *   - 上游 P6（reference.ts）：extractRGBA / traceFrame 把像素变成可编辑的 PathPoint 轮廓；
 *   - 上游 P7（vectorTrack.ts）：interpolateContour 做两关键帧之间的线性/对齐插值；
 *   - 本模块补上「像素层面到底往哪儿动、动得多快」这一层：
 *     estimateMotion 在 prev→cur 之间逐块做 MAD/SAD 匹配，产出带置信度的块矢量网格；
 *     sampleMotion / warpContour 把网格插值成任意坐标处的运动，用来推进矢量轮廓；
 *     motionEnergy 把运动场压缩成一个标量，供节奏/动作幅度分析。
 *
 * 设计要点
 *   1) 纯函数：不读写磁盘、不依赖 ffmpeg / Skia / MCP；只读入参、只返回新数据，
 *      不修改 prev / cur / points / vectors / opts。仅 import type，运行时零依赖。
 *   2) 块匹配以 prev 的块为模板，在 cur 的 ±searchRadius 内找最小 SAD 位移 (dx,dy)，
 *      即「prev 的这块内容在 cur 中移动了 (dx,dy)」。RGB 三通道，按 step 抽样加速。
 *   3) conf 由匹配代价（MAD）、块纹理/方向可定位性（平坦块与单向边缘的孔径歧义块
 *      都不可匹配）、邻域一致性（离群矢量降权）共同决定；低置信与不可匹配块一律
 *      confidence=0 且 dx=dy=0，避免污染下游。
 *   4) 性能：候选位移范围裁剪到「块不越界」，用单一整数 delta 索引 cur，配合
 *      SAD 累加早停剪枝，避免任何内层边界判断。320×180 / 16 / 12 / 2 远低于 2 秒。
 *
 * 运动方向约定：prev = 第 n 帧，cur = 第 n+1 帧，矢量表示从第 n 帧到第 n+1 帧的位移，
 * 因此 warpContour(points, vectors, ...) 是把第 n 帧的轮廓推进到第 n+1 帧。
 */

import type { PathPoint } from './reference.js';

/** 单个块的运动矢量：(x,y) 为块中心，(dx,dy) 为帧间位移，confidence∈[0,1] */
export interface MotionVector {
  x: number;
  y: number;
  dx: number;
  dy: number;
  confidence: number;
}

/** 块匹配参数。madThreshold 既是 confidence 的归一化尺度，也隐含「MAD 到此处置信归零」 */
export interface MotionOptions {
  /** 块边长（像素），默认 16 */
  blockSize?: number;
  /** 搜索半径（像素），在 cur 中以 ±searchRadius 范围匹配，默认 12 */
  searchRadius?: number;
  /** 块内像素抽样步长，越大越快、越粗，默认 2 */
  step?: number;
  /** MAD 归一化上限（0–255 量级），默认 24；也是匹配置信度归零的阈值 */
  madThreshold?: number;
}

/* ── 内部常量（不暴露到 API，保持签名的精确性） ───────────────── */
/** 纹理阈值：块内三通道「平均绝对偏差」低于此值视为平坦块，直接判为不可匹配 */
const FLAT_MIN = 5;
/** 邻域一致性容差：与本块位移差 ≤ 该像素数视为「一致」 */
const CONS_TOL = 2;
/** 参与一致性投票的邻居最低置信度（低置信邻居不参与判定） */
const CONF_NEIGHBOR = 0.3;
/** 最终置信度硬下限：低于此值的矢量归零，杜绝噪声矢量泄漏到下游 */
const CONF_MIN = 0.12;
/** madThreshold 默认值 */
const DEFAULT_MAD = 24;
/** 方向梯度下限：水平/垂直梯度的最小值低于此值视为孔径歧义块（单向边缘），判为低置信 */
const AMBIG_MIN = 2;

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const clampInt = (v: number, lo: number, hi: number): number =>
  Math.max(lo, Math.min(hi, Math.round(Number.isFinite(v) ? v : lo)));

/* ── 网格索引（供 sampleMotion / warpContour 复用） ────────────── */

interface MotionIndex {
  /** 各列块中心 x，升序去重（同一列所有块的中心 x 完全相同） */
  colX: number[];
  /** 各行块中心 y，升序去重 */
  rowY: number[];
  /** 行优先网格 [row*cols+col] -> 该块矢量 */
  grid: Array<MotionVector | undefined>;
  cols: number;
  rows: number;
}

/**
 * 由矢量数组重建规则网格：签名里没有 w/h/blockSize，只能从各块中心坐标反推布局。
 * 列中心 x 唯一确定列、行中心 y 唯一确定行，因此用 Map 精确映射即可，无需猜测块大小。
 */
function buildIndex(vectors: MotionVector[]): MotionIndex | null {
  if (!Array.isArray(vectors) || vectors.length === 0) return null;
  const colX = [...new Set(vectors.map(v => v.x))].sort((a, b) => a - b);
  const rowY = [...new Set(vectors.map(v => v.y))].sort((a, b) => a - b);
  const cols = colX.length, rows = rowY.length;
  const colOf = new Map<number, number>();
  const rowOf = new Map<number, number>();
  colX.forEach((x, i) => colOf.set(x, i));
  rowY.forEach((y, i) => rowOf.set(y, i));
  const grid: Array<MotionVector | undefined> = new Array(cols * rows);
  for (const v of vectors) {
    const c = colOf.get(v.x), r = rowOf.get(v.y);
    if (c === undefined || r === undefined) continue;
    grid[r * cols + c] = v;
  }
  return { colX, rowY, grid, cols, rows };
}

/**
 * 把坐标 val 映射到轴上的「浮点索引」：在升序的 sorted 上做二分定位 + 线性插值，
 * 并对越界坐标 clamp 到 [0, last]。列/行间距不均匀（边界块更窄）时同样成立。
 */
function axisFrac(sorted: number[], val: number): number {
  const last = sorted.length - 1;
  if (last <= 0) return 0;
  if (!Number.isFinite(val)) return 0;
  if (val <= sorted[0]) return 0;
  if (val >= sorted[last]) return last;
  let lo = 0, hi = last;
  while (hi - lo > 1) {
    const m = (lo + hi) >> 1;
    if (sorted[m] <= val) lo = m; else hi = m;
  }
  const span = sorted[hi] - sorted[lo];
  const t = span > 0 ? (val - sorted[lo]) / span : 0;
  return lo + t;
}

/**
 * 网格上的双线性采样：取 4 邻块，按双线性系数与置信度加权求 (dx,dy)，
 * 低置信/平坦块（confidence=0，矢量为 0）不会稀释结果；返回的 confidence 是
 * 4 邻块的双线性平均置信度，表示该位置运动估计的可信程度（含越界 clamp 语义）。
 */
function sampleWithIndex(idx: MotionIndex | null, x: number, y: number): { dx: number; dy: number; confidence: number } {
  if (!idx) return { dx: 0, dy: 0, confidence: 0 };
  const fx = axisFrac(idx.colX, x);
  const fy = axisFrac(idx.rowY, y);
  const c0 = Math.floor(fx), c1 = Math.min(c0 + 1, idx.cols - 1), tx = fx - c0;
  const r0 = Math.floor(fy), r1 = Math.min(r0 + 1, idx.rows - 1), ty = fy - r0;

  const corners: Array<{ v: MotionVector | undefined; w: number }> = [
    { v: idx.grid[r0 * idx.cols + c0], w: (1 - tx) * (1 - ty) },
    { v: idx.grid[r0 * idx.cols + c1], w: tx * (1 - ty) },
    { v: idx.grid[r1 * idx.cols + c0], w: (1 - tx) * ty },
    { v: idx.grid[r1 * idx.cols + c1], w: tx * ty },
  ];

  let coeffSum = 0;   // Σ 双线性系数（命中有效网格单元的部分，理论上为 1）
  let confAcc = 0;    // Σ 系数 × 邻块置信度 → 平均置信度
  let wAcc = 0;       // Σ 系数 × 邻块置信度 → 位移加权分母
  let dxAcc = 0, dyAcc = 0;
  for (const { v, w } of corners) {
    if (w <= 0) continue;
    coeffSum += w;
    if (!v) continue;
    const c = clamp01(v.confidence);
    confAcc += w * c;
    const wc = w * c;
    if (wc <= 0) continue;
    wAcc += wc;
    dxAcc += wc * v.dx;
    dyAcc += wc * v.dy;
  }
  const confidence = coeffSum > 0 ? confAcc / coeffSum : 0;
  if (wAcc <= 1e-9) return { dx: 0, dy: 0, confidence };
  return { dx: dxAcc / wAcc, dy: dyAcc / wAcc, confidence };
}

/**
 * 判断控制柄语义（本工程 vs 外部矢量格式）：
 *   - reference.ts / vectorTrack.ts / exportFormats.ts 中 inX/outX 是「相对锚点的偏移」，
 *     控制点 = 锚点 + 偏移；整体平移时保持偏移原值即可保持形状；
 *   - 某些外部格式把控制柄存成「绝对坐标」，平移时必须同步 +位移才不变形。
 * 用统计区分：相对偏移的模长远小于坐标模长，绝对控制柄与坐标同量级。
 * 判不准时默认按本工程语义（相对偏移）处理，避免破坏真实资产的形状。
 */
function handlesAreAbsolute(points: PathPoint[], w: number, h: number): boolean {
  let hSum = 0, hCnt = 0, cSum = 0, cCnt = 0;
  for (const p of points) {
    cSum += Math.abs(p.x) + Math.abs(p.y); cCnt += 2;
    for (const v of [p.inX, p.inY, p.outX, p.outY]) {
      if (typeof v === 'number' && Number.isFinite(v)) { hSum += Math.abs(v); hCnt++; }
    }
  }
  if (hCnt === 0 || cCnt === 0) return false;
  const avgH = hSum / hCnt, avgC = cSum / cCnt;
  const diag = Math.hypot(Math.max(1, w), Math.max(1, h));
  return avgH > avgC * 0.6 && avgH > diag * 0.1;
}

/* ── 公开 API ─────────────────────────────────────────────────── */

/**
 * 帧间块匹配：返回规则网格上每个块中心的运动矢量（行优先，共 ceil(w/B)×ceil(h/B) 个）。
 *
 * 对每个块：
 *   ① 统计块内抽样像素的三通道平均绝对偏差作为「纹理」，并检查水平/垂直方向梯度
 *      （孔径问题）：低于 FLAT_MIN 的平坦块、或单方向梯度缺失的歧义块都无法可靠匹配，
 *      直接给 confidence=0、dx=dy=0（也顺带大幅省掉背景块的计算量）；
 *   ② 以 prev 块为模板，在 cur 中 ±searchRadius 内穷举整数位移，用 RGB 三通道 SAD
 *      找最小代价位移。搜索范围裁剪到「块采样点不越界」，于是 cur 索引可写成
 *      ci = pi + (dy*w + dx)*4 的单一 delta，无内层边界判断；SAD 累加一旦超过当前
 *      最优即提前 break（剪枝不会改变最优值，因为只有完整累加完的候选才可能更新最优）。
 *   ③ 代价换算成 MAD（每像素每通道），conf = clamp01(1 − MAD/madThreshold)。
 *   ④ 邻域一致性后处理：与 8 邻域中可信邻居的位移越不一致，conf 越低（温和降权，
 *      不做硬清零以免误伤真实的运动边界）；最后把 conf < CONF_MIN 的矢量整体归零。
 */
export function estimateMotion(
  prev: Uint8Array, cur: Uint8Array, w: number, h: number, opts: MotionOptions = {},
): MotionVector[] {
  // 输入防御：尺寸非法或像素数据不足时返回空场，绝不抛异常打断流水线
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return [];
  const W = Math.floor(w), H = Math.floor(h);
  if (!prev || !cur || prev.length < W * H * 4 || cur.length < W * H * 4) return [];

  const B = clampInt(opts.blockSize ?? 16, 2, Math.max(W, H));
  const R = clampInt(opts.searchRadius ?? 12, 0, Math.max(W, H));
  const S = clampInt(opts.step ?? 2, 1, B);
  const madMax = Math.max(1, Number.isFinite(opts.madThreshold ?? NaN) ? (opts.madThreshold as number) : DEFAULT_MAD);

  const bw = Math.ceil(W / B), bh = Math.ceil(H / B);
  const total = bw * bh;
  const grid: MotionVector[] = new Array(total);

  for (let by = 0; by < bh; by++) {
    const y0 = by * B;
    const hp = Math.min(B, H - y0);
    const cy = y0 + hp / 2;
    for (let bx = 0; bx < bw; bx++) {
      const x0 = bx * B;
      const wp = Math.min(B, W - x0);
      const cx = x0 + wp / 2;
      const bi = by * bw + bx;

      // ① 抽样点（prev 字节偏移）+ 纹理统计，一次遍历完成
      const nx = Math.ceil(wp / S), ny = Math.ceil(hp / S);
      const n = nx * ny;
      const sampleOffsets = new Int32Array(n);
      let sr = 0, sg = 0, sb = 0, k = 0;
      for (let sy = 0; sy < hp; sy += S) {
        const baseY = (y0 + sy) * W;
        for (let sx = 0; sx < wp; sx += S) {
          const pi = (baseY + x0 + sx) * 4;
          sampleOffsets[k++] = pi;
          sr += prev[pi]; sg += prev[pi + 1]; sb += prev[pi + 2];
        }
      }
      const mr = sr / n, mg = sg / n, mb = sb / n;
      let dev = 0;
      for (let i = 0; i < n; i++) {
        const pi = sampleOffsets[i];
        dev += Math.abs(prev[pi] - mr) + Math.abs(prev[pi + 1] - mg) + Math.abs(prev[pi + 2] - mb);
      }
      const texture = dev / (n * 3);
      if (texture < FLAT_MIN) {
        grid[bi] = { x: cx, y: cy, dx: 0, dy: 0, confidence: 0 };
        continue;
      }

      // ①b 方向可定位性（孔径问题 / aperture problem）：只有水平、垂直方向都有梯度，
      // 位移才能在两个轴上唯一确定；单向边缘块在正交方向存在歧义，块匹配会给出
      // 随机/漂移的位移，属于「低置信」，与平坦块一样归零，避免污染运动场与下游推进。
      // 真实帧的压缩噪点通常让两方向梯度都高于阈值，故该判据主要剔除纯单向边缘。
      let gx = 0, gy = 0, gxC = 0, gyC = 0;
      for (let iy = 0; iy < ny; iy++) {
        for (let ix = 0; ix < nx; ix++) {
          const pi = sampleOffsets[iy * nx + ix];
          if (ix + 1 < nx) {
            const pj = sampleOffsets[iy * nx + ix + 1];
            gx += Math.abs(prev[pi] - prev[pj]) + Math.abs(prev[pi + 1] - prev[pj + 1]) + Math.abs(prev[pi + 2] - prev[pj + 2]);
            gxC++;
          }
          if (iy + 1 < ny) {
            const pj = sampleOffsets[(iy + 1) * nx + ix];
            gy += Math.abs(prev[pi] - prev[pj]) + Math.abs(prev[pi + 1] - prev[pj + 1]) + Math.abs(prev[pi + 2] - prev[pj + 2]);
            gyC++;
          }
        }
      }
      const gradX = gxC > 0 ? gx / (gxC * 3) : 0;
      const gradY = gyC > 0 ? gy / (gyC * 3) : 0;
      if (Math.min(gradX, gradY) < AMBIG_MIN) {
        grid[bi] = { x: cx, y: cy, dx: 0, dy: 0, confidence: 0 };
        continue;
      }

      // ② 搜索范围裁剪：保证块内任意采样点 + (dx,dy) 都落在 cur 画面内
      const dxMin = -Math.min(x0, R), dxMax = Math.min(R, W - x0 - wp);
      const dyMin = -Math.min(y0, R), dyMax = Math.min(R, H - y0 - hp);

      // 先单独评估零位移，用一个较小的 bestSAD 起步，令静止区域几乎立刻被剪枝
      let bestSAD = 0;
      for (let i = 0; i < n; i++) {
        const pi = sampleOffsets[i];
        bestSAD += Math.abs(prev[pi] - cur[pi]) + Math.abs(prev[pi + 1] - cur[pi + 1]) + Math.abs(prev[pi + 2] - cur[pi + 2]);
      }
      let bdx = 0, bdy = 0;

      for (let dy = dyMin; dy <= dyMax; dy++) {
        const rowDelta = dy * W * 4;
        for (let dx = dxMin; dx <= dxMax; dx++) {
          if (dx === 0 && dy === 0) continue;
          const delta = rowDelta + dx * 4;
          let sad = 0;
          for (let i = 0; i < n; i++) {
            const pi = sampleOffsets[i], ci = pi + delta;
            sad += Math.abs(prev[pi] - cur[ci]) + Math.abs(prev[pi + 1] - cur[ci + 1]) + Math.abs(prev[pi + 2] - cur[ci + 2]);
            if (sad >= bestSAD) break; // 早停：局部和已不敌最优，完整和只会更大
          }
          if (sad < bestSAD) { bestSAD = sad; bdx = dx; bdy = dy; }
        }
      }

      // ③ 代价 → 置信度
      const mad = bestSAD / (n * 3);
      const conf = clamp01(1 - mad / madMax);
      grid[bi] = { x: cx, y: cy, dx: bdx, dy: bdy, confidence: conf };
    }
  }

  // ④ 邻域一致性：基于置信度快照投票，避免遍历顺序造成结果不确定；此遍不改 dx/dy
  const baseConf = new Float64Array(total);
  for (let i = 0; i < total; i++) baseConf[i] = grid[i].confidence;
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const i = by * bw + bx;
      const v = grid[i];
      if (v.confidence <= 0) continue;
      let agree = 0, tot = 0;
      for (let oy = -1; oy <= 1; oy++) {
        for (let ox = -1; ox <= 1; ox++) {
          if (ox === 0 && oy === 0) continue;
          const gx = bx + ox, gy = by + oy;
          if (gx < 0 || gy < 0 || gx >= bw || gy >= bh) continue;
          const j = gy * bw + gx;
          if (baseConf[j] < CONF_NEIGHBOR) continue; // 只与可信邻居比较
          tot++;
          const u = grid[j];
          if (Math.abs(v.dx - u.dx) <= CONS_TOL && Math.abs(v.dy - u.dy) <= CONS_TOL) agree++;
        }
      }
      if (tot > 0) v.confidence *= 0.5 + 0.5 * (agree / tot); // 一致→×1，全不一致→×0.5
    }
  }
  // 第二遍：硬下限归零（放在一致性之后，保证一致性比较全程读到原始 dx/dy）
  for (let i = 0; i < total; i++) {
    const v = grid[i];
    if (v.confidence < CONF_MIN) { v.confidence = 0; v.dx = 0; v.dy = 0; }
  }
  return grid;
}

/**
 * 推进矢量轮廓：对每个 PathPoint 用运动场估计位移并平移，返回等长的新点集。
 *
 * 局部估计与全局主位移按局部置信度混合：纹理丰富处用局部矢量（能表达局部形变），
 * 平坦/无信息处退化为全局主位移（保证背景整体平移时轮廓不被「钉」在原地）。
 * 混合权重 t = 局部采样置信度：dx = t·local + (1−t)·global。
 *
 * 控制柄：为满足「按同样位移平移以保持形状」，同时兼容两种语义 —— 绝对坐标控制柄
 * 同步 +位移；本工程相对偏移控制柄保持原值（相对偏移不变即形状不变，若也加位移
 * 反而会把控制柄拉长导致形变）。判定见 handlesAreAbsolute。
 */
export function warpContour(points: PathPoint[], vectors: MotionVector[], w: number, h: number): PathPoint[] {
  if (!Array.isArray(points) || points.length === 0) return Array.isArray(points) ? points.slice() : [];
  const idx = buildIndex(vectors);

  // 全局主位移：置信度加权平均，作为局部无信息时的兜底
  let gAcc = 0, gdx = 0, gdy = 0;
  if (Array.isArray(vectors)) {
    for (const v of vectors) {
      const c = clamp01(v.confidence);
      gAcc += c; gdx += c * v.dx; gdy += c * v.dy;
    }
  }
  const globalDx = gAcc > 0 ? gdx / gAcc : 0;
  const globalDy = gAcc > 0 ? gdy / gAcc : 0;
  const absHandles = handlesAreAbsolute(points, w, h);

  return points.map((p): PathPoint => {
    const m = sampleWithIndex(idx, p.x, p.y);
    const t = clamp01(m.confidence);
    const dx = t * m.dx + (1 - t) * globalDx;
    const dy = t * m.dy + (1 - t) * globalDy;
    const q: PathPoint = { x: p.x + dx, y: p.y + dy };
    // 控制柄按语义平移；未定义的控制柄不凭空补出，保持与输入一致
    if (p.inX !== undefined) q.inX = absHandles ? p.inX + dx : p.inX;
    if (p.inY !== undefined) q.inY = absHandles ? p.inY + dy : p.inY;
    if (p.outX !== undefined) q.outX = absHandles ? p.outX + dx : p.outX;
    if (p.outY !== undefined) q.outY = absHandles ? p.outY + dy : p.outY;
    return q;
  });
}

/**
 * 运动能量：置信度加权的平均位移幅值（像素）。
 * 平坦/低置信块（confidence=0）不参与；整帧静止时自然趋近 0。
 * 可作为动作幅度 / 节奏曲线的标量指标：连续帧上的能量峰值对应动作爆发点。
 */
export function motionEnergy(vectors: MotionVector[]): number {
  if (!Array.isArray(vectors) || vectors.length === 0) return 0;
  let wAcc = 0, eAcc = 0;
  for (const v of vectors) {
    const c = clamp01(v.confidence);
    if (c <= 0) continue;
    wAcc += c;
    eAcc += c * Math.hypot(v.dx, v.dy);
  }
  return wAcc > 0 ? eAcc / wAcc : 0;
}

/**
 * 取任意 (x,y) 处的运动（双线性插值 4 邻块 + 置信度加权）。
 * 越界坐标 clamp 到最近的边界块，不会返回未定义值。空场返回零矢量与零置信度。
 */
export function sampleMotion(
  vectors: MotionVector[], x: number, y: number,
): { dx: number; dy: number; confidence: number } {
  return sampleWithIndex(buildIndex(vectors), x, y);
}
