/**
 * Transition presentations: pure functions from progress to CSS. They work
 * with any adapter (apply the returned style to an element) and power
 * <TransitionSeries> in @khepri-video/react. Deterministic by construction.
 */

import { Easing } from './animate.ts';

export interface TransitionStyle {
  opacity?: number;
  transform?: string;
  clipPath?: string;
}

/**
 * A presentation maps `progress` (0 → 1 across the transition) to styles for
 * the scene that is leaving (`exiting`) and the one arriving (`entering`).
 */
export type Presentation = (progress: number) => { exiting: TransitionStyle; entering: TransitionStyle };

export type Direction = 'left' | 'right' | 'up' | 'down';

const clamp01 = (p: number) => Math.min(1, Math.max(0, p));

const offset = (dir: Direction, amount: number): string => {
  const pct = `${amount * 100}%`;
  const neg = `${-amount * 100}%`;
  switch (dir) {
    case 'left':
      return `translateX(${neg})`;
    case 'right':
      return `translateX(${pct})`;
    case 'up':
      return `translateY(${neg})`;
    case 'down':
      return `translateY(${pct})`;
  }
};

/** Cross-fade. */
export const fade = (): Presentation => (p) => {
  const t = clamp01(p);
  return { exiting: { opacity: 1 - t }, entering: { opacity: t } };
};

/** The new scene pushes the old one out in `direction`. */
export const slide = (direction: Direction = 'left'): Presentation => (p) => {
  const t = Easing.inOutCubic(clamp01(p));
  const opposite: Record<Direction, Direction> = { left: 'right', right: 'left', up: 'down', down: 'up' };
  return {
    exiting: { transform: offset(direction, t) },
    entering: { transform: offset(opposite[direction], 1 - t) },
  };
};

/** The new scene is revealed by a straight edge moving in `direction`. */
export const wipe = (direction: Direction = 'left'): Presentation => (p) => {
  const t = clamp01(p) * 100;
  const hidden: Record<Direction, string> = {
    left: `inset(0 0 0 ${100 - t}%)`,
    right: `inset(0 ${100 - t}% 0 0)`,
    up: `inset(${100 - t}% 0 0 0)`,
    down: `inset(0 0 ${100 - t}% 0)`,
  };
  return { exiting: {}, entering: { clipPath: hidden[direction] } };
};

/** Old scene zooms out and fades while the new one zooms in from 110%. */
export const zoom = (): Presentation => (p) => {
  const t = Easing.inOutCubic(clamp01(p));
  return {
    exiting: { opacity: 1 - t, transform: `scale(${1 - 0.15 * t})` },
    entering: { opacity: t, transform: `scale(${1.1 - 0.1 * t})` },
  };
};

/** A circle grows from the centre to reveal the new scene. */
export const iris = (): Presentation => (p) => {
  const t = Easing.inOutCubic(clamp01(p));
  // 71% radius covers the corners of any aspect ratio.
  return { exiting: {}, entering: { clipPath: `circle(${t * 71}% at 50% 50%)` } };
};

/** Converts a style to a CSS declaration string (handy for vanilla/HTML). */
export function styleToCss(style: TransitionStyle): string {
  return [
    style.opacity !== undefined ? `opacity: ${style.opacity}` : '',
    style.transform ? `transform: ${style.transform}` : '',
    style.clipPath ? `clip-path: ${style.clipPath}` : '',
  ]
    .filter(Boolean)
    .join('; ');
}
