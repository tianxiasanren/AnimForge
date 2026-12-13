/**
 * P9 · 缺口 5：语义 ROI —— 把「描摹色块」绑定到经典角色规格的部件语义
 *
 * P6 的 traceFrame() 产出 TracedRegion（只有 color / points / area / bbox），
 * P7 的 trackRegions() 产出 TrackedPart（role 只是 part_0 / part_1… 的无语义编号）。
 * 本模块补上中间的语义层：
 *   1) detectRois：去背景 / 去碎屑后，按扩张 bbox 做并查集连通聚类，得到「角色级」ROI；
 *   2) classifyRole：以「ROI 内相对面积、相对垂直位置、长宽比、明度/饱和度、
 *      与 ROI 主色的色差、是否被更大色块包含」为特征做加权打分，取最高分角色，
 *      并用「第一/第二名分差」归一化出可信度，避免恒定置信度；
 *   3) bindSemanticRoles / bindTrackedParts：把区域或跨帧部件轨迹映射到
 *      head / eye / mouth / ear / body / arm / leg / tail 等语义角色，
 *      使色块能真正挂到经典角色规格（characters.ts / classic.ts）的部件树上；
 *   4) roleHierarchy / roiReport：输出可驱动 rig 绑定的层级与量化覆盖率报告。
 *
 * 全部为确定性纯函数：无随机数、无 IO、不依赖 MCP / Skia / ffmpeg，
 * 只 type-only import 上游两个模块的类型；脏参数与空输入一律有限性兜底。
 * 工程价值：让 AI 复刻参考视频时「知道哪个色块是眼睛、哪个是尾巴」，
 * 从而能把动画、绑定、口型、表情等规则施加到正确的部件上，而不是一堆无名色块。
 */

import type { TracedRegion, PathPoint } from './reference.js';
import type { TrackedPart } from './vectorTrack.js';

/** 经典角色规格能消费的语义角色（顺序同时用作打分平局时的稳定次序） */
export type SemanticRole =
  | 'background' | 'body' | 'head' | 'eye' | 'pupil' | 'mouth' | 'ear' | 'nose'
  | 'brow' | 'arm' | 'leg' | 'hand' | 'foot' | 'tail' | 'prop' | 'fx';

export interface RoiBox { minX: number; minY: number; maxX: number; maxY: number }
export interface RoiCluster {
  id: string;
  bbox: RoiBox;
  center: { x: number; y: number };
  /** 该 ROI 包含的原始 regions 下标（升序，保留原数组下标便于回写） */
  regionIndexes: number[];
  area: number;
  color: string;
}
export interface RoiBinding {
  regionIndex: number;
  partId?: string;
  role: SemanticRole;
  confidence: number;
  parentRole?: SemanticRole;
  anchor: { x: number; y: number };
  bbox: RoiBox;
  color: string;
  area: number;
}
export interface SemanticRoiResult {
  rois: RoiCluster[];
  bindings: RoiBinding[];
  roles: SemanticRole[];
  confidence: number;
  hierarchy: Array<{ role: SemanticRole; parent: SemanticRole | null; count: number }>;
}
export interface SemanticRoiOptions {
  /** 剔除的碎屑面积下限；不传时按画面比例自适应 */
  minArea?: number;
  /** 最多 ROI 数，默认 6 */
  maxRois?: number;
  /** bbox 扩张间距（工程像素），默认 24，按画面对角线自适应 */
  clusterGap?: number;
  /** 面积占全图超过该比例视为背景，默认 0.55 */
  backgroundRatio?: number;
  /** 近色判定容差（RGB 欧氏），默认 60；也用于聚类与色差打分 */
  colorTolerance?: number;
  /** ROI 上部多大比例算「头部区」，默认 0.42 */
  headRatio?: number;
}

/**
 * 语义角色的父层级：head 挂 body，五官挂 head，hand 挂 arm、foot 挂 leg。
 * 导出给引擎做 rig / attachTo 解析消费（与 classic.ts 的 attachTo='head' 同构）。
 */
export const ROLE_PARENT: Record<SemanticRole, SemanticRole | null> = {
  background: null,
  body: null,
  head: 'body',
  eye: 'head',
  pupil: 'head',
  mouth: 'head',
  ear: 'head',
  nose: 'head',
  brow: 'head',
  arm: 'body',
  leg: 'body',
  hand: 'arm',
  foot: 'leg',
  tail: 'body',
  prop: null,
  fx: null,
};

