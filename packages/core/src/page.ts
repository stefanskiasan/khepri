/**
 * The page protocol between adapters (running in the browser) and the Rust
 * engine. Version 1. Keep in sync with `engine/crates/khepri-render`.
 */

import type { AudioClip } from './audio.ts';
import type { TimelineMarkers } from './timeline.ts';

export const PAGE_PROTOCOL = 1 as const;

export interface PageMeta {
  readonly id: string;
  /** Frame rate as [numerator, denominator]. */
  readonly fps: readonly [number, number];
  readonly durationInFrames: number;
  readonly width: number;
  readonly height: number;
  /** Labels of all sizes the composition offers ("16:9", "1080x1920"). */
  readonly sizes?: readonly string[];
}

export interface KhepriPage {
  readonly protocol: typeof PAGE_PROTOCOL;
  readonly meta: PageMeta;
  /** Resolves when assets, fonts and props are ready. */
  readonly ready: Promise<void>;
  /**
   * Draws `frame` and resolves once it is fully painted. `subframe` (0 ≤ s < 1)
   * is a fraction of a frame, used for motion blur.
   */
  seek(frame: number, subframe?: number): Promise<void>;
  /** Declared audio clips with absolute `src` URLs (read after rendering). */
  readonly audio?: readonly AudioClip[];
  /** Declared named sequences and captions (read after rendering, for OTIO export). */
  readonly timeline?: TimelineMarkers;
}

declare global {
  interface Window {
    __khepri?: KhepriPage;
    /** Injected by the engine before any page script runs. */
    readonly __khepriProps?: unknown;
    /** Size to render (label or index), injected by the engine (`--size`). */
    readonly __khepriSize?: string;
  }
}
