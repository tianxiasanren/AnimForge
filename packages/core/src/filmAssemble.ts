/**
 * P9 · 全片成片编排的纯函数内核（8 镜头拼接 + 连续配乐混流）。
 *
 * 本模块只做整数帧号运算、路径推导与 ffmpeg 参数拼装：
 * 不启动进程、不读写工程文档、不导入 MCP / Skia，也不渲染任何一帧。
 * 渲染与拼接由 examples/full_film.mjs 负责，产物必须是软件从工程文档渲染出的帧，
 * 绝不能把参考视频当素材贴进来。
 */

import { dirname, isAbsolute, join, resolve } from 'node:path';

/** 单个镜头的拼接区间：帧号闭区间 [from, to] */
export interface FilmShot {
  index: number;
  from: number;
  to: number;
  label?: string;
  /** 该镜头的可编辑工程文档（out/full_replica/shotN_project.json）绝对路径 */
  projectPath?: string;
  /** 该镜头软件渲染出的 PNG 序列目录 */
  framesDir?: string;
}

/** 成片计划：尺寸/帧率/总帧数 + 镜头表 + 清单与输出路径 */
export interface FilmPlan {
  width: number;
  height: number;
  fps: number;
  frames: number;
  shots: FilmShot[];
  audioPath?: string;
  /** concat demuxer 清单文本文件的路径（写到磁盘），默认 out/full_film/concat.txt */
  concatList: string;
  outPath: string;
  /** 可选：PNG 序列的文件名模式（如 frame_%05d.png），存在时清单逐帧列出 */
  framePattern?: string;
}

export interface FilmOptions {
  width?: number;
  height?: number;
  fps?: number;
  audioPath?: string;
  outPath?: string;
  framePattern?: string;
}

/** 帧号/尺寸/帧率的兜底上界，避免异常输入生成天文数字级的清单 */
const MAX_FRAMES = 1_000_000;
const MAX_DIM = 16384;
const MAX_FPS = 480;
const DEFAULT_OUT = resolve('out/full_film/full_film.mp4');
const DEFAULT_PATTERN = 'frame_%05d.png';

/** 有限数 + 整数 + 上下界 clamp；非法值回落到 fallback */
function clampInt(value: unknown, lo: number, hi: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, Math.floor(n)));
}

/** 清洗镜头表：丢弃非法段，保留 label / projectPath / framesDir 等元信息 */
function normalizeShots(shots: unknown): FilmShot[] {
  if (!Array.isArray(shots)) return [];
  const out: FilmShot[] = [];
  for (let i = 0; i < shots.length && out.length < 4096; i++) {
    const s = shots[i] as Partial<FilmShot> | null;
    if (!s || typeof s !== 'object') continue;
    const from = clampInt(s.from, 0, MAX_FRAMES - 1, NaN);
    const to = clampInt(s.to, 0, MAX_FRAMES - 1, NaN);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) continue;
    const index = clampInt(s.index, 0, 100000, out.length);
    const shot: FilmShot = { index, from, to };
    if (typeof s.label === 'string' && s.label.length > 0) shot.label = s.label;
    if (typeof s.projectPath === 'string' && s.projectPath.length > 0) shot.projectPath = s.projectPath;
    if (typeof s.framesDir === 'string' && s.framesDir.length > 0) shot.framesDir = s.framesDir;
    out.push(shot);
  }
  return out;
}

/**
 * 由镜头表与选项构造成片计划。
 * frames 取所有镜头 to 的最大值 + 1（即全片帧数），并做有限性/上界兜底；
 * concatList 固定为 outPath 同目录下的 concat.txt。
 */
export function buildFilmPlan(shots: FilmShot[], opts: FilmOptions = {}): FilmPlan {
  const list = normalizeShots(shots);
  const width = clampInt(opts.width, 1, MAX_DIM, 1280);
  const height = clampInt(opts.height, 1, MAX_DIM, 720);
  const fps = clampInt(opts.fps, 1, MAX_FPS, 30);
  let frames = 0;
  for (const s of list) frames = Math.max(frames, s.to + 1);
  frames = clampInt(frames, 0, MAX_FRAMES, 0);
  const outPath = typeof opts.outPath === 'string' && opts.outPath.length > 0
    ? (isAbsolute(opts.outPath) ? opts.outPath : resolve(opts.outPath))
    : DEFAULT_OUT;
  const plan: FilmPlan = {
    width, height, fps, frames, shots: list,
    concatList: join(dirname(outPath), 'concat.txt'),
    outPath,
  };
  if (typeof opts.audioPath === 'string' && opts.audioPath.length > 0) plan.audioPath = opts.audioPath;
  if (typeof opts.framePattern === 'string' && opts.framePattern.length > 0) {
    plan.framePattern = opts.framePattern.replace(/[\\/]/g, '').slice(0, 128) || DEFAULT_PATTERN;
  }
  return plan;
}

