/**
 * @khepri/react — write compositions as React components.
 *
 * Each frame is rendered synchronously (flushSync) with the frame in context,
 * so components are pure functions of `useCurrentFrame()`. Use hooks freely,
 * but don't drive animation with effects, timers or state.
 */

import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  type ComponentType,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { audio, withHold, type Composition, type StandardSchemaV1 } from '@khepri/core';
import { createVideo, mount, type Env, type VideoHandle } from '@khepri/vanilla';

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
  return { fps: t.fps, width: t.width, height: t.height, durationInFrames: t.totalFrames };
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
}

/** Shows children only during [from, from + duration); time restarts at 0 inside. */
export function Sequence({ from = 0, durationInFrames = Infinity, children, style, layout = 'absolute-fill' }: SequenceProps) {
  const t = useTimeline();
  const start = t.from + from;
  const local = t.frame - start;
  const parentEnd = t.from + t.durationInFrames;
  const duration = Math.min(durationInFrames, parentEnd - start);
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
