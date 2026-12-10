# Khepri React reference

```ts
import { defineComposition, interpolate, spring, random, Easing, fade, slide, wipe, zoom, iris,
         parseSubtitles, fromWhisperJson, paginate, estimateWords, withHold } from '@khepri-video/core';
import { AbsoluteFill, Sequence, TransitionSeries, Video, Audio, Img, Captions, mountReact,
         useCurrentFrame, useTime, useVideoConfig, useProps } from '@khepri-video/react';
import { loadInter, loadFont } from '@khepri-video/fonts';
```

## Hooks

| Hook | Returns |
|---|---|
| `useCurrentFrame()` | frame inside the current `<Sequence>` (starts at 0) |
| `useTime()` | the same in seconds (use this for springs) |
| `useVideoConfig()` | `{ fps, width, height, durationInFrames }` (durationInFrames = the sequence's, or the whole video's at top level) |
| `useProps<P>()` | validated props |

## Components

- `<AbsoluteFill style?>` — full-size, absolutely positioned, `overflow: hidden`.
- `<Sequence from? durationInFrames? layout?="absolute-fill"|"none" style?>` —
  shows children only in `[from, from + duration)`; time restarts at 0 inside.
  Nest freely; `from` is relative to the parent.
- `<TransitionSeries>` — scenes back to back; a transition overlaps its neighbours:
  ```tsx
  <TransitionSeries>
    <TransitionSeries.Sequence durationInFrames={90}><SceneA /></TransitionSeries.Sequence>
    <TransitionSeries.Transition durationInFrames={15} presentation={slide('left')} />
    <TransitionSeries.Sequence durationInFrames={90}><SceneB /></TransitionSeries.Sequence>
  </TransitionSeries>
  ```
  Total length = sum of sequences − sum of transitions (here 165).
  Presentations: `fade()`, `slide(dir)`, `wipe(dir)`, `zoom()`, `iris()`; dir = `'left'|'right'|'up'|'down'`.
- `<Video src trimStart? volume? muted? fit?="cover"|"contain"|"fill" style?>` —
  frame-exact; starts with its `<Sequence>`; its sound joins the mix unless `muted`.
  The parent element needs a size (`position: relative` + width/height, or an AbsoluteFill).
- `<Audio src trimStart? volume? fadeIn? fadeOut?>` — seconds; starts and ends with its `<Sequence>`.
- `<Img src style? alt?>` — the frame waits until the image is decoded.
- `<Captions captions style? pastStyle? activeStyle? futureStyle?>` — word-by-word highlight.

Media must be imported: `import clip from './assets/clip.mp4'` (add a
`declare module '*.mp4'` in `assets.d.ts` for TypeScript — the template has one).

## Animation helpers (`@khepri-video/core`)

- `interpolate(value, [in…], [out…], { easing?, clamp? = true })` — piecewise, any number of stops.
- `spring({ time, from? = 0, to? = 1, stiffness? = 170, damping? = 26, mass? = 1 })` —
  closed form; `damping` 10–14 = bouncy, 20–30 = smooth. Negative `time` → `from`.
- `Easing.linear | inQuad | outQuad | inOutQuad | outCubic | inOutCubic | outExpo | bezier(x1, y1, x2, y2)`.
- `random(seed)` → stable number in [0, 1).

## mountReact

```ts
mountReact(composition, Component, { setup?: async (env) => { /* fonts, data */ } });
```
`env` has `root, props, width, height, fps, durationInFrames`. Load data with
`await withHold('data', import('./data.json'))` or simply import JSON statically.

## Multi-size (16:9, 9:16, 1:1 from one composition)

```ts
defineComposition({ …, size: ['16:9', '9:16', '1:1'] });
// in components: const { width, height } = useVideoConfig(); const vertical = height > width;
```
Render with `--size 9:16` or `--size all`.

## Captions

```ts
import srt from './subtitles.srt';           // .srt/.vtt import as text
const captions = paginate(parseSubtitles(srt).map(estimateWords), { maxChars: 32 });
// Whisper JSON (word timestamps): fromWhisperJson(json)
<Captions captions={captions} style={{ position: 'absolute', bottom: 160, width: '100%', textAlign: 'center', fontSize: 64, fontWeight: 800 }}
          activeStyle={{ color: '#ffd400' }} futureStyle={{ opacity: 0.5 }} />
```

## Starter templates

`npm create khepri@latest my-video -- --template <name>` — all are React,
entry `src/video.tsx`, every visible text is a prop (`--props`):

| Template | What it is | Sizes | Worth copying |
|---|---|---|---|
| `react` | animated title card (default) | 16:9, 9:16, 1:1 | springs, seeded `random()` background |
| `captions` | talking-head stand-in + word-by-word captions from `src/transcript.srt` | 9:16, 1:1 | `paginate` + per-word pop/highlight, voice level from word timings, safe areas; swap `<Speaker />` for `<Video src={clip} />` |
| `promo` | 15 s promo: brand reveal → feature cards → call to action | 16:9, 9:16 | scene wrapper with exit, staggered cards, orientation-aware layout |
| `chart` | bars grow, 3-month average draws, peak callout; data is a prop | 16:9, 1:1 | nice axis ticks, SVG path drawing, count-up number |

## Recipes

**Staggered entrance**
```tsx
{items.map((item, i) => {
  const p = spring({ time: t - i * 0.12, damping: 16 });
  return <div key={item} style={{ opacity: p, transform: `translateY(${(1 - p) * 40}px)` }}>{item}</div>;
})}
```

**Typewriter**
```tsx
const chars = Math.floor(interpolate(t, [0.3, 2], [0, text.length]));
<span>{text.slice(0, chars)}</span>
```

**Counter** — `Math.round(interpolate(t, [0, 1.5], [0, 1234], { easing: Easing.outCubic })).toLocaleString('en-US')`
(always pass a locale; default locales differ between machines).

**Bar chart** — heights from `spring({ time: t - i * 0.08 })` × value; label with the counter recipe.

**Ken Burns** — `<Img style={{ transform: `scale(${interpolate(t, [0, 5], [1, 1.15])})` }} />` inside an `<AbsoluteFill>`.

**Background drift** — derive hue/position from `useCurrentFrame()`; never from state.

## Don'ts

- `useState`/`useEffect` for animation (they don't run per frame); compute from the frame instead.
- Remote URLs, `<link href="https://fonts.googleapis…">`, `fetch` to the internet (blocked).
- `toLocaleString()` without a locale, `new Date()` without fixed input.