export interface ContinuityResult {
  ok: boolean;
  gaps: Array<{ from: number; to: number }>;
  overlaps: Array<{ from: number; to: number }>;
  covered: number;
  total: number;
}

/**
 * 真实连续性校验：按 from 排序后求区间并集与交集。
 * gaps 为 [0, total-1] 内未被任何镜头覆盖的帧段（含首尾缺帧），
 * overlaps 为任意两镜头重叠的帧段，covered 为去重后的覆盖帧数，total = plan.frames。
 */
export function validateContinuity(plan: FilmPlan): ContinuityResult {
  const total = clampInt(plan?.frames, 0, MAX_FRAMES, 0);
  const intervals = normalizeShots(plan?.shots)
    .map(s => ({ from: s.from, to: Math.min(s.to, total - 1) }))
    .filter(s => total > 0 && s.to >= s.from && s.from < total)
    .sort((a, b) => a.from - b.from || a.to - b.to);
  const gaps: Array<{ from: number; to: number }> = [];
  const overlaps: Array<{ from: number; to: number }> = [];
  let covered = 0;
  if (total === 0) return { ok: true, gaps, overlaps, covered: 0, total: 0 };
  let cursor = 0;          // 并集右边界（半开）
  let maxTo = -1;          // 已扫描区间的最大右端点（探测嵌套重叠）
  for (const s of intervals) {
    if (s.from > cursor) gaps.push({ from: cursor, to: s.from - 1 });
    if (s.from <= maxTo) {
      const ov = { from: s.from, to: Math.min(s.to, maxTo) };
      const last = overlaps[overlaps.length - 1];
      // 相邻重叠段合并，避免同一片重叠区被重复报多次
      if (last && ov.from <= last.to + 1) last.to = Math.max(last.to, ov.to);
      else overlaps.push(ov);
    }
    if (s.to >= cursor) covered += s.to - cursor + 1;
    cursor = Math.max(cursor, s.to + 1);
    maxTo = Math.max(maxTo, s.to);
  }
  if (cursor < total) gaps.push({ from: cursor, to: total - 1 });
  return { ok: gaps.length === 0 && overlaps.length === 0 && covered === total, gaps, overlaps, covered, total };
}

