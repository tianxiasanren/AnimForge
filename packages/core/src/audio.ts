/**
 * L6 · 程序化音效 DSP、音轨时间轴与口型同步
 *
 * 不依赖外部音频素材：用确定性噪声 + 包络 + 扫频合成卡通拟音，
 * 输出 16-bit PCM WAV，再由 ffmpeg 混入 MP4。事件时间轴以「帧」为单位，
 * 因此撞击帧与音效峰值可严格对齐（≤1 帧）。
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Project, SoundEvent } from './types.js';

export interface SoundPreset {
  name: string;
  label: string;
  durationMs: number;
  /** t ∈ [0,1] 归一化时间，返回 [-1,1] 振幅 */
  synth: (t: number, pitch: number, seed: number) => number;
}

const TAU = Math.PI * 2;
/** 确定性噪声：同一事件重复生成得到完全相同的波形 */
const noise = (n: number, seed: number) => {
  const x = Math.sin(n * 12.9898 + seed * 78.233) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
};
const env = (t: number, decay: number) => Math.exp(-decay * t);
const sweep = (t: number, from: number, to: number) => from + (to - from) * t;

export const SOUND_PRESETS: SoundPreset[] = [
  { name: 'footstep', label: '脚步', durationMs: 120, synth: (t, p, s) =>
    (noise(t * 900, s) * 0.65 + Math.sin(TAU * 90 * p * t) * 0.35) * env(t, 22) },
  { name: 'impact', label: '撞击', durationMs: 260, synth: (t, p, s) =>
    (Math.sin(TAU * sweep(t, 180, 45) * p * t) * 0.75 + noise(t * 600, s) * 0.35) * env(t, 9) },
  { name: 'whoosh', label: '挥动/疾驰风声', durationMs: 320, synth: (t, p, s) =>
    (noise(t * 400, s) - noise(t * 400 - 1, s)) * Math.sin(Math.PI * t) * 0.9 * Math.min(1.5, p) },
  { name: 'boing', label: '弹簧回弹', durationMs: 420, synth: (t, p) =>
    Math.sin(TAU * sweep(t, 620, 130) * p * t) * env(t, 4.5) * (0.7 + 0.3 * Math.sin(TAU * 8 * t)) },
  { name: 'pop', label: '弹指/眼睛弹出', durationMs: 90, synth: (t, p) =>
    Math.sin(TAU * sweep(t, 1200, 420) * p * t) * env(t, 34) },
  { name: 'slideWhistle', label: '滑音（坠落/上升）', durationMs: 560, synth: (t, p) =>
    Math.sin(TAU * sweep(t, 380, 1500) * p * t) * Math.sin(Math.PI * t) * 0.8 },
  { name: 'squeak', label: '老鼠吱吱', durationMs: 240, synth: (t, p) =>
    Math.sin(TAU * sweep(t, 1500, 2300) * p * t + 6 * Math.sin(TAU * 18 * t)) * env(t, 7) * 0.7 },
  { name: 'crash', label: '碎裂/锅碗瓢盆', durationMs: 700, synth: (t, p, s) =>
    (noise(t * 1800, s) * 0.7 + Math.sin(TAU * 140 * p * t) * 0.3) * env(t, 5) * (0.6 + 0.4 * Math.sin(TAU * 26 * t)) },
  { name: 'run', label: '连续跑动脚步', durationMs: 560, synth: (t, p, s) => {
    const k = (t * 8) % 1;
    return (noise(t * 900, s + Math.floor(t * 8)) * 0.6 + Math.sin(TAU * 95 * p * k) * 0.3) * env(k, 24) * 0.8;
  } },
  { name: 'gulp', label: '吞咽/惊讶', durationMs: 240, synth: (t, p) =>
    Math.sin(TAU * sweep(t, 260, 70) * p * t) * env(t, 10) },
  { name: 'zip', label: '急停/急转', durationMs: 180, synth: (t, p, s) =>
    (noise(t * 700, s) * 0.5 + Math.sin(TAU * sweep(t, 1400, 300) * p * t) * 0.5) * env(t, 14) },
];

export const SOUND_NAMES = SOUND_PRESETS.map(s => s.name);
const PRESET_MAP = new Map(SOUND_PRESETS.map(s => [s.name, s]));

export function soundCatalog(): Array<{ name: string; label: string; durationMs: number }> {
  return SOUND_PRESETS.map(s => ({ name: s.name, label: s.label, durationMs: s.durationMs }));
}

