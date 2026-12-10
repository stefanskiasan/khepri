/**
 * A 15-second product promo: brand reveal → feature cards → call to action.
 * One composition, two layouts: 16:9 (YouTube, websites) and 9:16 (Reels,
 * TikTok, Shorts). Everything on screen is a prop — change the copy with
 * `--props`, or edit the defaults below.
 *
 *   npm run studio                          live preview
 *   npm run render                          → out/video.mp4 (16:9)
 *   npx khepri render src/video.tsx -o out/promo.mp4 --size all
 */

import type { CSSProperties, ReactNode } from 'react';
import { z } from 'zod';
import { defineComposition, Easing, interpolate, spring } from '@khepri-video/core';
import { loadInter } from '@khepri-video/fonts';
import { AbsoluteFill, mountReact, Sequence, useProps, useTime, useVideoConfig } from '@khepri-video/react';

const schema = z.object({
  brand: z.string().min(1).max(20),
  tagline: z.string().max(60),
  eyebrow: z.string().max(32),
  headline: z.string().max(48),
  features: z
    .array(z.object({ icon: z.enum(['bolt', 'layers', 'shield', 'spark']), title: z.string().max(28), body: z.string().max(80) }))
    .min(1)
    .max(4),
  cta: z.string().min(1).max(28),
  note: z.string().max(48),
  url: z.string().max(32),
  accent: z.string().regex(/^#[0-9a-f]{6}$/i),
});
type Props = z.infer<typeof schema>;

const composition = defineComposition({
  id: '{{ID}}',
  schema,
  defaultProps: {
    brand: 'Lumen',
    tagline: 'Notes that keep up with you.',
    eyebrow: 'Why Lumen',
    headline: 'Everything in one calm place.',
    features: [
      { icon: 'bolt', title: 'Instant capture', body: 'Jot it down in a keystroke, from anywhere.' },
      { icon: 'layers', title: 'Linked by default', body: 'Ideas connect themselves as you write.' },
      { icon: 'shield', title: 'Private by design', body: 'End-to-end encrypted. Yours alone.' },
    ],
    cta: 'Start free today',
    note: 'No credit card required',
    url: 'lumen.app',
    accent: '#7c6cff',
  },
  fps: 30,
  durationInFrames: 450, // 15 s: intro 0–125, features 125–335, call to action 335–450
  size: ['16:9', '9:16'], // npm run render -- --size 9:16, or --size all
});

const INK = '#0b0c14';

/** Shared layout numbers: `u` is one "pixel" of a 1080p design. */
function useLayout() {
  const { width, height } = useVideoConfig();
  const vertical = height > width;
  const u = Math.min(width, height) / 1080;
  // 9:16 keeps text out of the platform UI (captions, buttons, profile).
  const pad: CSSProperties = vertical
    ? { padding: `${0.12 * height}px ${0.15 * width}px ${0.22 * height}px ${0.08 * width}px` }
    : { padding: `${110 * u}px ${150 * u}px` };
  return { width, height, vertical, u, pad };
}

/** 0 → 1 with a gentle, slightly springy settle. */
const enter = (t: number, delay = 0, damping = 20) => spring({ time: t - delay, damping, stiffness: 140 });

function Backdrop() {
  const { accent } = useProps<Props>();
  const t = useTime();
  const { u } = useLayout();
  const a = 50 + Math.sin(t * 0.35) * 18;
  const b = 30 + Math.cos(t * 0.27) * 14;
  return (
    <AbsoluteFill style={{ background: INK }}>
      <AbsoluteFill
        style={{
          background: [
            `radial-gradient(60% 55% at ${a}% ${b}%, ${accent}55, transparent 70%)`,
            `radial-gradient(50% 50% at ${100 - a}% ${100 - b * 0.6}%, #19c3ff2e, transparent 70%)`,
            `radial-gradient(80% 60% at 50% 120%, ${accent}30, transparent 70%)`,
          ].join(','),
        }}
      />
      {/* A faint grid that fades out towards the edges. */}
      <AbsoluteFill
        style={{
          backgroundImage:
            'linear-gradient(#ffffff0d 1px, transparent 1px), linear-gradient(90deg, #ffffff0d 1px, transparent 1px)',
          backgroundSize: `${72 * u}px ${72 * u}px`,
          backgroundPosition: `0 ${-t * 6 * u}px`,
          maskImage: 'radial-gradient(70% 70% at 50% 45%, #000, transparent)',
        }}
      />
    </AbsoluteFill>
  );
}

function Logo({ size }: { size: number }) {
  const { accent } = useProps<Props>();
  return (
    <div
      style={{
        width: size,
        height: size,
        borderRadius: size * 0.28,
        background: `linear-gradient(140deg, ${accent}, #19c3ff)`,
        boxShadow: `0 ${size * 0.15}px ${size * 0.5}px ${accent}66, inset 0 1px 0 #ffffff55`,
        display: 'grid',
        placeItems: 'center',
        flex: 'none',
      }}
    >
      <div style={{ width: size * 0.36, height: size * 0.36, borderRadius: '50%', background: '#fff', boxShadow: `0 0 ${size * 0.3}px #ffffffaa` }} />
    </div>
  );
}

function Icon({ name, size, color }: { name: Props['features'][number]['icon']; size: number; color: string }) {
  const paths: Record<typeof name, ReactNode> = {
    bolt: <path d="M13 2 4 14h7l-1 8 9-12h-7z" />,
    layers: (
      <>
        <path d="m12 3 9 5-9 5-9-5z" />
        <path d="m3 13 9 5 9-5" />
      </>
    ),
    shield: (
      <>
        <path d="M12 3 4 6v6c0 4.5 3.4 8 8 9 4.6-1 8-4.5 8-9V6z" />
        <path d="m8.5 12 2.5 2.5 4.5-5" />
      </>
    ),
    spark: <path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M18 6l-2.5 2.5M8.5 15.5 6 18" />,
  };
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      {paths[name]}
    </svg>
  );
}