/** concat demuxer 单引号转义：' → '\'' */
function quotePath(p: string): string {
  return String(p).replace(/\\/g, '/').replace(/'/g, "'\\''");
}

/** 镜头无声片段路径：优先由 framesDir 推导，其次 projectPath 同目录，最后 outPath/segments */
function segmentPath(plan: FilmPlan, shot: FilmShot): string {
  if (shot.framesDir) return shot.framesDir.replace(/[\\/]+$/, '') + '.mp4';
  if (shot.projectPath) return join(dirname(shot.projectPath), `shot${shot.index}_segment.mp4`);
  return join(dirname(plan.outPath), 'segments', `shot${shot.index}.mp4`);
}

/** 把 frame_%05d.png 之类的模式展开成具体帧文件名；无占位符时补前缀帧号 */
function frameName(pattern: string, frame: number): string {
  return pattern.replace(/%(0?\d*)d/g, (_m, digits: string) => {
    const width = digits.startsWith('0') ? Number(digits) || 1 : 0;
    return width > 0 ? String(frame).padStart(Math.min(width, 12), '0') : String(frame);
  });
}

/** 帧模式下的目录：有 framesDir 用它，否则 outPath 同目录的 frames/shotN */
function framesDirOf(plan: FilmPlan, shot: FilmShot): string {
  return shot.framesDir || join(dirname(plan.outPath), 'frames', `shot${shot.index}`);
}

/**
 * 生成 ffmpeg concat demuxer 清单文本。
 * 默认（无 framePattern）：每个镜头一行 file '<片段 mp4>'，用于拼接各镜头无声视频。
 * 指定 framePattern：逐帧列出 file '<PNG>' 并给出 duration 1/fps，可直接由软件渲染帧拼成成片。
 */
export function concatListText(plan: FilmPlan): string {
  const shots = normalizeShots(plan?.shots);
  const fps = clampInt(plan?.fps, 1, MAX_FPS, 30);
  const duration = (1 / fps).toFixed(9);
  const lines: string[] = [];
  for (const shot of shots) {
    if (plan.framePattern) {
      const dir = framesDirOf(plan, shot);
      const count = Math.min(shot.to - shot.from + 1, MAX_FRAMES);
      for (let f = shot.from, k = 0; k < count; f++, k++) {
        lines.push(`file '${quotePath(join(dir, frameName(plan.framePattern, f)))}'`);
        lines.push(`duration ${duration}`);
      }
    } else {
      lines.push(`file '${quotePath(segmentPath(plan, shot))}'`);
    }
  }
  return lines.length > 0 ? lines.join('\n') + '\n' : '';
}

/**
 * 完整的 ffmpeg 参数数组：concat demuxer 输入 + 可选第二输入音轨 + libx264/aac 输出。
 * 有音频时带 -c:a aac -b:a 128k -shortest，无音频时带 -an。
 */
export function ffmpegConcatArgs(plan: FilmPlan, outPath: string): string[] {
  const target = typeof outPath === 'string' && outPath.length > 0 ? outPath : plan.outPath;
  const audioPath = typeof plan.audioPath === 'string' && plan.audioPath.length > 0 ? plan.audioPath : undefined;
  const fps = clampInt(plan?.fps, 1, MAX_FPS, 30);
  return [
    '-y', '-loglevel', 'error',
    '-f', 'concat', '-safe', '0', '-i', plan.concatList,
    ...(audioPath ? ['-i', audioPath] : []),
    // concat demuxer 逐帧读 PNG 时默认按 image2 的 25fps 猜帧率，必须显式锁定成片帧率
    '-r', String(fps), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
    ...(audioPath ? ['-c:a', 'aac', '-b:a', '128k', '-shortest'] : ['-an']),
    '-movflags', '+faststart', target,
  ];
}

/** 成片报告：镜头数、总帧数、时长、连续性、逐段时间码、是否混入音轨 */
export function filmReport(plan: FilmPlan): {
  shotCount: number;
  frames: number;
  durationSec: number;
  continuity: ReturnType<typeof validateContinuity>;
  segments: Array<{ index: number; from: number; to: number; frames: number; startSec: number; endSec: number }>;
  audio: boolean;
} {
  const shots = normalizeShots(plan?.shots);
  const frames = clampInt(plan?.frames, 0, MAX_FRAMES, 0);
  const fps = clampInt(plan?.fps, 1, MAX_FPS, 30);
  const segments = shots.map(s => ({
    index: s.index,
    from: s.from,
    to: s.to,
    frames: Math.max(0, s.to - s.from + 1),
    startSec: s.from / fps,
    endSec: (s.to + 1) / fps,
  }));
  return {
    shotCount: shots.length,
    frames,
    durationSec: frames / fps,
    continuity: validateContinuity(plan),
    segments,
    audio: Boolean(plan?.audioPath),
  };
}

/**
 * 从 full_replica 的 report.json 解析 plan.shots，并拼出 shotN_project.json 绝对路径。
 * N 取 shots[i].sceneIndex（缺失时退化为数组下标），与 full_replica 的命名一致。
 */
export function loadShotsFromReport(report: unknown, rootDir: string): FilmShot[] {
  const r = report as { plan?: { shots?: unknown[] } } | null;
  const raw = r && typeof r === 'object' && Array.isArray(r.plan?.shots) ? r.plan!.shots! : [];
  const base = typeof rootDir === 'string' && rootDir.length > 0 ? resolve(rootDir) : resolve('.');
  const out: FilmShot[] = [];
  for (let i = 0; i < raw.length && out.length < 4096; i++) {
    const s = raw[i] as Record<string, unknown> | null;
    if (!s || typeof s !== 'object') continue;
    const from = clampInt(s.from, 0, MAX_FRAMES - 1, NaN);
    const to = clampInt(s.to, 0, MAX_FRAMES - 1, NaN);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) continue;
    const sceneIndex = clampInt(s.sceneIndex, 0, 100000, i);
    const shot: FilmShot = { index: sceneIndex, from, to, projectPath: join(base, `shot${sceneIndex}_project.json`) };
    if (typeof s.label === 'string' && s.label.length > 0) shot.label = s.label;
    out.push(shot);
  }
  return out;
}
