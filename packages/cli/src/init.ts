/**
 * `khepri init [dir] [--template <name>] [--no-install]` —
 * a new video project that is ready for humans (studio, render scripts) and
 * for AI agents (AGENTS.md, the Khepri skill and the MCP server config).
 */

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO, VERSION } from './engine.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const TEMPLATES = resolve(HERE, '..', 'templates');
const SKILL = [join(HERE, 'skill'), resolve(HERE, '../../../plugin/skills/khepri')].find((d) => existsSync(join(d, 'SKILL.md')));

/** Starter templates: one per adapter, plus ready-made React videos. */
export const TEMPLATES_INFO = {
  react: 'animated title card (React, the default)',
  html: 'plain HTML + CSS animations',
  vanilla: 'canvas / DOM in plain TypeScript',
  captions: 'vertical clip with word-by-word animated captions (React)',
  promo: '15-second product promo, 16:9 and 9:16 (React)',
  chart: 'animated bar + line chart from an inline dataset (React)',
} as const;
type Template = keyof typeof TEMPLATES_INFO;
const TEMPLATE_NAMES = Object.keys(TEMPLATES_INFO) as Template[];
/** The adapter (and dependency set) each template is built on. */
const ADAPTER: Record<Template, 'react' | 'html' | 'vanilla'> = {
  react: 'react',
  html: 'html',
  vanilla: 'vanilla',
  captions: 'react',
  promo: 'react',
  chart: 'react',
};
const ENTRY: Record<Template, string> = {
  react: 'src/video.tsx',
  html: 'index.html',
  vanilla: 'src/video.ts',
  captions: 'src/video.tsx',
  promo: 'src/video.tsx',
  chart: 'src/video.tsx',
};

/** `khepri init --help`. */
export function initHelp(): string {
  const width = Math.max(...TEMPLATE_NAMES.map((t) => t.length));
  return `khepri init [dir] [--template <name>] [--no-install]

Creates a video project that is ready for humans (studio, render scripts)
and AI agents (AGENTS.md, the Khepri skill, .mcp.json).

Templates:
${TEMPLATE_NAMES.map((t) => `  ${t.padEnd(width)}  ${TEMPLATES_INFO[t]}`).join('\n')}

  npm create khepri@latest my-video -- --template promo
`;
}

function isTemplate(t: string | undefined): t is Template {
  return t !== undefined && Object.hasOwn(TEMPLATES_INFO, t);
}

/** Third-party versions the templates are tested with. */
const THIRD_PARTY = {
  react: '19.3.1',
  'react-dom': '19.3.1',
  zod: '4.6.7',
  typescript: '7.0.2',
  '@types/react': '19.3.3',
  '@types/react-dom': '19.3.0',
} as const;

