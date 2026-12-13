/**
 * AnimaForge 物理引擎
 *
 * 设计要点（借鉴 OpenToonz MCP + rekix，但针对「动画」而非「游戏」重新设计）：
 * 1. 解析式优先：弹跳/跳跃用闭式解直接求任意帧的位置，可随机跳转、可烘焙成关键帧；
 *    顺序模拟引擎（Matter.js）做不到「直接取第 837 帧」，只用于多刚体碰撞。
 * 2. 重力精确：弹起高度严格满足 h' = e² · h（e 为恢复系数），材料预设给出 e。
 * 3. Squash & Stretch 面积恒定：scaleX · scaleY = 1，符合经典动画原则。
 * 4. 确定性：同一输入永远得到同一轨迹，配合工程的 SHA256 渲染校验。
 */

export interface MaterialPreset {
  name: string;
  label: string;
  restitution: number;   // 恢复系数 e，弹起高度 = e² × 下落高度
  friction: number;
  density: number;
  squash: number;        // 该材质的默认挤压强度
}

/** 材料预设：e 取自常见弹性碰撞经验值，弹起高度 = e²·h */
export const MATERIALS: Record<string, MaterialPreset> = {
  clay:     { name: 'clay',     label: '橡皮泥',   restitution: 0.05, friction: 0.9,  density: 0.002, squash: 0.42 },
  pillow:   { name: 'pillow',   label: '枕头',     restitution: 0.20, friction: 0.8,  density: 0.0008, squash: 0.40 },
  wood:     { name: 'wood',     label: '木头',     restitution: 0.45, friction: 0.5,  density: 0.0015, squash: 0.18 },
  rubber:   { name: 'rubber',   label: '橡胶球',   restitution: 0.75, friction: 0.4,  density: 0.001, squash: 0.30 },
  superbally:{ name: 'superbally', label: '超级弹力球', restitution: 0.92, friction: 0.3, density: 0.0012, squash: 0.34 },
  cartoon:  { name: 'cartoon',  label: '卡通（夸张）', restitution: 0.82, friction: 0.35, density: 0.001, squash: 0.38 },
  metal:    { name: 'metal',    label: '金属',     restitution: 0.55, friction: 0.3,  density: 0.004, squash: 0.10 },
};

export function getMaterial(name: string | undefined): MaterialPreset {
  return MATERIALS[name ?? 'cartoon'] ?? MATERIALS.cartoon;
}

import { createRequire } from 'node:module';

const requireModule = createRequire(import.meta.url);
const loadMatter = (): typeof import('matter-js') => requireModule('matter-js') as typeof import('matter-js');

export interface PhysicsFrame {
  frame: number;
  x: number;
  y: number;
  vy: number;
  vx: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
  contact: boolean;
}

export interface BounceOptions {
  fps: number;
  frames: number;              // 要烘焙的总帧数
  startX?: number;
  startY: number;              // 物体中心初始 y
  restY: number;               // 物体中心静止时的 y（落在地面上）
  material?: string;           // 材料预设名
  restitution?: number;        // 覆盖材料预设的 e
  gravity?: number;            // px/s²，默认 2400
  initialVy?: number;          // 初始竖直速度（px/s，向下为正），默认 0
  squash?: number;             // 覆盖挤压强度 0..0.6
  stretch?: number;            // 拉伸强度，默认 squash×0.6
  x?: number;                  // 固定 x（默认 startX ?? 0）
  vx?: number;                 // 水平速度（px/s）
  offsetX?: number;            // 部件相对角色中心的几何偏移（保持角色不散架）
  offsetY?: number;
  contactFrames?: number;      // 接触挤压持续的帧数，默认 2
  minBounceVy?: number;        // 小于该速度则静止，默认 22 px/s
}

export interface BounceMetrics {
  dropHeight: number;
  restitution: number;
  gravity: number;
  firstImpactVy: number;
  firstReboundHeight: number;  // 应 ≈ e² × dropHeight
  firstReboundRatio: number;   // 应 ≈ e²
  bounceCount: number;
  settleTime: number;          // 静止所需秒数
  contactFrames: number[];
}

