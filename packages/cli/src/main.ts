#!/usr/bin/env node
/**
 * `khepri` (npm) — bundles TypeScript/JavaScript compositions with esbuild,
 * then hands the bundle to the Rust engine. Arguments after the entry are
 * passed through unchanged.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { bundleAny } from './bundle.ts';
import { ensureEngine, ensureFfmpeg, ready, VERSION } from './engine.ts';

const HELP = `khepri — deterministic, secure-by-default programmatic video

USAGE:
  khepri init [dir] [--template T]   new project, ready for AI agents
                                     T: react (default), html, vanilla, captions, promo, chart
  khepri render <entry.ts|.tsx|.html|bundle-dir> [-o out.mp4] [-j N] [--props JSON] [--frames A-B] [--crf N] [-v]
                [--lut look.cube] [--hdr pq|hlg] [--otio [file.otio]] [--format F] [--transparent] [--motion-blur N]
                [--gl cpu|gpu]   WebGL for 3D (Three.js): cpu = same pixels per CPU type, gpu = fast (default: off)
  khepri verify <entry.ts|bundle-dir> [--samples N] [--save-diffs DIR] [--props JSON] [--gl cpu|gpu]
  khepri check  <entry|bundle-dir> [--size S] [--json] [--strict]   layout lint (overflow, clipping, tiny text, safe areas)
  khepri info   <entry|bundle-dir>                                 metadata as JSON
  khepri bundle <entry> -o <dir> [--player]   (--player: embeddable in <khepri-player>)
  khepri studio <entry> [--open]              live preview, scrubbing, props editing
  khepri cloud render <entry> --image <ref> [--chunks N] [-o out.mp4] [--namespace NS] [--context C]
                                              render segments on Kubernetes pods (kubectl), join locally
  khepri blender <scene.blend> [-o clip.mov] [--fps N] [--frames A-B] [--engine eevee|cycles|workbench]
                 [--device CPU|METAL|CUDA|OPTIX|HIP|ONEAPI] [--blender PATH] [--force]
                                              render a Blender scene (your install) into a lossless clip for <Video>
  khepri sequence <folder> --fps N [-o clip.mov]
                                              pack PNG/JPEG/WebP/TIFF/EXR frames into a lossless clip for <Video>
  khepri mcp                                  MCP server (stdio) for AI agents, limited to the current folder
  khepri browser install|path

Environment:
  KHEPRI_ENGINE   path to the khepri engine binary (otherwise downloaded and verified on first use)
  KHEPRI_FFMPEG   path to ffmpeg (otherwise taken from PATH)
  KHEPRI_BLENDER  path to Blender (otherwise PATH and the usual install folders)
`;

async function runEngine(args: string[]): Promise<number> {
  const needsBrowser = !['browser', 'media-frame', 'concat', '--version', '-V'].includes(args[0] ?? '');
  const engine = needsBrowser ? await ready() : await ensureEngine();
  if (!needsBrowser && args[0] !== 'browser') await ensureFfmpeg();
  const r = spawnSync(engine, args, { stdio: 'inherit' });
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
    case '-V':
    case '--version':
      process.stdout.write(`khepri ${VERSION}\n`);
      return 0;
    case 'init': {
      const { init } = await import('./init.ts');
      return init(rest);
    }
    case 'render':
    case 'verify':
    case 'check':
    case 'info': {
      const [entry, ...pass] = rest;
      if (!entry) throw new Error(`${cmd} needs an entry file or bundle directory`);
      const abs = resolve(entry);
      if (existsSync(abs) && statSync(abs).isDirectory()) return await runEngine([cmd, abs, ...pass]);
      const dir = mkdtempSync(join(tmpdir(), 'khepri-bundle-'));
      try {
        await bundleAny(abs, dir);
        return await runEngine([cmd, dir, ...pass]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    case 'bundle': {
      const entry = rest[0];
      const oIdx = rest.findIndex((a) => a === '-o' || a === '--output');
      const out = oIdx >= 0 ? rest[oIdx + 1] : undefined;
      if (!entry || !out) throw new Error('usage: khepri bundle <entry> -o <dir> [--player]');
      await bundleAny(resolve(entry), resolve(out), rest.includes('--player'));
      console.error(`✓ bundled → ${resolve(out)}`);
      return 0;
    }
    case 'cloud': {
      if (rest[0] !== 'render') throw new Error('usage: khepri cloud render <entry> --image <ref> [--chunks N] [-o out.mp4]');
      const { cloudRender, parseCloudArgs } = await import('./cloud.ts');
      const opts = parseCloudArgs(rest.slice(1));
      return await cloudRender(opts, await ready(), (e, o) => bundleAny(e, o));
    }
    case 'blender':
    case 'sequence': {
      const b = await import('./blender.ts');
      await ensureFfmpeg();
      return cmd === 'blender' ? await b.blender(b.parseBlenderArgs(rest)) : await b.sequence(b.parseSequenceArgs(rest));
    }
    case 'mcp': {
      const { serveMcp } = await import('./mcp.ts');
      await serveMcp(VERSION);
      return 0;
    }
    case 'studio': {
      const entry = rest[0];
      if (!entry) throw new Error('usage: khepri studio <entry.ts|.tsx|.html> [--open]');
      const { startStudio } = await import('./studio.ts');
      const studio = await startStudio({ entry, bundle: (e, o) => bundleAny(e, o, true), engine: await ready() });
      console.error(`𓆣 Khepri Studio → ${studio.url}\n   (local only; the link contains an access token — don't share it)`);
      if (rest.includes('--open')) spawnSync(process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open', [studio.url]);
      await new Promise<void>((done) => process.once('SIGINT', () => void studio.close().then(done)));
      return 0;
    }
    default:
      return await runEngine(argv);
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
