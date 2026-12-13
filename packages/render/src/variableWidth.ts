/**
 * P8 · 手绘可变线宽渲染内核
 *
 * 与 render.ts 里「逐段改 ctx.lineWidth 再 stroke」的旧做法不同，这里真正用几何实现：
 *   PathPoint[] → 有效线宽 → 曲线细分采样（带每点 width）→ 沿法线外扩成带状多边形 → 一次 fill。
 *
 * 纯函数内核：不 import @animforge/core（避免包耦合），PathPoint 以结构兼容方式本地声明；
 * 不依赖 skia-canvas 的具体类型，绘图只使用下面这个最小 StrokeCtx 接口。
 * 语义与 core/inkStyle.ts 的 curvatureWidth 一致：高曲率处细、平缓处粗；控制柄为相对偏移。
 */

/** 与 @animforge/core 的 PathPoint 结构兼容（in/out 均为相对锚点的偏移量） */
export interface PathPoint {
  x: number; y: number;
  inX?: number; inY?: number;
  outX?: number; outY?: number;
}

/** 中心线细分后的一点：坐标 + 该处的有效线宽 */
export interface StrokeSample { x: number; y: number; width: number }

/** 绘图上下文的最小接口：只声明本内核实际会用到的方法与属性 */
export interface StrokeCtx {
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  closePath(): void;
  fill(): void;
  stroke(): void;
  // TS 的 interface 中 set 访问器不允许写返回类型（TS1095），语义与 `set ...(...): void` 等价
  set fillStyle(v: string | unknown);
  set strokeStyle(v: string | unknown);
  set lineWidth(v: number);
  set lineJoin(v: string);
  set lineCap(v: string);
}

type Pt = { x: number; y: number };
type WidthMode = 'curvature' | 'pressure';

const EPS = 1e-6;
/** 每段曲线的子样本数（要求 4~8） */
const SUBDIV = 6;
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const finite = (v: number | undefined, d: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : d;
const coord = (p: PathPoint): Pt => ({ x: finite(p?.x, 0), y: finite(p?.y, 0) });

interface Edge { x: number; y: number; len: number }

interface ContourGeom {
  n: number;
  /** 闭合轮廓：edges[i] 由 points[i] 指向 points[(i+1)%n]；开放轮廓：edges[i] 指向 points[i+1] */
  closed: boolean;
  edges: Edge[];
  perimeter: number;
}

/**
 * 轮廓几何 + 闭合判定。
 * 没有 closed 入参时按「首尾间距 ≤ 平均相邻边长 × 1.5」推断：均匀取点的闭合环首尾相邻，
 * 间距约等于平均边长；开放 S 形首尾相距远大于平均边长。脏坐标按 0 兜底。
 */
function contourGeom(points: PathPoint[]): ContourGeom {
  const n = points.length;
  const edges: Edge[] = [];
  let perimeter = 0;
  for (let i = 0; i < n - 1; i++) {
    const a = coord(points[i]), b = coord(points[i + 1]);
    const x = b.x - a.x, y = b.y - a.y;
    const len = Math.hypot(x, y);
    edges.push({ x, y, len });
    perimeter += len;
  }
  const first = coord(points[0]), last = coord(points[n - 1]);
  const avg = perimeter / Math.max(1, n - 1);
  const gap = Math.hypot(first.x - last.x, first.y - last.y);
  const closed = n >= 3 && gap <= avg * 1.5;
  if (closed) {
    const x = first.x - last.x, y = first.y - last.y;
    const len = Math.hypot(x, y);
    edges.push({ x, y, len });
    perimeter += len;
  }
  return { n, closed, edges, perimeter };
}

/**
 * 逐点离散曲率：相邻点差分求边向量 e1 = p_i − p_{i−1}、e2 = p_{i+1} − p_i，
 * 转角 θ = |atan2(cross, dot)|，κ = θ / 局部平均边长；
 * 以「同周长正圆」曲率 k0 = 2π/P 归一，得到尺度无关的相对曲率 r（正圆 r≈1，尖角 r≫1）。
 * 开放轮廓端点没有双侧邻边，取邻近点的曲率，避免人为出现异常的粗端点。
 */
function curvatureRatios(geom: ContourGeom): number[] {
  const { n, closed, edges, perimeter } = geom;
  const k0 = perimeter > EPS ? (2 * Math.PI) / perimeter : 0;
  const r = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    const e1 = edges[closed ? (i - 1 + n) % n : i - 1];
    const e2 = edges[i];
    if (!e1 || !e2 || e1.len < EPS || e2.len < EPS || k0 <= 0) continue;
    const cross = e1.x * e2.y - e1.y * e2.x;
    const dot = e1.x * e2.x + e1.y * e2.y;
    const turn = Math.abs(Math.atan2(cross, dot));
    r[i] = (turn / ((e1.len + e2.len) / 2)) / k0;
  }
  if (!closed && n >= 3) {
    r[0] = r[1];
    r[n - 1] = r[n - 2];
  }
  return r;
}