export interface BounceResult {
  frames: PhysicsFrame[];
  metrics: BounceMetrics;
}

interface FlightSegment {
  tStart: number;
  duration: number;
  y0: number;
  vy0: number;
  bounceIndex: number;
}

/**
 * 解析式弹跳：闭式求解每一帧，可随机访问任意帧。
 * 严格保证 h' = e²·h，并把 squash & stretch 烘焙进 scaleX/scaleY。
 */
export function bounceTrajectory(options: BounceOptions): BounceResult {
  const g = Math.max(1, Number(options.gravity ?? 2400));
  const material = getMaterial(options.material);
  const e = Math.max(0, Math.min(0.99, Number(options.restitution ?? material.restitution)));
  const squashAmount = Math.max(0, Math.min(0.6, Number(options.squash ?? material.squash)));
  const stretchAmount = Math.max(0, Math.min(0.6, Number(options.stretch ?? squashAmount * 0.6)));
  const contactWindowFrames = Math.max(1, Number(options.contactFrames ?? 2));
  const minBounceVy = Math.max(0, Number(options.minBounceVy ?? 22));
  const fps = Math.max(1, Number(options.fps ?? 30));
  const startY = Number(options.startY);
  const restY = Number(options.restY);
  const initialVy = Number(options.initialVy ?? 0);
  const x0 = Number(options.x ?? options.startX ?? 0);
  const vx = Number(options.vx ?? 0);

  const h = restY - startY;                 // 下落高度（正 = 向下落）
  if (!(h > 0) && !(initialVy > 0)) {
    throw Object.assign(new Error('startY 必须高于 restY，或提供正的 initialVy'), { code: 'INVALID_PARAM' });
  }

  // 第一次触地：解 0.5·g·t² + v0·t - h = 0
  const disc = initialVy * initialVy + 2 * g * h;
  const tFirst = (-initialVy + Math.sqrt(Math.max(0, disc))) / g;
  const impactVy = Math.sqrt(Math.max(0, disc));   // 触地瞬间速度（向下）

  const segments: FlightSegment[] = [];
  segments.push({ tStart: 0, duration: tFirst, y0: startY, vy0: initialVy, bounceIndex: 0 });

  const contacts: Array<{ t: number; vy: number }> = [{ t: tFirst, vy: impactVy }];
  let cursor = tFirst;
  let bounceCount = 0;
  for (let k = 1; k <= 60; k++) {
    const rebound = Math.pow(e, k) * impactVy;
    if (rebound < minBounceVy) break;
    const duration = 2 * rebound / g;
    segments.push({ tStart: cursor, duration, y0: restY, vy0: -rebound, bounceIndex: k });
    contacts.push({ t: cursor + duration, vy: rebound });
    cursor += duration;
    bounceCount++;
  }
  const settleTime = cursor;

  const result: PhysicsFrame[] = [];
  const contactWindow = (contactWindowFrames / fps);
  for (let f = 0; f < options.frames; f++) {
    const t = f / fps;
    let seg = segments[segments.length - 1];
    for (const s of segments) {
      if (t < s.tStart + s.duration || s === segments[segments.length - 1]) { seg = s; break; }
    }
    const tau = Math.max(0, t - seg.tStart);
    let y = seg.y0 + seg.vy0 * tau + 0.5 * g * tau * tau;
    if (y > restY) y = restY;
    const vy = seg.vy0 + g * tau;
    const x = x0 + vx * t + Number(options.offsetX ?? 0);
    y += Number(options.offsetY ?? 0);

    // 找最近的接触时刻 → 挤压；否则按速度拉伸（面积恒定）
    let nearest: { dt: number; ratio: number } | null = null;
    for (const c of contacts) {
      const dt = Math.abs(t - c.t);
      if (dt < contactWindow && (!nearest || dt < nearest.dt)) {
        nearest = { dt, ratio: Math.min(1, c.vy / Math.max(1, impactVy)) };
      }
    }

    let scaleY: number;
    let contact = false;
    if (nearest) {
      contact = true;
      const intensity = (1 - nearest.dt / contactWindow) * (0.45 + 0.55 * nearest.ratio);
      scaleY = 1 - squashAmount * intensity;
    } else {
      const speedRatio = Math.min(1, Math.abs(vy) / Math.max(1, impactVy));
      scaleY = 1 + stretchAmount * speedRatio;
    }
    const scaleX = 1 / scaleY;  // 面积恒定

    result.push({
      frame: f, x, y, vy, vx, scaleX, scaleY,
      rotation: 0, contact,
    });
  }

  return {
    frames: result,
    metrics: {
      dropHeight: h,
      restitution: e,
      gravity: g,
      firstImpactVy: impactVy,
      firstReboundHeight: Math.pow(e, 2) * h,
      firstReboundRatio: Math.pow(e, 2),
      bounceCount,
      settleTime,
      contactFrames: contacts.map(c => Math.round(c.t * fps)),
    },
  };
}

