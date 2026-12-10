import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bundleAny } from '../src/bundle.ts';

test('?worker imports become separate worker scripts inside the bundle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'khepri-bundle-worker-'));
  try {
    writeFileSync(join(dir, 'helper.ts'), 'export const double = (x: number) => x * 2;\n');
    writeFileSync(join(dir, 'sim.worker.ts'), "import { double } from './helper.ts';\nonmessage = (e) => postMessage(double(e.data));\n");
    writeFileSync(join(dir, 'main.ts'), "import url from './sim.worker.ts?worker';\nexport const worker = new Worker(url);\n");
    const out = join(dir, 'out');
    await bundleAny(join(dir, 'main.ts'), out);

    const files = readdirSync(join(out, 'workers'));
    assert.equal(files.length, 1);
    assert.match(files[0]!, /^sim\.worker-[0-9a-f]{8}\.js$/);
    const worker = readFileSync(join(out, 'workers', files[0]!), 'utf8');
    assert.match(worker, /x \* 2/, 'dependencies are bundled into the worker');
    assert.doesNotMatch(worker, /^\s*(import|export)\s/m, 'IIFE: usable as a classic worker');
    const main = readFileSync(join(out, 'main.js'), 'utf8');
    assert.ok(main.includes(`new URL("./workers/${files[0]}", import.meta.url)`), 'main resolves the worker next to itself');
    assert.ok(existsSync(join(out, 'index.html')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
