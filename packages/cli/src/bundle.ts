/**
 * Bundling for the khepri CLI: TS/TSX/JS entries via esbuild, HTML entries
 * with their assets, and player bundles for <khepri-player>/the studio.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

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

export function engineBinary(): string {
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

async function bundle(entry: string, outDir: string, player = false): Promise<void> {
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
  });
  for (const w of result.warnings) console.warn(`khepri: warning: ${w.text}`);
  writeFileSync(join(outDir, 'index.html'), player ? withPlayerRuntime(INDEX_HTML) : INDEX_HTML);
}

const isRemote = (ref: string) => /^([a-z][a-z0-9+.-]*:)?\/\//i.test(ref);
const isInline = (ref: string) => /^(data:|blob:|#|javascript:)/i.test(ref) || ref.trim() === '';

/**
 * Bundles an HTML composition: module scripts are built with esbuild, local
 * assets are copied (never from outside the HTML's folder), remote URLs are
 * reported (rendering is offline), and the @khepri/html runtime is injected.
 */
async function bundleHtml(entry: string, outDir: string, player = false): Promise<void> {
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
      loader: { ...Object.fromEntries(ASSET_EXTENSIONS.map((ext) => [ext, 'file' as const])), '.srt': 'text', '.vtt': 'text' },
      assetNames: 'assets/[name]-[hash]',
    });
    for (const w of result.warnings) console.warn(`khepri: warning: ${w.text}`);
  }
  const tag = '<script type="module" src="./__khepri/html-runtime.js"></script>';
  html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${tag}\n</body>`) : `${html}\n${tag}\n`;
  writeFileSync(join(outDir, 'index.html'), player ? withPlayerRuntime(html) : html);
}

export function bundleAny(entry: string, outDir: string, player = false): Promise<void> {
  return /\.html?$/i.test(entry) ? bundleHtml(entry, outDir, player) : bundle(entry, outDir, player);
}

const RUNTIME_DIR = fileURLToPath(new URL('../../../runtime/', import.meta.url));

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