/** 合成单个事件到 PCM 混合缓冲（float32, [-1,1]） */
export function renderEvent(mix: Float32Array, sampleRate: number, event: SoundEvent, seed: number, start: number): { startSample: number; samples: number } {
  const preset = PRESET_MAP.get(event.sound);
  if (!preset) throw new Error(`未知音效 ${event.sound}；可用：${SOUND_NAMES.join('/')}`);
  const pitch = Math.max(0.1, event.pitch ?? 1);
  const volume = Math.max(0, Math.min(2, event.volume ?? 1));
  const durationMs = event.duration ? Math.max(10, event.duration * 1000) : preset.durationMs;
  const count = Math.round(sampleRate * durationMs / 1000);
  for (let i = 0; i < count; i++) {
    const t = i / Math.max(1, count - 1);
    const v = preset.synth(t, pitch, seed) * volume;
    const idx = start + i;
    if (idx >= 0 && idx < mix.length) mix[idx] += v;
  }
  return { startSample: start, samples: count };
}

export interface Soundtrack {
  wav: Buffer;
  sampleRate: number;
  durationMs: number;
  beats: number[];
  events: number;
}

/** 按工程帧率与时长把事件合成为完整音轨 WAV */
export function buildSoundtrack(project: Project): Soundtrack {
  const sampleRate = project.audio.sampleRate ?? 22050;
  const durationMs = (project.durationFrames / project.fps) * 1000;
  const total = Math.max(1, Math.ceil(sampleRate * durationMs / 1000));
  const mix = new Float32Array(total);
  const events = [...project.audio.events].sort((a, b) => a.frame - b.frame);
  const beats: number[] = [];
  events.forEach((event, i) => {
    const preset = PRESET_MAP.get(event.sound);
    if (!preset) return;
    const start = Math.round((event.frame / project.fps) * sampleRate);
    renderEvent(mix, sampleRate, event, i + 1, start);
    if (['impact', 'crash', 'pop', 'boing', 'footstep'].includes(event.sound)) beats.push(event.frame);
  });
  // 软限幅，避免叠加爆音
  const pcm = Buffer.alloc(total * 2);
  for (let i = 0; i < total; i++) {
    const v = Math.tanh(mix[i] * 0.85);
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32767))), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return {
    wav: Buffer.concat([header, pcm]), sampleRate,
    durationMs, beats: [...new Set(beats)].sort((a, b) => a - b), events: events.length,
  };
}

/** 写 WAV 到磁盘（同步，文件通常 < 5MB） */
export function writeSoundtrack(project: Project, outPath: string): Soundtrack & { path: string } {
  const track = buildSoundtrack(project);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, track.wav);
  return { ...track, path: outPath };
}

/** 音效事件 → viseme 口型强度序列（0–1），供 audio.sync 编译 */
export function visemesFromEvents(project: Project, from: number, to: number, count: number): number[] {
  const events = project.audio.events.filter(e => e.frame >= from && e.frame <= to);
  const vocal = events.filter(e => ['squeak', 'gulp', 'boing', 'slideWhistle'].includes(e.sound));
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const t = i / Math.max(1, count - 1);
    let v = 0.06;
    for (const e of vocal) {
      const center = (e.frame - from) / Math.max(1, to - from);
      const d = Math.abs(t - center);
      if (d < 0.16) v = Math.max(v, 0.95 * (1 - d / 0.16));
    }
    out.push(Math.round(v * 100) / 100);
  }
  return out;
}

/** audio.sync 编译器：节拍标记 + 逐帧口型关键帧（作用于语义部件） */
export function expandAudioSync(cmd: Record<string, unknown>, project: Project): Array<[string, Record<string, unknown>]> {
  const root = String(cmd.root ?? cmd.character ?? '');
  const from = Math.max(0, Math.round(Number(cmd.from ?? cmd.frame ?? 0)));
  const to = Math.min(project.durationFrames - 1, Math.round(Number(cmd.to ?? from + Number(cmd.frames ?? 24))));
  const out: Array<[string, Record<string, unknown>]> = [];
  // 找出口型语义部件 ID
  const parts: Record<string, string> = {};
  for (const layer of project.layers) {
    for (const f of layer.frames) {
      for (const el of f.elements ?? []) {
        if (el.parentId === root && el.role) parts[el.role] = el.id;
      }
    }
  }
  for (const e of project.audio.events) {
    if (e.frame < from || e.frame > to) continue;
    out.push(['marker.add', { frame: e.frame, label: `♪ ${e.sound}`, color: '#F39C12' }]);
  }
  const mouth = parts.mouthOpen, tongue = parts.tongue;
  if (mouth || tongue) {
    const count = Math.max(2, Math.min(64, Math.round((to - from) / Math.max(1, Number(cmd.step ?? 2))) + 1));
    const visemes = visemesFromEvents(project, from, to, count);
    for (let i = 0; i < count; i++) {
      const f = Math.round(from + (to - from) * i / (count - 1));
      const v = Math.max(0.02, visemes[i]);
      if (mouth) out.push(['character.posePart', { part: mouth, frame: f, scaleY: v }]);
      if (tongue) out.push(['character.posePart', { part: tongue, frame: f, scaleY: v * 0.9 }]);
    }
  }
  return out;
}