/** 5 点加权移动平均 [1,2,3,2,1]/9：闭合时环绕，开放时边界收缩权重 */
function smoothSeries(values: number[], closed: boolean): number[] {
  const n = values.length;
  if (n < 3) return values.slice();
  const W = [1, 2, 3, 2, 1];
  return values.map((_, i) => {
    let s = 0, w = 0;
    for (let k = -2; k <= 2; k++) {
      const j = i + k;
      if (closed) { s += values[(j + n) % n] * W[k + 2]; w += W[k + 2]; }
      else if (j >= 0 && j < n) { s += values[j] * W[k + 2]; w += W[k + 2]; }
    }
    return w > 0 ? s / w : values[i];
  });
}

/**
 * 相对曲率 → 线宽：k = clamp((r − lo) / (hi − lo), 0, 1)，hi 取 90% 分位防止单个尖角
 * 吃掉全部动态范围；width = base × (1 + variance × (1 − 2k))，即高曲率处细、平缓处粗。
 * 结果与 core/inkStyle.ts 一致地夹在 [base×0.2, base×2.5]。
 */
function curvatureWidths(geom: ContourGeom, base: number, variance: number): number[] {
  const { n } = geom;
  if (base <= 0) return new Array<number>(n).fill(0);
  const s = smoothSeries(curvatureRatios(geom), geom.closed);
  const sorted = [...s].sort((a, b) => a - b);
  const lo = sorted[0];
  const hi = sorted[Math.min(n - 1, Math.floor(n * 0.9))];
  const span = hi - lo;
  const loW = base * 0.2, hiW = base * 2.5;
  if (span < 1e-6) return new Array<number>(n).fill(clamp(base, loW, hiW));
  return s.map((r) => {
    const k = clamp((r - lo) / span, 0, 1);
    return clamp(base * (1 + variance * (1 - 2 * k)), loW, hiW);
  });
}

/**
 * pressure 模式：按轮廓弧长位置 t∈[0,1] 做缓入缓出（sin²(πt)，端点导数为 0），
 * 起笔细 → 中段粗 → 收笔细；width = base × (1 + variance × (2·env − 1))。
 * 闭合轮廓同样按环绕弧长给出连续的首尾宽度（t=0 与 t=1 同为细）。
 */
function pressureWidths(geom: ContourGeom, base: number, variance: number): number[] {
  const { n, edges, perimeter, closed } = geom;
  if (base <= 0) return new Array<number>(n).fill(0);
  const cum = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + (edges[i - 1]?.len ?? 0);
  const total = closed ? perimeter : cum[n - 1];
  const loW = base * 0.2, hiW = base * 2.5;
  return cum.map((c) => {
    const t = total > EPS ? clamp(c / total, 0, 1) : 0;
    const env = Math.sin(Math.PI * t) ** 2;
    return clamp(base * (1 + variance * (2 * env - 1)), loW, hiW);
  });
}

/** 逐点有效线宽（curvature / pressure 两模式共用入口） */
function widthsFor(points: PathPoint[], base: number, variance: number, mode: WidthMode): number[] {
  const b = Math.max(0, finite(base, 3));
  const v = clamp(finite(variance, 0.45), 0, 1);
  const n = Array.isArray(points) ? points.length : 0;
  if (n === 0) return [];
  if (n < 3) return new Array<number>(n).fill(b); // 点数 < 3 无法估计曲率，返回全 base
  const geom = contourGeom(points);
  if (geom.perimeter < EPS) return new Array<number>(n).fill(b);
  return mode === 'pressure'
    ? pressureWidths(geom, b, v)
    : curvatureWidths(geom, b, v);
}

