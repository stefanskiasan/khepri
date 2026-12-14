/**
 * Builds publishable tarballs of every @khepri-video/* package.
 *
 *   node scripts/pack.ts --out dist-packages --mode local|github|npm [--checksums engine-checksums.json]
 *
 * Each package is staged in a temporary folder, so the repository keeps its
 * development layout (TypeScript sources, `bin` → src/main.ts):
 * - the CLI is bundled to dist/khepri.mjs with its runtime files and skill;
 * - internal dependencies point to local tarballs (local), this version's
 *   GitHub release assets (github) or plain versions (npm).
 */

import { execFileSync, execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';

const ROOT = resolve(import.meta.dirname, '..');
const REPO = 'theaisecurityarchitect/khepri';
const PACKAGES = ['core', 'vanilla', 'react', 'html', 'fonts', 'player', 'cli', 'create-khepri'];

const { values } = parseArgs({
  options: { out: { type: 'string', default: 'dist-packages' }, mode: { type: 'string', default: 'local' }, checksums: { type: 'string' } },
});
const mode = values.mode as 'local' | 'github' | 'npm';
if (!['local', 'github', 'npm'].includes(mode)) throw new Error('--mode must be local, github or npm');
const out = resolve(values.out!);
mkdirSync(out, { recursive: true });

type Pkg = { name: string; version: string; files?: string[]; bin?: Record<string, string>; dependencies?: Record<string, string>; [k: string]: unknown };
const read = (p: string) => JSON.parse(readFileSync(p, 'utf8')) as Pkg;
const version = read(join(ROOT, 'packages/cli/package.json')).version;

function spec(name: string): string {
  const file = `khepri-video-${name.replace('@khepri-video/', '')}-${version}.tgz`;
  if (mode === 'local') return `file:${join(out, file)}`;
  if (mode === 'github') return `https://github.com/${REPO}/releases/download/v${version}/${file}`;
  return version;
}

async function buildCli(stage: string): Promise<void> {
  const dist = join(stage, 'dist');
  await build({
    entryPoints: [join(ROOT, 'packages/cli/src/main.ts')],
    outfile: join(dist, 'khepri.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'external',
    legalComments: 'none',
    logLevel: 'warning',
  });
  cpSync(join(ROOT, 'runtime'), join(dist, 'runtime'), { recursive: true });
  cpSync(join(ROOT, 'packages/cli/src/studio-ui.ts'), join(dist, 'studio-ui.ts'));
  cpSync(join(ROOT, 'plugin/skills/khepri'), join(dist, 'skill'), { recursive: true });
  cpSync(join(ROOT, 'packages/cli/templates'), join(stage, 'templates'), { recursive: true });
  writeFileSync(join(dist, 'distribution.json'), `${JSON.stringify({ packages: mode === 'github' ? 'github' : 'npm' })}\n`);
  if (values.checksums) cpSync(resolve(values.checksums), join(dist, 'engine-checksums.json'));
}

for (const dir of PACKAGES) {
  const src = join(ROOT, 'packages', dir);
  const pkg = read(join(src, 'package.json'));
  if (pkg.version !== version) throw new Error(`${pkg.name} is ${pkg.version}, expected ${version}`);
  const stage = mkdtempSync(join(tmpdir(), `khepri-pack-${dir}-`));
  try {
    if (dir === 'cli') {
      await buildCli(stage);
      pkg.bin = { khepri: './dist/khepri.mjs' };
      pkg.files = ['dist', 'templates', 'NOTICE'];
    } else {
      for (const f of pkg.files ?? ['src']) if (existsSync(join(src, f))) cpSync(join(src, f), join(stage, f), { recursive: true });
    }
    for (const f of ['LICENSE', 'NOTICE']) cpSync(join(ROOT, f), join(stage, f));
    if (dir !== 'cli' && pkg.files) pkg.files = [...pkg.files, 'NOTICE'];
    for (const [dep] of Object.entries(pkg.dependencies ?? {})) if (dep.startsWith('@khepri-video/')) pkg.dependencies![dep] = spec(dep);
    delete pkg.scripts;
    delete pkg.devDependencies;
    Object.assign(pkg, {
      repository: { type: 'git', url: `git+https://github.com/${REPO}.git`, directory: `packages/${dir}` },
      homepage: `https://github.com/${REPO}#readme`,
      bugs: `https://github.com/${REPO}/issues`,
    });
    writeFileSync(join(stage, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
    writeFileSync(
      join(stage, 'README.md'),
      `# ${pkg.name}\n\n${String(pkg.description ?? '')}\n\nPart of [Khepri](https://github.com/${REPO}) — deterministic, secure-by-default programmatic video.\n\n\`\`\`sh\nnpm create khepri@latest my-video\n\`\`\`\n`,
    );
    // npm is a .cmd script on Windows, which Node only runs through a shell (so quote the path).
    const win = process.platform === 'win32';
    const packArgs = ['pack', '--silent', '--ignore-scripts', '--pack-destination'];
    const file = (
      win
        ? execSync(`npm.cmd ${packArgs.join(' ')} "${out}"`, { cwd: stage }) // one command string for cmd.exe
        : execFileSync('npm', [...packArgs, out], { cwd: stage })
    )
      .toString()
      .trim()
      .split(/\r?\n/)
      .pop();
    console.log(`✓ ${pkg.name} → ${join(out, file!)}`);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
