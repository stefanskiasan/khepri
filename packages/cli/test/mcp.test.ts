import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blenderToolOptions, colorArgs, commonArgs, handle, insideRoot, mcpImportRoots, otioArg, TOOLS, writableInsideRoot } from '../src/mcp.ts';

const root = '/work/space';

test('initialize negotiates the protocol version and advertises tools', async () => {
  const r = (await handle(root, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, '0.0.1')) as any;
  assert.equal(r.result.protocolVersion, '2025-03-26');
  assert.deepEqual(r.result.capabilities, { tools: {} });
  const unknown = (await handle(root, { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } }, '0.0.1')) as any;
  assert.equal(unknown.result.protocolVersion, '2025-06-18');
});

test('tools/list exposes the khepri tools with JSON schemas', async () => {
  const r = (await handle(root, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, '0.0.1')) as any;
  assert.deepEqual(r.result.tools.map((t: { name: string }) => t.name), TOOLS.map((t) => t.name));
  for (const t of r.result.tools) assert.equal(t.inputSchema.type, 'object');
});

test('paths outside the workspace are refused (as tool errors, not crashes)', async () => {
  assert.throws(() => insideRoot(root, '../etc/passwd', 'entry'), /outside the workspace/);
  assert.throws(() => insideRoot(root, '/etc/passwd', 'entry'), /outside the workspace/);
  assert.equal(insideRoot(root, 'a/b.ts', 'entry'), '/work/space/a/b.ts');
  const r = (await handle(root, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'khepri_render', arguments: { entry: 'v.ts', output: '../../evil.mp4' } } }, '0.0.1')) as any;
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /outside the workspace/);
});

test('render exposes lut and hdr; LUT paths must stay in the workspace, also through symlinks', async () => {
  const render = TOOLS.find((t) => t.name === 'khepri_render')!;
  const props = render.inputSchema.properties as Record<string, { enum?: readonly string[] }>;
  assert.ok(props.lut);
  assert.deepEqual(props.hdr?.enum, ['pq', 'hlg']);

  const ws = mkdtempSync(join(tmpdir(), 'khepri-mcp-ws-'));
  const outside = mkdtempSync(join(tmpdir(), 'khepri-mcp-out-'));
  try {
    writeFileSync(join(ws, 'look.cube'), 'LUT_3D_SIZE 2\n');
    writeFileSync(join(outside, 'secret.cube'), 'x');
    assert.deepEqual(colorArgs(ws, { lut: 'look.cube', hdr: 'pq' }), ['--lut', join(realpathSync(ws), 'look.cube'), '--hdr', 'pq']);
    assert.throws(() => colorArgs(ws, { lut: join(outside, 'secret.cube') }), /outside the workspace/);
    assert.throws(() => colorArgs(ws, { lut: '../escape.cube' }), /outside the workspace/);
    assert.throws(() => colorArgs(ws, { lut: 'missing.cube' }), /does not exist/);
    assert.throws(() => colorArgs(ws, { lut: 'video.ts' }), /\.cube/);
    assert.throws(() => colorArgs(ws, { hdr: 'dolby-vision' }), /pq.*hlg/);
    assert.deepEqual(colorArgs(ws, {}), []);
    // Through the tool: refused before anything is bundled or rendered.
    const call = async (lut: string) =>
      (await handle(ws, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'khepri_render', arguments: { entry: 'v.ts', output: 'o.mp4', lut } } }, '0.0.1')) as any;
    const r = await call('../escape.cube');
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /outside the workspace/);
    let linked = true;
    try {
      symlinkSync(join(outside, 'secret.cube'), join(ws, 'link.cube'));
    } catch {
      linked = false; // Windows without symlink privilege
    }
    if (linked) {
      assert.throws(() => colorArgs(ws, { lut: 'link.cube' }), /outside the workspace/);
      assert.match((await call('link.cube')).result.content[0].text, /outside the workspace/);
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('unknown methods and notifications', async () => {
  const r = (await handle(root, { jsonrpc: '2.0', id: 5, method: 'nope' }, '0.0.1')) as any;
  assert.equal(r.error.code, -32601);
  assert.equal(await handle(root, { jsonrpc: '2.0', method: 'notifications/initialized' }, '0.0.1'), null);
});

test('khepri_render: OTIO export is opt-in and stays inside the workspace', async () => {
  const render = TOOLS.find((t) => t.name === 'khepri_render')!;
  assert.equal((render.inputSchema.properties as Record<string, { type: string }>).otio!.type, 'boolean');
  assert.equal(otioArg(root, {}), undefined);
  assert.equal(otioArg(root, { otio: true }), '--otio');
  assert.equal(otioArg(root, { otioOutput: 'edit/cut.otio' }), `--otio=${insideRoot(root, 'edit/cut.otio', 'x')}`);
  assert.throws(() => otioArg(root, { otioOutput: '../cut.otio' }), /outside the workspace/);
  assert.throws(() => otioArg(root, { otioOutput: 'cut.mp4' }), /must end in \.otio/);
  const r = (await handle(root, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'khepri_render', arguments: { entry: 'v.ts', output: 'out.mp4', otioOutput: '/etc/cut.otio' } } }, '0.0.1')) as any;
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /outside the workspace/);
});