/** 稳定次序：层级深度（root 在前）与打分平局都依赖它 */
const ROLE_ORDER: readonly SemanticRole[] = [
  'background', 'body', 'head', 'arm', 'leg', 'tail', 'ear', 'eye', 'pupil',
  'brow', 'nose', 'mouth', 'hand', 'foot', 'prop', 'fx',
];

const EPS = 1e-9;
const MAX_RGB_DIST = Math.sqrt(3) * 255;
const ROLE_SET = new Set<string>(ROLE_ORDER);

const finite = (v: number | undefined, fallback = 0): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const clamp01 = (v: number): number => (Number.isFinite(v) ? clamp(v, 0, 1) : 0);
const safeNum = (v: number): number => (Number.isFinite(v) ? v : 0);

/** 解析 #RGB / #RRGGBB（可不带 #），失败按纯黑处理，保证脏数据也能确定性输出 */
function parseColor(color: unknown): [number, number, number] {
  if (typeof color !== 'string') return [0, 0, 0];
  let s = color.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(s)) s = s[0]! + s[0]! + s[1]! + s[1]! + s[2]! + s[2]!;
  if (!/^[0-9a-fA-F]{6}$/.test(s)) return [0, 0, 0];
  return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)];
}

function colorDistance(a: unknown, b: unknown): number {
  const x = parseColor(a), y = parseColor(b);
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}

/** bbox 的四个分量必须全为有限数，否则视为无效域（NaN / Infinity 不能参与几何计算） */
function validBox(b: unknown): b is RoiBox {
  if (!b || typeof b !== 'object') return false;
  const o = b as Record<string, unknown>;
  return ['minX', 'minY', 'maxX', 'maxY'].every(
    k => typeof o[k] === 'number' && Number.isFinite(o[k] as number),
  );
}

/** 规范化 bbox：分量有限兜底 + 交换反转的 min/max */
function safeBox(b: unknown): RoiBox {
  if (!validBox(b)) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  let { minX, minY, maxX, maxY } = b;
  if (maxX < minX) { const t = minX; minX = maxX; maxX = t; }
  if (maxY < minY) { const t = minY; minY = maxY; maxY = t; }
  return { minX, minY, maxX, maxY };
}
const boxW = (b: RoiBox): number => Math.max(0, b.maxX - b.minX);
const boxH = (b: RoiBox): number => Math.max(0, b.maxY - b.minY);
const boxArea = (b: RoiBox): number => boxW(b) * boxH(b);
const boxCenter = (b: RoiBox): { x: number; y: number } =>
  ({ x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 });
const unionBox = (a: RoiBox, b: RoiBox): RoiBox => ({
  minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY),
  maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY),
});
/** a 是否（含边界容差）包含 b */
function containsBox(a: RoiBox, b: RoiBox, tol = 0): boolean {
  return b.minX >= a.minX - tol && b.minY >= a.minY - tol
    && b.maxX <= a.maxX + tol && b.maxY <= a.maxY + tol;
}

interface WorkRegion { index: number; box: RoiBox; area: number; color: string }

/** 清洗上游数据：保留原下标，面积缺失时回退到 bbox 面积 */
function workRegions(regions: TracedRegion[]): WorkRegion[] {
  if (!Array.isArray(regions)) return [];
  const out: WorkRegion[] = [];
  for (let i = 0; i < regions.length; i++) {
    const r = regions[i];
    if (!r || !validBox(r?.bbox)) continue;
    const box = safeBox(r.bbox);
    const a = finite(typeof r.area === 'number' ? r.area : undefined, NaN);
    out.push({
      index: i,
      box,
      area: Math.max(0, Number.isFinite(a) ? a : boxArea(box)),
      color: typeof r.color === 'string' ? r.color : '#000000',
    });
  }
  return out;
}

