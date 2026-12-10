/**
 * @khepri-video/vanilla — the framework-free adapter. You get a root element and a
 * `render(frame)` callback; draw with DOM, SVG, Canvas or WebGL.
 *
 * Contract: `render` must be a pure function of its context. Do not read
 * clocks, start animations, or use Math.random (use `random(seed)`).
 */

import {
  audio,
  audioClips,
  timelineMarkers,
  holdsSettled,
  withHold,
  pickSize,
  sizeLabel,
  PAGE_PROTOCOL,
  Rational,
  resolveProps,
  resolveSize,
  type Composition,
  type KhepriPage,
  type StandardSchemaV1,
} from '@khepri-video/core';

export interface Env<Props> {
  /** Element sized to the composition; draw into it. */
  readonly root: HTMLElement;
  readonly props: Props;
  readonly width: number;
  readonly height: number;
  readonly fps: Rational;
  readonly durationInFrames: number;
}

export interface FrameContext<Props, State> extends Env<Props> {
  readonly state: State;
  /** Integer frame index. */
  readonly frame: number;
  /** Fraction of a frame (0 ≤ s < 1); non-zero only for motion-blur samples. */
  readonly subframe: number;
  /** Exact time of this frame (+ subframe) in seconds. */
  readonly time: Rational;
  /** `time` as a float, for animation math. */
  readonly seconds: number;
  /** 0 at the first frame, 1 at the last. */
  readonly progress: number;
}

export interface MountOptions<Props, State> {
  /** One-time setup (create elements, load assets). May be async. */
  setup?: (env: Env<Props>) => State | Promise<State>;
  /** Draws one frame. May be async (e.g. waiting for an image decode). */
  render: (ctx: FrameContext<Props, State>) => void | Promise<void>;
  /** Which of the composition's sizes to render (default 0). */
  sizeIndex?: number;
  /** Use an existing element as the root instead of creating one. */
  root?: HTMLElement;
}

/** Mounts a composition and registers it with the Khepri engine. */
export function mount<S extends StandardSchemaV1, State = undefined>(
  comp: Composition<S>,
  options: MountOptions<StandardSchemaV1.InferOutput<S>, State>,
): KhepriPage {
  type Props = StandardSchemaV1.InferOutput<S>;
  const sizeIndex = options.sizeIndex ?? pickSize(comp.sizes, window.__khepriSize);
  const sizeSpec = comp.sizes[sizeIndex];
  if (!sizeSpec) throw new RangeError(`composition "${comp.id}" has no size #${sizeIndex}`);
  const { width, height } = resolveSize(sizeSpec);

  const root = options.root ?? document.createElement('div');
  root.dataset.khepriRoot = comp.id;
  Object.assign(root.style, {
    position: 'relative',
    overflow: 'hidden',
    width: `${width}px`,
    height: `${height}px`,
  });
  document.documentElement.style.margin = '0';
  document.body.style.margin = '0';
  if (!root.isConnected) document.body.appendChild(root);

  let env: Env<Props> | undefined;
  let state: State;

  const ready = (async () => {
    const injected = window.__khepriProps;
    const props = await resolveProps(comp, injected ?? comp.defaultProps);
    env = Object.freeze({
      root,
      props,
      width,
      height,
      fps: comp.fps.rate,
      durationInFrames: comp.durationInFrames,
    });
    state = (options.setup ? await options.setup(env) : undefined) as State;
    await holdsSettled();
    await document.fonts.ready;
  })();

  const last = Math.max(1, comp.durationInFrames - 1);
  const page: KhepriPage = {
    protocol: PAGE_PROTOCOL,
    meta: Object.freeze({
      id: comp.id,
      fps: [Number(comp.fps.rate.num), Number(comp.fps.rate.den)] as const,
      durationInFrames: comp.durationInFrames,
      width,
      height,
      sizes: comp.sizes.map(sizeLabel),
    }),
    ready,
    get audio() {
      return audioClips().map((c) => ({ ...c, src: new URL(c.src, location.href).href }));
    },
    get timeline() {
      return timelineMarkers();
    },
    async seek(frame: number, subframe = 0) {
      await ready;
      if (!Number.isSafeInteger(frame) || frame < 0 || frame >= comp.durationInFrames) {
        throw new RangeError(`frame ${frame} is outside 0..${comp.durationInFrames - 1}`);
      }
      if (!(subframe >= 0 && subframe < 1)) throw new RangeError(`subframe ${subframe} must be in [0, 1)`);
      const time = comp.fps.timeOf(frame, new Rational(Math.round(subframe * 1_000_000), 1_000_000));
      await options.render({
        ...env!,
        state,
        frame,
        subframe,
        time,
        seconds: time.toNumber(),
        progress: frame / last,
      });
      await holdsSettled();
      await document.fonts.ready;
    },
  };
  Object.defineProperty(window, '__khepri', { value: page, configurable: false, writable: false });
  return page;
}

