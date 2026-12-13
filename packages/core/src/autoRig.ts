/**
 * P8 · 描摹色块 → 自动骨架绑定（Auto Rigging）
 *
 * 把 P7 trackRegions() 产出的跨帧部件（TrackedPart）升级为可动画角色：
 *   1) partCenters() 从每个 PartKey 求稳健中心轨迹（按 frame 升序）；
 *   2) 过滤短轨迹、按「平均面积 + 轨迹长度×平均对角线」评分取前 maxBones；
 *   3) 最大面积部件作根，其余以 Prim 式「质心到父骨 rest 最近」建树（父必在前、无环）；
 *   4) 每根骨的 keys 由「本部件中心 → 父部件中心」的连线角相对首帧基准做连续展开，
 *      再减去父骨的世界角度变化，得到「相对父骨」的 FK 局部旋转增量（乘 angleScale）。
 *      这正是 engine 的 RigKey.angles 语义（evalRig: dir = parent.dir + angle + delta），
 *      保证 commands 的 rig.pose 可直接写入且多级链不会重复累积父旋转；
 *      根骨无父，参考取全体部件当帧中心均值（随整体平移，故纯平移不产生伪旋转）。
 *   5) 生成可直接喂给 anim.exec 的 [op, args] 命令数组。
 *
 * 全部为纯函数：不读写磁盘、不调用 MCP / ffmpeg，仅依赖结构化输入输出；
 * 对外部模块一律 `import type`，运行时零依赖。
 *
 * ── 骨架坐标映射（与 rig.ts / evalRig 的真实语义对齐）──────────────────
 * BoneSpec 的 x/y 是「相对父骨骼末端」的偏移，angle 是相对父方向，length 是骨自身长度。
 * 本模块约定：骨 i 从「父部件 rest 中心」指向「本部件 rest 中心」。
 *   · 根骨：x/y = 自身 rest 绝对坐标，angle = 0，length = 0（末端 = origin = 自身 rest）；
 *   · 子骨：x/y = 0,0（正好接在父骨末端），angle = wrap(dir_i − dir_parent)，
 *           length = |rest_i − rest_parent|（即 AutoBone.length）。
 * 于是 evalRig 在 rest 时：parent.ex 恰好 = rest_parent，子骨 origin = rest_parent、
 * 末端 = rest_i，父子链自洽；rotate 时子部件绕父关节转动，符合关节链直觉。
 *
 * ── 集成注意事项（commands 是否需二次解析）────────────────────────────
 * commands 是 [op, args] 二元元组，与 anim.exec({ ops }) 的批处理 DSL 完全同构，
 * anim.exec 内部会把第一个元素注入为 args.op 并逐条 executeCore，无需转换结构。
 * 但以下 3 处含「工程内真实 element id」，调用方必须注入或替换：
 *   · rig.create.root = "$root"：角色根节点（role === "root"）的真实 id。
 *     可前置一条带 meta.as 的命令，如 ["character.create", {...}, { as: "$root" }]，
 *     由 anim.exec 的 resolveRefs 注入 names；或直接把 "$root" 字符串替换为真实 id。
 *   · mesh.weights.element = "$<净化后的 role>"：已绑定柔性网格的部件元素 id，同上注入。
 *   · rig.bind 走 engine 原生 role 解析（characterParts(project, rig.root)[role]），
 *     要求工程内元素 role 与 TrackedPart.role 一致；不一致时把 role 换成 element 真实 id。
 * 另：mesh.weights 是「可选尾段」，仅当该部件在工程内已绑定 P2 柔性网格（element.mesh）
 * 时才应提交，否则 anim.exec 会因 NOT_FOUND 整批回滚 —— 调用方需按需过滤该 op。
 * rig id 固定为 "autoRig"，同一工程重复调用请自行改名避免冲突；rest 坐标与 traceFrame
 * 输出同属工程画布坐标系，若角色根节点带 transform，可把根骨 x/y 平移到局部原点
 * （LBS 的 delta 矩阵与整体平移无关，不影响蒙皮正确性）。
 */

import type { TrackedPart, PartKey } from './vectorTrack.js';
import type { PathPoint } from './reference.js';
import type { BoneSpec } from './types.js';

