import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import { Canvas } from 'skia-canvas';
import type { CanvasRenderingContext2D as SkiaContext } from 'skia-canvas';
import { evaluateFrame, easeAt, transformToMatrix, evalCamera, parallaxCamera, inkAt } from '../../core/src/index.js';
import type { AnimElement, Geometry, Project } from '../../core/src/index.js';
import { drawVariableStroke, variableStrokeSamples } from './variableWidth.js';
import type { StrokeCtx } from './variableWidth.js';

type Pt = { x: number; y: number; inX?: number; inY?: number; outX?: number; outY?: number };

const BLEND: Record<string, GlobalCompositeOperation> = {
  normal: 'source-over', multiply: 'multiply', screen: 'screen', overlay: 'overlay',
  darken: 'darken', lighten: 'lighten', colorDodge: 'color-dodge', difference: 'difference',
  hue: 'hue', saturate: 'saturation', color: 'color', luminosity: 'luminosity',
};

function applyFill(ctx: SkiaContext, element: AnimElement): void {
  const s = element.style;
  if (s.gradient) {
    const g = ctx.createLinearGradient(s.gradient.x0, s.gradient.y0, s.gradient.x1, s.gradient.y1);
    for (const stop of s.gradient.stops) g.addColorStop(Math.max(0, Math.min(1, stop.offset)), stop.color);
    ctx.fillStyle = g;
  } else if (s.radialGradient) {
    const rg = s.radialGradient;
    const g = ctx.createRadialGradient(rg.cx, rg.cy, 0, rg.cx, rg.cy, Math.max(0.001, rg.r));
    for (const stop of rg.stops) g.addColorStop(Math.max(0, Math.min(1, stop.offset)), stop.color);
    ctx.fillStyle = g;
  } else ctx.fillStyle = s.fill ?? '#000000';
}

/** P9：文档级共享的逐帧墨线节奏 → 当前帧的描边调制量（不写进元素或关键帧副本）。 */
interface InkModulation { widthScale: number; inkAlpha: number; crease: number; fold: number }
function inkModulation(project: Project, frame: number): InkModulation | undefined {
  const curve = project.reference?.inkCurve;
  if (!curve || !curve.keys.length) return undefined;
  const k = inkAt(curve, frame);
  const base = curve.avgWidth || k.strokeWidth || 1;
  return {
    widthScale: Math.max(0.1, k.strokeWidth / base),
    inkAlpha: Math.max(0, Math.min(1, k.inkAlpha)),
    crease: k.creaseThreshold,
    fold: k.foldIntensity,
  };
}

function paint(ctx: SkiaContext, element: AnimElement, geometry: Geometry, ink?: InkModulation): void {
  const style = element.style;
  const stroke = style.stroke;
  // 快动作细线 / 停顿粗线：以曲线平均线宽为基准做比例缩放，保持工程原有线宽设计
  const width = Math.max(0.2, (style.strokeWidth ?? 1) * (ink?.widthScale ?? 1));

  if (geometry.kind === 'group') return;
  if (geometry.kind === 'text') {
    applyFill(ctx, element);
    ctx.font = `${geometry.fontSize}px ${geometry.fontFamily ?? 'sans-serif'}`;
    ctx.textAlign = geometry.align ?? 'left';
    ctx.textBaseline = 'top';
    if (geometry.maxWidth) ctx.fillText(geometry.content, 0, 0, geometry.maxWidth);
    else ctx.fillText(geometry.content, 0, 0);
    return;
  }

  if (style.shadow) {
    ctx.shadowColor = style.shadow.color;
    ctx.shadowBlur = style.shadow.blur;
    ctx.shadowOffsetX = style.shadow.x;
    ctx.shadowOffsetY = style.shadow.y;
  }
  if (style.glow) {
    ctx.shadowColor = style.glow.color;
    ctx.shadowBlur = style.glow.blur;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
  }
  if (style.blur && style.blur > 0) ctx.filter = `blur(${style.blur}px)`;
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = width;
    ctx.lineJoin = style.lineJoin ?? 'round';
    ctx.lineCap = style.lineCap ?? 'round';
    if (style.dash) ctx.setLineDash(style.dash);
  }

  ctx.beginPath();
  if (geometry.kind === 'rect') {
    if (geometry.radius && geometry.radius > 0) ctx.roundRect(geometry.x, geometry.y, geometry.w, geometry.h, geometry.radius);
    else ctx.rect(geometry.x, geometry.y, geometry.w, geometry.h);
  } else if (geometry.kind === 'ellipse') {
    ctx.ellipse(geometry.x, geometry.y, Math.abs(geometry.rx), Math.abs(geometry.ry), 0, 0, Math.PI * 2);
  } else if (geometry.kind === 'line') {
    ctx.moveTo(geometry.x1, geometry.y1);
    ctx.lineTo(geometry.x2, geometry.y2);
  } else {
    const points = geometry.points;
    ctx.moveTo(points[0].x, points[0].y);
    const seg = (previous: Pt, current: Pt): void => {
      if (previous.outX !== undefined || previous.outY !== undefined || current.inX !== undefined || current.inY !== undefined) {
        ctx.bezierCurveTo(
          previous.x + (previous.outX ?? 0), previous.y + (previous.outY ?? 0),
          current.x + (current.inX ?? 0), current.y + (current.inY ?? 0),
          current.x, current.y,
        );
      } else ctx.lineTo(current.x, current.y);
    };
    for (let i = 1; i < points.length; i++) seg(points[i - 1], points[i]);
    // 闭合路径的末段也要走贝塞尔（含控制柄），否则 closePath 会画直线把圆切成尖角
    if (geometry.closed && points.length > 2) seg(points[points.length - 1], points[0]);
    if (geometry.closed) ctx.closePath();
  }

  const isOpenPath = geometry.kind === 'path' && !geometry.closed;
  if (geometry.kind !== 'line' && !isOpenPath) { applyFill(ctx, element); ctx.fill(); }
  if (stroke) {
    // P9：折痕强度随帧间运动放大线宽变化（squash-smear 的手绘表现力）
    const varAmount = (style.strokeWidthVar ?? 0) * (ink ? 1 + ink.fold * 0.6 : 1);
    const prevAlpha = ctx.globalAlpha;
    if (ink) ctx.globalAlpha = Math.min(1, Math.max(0, prevAlpha * ink.inkAlpha));
    // 商业手绘线宽节奏：按每段切线与受光方向的夹角调制线宽，逐段描边
    if (varAmount > 0 && geometry.kind === 'path') {
      // P8：真正的带宽多边形填充（法线偏移 + 曲率/压力调制），逐段 stroke 仅作异常降级
      try {
        drawVariableStroke(ctx as unknown as StrokeCtx,
          variableStrokeSamples(geometry.points, width || 1, varAmount, 'curvature'),
          stroke, Boolean(geometry.closed));
      } catch {
        strokeVariablePath(ctx, geometry.points, Boolean(geometry.closed), width, varAmount);
      }
    } else ctx.stroke();
    ctx.globalAlpha = prevAlpha;
  } else if (geometry.kind === 'line') {
    ctx.strokeStyle = style.fill ?? '#000000';
    ctx.lineWidth = width || 1;
    ctx.lineCap = style.lineCap ?? 'round';
    if (style.dash) ctx.setLineDash(style.dash);
    ctx.stroke();
  }
}

