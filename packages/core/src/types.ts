import type { TrackedPart } from './vectorTrack.js';
import type { PaletteColor } from './reference.js';
import type { ReplicaProgress } from './replica.js';
import type { SemanticRoiResult, SemanticRole } from './semanticRoi.js';
import type { InkRhythmCurve } from './inkRhythm.js';
import type { FilmPlan } from './filmAssemble.js';

export type BlendMode =
  | 'normal' | 'multiply' | 'screen' | 'overlay' | 'darken' | 'lighten'
  | 'colorDodge' | 'difference' | 'hue' | 'saturate' | 'color' | 'luminosity';

export type LayerType = 'normal' | 'group' | 'guide' | 'mask' | 'masked' | 'camera' | 'audio' | 'bone' | 'particle';

export type FrameType = 'keyframe' | 'empty' | 'span' | 'tween';

export interface Transform {
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
  skewX: number;
  skewY: number;
  anchorX: number;
  anchorY: number;
}

export interface GradientStop { offset: number; color: string }

export interface Style {
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  /** 沿路径曲率调制描边宽度：0=均匀，1=商业手绘线宽节奏（背光/转折处加粗） */
  strokeWidthVar?: number;
  /** 高斯模糊（渲染质感：景深、残影、柔光） */
  blur?: number;
  /** 外发光（冲击闪光、霓虹、柔光轮廓） */
  glow?: { color: string; blur: number };
  /** 线性渐变填充：x0,y0→x1,y1 为元素局部坐标；存在时覆盖 fill */
  gradient?: { x0: number; y0: number; x1: number; y1: number; stops: GradientStop[] };
  /** 径向渐变填充 */
  radialGradient?: { cx: number; cy: number; r: number; stops: GradientStop[] };
  lineJoin?: 'round' | 'bevel' | 'miter';
  lineCap?: 'round' | 'butt' | 'square';
  dash?: number[];
  shadow?: { color: string; blur: number; x: number; y: number };
  /** 固有色标记：风格预设切换时不重映射该元素的填充/渐变（角色固有色、道具色） */
  fixedColor?: boolean;
}

export type Geometry =
  | { kind: 'rect'; x: number; y: number; w: number; h: number; radius?: number }
  | { kind: 'ellipse'; x: number; y: number; rx: number; ry: number }
  | { kind: 'line'; x1: number; y1: number; x2: number; y2: number }
  | { kind: 'path'; points: Array<{ x: number; y: number; inX?: number; inY?: number; outX?: number; outY?: number }>; closed: boolean }
  | { kind: 'group' }
  | { kind: 'text'; content: string; fontFamily?: string; fontSize: number; align?: 'left' | 'center' | 'right'; maxWidth?: number };

/** 2D 仿射矩阵 [a,b,c,d,e,f]：x' = a·x + c·y + e, y' = b·x + d·y + f */
export type Matrix2D = [number, number, number, number, number, number];

export interface AnimElement {
  id: string;
  type: 'shape' | 'text' | 'group';
  visible: boolean;
  opacity: number;
  transform: Transform;
  geometry: Geometry;
  style: Style;
  /** 父节点 ID（同图层内）；父链在求值阶段合成为世界矩阵 */
  parentId?: string;
  /** 语义部件名：head / body / tail / legL ...，便于 pose 与绑定 */
  role?: string;
  /** 求值阶段填充的世界矩阵，仅存在于求值副本，不写入文档 */
  worldMatrix?: Matrix2D;
  /** 求值阶段沿父链相乘后的有效不透明度，仅存在于求值副本，不写入文档 */
  effectiveOpacity?: number;
  /** 骨骼蒙皮绑定：骨骼 ID -> 权重（线性混合蒙皮），求值阶段对几何顶点做形变 */
  skin?: { rig: string; weights: Record<string, number> };
  /** 特效语义标记：speedline / smear / dust / flash / ink / shadow，供风格库与 FX 查询 */
  fxRole?: string;
  /** P2 柔性网格绑定：文档只存 rest 网格与关节角曲线，求值层每帧重算，绝不写回 */
  mesh?: MeshBinding;
}

