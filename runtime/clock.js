// Khepri virtual clock — injected by the engine before any page script runs
// (Page.addScriptToEvaluateOnNewDocument). Makes every frame a function of
// film time only:
//   - Date, performance.now          → film time (fixed epoch 2000-01-01Z)
//   - setTimeout/setInterval, rAF    → virtual queues advanced by the engine
//   - Math.random, crypto.getRandomValues/randomUUID → seeded, reseeded per frame
//   - CSS animations/transitions & Web Animations → paused, set to film time
//   - paint state                    → reset each frame (history-independent pixels)
// Before `start()` (during setup) timers run on real time so loading code can
// finish; timers still pending at `start()` are a determinism violation.
(() => {
  'use strict';
  if (window.__khepriClock) return;
  const CONFIG = __KHEPRI_CONFIG__;
  const EPOCH = 946684800000;

  const N = {
    Date: window.Date,
    setTimeout: window.setTimeout.bind(window),
    clearTimeout: window.clearTimeout.bind(window),
    setInterval: window.setInterval.bind(window),
    clearInterval: window.clearInterval.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    getRandomValues: crypto.getRandomValues.bind(crypto),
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
  let rng = mulberry(hash(`${CONFIG.seed}:setup`));
  const reseed = (tag) => {
    rng = mulberry(hash(`${CONFIG.seed}:${tag}`));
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
  window.Date = KhepriDate;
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
      return id;
    };
  const clear = (id) => {
    if (timers.delete(id)) return;
    if (nativePending.delete(id)) {
      N.clearTimeout(id);
      N.clearInterval(id);
    }
  };
  window.setTimeout = makeTimer(false);
  window.setInterval = makeTimer(true);
  window.clearTimeout = clear;
  window.clearInterval = clear;

  let rafQueue = [];
  let rafId = 1;
  window.requestAnimationFrame = function requestAnimationFrame(cb) {
    if (!started) return N.requestAnimationFrame(cb);
    const id = rafId++;
    rafQueue.push({ id, cb: toFn(cb) });
    return id;
  };
  window.cancelAnimationFrame = function cancelAnimationFrame(id) {
    const before = rafQueue.length;
    rafQueue = rafQueue.filter((r) => r.id !== id);
    if (rafQueue.length === before) N.cancelAnimationFrame(id);
  };

  const MAX_TIMER_RUNS = 100_000;
  const advance = (target) => {
    if (target < now) {
      // Seeking backwards: timers cannot un-fire. Pure compositions don't care;
      // `khepri verify` exposes the ones that do.
      now = target;
      return;
    }
    for (let runs = 0; ; runs++) {
      if (runs > MAX_TIMER_RUNS) throw new Error('Khepri: timer storm (more than 100000 timer callbacks in one frame)');
      let next = null;
      for (const t of timers.values()) {
        if (t.at <= target && (!next || t.at < next.at || (t.at === next.at && t.seq < next.seq))) next = t;
      }
      if (!next) break;
      now = next.at;
      if (next.every) next.at += next.every;
      else timers.delete(next.seq);
      next.f(...next.args);
    }
    now = target;
  };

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
    /** Switches from setup (real time) to film time. */
    start() {
      if (started) return;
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
    },
    /** Moves to `ms` (film time), draws `frame` (+ `sub` fraction), settles. */
    async frame(ms, frame, sub = 0) {
      if (!started) throw new Error('Khepri: clock not started');
      advance(ms);
      reseed(sub ? `frame:${frame}:${sub}` : `frame:${frame}`);
      await (sub ? window.__khepri.seek(frame, sub) : window.__khepri.seek(frame));
      const queue = rafQueue;
      rafQueue = [];
      for (const r of queue) r.cb(now);
      resetPaintState();
      syncAnimations();
    },
  };
  Object.defineProperty(window, '__khepriClock', { value: Object.freeze(api), configurable: false, writable: false });
})();