/** 可变线宽描边：曲率/受光决定线宽，避免 Flash 式均匀钢丝线 */
function strokeVariablePath(ctx: SkiaContext, points: Pt[], closed: boolean, width: number, amount: number): void {
  const n = closed ? points.length : points.length - 1;
  const light = -Math.PI / 4;
  for (let i = 0; i < n; i++) {
    const p0 = points[i], p1 = points[(i + 1) % points.length];
    const angle = Math.atan2(p1.y - p0.y, p1.x - p0.x);
    const weight = 0.5 + 0.5 * Math.cos(angle - light);
    ctx.lineWidth = Math.max(0.2, width * (1 + amount * (weight - 0.4)));
    ctx.beginPath();
    ctx.moveTo(p0.x, p0.y);
    if (p0.outX !== undefined || p0.outY !== undefined || p1.inX !== undefined || p1.inY !== undefined) {
      ctx.bezierCurveTo(
        p0.x + (p0.outX ?? 0), p0.y + (p0.outY ?? 0),
        p1.x + (p1.inX ?? 0), p1.y + (p1.inY ?? 0),
        p1.x, p1.y,
      );
    } else ctx.lineTo(p1.x, p1.y);
    ctx.stroke();
  }
}

export function renderCanvas(project: Project, frame: number, scale = 1): Canvas {
  const width = Math.max(1, Math.round(project.canvas.width * scale));
  const height = Math.max(1, Math.round(project.canvas.height * scale));
  const canvas = new Canvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = project.canvas.background || '#FFFFFF';
  ctx.fillRect(0, 0, width, height);
  ctx.scale(scale, scale);

  const camera = evalCamera(project, frame);
  const ink = inkModulation(project, frame);
  const { width: W, height: H } = project.canvas;
  for (const layer of evaluateFrame(project, frame)) {
    ctx.save();
    ctx.globalAlpha = layer.opacity;
    ctx.globalCompositeOperation = BLEND[layer.blendMode] ?? 'source-over';
    if (layer.blur > 0) ctx.filter = `blur(${layer.blur}px)`;
    // L5 相机：以画布中心为轴推轨/缩放/旋转/震动，按图层视差权重衰减
    const pc = parallaxCamera(project, camera, layer.parallax);
    ctx.translate(W / 2, H / 2);
    ctx.scale(pc.zoom, pc.zoom);
    if (pc.rotation) ctx.rotate(pc.rotation * Math.PI / 180);
    ctx.translate(-(pc.x + pc.shakeX), -(pc.y + pc.shakeY));
    for (const element of layer.elements) {
      if (!element.visible || element.opacity <= 0) continue;
      ctx.save();
      ctx.globalAlpha = Math.min(1, Math.max(0, ctx.globalAlpha * (element.effectiveOpacity ?? element.opacity)));
      // 世界矩阵由求值层按父链合成；无父节点时退化为本地变换矩阵
      const m = element.worldMatrix ?? transformToMatrix(element.transform);
      ctx.transform(m[0], m[1], m[2], m[3], m[4], m[5]);
      paint(ctx, element, element.geometry, ink);
      ctx.restore();
    }
    ctx.restore();
  }
  if (project.camera?.guides) drawGuides(ctx, W, H);
  return canvas;
}