export interface AutoRigOptions {
  /** 最多骨骼数（= 入选部件数），默认 12 */
  maxBones?: number;
  /** 部件最少 key 数，默认 2 */
  minKeyCount?: number;
  /** 最大面积部件作根，默认 true；false 时取综合评分最高者作根 */
  rootByArea?: boolean;
  /** 角度缩放，默认 1 */
  angleScale?: number;
  /** P9/P10 语义角色映射：part_N → head/eye/tail 等；不传时逐位等价旧行为 */
  roleMap?: Record<string, string>;
}

export interface AutoBone {
  id: string;
  parentId?: string;
  role: string;
  /** 部件首帧中心（工程画布坐标系） */
  rest: { x: number; y: number };
  /** 父 rest → 本 rest 的距离；根骨为 0 */
  length: number;
  /** 相对首帧基准的连续角度增量（度），已乘 angleScale，按 frame 升序 */
  keys: Array<{ frame: number; angle: number }>;
}

export interface AutoRigResult {
  bones: AutoBone[];
  /** [op, args]，可直接作为 anim.exec({ ops }) 的 ops（详见文件头集成说明） */
  commands: Array<[string, Record<string, unknown>]>;
  bindings: Array<{ role: string; boneId: string; weight: number }>;
  rootRole: string | null;
}

type Center = { frame: number; x: number; y: number };
type XY = { x: number; y: number };
type BBoxLike = { minX: number; minY: number; maxX: number; maxY: number };
type Command = [string, Record<string, unknown>];

interface Cand {
  part: TrackedPart;
  role: string;
  centers: Center[];
  rest: XY;
  avgArea: number;
  avgDiag: number;
  trajLen: number;
  /** 面积为主、轨迹长度为辅（轨迹长度×平均对角线换算到面积量纲） */
  score: number;
}

interface Node {
  cand: Cand;
  id: string;
  /** anim.exec 的 $ref 占位符，指向该部件的真实 element id */
  ref: string;
  index: number;
  rest: XY;
  length: number;
  parentId?: string;
}

const DEG = 180 / Math.PI;
const RIG_ID = 'autoRig';
const EPS = 1e-9;

const round3 = (v: number): number => Math.round(v * 1000) / 1000;

function finite(v: unknown, fallback: number): number {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** 归一化到 (-180, 180]，用于跨 ±180° 取最小角差 */
function wrapDeg(d: number): number {
  let v = (d + 180) % 360;
  if (v < 0) v += 360;
  return v - 180;
}

const dist = (a: XY, b: XY): number => Math.hypot(a.x - b.x, a.y - b.y);

/** role → 合法的 $ref / boneId 基名（仅保留 [A-Za-z0-9_]） */
function baseOf(role: string, index: number): string {
  const s = String(role ?? '').replace(/[^A-Za-z0-9_]/g, '_').replace(/^_+/, '');
  return s || `part_${index}`;
}

/** 基名去重，保证同一 role 也不会撞 id */
function unique(base: string, used: Set<string>): string {
  let v = base;
  let n = 1;
  while (used.has(v)) v = `${base}_${n++}`;
  used.add(v);
  return v;
}

/** 锚点质心（points 兜底路径） */
function pointsCentroid(pts: PathPoint[]): XY | null {
  let sx = 0, sy = 0, n = 0;
  for (const p of pts) {
    if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) { sx += p.x; sy += p.y; n++; }
  }
  return n > 0 ? { x: sx / n, y: sy / n } : null;
}

/**
 * 单个 PartKey 的中心：优先 bbox 中心（绕自身中心旋转 / 平移都不变，比轮廓点质心更稳，
 * 且不受描摹采样点数、控制柄影响）；bbox 缺失或退化时回退到锚点质心。
 */
function keyCenter(k: PartKey): XY | null {
  const b: BBoxLike | undefined = k?.bbox;
  const w = b ? Number(b.maxX) - Number(b.minX) : NaN;
  const h = b ? Number(b.maxY) - Number(b.minY) : NaN;
  if (b && Number.isFinite(b.minX) && Number.isFinite(b.minY)
    && Number.isFinite(b.maxX) && Number.isFinite(b.maxY) && w >= 0 && h >= 0) {
    return { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 };
  }
  return Array.isArray(k?.points) ? pointsCentroid(k.points) : null;
}

/**
 * 部件中心轨迹：逐 key 求中心，同 frame 的多个 key 取均值去重，最后按 frame 升序返回。
 * 非法 frame / 无有效中心的 key 会被跳过。
 */
