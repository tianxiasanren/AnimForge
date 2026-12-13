/**
 * 表演层（Acting Layer）——把动画师知识编译成原子 DSL 命令。
 *
 * 设计立场：动画好不好看，取决于动作是否符合「动画 12 原则」，而不是造型有多少部件。
 * 本模块把资深动画师的曲线知识固化进软件内核，AI 只需给出语义指令
 * （"走 96 帧，向右 300px"、"惊讶地看向左边"、"跳上桌子"），
 * 软件负责生成：
 *   - 预备动作 / 缓冲与回稳（Anticipation, Slow in/out）
 *   - 面积守恒的挤压拉伸（Squash & Stretch, Solid drawing）
 *   - 弧线运动（Arcs）
 *   - 跟随与重叠动作（Follow through & Overlapping action）——尾巴/耳朵/头延迟相位
 *   - 次级动作（Secondary action）——眨眼、视线、呼吸
 *   - 时间节奏与间距（Timing & Spacing）——非线性帧分布、一拍二采样
 *   - 夸张（Exaggeration）——intensity
 *   - 舞台调度（Staging）——姿态的清晰度
 *
 * 输出是 [op, args] 命令数组，与 anim.exec 的批处理 DSL 完全同构；
 * 因此「动作库」是命令编译器，能力属于软件，不属于一次性脚本。
 */

import { compileLimb, gaitDrive, limbRest, type LimbKind } from './limbs.js';

export type Command = [string, Record<string, unknown>];

export interface LimbInfo { segments: number; kind: LimbKind }

export interface ActContext {
  root: string;
  /** role -> element id */
  parts: Record<string, string>;
  type: string;
  /** 角色根节点基准缩放 */
  scale: number;
  /** 根节点当前位置（地面） */
  baseX: number;
  baseY: number;
  fps: number;
  maxFrame: number;
  /** P5：角色内已绑定 quad mesh 的部件（role -> 段数与肢体类型），由 anim.act 从工程探测 */
  limbs?: Record<string, LimbInfo>;
}

export interface ActSpec {
  action: string;
  frame: number;
  frames?: number;
  x?: number;
  y?: number;
  dx?: number;
  dy?: number;
  height?: number;
  intensity?: number;
  step?: number;
  direction?: 'left' | 'right' | number;
  expression?: string;
  syllables?: number[] | string;
  target?: string;
  distance?: number;
  [key: string]: unknown;
}