/** 逐点有效线宽：转角 / 曲率归一 → 平滑 → base×(1±variance) */
export function effectiveWidths(points: PathPoint[], base: number, variance: number): number[] {
  return widthsFor(points, base, variance, 'curvature');
}

/** 取某端的控制点：有显式控制柄（相对偏移）则用之，否则用 Catmull-Rom 推导的回退控制点 */
function controlPoint(p: PathPoint, kind: 'out' | 'in', fallback: Pt): Pt {
  const hx = kind === 'out' ? p.outX : p.inX;
  const hy = kind === 'out' ? p.outY : p.inY;
  return {
    x: p.x + finite(hx, fallback.x - p.x),
    y: p.y + finite(hy, fallback.y - p.y),
  };
}

/** 三次贝塞尔求值（控制柄是绝对控制点，已由 controlPoint 折算出来） */
function cubic(p0: Pt, c1: Pt, c2: Pt, p1: Pt, t: number): Pt {
  const u = 1 - t;
  const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  return {
    x: a * p0.x + b * c1.x + c * c2.x + d * p1.x,
    y: a * p0.y + b * c1.y + c * c2.y + d * p1.y,
  };
}

/**
 * 中心线细分：每段按三次贝塞尔采样 SUBDIV 个子样本。
 * 有控制柄的端点用显式柄；缺失的一侧用 Catmull-Rom 推导（标准 1/6 张力，
 * 与 core/reference.ts 的 smoothClosed 语义一致），因此「部分带柄」的点列也能圆润衔接。
 * 线宽由相邻两点的有效宽度按 smoothstep 插值，避免线宽在锚点处出现折角。
 */
export function variableStrokeSamples(
  points: PathPoint[], base: number, variance: number, mode: WidthMode = 'curvature',
): StrokeSample[] {
  const n = Array.isArray(points) ? points.length : 0;
  if (n === 0) return [];
  const m: WidthMode = mode === 'pressure' ? 'pressure' : 'curvature';
  const widths = widthsFor(points, base, variance, m);
  if (n === 1) { const p = coord(points[0]); return [{ x: p.x, y: p.y, width: widths[0] }]; }
  const geom = contourGeom(points);
  const segCount = geom.closed ? n : n - 1;
  const out: StrokeSample[] = [];
  for (let i = 0; i < segCount; i++) {
    const j = (i + 1) % n;
    const p0 = coord(points[i]), p1 = coord(points[j]);
    const prev = geom.closed ? coord(points[(i - 1 + n) % n]) : (i > 0 ? coord(points[i - 1]) : p0);
    const next = geom.closed ? coord(points[(i + 2) % n]) : (i + 2 < n ? coord(points[i + 2]) : p1);
    // Catmull-Rom → 三次贝塞尔控制点（缺柄时的回退）
    const cr1 = { x: p0.x + (p1.x - prev.x) / 6, y: p0.y + (p1.y - prev.y) / 6 };
    const cr2 = { x: p1.x - (next.x - p0.x) / 6, y: p1.y - (next.y - p0.y) / 6 };
    const c1 = controlPoint(points[i], 'out', cr1);
    const c2 = controlPoint(points[j], 'in', cr2);
    const w0 = widths[i], w1 = widths[j];
    for (let k = 0; k < SUBDIV; k++) {
      const t = k / SUBDIV;
      const q = cubic(p0, c1, c2, p1, t);
      const u = t * t * (3 - 2 * t);
      out.push({ x: q.x, y: q.y, width: w0 + (w1 - w0) * u });
    }
  }
  // 闭合轮廓的最后一段已回到首点附近，无需补点；开放轮廓补上末端锚点
  if (!geom.closed) {
    const p = coord(points[n - 1]);
    out.push({ x: p.x, y: p.y, width: widths[n - 1] });
  }
  return out;
}

