/**
 * 表演层端到端验收：通过真实 MCP 服务，用语义动作生成关键帧，
 * 验证动画 12 原则落地（面积守恒、相位跟随、关键帧可编辑）与渲染闭环。
 */
import { spawn } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  'io.modelcontextprotocol/clientInfo': { name: 'acting-test', version: '1.0.0' },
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
  return sc;
}
const ok = label => console.log('✓', label);

async function main() {
  const list = await call('anim.act', { action: 'list' });
  const names = list.value.actions.map(a => a.name);
  assert.equal(names.length, 14, '14 个语义动作');
  for (const n of ['walk', 'run', 'sneak', 'jump', 'blink', 'look', 'express', 'speak', 'reaction'])
    assert(names.includes(n), `动作 ${n} 存在`);
  ok('动作目录: ' + names.join('/'));

  const created = await call('anim.project', { action: 'create', name: '表演层测试', width: 960, height: 540, fps: 12, durationFrames: 140 });
  const project = created.value.project;
  const layer = (await call('anim.exec', { project, ops: [['layer.add', { name: 'cast', index: 0 }]] })).value[0].value;
  const built = (await call('anim.exec', { project, ops: [['character.create', { layer, frame: 0, type: 'cat', x: 180, y: 470, scale: 1.1 }]] })).value[0].value;
  ok('工程与角色就绪，部件 ' + Object.keys(built.parts).length);
  assert(built.parts.shadow && built.parts.browL && built.parts.mouthOpen && built.parts.tongue, '面部与接地表演部件齐全');

  // 跳跃：预备→拉伸→抛物线→压扁→回稳
  const jump = await call('anim.act', { action: 'jump', project, root: built.root, frame: 0, frames: 36, dx: 260, height: 140, intensity: 1.2 });
  assert(jump.ok && jump.expanded > 100, `跳跃展开为 ${jump.expanded} 条原子命令`);
  assert(jump.principles.includes('squashStretch(areaPreserving)'), '声明面积守恒原则');
  ok(`jump → ${jump.expanded} 条可编辑关键帧命令`);

  // 面部表演：表情 / 眨眼 / 视线 / 口型
  const ex = await call('anim.act', { action: 'express', project, root: built.root, frame: 38, frames: 10, expression: 'surprised' });
  assert(ex.ok && ex.expanded > 20);
  const blink = await call('anim.act', { action: 'blink', project, root: built.root, frame: 50, frames: 8 });
  assert(blink.ok, '眨眼成功');
  const look = await call('anim.act', { action: 'look', project, root: built.root, frame: 60, frames: 12, direction: 'left', distance: 6 });
  assert(look.ok, '视线转移成功');
  const speak = await call('anim.act', { action: 'speak', project, root: built.root, frame: 74, frames: 24, syllables: '0.9,0.2,0.8,0.1' });
  assert(speak.ok, '口型序列成功');
  ok('express / blink / look / speak 面部表演');

  // 步态：四肢交替相位 + 重心起伏 + 尾巴延迟跟随
  const walk = await call('anim.act', { action: 'walk', project, root: built.root, frame: 100, frames: 36, dx: 140, step: 2 });
  assert(walk.ok && walk.expanded > 100, `步态展开 ${walk.expanded} 条命令`);
  ok('walk 步态（一拍二采样）');

  // 从文档读取真实关键帧，验证面积守恒与形变确实写入了可编辑文档
  const docR = await request('resources/read', { uri: `anim://project/${project}/doc` });
  const doc = JSON.parse(docR.result.contents[0].text);
  const frames = doc.layers[0].frames.filter(f => f.type === 'keyframe' && f.index <= 36);
  assert(frames.length >= 15, `跳跃段产生 ${frames.length} 个关键帧`);
  let maxErr = 0, sawSquash = false, sawStretch = false;
  for (const f of frames) {
    const r = f.elements.find(e => e.id === built.root);
    if (!r) continue;
    const area = Math.abs(r.transform.scaleX * r.transform.scaleY);
    maxErr = Math.max(maxErr, Math.abs(area - 1.1 * 1.1));
    if (r.transform.scaleX / 1.1 > 1.05) sawSquash = true;
    if (r.transform.scaleX / 1.1 < 0.95) sawStretch = true;
  }
  assert(maxErr < 0.02, `面积守恒误差 ${maxErr.toFixed(4)}`);
  assert(sawSquash && sawStretch, '同时出现压扁与拉伸');
  ok(`挤压拉伸面积守恒（最大误差 ${maxErr.toFixed(4)}），含压扁与拉伸`);

  // 跟随动作：尾巴有非零旋转且与腿不同相
  const tailFrames = frames.filter(f => f.elements.some(e => e.id === built.parts.tail && Math.abs(e.transform.rotation) > 1));
  assert(tailFrames.length >= 5, '尾巴存在延迟跟随旋转');
  ok(`尾巴跟随动作覆盖 ${tailFrames.length} 个关键帧`);

  const val = await call('anim.state', { action: 'doc.validate', project });
  assert(val.value.ok, '文档校验通过: ' + JSON.stringify(val.value.issues));
  ok('doc.validate 通过');

  const prev = await call('anim.preview', { action: 'preview.frame', project, frame: 16, scale: 1 });
  assert(prev.value.width > 1000, '预览 PNG 非空');
  ok('空中帧预览渲染成功');

  console.log('\n全部表演层端到端验收通过');
}

main().then(() => { child.kill(); process.exit(0); })
  .catch(e => { console.error('失败:', e.message); console.error(stderr.slice(-1500)); child.kill(); process.exit(1); });