function sceneBox(work: WorkRegion[]): RoiBox {
  let b: RoiBox = { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  if (!work.length) return b;
  b = { ...work[0]!.box };
  for (let i = 1; i < work.length; i++) b = unionBox(b, work[i]!.box);
  return b;
}

interface ResolvedOptions {
  minArea: number;
  maxRois: number;
  clusterGap: number;
  backgroundRatio: number;
  colorTolerance: number;
  headRatio: number;
}

/** 所有配置项统一 clamp / 有限性兜底，自适应项按当前画面尺寸推导，脏配置也确定性 */
function resolveOptions(opts: SemanticRoiOptions | undefined, work: WorkRegion[]): ResolvedOptions {
  const o = (opts && typeof opts === 'object' ? opts : {}) as SemanticRoiOptions;
  const sc = sceneBox(work);
  const sceneDiag = Math.hypot(boxW(sc), boxH(sc));
  const sceneArea = Math.max(boxArea(sc), EPS);
  const maxRois = clamp(Math.floor(finite(o.maxRois, 6)), 0, 64);
  const autoGap = 24 * clamp(sceneDiag / 1200, 0.25, 3);
  const hasGap = typeof o.clusterGap === 'number' && Number.isFinite(o.clusterGap);
  const hasMinArea = typeof o.minArea === 'number' && Number.isFinite(o.minArea);
  return {
    minArea: clamp(hasMinArea ? o.minArea! : Math.max(1, sceneArea * 0.0003), 0, sceneArea),
    maxRois,
    clusterGap: clamp(hasGap ? o.clusterGap! : autoGap, 0, Math.max(64, sceneDiag)),
    backgroundRatio: clamp(finite(o.backgroundRatio, 0.55), 0.01, 0.999),
    colorTolerance: clamp(finite(o.colorTolerance, 60), 0, MAX_RGB_DIST),
    headRatio: clamp(finite(o.headRatio, 0.42), 0.1, 0.9),
  };
}

/**
 * 背景域判定：面积占全图超阈值，或 bbox 近乎铺满画面且面积也不小 → 背景。
 * 「全图」用所有区域 bbox 的并集近似（内核无画布尺寸），与 vectorTrack 的处理一致。
 */
function isBackgroundRegion(w: WorkRegion, sceneArea: number, bgRatio: number): boolean {
  const areaCover = w.area / Math.max(sceneArea, EPS);
  const boxCover = boxArea(w.box) / Math.max(sceneArea, EPS);
  return areaCover > bgRatio || (boxCover > bgRatio + 0.2 && areaCover > bgRatio * 0.5);
}

/**
 * 1) ROI 检测：
 *  - 先剔除超大背景域与极碎小域（minArea 可自适应）；
 *  - 剩余域的 bbox 各向扩张 clusterGap 后做并查集合并（重叠 / 邻近即连通）；
 *    近色（色差 ≤ colorTolerance）用全间距，异色只保留 1/4 间距，避免把两个角色粘成一团；
 *  - 按面积降序取前 maxRois，id 重新编号为 roi_0…；
 *  - center 为成员域 bbox 中心的面积加权中心，color 为面积最大成员的主色。
 */
export function detectRois(regions: TracedRegion[], opts: SemanticRoiOptions = {}): RoiCluster[] {
  const work = workRegions(regions);
  if (!work.length) return [];
  const cfg = resolveOptions(opts, work);
  if (cfg.maxRois === 0) return [];
  const sceneArea = Math.max(boxArea(sceneBox(work)), EPS);
  const kept = work.filter(w => w.area >= cfg.minArea && !isBackgroundRegion(w, sceneArea, cfg.backgroundRatio));
  if (!kept.length) return [];

  // 并查集：union 时始终挂到较小的根索引，保证结果与输入顺序无关的确定性
  const n = kept.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r]!;
    while (parent[x] !== r) { const nx = parent[x]!; parent[x] = r; x = nx; }
    return r;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a), rb = find(b);
    if (ra === rb) return;
    if (ra < rb) parent[rb] = ra; else parent[ra] = rb;
  };
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    // 近色用完整扩张间距，异色收缩到 1/4，避免把相邻的两个角色粘成一团
    const g = colorDistance(kept[i]!.color, kept[j]!.color) <= cfg.colorTolerance
      ? cfg.clusterGap : cfg.clusterGap * 0.25;
    const a = kept[i]!.box, b = kept[j]!.box;
    const overlapX = Math.min(a.maxX + g, b.maxX + g) - Math.max(a.minX - g, b.minX - g);
    const overlapY = Math.min(a.maxY + g, b.maxY + g) - Math.max(a.minY - g, b.minY - g);
    if (overlapX >= 0 && overlapY >= 0) union(i, j);
  }

  const groups = new Map<number, WorkRegion[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    const arr = groups.get(root) ?? [];
    arr.push(kept[i]!);
    groups.set(root, arr);
  }

  const clusters: RoiCluster[] = [];
  for (const members of groups.values()) {
    let bbox = { ...members[0]!.box };
    let area = 0, wx = 0, wy = 0;
    let dominant = members[0]!;
    for (const m of members) {
      bbox = unionBox(bbox, m.box);
      area += m.area;
      const c = boxCenter(m.box);
      wx += c.x * m.area; wy += c.y * m.area;
      if (m.area > dominant.area) dominant = m;
    }
    const wsum = Math.max(area, EPS);
    clusters.push({
      id: '',
      bbox,
      center: { x: safeNum(wx / wsum), y: safeNum(wy / wsum) },
      regionIndexes: members.map(m => m.index).sort((a, b) => a - b),
      area,
      color: dominant.color,
    });
  }
  clusters.sort((a, b) => b.area - a.area || a.regionIndexes[0]! - b.regionIndexes[0]!);
  return clusters.slice(0, cfg.maxRois).map((c, i) => ({ ...c, id: `roi_${i}` }));
}