// ---- video ---------------------------------------------------------------

export interface VideoOptions {
  /** Video URL inside the bundle (import the file to get one). */
  src: string;
  /** Composition time (seconds) at which the video's first frame shows. */
  start?: number;
  /** Seconds skipped at the beginning of the file. */
  trimStart?: number;
  /** 2 = twice as fast. Audio requires 1. */
  playbackRate?: number;
  /** Add the video's sound to the mix. Default false. */
  withAudio?: boolean;
  volume?: number;
  fit?: 'cover' | 'contain' | 'fill';
}

export interface VideoHandle {
  readonly el: HTMLCanvasElement;
  /** Shows the frame for composition time `seconds`. */
  seek(seconds: number): Promise<void>;
  dispose(): void;
}

/** URL of the engine-decoded frame of `src` at `seconds` (file time). */
export function videoFrameUrl(src: string, seconds: number): string {
  const abs = new URL(src, location.href).href;
  return `/__khepri/video-frame?src=${encodeURIComponent(abs)}&t=${seconds.toFixed(6)}`;
}

/** Draws `bmp` into `ctx` like CSS object-fit. */
function drawFitted(ctx: CanvasRenderingContext2D, bmp: ImageBitmap, fit: 'cover' | 'contain' | 'fill'): void {
  const { width: cw, height: ch } = ctx.canvas;
  ctx.clearRect(0, 0, cw, ch);
  if (fit === 'fill') {
    ctx.drawImage(bmp, 0, 0, cw, ch);
    return;
  }
  const scale = fit === 'cover' ? Math.max(cw / bmp.width, ch / bmp.height) : Math.min(cw / bmp.width, ch / bmp.height);
  const w = bmp.width * scale;
  const h = bmp.height * scale;
  ctx.drawImage(bmp, (cw - w) / 2, (ch - h) / 2, w, h);
}

/**
 * A frame-exact video. Frames are decoded by the Khepri engine (FFmpeg), not
 * by the browser's <video>, so they are exact and identical on every machine.
 * They are drawn into a <canvas> after a complete decode, which avoids
 * Chrome's timing-dependent image compositing.
 */
export function createVideo(parent: HTMLElement, options: VideoOptions): VideoHandle {
  const start = options.start ?? 0;
  const trim = options.trimStart ?? 0;
  const rate = options.playbackRate ?? 1;
  const fit = options.fit ?? 'cover';
  if (!(rate > 0)) throw new RangeError('createVideo(): playbackRate must be > 0');
  if (options.withAudio) {
    if (rate !== 1) throw new Error('createVideo(): withAudio requires playbackRate 1');
    audio({ src: options.src, start, trimStart: trim, volume: options.volume ?? 1 });
  }
  const canvas = document.createElement('canvas');
  Object.assign(canvas.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', visibility: 'hidden' });
  parent.append(canvas);
  const ctx = canvas.getContext('2d', { alpha: true })!;
  let shown = '';

  return {
    el: canvas,
    async seek(seconds: number) {
      const local = (seconds - start) * rate + trim;
      if (local < 0) {
        canvas.style.visibility = 'hidden';
        return;
      }
      // Layout size (unaffected by transforms) in CSS pixels; DPR is 1.
      const w = Math.max(1, Math.round(canvas.offsetWidth));
      const h = Math.max(1, Math.round(canvas.offsetHeight));
      const key = `${local.toFixed(6)}@${w}x${h}`;
      if (key === shown) return;
      shown = key;
      await withHold(`video ${options.src} @ ${local.toFixed(3)}s`, async () => {
        const res = await fetch(videoFrameUrl(options.src, local));
        if (res.status === 410) {
          canvas.style.visibility = 'hidden'; // past the end, like an ended <video>
          return;
        }
        if (!res.ok) throw new Error(`video ${options.src} at ${local.toFixed(3)}s: ${res.status} ${await res.text()}`);
        const bmp = await createImageBitmap(await res.blob());
        try {
          if (canvas.width !== w || canvas.height !== h) {
            canvas.width = w;
            canvas.height = h;
          }
          drawFitted(ctx, bmp, fit);
        } finally {
          bmp.close();
        }
        canvas.style.visibility = 'visible';
      });
    },
    dispose() {
      canvas.remove();
    },
  };
}