test('render outputs cannot escape the workspace through symlinks', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'khepri-mcp-out-')));
  try {
    const ws = join(base, 'ws');
    const outside = join(base, 'outside');
    mkdirSync(ws);
    mkdirSync(outside);
    symlinkSync(outside, join(ws, 'exports'));
    symlinkSync(join(outside, 'x.mp4'), join(ws, 'link.mp4'));
    assert.throws(() => writableInsideRoot(ws, 'exports/video.mp4', 'output'), /outside the workspace/);
    assert.throws(() => writableInsideRoot(ws, 'exports/new/deeper/v.otio', 'otioOutput'), /outside the workspace/);
    assert.throws(() => writableInsideRoot(ws, 'link.mp4', 'output'), /symlink/);
    assert.throws(() => writableInsideRoot(ws, '../outside/v.mp4', 'output'), /outside the workspace/);
    assert.equal(writableInsideRoot(ws, 'out/new/video.mp4', 'output'), join(ws, 'out/new/video.mp4'));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('MCP bundles may use dependencies hoisted above the workspace (npm workspaces), nothing else', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'khepri-mcp-roots-')));
  try {
    const ws = join(base, 'packages', 'video');
    mkdirSync(ws, { recursive: true });
    mkdirSync(join(base, 'node_modules'));
    assert.deepEqual(mcpImportRoots(ws), [ws, join(base, 'node_modules')]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('khepri_blender: scene and clip stay in the workspace, settings are validated, no caller-chosen Blender', async () => {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), 'khepri-mcp-ws-')));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'khepri-mcp-out-')));
  try {
    writeFileSync(join(ws, 'scene.blend'), 'x');
    writeFileSync(join(outside, 'evil.blend'), 'x');
    symlinkSync(join(outside, 'evil.blend'), join(ws, 'link.blend'));
    const o = blenderToolOptions(ws, { blend: 'scene.blend', output: 'clips/ring.mov', fps: '24', frames: '1-10', engine: 'cycles', device: 'CPU', blender: '/tmp/evil' });
    assert.equal(o.blend, join(ws, 'scene.blend'));
    assert.equal(o.out, join(ws, 'clips', 'ring.mov'));
    assert.deepEqual([o.fps, o.frames, o.engine, o.device, o.blender], ['24', [1, 10], 'CYCLES', 'CPU', undefined]);
    assert.throws(() => blenderToolOptions(ws, { blend: '../x.blend', output: 'a.mov' }), /outside the workspace/);
    assert.throws(() => blenderToolOptions(ws, { blend: 'link.blend', output: 'a.mov' }), /outside the workspace/);
    assert.throws(() => blenderToolOptions(ws, { blend: 'scene.blend', output: '../a.mov' }), /outside the workspace/);
    assert.throws(() => blenderToolOptions(ws, { blend: 'scene.blend', output: 'a.mov', engine: 'unreal' }), /--engine/);
    assert.throws(() => blenderToolOptions(ws, { blend: 'scene.blend', output: 'a.mov', fps: 30 }), /fps must be a string/);
    assert.throws(() => blenderToolOptions(ws, { blend: 'scene.blend', output: 'a.mov', fps: '30;rm -rf' }), /--fps/);
    const r = (await handle(ws, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'khepri_sequence', arguments: { folder: '../', output: 'a.mov', fps: '30' } } }, '0.0.1')) as any;
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /outside the workspace/);
    const schema = TOOLS.find((t) => t.name === 'khepri_blender')!.inputSchema.properties as Record<string, unknown>;
    assert.ok(!('blender' in schema), 'agents cannot point the tool at an executable');
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('WebGL is opt-in: gl is validated and forwarded to every render tool', () => {
  assert.deepEqual(commonArgs({ entry: 'v.ts' }), []);
  assert.deepEqual(commonArgs({ entry: 'v.ts', gl: 'cpu' }), ['--gl', 'cpu']);
  assert.throws(() => commonArgs({ entry: 'v.ts', gl: '--no-sandbox' }), /gl must be/);
  for (const name of ['khepri_info', 'khepri_frame', 'khepri_check', 'khepri_verify', 'khepri_render']) {
    const tool = TOOLS.find((t) => t.name === name) as any;
    assert.deepEqual(tool?.inputSchema.properties.gl.enum, ['off', 'cpu', 'gpu'], name);
  }
});
