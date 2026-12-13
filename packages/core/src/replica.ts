/**
 * P7 缺口 3：参考片 1:1 全片复刻的分段编排、断点续跑与收敛报告。
 *
 * 本模块是纯调度层：只做整数帧号运算与进度合并，不调用 ffmpeg、MCP 或文件系统，
 * 也不读写工程文档。引擎的典型用法：
 *   planShots(ref.scenes, ref.fps, ref.frames, 1) → 逐镜头 frameBatches(plan, 60)
 *   → 每个 FrameBatch 原样下发 `reference.traceRange`（from/to/step）
 *   → `reference.compare` 的 mae / matchRatio 写入 ReplicaProgress.metrics
 *   → mergeProgress 合并断点、convergenceReport 判定整片是否收敛。
 */

/** 单个镜头的复刻区间：帧号闭区间 [from, to]，step 为采样步长 */
export interface ShotPlan {
  from: number;
  to: number;
  step: number;
  label: string;
  sceneIndex: number;
}

/** 一次 reference.traceRange 的批次，字段语义与命令参数完全一致 */
export interface FrameBatch {
  from: number;
  to: number;
  step: number;
}

/** 断点进度：completed / failed 存批次标识（如 'shot0:720-839'） */
export interface ReplicaProgress {
  completed: string[];
  failed: string[];
  metrics: Array<{ frame: number; mae: number; matchRatio: number }>;
  plan?: ShotPlan[];
}

/** 默认收敛阈值：mae 为 0–255 的通道平均绝对误差，matchRatio 为 0–1 的匹配比例 */
export const CONVERGENCE_TARGET: { maxMAE: number; minMatch: number } = {
  maxMAE: 15,
  minMatch: 0.9,
};

/** 步长规范化：非法值一律退化为 1，保证 30fps 1:1 逐格复刻 */
function normalizeStep(step: number): number {
  return Number.isFinite(step) && step >= 1 ? Math.floor(step) : 1;
}

/** 秒 → 帧号（四舍五入），并 clamp 到 [0, totalFrames - 1] */
function toFrame(sec: number, fps: number, totalFrames: number): number {
  const raw = Math.round(sec * fps);
  return Math.min(totalFrames - 1, Math.max(0, Number.isFinite(raw) ? raw : 0));
}

/**
 * 把升序镜头起点时间码（秒）切成互不重叠、合起来覆盖全片 [0, totalFrames-1] 的镜头段。
 * 第 i 段为 [round(scenes[i]*fps), round(scenes[i+1]*fps) - 1]，最后一段收尾到 totalFrames-1。
 * sceneIndex 沿用 scenes 的原始下标（被剔除的空段不重排编号）。
 */
export function planShots(scenes: number[], fps: number, totalFrames: number, step: number = 1): ShotPlan[] {
  const total = Math.floor(totalFrames);
  if (!Array.isArray(scenes) || scenes.length === 0
    || !Number.isFinite(fps) || fps <= 0
    || !Number.isFinite(total) || total <= 0) return [];
  const s = normalizeStep(step);
  const last = total - 1;
  const starts = scenes.map(sec => toFrame(sec, fps, total));
  const plan: ShotPlan[] = [];
  for (let i = 0; i < starts.length; i++) {
    const from = starts[i];
    const to = i + 1 < starts.length ? starts[i + 1] - 1 : last;
    // clamp 后可能出现重复 / 倒序起点，零长段与倒序段直接丢弃
    if (from > to || from > last) continue;
    const startSec = from / fps;
    const endSec = (to + 1) / fps; // 半开区间右边界，恰好对齐下一镜头起点
    plan.push({
      from,
      to,
      step: s,
      label: `shot${i} ${startSec.toFixed(2)}s-${endSec.toFixed(2)}s`,
      sceneIndex: i,
    });
  }
  return plan;
}

/**
 * 把镜头段按 batchSize 个「实际会被采样的帧号」拆成连续批次，step 原样透传。
 * 相邻批次的首尾帧号严格递增且不重不漏，拼接后与 [from, to] 的采样序列一致。
 * batchSize <= 0（或非有限）时返回单个整段。
 */
