/**
 * Bundling for the khepri CLI: TS/TSX/JS entries via esbuild, HTML entries
 * with their assets, and player bundles for <khepri-player>/the studio.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type Plugin } from 'esbuild';
import { findEngine } from './engine.ts';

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
  // 3D: self-contained glTF binaries, HDR environment maps, compressed textures.
  '.glb', '.hdr', '.ktx2',
];

/**
 * The folder a composition may import from: the nearest npm workspace root
 * above the entry (monorepos), else the nearest folder with a package.json,
 * else the entry's own folder. Imports that resolve elsewhere — after
 * following symlinks — are refused, so a composition can never pull files
 * from the rest of the disk into its bundle (and from there into a video).
 */
export function projectRoot(entry: string): string {
  let nearest: string | undefined;
  for (let dir = dirname(resolve(entry)); ; dir = dirname(dir)) {
    const pkg = join(dir, 'package.json');
    if (existsSync(pkg)) {
      nearest ??= dir;
      try {
        if ((JSON.parse(readFileSync(pkg, 'utf8')) as { workspaces?: unknown }).workspaces) return dir;
      } catch {
        // unreadable package.json: not a workspace root
      }
    }
    if (dirname(dir) === dir) return nearest ?? dirname(resolve(entry));
  }
}

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/** Throws unless `path` (after symlinks) is inside one of `roots`. */
export function assertInside(roots: string[], path: string, what: string): void {
  const p = real(path);
  if (!roots.some((r) => p === r || p.startsWith(r + sep))) {
    throw new Error(`${what} resolves outside the project (${p}); compositions may only use files inside ${roots.join(' or ')}`);
  }
}

/** esbuild guard: every file an import resolves to must be inside `roots`. */
export function containPlugin(roots: string[]): Plugin {
  const realRoots = roots.map(real);
  return {
    name: 'khepri-contain',
    setup(b) {
      b.onResolve({ filter: /.*/ }, async (args) => {
        if (args.kind === 'entry-point' || (args.pluginData as { khepriInner?: boolean } | undefined)?.khepriInner) return undefined;
        const spec = args.path.replace(/\?worker$/, '');
        const r = await b.resolve(spec, { kind: args.kind, resolveDir: args.resolveDir, importer: args.importer, pluginData: { khepriInner: true } });
        if (r.errors.length || r.external || !r.path || r.namespace !== 'file') return undefined;
        try {
          assertInside(realRoots, r.path, `import "${args.path}" in ${relative(process.cwd(), args.importer) || args.importer}`);
        } catch (e) {
          return { errors: [{ text: (e as Error).message }] };
        }
        return undefined;
      });
      // esbuild expands `import(`./${x}.json`)` / `require(...)` patterns
      // itself, without onResolve; every file it actually loads passes here.
      b.onLoad({ filter: /.*/, namespace: 'file' }, (args) => {
        try {
          assertInside(realRoots, args.path, `file ${args.path}`);
        } catch (e) {
          return { errors: [{ text: (e as Error).message }] };
        }
        return undefined;
      });
    },
  };
}

/** An installed engine (no download); see engine.ts for the full lookup. */
export function engineBinary(): string {
  const found = findEngine();
  if (found) return found;
  throw new Error('Khepri engine not found. Run any khepri command once to download it, build it with `cargo build --release`, or set KHEPRI_ENGINE.');
}

/**
 * `import url from './sim.worker.ts?worker'` bundles that file as its own
 * script (IIFE, so it works as a classic or module worker) next to the
 * importing bundle and yields its URL: `new Worker(url)`. The engine injects
 * the virtual clock into every dedicated worker; see docs/ARCHITEKTUR.md.
 */
export function workerPlugin(outputDir: string, roots: string[]): Plugin {
  return {
    name: 'khepri-worker',
    setup(b) {
      b.onResolve({ filter: /\?worker$/ }, (args) => {
        const path = resolve(args.resolveDir, args.path.slice(0, -'?worker'.length));
        try {
          assertInside(roots.map(real), path, `worker "${args.path}"`);
        } catch (e) {
          return { errors: [{ text: (e as Error).message }] };
        }
        return { path, namespace: 'khepri-worker' };
      });
      b.onLoad({ filter: /.*/, namespace: 'khepri-worker' }, async (args) => {
        const result = await build({
          entryPoints: [args.path],
          bundle: true,
          write: false,
          metafile: true,
          format: 'iife',
          platform: 'browser',
          target: 'chrome130',
          logLevel: 'silent',
          legalComments: 'none',
          // Same guard inside the worker's own build.
          plugins: [containPlugin(roots), workerPlugin(outputDir, roots)],
        });
        const code = result.outputFiles[0]!.contents;
        const name = `${basename(args.path).replace(/\.[cm]?[jt]sx?$/i, '')}-${createHash('sha256').update(code).digest('hex').slice(0, 8)}.js`;
        mkdirSync(join(outputDir, 'workers'), { recursive: true });
        writeFileSync(join(outputDir, 'workers', name), code);
        return {
          contents: `export default new URL(${JSON.stringify(`./workers/${name}`)}, import.meta.url).href;`,
          loader: 'js',
          watchFiles: Object.keys(result.metafile.inputs).map((f) => resolve(f)),
        };
      });
    },
  };
}

