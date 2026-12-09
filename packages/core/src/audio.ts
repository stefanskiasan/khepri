/**
 * Audio is declared, not played: compositions register clips and the engine
 * mixes them offline with sample accuracy (and normalizes loudness). Clips
 * may be registered during setup or while rendering any frame; identical
 * declarations are merged, so registering from render() every frame is fine.
 */

export interface AudioClip {
  /** URL of the audio (or video) file inside the bundle — import it. */
  readonly src: string;
  /** Composition time (seconds) at which the clip starts. Default 0. */
  readonly start?: number;
  /** Seconds skipped at the beginning of the file. Default 0. */
  readonly trimStart?: number;
  /** Play at most this many seconds. Default: until the file or video ends. */
  readonly duration?: number;
  /** Linear gain, 1 = unchanged. Default 1. */
  readonly volume?: number;
  /** Fade-in / fade-out lengths in seconds. Default 0. */
  readonly fadeIn?: number;
  readonly fadeOut?: number;
}

const clips: AudioClip[] = [];
const seen = new Set<string>();

function check(name: string, v: number | undefined, min = 0): void {
  if (v !== undefined && !(Number.isFinite(v) && v >= min)) {
    throw new RangeError(`audio(): ${name} must be a finite number >= ${min}, got ${v}`);
  }
}

/** Declares an audio clip for the final mix. */
export function audio(clip: AudioClip): void {
  if (typeof clip.src !== 'string' || clip.src.length === 0) throw new TypeError('audio(): src is required');
  check('start', clip.start);
  check('trimStart', clip.trimStart);
  check('duration', clip.duration);
  check('volume', clip.volume);
  check('fadeIn', clip.fadeIn);
  check('fadeOut', clip.fadeOut);
  const normalized: AudioClip = Object.freeze({
    src: clip.src,
    start: clip.start ?? 0,
    trimStart: clip.trimStart ?? 0,
    ...(clip.duration !== undefined ? { duration: clip.duration } : {}),
    volume: clip.volume ?? 1,
    fadeIn: clip.fadeIn ?? 0,
    fadeOut: clip.fadeOut ?? 0,
  });
  const key = JSON.stringify(normalized);
  if (seen.has(key)) return;
  seen.add(key);
  clips.push(normalized);
}

/** All declared clips (in declaration order). */
export function audioClips(): readonly AudioClip[] {
  return clips;
}
