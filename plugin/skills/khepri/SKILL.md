---
name: khepri
description: Make videos with code using Khepri (deterministic programmatic video; React, HTML or plain TypeScript, rendered to MP4/MOV/WebM/GIF by a Rust engine). Use whenever the user wants to create, edit, animate, preview or render a video, motion graphic, intro, lower third, social clip (TikTok/Reels/Shorts), animated captions or a data-driven/templated video, or when the project contains Khepri compositions (imports from @khepri-video/*, `data-khepri` HTML, khepri.config). Covers project setup, the authoring APIs, the look → check → fix loop, and rendering.
---

# Khepri — videos as code

Khepri renders a web page frame by frame on a **virtual clock** and encodes
it. The same input always produces the same pixels. You write a
*composition* (React, HTML or plain TS); the engine does the rest.

## 1. Setup (only if there is no Khepri project yet)

```sh
npm create khepri@latest my-video                        # React template (default)
npm create khepri@latest my-video -- --template html     # plain HTML + CSS
npm create khepri@latest my-video -- --template vanilla  # canvas / DOM in TypeScript
# ready-made React videos to adapt (see references/react.md, "Starter templates"):
npm create khepri@latest my-video -- --template captions # vertical clip, word-by-word captions
npm create khepri@latest my-video -- --template promo    # 15 s product promo, 16:9 + 9:16
npm create khepri@latest my-video -- --template chart    # animated bar + line chart from data
```

If the request matches one of these (captions/talking head, product promo,
chart/data video), start from that template and change its props/copy
instead of writing from scratch.

Inside a project, `npx khepri …` and `npm run …` use the project's own CLI.
**Never run a bare `npx khepri` outside a Khepri project** — the unscoped npm
name `khepri` belongs to an unrelated package. Outside a project use
`npx @khepri-video/cli …`.

The template already contains `.mcp.json` (the `khepri` MCP server),
`AGENTS.md` and this skill. Only Node ≥ 22.18 is required: the engine, the
headless browser and FFmpeg download and verify themselves on first use
(macOS, Linux, Windows x64).

## 2. The loop: write → look → check → render

Always look at your work before rendering the full video.

1. **Write** the composition (see §4 and the references).
2. **Look** at key frames. With MCP: `khepri_frame` (returns the image —
   look at it!). Check at least the first frame, the busiest moment, every
   scene change and the last frame. Without MCP:
   `npx khepri render src/video.tsx --format png --frames 45-45 -o out/f45`.
3. **Check** layout: `khepri_check` (MCP) or `npx khepri check src/video.tsx`.
   Fix every `error`; `warning`s are usually animations in progress.
   For vertical video add `size: "9:16"` — it also checks TikTok/Reels safe areas.
4. **Render**: `khepri_render` or `npx khepri render src/video.tsx -o out/video.mp4`.
5. Optional proof of determinism: `npx khepri verify src/video.tsx`.

Live preview for the human: `npx khepri studio src/video.tsx --open`.

## 3. Golden rules (determinism — the render fails or flickers otherwise)

- **Everything is a function of the frame.** Compute every position,
  opacity and colour from `useCurrentFrame()` / `useTime()` (React) or
  `frame` / `seconds` (vanilla). Never accumulate state across frames.
- **No real time, no real randomness.** Don't use `Date.now()`,
  `setInterval` loops or `requestAnimationFrame` for animation. The engine
  virtualises them, but code that derives from the frame is clearer.
  For randomness use `random('seed-' + i)` from `@khepri-video/core` (stable).
- **CSS animations and transitions are fine** — they follow film time
  automatically. GSAP timelines work in HTML compositions.
- **No network.** Rendering is offline and sandboxed: `fetch('https://…')`,
  CDN fonts/images and remote `<script>`s are blocked. Put assets in the
  project and `import` them (`import logo from './logo.png'`), or reference
  them relatively from HTML.
- **Embed fonts.** System fonts differ between machines. Use
  `loadInter()` from `@khepri-video/fonts`, or `loadFont({ family, src })` with an
  imported `.woff2`.
- **Async loading** (data, images, fonts) belongs in `setup`, or wrap it
  with `withHold('label', promise)` so the engine waits for it.
- **Media:** use `<Video>` / `<Audio>` / `<Img>` (React), `createVideo` /
  `audio()` (vanilla) or `<video>` / `<audio>` tags (HTML). Video is decoded
  frame-exactly by the engine; audio is mixed offline and normalised to
  −14 LUFS.
- **Web Workers** are supported (the engine gives them the same virtual
  clock): `import url from './sim.worker.ts?worker'`, create them in
  `setup`, send the frame/time in `render()` and await the reply, and make
  the worker's answer a function of that time (not of how many messages it
  saw). `transferControlToOffscreen()` works. Not allowed (loud error):
  workers created during rendering, nested workers, MessagePorts or
  BroadcastChannel between page and workers, SharedWorker, Service Worker.
- **3D:** build the scene in Blender (e.g. through a Blender MCP server),
  save it in the project, set its frame rate to the composition's fps and
  enable Film › Transparent for alpha. Then `npx khepri blender scene.blend
  --fps 30 -o ring.mov` (MCP: `khepri_blender`) and
  `import ring from './ring.mov'` → `<Video src={ring} fit="contain" />`.
  Renders are cached; servers without a GPU need `--engine cycles`.
  `khepri sequence <folder> --fps N` packs existing PNG/EXR frames.
- **3D in the browser (Three.js):** WebGL is off unless rendered with
  `--gl cpu` (SwiftShader, identical per CPU architecture — use this) or `--gl gpu`
  (MCP: `gl: "cpu"`). `new THREE.WebGLRenderer({ preserveDrawingBuffer: true })`,
  `setPixelRatio(1)`, load `.glb` models in `setup` (`await
  new GLTFLoader().loadAsync(url)`), and in `render()` set everything from
  `seconds` and call `renderer.render` once: `mixer.setTime(seconds)`, never
  `mixer.update(delta)`, no `requestAnimationFrame`, no `THREE.Clock`.
- Sizes must be even; `durationInFrames` must be a positive integer.

## 4. Minimal React composition

```tsx
import { z } from 'zod';
import { defineComposition, interpolate, spring, Easing } from '@khepri-video/core';
import { loadInter } from '@khepri-video/fonts';
import { AbsoluteFill, Sequence, mountReact, useProps, useTime } from '@khepri-video/react';

const composition = defineComposition({
  id: 'my-video',                                  // lowercase-dashed
  schema: z.object({ title: z.string() }),         // any Standard Schema (zod, valibot, arktype)
  defaultProps: { title: 'Hello' },
  fps: 30,
  durationInFrames: 150,                           // 5 s
  size: '16:9',                                    // 1920x1080; or { width, height } or ['16:9', '9:16', '1:1']
});

function Title() {
  const { title } = useProps<{ title: string }>();
  const t = useTime();                             // seconds since this <Sequence> started
  const pop = spring({ time: t, damping: 14 });
  const fade = interpolate(t, [3, 3.5], [1, 0], { easing: Easing.inOutCubic });
  return (
    <AbsoluteFill style={{ display: 'grid', placeItems: 'center' }}>
      <h1 style={{ fontSize: 140, color: '#fff', opacity: fade, transform: `scale(${0.6 + 0.4 * pop})` }}>{title}</h1>
    </AbsoluteFill>
  );
}

function Video() {
  return (
    <AbsoluteFill style={{ fontFamily: 'Inter', background: '#0b0b1a' }}>
      <Sequence from={15} durationInFrames={120}><Title /></Sequence>
    </AbsoluteFill>
  );
}

mountReact(composition, Video, { setup: () => loadInter() });
```

Exactly one `mountReact` / `mount` per entry file. Props come from
`--props '{"title":"…"}'` and are validated by the schema.

## 5. References — read the one you need

- `references/react.md` — all React components and hooks, transitions,
  captions, media, recipes (stagger, typewriter, counters, charts).
- `references/html.md` — HTML compositions (`data-khepri`), CSS, GSAP.
- `references/vanilla.md` — `mount()` with canvas/DOM, `createVideo`.
- `references/rendering.md` — CLI flags, formats (ProRes/WebM alpha, GIF,
  PNG), multi-size, motion blur, props, chunks, cache, MCP tools,
  troubleshooting.

## 6. Quality bar for "good" videos

- Use easing or springs for every move; nothing linear unless intended.
- Stagger elements (4–8 frames apart) instead of animating all at once.
- Keep text inside the frame with margins (≥ 5 % of the short side),
  minimum ~28 px at 1080p; let `khepri_check` confirm.
- Give scenes room: ~0.4 s in, hold long enough to read (≈ 3 words/s), ~0.3 s out.
- Vertical (9:16): keep text in the centre; the check flags the platform UI zones.
- Prefer one strong accent colour, real contrast and the embedded font.
