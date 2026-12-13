/**
 * P4 · 节奏轨（Rhythm Track）
 *
 * 把参考片实测的静音/定格窗口转成工程内的可查询节拍标记：
 *   - project.markers：HOLD 起止标记（带颜色，编辑器可见）；
 *   - project.audio.beats：帧级撞击/定格节拍点，供 anim.act 的 snap 吸附；
 *   - 全部由 MCP 命令写入，不写死在案例脚本里。
 *
 * 数据来源：docs/09 §5，对 reference.mp4 用
 * silencedetect=noise=-32dB:d=0.25 实测的 24 个停顿/定格笑点窗口（单位秒）。
 */

import type { Project } from './types.js';

export const HOLD_WINDOWS: ReadonlyArray<readonly [number, number]> = [
  [4.32, 4.62], [6.53, 6.85], [11.48, 11.80], [12.47, 12.78], [13.45, 13.75],
  [15.90, 16.27], [17.02, 17.28], [20.12, 20.48], [22.33, 22.72],
  [33.11, 33.45], [36.99, 37.27], [43.53, 43.88], [45.05, 45.61],
  [59.84, 60.77], [102.01, 102.27], [105.15, 105.81], [107.79, 108.14], [108.28, 108.69],
  [115.68, 115.96], [122.35, 122.92], [125.27, 126.58], [130.61, 130.86],
  [157.99, 158.31], [160.91, 161.19],
];

export interface RhythmWindow { start: number; end: number; frames: [number, number] }

export function secondsToFrames(seconds: number, fps: number): number {
  return Math.max(0, Math.round(seconds * fps));
}

/** 把停顿窗口转换成帧，并裁剪到工程时长内 */
export function rhythmWindows(project: Project, windows: ReadonlyArray<readonly [number, number]>): RhythmWindow[] {
  const out: RhythmWindow[] = [];
  for (const [a, b] of windows) {
    const start = Math.min(secondsToFrames(a, project.fps), project.durationFrames - 1);
    const end = Math.min(secondsToFrames(b, project.fps), project.durationFrames - 1);
    if (end >= start) out.push({ start, end, frames: [start, end] });
  }
  return out.sort((x, y) => x.start - y.start);
}

/** 写入工程的 markers 与 audio.beats（可重复调用且幂等：先清旧的 HOLD 标记） */
export function loadRhythm(project: Project, windows: ReadonlyArray<readonly [number, number]> = HOLD_WINDOWS): {
  windows: RhythmWindow[]; markers: number; beats: number[];
} {
  const list = rhythmWindows(project, windows);
  project.markers = project.markers.filter(m => !m.id.startsWith('rhythm_'));
  const used = new Set(project.markers.map(m => m.id));
  let n = 0;
  const beatSet = new Set<number>(project.audio.beats ?? []);
  for (const w of list) {
    for (const [frame, label, color] of [
      [w.start, `HOLD ▸ ${(w.start / project.fps).toFixed(2)}s`, '#E67E22'],
      [w.end, `HOLD ▪ ${(w.end / project.fps).toFixed(2)}s`, '#95A5A6'],
    ] as Array<[number, string, string]>) {
      const id = `rhythm_${n++}`;
      project.markers.push({ id, frame, label, color });
      used.add(id);
      beatSet.add(frame);
    }
    beatSet.add(Math.round((w.start + w.end) / 2));
  }
  project.audio.beats = [...beatSet].sort((a, b) => a - b);
  project.markers.sort((a, b) => a.frame - b.frame);
  return { windows: list, markers: n, beats: project.audio.beats };
}

/** 把任意帧吸附到最近节拍帧；超出容差则原样返回 */
export function snapToBeat(beats: number[] | undefined, frame: number, tolerance = 3): { frame: number; beat: number | null; delta: number } {
  if (!beats?.length) return { frame, beat: null, delta: 0 };
  let best = beats[0], delta = Math.abs(frame - best);
  for (const b of beats) {
    const d = Math.abs(frame - b);
    if (d < delta) { delta = d; best = b; }
  }
  if (delta > tolerance) return { frame, beat: null, delta };
  return { frame: best, beat: best, delta };
}
