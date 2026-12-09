#!/usr/bin/env node
/**
 * `khepri` (npm) — bundles TypeScript/JavaScript compositions with esbuild,
 * then hands the bundle to the Rust engine. Arguments after the entry are
 * passed through unchanged.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const HELP = `khepri — deterministic, secure-by-default programmatic video

USAGE:
  khepri render <entry.ts|bundle-dir> [-o out.mp4] [-j N] [--props JSON] [--frames A-B] [--crf N] [-v]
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
  '.mp4', '.webm', '.mp3', '.wav', '.ogg',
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
    // Assets become files inside the bundle (served by the engine, offline).
    loader: Object.fromEntries(ASSET_EXTENSIONS.map((ext) => [ext, 'file' as const])),
    assetNames: 'assets/[name]-[hash]',
  });
  for (const w of result.warnings) console.warn(`khepri: warning: ${w.text}`);
  writeFileSync(join(outDir, 'index.html'), INDEX_HTML);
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
        await bundle(abs, dir);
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
      await bundle(resolve(entry), resolve(out));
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