export function partCenters(part: TrackedPart): Array<{ frame: number; x: number; y: number }> {
  const acc = new Map<number, { sx: number; sy: number; n: number }>();
  const keys: PartKey[] = Array.isArray(part?.keys) ? part.keys : [];
  for (const k of keys) {
    if (!k) continue;
    const frame = Number(k.frame);
    if (!Number.isFinite(frame)) continue;
    const c = keyCenter(k);
    if (!c || !Number.isFinite(c.x) || !Number.isFinite(c.y)) continue;
    const e = acc.get(frame) ?? { sx: 0, sy: 0, n: 0 };
    e.sx += c.x; e.sy += c.y; e.n++;
    acc.set(frame, e);
  }
  return [...acc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([frame, e]) => ({ frame, x: round3(e.sx / e.n), y: round3(e.sy / e.n) }));
}

/** roleMap 只替换骨骼/绑定的语义名，不改动 TrackedPart 的原始几何与轨迹 */
function makeCand(part: TrackedPart, roleMap?: Record<string, string>): Cand {
  const centers = partCenters(part);
  const keys: PartKey[] = Array.isArray(part?.keys) ? part.keys : [];
  let areaSum = 0, diagSum = 0, cnt = 0;
  for (const k of keys) {
    const b: BBoxLike | undefined = k?.bbox;
    if (!b) continue;
    const w = Math.max(0, Number(b.maxX) - Number(b.minX));
    const h = Math.max(0, Number(b.maxY) - Number(b.minY));
    if (!Number.isFinite(w) || !Number.isFinite(h)) continue;
    areaSum += w * h;
    diagSum += Math.hypot(w, h);
    cnt++;
  }
  const avgArea = cnt ? areaSum / cnt : 0;
  const avgDiag = cnt ? diagSum / cnt : 0;
  let trajLen = 0;
  for (let i = 1; i < centers.length; i++) trajLen += dist(centers[i - 1], centers[i]);
  const rest: XY = centers.length ? { x: centers[0].x, y: centers[0].y } : { x: 0, y: 0 };
  return {
    part,
    role: String(roleMap?.[String(part?.role ?? '')] ?? part?.role ?? ''),
    centers, rest, avgArea, avgDiag, trajLen,
    score: avgArea + trajLen * Math.max(1, avgDiag),
  };
}

