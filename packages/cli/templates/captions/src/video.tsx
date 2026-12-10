/**
 * A vertical talking-head clip with word-by-word captions (Reels, TikTok,
 * Shorts). The captions come from src/transcript.srt; words pop in as they
 * are spoken and the current word is highlighted.
 *
 *   npm run studio
 *   npm run render                                   → out/video.mp4 (9:16)
 *   npx khepri render src/video.tsx -o out/square.mp4 --size 1:1
 *
 * Make it yours:
 * - Transcript: edit transcript.srt, or use word timings from whisper.cpp:
 *     import json from './talk.json';  const captions = fromWhisperJson(json);
 * - Footage: put your clip in src/ and replace <Speaker /> with
 *     <Video src={clip} />   (import clip from './talk.mp4'; import { Video } from '@khepri-video/react')
 *   Its sound is mixed in automatically. Set durationInFrames to the clip's length.
 */

import type { CSSProperties } from 'react';
import { z } from 'zod';
import { type Caption, captionAt, defineComposition, Easing, interpolate, paginate, parseSubtitles, random, spring } from '@khepri-video/core';
import { loadInter } from '@khepri-video/fonts';
import { AbsoluteFill, mountReact, useProps, useTime, useVideoConfig } from '@khepri-video/react';
import transcript from './transcript.srt';

