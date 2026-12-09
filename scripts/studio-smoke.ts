/**
 * Studio smoke test: starts the studio for an entry, opens it in the pinned
 * chrome-headless-shell, waits for the player, seeks and takes a screenshot.
 * Dev-only (uses a local debugging port).
 *   node scripts/studio-smoke.ts <entry> <out.png> [frame]
 */
import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bundleAny, engineBinary } from '../packages/cli/src/bundle.ts';
import { startStudio } from '../packages/cli/src/studio.ts';

const [entry, out, frameArg] = process.argv.slice(2);
if (!entry || !out) throw new Error('usage: studio-smoke.ts <entry> <out.png> [frame]');
const studio = await startStudio({ entry, bundle: (e, o) => bundleAny(e, o, true), engine: engineBinary(), log: console.error });
const chrome = execFileSync(engineBinary(), ['browser', 'path']).toString().trim();
const proc = spawn(chrome, ['--remote-debugging-port=0', `--user-data-dir=${mkdtempSync(join(tmpdir(), 'khepri-smoke-'))}`, '--hide-scrollbars', '--window-size=1400,820', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const wsUrl = await new Promise<string>((res) => { let b = ''; proc.stderr!.on('data', (d) => { b += d; const m = b.match(/ws:\/\/\S+/); if (m) res(m[0]); }); });
const ws = new WebSocket(wsUrl); await new Promise((r) => (ws.onopen = r));
let id = 0; const pend = new Map<number, (x: any) => void>(); const logs: string[] = [];
ws.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) { pend.get(x.id)!(x); pend.delete(x.id); } else if (x.method === 'Runtime.consoleAPICalled' || x.method === 'Runtime.exceptionThrown') logs.push(JSON.stringify(x.params).slice(0, 300)); };
const call = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params, sessionId })); }).then((x) => { if (x.error) throw new Error(`${method}: ${x.error.message}`); return x.result; });
const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
const { sessionId: s } = await call('Target.attachToTarget', { targetId, flatten: true });
await call('Runtime.enable', {}, s);
await call('Emulation.setDeviceMetricsOverride', { width: 1400, height: 820, deviceScaleFactor: 1, mobile: false }, s);
await call('Page.navigate', { url: studio.url }, s);
const evaluate = async (expression: string) => { const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, s); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 500)); return r.result.value; };
const meta = await evaluate(`new Promise((ok, fail) => { const t0 = Date.now(); (function w() { const p = document.querySelector('khepri-player'); if (p && p.meta) return ok(p.meta); if (Date.now() - t0 > 20000) return fail(new Error('player never became ready')); setTimeout(w, 50); })(); })`);
const frame = Number(frameArg ?? 60);
await evaluate(`document.querySelector('khepri-player').seek(${frame}).then(() => new Promise(r => setTimeout(r, 300)))`);
const current = await evaluate(`document.querySelector('khepri-player').currentFrame`);
const shot = await call('Page.captureScreenshot', { format: 'png' }, s);
writeFileSync(out, Buffer.from(shot.data, 'base64'));
console.log(JSON.stringify({ meta, current, logs: logs.slice(0, 5) }));
proc.kill(); await studio.close(); process.exit(current === frame ? 0 : 1);
