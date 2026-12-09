/**
 * @khepri/vanilla — the framework-free adapter. You get a root element and a
 * `render(frame)` callback; draw with DOM, SVG, Canvas or WebGL.
 *
 * Contract: `render` must be a pure function of its context. Do not read
 * clocks, start animations, or use Math.random (use `random(seed)`).
 */

import {
  holdsSettled,
  PAGE_PROTOCOL,
  Rational,
  resolveProps,
  resolveSize,
  type Composition,
  type KhepriPage,
  type StandardSchemaV1,
} from '@khepri/core';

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
  /** Exact time of this frame in seconds. */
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
}

/** Mounts a composition and registers it with the Khepri engine. */
export function mount<S extends StandardSchemaV1, State = undefined>(
  comp: Composition<S>,
  options: MountOptions<StandardSchemaV1.InferOutput<S>, State>,
): KhepriPage {
  type Props = StandardSchemaV1.InferOutput<S>;
  const sizeSpec = comp.sizes[options.sizeIndex ?? 0];
  if (!sizeSpec) throw new RangeError(`composition "${comp.id}" has no size #${options.sizeIndex}`);
  const { width, height } = resolveSize(sizeSpec);

  const root = document.createElement('div');
  root.dataset.khepriRoot = comp.id;
  Object.assign(root.style, {
    position: 'relative',
    overflow: 'hidden',
    width: `${width}px`,
    height: `${height}px`,
  });
  document.documentElement.style.margin = '0';
  document.body.style.margin = '0';
  document.body.appendChild(root);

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
    }),
    ready,
    async seek(frame: number) {
      await ready;
      if (!Number.isSafeInteger(frame) || frame < 0 || frame >= comp.durationInFrames) {
        throw new RangeError(`frame ${frame} is outside 0..${comp.durationInFrames - 1}`);
      }
      const time = comp.fps.timeOf(frame);
      await options.render({
        ...env!,
        state,
        frame,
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
