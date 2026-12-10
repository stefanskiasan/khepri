/**
 * Web Workers in a composition: one worker computes a Julia set per frame and
 * posts the pixels back; another animates a canvas handed over with
 * transferControlToOffscreen(). Both follow Khepri's virtual clock, so the
 * video is identical in every render, in any frame order and in parallel.
 *
 *   npx khepri verify examples/worker/video.ts
 *   npx khepri render examples/worker/video.ts -o worker.mp4 -j 4
 *
 * Rules (enforced, loud errors otherwise): create workers during setup, derive
 * worker output from the time you send it, talk via postMessage only.
 */

import { z } from 'zod';
import { defineComposition, Easing, interpolate } from '@khepri-video/core';
import { mount } from '@khepri-video/vanilla';
import { loadInter } from '@khepri-video/fonts';
import fractalUrl from './fractal.worker.ts?worker';
import orbitsUrl from './orbits.worker.ts?worker';
import type { FractalReply, FractalRequest, OrbitsInit } from './protocol.ts';

const composition = defineComposition({
  id: 'worker-julia',
  schema: z.object({ title: z.string().min(1).max(40), bodies: z.number().int().min(1).max(8) }),
  defaultProps: { title: 'Computed in a Worker', bodies: 5 },
  fps: 30,
  durationInFrames: 120,
  size: '16:9',
});

/** Resolves with the next message of `worker` (setup handshake). */
const nextMessage = <T>(worker: Worker) =>
  new Promise<T>((resolve) => worker.addEventListener('message', (e) => resolve(e.data as T), { once: true }));

mount(composition, {
  async setup({ root, props, width, height }) {
    await loadInter();
    root.style.fontFamily = 'Inter';
    root.style.background = '#000';

    const fractalCanvas = document.createElement('canvas');
    fractalCanvas.width = width;
    fractalCanvas.height = height;
    const orbitsCanvas = document.createElement('canvas');
    orbitsCanvas.width = width;
    orbitsCanvas.height = height;
    for (const c of [fractalCanvas, orbitsCanvas]) Object.assign(c.style, { position: 'absolute', inset: '0' });

    const title = document.createElement('h1');
    title.textContent = props.title;
    const caption = document.createElement('p');
    for (const [el, size, top] of [
      [title, 96, 0.08],
      [caption, 30, 0.86],
    ] as const) {
      Object.assign(el.style, {
        position: 'absolute',
        left: '0',
        right: '0',
        top: `${height * top}px`,
        margin: '0',
        textAlign: 'center',
        color: '#fff',
        fontSize: `${size}px`,
        fontWeight: size > 50 ? '800' : '500',
        textShadow: '0 4px 24px rgba(0,0,0,.6)',
        fontVariantNumeric: 'tabular-nums',
      });
    }
    root.append(fractalCanvas, orbitsCanvas, title, caption);

    // Workers are created during setup (required).
    const fractal = new Worker(fractalUrl);
    const orbits = new Worker(orbitsUrl);
    await nextMessage<string>(fractal); // 'ready'

    const offscreen = orbitsCanvas.transferControlToOffscreen();
    orbits.postMessage({ canvas: offscreen, bodies: props.bodies } satisfies OrbitsInit, [offscreen]);

    // Request/reply by id: render() awaits the reply for its own frame.
    const waiting = new Map<number, (r: FractalReply) => void>();
    fractal.onmessage = (e: MessageEvent<FractalReply>) => {
      waiting.get(e.data.id)?.(e.data);
      waiting.delete(e.data.id);
    };
    let nextId = 0;
    const compute = (req: Omit<FractalRequest, 'id'>) =>
      new Promise<FractalReply>((resolve) => {
        const id = nextId++;
        waiting.set(id, resolve);
        fractal.postMessage({ ...req, id } satisfies FractalRequest);
      });

    const small = document.createElement('canvas');
    small.width = width / 2;
    small.height = height / 2;
    return { ctx: fractalCanvas.getContext('2d')!, small, compute, title, caption };
  },

  async render({ state, seconds, frame }) {
    const { ctx, small, compute, title, caption } = state;
    const reply = await compute({ seconds, width: small.width, height: small.height });
    small.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(reply.pixels), small.width, small.height), 0, 0);
    ctx.drawImage(small, 0, 0, ctx.canvas.width, ctx.canvas.height);

    const fade = interpolate(seconds, [0, 0.8], [0, 1], { easing: Easing.outCubic });
    title.style.opacity = String(fade);
    title.style.transform = `translateY(${(1 - fade) * -30}px)`;
    caption.textContent = `frame ${frame} · worker clock ${reply.workerNow.toFixed(1)} ms · ${reply.checksum} iterations`;
  },
});
