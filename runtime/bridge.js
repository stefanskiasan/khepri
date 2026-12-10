// Khepri player bridge — runs inside a composition page that is embedded by
// <khepri-player> (or the studio). It answers postMessage requests from the
// parent window only, and drives frames through the same virtual clock the
// engine uses, so preview pixels match rendered pixels.
//
// Protocol (all messages carry `khepri: 1` and a request `id`):
//   → { type: 'init' }            ← { type: 'meta', meta, audio }
//   → { type: 'seek', frame }     ← { type: 'done', frame }
//   ← { type: 'error', message }  (for any failed request, or page errors)
(() => {
  'use strict';
  if (window.__khepriBridge) return;
  window.__khepriBridge = true;
  const parentWin = window.parent;
  if (!parentWin || parentWin === window) return; // not embedded

  const send = (msg) => parentWin.postMessage({ khepri: 1, ...msg }, '*');
  const describe = (e) => (e && (e.stack || e.message)) || String(e);
  addEventListener('error', (e) => send({ type: 'error', message: describe(e.error || e.message) }));
  addEventListener('unhandledrejection', (e) => send({ type: 'error', message: describe(e.reason) }));

  let started = false;
  const waitForPage = async () => {
    for (let i = 0; !window.__khepri; i++) {
      if (i > 3000) throw new Error('the page never registered window.__khepri — does the bundle call mount()?');
      await new Promise((r) => window.__khepriClock.native.setTimeout(r, 10));
    }
    await window.__khepri.ready;
    if (!started) {
      await window.__khepriClock.start();
      started = true;
    }
    return window.__khepri;
  };

  let queue = Promise.resolve();
  addEventListener('message', (event) => {
    if (event.source !== parentWin) return; // only our embedder may drive us
    const m = event.data;
    if (!m || m.khepri !== 1 || typeof m.type !== 'string') return;
    // Serialize requests: frames must be drawn one after another.
    queue = queue.then(async () => {
      try {
        const page = await waitForPage();
        if (m.type === 'init') {
          send({ id: m.id, type: 'meta', meta: page.meta, audio: page.audio ?? [] });
        } else if (m.type === 'seek') {
          const frame = Math.max(0, Math.min(page.meta.durationInFrames - 1, Math.floor(Number(m.frame) || 0)));
          const [num, den] = page.meta.fps;
          await window.__khepriClock.frame((frame * 1000 * den) / num, frame);
          send({ id: m.id, type: 'done', frame, audio: page.audio ?? [] });
        }
      } catch (e) {
        send({ id: m.id, type: 'error', message: describe(e) });
      }
    });
  });
  send({ type: 'hello' });
})();
