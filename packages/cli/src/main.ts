#!/usr/bin/env node
/**
 * `khepri` (npm) — bundles TypeScript/JavaScript compositions with esbuild,
 * then hands the bundle to the Rust engine. Arguments after the entry are
 * passed through unchanged.
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const HELP = `khepri — deterministic, secure-by-default programmatic video

USAGE:
  khepri render <entry.ts|.tsx|.html|bundle-dir> [-o out.mp4] [-j N] [--props JSON] [--frames A-B] [--crf N] [-v]
  khepri verify <entry.ts|bundle-dir> [--samples N] [--save-diffs DIR] [--props JSON]
  khepri bundle <entry.ts> -o <dir>
  khepri browser install|path

Environment:
  KHEPRI_ENGINE   path to the khepri engine binary
`;

const INDEX_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Khepri</title></head>
<body><script type="module" src="./main.js"></script></body>
</html>
`;

const ASSET_EXTENSIONS = [
  '.woff2', '.woff', '.ttf', '.otf',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg',
  '.mp4', '.webm', '.mov', '.mkv', '.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac',
  '.json5', '.txt', '.bin', '.wasm',
];

function engineBinary(): string {
  const fromEnv = process.env.KHEPRI_ENGINE;
  if (fromEnv) return fromEnv;
  // Development layout: repo/packages/cli/src/main.ts → repo/engine/target/…
  const here = dirname(fileURLToPath(import.meta.url));
  const exe = process.platform === 'win32' ? 'khepri.exe' : 'khepri';
  for (const profile of ['release', 'debug']) {
    const candidate = resolve(here, '../../../engine/target', profile, exe);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    'Khepri engine not found. Build it with `cargo build --release --manifest-path engine/Cargo.toml` or set KHEPRI_ENGINE.',
  );
}

async function bundle(entry: string, outDir: string): Promise<void> {
  const result = await build({
    entryPoints: [entry],
    outfile: join(outDir, 'main.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'chrome130',
    sourcemap: 'linked',
    logLevel: 'silent',
    legalComments: 'none',
    jsx: 'automatic',
    // Assets become files inside the bundle (served by the engine, offline).
    loader: Object.fromEntries(ASSET_EXTENSIONS.map((ext) => [ext, 'file' as const])),
    assetNames: 'assets/[name]-[hash]',
  });
  for (const w of result.warnings) console.warn(`khepri: warning: ${w.text}`);
  writeFileSync(join(outDir, 'index.html'), INDEX_HTML);
}

const isRemote = (ref: string) => /^([a-z][a-z0-9+.-]*:)?\/\//i.test(ref);
const isInline = (ref: string) => /^(data:|blob:|#|javascript:)/i.test(ref) || ref.trim() === '';

/**
 * Bundles an HTML composition: module scripts are built with esbuild, local
 * assets are copied (never from outside the HTML's folder), remote URLs are
 * reported (rendering is offline), and the @khepri/html runtime is injected.
 */