/** ROI 的「像不像角色」程度：成员多、形状紧凑、占画面有份量 → 更像角色（否则更像道具/特效 ROI） */
function characterLikelihood(roi: RoiCluster, sceneArea: number): number {
  const rb = safeBox(roi?.bbox);
  const rw = Math.max(boxW(rb), EPS), rh = Math.max(boxH(rb), EPS);
  const compact = 1 - clamp01(Math.abs(Math.log2(rw / rh)) / 2.5);
  const area = Math.max(0, finite(typeof roi?.area === 'number' ? roi.area : undefined, boxArea(rb)));
  const share = clamp01((area / Math.max(sceneArea, EPS)) * 6);
  const members = clamp01(((Array.isArray(roi?.regionIndexes) ? roi.regionIndexes.length : 1) - 1) / 5);
  return clamp01(0.12 + 0.34 * members + 0.30 * compact + 0.24 * share);
}

function zeroScores(): Record<SemanticRole, number> {
  return {
    background: 0, body: 0, head: 0, eye: 0, pupil: 0, mouth: 0, ear: 0, nose: 0,
    brow: 0, arm: 0, leg: 0, hand: 0, foot: 0, tail: 0, prop: 0, fx: 0,
  };
}

/**
 * 2) 单区域语义分类（加权打分规则引擎）。
 * 特征：ROI 内相对面积 rel、相对垂直位置 vy、相对水平位置 vx、长宽比、
 *       明度 / 饱和度、与 ROI 主色的色差（按 colorTolerance 归一）、
 *       是否被更大色块的 bbox 包含（面部细节的强信号）。
 * 置信度由「第一名与第二名的分差 / 第一名分数」归一化得到，故必然随特征变化。
 */
