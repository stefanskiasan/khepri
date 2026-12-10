/// <reference lib="dom" />
/**
 * Khepri Studio UI (runs on the studio origin; the composition runs in the
 * player's iframe on the separate preview origin).
 */

import '@khepri-video/player';
import type { KhepriPlayer } from '@khepri-video/player';

const { preview, events, entry } = document.body.dataset as { preview: string; events: string; entry: string };

document.head.insertAdjacentHTML(
  'beforeend',
  `<style>
  :root { color-scheme: dark; --bg: #0f1117; --panel: #171a23; --line: #262b38; --text: #e8e9ee; --muted: #8b90a0; --accent: #ffb000; --bad: #ff6b6b; }
  * { box-sizing: border-box; }
  body { margin: 0; height: 100vh; display: grid; grid-template-rows: auto 1fr; grid-template-columns: 1fr 340px; background: var(--bg); color: var(--text); font: 13px/1.45 system-ui, sans-serif; }
  header { grid-column: 1 / -1; display: flex; align-items: center; gap: 12px; padding: 10px 16px; border-bottom: 1px solid var(--line); }
  header b { font-size: 15px; } header .entry { color: var(--muted); font-family: ui-monospace, monospace; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .status { margin-left: auto; font-size: 12px; color: var(--muted); } .status.bad { color: var(--bad); }
  main { padding: 16px; min-height: 0; display: grid; grid-template-rows: 1fr auto; gap: 10px; }
  khepri-player { width: 100%; height: 100%; min-height: 200px; border-radius: 10px; }
  .meta { color: var(--muted); font-variant-numeric: tabular-nums; display: flex; gap: 16px; flex-wrap: wrap; }
  aside { border-left: 1px solid var(--line); background: var(--panel); padding: 16px; display: flex; flex-direction: column; gap: 10px; min-height: 0; }
  aside h2 { margin: 0; font-size: 12px; text-transform: uppercase; letter-spacing: .08em; color: var(--muted); }
  textarea { flex: 1; min-height: 160px; resize: none; background: var(--bg); color: var(--text); border: 1px solid var(--line); border-radius: 8px; padding: 10px; font: 12px/1.5 ui-monospace, monospace; }
  button { background: var(--accent); color: #1a1205; border: 0; border-radius: 8px; padding: 8px 12px; font-weight: 600; cursor: pointer; }
  .hint { color: var(--muted); font-size: 12px; } .err { color: var(--bad); white-space: pre-wrap; font: 12px/1.4 ui-monospace, monospace; }
  kbd { border: 1px solid var(--line); border-radius: 4px; padding: 0 4px; font-size: 11px; }
  </style>`,
);

document.body.insertAdjacentHTML(
  'beforeend',
  `<header><b>𓆣 Khepri Studio</b><span class="entry"></span><span class="status">connecting…</span></header>
   <main><khepri-player controls></khepri-player><div class="meta"></div></main>
   <aside><h2>Props (JSON)</h2><textarea spellcheck="false" placeholder="{ }"></textarea>
     <button>Apply props</button><div class="err"></div>
     <p class="hint"><kbd>Space</kbd> play/pause · <kbd>←</kbd>/<kbd>→</kbd> frame · <kbd>Shift</kbd>+arrows ±10<br>
     Preview uses the engine's clock: what you see is what renders.</p></aside>`,
);

const player = document.querySelector('khepri-player') as KhepriPlayer;
const status = document.querySelector('.status') as HTMLElement;
const metaEl = document.querySelector('.meta') as HTMLElement;
const textarea = document.querySelector('textarea') as HTMLTextAreaElement;
const errEl = document.querySelector('.err') as HTMLElement;
(document.querySelector('.entry') as HTMLElement).textContent = entry;

let props: string | null = null;
let resumeFrame = 0;
let version = 0;

function load() {
  resumeFrame = player.currentFrame;
  errEl.textContent = '';
  if (props) player.setAttribute('props', props);
  else player.removeAttribute('props');
  player.setAttribute('src', `${preview}?v=${version}`);
}

player.addEventListener('ready', (e) => {
  const m = (e as CustomEvent).detail as { id: string; fps: [number, number]; durationInFrames: number; width: number; height: number };
  const fps = m.fps[1] === 1 ? `${m.fps[0]}` : `${m.fps[0]}/${m.fps[1]}`;
  metaEl.innerHTML = '';
  for (const t of [m.id, `${m.width}×${m.height}`, `${fps} fps`, `${m.durationInFrames} frames`, `${(m.durationInFrames * m.fps[1] / m.fps[0]).toFixed(2)} s`]) {
    const s = document.createElement('span');
    s.textContent = t;
    metaEl.append(s);
  }
  status.textContent = `ready · build ${version}`;
  status.classList.remove('bad');
  void player.seek(Math.min(resumeFrame, m.durationInFrames - 1));
});
player.addEventListener('khepri-error', (e) => {
  errEl.textContent = String((e as CustomEvent).detail);
  status.textContent = 'composition error';
  status.classList.add('bad');
});

document.querySelector('aside button')!.addEventListener('click', () => {
  const raw = textarea.value.trim();
  if (raw === '') props = null;
  else {
    try {
      props = JSON.stringify(JSON.parse(raw));
    } catch (e) {
      errEl.textContent = `Invalid JSON: ${(e as Error).message}`;
      return;
    }
  }
  load();
});

addEventListener('keydown', (e) => {
  if (e.target === textarea) return;
  if (e.code === 'Space') {
    e.preventDefault();
    void (player.playing ? player.pause() : player.play());
  } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    e.preventDefault();
    player.pause();
    const step = (e.shiftKey ? 10 : 1) * (e.key === 'ArrowRight' ? 1 : -1);
    void player.seek(player.currentFrame + step);
  }
});

const es = new EventSource(events);
es.addEventListener('reload', (e) => {
  version = Number((e as MessageEvent).data);
  status.textContent = `reloading · build ${version}`;
  status.classList.remove('bad');
  load();
});
es.addEventListener('build-error', (e) => {
  errEl.textContent = JSON.parse((e as MessageEvent).data) as string;
  status.textContent = 'build failed';
  status.classList.add('bad');
});
es.onerror = () => {
  status.textContent = 'studio server stopped';
  status.classList.add('bad');
};
