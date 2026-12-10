/**
 * Khepri × React — sequences, a frame-exact video with sound, and music.
 *
 *   npx khepri render examples/react/video.tsx -o react.mp4 [--otio]
 */

import { z } from 'zod';
import { defineComposition, interpolate, spring, Easing } from '@khepri-video/core';
import { loadInter } from '@khepri-video/fonts';
import { AbsoluteFill, Audio, Sequence, Video, mountReact, useCurrentFrame, useProps, useTime, useVideoConfig } from '@khepri-video/react';
import clip from './assets/clip.mp4';
import music from './assets/music.m4a';

const composition = defineComposition({
  id: 'khepri-react',
  schema: z.object({ title: z.string(), accent: z.string() }),
  defaultProps: { title: 'Khepri × React', accent: '#ffb000' },
  fps: 30,
  durationInFrames: 180,
  size: { width: 1280, height: 720 },
});

function Title() {
  const { title, accent } = useProps<{ title: string; accent: string }>();
  const t = useTime();
  const pop = spring({ time: t, damping: 13 });
  const leave = interpolate(t, [1.6, 2.1], [0, 1], { easing: Easing.inOutCubic });
  return (
    <AbsoluteFill style={{ display: 'grid', placeItems: 'center' }}>
      <h1
        style={{
          margin: 0,
          fontSize: 110,
          fontWeight: 800,
          letterSpacing: -3,
          color: '#fff',
          transform: `translateY(${-leave * 220}px) scale(${0.7 + 0.3 * pop})`,
          opacity: Math.min(1, pop) * (1 - leave),
        }}
      >
        {title}
        <span style={{ color: accent }}>.</span>
      </h1>
    </AbsoluteFill>
  );
}

function ClipCard() {
  const { accent } = useProps<{ accent: string }>();
  const t = useTime();
  const enter = spring({ time: t, damping: 16 });
  return (
    <AbsoluteFill style={{ display: 'grid', placeItems: 'center' }}>
      <div
        style={{
          position: 'relative',
          width: 800,
          height: 450,
          borderRadius: 28,
          overflow: 'hidden',
          boxShadow: `0 30px 80px rgba(0,0,0,.45), 0 0 0 6px ${accent}`,
          transform: `translateY(${(1 - enter) * 500}px) rotate(${(1 - enter) * -6}deg)`,
        }}
      >
        <Video src={clip} volume={0.8} />
      </div>
    </AbsoluteFill>
  );
}

function FrameLabel() {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  return (
    <div style={{ position: 'absolute', right: 28, bottom: 22, color: '#ffffffaa', fontSize: 24, fontVariantNumeric: 'tabular-nums' }}>
      comp frame {frame} / {durationInFrames - 1}
    </div>
  );
}

function Scene() {
  const frame = useCurrentFrame();
  const hue = interpolate(frame, [0, 179], [230, 280]);
  return (
    <AbsoluteFill style={{ fontFamily: 'Inter', background: `radial-gradient(circle at 30% 20%, hsl(${hue} 60% 32%), hsl(${hue} 70% 10%))` }}>
      <Audio src={music} fadeIn={1} fadeOut={1.5} />
      <Sequence name="Title" durationInFrames={66}>
        <Title />
      </Sequence>
      <Sequence name="Clip" from={45}>
        <ClipCard />
      </Sequence>
      <FrameLabel />
    </AbsoluteFill>
  );
}

mountReact(composition, Scene, { setup: () => loadInter() });