export function classifyRole(
  region: TracedRegion,
  roi: RoiCluster,
  all: TracedRegion[],
  opts: SemanticRoiOptions = {},
): { role: SemanticRole; confidence: number; parentRole?: SemanticRole } {
  const work = workRegions(all);
  const cfg = resolveOptions(opts, work);
  const box = safeBox(region?.bbox);
  const w = boxW(box), h = boxH(box);
  const rw = Math.max(boxW(safeBox(roi?.bbox)), EPS), rh = Math.max(boxH(safeBox(roi?.bbox)), EPS);
  const roiBox = safeBox(roi?.bbox);
  const c = boxCenter(box);
  const vx = clamp01((c.x - roiBox.minX) / rw);
  const vy = clamp01((c.y - roiBox.minY) / rh);
  const rawArea = typeof region?.area === 'number' && Number.isFinite(region.area) ? region.area : boxArea(box);
  const area = Math.max(0, rawArea);
  const roiArea = Math.max(0, finite(typeof roi?.area === 'number' ? roi.area : undefined, boxArea(roiBox)));
  const rel = clamp01(area / Math.max(roiArea, EPS));
  const sceneArea = Math.max(boxArea(sceneBox(work)), EPS);

  const ar = clamp(Math.max(w, h) / Math.max(Math.min(w, h), EPS), 1, 100);
  const horiz = w / Math.max(h, EPS), vert = h / Math.max(w, EPS);
  const [r, g, b] = parseColor(region?.color);
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  const sat = mx > 0 ? (mx - mn) / mx : 0;
  const dark = 1 - lum;
  const contrast = clamp01(colorDistance(region?.color, roi?.color) / Math.max(cfg.colorTolerance, EPS));

  // 被更大色块包含：取包含者中面积最大者，并判断它是否像「头部」（上部 + 紧凑）
  let container: WorkRegion | null = null;
  for (const other of work) {
    if (other.area <= area * 1.15 || boxArea(other.box) <= boxArea(box) * 1.05) continue;
    if (!containsBox(other.box, box, Math.max(1, cfg.clusterGap * 0.1))) continue;
    if (!container || other.area > container.area) container = other;
  }
  const isContained = container !== null;
  const containerCenter = container ? boxCenter(container.box) : c;
  const containerVy = clamp01((containerCenter.y - roiBox.minY) / rh);
  const containerAr = container
    ? clamp(Math.max(boxW(container.box), boxH(container.box)) / Math.max(Math.min(boxW(container.box), boxH(container.box)), EPS), 1, 100)
    : 100;
  const headContainer = isContained && containerVy < cfg.headRatio && containerAr < 2.6;
  const charLike = characterLikelihood(roi, sceneArea);
  /** 面部块在「头形包含者」内部的相对高度：区分眉（上）/ 眼（中）/ 嘴（下） */
  const faceVy = container
    ? clamp01((c.y - container.box.minY) / Math.max(boxH(container.box), EPS))
    : clamp01(vy / cfg.headRatio);
  /** 只有「上部且紧凑」的包含者才算头形，身体内的小块不能被当成五官；
   *  被头形大块包住时头部区证据改用面部内部坐标，避免 ROI 过高稀释五官信号 */
  const innerFace = headContainer;

  // 复用的形状 / 位置因子
  const headZone = innerFace
    ? clamp01(1 - faceVy * 0.6)
    : clamp01((cfg.headRatio - vy) / cfg.headRatio);
  const faceZone = headZone * (innerFace ? 1 : 0.55);
  const tiny = clamp01(1 - rel / 0.10);
  const small = clamp01(1 - rel / 0.30);
  const big = clamp01((rel - 0.18) / 0.5);
  const compact = clamp01((2.4 - ar) / 1.6);
  const slender = clamp01((ar - 2.2) / 2.3);
  const verySlender = clamp01((ar - 2.9) / 1.6);
  const sideFactor = clamp01((Math.abs(vx - 0.5) * 2 - 0.35) / 0.65);
  const faceDetail = faceZone * small * (innerFace ? 1 : isContained ? 0.8 : 0.6);
  const elongH = clamp01((horiz - 1.6) / 2.0);
  const elongV = clamp01((vert - 1.2) / 1.8);
  const lowerFace = clamp01((faceVy - 0.5) / 0.5);
  const upperFace = clamp01((0.5 - faceVy) / 0.5);
  const coverage = Math.max(area, boxArea(box)) / sceneArea;
  /** 靠后 + 极细长 + 中下部 = 尾巴特征；用于增强 tail 并压制 arm */
  const tailness = verySlender * sideFactor * clamp01((vy - 0.3) / 0.4);
  /** 被更大色块包含的小块属于面部细节，不应再判成四肢 / 手脚 */
  const limbGuard = innerFace ? 0.12 : 1;

  const s = zeroScores();
  // 背景：覆盖全图的大块
  s.background += 3.0 * clamp01((coverage - cfg.backgroundRatio) / Math.max(1 - cfg.backgroundRatio, EPS));
  // 头部：ROI 上部的大而紧凑块
  s.head += 1.8 * headZone * big + 0.9 * headZone * compact + 0.45 * (isContained ? 0 : 1) * headZone * big
    + 0.35 * charLike * big * headZone;
  // 身体：中部最大的紧凑块
  s.body += 1.7 * big * (1 - clamp01(Math.abs(vy - 0.62) / 0.62)) + 0.7 * compact * big
    + 0.4 * charLike * big * (1 - headZone);
  // 眼 / 瞳：头部内小而暗 / 高对比的块（被包含是强信号）；横向细长块不像眼睛
  const roundEye = 1 - 0.6 * elongH;
  s.eye += faceDetail * (0.9 * dark + 0.9 * contrast + 0.35) * (1 + 0.6 * upperFace) * roundEye;
  s.pupil += tiny * faceDetail * (1.5 * dark + 0.8 * contrast) * roundEye;
  // 嘴 / 眉：头部内横向细长块，按面部内部高度区分（下半脸为嘴、上半脸为眉）
  const stripe = faceDetail * elongH;
  s.mouth += stripe * (0.8 + 1.0 * lowerFace + 0.4 * dark);
  s.brow += stripe * (0.7 + 1.0 * upperFace + 0.5 * dark);
  // 耳：头部两侧上方的纵向细长块，通常不被包含
  s.ear += headZone * sideFactor * elongV * (1 - 0.3 * compact) * (isContained ? 0.3 : 1) * (1.5 + 0.6 * big);
  // 鼻：面部中心小而圆、偏亮的块
  s.nose += faceDetail * compact * (1 - Math.abs(vx - 0.5) * 2) * (0.6 + 0.5 * (1 - dark));
  // 四肢 / 尾：细长且长宽比 > 2.2，尾部要求「靠后 + 极细长」
  const limb = slender * (0.6 + 0.8 * charLike) * limbGuard;
  s.arm += limb * (0.9 * clamp01(1 - Math.abs(vy - 0.5) * 1.6)
    + 0.5 * clamp01((horiz - 1) / 3) + 0.6 * sideFactor)
    * (1 - 0.6 * clamp01((vy - 0.7) / 0.3)) * (1 - 0.6 * verySlender * sideFactor);
  s.leg += limb * (1.2 * clamp01((vy - 0.45) / 0.45) + 0.9 * clamp01((vert - 1.5) / 2.5));
  s.tail += 2.2 * tailness * (0.9 + 0.6 * clamp01((vy - 0.35) / 0.5)) * (0.7 + 0.7 * charLike)
    + 0.5 * tailness;
  // 很小的圆块 → 手 / 脚（按上下与侧向位置区分）
  s.hand += tiny * compact * (0.9 * sideFactor + 0.4 * clamp01((vy - 0.3) / 0.4))
    * (0.7 + 0.6 * charLike) * limbGuard;
  s.foot += tiny * compact * clamp01((vy - 0.65) / 0.35) * (0.9 + 0.4 * sideFactor) * limbGuard;
  // 非角色 ROI 内的大块 → prop；小而高饱和的游离块 → fx
  s.prop += (1 - charLike) * (1.1 * big + 0.5 * rel) + 0.25 * (1 - charLike) * compact;
  s.fx += tiny * sat * (0.5 + 0.6 * sideFactor) * (0.4 + 0.6 * (1 - charLike)) * (isContained ? 0.3 : 1);

  // 取最高分；平局按 ROLE_ORDER 稳定次序
  let role: SemanticRole = 'prop';
  let best = -Infinity;
  for (const cand of ROLE_ORDER) {
    const v = s[cand];
    if (v > best + EPS) { best = v; role = cand; }
  }
  const ranked = ROLE_ORDER.map(cand => s[cand]).sort((a, b) => b - a);
  const top = ranked[0] ?? 0, second = ranked[1] ?? 0;
  // 分差归一化：差距越大越可信；无任何证据时给最低可信度并回退到 prop
  const confidence = top > EPS
    ? clamp01(0.28 + 0.62 * (top - second) / top + 0.10 * clamp01(top / 2.5))
    : 0.12;
  if (!(top > EPS)) role = 'prop';
  const parentRole = ROLE_PARENT[role];
  return parentRole ? { role, confidence, parentRole } : { role, confidence };
}