/** Where @khepri-video/* packages come from: local tarballs, GitHub releases, or npm. */
export function packageSpec(name: string): string {
  const short = name.replace(/^@khepri-video\//, '');
  const file = `khepri-video-${short}-${VERSION}.tgz`;
  if (process.env.KHEPRI_PACKAGES) return `file:${resolve(process.env.KHEPRI_PACKAGES, file)}`;
  const dist = join(HERE, 'distribution.json');
  const source = existsSync(dist) ? (JSON.parse(readFileSync(dist, 'utf8')) as { packages?: string }).packages : undefined;
  if (source === 'github') return `https://github.com/${REPO}/releases/download/v${VERSION}/${file}`;
  return VERSION;
}

function packageJson(name: string, template: Template): string {
  const entry = ENTRY[template];
  const adapter = ADAPTER[template];
  const khepri = (names: string[]) => Object.fromEntries(names.map((n) => [n, packageSpec(n)]));
  const pick = (names: (keyof typeof THIRD_PARTY)[]) => Object.fromEntries(names.map((n) => [n, THIRD_PARTY[n]]));
  const deps: Record<typeof adapter, Record<string, string>> = {
    react: { ...khepri(['@khepri-video/core', '@khepri-video/fonts', '@khepri-video/react']), ...pick(['react', 'react-dom', 'zod']) },
    vanilla: { ...khepri(['@khepri-video/core', '@khepri-video/fonts', '@khepri-video/vanilla']), ...pick(['zod']) },
    html: {},
  };
  const dev: Record<typeof adapter, Record<string, string>> = {
    react: { ...khepri(['@khepri-video/cli']), ...pick(['typescript', '@types/react', '@types/react-dom']) },
    vanilla: { ...khepri(['@khepri-video/cli']), ...pick(['typescript']) },
    html: khepri(['@khepri-video/cli']),
  };
  const pkg = {
    name,
    version: '0.0.0',
    private: true,
    type: 'module',
    scripts: {
      studio: `khepri studio ${entry} --open`,
      render: `khepri render ${entry} -o out/video.mp4`,
      check: `khepri check ${entry}`,
      verify: `khepri verify ${entry}`,
      ...(adapter === 'html' ? {} : { typecheck: 'tsc --noEmit' }),
    },
    ...(Object.keys(deps[adapter]).length ? { dependencies: deps[adapter] } : {}),
    devDependencies: dev[adapter],
  };
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

function copyTemplate(from: string, to: string, vars: Record<string, string>): void {
  for (const name of readdirSync(from)) {
    const src = join(from, name);
    const dest = join(to, name);
    if (statSync(src).isDirectory()) {
      mkdirSync(dest, { recursive: true });
      copyTemplate(src, dest, vars);
    } else if (/\.(woff2?|ttf|png|jpe?g|mp4|m4a|mp3|wav)$/i.test(name)) {
      cpSync(src, dest);
    } else {
      writeFileSync(dest, readFileSync(src, 'utf8').replace(/\{\{(\w+)\}\}/g, (m, k: string) => vars[k] ?? m));
    }
  }
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'my-video';
}


/**
 * The project's MCP config. `--no-install`: never fall back to whatever
 * `khepri` is on the npm registry. On Windows, npx is a .cmd script that MCP
 * clients can only start through cmd.exe.
 */
export function mcpJson(platform: string = process.platform): string {
  const npx = ['npx', '--no-install', 'khepri', 'mcp'];
  const server = platform === 'win32' ? { command: 'cmd', args: ['/c', ...npx] } : { command: npx[0], args: npx.slice(1) };
  return JSON.stringify({ mcpServers: { khepri: server } }, null, 2) + '\n';
}
export async function init(args: string[]): Promise<number> {
  let dir: string | undefined;
  let template: Template = 'react';
  let install = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--template' || a === '-t') {
      const t = args[++i];
      if (!isTemplate(t)) throw new Error(`--template must be one of: ${TEMPLATE_NAMES.join(', ')}`);
      template = t;
    } else if (a.startsWith('--template=')) {
      args.splice(i + 1, 0, a.slice('--template='.length));
      args[i] = '--template';
      i--;
    } else if (a === '-h' || a === '--help') {
      process.stdout.write(initHelp());
      return 0;
    } else if (a === '--no-install') {
      install = false;
    } else if (a.startsWith('-')) {
      throw new Error(`unknown option ${a}`);
    } else if (!dir) {
      dir = a;
    } else {
      throw new Error(`unexpected argument ${a}`);
    }
  }
  const target = resolve(dir ?? 'my-video');
  if (existsSync(target) && readdirSync(target).length > 0) throw new Error(`${target} exists and is not empty`);
  const name = slug(basename(target));
  const title = basename(target).replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).slice(0, 40) || 'Hello Khepri';
  const vars = { ID: name, TITLE: title, ENTRY: ENTRY[template] };

  mkdirSync(target, { recursive: true });
  copyTemplate(join(TEMPLATES, template), target, vars);
  const shared = join(TEMPLATES, '_shared');
  const renames: Record<string, string> = { gitignore: '.gitignore', npmrc: '.npmrc' };
  for (const f of readdirSync(shared)) {
    writeFileSync(join(target, renames[f] ?? f), readFileSync(join(shared, f), 'utf8').replace(/\{\{(\w+)\}\}/g, (m, k: string) => (vars as Record<string, string>)[k] ?? m));
  }
  writeFileSync(join(target, '.mcp.json'), mcpJson());
  if (SKILL) cpSync(SKILL, join(target, '.claude', 'skills', 'khepri'), { recursive: true });
  writeFileSync(join(target, 'package.json'), packageJson(name, template));

  const rel = relative(process.cwd(), target) || '.';
  console.error(`𓆣 created ${template} project in ${rel}`);
  if (install) {
    console.error('  installing dependencies (npm install, scripts disabled) …');
    // npm is a .cmd script on Windows, which Node only runs through a shell (fixed arguments, nothing user-supplied).
    const win = process.platform === 'win32';
    const args = ['install', '--no-audit', '--no-fund', '--loglevel=error'];
    // Windows: one fixed command string (Node deprecates passing args with shell: true).
    const r = win
      ? spawnSync(`npm.cmd ${args.join(' ')}`, { cwd: target, stdio: 'inherit', shell: true })
      : spawnSync('npm', args, { cwd: target, stdio: 'inherit' });
    if (r.status !== 0) {
      console.error('  npm install failed — run it yourself in the project folder.');
      return 1;
    }
  }
  console.error(`
Next steps:
  cd ${rel}
${install ? '' : '  npm install\n'}  npm run studio      live preview
  npm run render      → out/video.mp4

AI agents: open the folder in Claude Code (or any MCP client). The Khepri
skill and MCP server are already configured — just describe the video.
`);
  return 0;
}