export interface JumpOptions {
  fps: number;
  frames: number;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  gravity?: number;
  apexHeight?: number;    // 相对起跳点的最高点高度（px，向上为正）
  rotation?: number;      // 全程旋转角度（度）
  squash?: number;
  offsetX?: number;       // 部件相对角色中心的几何偏移
  offsetY?: number;
}

/**
 * 跳跃轨迹：给定起终点与拱高，闭式求抛物线。用于「跳上桌子」等配方跳跃。
 */
export function jumpTrajectory(options: JumpOptions): PhysicsFrame[] {
  const g = Math.max(1, Number(options.gravity ?? 2400));
  const fps = Math.max(1, Number(options.fps ?? 30));
  const sx = Number(options.startX), sy = Number(options.startY);
  const ex = Number(options.endX), ey = Number(options.endY);
  const dx = ex - sx, dy = ey - sy;
  const apex = Math.max(1, Number(options.apexHeight ?? Math.abs(dy) * 0.6 + 80));
  const squash = Math.max(0, Math.min(0.6, Number(options.squash ?? 0.3)));
  // 以最高点为零势能：vy0 = sqrt(2·g·apex)，vy_end 由能量守恒求得
  const vy0 = -Math.sqrt(2 * g * apex);
  const vyEndSquared = vy0 * vy0 + 2 * g * dy;
  const vyEnd = Math.sign(dy || 1) * Math.sqrt(Math.max(0, vyEndSquared));
  const flight = (vyEnd - vy0) / g;    // 总飞行时间（秒）
  const vx = dx / flight;
  const spin = Number(options.rotation ?? 0);
  const result: PhysicsFrame[] = [];
  for (let f = 0; f < options.frames; f++) {
    const t = Math.min(flight, f / fps);
    const x = sx + vx * t + Number(options.offsetX ?? 0);
    const y = sy + vy0 * t + 0.5 * g * t * t + Number(options.offsetY ?? 0);
    const vy = vy0 + g * t;
    const speedRatio = Math.min(1, Math.abs(vy) / Math.abs(vy0));
    const syScale = 1 + squash * 0.5 * speedRatio;
    result.push({
      frame: f, x, y, vx, vy,
      scaleX: 1 / syScale, scaleY: syScale,
      rotation: spin * (t / flight),
      contact: f / fps >= flight,
    });
  }
  return result;
}

export interface SpringOptions {
  fps: number;
  frames: number;
  targets: Array<{ x: number; y: number }>;  // 每个目标帧的挂点位置（长度应 = frames）
  stiffness?: number;   // 弹簧刚度 k
  damping?: number;     // 阻尼 c
  amplitude?: number;   // 跟随幅度（尾部/头发长度）
}

/**
 * 弹簧跟随：用阻尼谐振子计算滞后偏移，用于尾巴、头发、披风的二次运动（follow-through）。
 * 固定步长积分保证确定性。
 */