const TAU = Math.PI * 2;
const clamp = (v: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
const easeIn = (t: number) => t * t * t;
const easeOut = (t: number) => 1 - Math.pow(1 - t, 3);
const easeInOut = (t: number) => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
/** 抛物线弧线：0→1→0 */
const arc = (t: number) => 4 * t * (1 - t);
/** 阻尼振荡：用于回稳与跟随 */
const damped = (t: number, freq = 2.2, decay = 5) => Math.exp(-decay * t) * Math.sin(TAU * freq * t);
/** 面积守恒的挤压/拉伸系数：k>0 压扁，k<0 拉长 */
const squash = (k: number) => ({ scaleX: 1 + k, scaleY: 1 / (1 + k) });

export const ACTIONS = [
  'walk', 'run', 'sneak', 'jump', 'land', 'anticipate', 'settle',
  'blink', 'look', 'express', 'speak', 'reaction', 'breathe', 'point',
] as const;

/**
 * 部件通道（Channel Ownership）——动画师知识：次级动作不是"随时抖两下"，
 * 而是由物理事件触发、阻尼衰减到静止。一个语义动作只被允许写自己拥有的通道，
 * 避免表情/口型动作顺手带动耳朵，或走路时耳朵做无意义的正弦摆动。
 */
export type Channel = 'root' | 'limbs' | 'head' | 'tail' | 'ears' | 'facial' | 'shadow';

export const ROLE_CHANNEL: Record<string, Channel> = {
  shadow: 'shadow',
  tail: 'tail',
  earL: 'ears', earR: 'ears', earLin: 'ears', earRin: 'ears',
  head: 'head',
  legFL: 'limbs', legFR: 'limbs', legBL: 'limbs', legBR: 'limbs',
  eyeL: 'facial', eyeR: 'facial', pupilL: 'facial', pupilR: 'facial',
  glintL: 'facial', glintR: 'facial', browL: 'facial', browR: 'facial',
  mouthOpen: 'facial', tongue: 'facial', mouth: 'facial', mouth2: 'facial',
  nose: 'facial', snout: 'facial',
};

/** 动作 → 允许写入的通道。ears 只授权给受冲击/急停类事件。 */
export const ACTION_CHANNELS: Record<string, Channel[]> = {
  walk: ['root', 'limbs', 'head', 'tail', 'shadow'],
  run: ['root', 'limbs', 'head', 'tail', 'shadow'],
  sneak: ['root', 'limbs', 'head', 'tail', 'shadow'],
  jump: ['root', 'limbs', 'head', 'tail', 'ears', 'shadow'],
  land: ['root', 'limbs', 'tail', 'ears', 'shadow'],
  anticipate: ['root', 'limbs', 'tail', 'ears', 'shadow'],
  settle: ['root', 'limbs', 'tail', 'ears', 'shadow'],
  blink: ['facial'],
  look: ['facial', 'head'],
  express: ['facial'],
  speak: ['facial', 'head'],
  reaction: ['root', 'limbs', 'facial', 'tail', 'ears', 'shadow'],
  breathe: ['root', 'limbs', 'tail', 'head', 'shadow'],
  point: ['limbs', 'head', 'tail'],
};

/** 通道复位值：全部是相对角色几何基准的偏移，因此 rest 为 0/1（口型嘴默认闭合） */
export function channelRest(role: string): Record<string, number> {
  const base = { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 };
  if (role === 'mouthOpen' || role === 'tongue') return { ...base, scaleY: 0.02 };
  return base;
}

/** 动作目录：供 anim.discover / 资源 / 提示词使用 */
export const ACTION_CATALOG: Array<{ name: string; summary: string; defaults: Record<string, number | string> }> = [
  { name: 'walk', summary: '对角步态行走，四肢交替相位、重心起伏、尾巴/耳朵延迟跟随', defaults: { frames: 48, period: 16, stride: 9, bounce: 3 } },
  { name: 'run', summary: '快速奔跑，大步幅、明显起伏、身体前倾与大幅尾巴摆动', defaults: { frames: 36, period: 10, stride: 16, bounce: 7 } },
  { name: 'sneak', summary: '蹑手蹑脚，长周期低重心的慢速潜行', defaults: { frames: 60, period: 28, stride: 5, bounce: 1.5 } },
  { name: 'jump', summary: '预备下蹲→拉伸起跳→抛物线空中→落地压扁→阻尼回稳', defaults: { frames: 36, height: 130, intensity: 1 } },
  { name: 'land', summary: '落地缓冲与回弹，含接地阴影放大', defaults: { frames: 18, intensity: 1 } },
  { name: 'anticipate', summary: '反向蓄力预备动作', defaults: { frames: 10, intensity: 1 } },
  { name: 'settle', summary: '阻尼振荡回稳（跟随动作收尾）', defaults: { frames: 16, intensity: 1 } },
  { name: 'blink', summary: '眨眼：2 帧闭合、3 帧睁开，左右眼与瞳仁高光同步', defaults: { frames: 8 } },
  { name: 'look', summary: '视线转移：瞳仁位移 + 头部微转 + 眉眼配合', defaults: { frames: 12, distance: 5 } },
  { name: 'express', summary: '表情预设 happy/angry/surprised/scared/smug/dizzy/neutral', defaults: { frames: 12, expression: 'surprised' } },
  { name: 'speak', summary: '按音节序列生成 viseme 口型张合', defaults: { frames: 24 } },
  { name: 'reaction', summary: '卡通反应：定格→眼睛放大→弹起→回稳', defaults: { frames: 20, intensity: 1 } },
  { name: 'breathe', summary: '待机呼吸起伏，带轻微尾巴与耳朵重叠动作', defaults: { frames: 48 } },
  { name: 'point', summary: '抬前肢指向目标并回稳', defaults: { frames: 16 } },
];

/** 把语义动作编译为原子命令 */
export function expandAct(spec: ActSpec, ctx: ActContext): Command[] {
  const cmds: Command[] = [];
  const action = String(spec.action ?? '');
  if (!ACTIONS.includes(action as typeof ACTIONS[number])) {
    throw new Error(`未知动作 ${action}；可用：${ACTIONS.join('/')}`);
  }

  const start = Math.max(0, Math.round(Number(spec.frame ?? 0)));
  const total = Math.max(2, Math.round(Number(spec.frames ?? ACTION_CATALOG.find(a => a.name === action)?.defaults.frames ?? 24)));
  const step = Math.max(1, Math.round(Number(spec.step ?? 2)));
  const intensity = clamp(Number(spec.intensity ?? 1), 0, 3);
  const baseX = Number(spec.x ?? ctx.baseX);
  const baseY = Number(spec.y ?? ctx.baseY);
  const dx = Number(spec.dx ?? 0);

  const emitFrame = (offset: number, t: number, fn: (f: number, t: number) => void) => {
    const f = start + Math.round(offset);
    if (f > ctx.maxFrame || f < 0) return;
    fn(f, clamp(t));
  };
  const pose = (f: number, values: Record<string, unknown>) =>
    cmds.push(['character.pose', { root: ctx.root, frame: f, easing: 'linear', ...values }]);
  const allowed = new Set<Channel>(ACTION_CHANNELS[action] ?? ['root', 'limbs', 'head', 'tail', 'ears', 'facial', 'shadow']);
  const usedRoles = new Set<string>();
  /** 带通道门控的部件关键帧写入；不被本动作拥有的部件一律不碰 */
  const part = (role: string, f: number, values: Record<string, unknown>) => {
    const ch = ROLE_CHANNEL[role];
    if (ch && !allowed.has(ch)) return;
    const id = ctx.parts[role];
    if (!id) return;
    usedRoles.add(role);
    cmds.push(['character.posePart', { part: id, frame: f, ...values }]);
  };
  /**
   * P5 关节角写入：与 part() 共用通道门控。
   * 只有真正绑定了 quad mesh 的部件才产出关节曲线；旧式贴片角色完全不受影响（向后兼容）。
   * 同帧的多条肢体先缓冲，收尾时合并成一条 mesh.poseBatch —— 5 条肢体只需 1 次文档扫描，
   * 这是全片尺度上 anim.act 不因关节曲线数量爆炸而超时的关键。
   */
  const meshBuffer = new Map<number, Array<Record<string, unknown>>>();
  const queueMesh = (f: number, pose: Record<string, unknown>) => {
    const arr = meshBuffer.get(f) ?? [];
    arr.push(pose);
    meshBuffer.set(f, arr);
  };
  const flushMesh = () => {
    for (const [f, poses] of [...meshBuffer].sort((a, b) => a[0] - b[0])) {
      cmds.push(['mesh.poseBatch', { frame: f, poses }]);
    }
    meshBuffer.clear();
  };
  const limb = (role: string, f: number, drive: { bend?: number; stretch?: number; wave?: number; freq?: number }) => {
    const ch = ROLE_CHANNEL[role];
    if (ch && !allowed.has(ch)) return;
    const info = ctx.limbs?.[role];
    const id = ctx.parts[role];
    if (!info || !id) return;
    usedRoles.add(role);
    const state = compileLimb({
      action, kind: info.kind, segments: info.segments,
      t: clamp((f - start) / Math.max(1, total)), ...drive,
    });
    const r3 = (v: number) => Math.round(v * 1000) / 1000;
    queueMesh(f, {
      element: id,
      angles: state.angles.map(r3), stretch: r3(state.stretch), squash: r3(state.squash),
    });
  };
  /** 收尾复位：动作结束后把所有动用过的通道写回 rest，杜绝姿态无限延续与跨动作串扰 */
  const finish = (): Command[] => {
    if (spec.reset === false) { flushMesh(); return cmds; }
    const f = start + total + 1;
    if (f > ctx.maxFrame) { flushMesh(); return cmds; }
    for (const role of usedRoles) {
      const id = ctx.parts[role];
      if (id) cmds.push(['character.posePart', { part: id, frame: f, ...channelRest(role) }]);
      const info = ctx.limbs?.[role];
      if (id && info) {
        const rest = limbRest(info.segments);
        queueMesh(f, { element: id, angles: rest.angles, stretch: 1, squash: 1 });
      }
    }
    flushMesh();
    return cmds;
  };
  const sq = (f: number, k: number, values: Record<string, unknown> = {}) => {
    const s = squash(k);
    pose(f, { scaleX: ctx.scale * s.scaleX, scaleY: ctx.scale * s.scaleY, ...values });
  };
  /** 接地阴影：抵消根节点垂直位移，并按离地高度缩小 */
  const shadow = (f: number, rootY: number, heightRatio = 0) => {
    const shrink = 1 - 0.42 * clamp(heightRatio);
    part('shadow', f, {
      y: -(rootY - baseY) / Math.max(0.01, Math.abs(ctx.scale)),
      scaleX: shrink, scaleY: shrink,
    });
  };
  /** 采样：一拍二为主，末尾补齐，避免关键帧过密 */
  const each = (fn: (f: number, t: number) => void) => {
    for (let o = 0; o <= total; o += step) emitFrame(o, o / total, fn);
    if (total % step !== 0) emitFrame(total, 1, fn);
  };

  // ── 步态类：走 / 跑 / 潜行 ────────────────────────────────────────────
  if (action === 'walk' || action === 'run' || action === 'sneak') {
    const g = action === 'run'
      ? { period: 10, stride: 16, bounce: 7, sway: 7, tail: 17, ear: 6, leg: 30, lift: 7 }
      : action === 'sneak'
        ? { period: 28, stride: 5, bounce: 1.5, sway: 1.5, tail: 6, ear: 2, leg: 13, lift: 1.5 }
        : { period: 16, stride: 9, bounce: 3, sway: 2.5, tail: 10, ear: 3, leg: 20, lift: 2.5 };
    const period = Number(spec.period ?? g.period);
    const A = intensity;
    each((f, t) => {
      const phase = TAU * (t * total) / period;
      const bounce = g.bounce * A * Math.abs(Math.sin(phase));
      const rootY = baseY - bounce;
      pose(f, {
        x: baseX + dx * t, y: rootY,
        rotation: g.sway * A * 0.35 * Math.sin(phase),
      });
      // 对角步态：FL+BR 同相，FR+BL 反相；腿绕髋部旋转 + 步幅平移
      const s1 = Math.sin(phase), s2 = Math.sin(phase + Math.PI);
      for (const [role, s] of [['legFL', s1], ['legBR', s1], ['legFR', s2], ['legBL', s2]] as const) {
        // 摆动相抬腿：髋部枢轴上移 + 沿髋部缩短 + 旋转，三者叠加才有「迈步」的可读性
        const swing = Math.max(0, s);
        const info = ctx.limbs?.[role];
        // 前肢(arm)已有肘部关节曲线，整肢旋转减半，避免两条前肢交叉成「折纸箭头」
        const arm = info?.kind === 'arm';
        part(role, f, {
          rotation: g.leg * A * s * (arm ? 0.55 : 1),
          x: g.stride * A * 0.45 * s * (arm ? 0.6 : 1),
          y: -g.lift * A * swing,
          scaleY: 1 - 0.16 * A * swing,
          scaleX: 1 + 0.10 * A * swing,
        });
        // P5：整肢摆动之外，膝/肘按步态相位弯曲，摆动相缩短、支撑相蹬直
        if (info) limb(role, f, gaitDrive(info.kind, s, A, g.lift));
      }
      // 跟随与重叠：尾巴相位滞后 3 帧。
      // 耳朵属于「受冲击事件」通道，走路/奔跑时保持静止——参考片里 Tom 的耳朵
      // 只在急停、落地、受惊时抖一下，不做匀速正弦摆动。
      const lag = TAU * 3 / period;
      const tailSwing = Math.sin(phase - lag);
      part('tail', f, { rotation: g.tail * A * tailSwing });
      // 尾巴的行波沿轴传播：根先动、尖滞后，而不是整条尾巴刚性摆动
      if (ctx.limbs?.tail) limb('tail', f, gaitDrive('tail', tailSwing, A, g.tail));
      // 头部反向微转保持稳定视线（Staging）
      part('head', f, { rotation: -g.sway * A * 0.25 * Math.sin(phase) });
      shadow(f, rootY, bounce / Math.max(20, g.bounce * 4));
    });
    return finish();
  }

  // ── 跳跃：预备 → 拉伸起跳 → 抛物线空中 → 落地压扁 → 阻尼回稳 ──────────
  if (action === 'jump') {
    const height = Number(spec.height ?? 130) * intensity;
    const a = 0.14, b = 0.60, c = 0.14, d = 0.12;   // 四段占比
    each((f, t) => {
      let rootY = baseY, k = 0, hr = 0, phase = 0;
      if (t < a) {
        const u = easeIn(t / a);
        rootY = baseY + 12 * intensity * u;
        k = 0.20 * intensity * u;                    // 下蹲压扁（面积守恒）
        phase = -1;
      } else if (t < a + b) {
        const u = (t - a) / b;
        rootY = baseY - height * arc(u);             // 弧线运动
        k = -0.20 * intensity * Math.sin(Math.PI * u); // 上升拉伸、顶点回收
        hr = arc(u);
        phase = u;
      } else if (t < a + b + c) {
        const u = (t - (a + b)) / c;
        k = 0.26 * intensity * (1 - easeOut(u));     // 落地压扁
        phase = 1;
      } else {
        const u = (t - (a + b + c)) / d;
        k = 0.10 * intensity * damped(u);            // 阻尼回稳
        phase = 1.2;
      }
      const travel = t < a ? 0 : t < a + b ? easeInOut((t - a) / b) : 1;
      sq(f, k, { x: baseX + dx * travel, y: rootY });
      // 空中四肢：起跳蹬直 → 顶点收拢 → 下落伸出
      const limbRot = phase < 0 ? 12 * intensity
        : phase <= 1 ? -22 * intensity * arc(clamp(phase)) + 10 * intensity * (phase - 0.5)
          : 8 * intensity;
      part('legFL', f, { rotation: limbRot, x: 4 * intensity * Math.sin(TAU * clamp(phase)) });
      part('legFR', f, { rotation: limbRot * 0.8 });
      part('legBL', f, { rotation: -limbRot * 0.7 });
      part('legBR', f, { rotation: -limbRot * 0.6 });
      // 尾巴拖后 + 延迟摆动，耳朵向后贴再回弹
      part('tail', f, { rotation: -18 * intensity * (phase < 0 ? 0.3 : arc(clamp(phase))) + 6 * intensity * damped(clamp(phase)) });
      part('earL', f, { rotation: -10 * intensity * (phase < 0 ? 0.4 : arc(clamp(phase))) });
      part('earR', f, { rotation: -7 * intensity * (phase < 0 ? 0.4 : arc(clamp(phase))) });
      part('head', f, { rotation: -6 * intensity * Math.sin(Math.PI * clamp(phase)) });
      // P5：预备收膝 → 蹬直拉长 → 顶点收拢 → 落地压弯 → 阻尼回稳（面积守恒）
      let lb = 0, ls = 1, tw = 0;
      if (t < a) {
        const u = easeIn(t / a);
        lb = 16 * intensity * u; ls = 0.88 - 0.03 * u; tw = 10 * intensity * u;
      } else if (t < a + b) {
        const u = (t - a) / b;
        lb = 20 * intensity * arc(u) - 4 * intensity * (1 - u);
        ls = 1 + 0.16 * intensity * arc(u);
        tw = 32 * intensity * arc(u) + 8 * intensity * damped(u);
      } else if (t < a + b + c) {
        const u = clamp((t - (a + b)) / c);
        lb = 26 * intensity * (1 - easeOut(u));
        ls = 0.80 + 0.09 * easeOut(u);
        tw = 34 * intensity * (1 - easeOut(u));
      } else {
        const u = clamp((t - (a + b + c)) / d);
        lb = 8 * intensity * damped(u);
        ls = 1 + 0.05 * intensity * damped(u);
        tw = 18 * intensity * damped(u);
      }
      for (const [role, k] of [['legFL', 0.8], ['legFR', 0.8], ['legBL', 1], ['legBR', 1]] as const) {
        limb(role, f, { bend: lb * k, stretch: 1 + (ls - 1) * k });
      }
      if (ctx.limbs?.tail) limb('tail', f, { wave: tw, freq: 2.1 });
      shadow(f, rootY, hr);
    });
    return finish();
  }

  // ── 落地缓冲 / 蓄力 / 回稳 ───────────────────────────────────────────
  if (action === 'land' || action === 'anticipate' || action === 'settle') {
    each((f, t) => {
      const k = action === 'land' ? 0.28 * intensity * (1 - easeOut(t)) + 0.10 * intensity * damped(t)
        : action === 'anticipate' ? 0.22 * intensity * easeIn(t)
          : 0.12 * intensity * damped(t);
      sq(f, k, { x: baseX + dx * t, y: baseY + (action === 'anticipate' ? 10 * intensity * easeIn(t) : 0) });
      part('tail', f, { rotation: 14 * intensity * damped(t, 1.6, 3.5) });
      part('earL', f, { rotation: 8 * intensity * damped(t, 1.8, 4) });
      part('earR', f, { rotation: -8 * intensity * damped(t, 1.8, 4) });
      // P5：压扁量 k 直接驱动膝肘弯曲与轴向缩短，缓冲后阻尼回弹
      for (const role of ['legFL', 'legFR', 'legBL', 'legBR']) {
        limb(role, f, { bend: 70 * k + 6 * intensity * damped(t), stretch: 1 - 0.62 * k });
      }
      if (ctx.limbs?.tail) limb('tail', f, { wave: 22 * intensity * damped(t, 1.6, 3.5), freq: 1.4 });
      shadow(f, baseY, 0);
    });
    return finish();
  }

  // ── 面部：眨眼 / 视线 / 表情 / 口型 ───────────────────────────────────
  const eyeParts = ['eyeL', 'eyeR', 'pupilL', 'pupilR', 'glintL', 'glintR'];
  const mouthParts = ['mouthOpen', 'tongue'];
  const lineMouth = ['mouth', 'mouth2'];
  const setEyes = (f: number, scaleY: number, scaleX = 1) => {
    for (const r of eyeParts) part(r, f, { scaleY, scaleX });
  };
  const setMouth = (f: number, openness: number) => {
    for (const r of mouthParts) part(r, f, { scaleY: Math.max(0.02, openness) });
    // 张嘴时把静止的 "w" 嘴线收缩掉，避免两套嘴叠画
    for (const r of lineMouth) part(r, f, { scaleY: openness > 0.12 ? 0.02 : 1 });
  };

  if (action === 'blink') {
    const seq = [[0, 1], [2, 0.08], [4, 0.08], [6, 1], [total, 1]] as const;
    for (const [o, v] of seq) emitFrame(o, o / total, f => setEyes(f, v));
    return finish();
  }

  if (action === 'look') {
    const dist = Number(spec.distance ?? 5) * intensity;
    const dir = spec.direction === 'left' ? -1 : spec.direction === 'right' ? 1 : Number(spec.direction ?? 1);
    each((f, t) => {
      const a = easeOut(t) * dist * dir;
      for (const r of ['pupilL', 'pupilR', 'glintL', 'glintR']) part(r, f, { x: a });
      part('head', f, { rotation: 3 * dir * Math.sin(Math.PI * t) });
      part('browL', f, { rotation: -3 * dir * t });
      part('browR', f, { rotation: -3 * dir * t });
    });
    return finish();
  }

  if (action === 'express') {
    const ex = String(spec.expression ?? 'surprised');
    const P: Record<string, { eyeY: number; eyeX: number; browL: number; browR: number; browY: number; mouth: number; pupil: number }> = {
      neutral: { eyeY: 1, eyeX: 1, browL: 0, browR: 0, browY: 0, mouth: 0.02, pupil: 1 },
      happy: { eyeY: 0.75, eyeX: 1.08, browL: -8, browR: 8, browY: -2, mouth: 0.45, pupil: 1 },
      angry: { eyeY: 0.8, eyeX: 1, browL: 20, browR: -20, browY: 3, mouth: 0.16, pupil: 0.85 },
      surprised: { eyeY: 1.35, eyeX: 1.25, browL: -12, browR: 12, browY: -7, mouth: 1, pupil: 0.75 },
      scared: { eyeY: 1.3, eyeX: 1.2, browL: -24, browR: 24, browY: -5, mouth: 0.7, pupil: 0.7 },
      smug: { eyeY: 0.55, eyeX: 1, browL: 14, browR: -4, browY: 0, mouth: 0.18, pupil: 1 },
      dizzy: { eyeY: 0.7, eyeX: 1, browL: -16, browR: 16, browY: -3, mouth: 0.3, pupil: 0.6 },
    };
    const p = P[ex] ?? P.surprised;
    each((f, t) => {
      const a = easeOut(t);
      setEyes(f, 1 + (p.eyeY - 1) * a, 1 + (p.eyeX - 1) * a);
      for (const r of ['pupilL', 'pupilR']) part(r, f, { scaleX: 1 + (p.pupil - 1) * a, scaleY: 1 + (p.pupil - 1) * a });
      part('browL', f, { rotation: p.browL * a, y: p.browY * a });
      part('browR', f, { rotation: p.browR * a, y: p.browY * a });
      setMouth(f, p.mouth * a);
      if (ex === 'dizzy') for (const r of ['pupilL', 'pupilR']) part(r, f, { x: 4 * Math.sin(TAU * 2 * t) });
    });
    return finish();
  }

  if (action === 'speak') {
    let visemes: number[];
    if (Array.isArray(spec.syllables)) visemes = spec.syllables.map(Number);
    else if (typeof spec.syllables === 'string') visemes = spec.syllables.split(',').map(s => Number(s.trim()) || 0);
    else visemes = [0.9, 0.25, 0.7, 0.15, 1, 0.35, 0.8, 0.1];
    const unit = Math.max(2, Math.round(total / Math.max(1, visemes.length)));
    for (let i = 0; i <= visemes.length; i++) {
      const v = i < visemes.length ? visemes[i] : 0.02;
      const f = start + i * unit;
      emitFrame(i * unit, (i * unit) / total, ff => setMouth(ff, v));
      // 音节起音处加轻微头部重音（次级动作）
      if (i < visemes.length) emitFrame(i * unit, (i * unit) / total, ff => part('head', ff, { rotation: -1.5 * v }));
      void f;
    }
    return finish();
  }

  // ── 卡通反应 / 待机呼吸 / 指向 ────────────────────────────────────────
  if (action === 'reaction') {
    each((f, t) => {
      const burst = t < 0.2 ? 0 : t < 0.45 ? easeOut((t - 0.2) / 0.25) : 1 - 0.75 * easeOut((t - 0.45) / 0.55);
      setEyes(f, 1 + 0.45 * intensity * burst, 1 + 0.3 * intensity * burst);
      part('browL', f, { rotation: -16 * intensity * burst, y: -7 * intensity * burst });
      part('browR', f, { rotation: 16 * intensity * burst, y: -7 * intensity * burst });
      setMouth(f, 0.85 * burst);
      // 耳朵只在受惊冲击的窗口内被带动，之后阻尼衰减并由 finish 复位到 rest
      const earBurst = t < 0.45 ? burst : Math.max(0, 1 - easeOut((t - 0.45) / 0.55));
      part('earL', f, { rotation: -16 * intensity * earBurst + 5 * intensity * damped(t, 2, 4) });
      part('earR', f, { rotation: 14 * intensity * earBurst - 5 * intensity * damped(t, 2, 4) });
      const k = -0.16 * intensity * burst + 0.08 * intensity * damped(t);
      sq(f, k, { x: baseX, y: baseY - 6 * intensity * burst });
      part('tail', f, { rotation: -22 * intensity * burst + 12 * intensity * damped(t) });
      // P5：受惊瞬间四肢弹起张开，随后阻尼收拢
      for (const role of ['legFL', 'legFR', 'legBL', 'legBR']) {
        limb(role, f, { bend: -10 * intensity * burst, stretch: 1 + 0.08 * intensity * burst });
      }
      if (ctx.limbs?.tail) limb('tail', f, { wave: 26 * intensity * burst, freq: 2.2 });
      shadow(f, baseY - 6 * intensity * burst, burst * 0.3);
    });
    return finish();
  }

  if (action === 'breathe') {
    each((f, t) => {
      const b = Math.sin(TAU * t * 2);
      sq(f, 0.012 * b * intensity, { x: baseX, y: baseY });
      part('tail', f, { rotation: 5 * intensity * Math.sin(TAU * t * 2 - 0.7) });
      part('head', f, { rotation: -1.2 * intensity * b });
      for (const role of ['legFL', 'legFR', 'legBL', 'legBR']) {
        limb(role, f, { bend: 2.2 * intensity * b, stretch: 1 + 0.008 * intensity * b });
      }
      if (ctx.limbs?.tail) limb('tail', f, { wave: 6 * intensity * Math.sin(TAU * t * 2 - 0.7), freq: 1.2 });
      shadow(f, baseY, 0);
    });
    return finish();
  }

  if (action === 'point') {
    each((f, t) => {
      const a = t < 0.4 ? easeOut(t / 0.4) : 1 - 0.85 * easeOut((t - 0.4) / 0.6);
      part('legFL', f, { rotation: -34 * a, x: 9 * a });
      // P5：指向时前肢肘部伸直、轴向拉长（面积守恒自动变细），末端不再是一整块贴片
      limb('legFL', f, { bend: -10 * a, stretch: 1 + 0.20 * a });
      limb('legFR', f, { bend: 4 * a, stretch: 1 + 0.04 * a });
      part('head', f, { rotation: -5 * a });
      part('tail', f, { rotation: 10 * intensity * damped(t) });
      if (ctx.limbs?.tail) limb('tail', f, { wave: 10 * intensity * damped(t), freq: 1.5 });
    });
    return finish();
  }

  return finish();
}