async function bundleHtml(entry: string, outDir: string): Promise<void> {
  const baseDir = dirname(entry);
  const inside = (abs: string) => abs === baseDir || abs.startsWith(baseDir + sep);
  const copied = new Set<string>();

  const copyAsset = (ref: string, fromDir: string, what: string): void => {
    if (isInline(ref)) return;
    if (isRemote(ref)) {
      console.warn(`khepri: warning: ${what} "${ref}" is remote and will be blocked (rendering is offline). Download it next to your HTML.`);
      return;
    }
    const abs = resolve(fromDir, decodeURIComponent(ref.split(/[?#]/)[0]!));
    if (!inside(abs)) throw new Error(`${what} "${ref}" is outside the composition folder ${baseDir}`);
    if (copied.has(abs)) return;
    if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`${what} "${ref}" not found (${abs})`);
    copied.add(abs);
    const dest = join(outDir, relative(baseDir, abs));
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(abs, dest);
    if (extname(abs).toLowerCase() === '.css') {
      for (const m of readFileSync(abs, 'utf8').matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)) {
        copyAsset(m[2]!, dirname(abs), `url() in ${relative(baseDir, abs)}`);
      }
    }
  };

  const scripts: { abs: string; out: string }[] = [];
  let html = readFileSync(entry, 'utf8');
  html = html.replace(/<(script|img|video|audio|source|link|image)\b[^>]*>/gi, (tag, name: string) => {
    return tag.replace(/\b(src|href|poster)=(["'])([^"']*)\2/gi, (attr, key: string, q: string, ref: string) => {
      const isModule = name.toLowerCase() === 'script' && /\btype=(["'])module\1/i.test(tag);
      if (name.toLowerCase() === 'script' && key.toLowerCase() === 'src' && !isRemote(ref) && !isInline(ref) && (isModule || /\.(tsx?|jsx)$/i.test(ref))) {
        const abs = resolve(baseDir, ref);
        if (!inside(abs)) throw new Error(`script "${ref}" is outside the composition folder`);
        const outRel = relative(baseDir, abs).replace(/\.(tsx?|jsx|mjs|js)$/i, '') + '.bundle.js';
        scripts.push({ abs, out: join(outDir, outRel) });
        return `${key}=${q}./${outRel.split(sep).join('/')}${q}`;
      }
      copyAsset(ref, baseDir, `<${name}> ${key}`);
      return attr;
    });
  });
  for (const m of html.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)) copyAsset(m[2]!, baseDir, 'url() in the HTML');

  const runtime = fileURLToPath(import.meta.resolve('@khepri/html/runtime'));
  for (const { abs, out } of [...scripts, { abs: runtime, out: join(outDir, '__khepri', 'html-runtime.js') }]) {
    const result = await build({
      entryPoints: [abs],
      outfile: out,
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'chrome130',
      sourcemap: 'linked',
      logLevel: 'silent',
      legalComments: 'none',
      jsx: 'automatic',
      loader: Object.fromEntries(ASSET_EXTENSIONS.map((ext) => [ext, 'file' as const])),
      assetNames: 'assets/[name]-[hash]',
    });
    for (const w of result.warnings) console.warn(`khepri: warning: ${w.text}`);
  }
  const tag = '<script type="module" src="./__khepri/html-runtime.js"></script>';
  html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${tag}\n</body>`) : `${html}\n${tag}\n`;
  writeFileSync(join(outDir, 'index.html'), html);
}

function bundleAny(entry: string, outDir: string): Promise<void> {
  return /\.html?$/i.test(entry) ? bundleHtml(entry, outDir) : bundle(entry, outDir);
}

function runEngine(args: string[]): number {
  const r = spawnSync(engineBinary(), args, { stdio: 'inherit' });
  if (r.error) throw r.error;
  return r.status ?? 1;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case undefined:
    case '-h':
    case '--help':
    case 'help':
      process.stdout.write(HELP);
      return 0;
    case 'render':
    case 'verify': {
      const [entry, ...pass] = rest;
      if (!entry) throw new Error(`${cmd} needs an entry file or bundle directory`);
      const abs = resolve(entry);
      if (existsSync(abs) && statSync(abs).isDirectory()) return runEngine([cmd, abs, ...pass]);
      const dir = mkdtempSync(join(tmpdir(), 'khepri-bundle-'));
      try {
        await bundleAny(abs, dir);
        return runEngine([cmd, dir, ...pass]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    case 'bundle': {
      const entry = rest[0];
      const oIdx = rest.findIndex((a) => a === '-o' || a === '--output');
      const out = oIdx >= 0 ? rest[oIdx + 1] : undefined;
      if (!entry || !out) throw new Error('usage: khepri bundle <entry.ts> -o <dir>');
      await bundleAny(resolve(entry), resolve(out));
      console.error(`✓ bundled → ${resolve(out)}`);
      return 0;
    }
    default:
      return runEngine(argv);
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    const e = err as { errors?: { text: string; location?: { file: string; line: number } }[]; message?: string };
    if (e.errors?.length) {
      for (const x of e.errors) {
        console.error(`khepri: ${x.text}${x.location ? `\n    at ${x.location.file}:${x.location.line}` : ''}`);
      }
    } else {
      console.error(`khepri: ${e.message ?? String(err)}`);
    }
    process.exit(1);
  },
);
