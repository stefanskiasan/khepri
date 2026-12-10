/**
 * Lower third — a transparent name banner for video editors.
 *
 *   One composition, three formats, alpha, motion blur:
 *   npx khepri render examples/lower-third/video.ts -o lt.mov --transparent --motion-blur 8 --size all
 */

import { z } from 'zod';
import { defineComposition, Easing, interpolate, spring } from '@khepri-video/core';
import { loadInter } from '@khepri-video/fonts';
import { mount } from '@khepri-video/vanilla';

const composition = defineComposition({
  id: 'lower-third',
  schema: z.object({ name: z.string().min(1), role: z.string(), accent: z.string() }),
  defaultProps: { name: 'Ada Lovelace', role: 'First programmer', accent: '#ffb000' },
  fps: 30,
  durationInFrames: 120,
  size: ['16:9', '9:16', '1:1'],
});

mount(composition, {
  async setup({ root, props, width, height }) {
    await loadInter();
    const portrait = height > width;
    const unit = Math.min(width, height) / 1080; // scale everything to the short side
    root.style.fontFamily = 'Inter';
    // Transparent background: only the banner is drawn.
    const box = document.createElement('div');
    const bar = document.createElement('div');
    const name = document.createElement('div');
    const role = document.createElement('div');
    name.textContent = props.name;
    role.textContent = props.role;
    Object.assign(box.style, {
      position: 'absolute',
      left: `${(portrait ? 60 : 110) * unit}px`,
      bottom: `${(portrait ? 420 : 120) * unit}px`, // stays above platform UI in 9:16
      padding: `${26 * unit}px ${40 * unit}px ${26 * unit}px ${56 * unit}px`,
      background: 'rgba(12, 14, 22, 0.88)',
      borderRadius: `${18 * unit}px`,
      overflow: 'hidden',
    });
    Object.assign(bar.style, { position: 'absolute', left: '0', top: '0', bottom: '0', width: `${14 * unit}px`, background: props.accent });
    Object.assign(name.style, { color: '#fff', fontSize: `${64 * unit}px`, fontWeight: '800', letterSpacing: `${-1 * unit}px` });
    Object.assign(role.style, { color: props.accent, fontSize: `${34 * unit}px`, fontWeight: '600', marginTop: `${6 * unit}px` });
    box.append(bar, name, role);
    root.append(box);
    return { box, name, role, unit };
  },

  render({ state, seconds }) {
    const { box, name, role, unit } = state;
    // Fast slide in (motion blur shows here), hold, fast slide out.
    const enter = spring({ time: seconds - 0.2, stiffness: 260, damping: 22 });
    const exit = interpolate(seconds, [3.4, 3.8], [0, 1], { easing: Easing.inOutCubic });
    box.style.transform = `translateX(${(1 - enter) * -900 * unit + exit * -1400 * unit}px)`;
    box.style.opacity = String(Math.min(1, enter * 2) * (1 - exit));
    name.style.transform = `translateX(${(1 - spring({ time: seconds - 0.35, stiffness: 200, damping: 20 })) * -60 * unit}px)`;
    role.style.opacity = String(interpolate(seconds, [0.6, 1.0], [0, 1]));
  },
});
