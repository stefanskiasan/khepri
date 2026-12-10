/**
 * Your Khepri video. Edit freely — everything is a function of the frame.
 *
 *   npm run studio     live preview
 *   npm run render     → out/video.mp4
 */

import { z } from 'zod';
import { defineComposition, Easing, interpolate, random, spring } from '@khepri-video/core';
import { loadInter } from '@khepri-video/fonts';
import { AbsoluteFill, Sequence, mountReact, useCurrentFrame, useProps, useTime, useVideoConfig } from '@khepri-video/react';

const schema = z.object({
  title: z.string().min(1).max(40),
  subtitle: z.string().max(80),
  accent: z.string().regex(/^#[0-9a-f]{6}$/i),
});
type Props = z.infer<typeof schema>;

const composition = defineComposition({
  id: '{{ID}}',
  schema,
  defaultProps: { title: '{{TITLE}}', subtitle: 'made with Khepri', accent: '#ffb000' },
  fps: 30,
  durationInFrames: 150, // 5 seconds
  size: ['16:9', '9:16', '1:1'], // render one with --size 9:16, or all with --size all
});

function Background() {
  const frame = useCurrentFrame();
  const { width, height } = useVideoConfig();
  const hue = interpolate(frame, [0, 149], [235, 275]);
  const dots = Array.from({ length: 40 }, (_, i) => ({
    x: random(`x${i}`) * width,
    y: random(`y${i}`) * height,
    r: 2 + random(`r${i}`) * 4,
    speed: 0.2 + random(`s${i}`) * 0.6,
  }));
  return (
    <AbsoluteFill style={{ background: `radial-gradient(circle at 30% 20%, hsl(${hue} 60% 30%), hsl(${hue} 70% 8%))` }}>
      {dots.map((d, i) => (
        <div
          key={i}
          style={{
            position: 'absolute',
            left: d.x,
            top: (d.y - frame * d.speed * 3 + height) % height,
            width: d.r * 2,
            height: d.r * 2,
            borderRadius: '50%',
            background: '#ffffff33',
          }}
        />
      ))}
    </AbsoluteFill>
  );
}

function Title() {
  const { title, subtitle, accent } = useProps<Props>();
  const { width, height } = useVideoConfig();
  const t = useTime();
  const unit = Math.min(width, height) / 1080;
  const pop = spring({ time: t, damping: 14 });
  const sub = spring({ time: t - 0.35, damping: 20 });
  const out = interpolate(t, [3.6, 4.1], [0, 1], { easing: Easing.inOutCubic });
  return (
    <AbsoluteFill style={{ display: 'grid', placeItems: 'center', textAlign: 'center', padding: 80 * unit }}>
      <div style={{ opacity: 1 - out, transform: `translateY(${-out * 120 * unit}px)` }}>
        <h1
          style={{
            margin: 0,
            color: '#fff',
            fontSize: 150 * unit,
            fontWeight: 800,
            letterSpacing: -4 * unit,
            lineHeight: 1,
            opacity: Math.min(1, pop),
            transform: `scale(${0.7 + 0.3 * pop})`,
          }}
        >
          {title}
          <span style={{ color: accent }}>.</span>
        </h1>
        <p
          style={{
            margin: `${30 * unit}px 0 0`,
            color: '#ffffffcc',
            fontSize: 48 * unit,
            opacity: sub,
            transform: `translateY(${(1 - sub) * 30 * unit}px)`,
          }}
        >
          {subtitle}
        </p>
      </div>
    </AbsoluteFill>
  );
}

function Video() {
  return (
    <AbsoluteFill style={{ fontFamily: 'Inter' }}>
      <Background />
      <Sequence from={10} durationInFrames={130}>
        <Title />
      </Sequence>
    </AbsoluteFill>
  );
}

mountReact(composition, Video, { setup: () => loadInter() });
