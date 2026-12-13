/**
 * 矢量角色木偶库
 * 每个角色 = 一个 group 根节点 + 若干挂在根节点下的语义部件。
 * 部件几何以「角色根节点」为局部坐标原点，transform 初始为单位矩阵；
 * 这样对根节点 pose 即可整体移动，对单个部件 keyframe.set 可做次级动画
 * （尾巴摆动、腿部摆动）而不破坏部件布局。
 */

import type { Geometry, MeshBinding, Style, Transform } from './types.js';

export interface PartSpec {
  role: string;
  geometry: Geometry;
  style: Style;
  /** 相对角色的局部基准 transform（默认单位矩阵，几何已含位置） */
  transform?: Partial<Transform>;
  /** 装配到另一个部件的 role 之下（如面部部件挂 head），实现多层层级跟随 */
  attachTo?: string;
  /** P5：部件绑定柔性 quad mesh（关节角曲线在求值层重算，文档只存 rest 网格） */
  mesh?: MeshBinding;
}

export interface CharacterSpec {
  type: string;
  name: string;
  parts: PartSpec[];
  /** 角色基准尺寸，便于 pose 归一化 */
  height: number;
}

type Pt = { x: number; y: number; inX?: number; inY?: number; outX?: number; outY?: number };

/** 用 4 个贝塞尔锚点生成椭圆轮廓路径（顺时针，控制柄在内切方向上） */
function ellipsePath(cx: number, cy: number, rx: number, ry: number): Pt[] {
  const k = 0.5523;
  return [
    // 右点：入柄来自上方，出柄朝下
    { x: cx + rx, y: cy, inX: 0, inY: -k * ry, outX: 0, outY: k * ry },
    // 下点：入柄来自右方，出柄朝左
    { x: cx, y: cy + ry, inX: k * rx, inY: 0, outX: -k * rx, outY: 0 },
    // 左点：入柄来自下方，出柄朝上
    { x: cx - rx, y: cy, inX: 0, inY: k * ry, outX: 0, outY: -k * ry },
    // 上点：入柄来自左方，出柄朝右
    { x: cx, y: cy - ry, inX: -k * rx, inY: 0, outX: k * rx, outY: 0 },
  ];
}

function path(points: Pt[], closed = true): Geometry {
  return { kind: 'path', points, closed };
}

/** 开放路径（无填充，仅描边）——用于尾巴、胡须、嘴线 */
function openPath(points: Pt[]): Geometry {
  return { kind: 'path', points, closed: false };
}


const INK = '#2B3A4A';