async function bundle(entry: string, outDir: string, player: boolean, roots: string[]): Promise<void> {
  assertInside(roots.map(real), entry, 'the entry');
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
    loader: { ...Object.fromEntries(ASSET_EXTENSIONS.map((ext) => [ext, 'file' as const])), '.srt': 'text', '.vtt': 'text' },
    assetNames: 'assets/[name]-[hash]',
    plugins: [containPlugin(roots), workerPlugin(outDir, roots)],
  });
  for (const w of result.warnings) console.warn(`khepri: warning: ${w.text}`);
  writeFileSync(join(outDir, 'index.html'), player ? withPlayerRuntime(INDEX_HTML) : INDEX_HTML);
}

const isRemote = (ref: string) => /^([a-z][a-z0-9+.-]*:)?\/\//i.test(ref);
const isInline = (ref: string) => /^(data:|blob:|#|javascript:)/i.test(ref) || ref.trim() === '';

/**
 * Bundles an HTML composition: module scripts are built with esbuild, local
 * assets are copied (never from outside the HTML's folder), remote URLs are
 * reported (rendering is offline), and the @khepri-video/html runtime is injected.
 */
async function bundleHtml(entry: string, outDir: string, player: boolean, roots: string[]): Promise<void> {
  assertInside(roots.map(real), entry, 'the entry');
  const baseDir = dirname(entry);
  const realBase = real(baseDir);
  // Textually inside the folder, and still inside after following symlinks.
  const inside = (abs: string) => (abs === baseDir || abs.startsWith(baseDir + sep)) && (real(abs) === realBase || real(abs).startsWith(realBase + sep));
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

  const runtime = fileURLToPath(import.meta.resolve('@khepri-video/html/runtime'));
  // Khepri's own runtime may live outside the project (e.g. a global CLI).
  const runtimeRoots = [...roots, packagesRoot(runtime)];
  for (const { abs, out, own } of [...scripts.map((s) => ({ ...s, own: false })), { abs: runtime, out: join(outDir, '__khepri', 'html-runtime.js'), own: true }]) {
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
      loader: { ...Object.fromEntries(ASSET_EXTENSIONS.map((ext) => [ext, 'file' as const])), '.srt': 'text', '.vtt': 'text' },
      assetNames: 'assets/[name]-[hash]',
      plugins: [containPlugin(own ? runtimeRoots : roots), workerPlugin(dirname(out), roots)],
    });
    for (const w of result.warnings) console.warn(`khepri: warning: ${w.text}`);
  }
  const tag = '<script type="module" src="./__khepri/html-runtime.js"></script>';
  html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${tag}\n</body>`) : `${html}\n${tag}\n`;
  writeFileSync(join(outDir, 'index.html'), player ? withPlayerRuntime(html) : html);
}

/** The node_modules folder (or repository) that holds Khepri's own packages. */
function packagesRoot(file: string): string {
  for (let dir = dirname(file); dirname(dir) !== dir; dir = dirname(dir)) {
    if (basename(dir) === 'node_modules') return real(dir);
  }
  return real(projectRoot(file));
}

/**
 * Bundles a composition. `roots` limits which files it may import (default:
 * its project, see `projectRoot`); the MCP server passes its workspace.
 */
export function bundleAny(entry: string, outDir: string, player = false, roots: string[] = [projectRoot(entry)]): Promise<void> {
  return /\.html?$/i.test(entry) ? bundleHtml(entry, outDir, player, roots) : bundle(entry, outDir, player, roots);
}

// Published package: dist/runtime/ (copied at build time); repository: /runtime.
const RUNTIME_DIR = [new URL('./runtime/', import.meta.url), new URL('../../../runtime/', import.meta.url)]
  .map((u) => fileURLToPath(u))
  .find((d) => existsSync(join(d, 'clock.js')))!;

/**
 * Makes a bundle playable in <khepri-player>/the studio: injects props from
 * `?props=`, the engine's virtual clock and the player bridge before any page
 * script, so previews run exactly like renders.
 */
export function withPlayerRuntime(html: string): string {
  const script = (js: string) => `<script>${js.replace(/<\/script/gi, '<\\/script')}</script>`;
  const props = `Object.defineProperty(window, '__khepriProps', { value: (() => {
    const p = new URLSearchParams(location.search).get('props');
    if (p === null) return null;
    try { return Object.freeze(JSON.parse(p)); } catch (e) { throw new Error('invalid JSON in ?props=: ' + e.message); }
  })(), configurable: false, writable: false });`;
  const clock = readFileSync(join(RUNTIME_DIR, 'clock.js'), 'utf8').replace('__KHEPRI_CONFIG__', JSON.stringify({ seed: 'khepri' }));
  const bridge = readFileSync(join(RUNTIME_DIR, 'bridge.js'), 'utf8');
  const head = `${script(props)}\n${script(clock)}\n${script(bridge)}\n`;
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => `${m}\n${head}`) : `${head}${html}`;
}

