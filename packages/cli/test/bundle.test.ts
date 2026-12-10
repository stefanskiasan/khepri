import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bundleAny, projectRoot } from '../src/bundle.ts';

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

test('compositions cannot import files from outside their project', async () => {
  const base = mkdtempSync(join(tmpdir(), 'khepri-bundle-contain-'));
  try {
    const secret = join(base, 'secret.txt');
    writeFileSync(secret, 'TOP-SECRET');
    const proj = join(base, 'proj');
    mkdirSync(proj);
    writeFileSync(join(proj, 'package.json'), '{"name":"p","private":true}');
    const out = join(proj, 'out');
    const cases: Record<string, string> = {
      relative: "import s from '../secret.txt';\nconsole.log(s);\n",
      worker: "import u from '../secret.txt?worker';\nconsole.log(u);\n",
      absolute: `import s from ${JSON.stringify(secret)};\nconsole.log(s);\n`,
      symlink: "import s from './link.txt';\nconsole.log(s);\n",
      dynamic: "const n = String(Date.now() % 1);\nimport(`../${n}secret.txt`).then(console.log);\n",
      require: "const n = '';\nconsole.log(require(`../${n}secret.txt`));\n",
    };
    symlinkSync(secret, join(proj, 'link.txt'));
    for (const [name, code] of Object.entries(cases)) {
      writeFileSync(join(proj, `${name}.ts`), code);
      await assert.rejects(bundleAny(join(proj, `${name}.ts`), out), /outside the project/, name);
    }
    // Inside the project is fine.
    writeFileSync(join(proj, 'data.txt'), 'ok');
    writeFileSync(join(proj, 'fine.ts'), "import s from './data.txt';\nconsole.log(s);\n");
    await bundleAny(join(proj, 'fine.ts'), out);
    // HTML assets: a symlink in the folder that points out is refused.
    writeFileSync(join(proj, 'index.html'), '<img src="link.txt">');
    await assert.rejects(bundleAny(join(proj, 'index.html'), join(proj, 'out2')), /outside the composition folder/);
    assert.equal(projectRoot(join(proj, 'fine.ts')), proj);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
