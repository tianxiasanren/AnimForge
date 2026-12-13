/**
 * L5 · 相机、镜头语言与多平面视差
 *
 * 相机关键帧（x/y/zoom/rotation/shake）在求值阶段插值成每帧的取景变换，
 * 渲染器按 layer.parallax 对每层做 (1-parallax) 权重的变换，形成多平面景深。
 * camera.shake / camera.push 是编译器：把一条语义镜头指令展开成相机关键帧命令。
 */

import type { CameraKey, Project } from './types.js';

export interface CameraState {
  frame: number;
  x: number;
  y: number;
  zoom: number;
  rotation: number;
  shake: number;
  shakeX: number;
  shakeY: number;
}

/** 景别预设：以 960×540 为基准的放大倍率 */
export const FRAMINGS: Record<string, { zoom: number; label: string }> = {
  wide: { zoom: 0.78, label: '全景' },
  medium: { zoom: 1.15, label: '中景' },
  close: { zoom: 1.85, label: '近景' },
  extremeClose: { zoom: 2.7, label: '特写' },
  custom: { zoom: 1, label: '自定义' },
};

const num = (v: unknown, d: number) => v === undefined ? d : Number(v);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
/** 确定性抖动噪声：同一帧永远得到相同位移 */
const noise = (n: number, salt: number) => {
  const x = Math.sin(n * 12.9898 + salt * 78.233) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
};

export function defaultCamera(project: Project): CameraState {
  return {
    frame: 0,
    x: project.canvas.width / 2, y: project.canvas.height / 2,
    zoom: 1, rotation: 0, shake: 0, shakeX: 0, shakeY: 0,
  };
}

export function evalCamera(project: Project, frame: number): CameraState {
  const base = defaultCamera(project);
  base.frame = frame;
  const keys = [...(project.camera?.keys ?? [])].sort((a, b) => a.frame - b.frame);
  if (!keys.length || frame < keys[0].frame) return { ...base, frame };
  let k0: CameraKey = keys[0];
  for (const k of keys) if (k.frame <= frame) k0 = k; else break;
  const k1 = keys.find(k => k.frame > frame);
  const t = k1 ? clamp((frame - k0.frame) / Math.max(1, k1.frame - k0.frame), 0, 1) : 0;
  const e = k0.easing === 'easeInOut' ? (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2)
    : k0.easing === 'easeOut' ? 1 - (1 - t) * (1 - t)
      : k0.easing === 'easeIn' ? t * t : t;
  const lerp = (a: number, b: number) => a + (b - a) * e;
  const state: CameraState = {
    frame,
    x: lerp(k0.x, k1?.x ?? k0.x), y: lerp(k0.y, k1?.y ?? k0.y),
    zoom: Math.max(0.05, lerp(k0.zoom, k1?.zoom ?? k0.zoom)),
    rotation: lerp(k0.rotation, k1?.rotation ?? k0.rotation),
    shake: lerp(k0.shake, k1?.shake ?? k0.shake),
    shakeX: 0, shakeY: 0,
  };
  if (state.shake > 0) {
    state.shakeX = noise(frame, 1) * state.shake;
    state.shakeY = noise(frame, 2) * state.shake;
  }
  return state;
}

/** 某层的有效相机变换（多平面视差） */
export function parallaxCamera(project: Project, state: CameraState, parallax: number): CameraState {
  const k = 1 - clamp(parallax, 0, 1);
  return {
    ...state,
    x: project.canvas.width / 2 + (state.x - project.canvas.width / 2) * k,
    y: project.canvas.height / 2 + (state.y - project.canvas.height / 2) * k,
    zoom: 1 + (state.zoom - 1) * k,
    rotation: state.rotation * k,
    shakeX: state.shakeX * k,
    shakeY: state.shakeY * k,
  };
}

export type CameraCommand = [string, Record<string, unknown>];

/** 语义镜头指令 → 原子 camera.set 命令（推轨 / 震动 / 摇镜） */
export function expandCamera(op: string, cmd: Record<string, unknown>, project: Project): CameraCommand[] {
  const action = op.replace(/^camera\./, '');
  const frame = Math.max(0, Math.round(num(cmd.frame ?? cmd.from, 0)));
  const frames = Math.max(2, Math.round(num(cmd.frames, 16)));
  const start = evalCamera(project, frame);
  const out: CameraCommand[] = [];
  const set = (f: number, patch: Record<string, number>, easing?: string) =>
    out.push(['camera.set', {
      frame: f, x: start.x, y: start.y, zoom: start.zoom,
      rotation: start.rotation, shake: 0, ...patch, ...(easing ? { easing } : {}),
    }]);

  if (action === 'shake') {
    const amp = num(cmd.amplitude, 14);
    const step = Math.max(1, Math.round(num(cmd.step, 2)));
    set(frame, { shake: amp });
    for (let f = frame + step; f <= frame + frames; f += step) {
      const u = (f - frame) / frames;
      set(f, { shake: Math.max(0, amp * (1 - u) * (1 - u)) });
    }
    return out;
  }

  if (action === 'push' || action === 'pull' || action === 'pan') {
    const zoomTo = action === 'pan' ? start.zoom : num(cmd.zoomTo, action === 'pull' ? Math.max(0.3, start.zoom * 0.65) : start.zoom * 1.6);
    const xTo = num(cmd.xTo ?? cmd.toX, start.x + (action === 'pan' ? num(cmd.dx, 160) : 0));
    const yTo = num(cmd.yTo ?? cmd.toY, start.y + (action === 'pan' ? num(cmd.dy, 0) : 0));
    const step = Math.max(1, Math.round(num(cmd.step, 3)));
    const easing = cmd.easing ? String(cmd.easing) : 'easeInOut';
    for (let f = frame; f <= frame + frames; f += step) {
      const u = clamp((f - frame) / frames, 0, 1);
      const e = easing === 'linear' ? u : (u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2);
      set(f, { x: start.x + (xTo - start.x) * e, y: start.y + (yTo - start.y) * e, zoom: start.zoom + (zoomTo - start.zoom) * e }, easing);
    }
    if ((frame + frames) % step !== 0) set(frame + frames, { x: xTo, y: yTo, zoom: zoomTo });
    return out;
  }

  throw new Error(`未知镜头指令 ${op}`);
}
