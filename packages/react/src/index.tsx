/**
 * @khepri-video/react — write compositions as React components.
 *
 * Each frame is rendered synchronously (flushSync) with the frame in context,
 * so components are pure functions of `useCurrentFrame()`. Use hooks freely,
 * but don't drive animation with effects, timers or state.
 */

import {
  Children,
  createContext,
  isValidElement,
  useContext,
  useLayoutEffect,
  useRef,
  type ComponentType,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import {
  audio,
  captionAt,
  markCaptions,
  markSequence,
  wordStates,
  withHold,
  type Caption,
  type Composition,
  type Presentation,
  type StandardSchemaV1,
  type TransitionStyle,
} from '@khepri-video/core';
import { createVideo, mount, type Env, type VideoHandle } from '@khepri-video/vanilla';

interface Timeline {
  /** Absolute frame being rendered. */
  readonly frame: number;
  readonly fps: number;
  /** Absolute frame where the current <Sequence> starts. */
  readonly from: number;
  /** Frames the current sequence lasts (Infinity at the root). */
  readonly durationInFrames: number;
  readonly width: number;
  readonly height: number;
  readonly totalFrames: number;
  readonly props: unknown;
}

const TimelineContext = createContext<Timeline | null>(null);

function useTimeline(): Timeline {
  const t = useContext(TimelineContext);
  if (!t) throw new Error('Khepri hooks must be used inside a composition mounted with mountReact()');
  return t;
}

/** Frame relative to the enclosing <Sequence> (or the composition). */
export function useCurrentFrame(): number {
  const t = useTimeline();
  return t.frame - t.from;
}

/** Seconds relative to the enclosing <Sequence>. */
export function useTime(): number {
  const t = useTimeline();
  return (t.frame - t.from) / t.fps;
}

export function useVideoConfig(): { fps: number; width: number; height: number; durationInFrames: number } {
  const t = useTimeline();
  // Inside a <Sequence>: its length (clipped to the video); at the root: the whole video.
  return { fps: t.fps, width: t.width, height: t.height, durationInFrames: Math.min(t.durationInFrames, t.totalFrames - t.from) };
}

/** The validated props of the composition. */
export function useProps<P>(): P {
  return useTimeline().props as P;
}

export function AbsoluteFill({ children, style }: { children?: ReactNode; style?: CSSProperties }) {
  return <div style={{ position: 'absolute', inset: 0, overflow: 'hidden', ...style }}>{children}</div>;
}

export interface SequenceProps {
  /** Start frame, relative to the parent sequence. */
  from?: number;
  durationInFrames?: number;
  children?: ReactNode;
  style?: CSSProperties;
  /** 'none' renders children without a wrapping <AbsoluteFill>. */
  layout?: 'absolute-fill' | 'none';
  /** Shown as a marker in editors when exported with `khepri render --otio`. */
  name?: string;
}

/** Shows children only during [from, from + duration); time restarts at 0 inside. */
export function Sequence({ from = 0, durationInFrames = Infinity, children, style, layout = 'absolute-fill', name }: SequenceProps) {
  const t = useTimeline();
  const start = t.from + from;
  const local = t.frame - start;
  const parentEnd = t.from + t.durationInFrames;
  const duration = Math.min(durationInFrames, parentEnd - start);
  if (name) {
    const end = Math.min(start + duration, t.totalFrames);
    if (Number.isSafeInteger(start) && start >= 0 && end > start) markSequence({ name, from: start, durationInFrames: end - start });
  }
  if (local < 0 || local >= duration) return null;
  const inner: Timeline = { ...t, from: start, durationInFrames: duration };
  return (
    <TimelineContext.Provider value={inner}>
      {layout === 'none' ? children : <AbsoluteFill {...(style ? { style } : {})}>{children}</AbsoluteFill>}
    </TimelineContext.Provider>
  );
}

export interface VideoProps {
  src: string;
  /** Seconds skipped at the start of the file. */
  trimStart?: number;
  volume?: number;
  muted?: boolean;
  fit?: 'cover' | 'contain' | 'fill';
  style?: CSSProperties;
}

/** Frame-exact video (decoded by the engine). Starts with its <Sequence>. */
export function Video({ src, trimStart = 0, volume = 1, muted = false, fit = 'cover', style }: VideoProps) {
  const t = useTimeline();
  const start = t.from / t.fps;
  if (!muted) {
    audio({
      src,
      start,
      trimStart,
      volume,
      ...(Number.isFinite(t.durationInFrames) ? { duration: t.durationInFrames / t.fps } : {}),
    });
  }
  const host = useRef<HTMLDivElement>(null);
  const video = useRef<VideoHandle | null>(null);
  useLayoutEffect(() => {
    const v = createVideo(host.current!, { src, start, trimStart, fit });
    video.current = v;
    return () => v.dispose();
  }, [src, start, trimStart, fit]);
  // Runs synchronously inside flushSync; the hold makes the engine wait.
  useLayoutEffect(() => {
    void video.current!.seek(t.frame / t.fps);
  });
  return <div ref={host} style={{ position: 'absolute', inset: 0, ...style }} />;
}

export interface AudioProps {
  src: string;
  trimStart?: number;
  volume?: number;
  fadeIn?: number;
  fadeOut?: number;
}

/** Adds audio to the mix, starting with its <Sequence>. Renders nothing. */
export function Audio({ src, trimStart = 0, volume = 1, fadeIn = 0, fadeOut = 0 }: AudioProps) {
  const t = useTimeline();
  audio({
    src,
    start: t.from / t.fps,
    trimStart,
    volume,
    fadeIn,
    fadeOut,
    ...(Number.isFinite(t.durationInFrames) ? { duration: t.durationInFrames / t.fps } : {}),
  });
  return null;
}

/** An <img> the engine waits for (decoded before the frame is captured). */
export function Img({ src, style, alt = '' }: { src: string; style?: CSSProperties; alt?: string }) {
  const ref = useRef<HTMLImageElement>(null);
  useLayoutEffect(() => {
    const img = ref.current!;
    if (!img.complete || img.naturalWidth === 0) void withHold(`image ${src}`, img.decode());
  }, [src]);
  return <img ref={ref} src={src} alt={alt} {...(style ? { style } : {})} />;
}

// ---- transitions -----------------------------------------------------------

interface SeriesSequenceProps {
  durationInFrames: number;
  children?: ReactNode;
  /** Shown as a marker in editors (`khepri render --otio`). */
  name?: string;
}
interface SeriesTransitionProps {
  durationInFrames: number;
  presentation: Presentation;
}

function SeriesSequence(_: SeriesSequenceProps): null {
  return null;
}
function SeriesTransition(_: SeriesTransitionProps): null {
  return null;
}

const toCss = (s: TransitionStyle | undefined): CSSProperties => ({
  ...(s?.opacity !== undefined ? { opacity: s.opacity } : {}),
  ...(s?.transform ? { transform: s.transform } : {}),
  ...(s?.clipPath ? { clipPath: s.clipPath } : {}),
});

/**
 * Scenes played back to back; a <TransitionSeries.Transition> between two
 * scenes overlaps them by its duration and blends them with a presentation.
 *
 *   <TransitionSeries>
 *     <TransitionSeries.Sequence durationInFrames={60}><A /></TransitionSeries.Sequence>
 *     <TransitionSeries.Transition durationInFrames={15} presentation={slide('left')} />
 *     <TransitionSeries.Sequence durationInFrames={60}><B /></TransitionSeries.Sequence>
 *   </TransitionSeries>
 */
export function TransitionSeries({ children }: { children?: ReactNode }) {
  const t = useTimeline();
  const items = Children.toArray(children).filter(isValidElement) as React.ReactElement<SeriesSequenceProps & SeriesTransitionProps>[];
  const scenes: { start: number; duration: number; node: ReactNode; name?: string; enter?: SeriesTransitionProps; exit?: SeriesTransitionProps }[] = [];
  let cursor = 0;
  let pending: SeriesTransitionProps | undefined;
  for (const item of items) {
    if (item.type === SeriesTransition) {
      if (!scenes.length) throw new Error('<TransitionSeries.Transition> must follow a sequence');
      const prev = scenes[scenes.length - 1]!;
      if (item.props.durationInFrames > prev.duration) throw new Error('a transition cannot be longer than the scene before it');
      prev.exit = item.props;
      pending = item.props;
      cursor -= item.props.durationInFrames; // the next scene overlaps
    } else if (item.type === SeriesSequence) {
      scenes.push({
        start: cursor,
        duration: item.props.durationInFrames,
        node: item.props.children,
        ...(item.props.name ? { name: item.props.name } : {}),
        ...(pending ? { enter: pending } : {}),
      });
      cursor += item.props.durationInFrames;
      pending = undefined;
    } else {
      throw new Error('<TransitionSeries> only accepts .Sequence and .Transition children');
    }
  }
  const local = t.frame - t.from;
  return (
    <>
      {scenes.map((s, i) => {
        const at = local - s.start;
        // Named scenes always render their <Sequence> (it returns null when
        // inactive) so the marker is declared whichever frames a page sees.
        const active = at >= 0 && at < s.duration;
        if (!active && !s.name) return null;
        let style: CSSProperties = {};
        if (active && s.exit && at >= s.duration - s.exit.durationInFrames) {
          style = toCss(s.exit.presentation((at - (s.duration - s.exit.durationInFrames)) / s.exit.durationInFrames).exiting);
        }
        if (active && s.enter && at < s.enter.durationInFrames) {
          style = { ...style, ...toCss(s.enter.presentation(at / s.enter.durationInFrames).entering) };
        }
        return (
          <Sequence key={i} from={s.start} durationInFrames={s.duration} style={style} {...(s.name ? { name: s.name } : {})}>
            {s.node}
          </Sequence>
        );
      })}
    </>
  );
}
TransitionSeries.Sequence = SeriesSequence;
TransitionSeries.Transition = SeriesTransition;

// ---- captions -----------------------------------------------------------------

export interface CaptionsProps {
  captions: readonly Caption[];
  style?: CSSProperties;
  /** Style of words already spoken / being spoken / still to come. */
  pastStyle?: CSSProperties;
  activeStyle?: CSSProperties;
  futureStyle?: CSSProperties;
}

/** Word-by-word highlighted captions (timed in seconds of the enclosing sequence). */
export function Captions({ captions, style, pastStyle, activeStyle, futureStyle }: CaptionsProps) {
  const t = useTimeline();
  const seconds = useTime();
  markCaptions(captions, {
    offset: t.from / t.fps,
    ...(Number.isFinite(t.durationInFrames) ? { end: (t.from + t.durationInFrames) / t.fps } : {}),
  });
  const cap = captionAt(captions, seconds);
  if (!cap) return null;
  return (
    <div style={style}>
      {wordStates(cap, seconds).map((w, i) => (
        <span key={i} style={w.state === 'past' ? pastStyle : w.state === 'active' ? activeStyle : futureStyle}>
          {w.text}
          {' '}
        </span>
      ))}
    </div>
  );
}

export interface MountReactOptions<Props> {
  /** Async setup before the first frame (load fonts, data, …). */
  setup?: (env: Env<Props>) => void | Promise<void>;
  sizeIndex?: number;
}

/** Mounts a React component as the composition. */
export function mountReact<S extends StandardSchemaV1>(
  comp: Composition<S>,
  Component: ComponentType,
  options: MountReactOptions<StandardSchemaV1.InferOutput<S>> = {},
) {
  return mount<S, Root>(comp, {
    ...(options.sizeIndex !== undefined ? { sizeIndex: options.sizeIndex } : {}),
    async setup(env) {
      await options.setup?.(env);
      return createRoot(env.root);
    },
    render({ state: root, frame, subframe, fps, width, height, durationInFrames, props }) {
      const value: Timeline = {
        // Fractional only for motion-blur sub-samples.
        frame: frame + subframe,
        fps: fps.toNumber(),
        from: 0,
        durationInFrames: Infinity,
        width,
        height,
        totalFrames: durationInFrames,
        props,
      };
      flushSync(() =>
        root.render(
          <TimelineContext.Provider value={value}>
            <Component />
          </TimelineContext.Provider>,
        ),
      );
    },
  });
}
