/**
 * The README hero, made with Khepri itself (a seamless 4-second loop).
 *   npm run khepri -- render docs/media/hero.tsx -o docs/media/hero.gif
 */

import { defineComposition, Easing, interpolate } from '@khepri-video/core';
import { loadInter } from '@khepri-video/fonts';
import { AbsoluteFill, mountReact, useCurrentFrame, useVideoConfig } from '@khepri-video/react';

const any = { '~standard': { version: 1 as const, vendor: 'none', validate: (v: unknown) => ({ value: v }) } };

const FRAMES = 96;
const composition = defineComposition({
  id: 'khepri-hero',
  schema: any,
  defaultProps: {},
  fps: 24,
  durationInFrames: FRAMES,
  size: { width: 1200, height: 400 },
});

const BG = '#0d0e16';
const SUN = '#ffb000';
const ADAPTERS = ['React', 'HTML + CSS', 'TypeScript'];

function Hero() {
  const frame = useCurrentFrame();
  const { width, height } = useVideoConfig();
  const p = frame / FRAMES; // 0 → 1, loops
  // The sun rolls along the track and wraps around: frame 96 = frame 0.
  const track = { x: 680, y: 290, w: 440 };
  const sunX = track.x + p * track.w;
  const q = (p + 0.06) % 1; // so that frame 0 (the GIF's still) shows a word
  const slot = Math.floor(q * ADAPTERS.length);
  const local = q * ADAPTERS.length - slot;
  const show = interpolate(local, [0, 0.15, 0.85, 1], [0, 1, 1, 0], { easing: Easing.inOutCubic });
  return (
    <AbsoluteFill style={{ background: BG, fontFamily: 'Inter', color: '#fff' }}>
      <div style={{ position: 'absolute', left: 80, top: 92 }}>
        <div style={{ fontSize: 112, fontWeight: 800, letterSpacing: '-0.045em', lineHeight: 1 }}>
          Khepri<span style={{ color: SUN }}>.</span>
        </div>
        <div style={{ marginTop: 22, fontSize: 30, color: '#a9adbd', lineHeight: 1.35 }}>
          Deterministic video from code.
          <br />
          Sandboxed. Agent-ready. Apache-2.0.
        </div>
      </div>

      <div style={{ position: 'absolute', left: track.x, top: 92, fontSize: 30, color: '#a9adbd' }}>
        Write it in{' '}
        <span style={{ color: '#fff', fontWeight: 700, opacity: show, display: 'inline-block', transform: `translateY(${(1 - show) * 10}px)` }}>
          {ADAPTERS[slot]}
        </span>
      </div>
      <div style={{ position: 'absolute', left: track.x, top: 140, fontSize: 30, color: '#a9adbd' }}>
        get <span style={{ color: '#fff', fontWeight: 700 }}>the same pixels</span>, every render.
      </div>

      <svg width={width} height={height} style={{ position: 'absolute', inset: 0 }}>
        {/* Film-strip track: one tick per 4 frames. */}
        {Array.from({ length: FRAMES / 4 + 1 }, (_, i) => {
          const x = track.x + (i / (FRAMES / 4)) * track.w;
          const passed = x <= sunX;
          return <line key={i} x1={x} x2={x} y1={track.y + 34} y2={track.y + (i % 6 === 0 ? 52 : 44)} stroke={passed ? '#ffffff88' : '#ffffff2e'} strokeWidth={2} />;
        })}
        <line x1={track.x} x2={track.x + track.w} y1={track.y + 26} y2={track.y + 26} stroke="#ffffff2e" strokeWidth={2} />
        <line x1={track.x} x2={sunX} y1={track.y + 26} y2={track.y + 26} stroke={SUN} strokeWidth={3} />
        {/* The sun, rolling: its rays turn with the distance travelled. */}
        <g transform={`translate(${sunX}, ${track.y - 6}) rotate(${p * 360})`}>
          {Array.from({ length: 8 }, (_, i) => (
            <line key={i} x1={0} y1={-24} x2={0} y2={-31} stroke={SUN} strokeWidth={4} strokeLinecap="round" transform={`rotate(${i * 45})`} />
          ))}
          <circle r={18} fill={SUN} />
        </g>
      </svg>
      <div style={{ position: 'absolute', left: track.x, top: track.y + 62, fontSize: 24, color: '#7d8193', fontVariantNumeric: 'tabular-nums' }}>
        frame {String(frame).padStart(2, '0')} / {FRAMES}
      </div>
    </AbsoluteFill>
  );
}

mountReact(composition, Hero, { setup: () => loadInter() });