/** 按 frame 在中心轨迹上取值：精确命中 → 相邻线性插值 → 端点钳制 */
function centerAt(cs: Center[], frame: number): XY {
  if (!cs.length) return { x: 0, y: 0 };
  if (frame <= cs[0].frame) return { x: cs[0].x, y: cs[0].y };
  const last = cs[cs.length - 1];
  if (frame >= last.frame) return { x: last.x, y: last.y };
  let hi = 1;
  while (hi < cs.length && cs[hi].frame < frame) hi++;
  const a = cs[hi - 1], b = cs[hi];
  const t = (frame - a.frame) / Math.max(EPS, b.frame - a.frame);
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

/** 按 frame 在角度序列上线性插值（序列已连续展开，无 ±180° 跳变） */
function angleAt(rows: Array<{ frame: number; angle: number }>, frame: number): number {
  if (!rows.length) return 0;
  if (frame <= rows[0].frame) return rows[0].angle;
  const last = rows[rows.length - 1];
  if (frame >= last.frame) return last.angle;
  let hi = 1;
  while (hi < rows.length && rows[hi].frame < frame) hi++;
  const a = rows[hi - 1], b = rows[hi];
  const t = (frame - a.frame) / Math.max(EPS, b.frame - a.frame);
  return a.angle + (b.angle - a.angle) * t;
}

/**
 * 主入口：TrackedPart[] → 骨架 + 蒙皮绑定 + anim.exec 命令。
 * 空输入 / maxBones=0 / 全部被 minKeyCount 过滤时返回全空结果（不产出非法 rig.create）。
 */
export function buildAutoRig(parts: TrackedPart[], opts: AutoRigOptions = {}): AutoRigResult {
  const maxBones = Math.max(0, Math.floor(finite(opts.maxBones, 12)));
  const minKeyCount = Math.max(1, Math.floor(finite(opts.minKeyCount, 2)));
  const rootByArea = opts.rootByArea !== false;
  const angleScale = finite(opts.angleScale, 1);

  const list: TrackedPart[] = Array.isArray(parts) ? parts : [];
  const cands = list.map(p => makeCand(p, opts.roleMap)).filter(c => c.centers.length >= minKeyCount);
  if (maxBones === 0 || cands.length === 0) {
    return { bones: [], commands: [], bindings: [], rootRole: null };
  }

  // 1) 评分排序 + 选根 + 取前 maxBones（根强制入选，保证骨架基点存在）
  const ranked = cands.slice().sort((a, b) =>
    b.score - a.score || (a.role < b.role ? -1 : a.role > b.role ? 1 : 0));
  const root = rootByArea
    ? cands.reduce((best, c) => (c.avgArea > best.avgArea ? c : best), cands[0])
    : ranked[0];
  const selected = [root, ...ranked.filter(c => c !== root)].slice(0, maxBones);

  // 2) Prim 式建树：每轮挑「到任一已放置骨 rest 最近」的部件，父为那根最近的骨。
  //    父必然已在 nodes 中 ⇒ 父在前、无环；nodes 顺序即拓扑序。
  const usedBases = new Set<string>();
  const nodes: Node[] = [];
  const addNode = (cand: Cand, parentId?: string): Node => {
    const index = nodes.length;
    const base = unique(baseOf(cand.role, index), usedBases);
    const parent = parentId ? nodes.find(n => n.id === parentId) : undefined;
    const node: Node = {
      cand, index,
      id: `bone_${base}`,
      ref: `$${base}`,
      rest: cand.rest,
      length: parent ? round3(dist(cand.rest, parent.rest)) : 0,
      ...(parentId ? { parentId } : {}),
    };
    nodes.push(node);
    return node;
  };
  addNode(root);
  const pending = selected.filter(c => c !== root);
  while (pending.length) {
    let bestD = Infinity, bestCi = 0, bestPi = 0;
    for (let ci = 0; ci < pending.length; ci++) {
      for (let pi = 0; pi < nodes.length; pi++) {
        const d = dist(pending[ci].rest, nodes[pi].rest);
        if (d < bestD) { bestD = d; bestCi = ci; bestPi = pi; }
      }
    }
    addNode(pending[bestCi], nodes[bestPi].id);
    pending.splice(bestCi, 1);
  }

  // 根骨无父：参考点取「全体入选部件在该帧的中心均值」。
  // 参考随整体平移而平移 ⇒ 纯平移不会被误判成根骨旋转；只有整体绕重心旋转时连线角才变化。
  const globalCenterAt = (frame: number): XY => {
    let sx = 0, sy = 0;
    for (const c of selected) { const p = centerAt(c.centers, frame); sx += p.x; sy += p.y; }
    return { x: sx / selected.length, y: sy / selected.length };
  };
  const refCenter = (node: Node, frame: number): XY => {
    if (!node.parentId) return globalCenterAt(frame);
    const parent = nodes.find(n => n.id === node.parentId);
    return parent ? centerAt(parent.cand.centers, frame) : globalCenterAt(frame);
  };

  // 3) 先算每根骨「本部件中心 → 父参考中心」连线角相对首帧基准的连续展开（世界量）；
  //    再转成 FK 局部增量：减去父骨的世界角度变化。
  //    engine 的 RigKey.angles 是「相对父方向的增量」（dir = parent.dir + angle + delta），
  //    若不减父，多级链会把父旋转重复累加一次；相减后每根骨的世界方向变化精确等于描摹连线角。
  const worldByBone = new Map<string, Array<{ frame: number; angle: number }>>();
  for (const node of nodes) {
    let prevRaw: number | null = null;
    let acc = 0;
    const world = node.cand.centers.map(c => {
      const p = refCenter(node, c.frame);
      const dx = c.x - p.x, dy = c.y - p.y;
      // 连线退化时沿用上一帧方向，避免 atan2(0,0) 制造伪旋转
      const raw = (Math.hypot(dx, dy) < EPS && prevRaw !== null)
        ? prevRaw
        : Math.atan2(dy, dx) * DEG;
      if (prevRaw === null) acc = 0;
      else acc += wrapDeg(raw - prevRaw);
      prevRaw = raw;
      return { frame: c.frame, angle: acc };
    });
    worldByBone.set(node.id, world);
  }
  const bones: AutoBone[] = nodes.map(node => {
    const world = worldByBone.get(node.id) ?? [];
    const parentWorld = node.parentId ? worldByBone.get(node.parentId) : undefined;
    const keys = world.map(w => ({
      frame: w.frame,
      angle: round3((w.angle - (parentWorld ? angleAt(parentWorld, w.frame) : 0)) * angleScale),
    }));
    return {
      id: node.id,
      ...(node.parentId ? { parentId: node.parentId } : {}),
      role: node.cand.role,
      rest: { x: round3(node.rest.x), y: round3(node.rest.y) },
      length: node.length,
      keys,
    };
  });

  // 4) AutoBone → BoneSpec（rig.create 的 bones 参数，字段名严格按 types.ts / engine.ts）
  const dirById = new Map<string, number>();
  const boneSpecs: BoneSpec[] = nodes.map(node => {
    const parent = node.parentId ? nodes.find(n => n.id === node.parentId) : undefined;
    const dir = parent
      ? Math.atan2(node.rest.y - parent.rest.y, node.rest.x - parent.rest.x) * DEG
      : 0;
    dirById.set(node.id, dir);
    const parentDir = parent ? (dirById.get(parent.id) ?? 0) : 0;
    return {
      id: node.id,
      ...(node.parentId ? { parent: node.parentId } : {}),
      x: parent ? 0 : round3(node.rest.x),
      y: parent ? 0 : round3(node.rest.y),
      angle: parent ? round3(wrapDeg(dir - parentDir)) : 0,
      length: node.length,
    };
  });

  // 5) bindings：主骨 0.8 + 最近邻骨 0.2（距离阈值内），否则硬权重 1
  const bindings: Array<{ role: string; boneId: string; weight: number }> = [];
  const soft: Array<{ node: Node; neighborId: string }> = [];
  const lengths = nodes.filter(n => n.length > 0).map(n => n.length);
  const avgSpacing = lengths.length ? lengths.reduce((a, b) => a + b, 0) / lengths.length : 0;
  for (const node of nodes) {
    let nd = Infinity, nid = '';
    for (const other of nodes) {
      if (other.id === node.id) continue;
      const d = dist(node.rest, other.rest);
      if (d < nd) { nd = d; nid = other.id; }
    }
    const scale = node.length > 0 ? node.length : (avgSpacing || 1);
    if (nid && Number.isFinite(nd) && nd <= 2.5 * scale) {
      bindings.push({ role: node.cand.role, boneId: node.id, weight: 0.8 });
      bindings.push({ role: node.cand.role, boneId: nid, weight: 0.2 });
      soft.push({ node, neighborId: nid });
    } else {
      bindings.push({ role: node.cand.role, boneId: node.id, weight: 1 });
    }
  }

  // 6) commands：rig.create → 逐骨逐帧 rig.pose → rig.bind → 可选 mesh.weights
  const commands: Command[] = [];
  commands.push(['rig.create', {
    id: RIG_ID,
    name: '自动绑定骨架',
    preset: 'autoRig',        // 非 'auto'，跳过 engine 的 body 高度探测；已显式给 bones
    root: '$root',            // $ref：角色根节点（role === 'root'）真实 id，需注入/替换
    bones: boneSpecs,
  }]);
  for (const bone of bones) {
    for (const k of bone.keys) {
      commands.push(['rig.pose', {
        rig: RIG_ID,
        frame: k.frame,
        bone: bone.id,
        angle: k.angle,
      }]);
    }
  }
  const weightsByRole = new Map<string, Record<string, number>>();
  for (const b of bindings) {
    const w = weightsByRole.get(b.role) ?? {};
    w[b.boneId] = b.weight;
    weightsByRole.set(b.role, w);
  }
  for (const node of nodes) {
    commands.push(['rig.bind', {
      rig: RIG_ID,
      role: node.cand.role,   // engine 原生 role → element 解析；不一致时改传 element
      weights: weightsByRole.get(node.cand.role) ?? { [node.id]: 1 },
    }]);
  }
  for (const s of soft) {
    commands.push(['mesh.weights', {
      element: s.node.ref,    // $ref：需为已绑定柔性网格的部件元素真实 id
      boneA: s.node.id,
      boneB: s.neighborId,
      rig: RIG_ID,
    }]);
  }

  return { bones, commands, bindings, rootRole: root.role };
}
