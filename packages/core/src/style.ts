/**
 * L7 · 美术方向与风格库
 *
 * 风格预设统一「配色脚本 / 线条语言 / 明暗调子 / 背景层次 / 造型比例规范」，
 * 一键重映射工程内所有元素，保证同一工程的线宽、配色、比例符合同一美术方向。
 * 这是软件能力（style.apply 命令），不是脚本里的调色技巧。
 */

import type { Project } from './types.js';

export interface StylePreset {
  name: string;
  label: string;
  background: string;
  ink: string;
  inkWidth: number;
  inkVariance: number;
  gradient: boolean;
  palette: { light: string; mid: string; dark: string; accent: string; shadow: string };
  /** 造型比例规范（头身比 / 眼占比 / 四肢长度比），供角色库与自检使用 */
  proportions: { headBodyRatio: number; eyeHeadRatio: number; limbBodyRatio: number };
  notes: string;
}

export const STYLE_PRESETS: StylePreset[] = [
  {
    name: 'americanCartoon', label: '美式全动画卡通',
    background: '#F6E4C3', ink: '#2B3A4A', inkWidth: 3.5, inkVariance: 0.55, gradient: true,
    palette: { light: '#EAF1F8', mid: '#93ADD0', dark: '#5A769E', accent: '#E0707C', shadow: 'rgba(43,58,74,0.32)' },
    proportions: { headBodyRatio: 0.62, eyeHeadRatio: 0.28, limbBodyRatio: 0.42 },
    notes: '粗细分明的墨线、面积守恒形变、暖色背景与冷色角色对比，高光与肚皮提亮',
  },
  {
    name: 'animeLimited', label: '日式有限动画',
    background: '#F2F4F8', ink: '#3A3A48', inkWidth: 2.2, inkVariance: 0.12, gradient: false,
    palette: { light: '#FFFFFF', mid: '#C8D6E5', dark: '#7B8FA8', accent: '#F28B9C', shadow: 'rgba(58,58,72,0.24)' },
    proportions: { headBodyRatio: 0.72, eyeHeadRatio: 0.36, limbBodyRatio: 0.38 },
    notes: '均匀细线、平涂色块、大眼小嘴，一拍三采样，靠构图与静止画演技',
  },
  {
    name: 'flatMinimal', label: '极简扁平',
    background: '#FBFBF9', ink: '#22262B', inkWidth: 0, inkVariance: 0, gradient: false,
    palette: { light: '#FFFFFF', mid: '#4C9BE8', dark: '#255C9B', accent: '#FFB84C', shadow: 'rgba(34,38,43,0.12)' },
    proportions: { headBodyRatio: 0.58, eyeHeadRatio: 0.18, limbBodyRatio: 0.4 },
    notes: '无描边、纯几何色块、单一强调色，靠形状与留白可读性',
  },
  {
    name: 'handPainted', label: '手绘水彩',
    background: '#EFE6D2', ink: '#6B5B4B', inkWidth: 2.6, inkVariance: 0.85, gradient: true,
    palette: { light: '#FBF3E2', mid: '#C9A87C', dark: '#8A6E52', accent: '#D98B72', shadow: 'rgba(107,91,75,0.22)' },
    proportions: { headBodyRatio: 0.65, eyeHeadRatio: 0.24, limbBodyRatio: 0.44 },
    notes: '抖动墨线、纸纹柔光、低饱和水彩渐变，背景层景深模糊',
  },
];

const PRESET_MAP = new Map(STYLE_PRESETS.map(p => [p.name, p]));

export function getStylePreset(name: string): StylePreset {
  const p = PRESET_MAP.get(name);
  if (!p) throw new Error(`未知风格 ${name}；可用：${STYLE_PRESETS.map(s => s.name).join('/')}`);
  return p;
}

export function styleCatalog(): Array<{ name: string; label: string; notes: string; palette: StylePreset['palette'] }> {
  return STYLE_PRESETS.map(p => ({ name: p.name, label: p.label, notes: p.notes, palette: p.palette }));
}

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
  const v = parseInt(full, 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}
