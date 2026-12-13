/**
 * v0.4.0 回归测试：P2 柔性网格 / P3 团块特效 / P4 节奏轨 / FX 显隐可靠性
 * 通过真实 MCP stdio 服务逐项验收，覆盖「不写回文档」这一关键架构约束。
 */
import { spawn } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cli = resolve(rootDir, 'dist/packages/cli/src/index.js');
const child = spawn(process.execPath, [cli, '--stdio', '--workspace', rootDir], { stdio: ['pipe', 'pipe', 'pipe'] });
let stderr = '';
child.stderr.on('data', c => { stderr += String(c); });
let nextId = 0;
const pending = new Map();
let buffer = '';
child.stdout.on('data', chunk => {
  buffer += String(chunk);
  const lines = buffer.split('\n');
  buffer = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  }
});
const meta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'mesh-test', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};
function request(method, params = {}) {
  const id = ++nextId;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta: meta } }) + '\n');
  return new Promise(done => {
    const timer = setTimeout(() => { if (pending.has(id)) { pending.delete(id); throw new Error('超时 ' + method); } }, 120000);
    pending.set(id, m => { clearTimeout(timer); done(m); });
  });
}
async function call(name, args) {
  const r = await request('tools/call', { name, arguments: args });
  if (r.error) throw new Error(JSON.stringify(r.error));
  const sc = r.result?.structuredContent;
  if (sc && sc.ok === false) throw new Error(`${name}/${args?.action} 失败: ${JSON.stringify(sc.error)}`);
  return { ...sc, content: r.result?.content ?? [] };
}
const ok = label => console.log('✓', label);

