/**
 * Your Khepri video in plain TypeScript (canvas). Everything is drawn from
 * the current time, so every render is identical.
 */

import { z } from 'zod';
import { defineComposition, Easing, interpolate, spring } from '@khepri-video/core';
import { loadInter } from '@khepri-video/fonts';
import { mount } from '@khepri-video/vanilla';

const composition = defineComposition({
  id: '{{ID}}',
  schema: z.object({ title: z.string().min(1).max(40), accent: z.string() }),
  defaultProps: { title: '{{TITLE}}', accent: '#ffb000' },
  fps: 60,
  durationInFrames: 300,
  size: '16:9',
});

mount(composition, {
  async setup({ root, width, height }) {
    await loadInter();
    const canvas = Object.assign(document.createElement('canvas'), { width, height });
    root.append(canvas);
    return { ctx: canvas.getContext('2d')! };
  },
  render({ state: { ctx }, seconds, progress, width, height, props }) {
    ctx.fillStyle = '#0c0820';
    ctx.fillRect(0, 0, width, height);

    // A ring of dots that spins in and settles.
    const settle = spring({ time: seconds, damping: 12 });
    for (let i = 0; i < 24; i++) {
      const a = (i / 24) * Math.PI * 2 + progress * Math.PI;
      const r = 320 * settle;
      ctx.fillStyle = i % 2 ? props.accent : '#ffffff';
      ctx.beginPath();
      ctx.arc(width / 2 + Math.cos(a) * r, height / 2 + Math.sin(a) * r, 10, 0, Math.PI * 2);
      ctx.fill();
    }

    const alpha = interpolate(seconds, [0.6, 1.4, 4.2, 5], [0, 1, 1, 0], { easing: Easing.inOutCubic });
    ctx.globalAlpha = alpha;
    ctx.fillStyle = '#ffffff';
    ctx.font = '800 120px Inter';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(props.title, width / 2, height / 2);
    ctx.globalAlpha = 1;
  },
});