/** ── P2 柔性网格形变 ─────────────────────────────────────────── */
export interface MeshJointKey {
  frame: number;
  /** 每段关节角增量（度），长度 = segments；沿轴累计决定中心线弯曲 */
  angles: number[];
  /** 沿轴长度缩放（1 = rest 长度） */
  stretch?: number;
  /** 横向宽度缩放（1 = rest 宽度），与 stretch 配合做面积守恒 */
  squash?: number;
  easing?: string;
}

export interface MeshBinding {
  /** rest 根部（元素局部坐标） */
  origin: { x: number; y: number };
  /** rest 轴向角度（度，数学坐标：0 = +x，90 = +y 向下） */
  angle: number;
  /** rest 轴向长度 */
  length: number;
  /** 根部 / 末端半宽（支持锥形四肢） */
  widthRoot: number;
  widthTip: number;
  /** 沿轴分段数，也是 quad 网格行数与关节角数组长度 */
  segments: number;
  /** 关节角曲线关键帧 */
  keys: MeshJointKey[];
  /** 可选：叠加线性混合蒙皮的骨架 ID 与逐顶点骨骼权重 */
  rig?: string;
  weights?: Array<Record<string, number>>;
  /** 输出闭合路径时用 Catmull-Rom 平滑控制柄（橡皮管质感） */
  smooth?: boolean;
  /** 肢体语义：腿(膝) / 手臂(肘) / 尾巴(波动)，供表演层选择关节曲线类型 */
  kind?: 'leg' | 'arm' | 'tail';
  /** 末端圆帽：赛璐璐卡通的手/脚是圆头橡皮管，而不是平切方块 */
  roundCap?: boolean;
}

/** ── L3 骨骼与形变 ───────────────────────────────────────────── */
export interface BoneSpec {
  id: string;
  parent?: string;
  /** rest 姿态下相对父骨骼末端的偏移 */
  x: number;
  y: number;
  /** rest 姿态角度（度），相对父骨骼方向 */
  angle: number;
  length: number;
}

export interface RigKey {
  frame: number;
  /** boneId -> 相对 rest 角度的增量（度） */
  angles: Record<string, number>;
  easing?: string;
}

export interface RigSpec {
  id: string;
  name: string;
  /** 绑定的角色根节点元素 ID */
  root: string;
  bones: BoneSpec[];
  keys: RigKey[];
}

/** ── L5 相机与分镜 ───────────────────────────────────────────── */
export interface CameraKey {
  frame: number;
  x: number;
  y: number;
  zoom: number;
  rotation: number;
  shake: number;
  easing?: string;
}

export interface Shot {
  id: string;
  name: string;
  from: number;
  to: number;
  framing: 'wide' | 'medium' | 'close' | 'extremeClose' | 'custom';
  note?: string;
}

export interface CameraRig {
  keys: CameraKey[];
  /** 渲染构图辅助线（三分线 / 安全框） */
  guides?: boolean;
}

/** ── L6 音频 ─────────────────────────────────────────────────── */
export interface SoundEvent {
  id: string;
  frame: number;
  sound: string;
  volume?: number;
  pitch?: number;
  duration?: number;
}

export interface AudioTrack {
  events: SoundEvent[];
  sampleRate?: number;
  wavPath?: string;
  /** 节拍/撞击帧，用于画面与音效对齐自检 */
  beats?: number[];
}

export interface Frame {
  index: number;
  type: FrameType;
  elements?: AnimElement[];
  easing?: string;
  duration?: number;
}

export interface Layer {
  id: string;
  name: string;
  type: LayerType;
  index: number;
  parentId?: string;
  visible: boolean;
  locked: boolean;
  opacity: number;
  blendMode: BlendMode;
  /** 多平面视差：0=完全随相机运动（前景），1=完全固定（远景） */
  parallax?: number;
  /** 图层级高斯模糊（景深 / 背景虚化） */
  blur?: number;
  frames: Frame[];
}

export interface Marker {
  id: string;
  frame: number;
  label: string;
  color?: string;
}

