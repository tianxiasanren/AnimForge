/**
 * P5 · 肢体关节曲线编译器（Limb Performance Curves）
 *
 * 这是「四肢不再是贴片」的内核能力：语义动作不只旋转整条肢体，
 * 还要把动画师的关节知识编译成 quad mesh 的**逐段关节角曲线**：
 *   - 膝/肘弯曲不是整元素旋转，而是集中在关节附近的平滑转角分布；
 *   - 尾巴是沿轴传播的行波（末端相位滞后 = follow-through）；
 *   - 轴向 stretch 与横向 squash 按面积守恒联动，避免拉伸成橡皮泥。
 *
 * 输入是动画师语义量（弯曲角、拉伸倍率、行波幅度），输出是
 * mesh.pose 需要的 angles[] / stretch / squash；与 acting.ts 同构，
 * 属于软件内核而非一次性脚本。
 */

export type LimbKind = 'leg' | 'arm' | 'tail';

export interface LimbState {
  angles: number[];
  stretch: number;
  squash: number;
}

export interface LimbDrive {
  action: string;
  kind: LimbKind;
  segments: number;
  /** 动作内归一化时间 0..1 */
  t: number;
  /** 关节总弯曲角（度），正值/负值决定弯曲方向 */
  bend?: number;
  /** 轴向长度倍率（1 = rest） */
  stretch?: number;
  /** 尾巴行波幅度（度） */
  wave?: number;
  /** 行波频率（动作内周期数） */
  freq?: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * 归一化的关节转角分布：钟形集中在关节位置，sum = 1，
 * 因此 bend 的数值就是**整条肢体的总转角**（度），可直接用动画师语言设定。
 * 最后一段略减权重，避免末端卷成钩状（赛璐璐轮廓要干净）。
 */
export function jointProfile(segments: number, focus = 0.55, width = 0.36): number[] {
  const raw = Array.from({ length: segments }, (_, i) => {
    const u = (i + 0.5) / segments;
    const w = Math.exp(-Math.pow((u - focus) / width, 2));
    return w * (u > 0.86 ? 0.62 : 1);
  });
  const sum = raw.reduce((s, v) => s + v, 0) || 1;
  return raw.map(v => v / sum);
}

/** 沿轴传播的行波：尾根先动、尾尖滞后，幅度沿轴向末端递增 */
export function tailWave(segments: number, t: number, wave: number, freq = 1.6): number[] {
  const TAU = Math.PI * 2;
  return Array.from({ length: segments }, (_, i) => {
    const u = (i + 0.5) / segments;
    // 3× 系数让累计转角达到可读的 S 形（单纯 wave/segments 只会得到一根硬棍）
    return (3 * wave / segments) * Math.sin(TAU * (t * freq - u * 0.85)) * (0.35 + 0.65 * u);
  });
}

/** 面积守恒的横向补偿：拉长则变细、压短则变粗 */
export function areaCompensation(stretch: number): number {
  return 1 / Math.pow(clamp(stretch, 0.25, 3), 0.85);
}

export function limbRest(segments: number): LimbState {
  return { angles: new Array(segments).fill(0), stretch: 1, squash: 1 };
}

/** 把语义驱动量编译成 mesh.pose 参数 */
export function compileLimb(d: LimbDrive): LimbState {
  const seg = Math.max(3, Math.round(d.segments));
  const stretch = clamp(Number(d.stretch ?? 1), 0.35, 2.4);
  const squash = areaCompensation(stretch);
  const angles = d.kind === 'tail'
    ? tailWave(seg, clamp(d.t, 0, 1), Number(d.wave ?? 0), Number(d.freq ?? 1.6))
    : jointProfile(seg, d.kind === 'arm' ? 0.48 : 0.55).map(p => p * Number(d.bend ?? 0));
  return { angles, stretch, squash };
}

/**
 * 步态驱动量：摆动相屈膝抬腿 + 轴向缩短；支撑相蹬直 + 轻微压缩。
 * 返回 bend / stretch，交给 compileLimb 变成逐段角度。
 */
export function gaitDrive(kind: LimbKind, swing: number, intensity: number, lift: number): { bend: number; stretch: number; wave: number } {
  const s = clamp(swing, -1, 1);
  const swingPhase = Math.max(0, s);
  if (kind === 'tail') {
    return { bend: 0, stretch: 1, wave: 30 * intensity * Math.sin(s * Math.PI * 0.5) };
  }
  // 关节角与 posePart 的整肢旋转是叠加的，幅度过大会把短肢体折成「折纸尖角」
  const amp = kind === 'arm' ? 14 : 20;
  return {
    bend: amp * intensity * (s > 0 ? swingPhase : 0.18 * s),
    stretch: 1 - (0.05 + 0.012 * lift) * intensity * swingPhase + 0.02 * intensity * Math.max(0, -s),
    wave: 0,
  };
}