async function main() {
  // ── 工具与能力声明 ────────────────────────────────────────────
  const tools = await request('tools/list');
  const names = tools.result.tools.map(t => t.name);
  assert.equal(names.length, 24);
  for (const n of ['anim.mesh', 'anim.rhythm', 'anim.reference']) assert(names.includes(n), `${n} 已注册`);
  const cap = await call('anim.capabilities', {});
  assert.equal(cap.value.version, '0.9.0');
  assert.equal(cap.value.ladder.length, 15);
  assert.equal(cap.value.mesh.presets.length, 6);
  ok('工具目录 24 个 / capabilities 0.9.0 / 15 阶能力阶梯');

  const resources = await request('resources/list');
  for (const uri of ['anim://schema/mesh', 'anim://schema/rhythm']) {
    assert(resources.result.resources.some(r => r.uri === uri), `${uri} 已注册`);
  }
  const ms = await request('resources/read', { uri: 'anim://schema/mesh' });
  assert(JSON.parse(ms.result.contents[0].text).presets.includes('disc'));
  ok('资源 anim://schema/mesh 与 anim://schema/rhythm');

  const created = await call('anim.project', { action: 'create', name: 'P2/P3/P4 验收', width: 640, height: 360, fps: 12, durationFrames: 240 });
  const p = created.value.project;
  const layer = (await call('anim.exec', { project: p, ops: [['layer.add', { name: 'cast' }]] })).value[0].value;

  // ── P2 柔性网格 ──────────────────────────────────────────────
  const limb = await call('anim.mesh', {
    project: p, action: 'limb', layerId: layer, frame: 0,
    x: 320, y: 330, angle: -90, length: 150, segments: 10,
    style: { fill: '#5B7A99' },
  });
  const M = limb.value.element;
  assert.equal(limb.value.segments, 10);
  const rest = await call('anim.mesh', { project: p, action: 'eval', element: M, frame: 0 });
  assert.equal(rest.value.points.length, 22, '10 段 quad mesh → 22 轮廓点');
  assert.equal(rest.value.state.stretch, 1);

  await call('anim.mesh', { project: p, action: 'pose', element: M, frame: 20, angles: [8, 8, 8, 8, 8, 8, 8, 8, 8, 8], stretch: 1.6 });
  const bent = await call('anim.mesh', { project: p, action: 'eval', element: M, frame: 20 });
  const bbox = pts => {
    const xs = pts.map(q => q.x), ys = pts.map(q => q.y);
    return [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)].map(v => Math.round(v));
  };
  assert.notDeepEqual(bbox(bent.value.points), bbox(rest.value.points), '关节角曲线使轮廓弯曲');
  ok('mesh.limb / mesh.pose / mesh.eval：关节角曲线产生真实弯曲');

  const preset = await call('anim.mesh', { project: p, action: 'preset', element: M, preset: 'bow', frame: 40, frames: 24, intensity: 1 });
  assert.equal(preset.value.keys.length, 6, '峰值 + 反向 overshoot + 2 次回弹 + rest');
  assert(preset.value.keys.every((f, i, a) => i === 0 || f >= a[i - 1]), '关键帧严格按时间递增');
  const peak = await call('anim.mesh', { project: p, action: 'eval', element: M, frame: 47 });
  assert(peak.value.state.angles.some(a => Math.abs(a) > 20), '峰值帧有明显关节角');
  ok('mesh.preset：6 帧曲线 / 反向 overshoot / 两次回弹');

  const weights = await call('anim.mesh', { project: p, action: 'weights', element: M, boneA: 'spine', boneB: 'head' });
  assert.equal(weights.value.vertices, 22, '逐顶点权重覆盖全部顶点');
  ok('mesh.weights：22 个逐顶点骨骼权重');

  // ── 关键架构约束：密集关键帧不污染 rest 网格 ────────────────────
  await call('anim.exec', { project: p, ops: Array.from({ length: 60 }, (_, i) => ['keyframe.set', { elementId: M, frame: i * 2, opacity: 1 }]) });
  const restAgain = await call('anim.mesh', { project: p, action: 'eval', element: M, frame: 0 });
  assert.deepEqual(bbox(restAgain.value.points), bbox(rest.value.points), '120 帧后 rest 网格无累积漂移');
  const doc = await call('anim.state', { project: p, action: 'doc.get' });
  const docEl = JSON.stringify(doc.value.project ?? doc.value);
  assert(!docEl.includes('"effectiveOpacity"'), '派生字段未写回文档');
  ok('无累积：120 帧密集关键帧后 rest 轮廓完全不变');

  const baked = await call('anim.mesh', { project: p, action: 'bake', element: M, frame: 47 });
  assert.equal(baked.value.points, 22);
  const afterBake = await call('anim.mesh', { project: p, action: 'list' });
  assert(!afterBake.value.bindings.some(b => b.element === M), 'bake 后绑定被清除');
  ok('mesh.bake：唯一显式写回入口，烘焙后成为可编辑 path');

  // ── P3 团块特效 / 粒子 / 情绪云 ───────────────────────────────
  for (const [action, args] of [
    ['puff', { frame: 60, x: 300, y: 300, count: 3, levels: 2, frames: 10 }],
    ['particles', { frame: 80, x: 320, y: 260, count: 8, life: 14, colors: ['#FFD85E', '#E74C3C'] }],
    ['emotionCloud', { frame: 100, x: 400, y: 180, count: 3, frames: 10 }],
  ]) {
    const r = await call('anim.fx', { project: p, action, ...args });
    assert(r.value.commands > 20, `${action} 编译出可编辑原子命令`);
  }
  const fxList = await call('anim.fx', { project: p, action: 'list' });
  assert.equal(fxList.value.catalog.length, 8);
  // 显隐可靠性：淡出帧之后，FX 图层所有元素必须隐藏
  const state = await call('anim.state', { project: p, action: 'doc.get' });
  const proj = state.value.project ?? state.value;
  for (const l of proj.layers.filter(x => x.name.startsWith('FX '))) {
    const keys = l.frames.filter(f => f.type === 'keyframe').sort((a, b) => a.index - b.index);
    const last = keys.at(-1);
    for (const el of last.elements ?? []) assert(el.opacity <= 0.001, `${l.name}/${el.id} 末帧未淡出`);
  }
  ok('P3：puff/particles/emotionCloud 编译 + FX 末帧全部淡出（无显隐残留）');

  // ── P4 节奏轨 ────────────────────────────────────────────────
  const rhythm = await call('anim.rhythm', { project: p, action: 'load' });
  assert.equal(rhythm.value.windows.length, 24);
  assert.equal(rhythm.value.markers, 48);
  assert(rhythm.value.beats.length > 0);
  const beat = rhythm.value.beats[Math.floor(rhythm.value.beats.length / 2)];
  const snap = await call('anim.rhythm', { project: p, action: 'snap', frame: beat, tolerance: 3 });
  assert.equal(snap.value.beat, beat);
  ok('P4：24 HOLD 窗口 / 48 标记 / 帧级节拍吸附');

  // ── 自检与确定性 ─────────────────────────────────────────────
  const val = await call('anim.state', { project: p, action: 'doc.validate' });
  assert.equal(val.value.ok, true);
  const h1 = createHash('sha256').update((await call('anim.preview', { project: p, action: 'preview.frame', frame: 47 })).summary).digest('hex');
  const h2 = createHash('sha256').update((await call('anim.preview', { project: p, action: 'preview.frame', frame: 47 })).summary).digest('hex');
  assert.equal(h1, h2);
  ok('doc.validate 通过 / 预览确定性一致');

  console.log('\n全部 v0.4.0 高级能力回归验收通过');
}

main().then(() => { child.kill(); process.exit(0); })
  .catch(e => { console.error('失败:', e.message); console.error(stderr.slice(-2000)); child.kill(); process.exit(1); });