/** 3) 每个原始区域找所属 ROI：bbox 中心落在 ROI 内优先，否则取中心距最近者 */
function roiForBox(box: RoiBox, rois: RoiCluster[]): RoiCluster | null {
  if (!rois.length) return null;
  const c = boxCenter(box);
  for (const roi of rois) if (containsBox(safeBox(roi.bbox), box)) return roi;
  for (const roi of rois) {
    const b = safeBox(roi.bbox);
    if (c.x >= b.minX && c.x <= b.maxX && c.y >= b.minY && c.y <= b.maxY) return roi;
  }
  let best = rois[0]!, bd = Infinity;
  for (const roi of rois) {
    const rc = boxCenter(safeBox(roi.bbox));
    const d = Math.hypot(c.x - rc.x, c.y - rc.y);
    if (d < bd - EPS) { bd = d; best = roi; }
  }
  return best;
}

/** 锚点优先用轮廓锚点质心（更贴近真实部件重心），无有效轮廓时回退 bbox 中心 */
function anchorOf(region: TracedRegion, box: RoiBox): { x: number; y: number } {
  const pts: PathPoint[] | undefined = region?.points;
  if (Array.isArray(pts) && pts.length >= 3) {
    let sx = 0, sy = 0, n = 0;
    for (const p of pts) {
      if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) { sx += p.x; sy += p.y; n++; }
    }
    if (n >= 3) return { x: safeNum(sx / n), y: safeNum(sy / n) };
  }
  return boxCenter(box);
}