export interface Asset {
  id: string;
  type: 'image' | 'svg' | 'audio' | 'font' | 'video' | 'json';
  uri: string;
  name: string;
}

/** ── P6 参考视频复刻轨 ─────────────────────────────────────── */
export interface ReferenceSpec {
  id: string;
  videoPath: string;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  frames: number;
  hasAudio: boolean;
  audioCodec?: string;
  videoCodec?: string;
  /** 参考产物目录（抽帧 / 对照表 / 洋葱皮） */
  framesDir: string;
  /** 提取出的连续配乐 WAV */
  audioPath?: string;
  /** 镜头切分时间码（秒） */
  scenes: number[];
  /** 停顿 / 定格窗口（秒） */
  silences: Array<{ start: number; end: number }>;
  /** 描摹计算分辨率，path 坐标会按画布比例映射回去 */
  traceWidth: number;
  traceHeight: number;
  /** 已描摹的帧号 → 生成的可编辑元素 ID 列表 */
  tracedFrames: Record<string, string[]>;
  /** P7 跨帧部件对应结果（trackRegions 产出，供补间与角色绑定消费） */
  trackedParts?: TrackedPart[];
  /** P8 跨帧稳定色板（stabilizePalette 产出，消除逐帧色板跳变闪烁） */
  stablePalette?: PaletteColor[];
  /** P9 角色 ROI 语义绑定：描摹色块 → head/eye/mouth/ear/body 等可动画角色部件 */
  semanticRoles?: SemanticRoiResult;
  /** P9/P10 跨帧部件轨迹的语义名映射：part_N → SemanticRole，供 autoRig 命名骨骼与 rig.bind */
  partRoles?: Record<string, SemanticRole>;
  /** P9 逐帧线宽 / 折痕节奏曲线（文档级共享，渲染层按帧取值，不写进关键帧副本） */
  inkCurve?: InkRhythmCurve;
}

export interface Project {
  story?: import('./story.js').StoryState;
  id: string;
  name: string;
  version: number;
  canvas: { width: number; height: number; background: string };
  fps: number;
  durationFrames: number;
  layers: Layer[];
  markers: Marker[];
  assets: Asset[];
  /** L3 骨架库 */
  rigs: RigSpec[];
  /** P5 网格关节角曲线（文档级共享）：elementId -> 关键帧曲线。
   *  关键帧保存的是元素集合快照，若在每份快照里各存一份曲线会 O(帧数×曲线数) 膨胀；
   *  因此曲线只存一份，求值层用 effectiveMesh 合并。 */
  meshKeys?: Record<string, MeshJointKey[]>;
  /** L5 相机轨道与镜头表 */
  camera: CameraRig;
  shots: Shot[];
  /** L6 音轨 */
  audio: AudioTrack;
  /** L7 当前风格预设名 */
  style?: string;
  /** P6 参考视频复刻轨（对齐 / 描摹 / 对照的统一数据源） */
  reference?: ReferenceSpec;
  /** P7 全片分段复刻进度（断点续跑 / 收敛度量的唯一数据源） */
  replica?: ReplicaProgress;
  /** P9 全片成片编排计划（8 镜头拼接 + 连续配乐混流） */
  film?: FilmPlan;
  meta: { counters: Record<string, number>; [key: string]: unknown };
}

export interface Issue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
}

export interface DiffResult {
  added: string[];
  removed: string[];
  modified: string[];
}

export interface ChangeRecord {
  version: number;
  changed: string[];
  summary: string;
}

export interface Session {
  handle: string;
  project: Project;
  undoStack: Project[];
  redoStack: Project[];
  snapshots: Map<number, Project>;
  changes: ChangeRecord[];
  dirty: boolean;
  /** 批处理模式：跳过逐命令 undo 快照，由调用方整批记录一次，避免大工程 O(n²) 克隆 */
  batchMode?: boolean;
}

export interface ExecResult {
  ok: boolean;
  changed: string[];
  summary: string;
  value?: unknown;
  error?: { code: string; message: string; hint?: string; retryable?: boolean };
}
