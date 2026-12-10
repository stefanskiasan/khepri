/**
 * @khepri-video/html runtime — turns a plain HTML document into a composition.
 * Injected automatically by `khepri render page.html`.
 *
 *   <div data-khepri="intro" data-fps="30" data-duration="5s" data-size="16:9">
 *     <h1 data-start="0.5s" data-duration="3s" data-prop="title" data-name="Title">Hello</h1>
 *     <video src="clip.mp4" data-start="1s"></video>
 *     <audio src="music.mp3" data-volume="0.8" data-fade-out="1s"></audio>
 *     <script type="module" src="anim.ts"></script>  <!-- GSAP timelines -->
 *   </div>
 *
 * Times: "1.5s", "1500ms", "45f" (frames) or a plain number (seconds).
 * Animation: GSAP's global timeline is driven by film time automatically;
 * paused timelines in `window.__khepriTimelines` are seeked too. CSS
 * animations and Web Animations follow film time via the engine's clock.
 */

import { audio, defineComposition, markSequence, FrameRate, type AspectPreset, type StandardSchemaV1 } from '@khepri-video/core';
import { createVideo, mount, type VideoHandle } from '@khepri-video/vanilla';

interface GsapLike {
  ticker: { lagSmoothing(threshold: number): void; sleep(): void };
  /** Moves everything on the global timeline into a new timeline. */
  exportRoot(vars?: object, includeDelayedCalls?: boolean): TimelineLike;
}
interface TimelineLike {
  totalTime(t: number, suppressEvents?: boolean): unknown;
  totalDuration(): number;
  pause(): unknown;
}

declare global {
  interface Window {
    gsap?: GsapLike;
    __khepriTimelines?: TimelineLike[];
  }
}

class HtmlCompositionError extends Error {
  override name = 'HtmlCompositionError';
}

function parseTime(raw: string | null | undefined, fps: number, what: string): number | undefined {
  if (raw == null || raw.trim() === '') return undefined;
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*(ms|s|f)?\s*$/.exec(raw);
  if (!m) throw new HtmlCompositionError(`${what}: cannot parse time "${raw}" (use 1.5s, 1500ms, 45f or 1.5)`);
  const n = Number(m[1]);
  const t = m[2] === 'ms' ? n / 1000 : m[2] === 'f' ? n / fps : n;
  if (t < 0) throw new HtmlCompositionError(`${what}: time must not be negative ("${raw}")`);
  return t;
}

function describe(el: Element): string {
  return `<${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${el.className ? `.${String(el.className).split(/\s+/).join('.')}` : ''}>`;
}

const host = document.querySelector<HTMLElement>('[data-khepri]');
if (!host) throw new HtmlCompositionError('no element with a data-khepri attribute found');

const fps = Number(host.dataset.fps ?? '30');
if (!(fps > 0)) throw new HtmlCompositionError(`data-fps must be a positive number, got "${host.dataset.fps}"`);
const totalSeconds = parseTime(host.dataset.duration, fps, 'data-duration');
if (totalSeconds === undefined) throw new HtmlCompositionError('data-duration is required on the [data-khepri] element');

const size = host.dataset.width && host.dataset.height
  ? { width: Number(host.dataset.width), height: Number(host.dataset.height) }
  : ((host.dataset.size ?? '16:9') as AspectPreset);

// Props: elements with data-prop="name" get their text from props[name];
// their current text is the default.
const propEls = [...host.querySelectorAll<HTMLElement>('[data-prop]')];
const defaults: Record<string, string> = {};
for (const el of propEls) defaults[el.dataset.prop!] = el.textContent ?? '';
const schema: StandardSchemaV1<Record<string, string>> = {
  '~standard': {
    version: 1,
    vendor: 'khepri-html',
    validate(value) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return { issues: [{ message: 'props must be an object' }] };
      }
      const out: Record<string, string> = { ...defaults };
      const issues: StandardSchemaV1.Issue[] = [];
      for (const [k, v] of Object.entries(value)) {
        if (!(k in defaults)) issues.push({ message: `unknown prop (no element has data-prop="${k}")`, path: [k] });
        else if (typeof v !== 'string' && typeof v !== 'number') issues.push({ message: 'must be a string or number', path: [k] });
        else out[k] = String(v);
      }
      return issues.length ? { issues } : { value: out };
    },
  },
};

const composition = defineComposition({
  id: host.dataset.khepri || 'html',
  schema,
  defaultProps: defaults,
  fps: Number.isInteger(fps) ? fps : new FrameRate(Math.round(fps * 1000), 1000),
  durationInFrames: Math.round(totalSeconds * fps),
  size,
});

interface Clip {
  el: HTMLElement;
  start: number;
  end: number;
}