/** 3) 全量绑定：regionIndex 保留原数组下标，roles 去重，confidence 为平均置信度 */
export function bindSemanticRoles(regions: TracedRegion[], opts: SemanticRoiOptions = {}): SemanticRoiResult {
  const empty: SemanticRoiResult = { rois: [], bindings: [], roles: [], confidence: 0, hierarchy: [] };
  if (!Array.isArray(regions) || !regions.length) return empty;
  const rois = detectRois(regions, opts);
  if (!rois.length) return { ...empty, rois };
  const bindings: RoiBinding[] = [];
  for (let i = 0; i < regions.length; i++) {
    const r = regions[i]!;
    const box = validBox(r?.bbox) ? safeBox(r.bbox) : { minX: 0, minY: 0, maxX: 0, maxY: 0 };
    const roi = roiForBox(box, rois);
    if (!roi) continue;
    const cls = classifyRole(r ?? ({ color: '#000000', points: [], area: 0, bbox: box } as TracedRegion), roi, regions, opts);
    const area = Math.max(0, typeof r?.area === 'number' && Number.isFinite(r.area) ? r.area : boxArea(box));
    const b: RoiBinding = {
      regionIndex: i,
      role: cls.role,
      confidence: cls.confidence,
      anchor: anchorOf(r, box),
      bbox: { ...box },
      color: typeof r?.color === 'string' ? r.color : '#000000',
      area,
    };
    if (cls.parentRole) b.parentRole = cls.parentRole;
    bindings.push(b);
  }
  const roles = ROLE_ORDER.filter(role => bindings.some(b => b.role === role));
  const confidence = bindings.length
    ? clamp01(safeNum(bindings.reduce((sum, b) => sum + b.confidence, 0) / bindings.length))
    : 0;
  return { rois, bindings, roles, confidence, hierarchy: roleHierarchy(bindings) };
}

/** 闭合锚点折线鞋带面积，用于把 PartKey 还原成具备 area 的伪 TracedRegion */
function polygonArea(points: PathPoint[] | undefined): number {
  if (!Array.isArray(points) || points.length < 3) return 0;
  const pts = points.filter((p): p is PathPoint => !!p && Number.isFinite(p.x) && Number.isFinite(p.y));
  if (pts.length < 3) return 0;
  let acc = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!, q = pts[(i + 1) % pts.length]!;
    acc += p.x * q.y - q.x * p.y;
  }
  return Math.abs(acc) / 2;
}

/**
 * 4) 跨帧部件轨迹 → 语义角色。
 * 用每个 part 首个 key 的 bbox / color / points 构造伪 TracedRegion，
 * 复用 detectRois + classifyRole；part_N 这类无语义 role 由此升级为角色部件。
 * 若上游 role 本身已是语义角色（如引擎手工标注过），则保留并给高可信度。
 */
export function bindTrackedParts(
  parts: TrackedPart[],
  opts: SemanticRoiOptions = {},
): Array<{ role: string; semanticRole: SemanticRole; confidence: number; parentRole?: SemanticRole }> {
  if (!Array.isArray(parts)) return [];
  const pseudo: TracedRegion[] = [];
  const boxes: RoiBox[] = [];
  for (const part of parts) {
    const keys = part?.keys;
    const key = Array.isArray(keys) ? keys[0] : undefined;
    const box = safeBox(key?.bbox);
    boxes.push(box);
    const rawPts = key?.points;
    const pts: PathPoint[] = Array.isArray(rawPts) ? rawPts : [];
    pseudo.push({
      color: typeof key?.color === 'string' ? key.color : (typeof part?.color === 'string' ? part.color : '#000000'),
      points: pts,
      area: polygonArea(pts) || boxArea(box),
      bbox: box,
    });
  }
  if (!pseudo.length) return [];
  const rois = detectRois(pseudo, opts);
  return parts.map((part, i) => {
    const role = typeof part?.role === 'string' ? part.role : '';
    const known = ROLE_SET.has(role) ? role as SemanticRole : null;
    const roi = rois.length ? roiForBox(boxes[i]!, rois) : null;
    const cls = roi
      ? classifyRole(pseudo[i]!, roi, pseudo, opts)
      : { role: 'prop' as SemanticRole, confidence: 0 };
    const semanticRole = known ?? cls.role;
    const confidence = known ? Math.max(0.9, cls.confidence) : cls.confidence;
    const parentRole = ROLE_PARENT[semanticRole];
    return parentRole
      ? { role, semanticRole, confidence, parentRole }
      : { role, semanticRole, confidence };
  });
}