/** 灰蓝色的猫「阿灰」——面朝 +x，根节点在双脚之间的地面点 */
export function catSpec(): CharacterSpec {
  const BODY = '#93ADD0';
  const BODY_DARK = '#6E89B0';
  const BELLY = '#EAF1F8';
  const STRIPE = '#6E89B0';
  const EAR_IN = '#E8A6AE';
  const NOSE = '#E0707C';

  const parts: PartSpec[] = [];
  const add = (role: string, geometry: Geometry, style: Style, transform?: Partial<Transform>) =>
    parts.push({ role, geometry, style, transform });

  // 接地阴影：最先绘制，位于脚底；表演层按离地高度反向补偿 y 并缩放
  add('shadow', { kind: 'ellipse', x: 10, y: -2, rx: 62, ry: 10 },
    { fill: 'rgba(43,58,74,0.32)' }, { anchorX: 10, anchorY: -2 });

  // 尾巴（在身体之后绘制）——锥形贝塞尔，带描边；枢轴在尾根
  add('tail', path([
    { x: -50, y: -78, inX: -16, inY: 2, outX: 14, outY: -2 },
    { x: -92, y: -108, inX: -14, inY: 12, outX: 12, outY: -10 },
    { x: -118, y: -150, inX: -8, inY: 16, outX: 6, outY: -14 },
    { x: -104, y: -172, inX: 8, inY: 6, outX: -8, outY: -4 },
    { x: -88, y: -150, inX: 10, inY: -8, outX: -10, outY: 10 },
    { x: -70, y: -112, inX: 12, inY: -10, outX: -12, outY: 12 },
    { x: -46, y: -90, inX: 10, inY: -6, outX: -10, outY: 8 },
  ]), { fill: BODY_DARK, stroke: INK, strokeWidth: 3, lineJoin: 'round' }, { anchorX: -50, anchorY: -78 });

  // 后腿（枢轴在髋部）
  add('legBL', { kind: 'ellipse', x: -34, y: -30, rx: 17, ry: 22 }, { fill: BODY_DARK, stroke: INK, strokeWidth: 3 }, { anchorX: -34, anchorY: -14 });
  add('legBR', { kind: 'ellipse', x: -8, y: -30, rx: 17, ry: 22 }, { fill: BODY, stroke: INK, strokeWidth: 3 }, { anchorX: -8, anchorY: -14 });

  // 身体：渐变 + 描边
  add('body', path(ellipsePath(0, -74, 60, 50)), {
    gradient: { x0: -40, y0: -124, x1: 40, y1: -24, stops: [
      { offset: 0, color: '#AEC4DE' }, { offset: 1, color: '#7E9AC0' },
    ] },
    stroke: INK, strokeWidth: 3.5, lineJoin: 'round',
  });

  // 肚皮
  add('belly', { kind: 'ellipse', x: 14, y: -62, rx: 38, ry: 32 }, { fill: BELLY });

  // 虎斑
  add('stripe1', path([
    { x: -46, y: -104 }, { x: -30, y: -112 }, { x: -20, y: -96 }, { x: -34, y: -90 },
  ]), { fill: STRIPE });
  add('stripe2', path([
    { x: -50, y: -78 }, { x: -32, y: -82 }, { x: -26, y: -68 }, { x: -42, y: -64 },
  ]), { fill: STRIPE });

  // 前腿（枢轴在肩部）
  add('legFL', { kind: 'ellipse', x: 22, y: -30, rx: 17, ry: 22 }, { fill: BODY_DARK, stroke: INK, strokeWidth: 3 }, { anchorX: 22, anchorY: -14 });
  add('legFR', { kind: 'ellipse', x: 48, y: -30, rx: 17, ry: 22 }, { fill: BODY, stroke: INK, strokeWidth: 3 }, { anchorX: 48, anchorY: -14 });

  // 头
  add('head', path(ellipsePath(26, -140, 48, 44)), {
    gradient: { x0: 0, y0: -184, x1: 50, y1: -100, stops: [
      { offset: 0, color: '#B8CCE4' }, { offset: 1, color: '#869FC4' },
    ] },
    stroke: INK, strokeWidth: 3.5, lineJoin: 'round',
  });

  // 耳朵（三角圆角）
  add('earL', path([
    { x: -2, y: -162, inX: -6, inY: -6, outX: 4, outY: 4 },
    { x: -12, y: -202, inX: -2, inY: 6, outX: 2, outY: -6 },
    { x: 26, y: -172, inX: -4, inY: 6, outX: 6, outY: -6 },
  ]), { fill: BODY, stroke: INK, strokeWidth: 3.5, lineJoin: 'round' });
  add('earLin', path([
    { x: 2, y: -168 }, { x: -8, y: -192 }, { x: 20, y: -172 },
  ]), { fill: EAR_IN });
  add('earR', path([
    { x: 40, y: -174, inX: -4, inY: 4, outX: 6, outY: -4 },
    { x: 56, y: -200, inX: -2, inY: 6, outX: 2, outY: -6 },
    { x: 66, y: -158, inX: -2, inY: -8, outX: 4, outY: 8 },
  ]), { fill: BODY, stroke: INK, strokeWidth: 3.5, lineJoin: 'round' });
  add('earRin', path([
    { x: 44, y: -174 }, { x: 55, y: -190 }, { x: 61, y: -164 },
  ]), { fill: EAR_IN });

  // 眼睛（眼白 + 瞳孔 + 高光）
  // 面部表演部件均把枢轴设在自身中心，保证缩放/旋转时原地变形
  add('eyeL', { kind: 'ellipse', x: 14, y: -148, rx: 12, ry: 15 }, { fill: '#FFFFFF', stroke: INK, strokeWidth: 2.5 }, { anchorX: 14, anchorY: -148 });
  add('eyeR', { kind: 'ellipse', x: 44, y: -148, rx: 12, ry: 15 }, { fill: '#FFFFFF', stroke: INK, strokeWidth: 2.5 }, { anchorX: 44, anchorY: -148 });
  add('pupilL', { kind: 'ellipse', x: 17, y: -146, rx: 5.5, ry: 9 }, { fill: '#1B2836' }, { anchorX: 17, anchorY: -146 });
  add('pupilR', { kind: 'ellipse', x: 47, y: -146, rx: 5.5, ry: 9 }, { fill: '#1B2836' }, { anchorX: 47, anchorY: -146 });
  add('glintL', { kind: 'ellipse', x: 15, y: -151, rx: 2.2, ry: 3 }, { fill: '#FFFFFF' }, { anchorX: 15, anchorY: -151 });
  add('glintR', { kind: 'ellipse', x: 45, y: -151, rx: 2.2, ry: 3 }, { fill: '#FFFFFF' }, { anchorX: 45, anchorY: -151 });

  // 眉毛（表演部件）：枢轴在中心，rotation 表达情绪
  add('browL', { kind: 'line', x1: 2, y1: -170, x2: 24, y2: -170 },
    { stroke: INK, strokeWidth: 3.4, lineCap: 'round' }, { anchorX: 13, anchorY: -170 });
  add('browR', { kind: 'line', x1: 36, y1: -170, x2: 58, y2: -170 },
    { stroke: INK, strokeWidth: 3.4, lineCap: 'round' }, { anchorX: 47, anchorY: -170 });

  // 张嘴口型（表演部件）：默认近乎闭合，由 acting 按 viseme 放大 scaleY
  add('mouthOpen', { kind: 'ellipse', x: 31, y: -106, rx: 15, ry: 12 },
    { fill: '#5B3540', stroke: INK, strokeWidth: 2.4 }, { anchorX: 31, anchorY: -116, scaleY: 0.02 });
  add('tongue', { kind: 'ellipse', x: 31, y: -100, rx: 8, ry: 5 },
    { fill: '#E8889A' }, { anchorX: 31, anchorY: -116, scaleY: 0.02 });

  // 鼻子 + 嘴
  add('nose', path([
    { x: 25, y: -124 }, { x: 37, y: -124 }, { x: 31, y: -116 },
  ]), { fill: NOSE, stroke: INK, strokeWidth: 2, lineJoin: 'round' });
  add('mouth', { kind: 'path', points: [
    { x: 31, y: -116, outX: 0, outY: 6 }, { x: 24, y: -110, inX: -4, inY: -2 },
  ], closed: false }, { stroke: INK, strokeWidth: 2.2, lineCap: 'round' });
  add('mouth2', { kind: 'path', points: [
    { x: 31, y: -116, outX: 0, outY: 6 }, { x: 38, y: -110, inX: 4, inY: -2 },
  ], closed: false }, { stroke: INK, strokeWidth: 2.2, lineCap: 'round' });

  // 胡须
  for (const [n, y1, y2] of [['a', -126, -132], ['b', -122, -122], ['c', -118, -112]] as const) {
    add(`whiskL${n}`, { kind: 'line', x1: 20, y1, x2: -14, y2 }, { stroke: INK, strokeWidth: 1.8, lineCap: 'round' });
    add(`whiskR${n}`, { kind: 'line', x1: 42, y1, x2: 78, y2 }, { stroke: INK, strokeWidth: 1.8, lineCap: 'round' });
  }

  return { type: 'cat', name: '阿灰', parts, height: 205 };
}