/** 构图辅助：三分线与 10% 安全框（仅创作时开启） */
function drawGuides(ctx: SkiaContext, w: number, h: number): void {
  ctx.save();
  ctx.filter = 'none';
  ctx.strokeStyle = 'rgba(231,76,60,0.55)';
  ctx.lineWidth = 1;
  ctx.setLineDash([6, 6]);
  ctx.beginPath();
  for (let i = 1; i <= 2; i++) {
    ctx.moveTo(w * i / 3, 0); ctx.lineTo(w * i / 3, h);
    ctx.moveTo(0, h * i / 3); ctx.lineTo(w, h * i / 3);
  }
  ctx.stroke();
  ctx.strokeStyle = 'rgba(52,152,219,0.5)';
  ctx.strokeRect(w * 0.05, h * 0.05, w * 0.9, h * 0.9);
  ctx.restore();
}

export function renderPNG(project: Project, frame: number, scale = 1): Buffer {
  return renderCanvas(project, frame, scale).toBufferSync('png');
}

export function renderRGBA(project: Project, frame: number): { data: Buffer; width: number; height: number } {
  const canvas = renderCanvas(project, frame, 1);
  return { data: canvas.toBufferSync('raw'), width: canvas.width, height: canvas.height };
}

export interface RenderRange {
  from: number;
  to: number;
}

function normalizeRange(project: Project, range?: RenderRange | number[] | null): RenderRange {
  if (Array.isArray(range) && range.length === 2) return { from: Number(range[0]), to: Number(range[1]) };
  if (range && !Array.isArray(range)) return { from: Number(range.from ?? 0), to: Number(range.to ?? project.durationFrames - 1) };
  return { from: 0, to: project.durationFrames - 1 };
}

export async function renderSequence(
  project: Project,
  options: { range?: RenderRange | number[]; dir: string; scale?: number; format?: 'png' | 'jpg' },
): Promise<{ files: string[]; count: number }> {
  const { from, to } = normalizeRange(project, options.range);
  await mkdir(options.dir, { recursive: true });
  const files: string[] = [];
  for (let frame = from; frame <= to; frame++) {
    const buffer = renderPNG(project, frame, options.scale ?? 1);
    const file = join(options.dir, `frame_${String(frame).padStart(5, '0')}.${options.format === 'jpg' ? 'jpg' : 'png'}`);
    await writeFile(file, buffer);
    files.push(file);
  }
  return { files, count: files.length };
}

export async function renderMP4(
  project: Project,
  options: { range?: RenderRange | number[]; outPath: string; fps?: number; crf?: number; preset?: string; audioPath?: string },
): Promise<{ path: string; frames: number }> {
  const { from, to } = normalizeRange(project, options.range);
  const fps = Number(options.fps ?? project.fps);
  if (!(fps > 0) || to < from) throw Object.assign(new Error('无效的渲染区间或帧率'), { code: 'INVALID_PARAM' });
  await mkdir(dirname(options.outPath), { recursive: true });

  const audioPath = options.audioPath && options.audioPath.length > 0 ? options.audioPath : undefined;
  const args = [
    '-y', '-loglevel', 'error',
    '-f', 'rawvideo', '-pixel_format', 'rgba',
    '-video_size', `${project.canvas.width}x${project.canvas.height}`,
    '-framerate', String(fps), '-i', 'pipe:0',
    ...(audioPath ? ['-i', audioPath] : []),
    '-c:v', 'libx264', '-preset', options.preset ?? 'veryfast',
    '-crf', String(options.crf ?? 18), '-pix_fmt', 'yuv420p',
    ...(audioPath ? ['-c:a', 'aac', '-b:a', '128k', '-shortest'] : ['-an']),
    '-movflags', '+faststart', options.outPath,
  ];
  const child = spawn(String(ffmpegInstaller.path), args, { stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr?.on('data', chunk => { stderr += String(chunk); });

  try {
    for (let frame = from; frame <= to; frame++) {
      const { data } = renderRGBA(project, frame);
      if (!child.stdin!.write(data)) await once(child.stdin!, 'drain');
    }
    child.stdin!.end();
    const [code] = await once(child, 'close');
    if (code !== 0) {
      throw Object.assign(new Error(`ffmpeg 编码失败: ${stderr.slice(-2000)}`), { code: 'RENDER_FAILED' });
    }
  } catch (error) {
    if (!child.killed) child.kill();
    throw error;
  }
  return { path: options.outPath, frames: to - from + 1 };
}

export { easeAt };
