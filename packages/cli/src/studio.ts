/**
 * Khepri Studio — live preview with scrubbing, playback and props editing.
 *
 * Security model (see SECURITY.md):
 * - Two servers, both bound to 127.0.0.1 only: the studio UI and the preview.
 *   Different ports are different origins, so composition code (preview) can
 *   never script the UI.
 * - Capability URLs: random 192-bit tokens in the path; nothing is served
 *   without them. No cookies (they ignore ports), so no CSRF surface.
 * - Host header must be 127.0.0.1/localhost on the right port (DNS rebinding).
 * - No write endpoints at all. Strict CSP, no-referrer (tokens never leak).
 * - The preview runs the engine's own clock + bridge; network is CSP-limited
 *   to the preview origin.
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, watch, type FSWatcher } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

export interface StudioOptions {
  entry: string;
  /** Builds a player bundle of `entry` into `outDir`. */
  bundle: (entry: string, outDir: string) => Promise<void>;
  /** Path to the khepri engine binary (for exact video frames). */
  engine: string;
  log?: (msg: string) => void;
}

export interface Studio {
  url: string;
  previewOrigin: string;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.map': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.glb': 'model/gltf-binary',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.wasm': 'application/wasm',
};

const token = () => randomBytes(24).toString('base64url');

const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

function listen(server: Server): Promise<number> {
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => ok((server.address() as { port: number }).port));
  });
}

