import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const workspace = resolve(process.argv[2] ?? '.');
const cli = resolve(workspace, 'dist/packages/cli/src/index.js');
const child = spawn(process.execPath, [cli, '--stdio', '--workspace', workspace], {
  stdio: ['pipe', 'pipe', 'pipe'],
});
let stderr = '';
child.stderr.on('data', chunk => { stderr += String(chunk); });

let nextId = 0;
const pending = new Map();
let buffer = '';
child.stdout.on('data', chunk => {
  buffer += String(chunk);
  const lines = buffer.split('\n');
  buffer = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message.id !== undefined && pending.has(message.id)) {
      const { resolve: done } = pending.get(message.id);
      pending.delete(message.id);
      done(message);
    }
  }
});

function request(method, params = {}) {
  const id = ++nextId;
  const payload = {
    jsonrpc: '2.0', id, method,
    params: {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'animforge-e2e', version: '0.1.0' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  };
  return new Promise((done, reject) => {
    pending.set(id, { resolve: done, reject });
    child.stdin.write(JSON.stringify(payload) + '\n');
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error(`超时: ${method}`)); }
    }, 60000);
  });
}

async function callTool(name, args) {
  const response = await request('tools/call', { name, arguments: args });
  if (response.error) throw new Error(`协议错误: ${JSON.stringify(response.error)}`);
  return response.result;
}

function assert(condition, message) {
  if (!condition) throw new Error(`断言失败: ${message}`);
}

async function main() {
  const discover = await request('server/discover');
  assert(discover.result?.supportedVersions?.includes('2026-07-28'), '服务端支持 2026-07-28');
  assert(discover.result?.resultType === 'complete', '结果含 resultType');
  assert(discover.result?.ttlMs !== undefined, '发现结果含缓存字段');
  console.log('✓ server/discover');

  const tools = await request('tools/list');
  const names = tools.result.tools.map(t => t.name);
  assert(tools.result.tools.length === 24, `24 个顶层工具（实际 ${tools.result.tools.length}）`);
  assert(names.includes('anim.exec') && names.includes('anim.discover') && names.includes('anim.physics'), '核心工具存在');
  console.log(`✓ tools/list (${names.length})`);

  const created = await callTool('anim.project', { action: 'create', name: 'bounce-e2e', width: 640, height: 360, fps: 30, durationFrames: 30 });
  assert(created.isError !== true, '工程创建成功');
  const handle = created.structuredContent.value.project;
  const version0 = created.structuredContent.version;
  assert(/^p_[A-Za-z0-9]+$/.test(handle), '返回合法工程句柄');
  console.log(`✓ anim.project.create ${handle} v${version0}`);

  const outA = join(workspace, 'out', 'bounce_a.mp4');
  const outB = join(workspace, 'out', 'bounce_b.mp4');
  for (const path of [outA, outB]) if (existsSync(path)) rmSync(path);

  const dsl = {
    v: 1, project: handle, expectVersion: version0, atomic: true,
    ops: [
      ['layer.add', { name: 'Ball' }, { as: '$L' }],
      ['shape.addEllipse', { layer: '$L', frame: 0, x: 120, y: 40, rx: 40, ry: 40, fill: '#e74c3c' }, { as: '$B' }],
      ['keyframe.set', { element: '$B', frame: 0, transform: { y: 40 } }],
      ['keyframe.set', { element: '$B', frame: 15, transform: { y: 240 }, easing: 'easeIn' }],
      ['keyframe.set', { element: '$B', frame: 30, transform: { y: 40 }, easing: 'bounceOut' }],
      ['render.video', { range: [0, 30], format: 'mp4', path: outA, crf: 18 }, { as: '$job' }],
      ['render.status', { task: '$job' }],
    ],
  };
  const executed = await callTool('anim.exec', dsl);
  assert(executed.isError !== true, `DSL 执行成功: ${JSON.stringify(executed.structuredContent.error ?? '')}`);
  assert(executed.structuredContent.version === version0 + 5, `版本递增到 ${version0 + 5}（实际 ${executed.structuredContent.version}）`);
  assert(executed.structuredContent.changed.length >= 2, '返回变更 ID');
  assert(existsSync(outA) && statSync(outA).size > 1000, 'MP4 已生成且非空');
  console.log(`✓ anim.exec DSL → ${outA} (${statSync(outA).size} bytes)`);

  const validated = await callTool('anim.state', { action: 'doc.validate', project: handle });
  assert(validated.structuredContent.value.ok === true, `文档校验通过: ${JSON.stringify(validated.structuredContent.value.issues)}`);
  console.log('✓ doc.validate');

  const preview = await callTool('anim.preview', { action: 'preview.frame', project: handle, frame: 15, scale: 0.5 });
  const image = preview.content.find(c => c.type === 'image');
  assert(image && image.data?.length > 100, '预览返回 PNG 图片内容');
  console.log(`✓ preview.frame (${Math.round(image.data.length * 0.75 / 1024)} KB png)`);

  const conflict = await callTool('anim.exec', { project: handle, expectVersion: 0, ops: [['layer.add', { name: 'ShouldFail' }]] });
  assert(conflict.isError === true && conflict.structuredContent.error.code === 'VERSION_CONFLICT', '乐观锁冲突被检出');
  console.log('✓ VERSION_CONFLICT');

  const second = await callTool('anim.render', { action: 'render.video', project: handle, range: [0, 30], outPath: outB, crf: 18 });
  assert(second.isError !== true, '第二次渲染成功');
  const hashA = createHash('sha256').update(readFileSync(outA)).digest('hex');
  const hashB = createHash('sha256').update(readFileSync(outB)).digest('hex');
  assert(hashA === hashB, `两次渲染字节一致 (${hashA.slice(0, 12)})`);
  console.log('✓ 渲染确定性');

  const undone = await callTool('anim.exec', { project: handle, ops: [['undo']] });
  assert(undone.isError !== true, '撤销成功');
  const state = await callTool('anim.state', { action: 'state.get', project: handle, since: 0 });
  assert(state.structuredContent.value.version > version0, '版本继续递增');
  assert(Array.isArray(state.structuredContent.value.changed), '增量变更可读取');
  console.log(`✓ undo + state.get (v${state.structuredContent.value.version})`);

  const resources = await request('resources/list');
  assert(resources.result.resources.some(r => r.uri === 'anim://schema/dsl'), 'DSL 资源可发现');
  const prompts = await request('prompts/list');
  assert(prompts.result.prompts.length >= 2, '提示词可发现');
  console.log('✓ resources + prompts');

  await callTool('anim.project', { action: 'close', project: handle });
  console.log('\n全部 P0 端到端验收通过');
}

main().catch(error => {
  console.error('\n验收失败:', error.message);
  if (stderr) console.error('服务端日志:', stderr.slice(-2000));
  process.exitCode = 1;
}).finally(() => child.kill());
