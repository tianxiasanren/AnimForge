/**
 * L4 · 动势与特效编译器
 *
 * 与 anim.act 同构：把一条语义特效指令编译成原子、可编辑的 DSL 命令
 * （建层、画线、复制元素、关键帧淡入淡出），能力属于软件内核。
 * 生成的仍然是普通的元素与关键帧，用户/AI 可以逐帧继续修改。
 */

import type { Project } from './types.js';
import { smoothClosed } from './mesh.js';

export type FXCommand = [string, Record<string, unknown>, { as?: string }?];

export const FX_ACTIONS = [
  'speedLines', 'smear', 'dust', 'flash', 'groundShadow',
  'puff', 'particles', 'emotionCloud', 'list',
] as const;

export const FX_CATALOG: Array<{ name: string; summary: string; defaults: Record<string, number | string> }> = [
  { name: 'speedLines', summary: '速度线：沿运动反方向的一组锥形线，带出现/淡出关键帧', defaults: { frames: 8, count: 7, length: 90, spread: 60, direction: 0 } },
  { name: 'smear', summary: '多重曝光残影：复制目标元素并错位淡出，表现快速位移', defaults: { frames: 5, copies: 3, dx: -18, opacity: 0.42 } },
  { name: 'dust', summary: '落地烟尘：小椭圆云向外扩散、抬升并淡出', defaults: { frames: 12, count: 7, spread: 70, rise: 22 } },
  { name: 'flash', summary: '冲击闪光：放射状冲击线 + 中心亮斑，短促淡出', defaults: { frames: 6, radius: 60, rays: 9 } },
  { name: 'groundShadow', summary: '接地阴影：逐帧跟踪目标离地高度，阴影缩小/变淡/反向补偿', defaults: { width: 60, height: 10 } },
  { name: 'puff', summary: '团块卡通烟尘：不规则闭合赛璐璐轮廓 + 多级 puff + 扩散淡出（对应参考片急停烟云）', defaults: { frames: 12, count: 5, levels: 3, lobes: 7, radius: 26, spread: 60 } },
  { name: 'particles', summary: '通用粒子发射器：方向锥/初速/重力/寿命/色板/尺寸，逐粒子轨迹可编辑', defaults: { count: 14, life: 18, speed: 8, spread: 120, gravity: 0.5, size: 6 } },
  { name: 'emotionCloud', summary: '黑色情绪云：深色团块 + 锯齿闪电，用于惊恐/愤怒定格', defaults: { frames: 10, count: 4, radius: 30 } },
];

const num = (v: unknown, d: number) => v === undefined ? d : Number(v);
const str = (v: unknown, d: string) => v === undefined ? d : String(v);
const DEG = Math.PI / 180;
/** 确定性伪随机，保证同一指令重复执行得到完全相同的特效 */
const rand = (seed: number) => {
  const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
};

/** 三段式淡入淡出：前帧隐藏 → 出现帧 → 消失帧 */
function fade(id: string, frame: number, frames: number, peak: number, extra?: (f: number, tag: string) => FXCommand): FXCommand[] {
  const out: FXCommand[] = [];
  if (frame > 0) out.push(['keyframe.set', { elementId: id, frame: frame - 1, opacity: 0 }]);
  out.push(['keyframe.set', { elementId: id, frame, opacity: peak }]);
  if (extra) out.push(extra(frame, 'on'));
  const end = frame + Math.max(1, frames);
  out.push(['keyframe.set', { elementId: id, frame: end, opacity: 0 }]);
  if (extra) out.push(extra(end, 'off'));
  return out;
}

