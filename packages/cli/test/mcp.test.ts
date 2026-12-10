import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle, insideRoot, otioArg, TOOLS } from '../src/mcp.ts';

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
