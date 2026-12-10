import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { engineTarget } from '../src/engine.ts';
import { init, initHelp, mcpJson, packageSpec, TEMPLATES_INFO } from '../src/init.ts';

test('every supported platform maps to a release target', () => {
  assert.equal(engineTarget('darwin', 'arm64'), 'aarch64-apple-darwin');
  assert.equal(engineTarget('linux', 'x64'), 'x86_64-unknown-linux-gnu');
  assert.equal(engineTarget('win32', 'x64'), 'x86_64-pc-windows-msvc');
  assert.equal(engineTarget('win32', 'arm64'), 'x86_64-pc-windows-msvc');
  assert.equal(engineTarget('freebsd', 'x64'), undefined);
});

test('init creates a project that is ready for agents', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'khepri-init-'));
  try {
    for (const t of Object.keys(TEMPLATES_INFO)) {
      const target = join(dir, `my-${t}-video`);
      assert.equal(await init([target, '--template', t, '--no-install']), 0);
      for (const f of ['package.json', 'AGENTS.md', 'CLAUDE.md', '.mcp.json', '.gitignore', '.npmrc', '.claude/skills/khepri/SKILL.md']) {
        assert.ok(existsSync(join(target, f)), `${t}: ${f}`);
      }
      const pkg = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'));
      assert.equal(pkg.name, `my-${t}-video`);
      assert.ok(pkg.devDependencies['@khepri-video/cli']);
      const mcp = JSON.parse(readFileSync(join(target, '.mcp.json'), 'utf8'));
      // Never fall back to whatever `khepri` is on the npm registry.
      assert.ok(mcp.mcpServers.khepri.args.includes('--no-install'));
      const entry = t === 'html' ? 'index.html' : t === 'vanilla' ? 'src/video.ts' : 'src/video.tsx';
      assert.doesNotMatch(readFileSync(join(target, entry), 'utf8'), /\{\{\w+\}\}/);
      assert.equal(pkg.scripts.render, `khepri render ${entry} -o out/video.mp4`);
      if (['captions', 'promo', 'chart'].includes(t)) {
        // Ready-made videos are React projects with typecheck.
        assert.ok(pkg.dependencies['@khepri-video/react'] && pkg.dependencies.react, t);
        assert.equal(pkg.scripts.typecheck, 'tsc --noEmit');
        assert.ok(existsSync(join(target, 'tsconfig.json')) && existsSync(join(target, 'src/assets.d.ts')), t);
      }
    }
    await assert.rejects(init([join(dir, 'my-react-video'), '--no-install']), /not empty/);
    await assert.rejects(init([join(dir, 'x'), '--template', 'svelte']), /--template must be one of: react, html, vanilla, captions, promo, chart/);
    await assert.rejects(init([join(dir, 'y'), '--template', 'toString']), /--template/);
    assert.ok(existsSync(join(dir, 'my-captions-video', 'src', 'transcript.srt')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('init --help lists every template', () => {
  for (const t of Object.keys(TEMPLATES_INFO)) assert.match(initHelp(), new RegExp(`^  ${t} `, 'm'));
});

test('MCP config starts npx through cmd.exe on Windows', () => {
  assert.deepEqual(JSON.parse(mcpJson('linux')).mcpServers.khepri, { command: 'npx', args: ['--no-install', 'khepri', 'mcp'] });
  assert.deepEqual(JSON.parse(mcpJson('win32')).mcpServers.khepri, { command: 'cmd', args: ['/c', 'npx', '--no-install', 'khepri', 'mcp'] });
});

test('package specs follow KHEPRI_PACKAGES', () => {
  process.env.KHEPRI_PACKAGES = '/tmp/pk';
  try {
    assert.match(packageSpec('@khepri-video/core'), /^file:\/tmp\/pk\/khepri-video-core-\d+\.\d+\.\d+\.tgz$/);
  } finally {
    delete process.env.KHEPRI_PACKAGES;
  }
});
