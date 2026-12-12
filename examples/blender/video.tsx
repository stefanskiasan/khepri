/**
 * Khepri × Blender — a 3D render with alpha, composed with HTML titles.
 *
 * scene.blend is rendered by your own Blender install into a lossless clip,
 * then placed like any other video:
 *
 *   npx khepri blender scene.blend --fps 30 -o ring.mov
 *   npx khepri render video.tsx -o blender.mp4
 */

import { z } from 'zod';
import { defineComposition, Easing, interpolate, spring } from '@khepri-video/core';
import { loadInter } from '@khepri-video/fonts';
import { AbsoluteFill, Sequence, Video, mountReact, useProps, useTime } from '@khepri-video/react';
import ring from './ring.mov';

const composition = defineComposition({
  id: 'khepri-blender',
  schema: z.object({ kicker: z.string(), accent: z.string() }),
  defaultProps: { kicker: '3D from Blender', accent: '#ffb000' },
  fps: 30,
  durationInFrames: 60,
  size: { width: 1280, height: 720 },
});

function Ring() {
  const t = useTime();
  const enter = spring({ time: t, damping: 15 });
  return (
    <div
      style={{
        position: 'absolute',
        right: 40,
        top: 40,
        width: 640,
        height: 640,
        transform: `translateY(${(1 - enter) * 120}px) scale(${0.8 + 0.2 * enter})`,
        opacity: Math.min(1, enter * 1.4),
      }}
    >
      <Video src={ring} fit="contain" />
    </div>
  );
}

function Title() {
  const { kicker, accent } = useProps<{ kicker: string; accent: string }>();
  const t = useTime();
  const slide = interpolate(t, [0.15, 0.75], [0, 1], { easing: Easing.outCubic });
  return (
    <div style={{ position: 'absolute', left: 96, top: 250, color: '#fff', opacity: slide, transform: `translateX(${(1 - slide) * -60}px)` }}>
      <div style={{ fontSize: 30, fontWeight: 600, letterSpacing: 6, color: accent, textTransform: 'uppercase' }}>{kicker}</div>
      <h1 style={{ margin: '12px 0 0', fontSize: 104, fontWeight: 800, letterSpacing: -3, lineHeight: 1 }}>
        Khepri
        <br />× Blender
      </h1>
    </div>
  );
}

function Scene() {
  return (
    <AbsoluteFill style={{ fontFamily: 'Inter', background: 'radial-gradient(circle at 70% 45%, #2a3550, #0b0f1a 70%)' }}>
      <Sequence name="Ring">
        <Ring />
      </Sequence>
      <Sequence name="Title">
        <Title />
      </Sequence>
    </AbsoluteFill>
  );
}

mountReact(composition, Scene, { setup: () => loadInter() });
