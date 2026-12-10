// Khepri virtual clock — injected by the engine before any page script runs
// (Page.addScriptToEvaluateOnNewDocument), and before any script of every
// dedicated Web Worker the page starts (CDP instrumentation breakpoint).
// Makes every frame a function of film time only:
//   - Date, performance.now          → film time (fixed epoch 2000-01-01Z)
//   - setTimeout/setInterval, rAF    → virtual queues advanced by the engine
//   - Math.random, crypto.getRandomValues/randomUUID → seeded, reseeded per frame
//   - CSS animations/transitions & Web Animations → paused, set to film time
//   - paint state                    → reset each frame (history-independent pixels)
//   - Web Workers (engine only)      → same clock, advanced in lockstep; worker
//     messages are delivered in a deterministic order and every frame waits
//     until page and workers are quiet (see "workers" below)
// Before `start()` (during setup) timers run on real time so loading code can
// finish; timers still pending at `start()` are a determinism violation.
(() => {
  'use strict';
  const G = globalThis;
  if (G.__khepriClock) return;
  const CONFIG = __KHEPRI_CONFIG__;
  const EPOCH = 946684800000;
  const IN_WORKER = typeof WorkerGlobalScope !== 'undefined' && G instanceof WorkerGlobalScope;
  if (IN_WORKER && !(typeof DedicatedWorkerGlobalScope !== 'undefined' && G instanceof DedicatedWorkerGlobalScope)) return;
  // Worker coordination needs the engine (it injects this clock into workers);
  // the player/studio preview runs workers unmodified.
  const WORKERS = IN_WORKER || CONFIG.workers === true;

  const N = {
    Date: G.Date,
    setTimeout: G.setTimeout.bind(G),
    clearTimeout: G.clearTimeout.bind(G),
    setInterval: G.setInterval.bind(G),
    clearInterval: G.clearInterval.bind(G),
    requestAnimationFrame: G.requestAnimationFrame ? G.requestAnimationFrame.bind(G) : null,
    cancelAnimationFrame: G.cancelAnimationFrame ? G.cancelAnimationFrame.bind(G) : null,
    getRandomValues: crypto.getRandomValues.bind(crypto),
    performanceNow: performance.now.bind(performance),
  };

  let now = 0; // film time in ms
  let started = false;

  // ---- seeded randomness -------------------------------------------------
  const hash = (s) => {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h;
  };
  const mulberry = (a) => () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  // Workers get their own streams: `worker:<n>:…`, n = creation order in the page.
  let scope = IN_WORKER ? `worker:${G.location.href}:` : '';
  let rng = mulberry(hash(`${CONFIG.seed}:${scope}setup`));
  const reseed = (tag) => {
    rng = mulberry(hash(`${CONFIG.seed}:${scope}${tag}`));
  };
  Math.random = function random() {
    return rng();
  };
  crypto.getRandomValues = function getRandomValues(array) {
    if (!ArrayBuffer.isView(array) || array instanceof Float32Array || array instanceof Float64Array) {
      return N.getRandomValues(array); // let the browser throw its TypeError
    }
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (rng() * 256) | 0;
    return array;
  };
  crypto.randomUUID = function randomUUID() {
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  };

  // ---- time --------------------------------------------------------------
  function KhepriDate(...args) {
    if (!new.target) return new N.Date(EPOCH + now).toString();
    return args.length === 0 ? new N.Date(EPOCH + now) : new N.Date(...args);
  }
  KhepriDate.prototype = N.Date.prototype;
  KhepriDate.now = () => EPOCH + Math.floor(now);
  KhepriDate.parse = N.Date.parse;
  KhepriDate.UTC = N.Date.UTC;
  G.Date = KhepriDate;
  performance.now = function now_() {
    return now;
  };

  // ---- timers ------------------------------------------------------------
  const nativePending = new Set();
  const timers = new Map();
  let nextId = 1_000_000_000;
  const toFn = (fn) => {
    if (typeof fn !== 'function') throw new TypeError('Khepri: string timer handlers are not allowed');
    return fn;
  };

  const makeTimer = (repeat) =>
    function (fn, ms = 0, ...args) {
      const f = toFn(fn);
      const delay = Math.max(0, Number(ms) || 0);
      if (!started) {
        const id = (repeat ? N.setInterval : N.setTimeout)(
          () => {
            if (!repeat) nativePending.delete(id);
            f(...args);
          },
          delay,
        );
        nativePending.add(id);
        return id;
      }
      const id = nextId++;
      timers.set(id, { at: now + delay, every: repeat ? Math.max(1, delay) : 0, f, args, seq: id });
      if (IN_WORKER && delay === 0) drainSoon();
      return id;
    };
  const clear = (id) => {
    if (timers.delete(id)) return;
    if (nativePending.delete(id)) {
      N.clearTimeout(id);
      N.clearInterval(id);
    }
  };
  G.setTimeout = makeTimer(false);
  G.setInterval = makeTimer(true);
  G.clearTimeout = clear;
  G.clearInterval = clear;

  let rafQueue = [];
  let rafId = 1;
  if (N.requestAnimationFrame) {
    G.requestAnimationFrame = function requestAnimationFrame(cb) {
      // Workers have no layout to wait for: their rAF is always virtual (it
      // first runs with frame 0), so no real-time callback can leak in.
      if (!started && !IN_WORKER) return N.requestAnimationFrame(cb);
      const id = rafId++;
      rafQueue.push({ id, cb: toFn(cb) });
      return id;
    };
    G.cancelAnimationFrame = function cancelAnimationFrame(id) {
      const before = rafQueue.length;
      rafQueue = rafQueue.filter((r) => r.id !== id);
      if (rafQueue.length === before) N.cancelAnimationFrame(id);
    };
  }
  const runRaf = () => {
    const queue = rafQueue;
    rafQueue = [];
    for (const r of queue) r.cb(now);
  };

  const MAX_TIMER_RUNS = 100_000;
  /** Runs every virtual timer due at or before `target`; returns how many ran. */
  const runTimers = (target) => {
    let runs = 0;
    for (;;) {
      let next = null;
      for (const t of timers.values()) {
        if (t.at <= target && (!next || t.at < next.at || (t.at === next.at && t.seq < next.seq))) next = t;
      }
      if (!next) break;
      if (++runs > MAX_TIMER_RUNS) throw new Error('Khepri: timer storm (more than 100000 timer callbacks in one frame)');
      now = Math.max(now, next.at);
      if (next.every) next.at += next.every;
      else timers.delete(next.seq);
      next.f(...next.args);
    }
    now = Math.max(now, target);
    return runs;
  };
  const advance = (target) => {
    if (target < now) {
      // Seeking backwards: timers cannot un-fire. Pure compositions don't care;
      // `khepri verify` exposes the ones that do.
      now = target;
      return;
    }
    runTimers(target);
  };

  const describe = (e) => (e && (e.stack || e.message)) || String(e);

  // In a worker, a timer due at the current film time (setTimeout(f, 0)) runs
  // as soon as the worker is free, like a real one. It always runs before the
  // next message is handled (see onMessage), so the order stays fixed.
  let drainScheduled = false;
  let onTimerError = () => {};
  function drainSoon() {
    if (drainScheduled) return;
    drainScheduled = true;
    nextTask().then(() => {
      drainScheduled = false;
      try {
        runTimers(now);
      } catch (e) {
        onTimerError(e);
        throw e;
      }
    });
  }

  // ---- workers -------------------------------------------------------------
  // Page and workers only talk through `worker.postMessage` / `postMessage`
  // (one FIFO channel per worker). The page side
  //   - holds every message a worker sends and delivers it only when *all*
  //     workers are idle, sorted by worker (creation order) — so arrival races
  //     between workers can never change what the page sees;
  //   - settles each frame: probe every worker (FIFO, so a reply proves all
  //     earlier messages were handled), run virtual timers due now, wait for
  //     tracked async work, deliver held messages, repeat until two rounds in a
  //     row see no traffic, no due timers and nothing pending; bounded, with a
  //     precise error.
  // Patterns that cannot be made deterministic fail loudly: workers created
  // while rendering, nested workers, MessagePorts or BroadcastChannels between
  // contexts, SharedWorker/ServiceWorker.
  const CTL = '__khepriWorkerControl';
  const WRAP = '__khepriWorkerMessage';
  const isCtl = (d) => d !== null && typeof d === 'object' && Object.prototype.hasOwnProperty.call(d, CTL);
  const transferList = (args) => {
    const t = args[1];
    if (Array.isArray(t)) return t;
    if (t && typeof t === 'object' && t.transfer && typeof t.transfer[Symbol.iterator] === 'function') return [...t.transfer];
    return [];
  };
  const noPorts = (list) => {
    if (list.some((x) => x instanceof MessagePort)) {
      throw new Error(
        'Khepri determinism: MessagePorts cannot be sent between the page and workers — messages on separate ' +
          'channels arrive in a timing-dependent order. Use worker.postMessage / postMessage instead.',
      );
    }
  };

  // Async work the settle step waits for. Other async APIs (dynamic import(),
  // IndexedDB, …) are not tracked: finish them during setup.
  let pendingOps = 0;
  const track = (obj, name) => {
    const f = obj && obj[name];
    if (typeof f !== 'function') return;
    obj[name] = function (...args) {
      const p = f.apply(this, args);
      if (!p || typeof p.then !== 'function') return p;
      pendingOps++;
      return p.finally(() => {
        pendingOps--;
      });
    };
  };
  // Context-local MessageChannels (e.g. React's scheduler) count as pending work.
  let portSent = 0;
  let portReceived = 0;
  const NMessageChannel = G.MessageChannel;
  const nativePortPost = MessagePort.prototype.postMessage;
  const watchedPorts = new WeakSet();

  // A private channel to yield one task (delivering each held message in its
  // own task, like the browser would).
  const yielder = new NMessageChannel();
  let yieldQueue = [];
  yielder.port1.onmessage = () => {
    const q = yieldQueue;
    yieldQueue = [];
    for (const r of q) r();
  };
  const nextTask = () =>
    new Promise((resolve) => {
      yieldQueue.push(resolve);
      nativePortPost.call(yielder.port2, 0);
    });
  const sleep = (ms) => new Promise((resolve) => N.setTimeout(resolve, ms));

  if (WORKERS) {
    for (const [obj, names] of [
      [G, ['fetch', 'createImageBitmap']],
      [G.WebAssembly, ['compile', 'instantiate', 'compileStreaming', 'instantiateStreaming']],
      [G.Blob && Blob.prototype, ['arrayBuffer', 'text', 'bytes']],
      [G.Response && Response.prototype, ['arrayBuffer', 'blob', 'bytes', 'formData', 'json', 'text']],
      [G.OffscreenCanvas && OffscreenCanvas.prototype, ['convertToBlob']],
      [G.FontFace && FontFace.prototype, ['load']],
      [G.FontFaceSet && FontFaceSet.prototype, ['load']],
      [G.HTMLImageElement && HTMLImageElement.prototype, ['decode']],
      [G.SubtleCrypto && SubtleCrypto.prototype, ['digest', 'encrypt', 'decrypt', 'sign', 'verify', 'importKey', 'exportKey', 'deriveBits', 'deriveKey']],
      [G.Scheduler && Scheduler.prototype, ['postTask', 'yield']],
    ]) {
      for (const name of names) track(obj, name);
    }

    const onPortMessage = () => {
      portReceived++;
    };
    G.MessageChannel = function MessageChannel() {
      if (!new.target) throw new TypeError("Failed to construct 'MessageChannel': Please use the 'new' operator");
      const c = Reflect.construct(NMessageChannel, [], new.target);
      for (const p of [c.port1, c.port2]) {
        watchedPorts.add(p);
        p.addEventListener('message', onPortMessage, true);
        p.addEventListener('messageerror', onPortMessage, true);
      }
      return c;
    };
    G.MessageChannel.prototype = NMessageChannel.prototype;
    MessagePort.prototype.postMessage = function postMessage(...args) {
      if (watchedPorts.has(this)) portSent++;
      return nativePortPost.apply(this, args);
    };
    if (G.BroadcastChannel) {
      const NBroadcastChannel = G.BroadcastChannel;
      G.BroadcastChannel = function BroadcastChannel(...args) {
        if (IN_WORKER) {
          throw new Error(
            'Khepri determinism: BroadcastChannel is not supported in workers (its delivery order is ' +
              'timing-dependent and it reaches other pages of the render). Use postMessage.',
          );
        }
        return Reflect.construct(NBroadcastChannel, args, new.target || NBroadcastChannel);
      };
      G.BroadcastChannel.prototype = NBroadcastChannel.prototype;
    }
  }

  // ---- worker side ----------------------------------------------------------
  const workerSide = () => {
    // [Global] interfaces keep their operations on the global object itself.
    const nativePost = G.postMessage;
    const nativeClose = G.close;
    const reply = (msg, transfer = []) => nativePost.call(G, { [CTL]: msg }, transfer);
    let id = -1;
    let sent = 0;
    let received = 0;
    let error = null;
    let closed = false;
    const canvases = []; // OffscreenCanvases linked to page canvases: { id, canvas }
    const fail = (e) => {
      if (!error) error = typeof e === 'string' ? e : describe(e);
    };
    onTimerError = fail;

    G.postMessage = function postMessage(...args) {
      noPorts(transferList(args));
      if (closed) return undefined;
      sent++;
      return nativePost.apply(this, args);
    };
    G.close = function close() {
      if (!closed) {
        closed = true;
        timers.clear();
        reply({ k: 'closed', sent, received });
      }
      return nativeClose.call(this);
    };
    if (G.Worker) {
      G.Worker = function Worker() {
        throw new Error(
          'Khepri determinism: workers cannot start workers (nested workers are not supported). ' +
            'Create all workers in the page during setup.',
        );
      };
    }

    const control = (c) => {
      switch (c.k) {
        case 'init':
          // The setup stream stays as is (top-level code may still be running
          // async work); per-frame streams use the id.
          id = c.id;
          scope = `worker:${id}:`;
          return;
        case 'start':
          if (nativePending.size > 0) {
            fail(
              `Khepri determinism: ${nativePending.size} timer(s) created during the worker's setup are still ` +
                'pending and would keep running on wall-clock time. Clear them, or start them per frame.',
            );
            return;
          }
          started = true;
          now = 0;
          reseed('start');
          return;
        case 'frame':
          if (!started) return;
          try {
            advance(c.ms);
            reseed(c.sub ? `frame:${c.frame}:${c.sub}` : `frame:${c.frame}`);
            runRaf();
          } catch (e) {
            fail(e);
            throw e;
          }
          return;
        case 'probe': {
          let ran = 0;
          let thrown = null;
          try {
            if (started) ran = runTimers(now);
          } catch (e) {
            fail(e);
            thrown = e;
          }
          reply({ k: 'probe', seq: c.seq, sent, received, ran, pending: pendingOps + Math.max(0, portSent - portReceived), error });
          if (thrown) throw thrown;
          return;
        }
        case 'present':
          Promise.all(
            canvases.map(async ({ id: link, canvas }) => {
              if (!canvas.width || !canvas.height) return null;
              return { id: link, bitmap: await createImageBitmap(canvas) };
            }),
          ).then(
            (frames) => {
              const list = frames.filter(Boolean);
              reply({ k: 'present', seq: c.seq, frames: list }, list.map((f) => f.bitmap));
            },
            (e) => reply({ k: 'present', seq: c.seq, frames: [], error: describe(e) }),
          );
          return;
        case 'close':
          closed = true;
          timers.clear();
          reply({ k: 'closed', seq: c.seq, sent, received });
          nativeClose.call(G);
          return;
        default:
      }
    };

    const onMessage = (e) => {
      const d = e.data;
      if (isCtl(d)) {
        e.stopImmediatePropagation();
        control(d[CTL]);
        return;
      }
      received++;
      if (d !== null && typeof d === 'object' && Object.prototype.hasOwnProperty.call(d, WRAP)) {
        const w = d[WRAP];
        w.canvases.forEach((canvas, i) => canvases.push({ id: w.ids[i], canvas }));
        Object.defineProperty(e, 'data', { value: w.data, configurable: true, enumerable: true });
      }
      // Timers due now always run before the next message, never in between.
      try {
        if (started) runTimers(now);
      } catch (err) {
        fail(err);
        throw err;
      }
    };
    G.addEventListener('message', onMessage, true);
    G.addEventListener('messageerror', onMessage, true);
  };

  // ---- page side -------------------------------------------------------------
  const records = []; // every worker, in creation order
  let held = []; // worker messages waiting for deterministic delivery
  const synthetic = new WeakSet();
  const links = new WeakMap(); // OffscreenCanvas → { id, canvas, ctx, owner }
  const pageLinks = [];
  let ctlSeq = 0;
  let lock = Promise.resolve();
  let kicked = false;
  const exclusive = (fn) => {
    const run = lock.then(fn);
    lock = run.catch(() => {});
    return run;
  };
  const MAX_ROUNDS = 10_000;
  const SETTLE_MS = 12_000;
  const activeWorkers = () => records.filter((r) => r.state === 'live' || r.state === 'closing');
  let nativeWorkerPost = null;

  const control = (rec, msg, transfer = []) => {
    const seq = ++ctlSeq;
    return new Promise((resolve, reject) => {
      rec.waiting.set(seq, { resolve, reject });
      nativeWorkerPost.call(rec.worker, { [CTL]: { ...msg, seq } }, transfer);
    });
  };
  const notify = (rec, msg) => nativeWorkerPost.call(rec.worker, { [CTL]: msg });
  const label = (rec) => `worker #${rec.id} (${rec.url})`;
  const failRecord = (rec, message) => {
    rec.state = 'dead';
    rec.error = message;
    for (const w of rec.waiting.values()) w.reject(new Error(message));
    rec.waiting.clear();
  };

  /** One probe of every live worker. */
  const round = async (deadline) => {
    const ran = started ? runTimers(now) : 0;
    const live = records.filter((r) => r.state === 'live');
    const answered = new Set();
    const replies = await new Promise((resolve, reject) => {
      const timer = N.setTimeout(() => {
        const silent = live.filter((rec) => !answered.has(rec)).map(label);
        reject(new Error(`Khepri determinism: ${silent.join(', ')} did not answer (busy in a long synchronous task or stuck)`));
      }, Math.max(1, deadline - N.performanceNow()));
      Promise.all(
        live.map((rec) =>
          control(rec, { k: 'probe' }).then((r) => {
            answered.add(rec);
            return r;
          }),
        ),
      ).then(
        (v) => {
          N.clearTimeout(timer);
          resolve(v);
        },
        (e) => {
          N.clearTimeout(timer);
          reject(e);
        },
      );
    });
    let idle = ran === 0 && pendingOps === 0 && portSent <= portReceived;
    let balanced = true;
    let pending = pendingOps;
    const parts = [];
    const busy = [];
    if (ran) busy.push(`${ran} page timer(s) ran`);
    if (pendingOps) busy.push(`${pendingOps} async operation(s) pending in the page`);
    if (portSent > portReceived) busy.push(`${portSent - portReceived} MessageChannel message(s) in the page not received (is the port started?)`);
    for (const rec of records) {
      if (rec.state === 'closing') {
        idle = false;
        busy.push(`${label(rec)}: closing`);
      }
    }
    live.forEach((rec, i) => {
      const r = replies[i];
      if (r.k === 'closed') return; // closed itself meanwhile
      if (r.error) throw new Error(`${label(rec)}: ${r.error}`);
      if (r.ran || r.pending) {
        idle = false;
        pending += r.pending;
        if (r.ran) busy.push(`${label(rec)}: ${r.ran} timer(s) ran`);
        if (r.pending) busy.push(`${label(rec)}: ${r.pending} async operation(s) pending`);
      }
      if (rec.sent !== r.received || r.sent !== rec.received) {
        balanced = false;
        busy.push(`${label(rec)}: messages in flight`);
      }
      parts.push(`${rec.id}:${rec.sent}/${r.received}/${r.sent}/${rec.received}`);
    });
    return { idle, balanced, snapshot: parts.join(','), busy, pending };
  };

  const deliver = async () => {
    const batch = held;
    held = [];
    batch.sort((a, b) => a.rec.id - b.rec.id); // stable: per-worker order is kept
    for (const m of batch) {
      if (m.rec.state !== 'live') continue; // terminated meanwhile: dropped
      const event = new MessageEvent(m.type, { data: m.data });
      synthetic.add(event);
      m.rec.worker.dispatchEvent(event);
      await nextTask();
    }
  };

  /**
   * Runs probe rounds until everything is quiet (`full`) or until held
   * messages are delivered (background delivery while a frame renders).
   */
  const drive = async (full, what) => {
    const deadline = N.performanceNow() + SETTLE_MS;
    let previous = null;
    let last = null;
    for (let n = 1; n <= MAX_ROUNDS; n++) {
      if (!full && held.length === 0 && n > 1) return;
      const r = await round(deadline);
      last = r;
      if (r.idle && r.balanced) {
        if (held.length) {
          await deliver();
          previous = null;
          continue;
        }
        if (!full || previous === r.snapshot) return;
        previous = r.snapshot;
      } else {
        previous = null;
      }
      if (N.performanceNow() > deadline) break;
      if (r.pending || !r.balanced) await sleep(n < 20 ? 0 : 2);
    }
    throw new Error(
      `Khepri determinism: page and workers did not settle ${what} ` +
        `(${last ? last.busy.join('; ') || 'still changing' : 'no answer'}). ` +
        'Every frame waits until worker messages, due timers and tracked async work are done; ' +
        'endless message ping-pong or work that never finishes cannot be captured reproducibly.',
    );
  };
  const kick = () => {
    if (kicked) return;
    kicked = true;
    exclusive(async () => {
      kicked = false;
      await drive(false, 'while delivering worker messages');
    }).catch((e) => {
      N.setTimeout(() => {
        throw e;
      }, 0);
    });
  };
  const settle = (what) => exclusive(() => drive(true, what));

  const present = () => exclusive(async () => {
    for (const rec of activeWorkers()) {
      if (!rec.links) continue;
      const r = await control(rec, { k: 'present' });
      if (r.error) throw new Error(`${label(rec)}: cannot read its OffscreenCanvas: ${r.error}`);
      for (const f of r.frames) paint(rec.linkIds.get(f.id), f.bitmap);
    }
    for (const link of pageLinks) {
      if (link.owner || !link.offscreen.width || !link.offscreen.height) continue;
      paint(link, await createImageBitmap(link.offscreen));
    }
  });
  const paint = (link, bitmap) => {
    if (!link) return;
    const c = link.canvas;
    if (c.width !== bitmap.width) c.width = bitmap.width;
    if (c.height !== bitmap.height) c.height = bitmap.height;
    link.ctx.transferFromImageBitmap(bitmap);
  };

  const pageSide = () => {
    const NWorker = G.Worker;
    nativeWorkerPost = NWorker.prototype.postMessage;
    const nativeTerminate = NWorker.prototype.terminate;
    const byWorker = new WeakMap();

    const onWorkerMessage = (rec, e) => {
      if (synthetic.has(e)) return;
      e.stopImmediatePropagation();
      const d = e.data;
      if (isCtl(d)) {
        const c = d[CTL];
        const w = rec.waiting.get(c.seq);
        if (w) {
          rec.waiting.delete(c.seq);
          w.resolve(c);
        }
        if (c.k === 'closed') {
          // Closed (terminate() or close() inside): nothing it was asked
          // afterwards will be answered.
          rec.state = 'closed';
          nativeTerminate.call(rec.worker);
          for (const other of rec.waiting.values()) other.resolve(c);
          rec.waiting.clear();
        }
        return;
      }
      rec.received++;
      if (rec.state !== 'live') return; // terminated: dropped
      held.push({ rec, type: e.type, data: d });
      kick();
    };

    G.Worker = function Worker(url, options) {
      if (!new.target) throw new TypeError("Failed to construct 'Worker': Please use the 'new' operator");
      if (started) {
        throw new Error(
          'Khepri determinism: create Web Workers during setup, not while rendering frames — a worker started ' +
            'mid-render would run its first code outside film time.',
        );
      }
      const worker = Reflect.construct(NWorker, [url, options], new.target);
      let href = String(url);
      try {
        href = new URL(href, G.location.href).href;
      } catch {}
      const rec = { worker, id: records.length, url: href, state: 'live', sent: 0, received: 0, waiting: new Map(), links: 0, linkIds: new Map(), error: null };
      records.push(rec);
      byWorker.set(worker, rec);
      worker.addEventListener('message', (e) => onWorkerMessage(rec, e), true);
      worker.addEventListener('messageerror', (e) => onWorkerMessage(rec, e), true);
      worker.addEventListener(
        'error',
        (e) => {
          if (typeof ErrorEvent !== 'undefined' && e instanceof ErrorEvent) return; // reported by the engine
          const message = `Khepri: ${label(rec)} failed to load (is the script inside the bundle?)`;
          failRecord(rec, message);
          N.setTimeout(() => {
            throw new Error(message);
          }, 0);
        },
        true,
      );
      notify(rec, { k: 'init', id: rec.id });
      return worker;
    };
    G.Worker.prototype = NWorker.prototype;
    // Don't hand the native constructor back through Worker.prototype.constructor
    // (it would bypass the setup-only rule above).
    Object.defineProperty(NWorker.prototype, 'constructor', { value: G.Worker, writable: true, configurable: true, enumerable: false });

    NWorker.prototype.postMessage = function postMessage(...args) {
      const rec = byWorker.get(this);
      if (!rec) return nativeWorkerPost.apply(this, args);
      const list = transferList(args);
      noPorts(list);
      if (rec.state !== 'live') return undefined; // like a terminated worker
      const offscreen = list.filter((t) => links.has(t));
      rec.sent++;
      if (!offscreen.length) return nativeWorkerPost.apply(this, args);
      const ids = offscreen.map((oc) => {
        const link = links.get(oc);
        if (link.owner) throw new DOMException('An OffscreenCanvas could not be cloned because it was detached.', 'DataCloneError');
        link.owner = rec;
        rec.links++;
        rec.linkIds.set(link.id, link);
        return link.id;
      });
      return nativeWorkerPost.call(this, { [WRAP]: { data: args[0], canvases: offscreen, ids } }, list);
    };
    NWorker.prototype.terminate = function terminate() {
      const rec = byWorker.get(this);
      if (!rec) return nativeTerminate.call(this);
      if (rec.state === 'live') {
        // Let the worker finish the messages it already has (deterministic),
        // then close; anything it sends from now on is dropped.
        rec.state = 'closing';
        control(rec, { k: 'close' }).then(
          () => {
            rec.state = 'closed';
            nativeTerminate.call(this);
          },
          () => {},
        );
      } else if (rec.state === 'dead') {
        rec.state = 'closed';
        nativeTerminate.call(this);
      }
      return undefined;
    };

    if (G.SharedWorker) {
      G.SharedWorker = function SharedWorker() {
        throw new Error(
          'Khepri determinism: SharedWorker is not supported — it is shared by all pages of a render, so ' +
            'parallel pages would see each other. Use a dedicated Worker.',
        );
      };
    }

    // Canvases handed to a worker stay owned by the page: the worker draws into
    // an OffscreenCanvas and the page shows a snapshot of it once the frame
    // has settled (a real placeholder canvas updates asynchronously).
    if (G.HTMLCanvasElement && HTMLCanvasElement.prototype.transferControlToOffscreen) {
      const transferred = new WeakSet();
      let nextLink = 1;
      HTMLCanvasElement.prototype.transferControlToOffscreen = function transferControlToOffscreen() {
        if (transferred.has(this)) {
          throw new DOMException('Cannot transfer control from a canvas for more than one time.', 'InvalidStateError');
        }
        const ctx = this.getContext('bitmaprenderer');
        if (!ctx) throw new DOMException('Cannot transfer control from a canvas that has a rendering context.', 'InvalidStateError');
        transferred.add(this);
        const offscreen = new OffscreenCanvas(this.width, this.height);
        const link = { id: nextLink++, canvas: this, ctx, offscreen, owner: null };
        links.set(offscreen, link);
        pageLinks.push(link);
        return offscreen;
      };
    }
  };

  if (WORKERS) (IN_WORKER ? workerSide : pageSide)();

  // ---- animations ----------------------------------------------------------
  // Start times are keyed by (element, animation name) for CSS animations and
  // (element, property) for CSS transitions — not by object identity, because
  // resetting the paint state (display: none) re-creates CSS animations.
  const starts = new WeakMap(); // target → Map(key → film time)
  const objectStarts = new WeakMap(); // Web Animations (Element.animate)
  const startOf = (a) => {
    const target = a.effect && a.effect.target;
    let key = null;
    if (typeof CSSAnimation !== 'undefined' && a instanceof CSSAnimation) key = `a:${a.animationName}`;
    else if (typeof CSSTransition !== 'undefined' && a instanceof CSSTransition) key = `t:${a.transitionProperty}`;
    if (!target || key === null) {
      if (!objectStarts.has(a)) objectStarts.set(a, now);
      return objectStarts.get(a);
    }
    const pseudo = (a.effect.pseudoElement || '') + key;
    let m = starts.get(target);
    if (!m) starts.set(target, (m = new Map()));
    if (!m.has(pseudo)) m.set(pseudo, now);
    return m.get(pseudo);
  };
  const syncAnimations = () => {
    for (const a of document.getAnimations()) {
      const start = startOf(a);
      a.pause();
      a.currentTime = now - start;
    }
  };

  // ---- canonical paint state --------------------------------------------------
  // Chrome keeps paint/raster state that depends on which frames were drawn
  // before (e.g. text-shadow under a previously animated opacity differs by
  // 1/255 in 8-bit; a layer that was scaled keeps clipping text overhang).
  // Briefly taking the whole document out of rendering (display: none)
  // discards that history, so a frame renders exactly as it would in a fresh
  // page — required for order-independent, parallel and distributed
  // rendering. Found by `khepri verify`; see docs/ARCHITEKTUR.md.
  const resetPaintState = () => {
    const r = document.documentElement;
    const prev = r.style.getPropertyValue('display');
    const prio = r.style.getPropertyPriority('display');
    r.style.setProperty('display', 'none', 'important');
    void r.offsetHeight;
    if (prev) r.style.setProperty('display', prev, prio);
    else r.style.removeProperty('display');
    void r.offsetHeight;
  };

  // ---- engine API ------------------------------------------------------------
  const api = {
    native: N,
    /**
     * Switches from setup (real time) to film time. With workers it returns a
     * promise: workers start once they have finished their setup work.
     */
    start() {
      if (started || IN_WORKER) return undefined;
      if (nativePending.size > 0) {
        throw new Error(
          `Khepri determinism: ${nativePending.size} timer(s) created during setup are still pending ` +
            'and would keep running on wall-clock time. Clear them, or start them inside render().',
        );
      }
      started = true;
      now = 0;
      reseed('start');
      // Animations that exist when film time starts begin at t = 0, no
      // matter which frame a page renders first.
      for (const a of document.getAnimations()) startOf(a);
      if (!WORKERS || activeWorkers().length === 0) return undefined;
      return settle('before the first frame (worker setup)').then(() => {
        for (const rec of activeWorkers()) notify(rec, { k: 'start' });
        return settle('when starting film time in workers');
      });
    },
    /** Moves to `ms` (film time), draws `frame` (+ `sub` fraction), settles. */
    async frame(ms, frame, sub = 0) {
      if (!started) throw new Error('Khepri: clock not started');
      const workers = WORKERS && activeWorkers().length > 0;
      advance(ms);
      reseed(sub ? `frame:${frame}:${sub}` : `frame:${frame}`);
      const at = `at frame ${frame}${sub ? ` (+${sub})` : ''}`;
      if (workers) {
        for (const rec of activeWorkers()) notify(rec, { k: 'frame', ms, frame, sub });
        await settle(`${at} before render()`);
      }
      await (sub ? G.__khepri.seek(frame, sub) : G.__khepri.seek(frame));
      runRaf();
      if (workers) {
        await settle(`${at} after render()`);
        await present();
      }
      resetPaintState();
      syncAnimations();
    },
  };
  Object.defineProperty(G, '__khepriClock', { value: Object.freeze(api), configurable: false, writable: false });
})();