/** 简化读取元素在指定帧的位姿（避免与引擎求值层循环依赖） */
function poseAt(project: Project, id: string, frame: number): { x: number; y: number; scaleX: number; scaleY: number } {
  let found: { x: number; y: number; scaleX: number; scaleY: number } | undefined;
  for (const layer of project.layers) {
    const keys = layer.frames.filter(f => f.type === 'keyframe').sort((a, b) => a.index - b.index);
    let k0 = keys[0];
    for (const k of keys) if (k.index <= frame) k0 = k; else break;
    const k1 = keys.find(k => k.index > frame);
    const a = (k0?.elements ?? []).find(e => e.id === id);
    if (!a) continue;
    const b = (k1?.elements ?? []).find(e => e.id === id);
    const t = k1 && b ? (frame - k0.index) / Math.max(1, k1.index - k0.index) : 0;
    const lerp = (p: number, q: number) => p + (q - p) * t;
    found = b ? {
      x: lerp(a.transform.x, b.transform.x), y: lerp(a.transform.y, b.transform.y),
      scaleX: lerp(a.transform.scaleX, b.transform.scaleX), scaleY: lerp(a.transform.scaleY, b.transform.scaleY),
    } : { x: a.transform.x, y: a.transform.y, scaleX: a.transform.scaleX, scaleY: a.transform.scaleY };
    break;
  }
  return found ?? { x: 0, y: 0, scaleX: 1, scaleY: 1 };
}

/** 不规则闭合团块：极坐标凸起 + Catmull-Rom 平滑柄，确定性可复现 */
function blobPoints(cx: number, cy: number, r: number, lobes: number, seed: number): Array<{ x: number; y: number; inX?: number; inY?: number; outX?: number; outY?: number }> {
  const pts: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < lobes; i++) {
    const a = (i / lobes) * Math.PI * 2;
    const rr = r * (0.75 + 0.45 * rand(seed + i * 3));
    pts.push({ x: cx + Math.cos(a) * rr, y: cy + Math.sin(a) * rr });
  }
  return smoothClosed(pts, 0.2);
}

