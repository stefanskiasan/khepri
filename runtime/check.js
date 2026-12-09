// Khepri layout check — measures the rendered DOM of the current frame.
// Injected by the engine; `khepri check` calls window.__khepriCheck(options)
// after drawing sampled frames. Pure measurement, no side effects.
//
// Issues:
//   offscreen  (error)   fully visible, static text partly outside the frame
//                        (warning while it moves or fades: a transition)
//   clipped    (error)   fully visible text cut off by an overflow:hidden
//                        ancestor (warning while fading)
//   tiny       (warning) text smaller than the readable minimum for the size
//   safe-area  (warning) text under typical platform UI (9:16 only)
(() => {
  'use strict';
  if (window.__khepriCheck) return;

  const describe = (el) => {
    let s = el.tagName.toLowerCase();
    if (el.id) s += `#${el.id}`;
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
    if (cls.length) s += `.${cls.join('.')}`;
    return s;
  };

  const effectiveOpacity = (el) => {
    let o = 1;
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return 0;
      o *= Number(cs.opacity);
    }
    return o;
  };

  // The element itself or an ancestor that clips its content — except the
  // composition root, whose clip is simply the frame edge ("offscreen").
  const clipAncestor = (el) => {
    for (let e = el; e && e !== document.documentElement && e !== document.body; e = e.parentElement) {
      if (e.hasAttribute('data-khepri-root')) return null;
      const cs = getComputedStyle(e);
      if (/(hidden|clip)/.test(cs.overflowX + cs.overflowY) || cs.clipPath !== 'none') return e;
    }
    return null;
  };

  const union = (rects) => {
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    for (const x of rects) {
      if (x.width <= 0 || x.height <= 0) continue;
      l = Math.min(l, x.left); t = Math.min(t, x.top); r = Math.max(r, x.right); b = Math.max(b, x.bottom);
    }
    return r > l ? { left: l, top: t, right: r, bottom: b, width: r - l, height: b - t } : null;
  };

  // Text boxes of the previous call, to tell motion from layout mistakes.
  const last = new WeakMap();

  window.__khepriCheck = (options = {}) => {
    const frame = options.frame ?? 0;
    const W = window.innerWidth;
    const H = window.innerHeight;
    const short = Math.min(W, H);
    const minFont = (options.minFontPx ?? 24) * (short / 1080);
    const tol = 1;
    const issues = [];
    const portrait = H / W > 1.6;
    // Typical UI overlays of TikTok / Reels / Shorts, as fractions of the frame.
    const safe = { top: 0.1 * H, bottom: H - 0.2 * H, left: 0.04 * W, right: W - 0.15 * W };

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const seen = new Set();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const el = node.parentElement;
      if (!el || seen.has(el) || ['SCRIPT', 'STYLE', 'NOSCRIPT'].includes(el.tagName)) continue;
      seen.add(el);
      const opacity = effectiveOpacity(el);
      if (opacity < 0.05) continue;
      // Fully visible text that is cut off is a mistake; text that is fading
      // in/out while it moves off-frame is usually an intended transition.
      const cutSeverity = opacity >= 0.99 ? 'error' : 'warning';
      const severityFor = () => (moving ? 'warning' : cutSeverity);
      const range = document.createRange();
      range.selectNodeContents(el);
      const box = union(range.getClientRects());
      if (!box) continue;
      const prev = last.get(el);
      last.set(el, { frame, box });
      // Moving between consecutive frames: an animation, not a layout bug.
      const moving = !!prev && prev.frame === frame - 1 &&
        (Math.abs(prev.box.left - box.left) > 0.5 || Math.abs(prev.box.top - box.top) > 0.5 || Math.abs(prev.box.width - box.width) > 0.5);
      const base = { selector: describe(el), text: text.slice(0, 48), rect: [box.left, box.top, box.width, box.height].map(Math.round), ...(moving ? { moving: true } : {}) };

      if (box.left < -tol || box.top < -tol || box.right > W + tol || box.bottom > H + tol) {
        issues.push({ kind: 'offscreen', severity: severityFor(), ...base });
      }
      const clip = clipAncestor(el);
      if (clip) {
        const c = clip.getBoundingClientRect();
        if (box.left < c.left - tol || box.top < c.top - tol || box.right > c.right + tol || box.bottom > c.bottom + tol) {
          issues.push({ kind: 'clipped', severity: severityFor(), clippedBy: describe(clip), ...base });
        }
      }
      // Rendered glyph size, including CSS transforms (scale) of ancestors.
      const scale = el.offsetWidth ? el.getBoundingClientRect().width / el.offsetWidth : 1;
      const fontPx = parseFloat(getComputedStyle(el).fontSize) * scale;
      if (fontPx < minFont) issues.push({ kind: 'tiny', severity: 'warning', fontPx: Math.round(fontPx), minPx: Math.round(minFont), ...base });
      if (portrait && (box.top < safe.top || box.bottom > safe.bottom || box.left < safe.left || box.right > safe.right)) {
        issues.push({ kind: 'safe-area', severity: 'warning', ...base });
      }
    }
    return issues;
  };
})();
