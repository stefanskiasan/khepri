import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { bundleAny, engineBinary } from '../src/bundle.ts';
import { containedPath, startStudio, type Studio } from '../src/studio.ts';

const entry = fileURLToPath(new URL('../../../examples/hello/video.ts', import.meta.url));
let studio: Studio;

before(async () => {
  // The engine is only needed to decode video frames, which these tests refuse.
  const engine = (() => {
    try {
      return engineBinary();
    } catch {
      return 'khepri-engine-not-built';
    }
  })();
  studio = await startStudio({ entry, bundle: (e, o) => bundleAny(e, o, true), engine, log: () => {} });
});
after(async () => {
  await studio.close();
});

/** Raw HTTP so tests can forge Host headers like an attacker would. */
function get(url: string, opts: { host?: string; method?: string } = {}) {
  const u = new URL(url);
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((ok, fail) => {
    const req = request(
      { host: u.hostname, port: u.port, path: u.pathname + u.search, method: opts.method ?? 'GET', headers: { host: opts.host ?? u.host } },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => ok({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', fail);
    req.end();
  });
}

test('the studio UI is served only with its token', async () => {
  const ok = await get(studio.url);
  assert.equal(ok.status, 200);
  assert.match(ok.body, /<script type="module" src="\/s\/[\w-]{32}\/ui\.js"><\/script>/);
  const origin = new URL(studio.url).origin;
  assert.equal((await get(`${origin}/`)).status, 404);
  assert.equal((await get(`${origin}/s/wrong-token/`)).status, 404);
});

test('security headers: CSP, no-referrer, no framing, no caching', async () => {
  const { headers } = await get(studio.url);
  const csp = String(headers['content-security-policy']);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.ok(csp.includes(`frame-src ${studio.previewOrigin}`));
  assert.equal(headers['referrer-policy'], 'no-referrer');
  assert.equal(headers['x-frame-options'], 'DENY');
  assert.equal(headers['cache-control'], 'no-store');
});

test('DNS rebinding: foreign Host headers are refused', async () => {
  for (const host of ['evil.example', `attacker.com:${new URL(studio.url).port}`, '0.0.0.0']) {
    assert.equal((await get(studio.url, { host })).status, 421, host);
  }
  assert.equal((await get(studio.url, { host: `localhost:${new URL(studio.url).port}` })).status, 200);
});

test('no write methods exist', async () => {
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    assert.equal((await get(studio.url, { method })).status, 405, method);
  }
});

test('preview: capability path, own origin, CSP framing limited to the studio', async () => {
  const ui = await get(studio.url);
  const preview = /data-preview="([^"]+)"/.exec(ui.body)![1]!.replace(/&amp;/g, '&');
  assert.ok(preview.startsWith(studio.previewOrigin));
  assert.notEqual(new URL(preview).port, new URL(studio.url).port, 'preview must be a different origin');
  const page = await get(preview);
  assert.equal(page.status, 200);
  assert.match(page.body, /__khepriBridge/, 'player runtime injected');
  assert.match(String(page.headers['content-security-policy']), /frame-ancestors http:\/\/127\.0\.0\.1:\d+ http:\/\/localhost:\d+/);
  assert.equal((await get(`${studio.previewOrigin}/p/wrong/index.html`)).status, 404);
});

test('preview: path traversal and video requests outside the bundle are refused', async () => {
  const ui = await get(studio.url);
  const base = /data-preview="([^"]+)index\.html"/.exec(ui.body)![1]!;
  for (const p of ['..%2f..%2f..%2fetc%2fpasswd', '%2e%2e/%2e%2e/secret', '..\\..\\x']) {
    assert.equal((await get(base + p)).status, 404, p);
  }
  const outside = `${studio.previewOrigin}/__khepri/video-frame?src=${encodeURIComponent('file:///etc/passwd')}&t=0`;
  assert.equal((await get(outside)).status, 404);
  const traversal = `${studio.previewOrigin}/__khepri/video-frame?src=${encodeURIComponent(`${base}../../../etc/passwd`)}&t=0`;
  assert.equal((await get(traversal)).status, 404);
});

test('containedPath never escapes its root', () => {
  const root = '/tmp/khepri-root';
  assert.equal(containedPath(root, 'a/b.js'), '/tmp/khepri-root/a/b.js');
  for (const bad of ['../x', '%2e%2e/x', 'a/../../x', '%00', 'a\\b', '%E0%A4%A']) {
    assert.equal(containedPath(root, bad), null, bad);
  }
});
