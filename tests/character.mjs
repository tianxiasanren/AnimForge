/**
 * 矢量角色木偶端到端验收：通过真实 MCP 服务创建角色、整体 pose、部件 pose、渲染抽帧。
 */
import { spawn } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cli = resolve(root, 'dist/packages/cli/src/index.js');
const child = spawn(process.execPath, [cli, '--stdio', '--workspace', root], { stdio: ['pipe', 'pipe', 'pipe'] });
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
  'io.modelcontextprotocol/clientInfo': { name: 'character-test', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};
function request(method, params = {}) {
  const id = ++nextId;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta: meta } }) + '\n');
  return new Promise(resolve => {
    const timer = setTimeout(() => { if (pending.has(id)) { pending.delete(id); throw new Error('超时 ' + method); } }, 60000);
    pending.set(id, m => { clearTimeout(timer); resolve(m); });
  });
}
async function call(name, args) {
  const r = await request('tools/call', { name, arguments: args });
  if (r.error) throw new Error(JSON.stringify(r.error));
  const sc = r.result?.structuredContent;
  if (sc && sc.ok === false) throw new Error(`${name} 失败: ${JSON.stringify(sc.error)}`);
  return sc;
}
const ok = (label) => console.log('✓', label);

async function main() {
  const disc = await request('server/discover');
  assert.equal(disc.result.supportedVersions[0], '2026-07-28');
  ok('server/discover');

  const tools = await request('tools/list');
  const names = tools.result.tools.map(t => t.name);
  assert(names.includes('anim.character'), 'anim.character 工具存在');
  assert(names.includes('anim.exec'), 'anim.exec 工具存在');
  ok('tools/list 含角色工具');

  const list = await call('anim.character', { action: 'list' });
  assert(list.value.types.length >= 2, '至少两种木偶');
  assert(list.value.types.some(t => t.type === 'cat') && list.value.types.some(t => t.type === 'mouse'));
  ok('可用木偶类型: ' + list.value.types.map(t => `${t.name}(${t.parts}部件)`).join(', '));

  const created = await call('anim.project', { action: 'create', name: '角色测试', width: 800, height: 500, fps: 12, durationFrames: 60 });
  const project = created.value.project;
  ok('工程 ' + project);

  const layerR = await call('anim.exec', { project, ops: [['layer.add', { name: 'cast', index: 0 }, { as: '$L' }]] });
  const layer = layerR.value[0].value;

  const charR = await call('anim.exec', { project, ops: [['character.create', { layer, frame: 0, type: 'cat', x: 200, y: 440, scale: 1.2 }, { as: '$C' }]] });
  const built = charR.value[0].value;
  assert(built.root && built.parts && Object.keys(built.parts).length >= 20, '角色返回 root 与部件表');
  assert(built.parts.tail && built.parts.head && built.parts.body, '语义部件齐全');
  ok(`角色创建：${Object.keys(built.parts).length} 部件`);

  // 整体 pose + 部件 pose（通过 role 定位）
  const poseR = await call('anim.exec', { project, ops: [
    ['character.pose', { root: built.root, frame: 30, x: 500, y: 440, scaleX: 1.32, scaleY: 0.78, rotation: -6 }],
    ['character.posePart', { root: built.root, role: 'tail', frame: 30, rotation: 24 }],
    ['character.posePart', { root: built.root, role: 'legFL', frame: 30, rotation: -16 }],
  ] });
  assert(poseR.ok, 'pose 成功');
  ok('整体挤压拉伸 + 尾巴/四肢次级动作');

  const val = await call('anim.state', { action: 'doc.validate', project });
  assert(val.value.ok, '文档校验通过: ' + JSON.stringify(val.value.issues));
  ok('doc.validate 通过');

  const prev = await call('anim.preview', { action: 'preview.frame', project, frame: 30, scale: 1 });
  assert(prev.value.width > 1000, '预览 PNG 非空');
  ok('预览帧渲染成功');

  console.log('\n全部矢量角色端到端验收通过');
}

main().then(() => { child.kill(); process.exit(0); })
  .catch(e => { console.error('失败:', e.message); console.error(stderr.slice(-1200)); child.kill(); process.exit(1); });
