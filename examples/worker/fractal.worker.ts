/**
 * Computes a Julia set for a point in time and sends the pixels back.
 * Everything is derived from the requested time, so frames can be rendered
 * in any order. Math.random, timers and the clock follow film time here too.
 */
import type { FractalReply, FractalRequest } from './protocol.ts';

declare const self: DedicatedWorkerGlobalScope;

const MAX_ITER = 90;

function julia(req: FractalRequest): FractalReply {
  const { width, height, seconds } = req;
  const pixels = new Uint8ClampedArray(width * height * 4);
  const a = 0.35 + seconds * 0.45;
  const cr = 0.7885 * Math.cos(a);
  const ci = 0.7885 * Math.sin(a);
  const zoom = 1.6 - 0.25 * Math.sin(seconds * 0.8);
  let checksum = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let zr = ((x / width) * 2 - 1) * zoom * (width / height);
      let zi = ((y / height) * 2 - 1) * zoom;
      let i = 0;
      while (i < MAX_ITER && zr * zr + zi * zi < 4) {
        const t = zr * zr - zi * zi + cr;
        zi = 2 * zr * zi + ci;
        zr = t;
        i++;
      }
      checksum += i;
      const v = i / MAX_ITER;
      const o = (y * width + x) * 4;
      pixels[o] = 20 + 235 * Math.pow(v, 0.5);
      pixels[o + 1] = 10 + 160 * Math.pow(v, 1.4);
      pixels[o + 2] = 60 + 140 * (1 - v);
      pixels[o + 3] = 255;
    }
  }
  // Seeded per frame by Khepri: the same "random" sparkles in every render.
  for (let s = 0; s < 60; s++) {
    const o = (Math.floor(Math.random() * height) * width + Math.floor(Math.random() * width)) * 4;
    pixels[o] = pixels[o + 1] = pixels[o + 2] = 255;
  }
  return { id: req.id, pixels: pixels.buffer, checksum, workerNow: performance.now() };
}

self.onmessage = (event: MessageEvent<FractalRequest>) => {
  const reply = julia(event.data);
  // A virtual timer: due at the current film time, so it runs before the
  // frame is captured.
  setTimeout(() => self.postMessage(reply, [reply.pixels]), 0);
};

self.postMessage('ready');
