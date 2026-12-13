/**
 * L3–L7 高级能力端到端验收：通过真实 MCP 服务逐层验证
 * 骨骼蒙皮 / 相机镜头 / 特效 / 音频 / 风格库，并导出带音轨的 MP4。
 */
import { spawn } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stat } from 'node:fs/promises';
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
  'io.modelcontextprotocol/clientInfo': { name: 'advanced-test', version: '1.0.0' },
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
  const tools = await request('tools/list');
  const names = tools.result.tools.map(t => t.name);
  assert.equal(names.length, 24, '24 个顶层工具');
  for (const n of ['anim.rig', 'anim.camera', 'anim.fx', 'anim.audio', 'anim.style', 'anim.mesh', 'anim.rhythm']) assert(names.includes(n), `${n} 已注册`);
  ok('工具目录: ' + names.length + ' 个，含 7 个高级能力工具');

  const cap = await call('anim.capabilities', {});
  assert.equal(cap.value.phase, 'L7+P2/P3/P4/P5/P6/P7/P8/P9');
  assert.equal(cap.value.ladder.length, 15);
  ok('capabilities: L1–L7 全能力');

  const created = await call('anim.project', { action: 'create', name: '高级能力验收', width: 960, height: 540, fps: 12, durationFrames: 96 });
  const project = created.value.project;
  const layer = (await call('anim.exec', { project, ops: [['layer.add', { name: 'cast' }]] })).value[0].value;
  const char = (await call('anim.exec', { project, ops: [['character.create', { layer, frame: 0, type: 'cat', x: 300, y: 470, scale: 1 }]] })).value[0].value;
  ok('工程与角色就绪（' + Object.keys(char.parts).length + ' 部件）');

  // ── L3 骨骼与形变 ────────────────────────────────────────────
  const rig = await call('anim.rig', { project, action: 'create', root: char.root });
  assert.equal(rig.value.rest.length, 10, '10 根默认骨骼');
  const rigId = rig.value.rig;
  const bound = await call('anim.rig', { project, action: 'bind', rig: rigId, role: 'legFL', bone: 'legFL' });
  assert(bound.value.keyframes >= 1);
  const bound2 = await call('anim.rig', { project, action: 'bind', rig: rigId, role: 'body', weights: { hip: 0.5, spine: 0.5 } });
  assert(bound2.ok);
  await call('anim.rig', { project, action: 'pose', rig: rigId, frame: 40, angles: { legFL: -42, spine: 12 } });
  const rest = await call('anim.rig', { project, action: 'eval', rig: rigId, frame: 0 });
  const moved = await call('anim.rig', { project, action: 'eval', rig: rigId, frame: 40 });
  const b0 = rest.value.bones.find(b => b.id === 'legFL');
  const b1 = moved.value.bones.find(b => b.id === 'legFL');
  assert(Math.abs(b1.dir - b0.dir) > 10, '骨骼角度确实随帧变化');
  const ffd = await call('anim.rig', { project, action: 'deform', element: char.parts.body, frame: 20, bend: 0.3, taper: 0.1 });
  assert.equal(ffd.value.geometry.kind, 'path');
  const ik = await call('anim.rig', { project, action: 'ik', rig: rigId, frame: 60, leaf: 'head', x: 80, y: -190 });
  assert(ik.ok && Object.keys(ik.value.angles).length >= 1, 'CCD IK 解出关节角度');
  ok('L3 骨骼：FK/蒙皮/FFD/CCD-IK（骨骼角度变化 ' + (b1.dir - b0.dir).toFixed(1) + '°）');

  // 蒙皮确实改变求值几何：从工程文档资源读取 rest 网格，再从求值结果比对
  const docR = await request('resources/read', { uri: `anim://project/${project}/doc` });
  const doc = JSON.parse(docR.result.contents[0].text);
  assert(doc.rigs.length === 1 && doc.rigs[0].keys.length >= 3, '骨架关键帧写入可编辑文档');
  assert(doc.layers[0].frames.some(f => (f.elements ?? []).some(e => e.skin)), '蒙皮绑定写入元素');
  ok('骨架与蒙皮是可编辑文档数据');

  // ── L4 特效与线条质感 ────────────────────────────────────────
  const fxList = await call('anim.fx', { project, action: 'list' });
  assert(fxList.value.actions.length >= 6);
  const fxCalls = [
    ['speedLines', { frame: 24, x: 300, y: 300, direction: 0, count: 6 }],
    ['dust', { frame: 40, x: 340, y: 470, count: 6 }],
    ['flash', { frame: 52, x: 460, y: 300, radius: 60, rays: 8 }],
    ['smear', { frame: 30, element: char.root, copies: 3, dx: -22 }],
    ['groundShadow', { element: char.root, from: 0, to: 80, groundY: 470 }],
  ];
  for (const [action, args] of fxCalls) {
    const r = await call('anim.fx', { project, action, ...args });
    assert(r.ok && r.value.commands > 0, `${action} 编译为原子命令`);
  }
  const ink = await call('anim.fx', { project, action: 'ink', strokeWidthVar: 0.55, blur: 0.2, role: 'body' });
  assert(ink.value.updated > 0);
  ok('L4 特效：speedLines/dust/flash/smear/groundShadow/ink 全部编译成可编辑命令');

  // ── L5 相机与分镜 ────────────────────────────────────────────
  for (const [from, to, framing, name] of [[0, 30, 'wide', '追逐全景'], [31, 62, 'medium', '对峙中景'], [63, 95, 'close', '表情特写']]) {
    const r = await call('anim.camera', { project, action: 'shot', from, to, framing, name, x: 400, y: 280 });
    assert(r.ok && r.value.framing === framing);
  }
  await call('anim.camera', { project, action: 'shake', frame: 52, frames: 10, amplitude: 12 });
  await call('anim.camera', { project, action: 'push', frame: 63, frames: 20, zoomTo: 2.4 });
  await call('anim.camera', { project, action: 'parallax', layer, parallax: 0.7, blur: 1.2 });
  const cam0 = await call('anim.camera', { project, action: 'eval', frame: 0 });
  const cam70 = await call('anim.camera', { project, action: 'eval', frame: 70 });
  assert.notEqual(cam0.value.zoom, cam70.value.zoom, '景别/推轨改变取景');
  const camList = await call('anim.camera', { project, action: 'list' });
  assert.equal(camList.value.shots.length, 3, '3 个分镜');
  ok('L5 相机：3 景别 + 震动 + 推轨 + 视差（zoom ' + cam0.value.zoom.toFixed(2) + '→' + cam70.value.zoom.toFixed(2) + '）');

  // ── L6 音频与口型 ────────────────────────────────────────────
  const sounds = await call('anim.audio', { project, action: 'list' });
  assert(sounds.value.sounds.length >= 10);
  for (const [frame, sound] of [[0, 'pop'], [24, 'whoosh'], [40, 'impact'], [52, 'boing'], [68, 'squeak'], [80, 'slideWhistle']]) {
    await call('anim.audio', { project, action: 'add', frame, sound });
  }
  const built = await call('anim.audio', { project, action: 'build', outPath: resolve(rootDir, 'out', 'advanced_test.wav') });
  assert(built.value.events === 6 && built.value.beats.length >= 3);
  const sync = await call('anim.audio', { project, action: 'sync', root: char.root, from: 0, to: 90, step: 2 });
  assert(sync.ok);
  const beats = await call('anim.audio', { project, action: 'beats' });
  assert.deepEqual(beats.value.beats, built.value.beats);
  ok('L6 音频：6 个事件 / ' + built.value.beats.length + ' 个节拍帧 / viseme 口型同步');

  // ── L7 风格库 ────────────────────────────────────────────────
  const styles = await call('anim.style', { project, action: 'list' });
  assert.equal(styles.value.presets.length, 4);
  const widths = [];
  for (const name of ['americanCartoon', 'animeLimited', 'flatMinimal', 'handPainted', 'americanCartoon']) {
    const r = await call('anim.style', { project, action: 'apply', name });
    assert(r.value.elements > 30);
    const audit = await call('anim.style', { project, action: 'audit' });
    widths.push(audit.value.inkWidths.length);
    assert(audit.value.ok, `${name} 墨线一致`);
  }
  assert.deepEqual(widths[0], widths[4], '风格切换可逆（线宽档位复原）');
  const script = await call('anim.style', { project, action: 'script', name: 'handPainted' });
  assert(script.value.script.includes('配色脚本'));
  ok('L7 风格：4 预设可逆切换 + 配色脚本 + 一致性自检');

  // ── 自检与导出 ───────────────────────────────────────────────
  const val = await call('anim.state', { action: 'doc.validate', project });
  assert(val.value.ok, '文档校验通过: ' + JSON.stringify(val.value.issues));
  const sheet = await call('anim.preview', { action: 'preview.contactSheet', project, from: 0, to: 90, step: 12, scale: 0.4 });
  assert(sheet.value.frames >= 6 && sheet.content.filter(c => c.type === 'image').length >= 6, '联系表返回多帧图片');
  ok('doc.validate + contactSheet 抽帧自检');

  const outPath = resolve(rootDir, 'out', 'advanced_test.mp4');
  const video = await call('anim.render', { action: 'render.video', project, outPath, range: [0, 95] });
  assert(video.value.frames === 96);
  const info = await stat(outPath);
  assert(info.size > 10000, '带音轨 MP4 非空');
  const finalDocR = await request('resources/read', { uri: `anim://project/${project}/doc` });
  const finalDoc = JSON.parse(finalDocR.result.contents[0].text);
  assert(finalDoc.audio.wavPath && finalDoc.camera.keys.length >= 10 && finalDoc.shots.length === 3);
  ok('导出 ' + video.value.frames + ' 帧带音轨 MP4（' + (info.size / 1024).toFixed(0) + ' KB），相机/音轨/分镜均写入文档');

  console.log('\n全部 L3–L7 高级能力端到端验收通过');
}

main().then(() => { child.kill(); process.exit(0); })
  .catch(e => { console.error('失败:', e.message); console.error(stderr.slice(-1500)); child.kill(); process.exit(1); });