/** 逐采样点的单位法线：相邻点中心差分的切线旋转 90° 得到 */
function unitNormals(samples: StrokeSample[], closed: boolean): Pt[] {
  const n = samples.length;
  const raw: Pt[] = [];
  for (let i = 0; i < n; i++) {
    const a = closed ? (i - 1 + n) % n : Math.max(0, i - 1);
    const b = closed ? (i + 1) % n : Math.min(n - 1, i + 1);
    const tx = samples[b].x - samples[a].x, ty = samples[b].y - samples[a].y;
    const len = Math.hypot(tx, ty);
    raw.push(len < EPS ? { x: 0, y: 0 } : { x: -ty / len, y: tx / len });
  }
  // 退化切线（重复点）：用最近的有效法线补齐，闭合时正反各扫一遍保证首尾都有参照
  let last: Pt = { x: 0, y: 1 };
  for (let i = 0; i < n; i++) {
    if (Math.hypot(raw[i].x, raw[i].y) < 0.5) raw[i] = { ...last };
    else last = raw[i];
  }
  if (closed) for (let i = n - 1; i >= 0; i--) {
    if (Math.hypot(raw[i].x, raw[i].y) < 0.5) raw[i] = { ...last };
    else last = raw[i];
  }
  // 3 点 [1,2,1] 平滑并归一，抑制采样噪声导致的法线抖动
  const pick = (j: number): Pt => closed ? raw[(j + n) % n] : raw[clamp(j, 0, n - 1)];
  const ns = raw.map((c, i) => {
    const p = pick(i - 1), q = pick(i + 1);
    const x = p.x + 2 * c.x + q.x, y = p.y + 2 * c.y + q.y;
    const len = Math.hypot(x, y);
    return len < EPS ? { x: c.x, y: c.y } : { x: x / len, y: y / len };
  });
  // 方向一致性：尖角处法线若翻转会让带状自交，按前一点校正
  for (let i = 1; i < n; i++) {
    if (ns[i].x * ns[i - 1].x + ns[i].y * ns[i - 1].y < 0) ns[i] = { x: -ns[i].x, y: -ns[i].y };
  }
  // 闭合轮廓：显式把首尾法线对齐（取平均后归一化），消除接缝处的错位
  if (closed && n > 2) {
    const x = ns[0].x + ns[n - 1].x, y = ns[0].y + ns[n - 1].y;
    const len = Math.hypot(x, y);
    if (len > EPS) {
      const u = { x: x / len, y: y / len };
      ns[0] = u; ns[n - 1] = { ...u };
    }
  }
  return ns;
}

/**
 * 中心线采样点 → 带宽多边形：一侧 p + n·w/2 正序，另一侧 p − n·w/2 逆序。
 * 闭合时两侧各自成环、方向相反，用单一子路径即可按非零填充规则得到环带（首尾法线已对齐）；
 * 开放时首尾两侧由填充隐式收口形成端帽。顶点数恒为 2 × samples.length。
 */
export function variableStrokePath(samples: StrokeSample[], closed: boolean): Array<{ x: number; y: number }> {
  const n = Array.isArray(samples) ? samples.length : 0;
  if (n === 0) return [];
  const ns = unitNormals(samples, closed);
  const plus: Pt[] = [], minus: Pt[] = [];
  for (let i = 0; i < n; i++) {
    const s = samples[i];
    const w = Math.max(0, finite(s.width, 0)) / 2;
    const x = finite(s.x, 0), y = finite(s.y, 0);
    plus.push({ x: x + ns[i].x * w, y: y + ns[i].y * w });
    minus.push({ x: x - ns[i].x * w, y: y - ns[i].y * w });
  }
  minus.reverse();
  return [...plus, ...minus];
}

/**
 * 一次 fill 画出带状多边形：只设置 fillStyle，不改 lineWidth/strokeStyle/lineJoin/lineCap。
 * closed=true 显式 closePath 封口；closed=false 不封口，由 fill 隐式收口（首尾不闭合）。
 */
export function drawVariableStroke(ctx: StrokeCtx, samples: StrokeSample[], color: string, closed: boolean): void {
  const poly = variableStrokePath(samples, closed);
  if (poly.length < 3) return;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(poly[0].x, poly[0].y);
  for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i].x, poly[i].y);
  if (closed) ctx.closePath();
  ctx.fill();
}
