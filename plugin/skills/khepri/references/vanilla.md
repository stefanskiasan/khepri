# Khepri vanilla (plain TypeScript: DOM or canvas)

```ts
import { z } from 'zod';
import { defineComposition, interpolate, spring, random, Easing } from '@khepri-video/core';
import { mount, createVideo } from '@khepri-video/vanilla';
import { loadInter } from '@khepri-video/fonts';

const composition = defineComposition({ id: 'bars', schema: z.object({}), defaultProps: {}, fps: 60, durationInFrames: 240, size: '1:1' });

mount(composition, {
  async setup({ root, width, height, props }) {
    await loadInter();
    const canvas = Object.assign(document.createElement('canvas'), { width, height });
    root.append(canvas);
    return { ctx: canvas.getContext('2d')! };     // becomes `state`
  },
  render({ state, frame, seconds, progress, width, height, props }) {
    // draw the complete frame from scratch, as a function of time
  },
});
```

`render` gets: `state, frame, subframe, time (exact Rational), seconds,
progress (0→1), width, height, fps, durationInFrames, props, root`.
It may be async (it is awaited before the frame is captured).

## Video and audio

```ts
import clip from './clip.mp4';
import { audio } from '@khepri-video/core';
const video = createVideo(root, { src: clip, start: 1, trimStart: 0, withAudio: true, volume: 0.8, fit: 'cover' });
// in render(): await video.seek(seconds);
audio({ src: music, start: 0, volume: 0.7, fadeIn: 1, fadeOut: 2 });   // declare once (in setup) or every frame
```
