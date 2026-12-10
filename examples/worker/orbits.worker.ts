/**
 * Draws into a canvas the page handed over with transferControlToOffscreen().
 * It animates with requestAnimationFrame; under Khepri the timestamp is film
 * time, and the page shows the canvas once the frame has settled.
 */
import type { OrbitsInit } from './protocol.ts';

declare const self: DedicatedWorkerGlobalScope;

self.onmessage = (event: MessageEvent<OrbitsInit>) => {
  const { canvas, bodies } = event.data;
  const ctx = canvas.getContext('2d')!;
  // Seeded during setup: identical in every render.
  const orbits = Array.from({ length: bodies }, (_, i) => ({
    radius: 90 + i * 34,
    speed: 0.4 + Math.random() * 0.9,
    phase: Math.random() * Math.PI * 2,
    size: 5 + Math.random() * 9,
    hue: Math.floor(Math.random() * 360),
  }));

  const draw = (ms: number) => {
    const t = ms / 1000;
    const { width, height } = canvas;
    ctx.clearRect(0, 0, width, height);
    const cx = width / 2;
    const cy = height / 2;
    ctx.lineWidth = 1.5;
    for (const o of orbits) {
      ctx.strokeStyle = 'rgba(255,255,255,0.18)';
      ctx.beginPath();
      ctx.ellipse(cx, cy, o.radius, o.radius * 0.42, 0, 0, Math.PI * 2);
      ctx.stroke();
      const a = o.phase + t * o.speed;
      ctx.fillStyle = `hsl(${o.hue} 90% 65%)`;
      ctx.beginPath();
      ctx.arc(cx + Math.cos(a) * o.radius, cy + Math.sin(a) * o.radius * 0.42, o.size, 0, Math.PI * 2);
      ctx.fill();
    }
    self.requestAnimationFrame(draw);
  };
  self.requestAnimationFrame(draw);
};