export function springFollowThrough(options: SpringOptions): PhysicsFrame[] {
  const k = Math.max(0.1, Number(options.stiffness ?? 90));
  const c = Math.max(0, Number(options.damping ?? 12));
  const amp = Math.max(0, Number(options.amplitude ?? 1));
  const dt = 1 / Math.max(1, Number(options.fps ?? 30));
  let ox = 0, oy = 0, vx = 0, vy = 0;
  const out: PhysicsFrame[] = [];
  for (let f = 0; f < options.frames; f++) {
    const target = options.targets[f] ?? options.targets[options.targets.length - 1] ?? { x: 0, y: 0 };
    // 半隐式欧拉：a = -k·x - c·v
    const ax = -k * ox - c * vx;
    const ay = -k * oy - c * vy;
    vx += ax * dt; vy += ay * dt;
    ox += vx * dt; oy += vy * dt;
    out.push({
      frame: f, x: target.x + ox * amp, y: target.y + oy * amp,
      vx, vy, scaleX: 1, scaleY: 1, rotation: 0, contact: false,
    });
  }
  return out;
}

export interface RigidBodySpec {
  id: string;
  shape: 'circle' | 'rect';
  x: number;
  y: number;
  radius?: number;
  width?: number;
  height?: number;
  material?: string;
  isStatic?: boolean;
  vx?: number;
  vy?: number;
}

export interface RigidSimResult {
  frames: Array<Record<string, { x: number; y: number; angle: number }>>;
  durationMs: number;
}

/**
 * 多刚体碰撞：用 Matter.js 以固定步长模拟，结果烘焙为逐帧关键帧。
 * 注意：Matter.js 是顺序模拟，不能随机访问——所以必须先模拟再烘焙。
 */
export function simulateRigidBodies(
  bodies: RigidBodySpec[],
  options: { fps: number; frames: number; gravityY?: number; groundY?: number; groundWidth?: number },
): RigidSimResult {
  // 动态导入在调用时完成，避免无碰撞场景也加载
  const Matter = loadMatter();
  const { Engine, Bodies, Composite } = Matter;
  const engine = Engine.create({ gravity: { x: 0, y: options.gravityY ?? 1, scale: 0.001 } });
  const mapped = new Map<string, import('matter-js').Body>();

  for (const spec of bodies) {
    const mat = getMaterial(spec.material);
    const opts: import('matter-js').IChamferableBodyDefinition & { restitution?: number; friction?: number } = {
      isStatic: spec.isStatic === true,
      restitution: mat.restitution,
      friction: mat.friction,
      density: mat.density,
      label: spec.id,
    };
    let body: import('matter-js').Body;
    if (spec.shape === 'circle') {
      body = Bodies.circle(spec.x, spec.y, Math.max(1, spec.radius ?? 20), opts);
    } else {
      body = Bodies.rectangle(spec.x, spec.y, Math.max(1, spec.width ?? 40), Math.max(1, spec.height ?? 40), opts);
    }
    if (spec.vx || spec.vy) Body_setVelocity(body, spec.vx ?? 0, spec.vy ?? 0);
    mapped.set(spec.id, body);
  }

  const groundY = Number(options.groundY ?? 600);
  const gw = Math.max(200, Number(options.groundWidth ?? 4000));
  const ground = Bodies.rectangle(gw / 2, groundY + 30, gw, 60, { isStatic: true, label: '__ground' });
  Composite.add(engine.world, [...mapped.values(), ground]);

  const stepMs = 1000 / Math.max(1, Number(options.fps ?? 30));
  const frames: Array<Record<string, { x: number; y: number; angle: number }>> = [];
  for (let f = 0; f < options.frames; f++) {
    Engine.update(engine, stepMs);
    const snap: Record<string, { x: number; y: number; angle: number }> = {};
    for (const [id, body] of mapped) {
      snap[id] = { x: body.position.x, y: body.position.y, angle: body.angle };
    }
    frames.push(snap);
  }
  return { frames, durationMs: options.frames * stepMs };
}

function Body_setVelocity(body: import('matter-js').Body, vx: number, vy: number): void {
  const Matter = loadMatter();
  Matter.Body.setVelocity(body, { x: vx, y: vy });
}
