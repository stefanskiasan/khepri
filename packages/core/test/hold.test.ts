import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hold, holdsSettled, openHolds, withHold } from '../src/index.ts';

test('settles immediately without holds, waits for releases otherwise', async () => {
  await holdsSettled();
  const a = hold('image');
  const b = hold('font');
  assert.deepEqual(openHolds(), ['image', 'font']);
  let settled = false;
  const p = holdsSettled().then(() => (settled = true));
  a();
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false);
  b();
  b(); // idempotent
  await p;
  assert.equal(settled, true);
});

test('withHold releases even when the work fails', async () => {
  await assert.rejects(withHold('data', Promise.reject(new Error('boom'))), /boom/);
  assert.deepEqual(openHolds(), []);
  assert.equal(await withHold('ok', async () => 42), 42);
});

// Must run last: a timeout is a permanent failure for the page.
test('a forgotten hold fails loudly with its label', async () => {
  hold('never-released', { timeoutMs: 20 });
  await assert.rejects(holdsSettled(), /hold "never-released" was not released within 20 ms/);
});
