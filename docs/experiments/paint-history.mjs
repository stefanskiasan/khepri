// Reproducer for the Chrome paint-history finding (docs/ARCHITEKTUR.md §5a).
// Usage: node docs/experiments/paint-history.mjs "$(khepri browser path)" <bundle-dir>
// Dev-only: uses a local debugging port and HTTP server, never used by the engine.
// Experiment: does layerization of the frame depend on render history?
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join, extname } from 'node:path';
import { createHash } from 'node:crypto';
const [chrome, bundle] = process.argv.slice(2);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.woff2': 'font/woff2', '.map': 'application/json' };
const srv = createServer((q, r) => { try { const p = join(bundle, q.url.split('?')[0] === '/' ? 'index.html' : q.url.split('?')[0]); r.writeHead(200, { 'content-type': types[extname(p)] ?? 'application/octet-stream' }); r.end(readFileSync(p)); } catch { r.writeHead(404); r.end(); } }).listen(0, '127.0.0.1');
await new Promise(r => srv.on('listening', r));
const port = srv.address().port;
const proc = spawn(chrome, ['--remote-debugging-port=0', `--user-data-dir=${process.env.TMPDIR}/khepri-exp-${process.pid}`, '--force-color-profile=srgb', '--font-render-hinting=none', '--disable-lcd-text', '--hide-scrollbars', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const wsUrl = await new Promise(res => { let b = ''; proc.stderr.on('data', d => { b += d; const m = b.match(/ws:\/\/\S+/); if (m) res(m[0]); }); });
const ws = new WebSocket(wsUrl); await new Promise(r => ws.onopen = r);
let id = 0; const pend = new Map(); const events = [];
ws.onmessage = (m) => { const x = JSON.parse(m.data); if (x.id) { pend.get(x.id)(x); pend.delete(x.id); } else events.push(x); };
const call = (method, params = {}, sessionId) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params, sessionId })); }).then(x => { if (x.error) throw new Error(method + ': ' + x.error.message); return x.result; });
async function tab(order, fix = 'none') {
  const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
  const { sessionId: s } = await call('Target.attachToTarget', { targetId, flatten: true });
  await call('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false }, s);
  await call('LayerTree.enable', {}, s);
  await call('Page.navigate', { url: `http://127.0.0.1:${port}/` }, s);
  await call('Runtime.evaluate', { expression: 'new Promise(async r => { while (!window.__khepri) await new Promise(q => setTimeout(q, 10)); await window.__khepri.ready; r(); })', awaitPromise: true }, s);
  for (const f of order) await call('Runtime.evaluate', { expression: `window.__khepri.seek(${f})`, awaitPromise: true }, s);
  if (fix === 'viewport') {
    await call('Emulation.setDeviceMetricsOverride', { width: 1922, height: 1080, deviceScaleFactor: 1, mobile: false }, s);
    await call('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 2, height: 2, scale: 1 } }, s);
    await call('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false }, s);
  }
  if (fix === 'reattach') {
    await call('Runtime.evaluate', { expression: `(() => { const r = document.querySelector('[data-khepri-root]'); const p = r.parentNode, n = r.nextSibling; p.removeChild(r); void document.body.offsetHeight; p.insertBefore(r, n); })()` }, s);
  }
  if (fix === 'display') {
    await call('Runtime.evaluate', { expression: `(() => { const r = document.querySelector('[data-khepri-root]'); r.style.display = 'none'; void r.offsetHeight; r.style.display = ''; void r.offsetHeight; })()` }, s);
  }
  const toggles = { isolate: ['isolation', 'isolate'], contain: ['contain', 'strict'], willchange: ['will-change', 'transform'], filter: ['filter', 'opacity(1)'] };
  if (toggles[fix]) {
    const [prop, val] = toggles[fix];
    await call('Runtime.evaluate', { expression: `(() => { const r = document.querySelector('[data-khepri-root]'); r.style.setProperty('${prop}', '${val}'); void r.offsetHeight; r.style.removeProperty('${prop}'); void r.offsetHeight; })()` }, s);
  }
  if (fix.startsWith('html-') && fix !== 'html-display') {
    const [prop, val] = { 'html-willchange': ['will-change', 'transform'], 'html-filter': ['filter', 'opacity(1)'], 'html-contain': ['contain', 'paint'] }[fix];
    await call('Runtime.evaluate', { expression: `(() => { const r = document.documentElement; r.style.setProperty('${prop}', '${val}'); void r.offsetHeight; r.style.removeProperty('${prop}'); void r.offsetHeight; })()` }, s);
  }
  if (fix === 'html-display') {
    await call('Runtime.evaluate', { expression: `(() => { const r = document.documentElement; r.style.display = 'none'; void r.offsetHeight; r.style.removeProperty('display'); void r.offsetHeight; })()` }, s);
  }
  const shot = await call('Page.captureScreenshot', { format: 'png' }, s);
  await new Promise(r => setTimeout(r, 300));
  const lt = events.filter(e => e.method === 'LayerTree.layerTreeDidChange' && e.sessionId === s).pop();
  const layers = (lt?.params.layers ?? []).filter(l => l.drawsContent).map(l => `${l.width}x${l.height}@${Math.round(l.offsetX)},${Math.round(l.offsetY)}`);
  return { hash: createHash('sha256').update(shot.data).digest('hex').slice(0, 12), layers };
}
for (const fix of ['html-willchange', 'html-filter', 'html-contain']) {
  const a = await tab(Array.from({ length: 150 }, (_, i) => i), fix);
  const d = await tab([149], fix);
  console.log(fix.padEnd(9), a.hash, d.hash, a.hash === d.hash ? 'IDENTICAL' : 'differ');
}
proc.kill(); srv.close(); process.exit(0);