// ---- scene 1: brand reveal -------------------------------------------------------

function Intro() {
  const { brand, tagline } = useProps<Props>();
  const { u, pad, vertical } = useLayout();
  const t = useTime();
  const mark = enter(t, 0.1, 13);
  const line = interpolate(t, [0.9, 1.6], [0, 1], { easing: Easing.outExpo });
  const tag = enter(t, 1.1, 24);
  const letters = [...brand];
  return (
    <AbsoluteFill style={{ ...pad, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', textAlign: 'center' }}>
      <div style={{ transform: `scale(${mark}) rotate(${(1 - mark) * -25}deg)`, opacity: Math.min(1, mark * 2) }}>
        <Logo size={150 * u} />
      </div>
      <h1
        style={{
          margin: `${48 * u}px 0 0`,
          fontSize: (vertical ? 170 : 200) * u,
          fontWeight: 800,
          letterSpacing: '-0.045em',
          lineHeight: 1.05,
          color: '#fff',
          whiteSpace: 'nowrap',
        }}
      >
        {letters.map((ch, i) => {
          const p = enter(t, 0.35 + i * 0.045, 18);
          return (
            <span key={i} style={{ display: 'inline-block', opacity: Math.min(1, p * 1.5), transform: `translateY(${(1 - p) * 70 * u}px)`, filter: `blur(${(1 - Math.min(1, p)) * 12 * u}px)` }}>
              {ch === ' ' ? ' ' : ch}
            </span>
          );
        })}
      </h1>
      <div style={{ width: 120 * u * line, height: 4 * u, borderRadius: 2 * u, background: '#ffffff55', margin: `${28 * u}px 0` }} />
      <p style={{ margin: 0, fontSize: 52 * u, fontWeight: 450, color: '#ffffffb8', letterSpacing: '-0.01em', opacity: tag, transform: `translateY(${(1 - tag) * 24 * u}px)`, textWrap: 'balance' }}>
        {tagline}
      </p>
    </AbsoluteFill>
  );
}

// ---- scene 2: features -------------------------------------------------------------

function Features() {
  const { eyebrow, headline, features, accent } = useProps<Props>();
  const { u, pad, vertical } = useLayout();
  const t = useTime();
  const head = enter(t, 0.15, 22);
  // After the cards are in, a highlight walks across them, one per second.
  const spotlight = interpolate(t, [2.4, 2.4 + features.length], [0, features.length], { clamp: true });
  return (
    <AbsoluteFill style={{ ...pad, display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: (vertical ? 56 : 72) * u }}>
      <div style={{ opacity: head, transform: `translateY(${(1 - head) * 30 * u}px)` }}>
        <div style={{ fontSize: 30 * u, fontWeight: 700, letterSpacing: '0.18em', textTransform: 'uppercase', color: accent, filter: 'brightness(1.35)' }}>{eyebrow}</div>
        <h2 style={{ margin: `${18 * u}px 0 0`, fontSize: (vertical ? 84 : 88) * u, fontWeight: 750, letterSpacing: '-0.035em', lineHeight: 1.04, color: '#fff', textWrap: 'balance' }}>{headline}</h2>
      </div>
      <div style={{ display: 'flex', flexDirection: vertical ? 'column' : 'row', gap: (vertical ? 28 : 32) * u }}>
        {features.map((f, i) => {
          const p = enter(t, 0.55 + i * 0.16, 19);
          const lit = Math.max(0, 1 - Math.abs(spotlight - i - 0.5) * 1.6);
          return (
            <div
              key={i}
              style={{
                flex: 1,
                display: 'flex',
                flexDirection: vertical ? 'row' : 'column',
                alignItems: vertical ? 'center' : 'flex-start',
                gap: (vertical ? 32 : 36) * u,
                padding: (vertical ? 44 : 48) * u,
                borderRadius: 32 * u,
                background: `linear-gradient(160deg, #ffffff${lit > 0.01 ? '17' : '0f'}, #ffffff06)`,
                border: `${2 * u}px solid ${lit > 0.01 ? mix('#ffffff1f', accent, lit) : '#ffffff1f'}`,
                boxShadow: `0 ${30 * u}px ${80 * u}px #00000059, 0 0 ${60 * u * lit}px ${accent}${alpha(0.45 * lit)}`,
                opacity: Math.min(1, p * 1.4),
                transform: `translateY(${(1 - p) * 80 * u}px) scale(${1 + 0.025 * lit})`,
              }}
            >
              <div style={{ width: 88 * u, height: 88 * u, flex: 'none', borderRadius: 24 * u, display: 'grid', placeItems: 'center', background: `${accent}2e`, border: `${1.5 * u}px solid ${accent}55` }}>
                <Icon name={f.icon} size={46 * u} color="#fff" />
              </div>
              <div>
                <div style={{ fontSize: 42 * u, fontWeight: 700, letterSpacing: '-0.02em', color: '#fff', lineHeight: 1.15 }}>{f.title}</div>
                <div style={{ marginTop: 12 * u, fontSize: 31 * u, lineHeight: 1.4, color: '#ffffffa6', textWrap: 'pretty' }}>{f.body}</div>
              </div>
            </div>
          );
        })}
      </div>
    </AbsoluteFill>
  );
}

// ---- scene 3: call to action ----------------------------------------------------------

function CallToAction() {
  const { brand, cta, note, url, accent } = useProps<Props>();
  const { u, pad, vertical } = useLayout();
  const t = useTime();
  const top = enter(t, 0.05, 22);
  const big = enter(t, 0.2, 16);
  const btn = enter(t, 0.65, 14);
  const sub = enter(t, 0.9, 24);
  // A "click" at 2.2 s: the button dips and a shine sweeps across it.
  const press = 1 - 0.05 * Math.sin(Math.PI * interpolate(t, [2.2, 2.5], [0, 1]));
  const shine = interpolate(t, [2.3, 3.1], [-40, 140], { easing: Easing.inOutCubic });
  return (
    <AbsoluteFill style={{ ...pad, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', textAlign: 'center' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 22 * u, opacity: top, transform: `translateY(${(1 - top) * -20 * u}px)` }}>
        <Logo size={64 * u} />
        <span style={{ fontSize: 48 * u, fontWeight: 750, letterSpacing: '-0.03em', color: '#fff' }}>{brand}</span>
      </div>
      <h2
        style={{
          margin: `${56 * u}px 0 0`,
          fontSize: (vertical ? 116 : 150) * u,
          fontWeight: 800,
          letterSpacing: '-0.045em',
          lineHeight: 1.02,
          color: '#fff',
          textWrap: 'balance',
          opacity: Math.min(1, big * 1.3),
          transform: `scale(${0.92 + 0.08 * big})`,
        }}
      >
        {cta}
      </h2>
      <div
        style={{
          position: 'relative',
          overflow: 'hidden',
          marginTop: 64 * u,
          padding: `${30 * u}px ${64 * u}px`,
          borderRadius: 999,
          background: `linear-gradient(140deg, ${accent}, ${mix(accent, '#19c3ff', 0.55)})`,
          boxShadow: `0 ${20 * u}px ${70 * u}px ${accent}80, inset 0 1px 0 #ffffff66`,
          display: 'flex',
          alignItems: 'center',
          gap: 18 * u,
          opacity: Math.min(1, btn * 1.5),
          transform: `translateY(${(1 - btn) * 50 * u}px) scale(${press})`,
        }}
      >
        <span style={{ fontSize: 46 * u, fontWeight: 700, color: '#fff', letterSpacing: '-0.01em' }}>{url}</span>
        <svg width={40 * u} height={40 * u} viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round">
          <path d="M5 12h14M13 6l6 6-6 6" />
        </svg>
        <div style={{ position: 'absolute', inset: 0, background: `linear-gradient(100deg, transparent ${shine - 20}%, #ffffff66 ${shine}%, transparent ${shine + 20}%)` }} />
      </div>
      <p style={{ margin: `${36 * u}px 0 0`, fontSize: 34 * u, color: '#ffffff99', opacity: sub }}>{note}</p>
    </AbsoluteFill>
  );
}

// ---- helpers ---------------------------------------------------------------------------

/** Two-digit hex alpha for 0..1. */
function alpha(a: number): string {
  return Math.round(Math.min(1, Math.max(0, a)) * 255)
    .toString(16)
    .padStart(2, '0');
}

/** Mixes two #rrggbb(aa) colours. */
function mix(a: string, b: string, t: number): string {
  const parse = (c: string) => [1, 3, 5, 7].map((i) => (i < c.length ? parseInt(c.slice(i, i + 2), 16) : 255));
  const [x, y] = [parse(a), parse(b)];
  return `#${x.map((v, i) => alpha((v + (y[i]! - v) * t) / 255)).join('')}`;
}

/** A scene of `frames` length; it drifts up and fades out during its last 0.4 s. */
function Scene({ from, frames, children }: { from: number; frames?: number; children: ReactNode }) {
  return (
    <Sequence from={from} {...(frames ? { durationInFrames: frames } : {})}>
      <SceneExit frames={frames ?? Infinity}>{children}</SceneExit>
    </Sequence>
  );
}

function SceneExit({ frames, children }: { frames: number; children: ReactNode }) {
  const t = useTime();
  const { u } = useLayout();
  const end = frames / useVideoConfig().fps;
  const out = Number.isFinite(end) ? interpolate(t, [end - 0.4, end], [0, 1], { easing: Easing.inOutCubic }) : 0;
  return (
    <AbsoluteFill style={{ opacity: 1 - out, transform: `translateY(${-out * 40 * u}px)`, filter: out > 0 ? `blur(${out * 10 * u}px)` : undefined }}>
      {children}
    </AbsoluteFill>
  );
}

function Video() {
  return (
    <AbsoluteFill style={{ fontFamily: 'Inter', fontFeatureSettings: '"cv11", "ss01"' }}>
      <Backdrop />
      <Scene from={0} frames={125}>
        <Intro />
      </Scene>
      <Scene from={125} frames={210}>
        <Features />
      </Scene>
      <Scene from={335}>
        <CallToAction />
      </Scene>
    </AbsoluteFill>
  );
}

mountReact(composition, Video, { setup: () => loadInter() });