mount(composition, {
  root: host,
  setup({ props }) {
    for (const el of propEls) el.textContent = props[el.dataset.prop!] ?? '';

    // <audio> → declared clips for the offline mix.
    for (const el of [...host.querySelectorAll('audio')]) {
      const src = el.getAttribute('src');
      if (!src) throw new HtmlCompositionError(`${describe(el)} needs a src`);
      const d = el.dataset;
      const duration = parseTime(d.duration, fps, describe(el));
      audio({
        src,
        start: parseTime(d.start, fps, describe(el)) ?? 0,
        trimStart: parseTime(d.trim, fps, describe(el)) ?? 0,
        ...(duration !== undefined ? { duration } : {}),
        volume: d.volume !== undefined ? Number(d.volume) : 1,
        fadeIn: parseTime(d.fadeIn, fps, describe(el)) ?? 0,
        fadeOut: parseTime(d.fadeOut, fps, describe(el)) ?? 0,
      });
      el.remove();
    }

    // <video> → engine-decoded, frame-exact canvas in the same place.
    const videos: VideoHandle[] = [];
    for (const el of [...host.querySelectorAll('video')]) {
      const src = el.getAttribute('src') ?? el.querySelector('source')?.getAttribute('src');
      if (!src) throw new HtmlCompositionError(`${describe(el)} needs a src`);
      const box = document.createElement('div');
      for (const a of [...el.attributes]) if (!['src', 'autoplay', 'controls', 'loop', 'muted', 'playsinline'].includes(a.name)) box.setAttribute(a.name, a.value);
      el.replaceWith(box);
      // Decide layout only once the box is in place, so page CSS applies.
      if (getComputedStyle(box).position === 'static') box.style.position = 'relative';
      if (box.offsetWidth === 0 || box.offsetHeight === 0) {
        box.style.width ||= el.getAttribute('width') ? `${el.getAttribute('width')}px` : '100%';
        box.style.height ||= el.getAttribute('height') ? `${el.getAttribute('height')}px` : '100%';
      }
      const d = el.dataset;
      videos.push(
        createVideo(box, {
          src,
          start: parseTime(d.start, fps, describe(el)) ?? 0,
          trimStart: parseTime(d.trim, fps, describe(el)) ?? 0,
          withAudio: !el.hasAttribute('muted'),
          volume: d.volume !== undefined ? Number(d.volume) : 1,
          fit: (d.fit as 'cover' | 'contain' | 'fill' | undefined) ?? 'cover',
        }),
      );
    }

    // Timed elements: visible during [start, start + duration).
    const clips: Clip[] = [...host.querySelectorAll<HTMLElement>('[data-start], [data-duration]')]
      .filter((el) => el !== host)
      .map((el) => {
        const start = parseTime(el.dataset.start, fps, describe(el)) ?? 0;
        const dur = parseTime(el.dataset.duration, fps, describe(el));
        const end = dur === undefined ? Infinity : start + dur;
        // data-name="Intro" → a named sequence (marker in OTIO exports).
        if (el.dataset.name) {
          const from = Math.round(start * fps);
          const to = Math.min(composition.durationInFrames, Number.isFinite(end) ? Math.round(end * fps) : Infinity);
          if (to > from) markSequence({ name: el.dataset.name, from, durationInFrames: to - from });
        }
        return { el, start, end };
      });

    // GSAP: film time drives it, not its own ticker. Everything the page
    // created is moved into one paused root timeline that we seek. (Seeking
    // the global timeline directly fails when rewinding to 0: children start
    // a hair after 0, so GSAP skips their from() start state.)
    let gsapRoot: TimelineLike | undefined;
    const gsap = window.gsap;
    if (gsap) {
      gsap.ticker.lagSmoothing(0);
      gsap.ticker.sleep();
      gsapRoot = gsap.exportRoot({ paused: true }, true);
      gsapRoot.pause();
    }
    const timelines = [...(gsapRoot ? [gsapRoot] : []), ...(window.__khepriTimelines ?? [])];
    // GSAP initializes tweens lazily on their first render (to() captures its
    // start values then). Play everything through once, in timeline order, so
    // the result never depends on which frame a page happens to render first.
    for (const tl of timelines) {
      tl.pause();
      tl.totalTime(tl.totalDuration(), true);
      tl.totalTime(0, true);
    }
    return { clips, videos, gsapRoot };
  },

  async render({ state, seconds }) {
    for (const c of state.clips) {
      c.el.style.visibility = seconds >= c.start && seconds < c.end ? '' : 'hidden';
    }
    state.gsapRoot?.totalTime(seconds, true);
    for (const tl of window.__khepriTimelines ?? []) tl.totalTime(seconds, true);
    await Promise.all(state.videos.map((v) => v.seek(seconds)));
  },
});
