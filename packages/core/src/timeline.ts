/**
 * Timeline structure for editors: compositions (or adapters) declare named
 * sequences and the captions they show, and the engine exports them with the
 * render (`khepri render --otio`) so the video opens as an editable timeline.
 * Like audio, declarations may happen while rendering any frame; identical
 * ones are merged.
 */

import type { Caption } from './captions.ts';

/** A named section of the composition, in composition frames. */
export interface SequenceMarker {
  readonly name: string;
  /** Absolute start frame. */
  readonly from: number;
  readonly durationInFrames: number;
}

/** A caption on the composition clock (seconds). */
export interface CaptionMarker {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

export interface TimelineMarkers {
  readonly sequences: readonly SequenceMarker[];
  readonly captions: readonly CaptionMarker[];
}

const sequences: SequenceMarker[] = [];
const captions: CaptionMarker[] = [];
const seen = new Set<string>();
// Caption arrays are usually re-declared every frame: skip them by identity.
const seenArrays = new WeakMap<readonly Caption[], Set<string>>();

/** Declares a named sequence (shown as a marker in editors). */
export function markSequence(marker: SequenceMarker): void {
  const { name, from, durationInFrames } = marker;
  if (typeof name !== 'string' || name.trim() === '') throw new TypeError('markSequence(): name is required');
  if (!Number.isSafeInteger(from) || from < 0) throw new RangeError(`markSequence(): from must be a frame >= 0, got ${from}`);
  if (!Number.isSafeInteger(durationInFrames) || durationInFrames <= 0) {
    throw new RangeError(`markSequence(): durationInFrames must be a positive integer, got ${durationInFrames}`);
  }
  const m: SequenceMarker = Object.freeze({ name, from, durationInFrames });
  const key = `s${JSON.stringify(m)}`;
  if (seen.has(key)) return;
  seen.add(key);
  sequences.push(m);
}

export interface MarkCaptionsOptions {
  /** Composition seconds at which caption time 0 lies (e.g. the sequence start). Default 0. */
  readonly offset?: number;
  /** Captions are cut off at this composition time (e.g. the sequence end). */
  readonly end?: number;
}

/** Declares the captions a composition shows (exported as caption markers). */
export function markCaptions(list: readonly Caption[], { offset = 0, end = Infinity }: MarkCaptionsOptions = {}): void {
  if (!Number.isFinite(offset)) throw new RangeError(`markCaptions(): offset must be finite, got ${offset}`);
  const optionsKey = `${offset}|${end}`;
  let done = seenArrays.get(list);
  if (done?.has(optionsKey)) return;
  if (!done) seenArrays.set(list, (done = new Set()));
  done.add(optionsKey);
  for (const c of list) {
    const start = Math.max(0, c.start + offset);
    const stop = Math.min(end, c.end + offset);
    if (!(stop > start) || !c.text) continue;
    const m: CaptionMarker = Object.freeze({ text: c.text, start, end: stop });
    const key = `c${JSON.stringify(m)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    captions.push(m);
  }
}

/** Everything declared so far (in declaration order). */
export function timelineMarkers(): TimelineMarkers {
  return { sequences, captions };
}