/** 栗棕色的小鼠「小栗」——面朝 +x，根节点在双脚之间的地面点 */
export function mouseSpec(): CharacterSpec {
  const BODY = '#C68B5E';
  const BELLY = '#F0DAC0';
  const EAR_IN = '#E8A0A8';
  const NOSE = '#E0707C';
  const INK_M = '#4A3428';
  const parts: PartSpec[] = [];
  const add = (role: string, geometry: Geometry, style: Style, transform?: Partial<Transform>) =>
    parts.push({ role, geometry, style, transform });

  add('shadow', { kind: 'ellipse', x: 12, y: 0, rx: 44, ry: 7 },
    { fill: 'rgba(74,52,40,0.30)' }, { anchorX: 12, anchorY: 0 });

  add('tail', openPath([
    { x: -26, y: -24, inX: -14, inY: 0, outX: 14, outY: 0 },
    { x: -64, y: -14, inX: -14, inY: 6, outX: 12, outY: -6 },
    { x: -86, y: -32, inX: -6, inY: 14, outX: 8, outY: -12 },
  ]), { stroke: '#D98989', strokeWidth: 6, lineCap: 'round' }, { anchorX: -26, anchorY: -24 });

  add('legBL', { kind: 'ellipse', x: -16, y: -12, rx: 10, ry: 13 }, { fill: '#A8724C', stroke: INK_M, strokeWidth: 2.4 });
  add('legBR', { kind: 'ellipse', x: 2, y: -12, rx: 10, ry: 13 }, { fill: BODY, stroke: INK_M, strokeWidth: 2.4 });

  add('body', path(ellipsePath(0, -28, 34, 26)), {
    gradient: { x0: -24, y0: -54, x1: 24, y1: -4, stops: [
      { offset: 0, color: '#D89B6E' }, { offset: 1, color: '#B27A50' },
    ] },
    stroke: INK_M, strokeWidth: 3, lineJoin: 'round',
  });
  add('belly', { kind: 'ellipse', x: 8, y: -22, rx: 22, ry: 18 }, { fill: BELLY });

  add('legFL', { kind: 'ellipse', x: 16, y: -12, rx: 10, ry: 13 }, { fill: '#A8724C', stroke: INK_M, strokeWidth: 2.4 });
  add('legFR', { kind: 'ellipse', x: 30, y: -12, rx: 10, ry: 13 }, { fill: BODY, stroke: INK_M, strokeWidth: 2.4 });

  add('head', path(ellipsePath(26, -54, 28, 25)), {
    gradient: { x0: 4, y0: -78, x1: 46, y1: -32, stops: [
      { offset: 0, color: '#DEA475' }, { offset: 1, color: '#B27A50' },
    ] },
    stroke: INK_M, strokeWidth: 3, lineJoin: 'round',
  });

  add('earL', { kind: 'ellipse', x: 8, y: -78, rx: 15, ry: 16 }, { fill: BODY, stroke: INK_M, strokeWidth: 3 });
  add('earLin', { kind: 'ellipse', x: 8, y: -78, rx: 9, ry: 10 }, { fill: EAR_IN });
  add('earR', { kind: 'ellipse', x: 44, y: -78, rx: 15, ry: 16 }, { fill: BODY, stroke: INK_M, strokeWidth: 3 });
  add('earRin', { kind: 'ellipse', x: 44, y: -78, rx: 9, ry: 10 }, { fill: EAR_IN });

  add('eyeL', { kind: 'ellipse', x: 20, y: -58, rx: 7, ry: 9 }, { fill: '#FFFFFF', stroke: INK_M, strokeWidth: 2 }, { anchorX: 20, anchorY: -58 });
  add('eyeR', { kind: 'ellipse', x: 40, y: -58, rx: 7, ry: 9 }, { fill: '#FFFFFF', stroke: INK_M, strokeWidth: 2 }, { anchorX: 40, anchorY: -58 });
  add('pupilL', { kind: 'ellipse', x: 22, y: -57, rx: 3.6, ry: 5.4 }, { fill: '#20160F' }, { anchorX: 22, anchorY: -57 });
  add('pupilR', { kind: 'ellipse', x: 42, y: -57, rx: 3.6, ry: 5.4 }, { fill: '#20160F' }, { anchorX: 42, anchorY: -57 });

  // 眉毛（表演部件）
  add('browL', { kind: 'line', x1: 12, y1: -72, x2: 26, y2: -72 },
    { stroke: INK_M, strokeWidth: 2.6, lineCap: 'round' }, { anchorX: 19, anchorY: -72 });
  add('browR', { kind: 'line', x1: 34, y1: -72, x2: 48, y2: -72 },
    { stroke: INK_M, strokeWidth: 2.6, lineCap: 'round' }, { anchorX: 41, anchorY: -72 });

  // 张嘴口型（表演部件）
  add('mouthOpen', { kind: 'ellipse', x: 54, y: -38, rx: 9, ry: 7 },
    { fill: '#5B3540', stroke: INK_M, strokeWidth: 1.8 }, { anchorX: 54, anchorY: -46, scaleY: 0.02 });
  add('tongue', { kind: 'ellipse', x: 54, y: -34, rx: 5, ry: 3 },
    { fill: '#E8889A' }, { anchorX: 54, anchorY: -46, scaleY: 0.02 });

  add('snout', { kind: 'ellipse', x: 50, y: -46, rx: 12, ry: 9 }, { fill: BELLY });
  add('nose', { kind: 'ellipse', x: 60, y: -48, rx: 4.5, ry: 4 }, { fill: NOSE, stroke: INK_M, strokeWidth: 1.6 });

  for (const [n, y1, y2] of [['a', -48, -54], ['b', -44, -44], ['c', -40, -34]] as const) {
    add(`whiskL${n}`, { kind: 'line', x1: 46, y1, x2: 20, y2 }, { stroke: INK_M, strokeWidth: 1.4, lineCap: 'round' });
    add(`whiskR${n}`, { kind: 'line', x1: 52, y1, x2: 78, y2 }, { stroke: INK_M, strokeWidth: 1.4, lineCap: 'round' });
  }

  return { type: 'mouse', name: '小栗', parts, height: 100 };
}


const REGISTRY: Record<string, () => CharacterSpec> = {
  cat: catSpec,
  mouse: mouseSpec,
};

export function listCharacterTypes(): Array<{ type: string; name: string; parts: number; height: number }> {
  return Object.values(REGISTRY).map(build => {
    const s = build();
    return { type: s.type, name: s.name, parts: s.parts.length, height: s.height };
  });
}

export function buildCharacter(type: string): CharacterSpec {
  const build = REGISTRY[type];
  if (!build) throw new Error(`未知角色类型 ${type}；可用：${Object.keys(REGISTRY).join('/')}`);
  return build();
}