function hostAllowed(req: IncomingMessage, port: number): boolean {
  const host = (req.headers.host ?? '').toLowerCase();
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

function deny(res: ServerResponse, code = 404): void {
  res.writeHead(code, { ...BASE_HEADERS, 'Content-Type': 'text/plain' });
  res.end(code === 421 ? 'misdirected request' : 'not found');
}

/** Resolves `rel` inside `root`, refusing anything that escapes it. */
export function containedPath(root: string, rel: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const abs = resolve(root, `.${sep}${decoded}`);
  if (abs !== root && !abs.startsWith(root + sep)) return null;
  return abs;
}

const RUNTIME_UI = [new URL('./studio-ui.ts', import.meta.url), new URL('./studio-ui.js', import.meta.url)]
  .map((u) => fileURLToPath(u))
  .find((f) => existsSync(f))!;

export async function startStudio(opts: StudioOptions): Promise<Studio> {
  const log = opts.log ?? ((m: string) => console.error(m));
  const entry = resolve(opts.entry);
  const outDir = mkdtempSync(join(tmpdir(), 'khepri-studio-'));
  const uiToken = token();
  const previewToken = token();

  // The studio UI script (player included) is built once.
  const uiBuild = await build({
    entryPoints: [RUNTIME_UI],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'chrome120',
    write: false,
    logLevel: 'silent',
  });
  const uiJs = uiBuild.outputFiles[0]!.text;

  let version = 0;
  let buildError: string | null = null;
  const clients = new Set<ServerResponse>();
  const broadcast = () => {
    const payload = buildError
      ? `event: build-error\ndata: ${JSON.stringify(buildError)}\n\n`
      : `event: reload\ndata: ${version}\n\n`;
    for (const c of clients) c.write(payload);
  };
  const rebuild = async () => {
    try {
      await opts.bundle(entry, outDir);
      buildError = null;
      version++;
    } catch (e) {
      const err = e as { errors?: { text: string; location?: { file: string; line: number } }[]; message?: string };
      buildError = err.errors?.length
        ? err.errors.map((x) => `${x.text}${x.location ? `\n    at ${x.location.file}:${x.location.line}` : ''}`).join('\n')
        : (err.message ?? String(e));
      log(`khepri studio: build failed:\n${buildError}`);
    }
    broadcast();
  };
  await rebuild();

  // ---- preview server (composition code runs here) ----
  const preview = createServer();
  const ui = createServer();
  const [previewPort, uiPort] = await Promise.all([listen(preview), listen(ui)]);
  const previewOrigin = `http://127.0.0.1:${previewPort}`;
  const previewBase = `${previewOrigin}/p/${previewToken}/`;
  const uiOrigins = `http://127.0.0.1:${uiPort} http://localhost:${uiPort}`;
  const previewCsp =
    "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline' data:; " +
    `connect-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${uiOrigins}`;

  preview.on('request', (req, res) => {
    if (!hostAllowed(req, previewPort)) return deny(res, 421);
    if (req.method !== 'GET' && req.method !== 'HEAD') return deny(res, 405);
    const url = new URL(req.url ?? '/', previewOrigin);

    if (url.pathname === '/__khepri/video-frame') {
      // The page asks with an absolute src URL; it must point into our bundle.
      const src = url.searchParams.get('src') ?? '';
      const t = Number(url.searchParams.get('t'));
      if (!src.startsWith(previewBase) || !(t >= 0)) return deny(res);
      const file = containedPath(outDir, src.slice(previewBase.length).split(/[?#]/)[0]!);
      if (!file || !existsSync(file)) return deny(res);
      const child = spawn(opts.engine, ['media-frame', file, String(t)], { stdio: ['ignore', 'pipe', 'pipe'] });
      const chunks: Buffer[] = [];
      let stderr = '';
      child.stdout.on('data', (c: Buffer) => chunks.push(c));
      child.stderr.on('data', (c: Buffer) => (stderr += c));
      child.on('close', (code) => {
        if (code === 0) {
          res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': 'image/png' });
          res.end(Buffer.concat(chunks));
        } else if (code === 3) {
          res.writeHead(410, { ...BASE_HEADERS, 'Content-Type': 'text/plain' });
          res.end('past the end of the video');
        } else {
          res.writeHead(500, { ...BASE_HEADERS, 'Content-Type': 'text/plain' });
          res.end(stderr || `video decode failed (${code})`);
        }
      });
      return;
    }

    const prefix = `/p/${previewToken}/`;
    if (!url.pathname.startsWith(prefix)) return deny(res);
    let rel = url.pathname.slice(prefix.length);
    if (rel === '' || rel.endsWith('/')) rel += 'index.html';
    const file = containedPath(outDir, rel);
    if (!file || !existsSync(file) || !statSync(file).isFile()) return deny(res);
    const mime = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';
    res.writeHead(200, {
      ...BASE_HEADERS,
      'Content-Type': mime,
      ...(mime.startsWith('text/html') ? { 'Content-Security-Policy': previewCsp } : {}),
    });
    res.end(req.method === 'HEAD' ? undefined : readFileSync(file));
  });

  // ---- studio UI server ----
  const uiPrefix = `/s/${uiToken}/`;
  const uiCsp =
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
    `connect-src 'self'; frame-src ${previewOrigin}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
  const escapeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

  ui.on('request', (req, res) => {
    if (!hostAllowed(req, uiPort)) return deny(res, 421);
    if (req.method !== 'GET') return deny(res, 405);
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${uiPort}`);
    if (!url.pathname.startsWith(uiPrefix)) return deny(res);
    const route = url.pathname.slice(uiPrefix.length);
    const headers = { ...BASE_HEADERS, 'Content-Security-Policy': uiCsp, 'X-Frame-Options': 'DENY' };
    if (route === '') {
      res.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Khepri Studio</title>
<meta name="viewport" content="width=device-width"></head>
<body data-preview="${escapeAttr(`${previewBase}index.html`)}" data-events="${escapeAttr(`${uiPrefix}events`)}" data-entry="${escapeAttr(entry)}">
<script type="module" src="${uiPrefix}ui.js"></script></body></html>`);
      return;
    }
    if (route === 'ui.js') {
      res.writeHead(200, { ...headers, 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(uiJs);
      return;
    }
    if (route === 'events') {
      res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream' });
      res.write(`retry: 1000\n\n`);
      clients.add(res);
      broadcast();
      req.on('close', () => clients.delete(res));
      return;
    }
    deny(res);
  });

  // ---- live reload ----
  let timer: NodeJS.Timeout | undefined;
  const watchers: FSWatcher[] = [];
  const onChange = (file: string | null) => {
    if (file && (file.includes('node_modules') || file.startsWith('.'))) return;
    clearTimeout(timer);
    timer = setTimeout(() => void rebuild(), 120);
  };
  watchers.push(watch(dirname(entry), { recursive: true }, (_e, f) => onChange(f)));
  const pkgSrc = resolve(fileURLToPath(new URL('../../', import.meta.url)));
  // Only in this repository: also reload when the SDK sources change.
  if (existsSync(join(pkgSrc, 'core', 'src')) && !pkgSrc.includes('node_modules')) watchers.push(watch(pkgSrc, { recursive: true }, (_e, f) => onChange(f && !f.includes(`${sep}src${sep}`) ? null : f)));

  const studioUrl = `http://127.0.0.1:${uiPort}${uiPrefix}`;
  return {
    url: studioUrl,
    previewOrigin,
    async close() {
      clearTimeout(timer);
      for (const w of watchers) w.close();
      for (const c of clients) c.end();
      await Promise.all([new Promise((r) => ui.close(r)), new Promise((r) => preview.close(r))]);
      ui.closeAllConnections();
      preview.closeAllConnections();
      rmSync(outDir, { recursive: true, force: true });
    },
  };
}