const schema = z.object({
  speaker: z.string().max(32),
  handle: z.string().max(32),
  accent: z.string().regex(/^#[0-9a-f]{6}$/i),
});
type Props = z.infer<typeof schema>;

const composition = defineComposition({
  id: '{{ID}}',
  schema,
  defaultProps: { speaker: 'Mira Okafor', handle: '@mira.makes', accent: '#ffd23f' },
  fps: 30,
  durationInFrames: 360, // 12 s — match your transcript or clip
  size: ['9:16', '1:1'],
});

/** Short pages of 2–4 words read best on a phone. */
const pages = paginate(parseSubtitles(transcript), { maxChars: 22, maxDuration: 2.4 });
const words = pages.flatMap((p) => p.words ?? []);

/** The page on screen: held through short pauses so captions don't blink. */
function pageAt(t: number): Caption | undefined {
  const exact = captionAt(pages, t);
  if (exact) return exact;
  const prev = pages.filter((p) => p.start <= t).at(-1);
  return prev && t - prev.end < 0.5 ? prev : undefined;
}

/** 0..1 "loudness" from the word timings: up at each word, down in pauses. */
function voice(t: number): number {
  let v = 0;
  for (const w of words) {
    const up = interpolate(t, [w.start - 0.05, w.start + 0.05], [0, 1]);
    const down = interpolate(t, [w.end, w.end + 0.15], [1, 0]);
    v = Math.max(v, Math.min(up, down));
  }
  return v;
}

function useLayout() {
  const { width, height } = useVideoConfig();
  const u = Math.min(width, height) / 1080;
  const portrait = height / width > 1.6;
  // 9:16: stay clear of the platform UI (top 10 %, bottom 20 %, right 15 %).
  const safe = portrait
    ? { top: 0.12 * height, bottom: 0.22 * height, left: 0.07 * width, right: 0.16 * width }
    : { top: 70 * u, bottom: 70 * u, left: 70 * u, right: 70 * u };
  return { width, height, u, portrait, safe };
}

function Backdrop() {
  const { accent } = useProps<Props>();
  const t = useTime();
  const x = 50 + Math.sin(t * 0.4) * 12;
  return (
    <AbsoluteFill
      style={{
        background: [
          `radial-gradient(70% 45% at ${x}% 34%, ${accent}33, transparent 70%)`,
          'radial-gradient(90% 60% at 10% 100%, #ff4d8d40, transparent 70%)',
          'linear-gradient(170deg, #1d1033, #120a1f 60%, #0b0714)',
        ].join(','),
      }}
    />
  );
}

/** A stand-in for footage: an avatar that pulses with the voice. */
function Speaker() {
  const { speaker, handle, accent } = useProps<Props>();
  const { width, height, u, portrait, safe } = useLayout();
  const t = useTime();
  const v = voice(t);
  const appear = spring({ time: t, damping: 18 });
  const size = (portrait ? 380 : 220) * u;
  const k = size / (380 * u); // rays scale with the avatar
  const cx = width / 2 - (safe.right - safe.left) / 2;
  const cy = height * (portrait ? 0.34 : 0.27);
  const bars = 48;
  const initials = speaker
    .split(/\s+/)
    .map((s) => s[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
  return (
    <AbsoluteFill style={{ opacity: appear }}>
      <svg width={width} height={height} style={{ position: 'absolute', inset: 0 }}>
        {Array.from({ length: bars }, (_, i) => {
          const a = (i / bars) * Math.PI * 2 - Math.PI / 2;
          // Stable per-bar character + smooth motion: deterministic, no Math.random().
          const wobble = 0.12 + 0.88 * (0.5 + 0.5 * Math.sin(t * (7 + random(`f${i}`) * 9) + random(`p${i}`) * 6.28)) ** 2;
          const len = (12 + 110 * v * wobble) * u * k * appear;
          const r0 = size / 2 + 26 * u * k;
          return (
            <line
              key={i}
              x1={cx + Math.cos(a) * r0}
              y1={cy + Math.sin(a) * r0}
              x2={cx + Math.cos(a) * (r0 + len)}
              y2={cy + Math.sin(a) * (r0 + len)}
              stroke={accent}
              strokeOpacity={0.35 + 0.5 * v}
              strokeWidth={9 * u * k}
              strokeLinecap="round"
            />
          );
        })}
      </svg>
      <div
        style={{
          position: 'absolute',
          left: cx - size / 2,
          top: cy - size / 2,
          width: size,
          height: size,
          borderRadius: '50%',
          background: `linear-gradient(150deg, ${accent}, #ff4d8d)`,
          boxShadow: `0 0 ${(40 + 60 * v) * u}px ${accent}55, inset 0 ${-20 * u}px ${60 * u}px #0000002e`,
          transform: `scale(${(0.85 + 0.15 * appear) * (1 + 0.025 * v)})`,
          display: 'grid',
          placeItems: 'center',
          color: '#1a0f26',
          fontSize: size * 0.34,
          fontWeight: 800,
          letterSpacing: '-0.04em',
        }}
      >
        {initials}
      </div>
      <div
        style={{
          position: 'absolute',
          left: safe.left,
          right: safe.right,
          top: cy + size / 2 + 175 * u * k,
          textAlign: 'center',
          transform: `translateY(${(1 - appear) * 20 * u}px)`,
        }}
      >
        <div style={{ fontSize: 44 * u, fontWeight: 700, color: '#fff', letterSpacing: '-0.02em' }}>{speaker}</div>
        <div style={{ marginTop: 6 * u, fontSize: 32 * u, color: '#ffffff99' }}>{handle}</div>
      </div>
    </AbsoluteFill>
  );
}

function Captions() {
  const { accent } = useProps<Props>();
  const { height, u, portrait, safe } = useLayout();
  const t = useTime();
  const page = pageAt(t);
  if (!page) return null;
  const box: CSSProperties = {
    position: 'absolute',
    left: safe.left,
    right: safe.right,
    top: portrait ? height * 0.6 : height * 0.66,
    display: 'flex',
    flexWrap: 'wrap',
    justifyContent: 'center',
    alignContent: 'flex-start',
    gap: `${4 * u}px ${2 * u}px`,
    textAlign: 'center',
  };
  return (
    <div style={box}>
      {(page.words ?? []).map((w, i) => {
        const pop = spring({ time: t - w.start, damping: 13, stiffness: 320 });
        const active = t >= w.start && t < w.end + 0.06;
        const hi = active ? interpolate(t - w.start, [0, 0.08], [0, 1], { easing: Easing.outCubic }) : 0;
        return (
          <span
            key={`${page.start}-${i}`}
            style={{
              display: 'inline-block',
              padding: `${2 * u}px ${18 * u}px ${8 * u}px`,
              borderRadius: 18 * u,
              fontSize: (portrait ? 104 : 72) * u,
              fontWeight: 850,
              lineHeight: 1.12,
              letterSpacing: '-0.025em',
              color: hi > 0.5 ? '#1a0f26' : '#fff',
              background: hi > 0 ? `${accent}${Math.round(hi * 255).toString(16).padStart(2, '0')}` : 'transparent',
              textShadow: hi > 0.5 ? 'none' : `0 ${6 * u}px ${28 * u}px #00000080`,
              opacity: t < w.start - 0.02 ? 0 : Math.min(1, pop * 1.6),
              transform: `translateY(${(1 - pop) * 26 * u}px) scale(${0.82 + 0.18 * pop + 0.04 * hi})`,
            }}
          >
            {w.text}
          </span>
        );
      })}
    </div>
  );
}

function ProgressBar() {
  const { accent } = useProps<Props>();
  const { width, height, u, portrait, safe } = useLayout();
  const t = useTime();
  const { durationInFrames, fps } = useVideoConfig();
  const p = t / (durationInFrames / fps);
  const y = portrait ? height - safe.bottom + 60 * u : height - 36 * u;
  const w = width - safe.left - safe.right;
  return (
    <div style={{ position: 'absolute', left: safe.left, top: y, width: w, height: 8 * u, borderRadius: 4 * u, background: '#ffffff1f' }}>
      <div style={{ width: w * p, height: '100%', borderRadius: 4 * u, background: accent }} />
    </div>
  );
}

function Video() {
  return (
    <AbsoluteFill style={{ fontFamily: 'Inter', fontFeatureSettings: '"cv11"' }}>
      <Backdrop />
      <Speaker />
      <Captions />
      <ProgressBar />
    </AbsoluteFill>
  );
}

mountReact(composition, Video, { setup: () => loadInter() });
