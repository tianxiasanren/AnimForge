// 物理引擎端到端验收：通过真实 MCP stdio (JSON-RPC) 调用
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const workspace = resolve(process.argv[2] ?? '.');
const cli = resolve(workspace, 'dist/packages/cli/src/index.js');
const child = spawn(process.execPath, [cli, '--stdio', '--workspace', workspace], { stdio: ['pipe', 'pipe', 'pipe'] });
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
        'io.modelcontextprotocol/clientInfo': { name: 'animforge-physics-test', version: '0.1.0' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  };
  return new Promise((done, reject) => {
    pending.set(id, { resolve: done, reject });
    child.stdin.write(JSON.stringify(payload) + '\n');
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`超时: ${method}`)); } }, 60000);
  });
}

async function callTool(name, args) {
  const response = await request('tools/call', { name, arguments: args });
  if (response.error) throw new Error(`协议错误: ${JSON.stringify(response.error)}`);
  return response.result;
}

function assert(cond, msg) { if (!cond) throw new Error(`断言失败: ${msg}`); }
function assertEq(a, b, msg) { assert(Math.abs(a - b) < 1.5, `${msg}: ${a} vs ${b}`); }

async function main() {
  const cap = await callTool('anim.capabilities', {});
  assert(cap.structuredContent.value.physics.formula.includes('e²'), '物理公式已声明');
  console.log('✓ capabilities 含物理引擎');

  const mats = await callTool('anim.physics', { action: 'materials', project: '' });
  assert(mats.structuredContent.value.length >= 6, '至少 6 种材料');
  console.log('✓ 材料预设表');

  const p = await callTool('anim.project', { action: 'create', name: 'phys-test', width: 480, height: 480, fps: 30, durationFrames: 180 });
  const project = p.structuredContent.value.project;
  console.log(`✓ 工程 ${project}`);

  const dsl = await callTool('anim.exec', {
    project, atomic: true,
    ops: [
      ['layer.add', { name: 'Ball' }, { as: '$L' }],
      ['shape.addEllipse', { layer: '$L', frame: 0, x: 240, y: 80, rx: 28, ry: 28, fill: '#e74c3c' }, { as: '$B' }],
      ['physics.bakeBounce', { element: '$B', startY: 80, restY: 420, material: 'rubber', gravity: 2400, frames: 180 }],
    ],
  });
  assert(dsl.structuredContent.ok, `DSL 失败: ${JSON.stringify(dsl.structuredContent.error)}`);
  const bounceResult = dsl.structuredContent.value[2].value;
  const m = bounceResult.metrics;
  console.log('✓ 弹跳烘焙', JSON.stringify({ baked: bounceResult.baked, e: m.restitution, h: m.dropHeight, h1: m.firstReboundHeight.toFixed(1), bounces: m.bounceCount }));

  assertEq(m.firstReboundHeight, Math.pow(m.restitution, 2) * m.dropHeight, '弹起高度 = e² × 落下高度');
  assertEq(m.firstReboundRatio, Math.pow(m.restitution, 2), '弹起比例 = e²');
  console.log('✓ 弹起高度严格满足 h′ = e²·h');

  const doc = await callTool('anim.state', { action: 'doc.get', project, depth: 'full' });
  const proj = doc.structuredContent.value;
  const ballLayer = proj.layers.find(l => l.name === 'Ball');
  assert(ballLayer.frames.length > 30, `关键帧数 ${ballLayer.frames.length} 应 > 30`);
  console.log(`✓ 烘焙出 ${ballLayer.frames.length} 个可编辑关键帧`);

  const frameAt = i => ballLayer.frames.find(f => f.index === i)?.elements?.[0]?.transform?.y;
  const contact0 = m.contactFrames[0];
  const contact1 = m.contactFrames[1] ?? 179;
  let apexY = Infinity;
  for (let f = contact0 + 1; f < contact1; f++) {
    const y = frameAt(f);
    if (typeof y === 'number' && y < apexY) apexY = y;
  }
  const measured = m.dropHeight - (apexY - 80);
  assertEq(measured, m.firstReboundHeight, '实测弹起像素高度');
  console.log(`✓ 实测弹起 ${measured.toFixed(1)}px = 公式 ${m.firstReboundHeight.toFixed(1)}px`);

  const elId = ballLayer.frames[0].elements[0].id;
  const dsl3 = await callTool('anim.exec', {
    project, ops: [['physics.bakeBounce', { element: elId, startY: 80, restY: 420, material: 'rubber', gravity: 2400, frames: 180 }]],
  });
  assert(dsl3.structuredContent.ok, '重复烘焙应成功');
  const m3 = dsl3.structuredContent.value[0].value.metrics;
  assertEq(m3.firstReboundHeight, m.firstReboundHeight, '重复烘焙确定性');
  console.log('✓ 物理模拟确定性');

  const jump = await callTool('anim.exec', {
    project, ops: [['physics.bakeJump', { element: elId, frames: 40, startX: 240, startY: 420, endX: 400, endY: 200, apexHeight: 180 }]],
  });
  assert(jump.structuredContent.ok, '跳跃烘焙失败');
  console.log('✓ 抛物线跳跃烘焙');

  const video = await callTool('anim.render', {
    action: 'render.video', project,
    outPath: resolve(workspace, 'out/physics_bounce.mp4'), range: [0, 179],
  });
  assert(video.structuredContent.ok, `渲染失败: ${video.structuredContent.error?.message}`);
  console.log('✓ 物理弹跳视频已渲染');

  console.log('\n全部物理引擎端到端验收通过');
}

main().catch(e => { console.error(e.message); console.error('服务端日志:', stderr.slice(-1000)); process.exitCode = 1; })
  .finally(() => child.kill());