export function expandFX(cmd: Record<string, unknown>, project: Project): FXCommand[] {
  const action = String(cmd.action ?? cmd.op ?? '').replace(/^fx\./, '');
  const frame = Math.max(0, Math.round(num(cmd.frame, 0)));
  // 严格两阶段：先创建全部元素，再统一写关键帧。
  // 否则先建的关键帧会冻结当时的元素集合，后建元素在更早帧的淡入关键帧会找不到自己。
  const spawn: FXCommand[] = [], anim: FXCommand[] = [];
  const out = {
    push: (...cs: FXCommand[]) => {
      for (const c of cs) {
        const isSpawn = c[0] === 'layer.add' || c[0].startsWith('shape.') || c[0] === 'element.duplicate';
        (isSpawn ? spawn : anim).push(c);
      }
    },
  };
  // anim 必须按帧升序执行：ensureKeyframe 会克隆「当前求值状态」创建关键帧，
  // 若先创建晚帧，会把尚未淡出的元素状态固化进去，导致后续淡出关键帧被覆盖（FX 显隐残留）。
  const done = () => [
    ...spawn,
    ...anim.slice().sort((a, b) => (Number(a[1].frame) || 0) - (Number(b[1].frame) || 0)),
  ];
  const layerName = str(cmd.layerName, `FX ${action}`);
  const useLayer = cmd.layer ? String(cmd.layer) : null;
  const below = action === 'groundShadow';
  const layerRef = useLayer ?? '$FXLayer';
  if (!useLayer) {
    out.push(['layer.add', { name: layerName, index: below ? -1 : 1000, opacity: 1 }, { as: 'FXLayer' }]);
  }

  if (action === 'speedLines') {
    const frames = num(cmd.frames, 8);
    const count = num(cmd.count, 7);
    const length = num(cmd.length, 90);
    const spread = num(cmd.spread, 60);
    const dir = num(cmd.direction, 0) * DEG;
    const x = num(cmd.x, 0), y = num(cmd.y, 0);
    const color = str(cmd.color, '#2B3A4A');
    const width = num(cmd.strokeWidth, 3);
    const peak = num(cmd.opacity, 0.8);
    const ux = Math.cos(dir), uy = Math.sin(dir);
    const px = -uy, py = ux;
    for (let i = 0; i < count; i++) {
      const r = rand(i + 1 + frame * 0.07);
      const off = (r - 0.5) * 2 * spread;
      const l = length * (0.55 + 0.6 * rand(i + 91));
      const sx = x + px * off - ux * l * 0.15;
      const sy = y + py * off - uy * l * 0.15;
      out.push(['shape.addLine', {
        layerId: layerRef, frame, fxRole: 'speedline',
        x1: sx, y1: sy, x2: sx - ux * l, y2: sy - uy * l,
        style: { stroke: color, strokeWidth: width * (0.6 + 0.8 * rand(i + 17)), lineCap: 'round', blur: num(cmd.blur, 0) },
      }, { as: `SL${i}` }]);
      out.push(...fade(`$SL${i}`, frame, frames, peak * (0.6 + 0.4 * rand(i + 5))));
    }
    return done();
  }

  if (action === 'smear') {
    const element = String(cmd.element ?? cmd.elementId ?? cmd.id ?? '');
    if (!element) throw new Error('fx.smear 需要 element（要产生残影的目标元素 ID）');
    const frames = num(cmd.frames, 5);
    const copies = num(cmd.copies, 3);
    const dx = num(cmd.dx, -18), dy = num(cmd.dy, 0);
    const peak = num(cmd.opacity, 0.42);
    const p = poseAt(project, element, frame);
    for (let i = 1; i <= copies; i++) {
      const k = i / copies;
      out.push(['element.duplicate', { id: element, dx: dx * k, dy: dy * k, fxRole: 'smear' }, { as: `SM${i}` }]);
      out.push(['keyframe.set', { elementId: `$SM${i}`, frame: Math.max(0, frame - 1), opacity: 0 }]);
      out.push(['keyframe.set', {
        elementId: `$SM${i}`, frame, opacity: peak * (1 - 0.6 * k),
        transform: { x: p.x + dx * k, y: p.y + dy * k, scaleX: p.scaleX * (1 - 0.12 * k), scaleY: p.scaleY * (1 + 0.06 * k) },
        style: { blur: num(cmd.blur, 2) * k },
      }]);
      out.push(['keyframe.set', { elementId: `$SM${i}`, frame: frame + Math.max(1, frames), opacity: 0 }]);
    }
    return done();
  }

  if (action === 'dust') {
    const frames = num(cmd.frames, 12);
    const count = num(cmd.count, 7);
    const spread = num(cmd.spread, 70);
    const rise = num(cmd.rise, 22);
    const color = str(cmd.color, '#D9C7A8');
    const x = num(cmd.x, 0), y = num(cmd.y, 0);
    const size = num(cmd.size, 9);
    for (let i = 0; i < count; i++) {
      const side = i % 2 === 0 ? -1 : 1;
      const k = (i + 1) / count;
      const rad = size * (0.6 + 0.8 * rand(i + 3));
      const ox = x + side * (6 + 14 * k), oy = y - rand(i + 21) * 6;
      out.push(['shape.addEllipse', {
        layerId: layerRef, frame, fxRole: 'dust', x: ox, y: oy, rx: rad, ry: rad * 0.8,
        style: { fill: color, blur: num(cmd.blur, 0.6) },
      }, { as: `DU${i}` }]);
      out.push(...fade(`$DU${i}`, frame, frames, num(cmd.opacity, 0.85), (f, tag) => ['keyframe.set', {
        elementId: `$DU${i}`, frame: f,
        transform: { x: ox + side * spread * k * (tag === 'off' ? 1 : 0.15), y: oy - rise * k * (tag === 'off' ? 1 : 0.1), scaleX: tag === 'off' ? 1.5 : 1, scaleY: tag === 'off' ? 1.5 : 1 },
      }]));
    }
    return done();
  }

  if (action === 'flash') {
    const frames = num(cmd.frames, 6);
    const radius = num(cmd.radius, 60);
    const rays = num(cmd.rays, 9);
    const color = str(cmd.color, '#FFF3C4');
    const x = num(cmd.x, 0), y = num(cmd.y, 0);
    for (let i = 0; i < rays; i++) {
      const a = (i / rays) * Math.PI * 2 + rand(i) * 0.15;
      const r0 = radius * 0.35, r1 = radius * (0.9 + 0.4 * rand(i + 7));
      out.push(['shape.addLine', {
        layerId: layerRef, frame, fxRole: 'flash',
        x1: x + Math.cos(a) * r0, y1: y + Math.sin(a) * r0,
        x2: x + Math.cos(a) * r1, y2: y + Math.sin(a) * r1,
        style: { stroke: color, strokeWidth: num(cmd.strokeWidth, 5), lineCap: 'round', glow: { color: str(cmd.glow, '#FFE08A'), blur: 8 } },
      }, { as: `FL${i}` }]);
      out.push(...fade(`$FL${i}`, frame, frames, num(cmd.opacity, 0.95)));
    }
    return done();
  }

  if (action === 'groundShadow') {
    const element = String(cmd.element ?? cmd.elementId ?? cmd.id ?? '');
    if (!element) throw new Error('fx.groundShadow 需要 element（要跟踪的目标元素 ID）');
    const from = Math.max(0, Math.round(num(cmd.from, 0)));
    const to = Math.min(project.durationFrames - 1, Math.round(num(cmd.to, num(cmd.frames, 30))));
    const groundY = num(cmd.groundY, 0);
    const w = num(cmd.width, 60), h = num(cmd.height, 10);
    const color = str(cmd.color, 'rgba(43,58,74,0.32)');
    const step = Math.max(1, Math.round(num(cmd.step, 2)));
    out.push(['shape.addEllipse', {
      layerId: layerRef, frame: from, fxRole: 'shadow', x: 0, y: groundY, rx: w, ry: h,
      style: { fill: color, blur: num(cmd.blur, 3) },
    }, { as: 'GS' }]);
    for (let f = from; f <= to; f += step) {
      const p = poseAt(project, element, f);
      const rise = Math.max(0, groundY - p.y);
      const k = Math.max(0.35, 1 - rise / 260);
      out.push(['keyframe.set', {
        elementId: '$GS', frame: f,
        transform: { x: p.x, y: groundY, scaleX: k, scaleY: k },
        opacity: Math.max(0.1, 0.85 * k),
      }]);
    }
    return done();
  }

  // ── P3 团块烟尘 / 情绪云：不规则闭合赛璐璐轮廓，而非圆形粒子 ──────
  if (action === 'puff' || action === 'emotionCloud') {
    const dark = action === 'emotionCloud';
    const frames = num(cmd.frames, dark ? 10 : 12);
    const count = num(cmd.count, dark ? 4 : 5);
    const levels = Math.max(1, Math.round(num(cmd.levels, 3)));
    const lobes = Math.max(5, Math.round(num(cmd.lobes, 7)));
    const radius = num(cmd.radius, dark ? 30 : 26);
    const spread = num(cmd.spread, dark ? 30 : 60);
    const rise = num(cmd.rise, 18);
    const color = str(cmd.color, dark ? '#3B3B48' : '#F7F1E3');
    const x = num(cmd.x, 0), y = num(cmd.y, 0);
    const peak = num(cmd.opacity, dark ? 0.92 : 0.88);
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2 + rand(i + 11) * 0.6;
      const k = (i + 1) / count;
      for (let lv = 0; lv < levels; lv++) {
        const tag = `PB${i}_${lv}`;
        const r = radius * (0.55 + 0.65 * rand(i * 7 + lv + 3)) * (1 - lv * 0.2);
        const ox = x + Math.cos(a) * (8 + 18 * k) + (lv - (levels - 1) / 2) * radius * 0.85 + (rand(i + lv + 31) - 0.5) * 14;
        const oy = y + Math.sin(a) * (4 + 8 * k) - lv * 6 + (rand(i * 3 + lv + 57) - 0.5) * 10;
        const points = blobPoints(ox, oy, r, lobes, i * 17 + lv * 5 + (dark ? 91 : 0));
        out.push(['shape.addPath', {
          layerId: layerRef, frame, fxRole: dark ? 'emotion' : 'puff',
          points, closed: true,
          style: { fill: color, blur: num(cmd.blur, dark ? 1.5 : 0.8), stroke: dark ? '#24242E' : undefined, strokeWidth: dark ? 1.5 : undefined },
        }, { as: tag }]);
        out.push(...fade(`$${tag}`, frame, frames, peak * (1 - lv * 0.12), (f, state) => ['keyframe.set', {
          elementId: `$${tag}`, frame: f,
          transform: {
            x: Math.cos(a) * spread * k * (state === 'off' ? 1 : 0.12) * (1 + lv * 0.2),
            y: -rise * k * (state === 'off' ? 1 : 0.1) - lv * 3,
            scaleX: state === 'off' ? 1.45 : 1, scaleY: state === 'off' ? 1.45 : 1,
          },
        }]));
      }
    }
    if (dark) {
      // 情绪云的锯齿闪电：2 条折线，短促闪现
      for (let j = 0; j < 2; j++) {
        const sx = x + (j === 0 ? -1 : 1) * radius * 1.1;
        const pts = [
          { x: sx, y: y - radius * 0.5 },
          { x: sx + (j === 0 ? -8 : 8), y: y - radius * 0.1 },
          { x: sx + (j === 0 ? 2 : -2), y: y + radius * 0.35 },
          { x: sx + (j === 0 ? -10 : 10), y: y + radius * 0.75 },
        ];
        out.push(['shape.addPath', {
          layerId: layerRef, frame, fxRole: 'emotion', points: pts, closed: false,
          style: { stroke: '#FFD85E', strokeWidth: 3, lineCap: 'round', glow: { color: '#FFB84D', blur: 6 } },
        }, { as: `EL${j}` }]);
        out.push(...fade(`$EL${j}`, frame, Math.min(6, frames), 0.95));
      }
    }
    return done();
  }

  // ── P3 通用粒子发射器：方向锥 + 初速 + 重力 + 寿命 + 色板 ───────────
  if (action === 'particles') {
    const count = Math.max(1, Math.round(num(cmd.count, 14)));
    const life = Math.max(2, Math.round(num(cmd.life, 18)));
    const speed = num(cmd.speed, 8);
    const spread = num(cmd.spread, 120) * DEG;
    const gravity = num(cmd.gravity, 0.5);
    const size = num(cmd.size, 6);
    const direction = num(cmd.direction, -90) * DEG;
    const x = num(cmd.x, 0), y = num(cmd.y, 0);
    const colors = (Array.isArray(cmd.colors) ? cmd.colors.map(String) : null) ?? [str(cmd.color, '#FFD85E')];
    const peak = num(cmd.opacity, 0.95);
    for (let i = 0; i < count; i++) {
      const a = direction + (rand(i + 3) - 0.5) * spread;
      const sp = speed * (0.55 + 0.9 * rand(i + 17));
      const r = size * (0.55 + 0.9 * rand(i + 29));
      const tag = `PT${i}`;
      out.push(['shape.addEllipse', {
        layerId: layerRef, frame, fxRole: 'particle', x, y, rx: r, ry: r * (0.8 + 0.4 * rand(i + 41)),
        style: { fill: colors[i % colors.length], glow: cmd.glow ? { color: str(cmd.glow, colors[i % colors.length]), blur: 6 } : undefined },
      }, { as: tag }]);
      if (frame > 0) out.push(['keyframe.set', { elementId: `$${tag}`, frame: frame - 1, opacity: 0 }]);
      for (const step of [0, 0.5, 1]) {
        const dt = life * step;
        const f = frame + Math.round(dt);
        const dx = Math.cos(a) * sp * dt;
        const dy = Math.sin(a) * sp * dt + gravity * dt * dt / 2;
        out.push(['keyframe.set', {
          elementId: `$${tag}`, frame: f,
          transform: { x: x + dx, y: y + dy, scaleX: 1 - step * 0.55, scaleY: 1 - step * 0.55 },
          opacity: step === 1 ? 0 : peak * (1 - step * 0.45),
        }]);
      }
    }
    return done();
  }

  throw new Error(`未知特效 ${action}；可用：${FX_ACTIONS.join('/')}`);
}
