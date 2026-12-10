/**
 * Hello Khepri — the scarab rolls the sun across the sky.
 *
 *   npx khepri render examples/hello/video.ts -o hello.mp4
 *   npx khepri render examples/hello/video.ts --props '{"title":"Guten Morgen"}'
 */

import { z } from 'zod';
import { defineComposition, Easing, interpolate, random, spring } from '@khepri-video/core';
import { mount } from '@khepri-video/vanilla';
import { loadInter } from '@khepri-video/fonts';

const composition = defineComposition({
  id: 'hello-khepri',
  schema: z.object({
    title: z.string().min(1).max(40),
    subtitle: z.string().max(80),
    accent: z.string().regex(/^#[0-9a-f]{6}$/i),
  }),
  defaultProps: {
    title: 'Hello Khepri',
    subtitle: 'deterministic · secure · open source',
    accent: '#ffb000',
  },
  fps: 30,
  durationInFrames: 150,
  size: '16:9',
});

mount(composition, {
  async setup({ root, props, width, height }) {
    await loadInter(); // embedded font: identical text on every machine
    root.style.fontFamily = 'Inter';
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.style.position = 'absolute';
    root.append(canvas);

    const title = document.createElement('h1');
    title.textContent = props.title;
    const subtitle = document.createElement('p');
    subtitle.textContent = props.subtitle;
    for (const [el, size, weight] of [
      [title, 140, 800],
      [subtitle, 44, 400],
    ] as const) {
      Object.assign(el.style, {
        position: 'absolute',
        left: '0',
        right: '0',
        margin: '0',
        textAlign: 'center',
        color: '#fff',
        fontSize: `${size}px`,
        fontWeight: String(weight),
        letterSpacing: size > 100 ? '-3px' : '2px',
        textShadow: '0 6px 30px rgba(0,0,0,.35)',
      });
      root.append(el);
    }
    // Stars are placed with a seeded PRNG, so every render is identical.
    const stars = Array.from({ length: 120 }, (_, i) => ({
      x: random(`x${i}`) * width,
      y: random(`y${i}`) * height * 0.7,
      r: 0.6 + random(`r${i}`) * 1.8,
    }));
    return { ctx: canvas.getContext('2d')!, title, subtitle, stars };
  },

  render({ state, seconds, progress, width, height, props }) {
    const { ctx, title, subtitle, stars } = state;

    // Sky: night → dawn as the sun rises.
    const dawn = interpolate(progress, [0, 0.7], [0, 1], { easing: Easing.inOutCubic });
    const mix = (a: number[], b: number[]) => a.map((v, i) => Math.round(v + (b[i]! - v) * dawn));
    const top = mix([8, 10, 38], [52, 90, 190]);
    const bottom = mix([35, 18, 60], [255, 160, 90]);
    const sky = ctx.createLinearGradient(0, 0, 0, height);
    sky.addColorStop(0, `rgb(${top})`);
    sky.addColorStop(1, `rgb(${bottom})`);
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, width, height);

    ctx.fillStyle = `rgba(255,255,255,${1 - dawn})`;
    for (const s of stars) {
      ctx.beginPath();
      ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
      ctx.fill();
    }

    // The sun rolls along an arc, pushed by Khepri.
    const angle = interpolate(progress, [0, 1], [Math.PI * 0.95, Math.PI * 0.55], { easing: Easing.outCubic });
    const cx = width / 2 + Math.cos(angle) * width * 0.55;
    const cy = height * 1.05 - Math.sin(angle) * height * 0.75;
    const glow = ctx.createRadialGradient(cx, cy, 10, cx, cy, 260);
    glow.addColorStop(0, props.accent);
    glow.addColorStop(0.35, `${props.accent}88`);
    glow.addColorStop(1, `${props.accent}00`);
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = props.accent;
    ctx.beginPath();
    ctx.arc(cx, cy, 90, 0, Math.PI * 2);
    ctx.fill();

    // Horizon.
    ctx.fillStyle = '#120a1c';
    ctx.fillRect(0, height * 0.86, width, height * 0.14);

    // Title springs in after 0.4 s, subtitle fades in after 1.2 s.
    const pop = spring({ time: seconds - 0.4, damping: 14 });
    title.style.top = `${height * 0.3}px`;
    title.style.opacity = String(Math.min(1, Math.max(0, pop)));
    title.style.transform = `scale(${0.6 + 0.4 * pop})`;
    const fade = interpolate(seconds, [1.2, 2], [0, 1], { easing: Easing.outQuad });
    subtitle.style.top = `${height * 0.3 + 190}px`;
    subtitle.style.opacity = String(fade);
    subtitle.style.transform = `translateY(${(1 - fade) * 24}px)`;
  },
});