export function frameBatches(plan: ShotPlan, batchSize: number): FrameBatch[] {
  const step = Number.isFinite(plan.step) && plan.step >= 1 ? plan.step : 1;
  if (plan.to < plan.from) return [];
  if (!Number.isFinite(batchSize) || batchSize <= 0) {
    return [{ from: plan.from, to: plan.to, step }];
  }
  const size = Math.max(1, Math.floor(batchSize));
  const count = Math.floor((plan.to - plan.from) / step) + 1;
  const batches: FrameBatch[] = [];
  for (let i = 0; i < count; i += size) {
    const n = Math.min(size, count - i);
    batches.push({
      from: plan.from + i * step,
      to: plan.from + (i + n - 1) * step,
      step,
    });
  }
  return batches;
}

/** 断点键：镜头编号 + 批次帧号区间，例如 shot0:720-839 */
export function batchKey(sceneIndex: number, batch: FrameBatch): string {
  return `shot${sceneIndex}:${batch.from}-${batch.to}`;
}

/** 空进度（plan 未设置，由首轮编排通过 mergeProgress 注入） */
export function emptyProgress(): ReplicaProgress {
  return { completed: [], failed: [], metrics: [] };
}

/**
 * 合并两段进度：completed / failed 各自去重并按 a→b 顺序追加；
 * metrics 按 frame 去重且 b 覆盖 a（保留 a 中的原有顺序，新增项追加）；
 * plan 取 b.plan ?? a.plan。全程返回新对象，绝不修改或别名入参。
 */
export function mergeProgress(a: ReplicaProgress, b: ReplicaProgress): ReplicaProgress {
  const completed = [...new Set([...a.completed, ...b.completed])];
  const failed = [...new Set([...a.failed, ...b.failed])];
  const index = new Map<number, number>();
  const metrics: ReplicaProgress['metrics'] = [];
  for (const src of [a.metrics, b.metrics]) {
    for (const m of src) {
      const item = { frame: m.frame, mae: m.mae, matchRatio: m.matchRatio };
      const at = index.get(m.frame);
      if (at === undefined) {
        index.set(m.frame, metrics.length);
        metrics.push(item);
      } else {
        metrics[at] = item; // 后者覆盖前者
      }
    }
  }
  const plan = b.plan ?? a.plan;
  const result: ReplicaProgress = { completed, failed, metrics };
  if (plan !== undefined) result.plan = plan.map(p => ({ ...p }));
  return result;
}

/**
 * 收敛报告：均值为 metrics 的算术平均，worstFrame 为 mae 最大帧（并列取帧号较小者），
 * 无数据时 avgMAE = avgMatch = 0、worstFrame = null、converged = false。
 * 收敛判据：有数据 且 avgMAE <= target.maxMAE 且 avgMatch >= target.minMatch。
 */
export function convergenceReport(
  p: ReplicaProgress,
  target: { maxMAE: number; minMatch: number } = CONVERGENCE_TARGET,
): { avgMAE: number; avgMatch: number; worstFrame: number | null; converged: boolean } {
  const t = target ?? CONVERGENCE_TARGET;
  let sumMAE = 0, sumMatch = 0, n = 0;
  let worstMAE = -Infinity;
  let worstFrame: number | null = null;
  for (const m of p.metrics ?? []) {
    if (!Number.isFinite(m.mae) || !Number.isFinite(m.matchRatio)) continue; // 忽略异常指标项
    sumMAE += m.mae;
    sumMatch += m.matchRatio;
    n++;
    if (m.mae > worstMAE || (m.mae === worstMAE && (worstFrame === null || m.frame < worstFrame))) {
      worstMAE = m.mae;
      worstFrame = m.frame;
    }
  }
  const avgMAE = n > 0 ? sumMAE / n : 0;
  const avgMatch = n > 0 ? sumMatch / n : 0;
  const converged = (p.metrics?.length ?? 0) > 0
    && avgMAE <= t.maxMAE && avgMatch >= t.minMatch;
  return { avgMAE, avgMatch, worstFrame, converged };
}