const rgbToHex = (r: number, g: number, b: number) =>
  '#' + [r, g, b].map(v => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('');
function mix(a: string, b: string, t: number): string {
  const [r1, g1, b1] = hexToRgb(a), [r2, g2, b2] = hexToRgb(b);
  return rgbToHex(r1 + (r2 - r1) * t, g1 + (g2 - g1) * t, b1 + (b2 - b1) * t);
}
const luminance = (hex: string) => {
  const [r, g, b] = hexToRgb(hex);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
};

const LIGHT_ROLES = new Set(['belly', 'glintL', 'glintR', 'eyeL', 'eyeR', 'snout', 'mouthOpen']);
const ACCENT_ROLES = new Set(['nose', 'tongue', 'earLin', 'earRin', 'glintL', 'glintR']);
const DARK_ROLES = new Set(['pupilL', 'pupilR', 'stripe1', 'stripe2', 'tail']);

/** 道具与口腔等"固有色"部件不跟随调色板重映射，否则黑帽子/暗红口腔会被洗成蓝灰 */
const FIXED_COLOR_ROLES = new Set(['hat', 'tassel', 'tasselTip', 'mouthOpen', 'tongue', 'nose']);

function mapFill(fill: string | undefined, role: string | undefined, p: StylePreset): string | undefined {
  if (!fill || !/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(fill)) return fill;
  if (role && FIXED_COLOR_ROLES.has(role)) return fill;
  if (role && ACCENT_ROLES.has(role)) return p.palette.accent;
  if (role && LIGHT_ROLES.has(role)) return role === 'mouthOpen' ? p.palette.dark : p.palette.light;
  if (role && DARK_ROLES.has(role)) return p.palette.dark;
  if (role === 'shadow') return p.palette.shadow;
  const l = luminance(fill);
  return l > 0.6 ? mix(p.palette.light, p.palette.mid, Math.min(1, (1 - l) * 2))
    : mix(p.palette.mid, p.palette.dark, Math.min(1, (0.6 - l) * 2));
}

/** 一键把风格预设映射到工程所有元素（可编辑的普通 Style 字段） */
export function applyStyle(project: Project, name: string): { name: string; label: string; elements: number; layers: number; palette: StylePreset['palette'] } {
  const p = getStylePreset(name);
  project.canvas.background = p.background;
  project.style = p.name;
  // 记录「原本带墨线」的元素，保证切到无描边风格后还能切回来（风格可逆）
  const hints: string[] = (project.meta.inkElements as string[] | undefined) ?? [];
  const inkSet = new Set(hints);
  const baseWidths: Record<string, number> = (project.meta.inkWidths as Record<string, number> | undefined) ?? {};
  const baseFills: Record<string, string> = (project.meta.fillBase as Record<string, string> | undefined) ?? {};
  const baseGradients: Record<string, Array<{ offset: number; color: string }>> =
    (project.meta.gradientBase as Record<string, Array<{ offset: number; color: string }>> | undefined) ?? {};
  for (const layer of project.layers) for (const frame of layer.frames) for (const el of frame.elements ?? []) {
    if (el.fxRole) continue;   // 特效线保留自己的强调色，不纳入墨线规范
    if (el.style.stroke || el.style.strokeWidthVar || el.style.lineJoin || el.style.lineCap) {
      inkSet.add(el.id);
      if (baseWidths[el.id] === undefined) baseWidths[el.id] = el.style.strokeWidth ?? 3.5;
    }
    // 保存原始配色，保证反复切换预设不会累积色偏
    if (el.style.fill && /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(el.style.fill) && baseFills[el.id] === undefined) {
      baseFills[el.id] = el.style.fill;
    }
    if (el.style.gradient && baseGradients[el.id] === undefined) {
      baseGradients[el.id] = el.style.gradient.stops.map(s => ({ ...s }));
    }
  }
  project.meta.inkElements = [...inkSet];
  project.meta.inkWidths = baseWidths;
  project.meta.fillBase = baseFills;
  project.meta.gradientBase = baseGradients;
  let elements = 0, layers = 0;
  for (const layer of project.layers) {
    if ((layer.parallax ?? 0) > 0.5 && p.name === 'handPainted') { layer.blur = Math.max(layer.blur ?? 0, 1.2); layers++; }
    for (const frame of layer.frames) {
      for (const el of frame.elements ?? []) {
        if (el.fxRole) continue;
        const s = el.style;
        if (inkSet.has(el.id)) {
          if (p.inkWidth === 0) {
            s.stroke = undefined; s.strokeWidth = undefined; s.strokeWidthVar = 0;
          } else {
            s.stroke = p.ink;
            s.strokeWidth = Math.max(0.4, p.inkWidth * ((baseWidths[el.id] ?? 3.5) / 3.5));
            s.strokeWidthVar = p.inkVariance;
            s.lineJoin = 'round'; s.lineCap = 'round';
          }
        }
        if (s.gradient) {
          if (p.gradient) {
            // 保留原有色相与明度层次，只向预设调色板轻微偏移；固有色部件完全不偏移
            if (!s.fixedColor) s.gradient.stops = (baseGradients[el.id] ?? s.gradient.stops).map(st => ({
              offset: st.offset,
              color: mix(st.color, luminance(st.color) > 0.5 ? p.palette.light : p.palette.dark, 0.18),
            }));
          } else {
            s.gradient = undefined;
            s.fill = p.palette.mid;
          }
        }
        if (s.radialGradient && !p.gradient) s.radialGradient = undefined;
        if (s.fill && !s.fixedColor) s.fill = mapFill(baseFills[el.id] ?? s.fill, el.role, p);
        if (el.role === 'shadow' || el.fxRole === 'shadow') s.fill = p.palette.shadow;
        if (p.name === 'handPainted' && s.stroke) s.blur = Math.max(s.blur ?? 0, 0.35);
        elements++;
      }
    }
  }
  return { name: p.name, label: p.label, elements, layers, palette: p.palette };
}

/** 配色脚本：供美术方向文档与 AI 创作提示使用 */
export function styleScript(name: string): string {
  const p = getStylePreset(name);
  const { light, mid, dark, accent, shadow } = p.palette;
  return `# ${p.label}（${p.name}）配色脚本
背景 ${p.background} · 墨线 ${p.ink} · 基准线宽 ${p.inkWidth}px · 线宽节奏 ${p.inkVariance}
主色阶：亮部 ${light} → 中间调 ${mid} → 暗部 ${dark} · 强调色 ${accent} · 接地阴影 ${shadow}
造型比例：头/身 ${p.proportions.headBodyRatio} · 眼/头 ${p.proportions.eyeHeadRatio} · 肢/身 ${p.proportions.limbBodyRatio}
美术要点：${p.notes}
渐变填充：${p.gradient ? '启用（亮→暗线性渐变）' : '禁用（平涂色块）'}`;
}

/** 自检：工程内线条与配色是否符合同一预设 */
export function auditStyle(project: Project): { ok: boolean; style?: string; inkWidths: number[]; offPalette: string[] } {
  const widths = new Set<number>();
  const off: string[] = [];
  for (const layer of project.layers) {
    for (const f of layer.frames) {
      for (const el of f.elements ?? []) {
        if (el.style.strokeWidth !== undefined) widths.add(Math.round(el.style.strokeWidth * 10) / 10);
      }
    }
  }
  if (project.style) {
    const p = PRESET_MAP.get(project.style);
    // 只审计美术主体（角色语义部件）；速度线/闪光等特效线刻意使用强调色，不属越界
    if (p) for (const layer of project.layers) for (const f of layer.frames) for (const el of f.elements ?? []) {
      if (el.role && el.style.stroke && el.style.stroke !== p.ink) off.push(el.id);
    }
  }
  return { ok: off.length === 0, style: project.style, inkWidths: [...widths].sort((a, b) => a - b), offPalette: [...new Set(off)] };
}
