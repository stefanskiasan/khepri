/**
 * Animation primitives. All are pure functions of their inputs — never of a
 * clock — so every frame is reproducible.
 */

export type Easing = (t: number) => number;

export const Easing = {
  linear: ((t) => t) as Easing,
  inQuad: ((t) => t * t) as Easing,
  outQuad: ((t) => 1 - (1 - t) * (1 - t)) as Easing,
  inOutQuad: ((t) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2)) as Easing,
  outCubic: ((t) => 1 - (1 - t) ** 3) as Easing,
  inOutCubic: ((t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2)) as Easing,
  outExpo: ((t) => (t === 1 ? 1 : 1 - 2 ** (-10 * t))) as Easing,
  /** Cubic Bézier easing like CSS `cubic-bezier(x1, y1, x2, y2)`. */
  bezier(x1: number, y1: number, x2: number, y2: number): Easing {
    const a = (p1: number, p2: number) => 1 - 3 * p2 + 3 * p1;
    const b = (p1: number, p2: number) => 3 * p2 - 6 * p1;
    const c = (p1: number) => 3 * p1;
    const at = (t: number, p1: number, p2: number) => ((a(p1, p2) * t + b(p1, p2)) * t + c(p1)) * t;
    const slope = (t: number, p1: number, p2: number) =>
      3 * a(p1, p2) * t * t + 2 * b(p1, p2) * t + c(p1);
    return (x) => {
      if (x <= 0) return 0;
      if (x >= 1) return 1;
      let t = x;
      for (let i = 0; i < 8; i++) {
        const s = slope(t, x1, x2);
        if (Math.abs(s) < 1e-7) break;
        t -= (at(t, x1, x2) - x) / s;
      }
      return at(t, y1, y2);
    };
  },
};

export interface InterpolateOptions {
  easing?: Easing;
  /** Clamp outside the input range (default: true on both sides). */
  clamp?: boolean;
}

/**
 * Maps `value` from `input` to `output` piecewise-linearly (with easing per
 * segment). Ranges must have equal length >= 2 and strictly increasing input.
 */
export function interpolate(
  value: number,
  input: readonly number[],
  output: readonly number[],
  { easing = Easing.linear, clamp = true }: InterpolateOptions = {},
): number {
  if (input.length < 2 || input.length !== output.length) {
    throw new RangeError('interpolate: input and output need the same length (>= 2)');
  }
  for (let i = 1; i < input.length; i++) {
    if (!(input[i]! > input[i - 1]!)) throw new RangeError('interpolate: input must be strictly increasing');
  }
  let seg = input.length - 2;
  for (let i = 1; i < input.length; i++) {
    if (value <= input[i]!) {
      seg = i - 1;
      break;
    }
  }
  const x0 = input[seg]!;
  const x1 = input[seg + 1]!;
  let t = (value - x0) / (x1 - x0);
  if (clamp) t = Math.min(1, Math.max(0, t));
  const e = t >= 0 && t <= 1 ? easing(t) : t;
  return output[seg]! + (output[seg + 1]! - output[seg]!) * e;
}

export interface SpringConfig {
  /** Seconds since the spring started. */
  time: number;
  from?: number;
  to?: number;
  stiffness?: number;
  damping?: number;
  mass?: number;
}

/**
 * Closed-form damped spring (no integration, no clock): the same `time`
 * always yields the same value, independent of frame rate.
 */
export function spring({ time, from = 0, to = 1, stiffness = 170, damping = 26, mass = 1 }: SpringConfig): number {
  if (time <= 0) return from;
  const w0 = Math.sqrt(stiffness / mass);
  const zeta = damping / (2 * Math.sqrt(stiffness * mass));
  const x0 = from - to;
  let x: number;
  if (zeta < 1) {
    const wd = w0 * Math.sqrt(1 - zeta * zeta);
    x = Math.exp(-zeta * w0 * time) * (x0 * Math.cos(wd * time) + ((zeta * w0 * x0) / wd) * Math.sin(wd * time));
  } else if (zeta === 1) {
    x = Math.exp(-w0 * time) * (x0 + w0 * x0 * time);
  } else {
    const s = Math.sqrt(zeta * zeta - 1);
    const r1 = -w0 * (zeta - s);
    const r2 = -w0 * (zeta + s);
    const c2 = (r1 * x0) / (r1 - r2);
    const c1 = x0 - c2;
    x = c1 * Math.exp(r1 * time) + c2 * Math.exp(r2 * time);
  }
  return to + x;
}

/** Deterministic PRNG (mulberry32 over a string hash) — use instead of Math.random. */
export function random(seed: string | number): number {
  let h = 2166136261 >>> 0;
  for (const ch of String(seed)) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 16777619) >>> 0;
  }
  let t = (h + 0x6d2b79f5) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