/** 角色的层级深度：root 为 0，head 为 1，五官为 2，终端（手/脚）为 2 */
function roleDepth(role: SemanticRole): number {
  let d = 0, cur: SemanticRole | null = role;
  const seen = new Set<SemanticRole>();
  while (cur && !seen.has(cur) && d < 16) {
    seen.add(cur);
    d++;
    cur = ROLE_PARENT[cur];
  }
  return d;
}

/**
 * 5) 层级统计：按 ROLE_PARENT 汇总 bindings 中每个角色的出现次数并给出父角色；
 * 被引用但未出现的父角色补 count:0 项（保证 rig 能拿到完整骨架），
 * 最后按层级深度排序（root 在前），同深度按 ROLE_ORDER 稳定排列。
 */
export function roleHierarchy(
  bindings: RoiBinding[],
): Array<{ role: SemanticRole; parent: SemanticRole | null; count: number }> {
  if (!Array.isArray(bindings) || !bindings.length) return [];
  const counts = new Map<SemanticRole, number>();
  for (const b of bindings) {
    const role = b?.role;
    if (role && ROLE_SET.has(role)) counts.set(role as SemanticRole, (counts.get(role as SemanticRole) ?? 0) + 1);
  }
  // 补齐缺失的祖先链
  for (const role of [...counts.keys()]) {
    let cur = ROLE_PARENT[role];
    let guard = 0;
    while (cur && guard++ < 16) {
      if (!counts.has(cur)) counts.set(cur, 0);
      cur = ROLE_PARENT[cur];
    }
  }
  const order = (r: SemanticRole): number => ROLE_ORDER.indexOf(r);
  return [...counts.entries()]
    .map(([role, count]) => ({ role, parent: ROLE_PARENT[role], count }))
    .sort((a, b) => roleDepth(a.role) - roleDepth(b.role) || order(a.role) - order(b.role));
}

/**
 * 6) 量化报告：coverage = ROI 内已绑定区域面积 / 全部已知区域面积
 * （被 minArea / 背景规则剔除但在 bindings 里仍存在的区域计入分母，不计入分子），
 * 另给 ROI 数、绑定数、平均置信度、各角色计数，全部有限性兜底并 clamp 到 0..1。
 */
export function roiReport(result: SemanticRoiResult): {
  roiCount: number; regionCount: number; coverage: number; avgConfidence: number; byRole: Record<string, number>;
} {
  const rois = Array.isArray(result?.rois) ? result.rois : [];
  const bindings = Array.isArray(result?.bindings) ? result.bindings : [];
  const inRoi = new Set<number>();
  let roiArea = 0;
  for (const roi of rois) {
    if (!roi) continue;
    roiArea += Math.max(0, finite(typeof roi.area === 'number' ? roi.area : undefined, boxArea(safeBox(roi.bbox))));
    if (Array.isArray(roi.regionIndexes)) for (const i of roi.regionIndexes) inRoi.add(i);
  }
  let boundArea = 0, extraArea = 0, confSum = 0;
  const byRole: Record<string, number> = {};
  for (const b of bindings) {
    if (!b) continue;
    const a = Math.max(0, finite(typeof b.area === 'number' ? b.area : undefined, boxArea(safeBox(b.bbox))));
    if (inRoi.has(b.regionIndex)) boundArea += a; else extraArea += a;
    confSum += clamp01(safeNum(b.confidence));
    const key = typeof b.role === 'string' ? b.role : 'unknown';
    byRole[key] = (byRole[key] ?? 0) + 1;
  }
  const totalArea = Math.max(roiArea + extraArea, EPS);
  return {
    roiCount: rois.length,
    regionCount: bindings.length,
    coverage: clamp01(safeNum(boundArea / totalArea)),
    avgConfidence: bindings.length ? clamp01(safeNum(confSum / bindings.length)) : 0,
    byRole,
  };
}
