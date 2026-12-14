# Khepri

<p align="center">
  <img src="docs/media/hero.gif" width="800" alt="Khepri: deterministic video from code. A sun rolls along a frame timeline while the adapters React, HTML + CSS and TypeScript cycle. Rendered by Khepri itself from docs/media/hero.tsx.">
</p>

**Deterministic, secure-by-default programmatic video. Apache-2.0.**

**[Documentation & gallery →](https://theaisecurityarchitect.github.io/khepri/)**

> *Khepri* — the Egyptian scarab god who rolls the sun across the sky, frame by frame.

Khepri turns code into video. Write compositions in **React, plain HTML/CSS
(+ GSAP) or vanilla TypeScript/Canvas**; Khepri renders them frame-exactly
through a small, auditable **Rust engine** — and AI agents can drive it.

> **Status: 0.3 (alpha).** macOS, Linux and Windows (x64, no WSL needed). APIs may still
> change. See the [roadmap](docs/ARCHITEKTUR.md#5-fahrplan).

## Quick start

Requirements: Node ≥ 22.18. That's it.

```sh
npm create khepri@latest my-video
cd my-video
npm run studio     # live preview: scrub, edit props, hot reload
npm run render     # → out/video.mp4
```

The engine, a pinned headless browser and a static FFmpeg download on first
use and are verified by SHA-256 before they run (FFmpeg is GPL and runs as a
separate program; sources are in its [release](https://github.com/theaisecurityarchitect/khepri/releases/tag/ffmpeg-9.1-khepri1).
Set `KHEPRI_FFMPEG` to use your own). Templates: `--template react` (default),
`html`, `vanilla`, or a ready-made video to adapt: `captions` (vertical clip
with word-by-word captions), `promo` (15-second product promo, 16:9 + 9:16),
`chart` (animated bar + line chart from data):

```sh
npm create khepri@latest my-promo -- --template promo
```

> Packages live under [`@khepri-video`](https://www.npmjs.com/org/khepri-video)
> on npm. The unscoped npm package `khepri` is an **unrelated** project: outside
> a project use `npx @khepri-video/cli …`; inside a project, `npm run …` and
> `npx khepri …` use the project's own CLI.

## Make videos with Claude Code (or any MCP client)

Every new project already contains the Khepri skill, `AGENTS.md` and an
`.mcp.json`. Open the folder in Claude Code and describe the video. Claude
writes the composition, **looks at rendered frames**, fixes layout issues
found by `khepri check` and renders the file.

To have Khepri available in every project, install the plugin:

```
/plugin marketplace add theaisecurityarchitect/khepri
/plugin install khepri@khepri
```

MCP tools: `khepri_frame` (a frame as an image), `khepri_check` (layout lint,
incl. TikTok/Reels safe areas), `khepri_render`, `khepri_verify`,
`khepri_info`, `khepri_blender` and `khepri_sequence` (3D clips, see below) —
confined to the project folder. See [docs/MCP.md](docs/MCP.md).

## Rendering

```sh
npx khepri render src/video.tsx -o out/video.mp4 --props '{"title":"Hi"}'
npx khepri render src/video.tsx -o out/clip.mov --transparent --motion-blur 8   # ProRes 4444 with alpha
npx khepri render src/video.tsx -o out/clip.mp4 --size all                     # 16:9, 9:16 and 1:1
npx khepri render src/video.tsx -o out/video.mp4 --otio                        # + out/video.otio for editors
npx khepri check  src/video.tsx --size 9:16                                    # layout lint
npx khepri verify src/video.tsx                                                # proves pixel-identical re-renders
```

Formats: H.264 MP4 · ProRes 4444 (alpha) · VP9 WebM (alpha) · GIF · PNG
sequence. Audio is mixed offline and normalised to −14 LUFS.

`--otio [file.otio]` also writes an [OpenTimelineIO](https://opentimeline.io)
timeline, so the render opens as an editable timeline in DaVinci Resolve,
Premiere (via OTIO adapters) or the OTIO tools: a video track with the
rendered file, one audio track per overlapping layer with every audio clip
(source, in-point, offset, duration; volume and fades as metadata), named
sequences (`<Sequence name="Intro">`, `data-name` in HTML) as timeline markers
and captions (`<Captions>`) as clip markers. Times are exact frame counts,
paths are relative, and the audio sources are copied to `<file>.otio.media/`.

### Color: LUTs and HDR delivery

```sh
npx khepri render src/video.tsx -o out/graded.mp4 --lut looks/teal-orange.cube  # 3D LUT on every frame
npx khepri render src/video.tsx -o out/hdr.mov --hdr pq     # ProRes 4444, BT.2020 PQ, 10-bit
npx khepri render src/video.tsx -o out/hdr.mp4 --hdr hlg    # H.264 High 10, BT.2020 HLG
npx khepri render src/video.tsx -o out/hdr.webm --hdr pq    # VP9 profile 2, BT.2020 PQ
```

- `--lut` takes an Adobe/Resolve `.cube` 3D LUT (`LUT_3D_SIZE` 2–65, at most
  32 MiB, `DOMAIN_MIN`/`DOMAIN_MAX` honoured, 1D LUTs refused). The engine
  parses and validates the file itself and applies it with tetrahedral
  interpolation to the captured sRGB frame (display-referred in and out, as
  grading tools export looks). Frames then go to FFmpeg as 16-bit RGB; PNG
  sequences become 16-bit PNGs.
- `--hdr pq|hlg` writes a correctly tagged BT.2020, 10-bit HDR file. **This is
  SDR content in an HDR container, not true HDR**: Chrome only draws 8-bit
  sRGB, so nothing is brighter than SDR white. Following ITU-R BT.2408, each
  frame is linearized, converted from BT.709 to BT.2020 primaries and encoded
  with PQ (SDR reference white = 203 cd/m², 58 % signal) or HLG (reference
  white at 75 % via the inverse BT.2100 OOTF for a 1000 cd/m² display). The
  math runs in the engine on raw frames (deterministic, no zscale needed); PQ
  files also carry SMPTE ST 2086 mastering metadata (BT.709 primaries, D65,
  203 cd/m²) and MaxCLL/MaxFALL 203. Use it to place graphics next to real HDR
  footage at the right brightness. Formats: `.mov` (ProRes 4444, also with
  `--transparent`), `.webm` (VP9 profile 2, no alpha), `.mp4` (H.264 High 10 —
  widely supported by software players and YouTube, but often not
  hardware-decoded). GIF and PNG sequences are refused.
- With both, the LUT runs first (on SDR), then the HDR conversion.

### 3D from Blender

Build a scene in Blender — by hand or with an AI agent through a Blender MCP
server — and use the render like any other clip:

```sh
npx khepri blender scene.blend --fps 30 -o ring.mov       # your Blender install renders, Khepri packs
npx khepri blender scene.blend --engine cycles --device METAL --frames 1-120
npx khepri sequence renders/ --fps 24 -o shot.mov          # any PNG/JPEG/WebP/TIFF/EXR frames
```

```tsx
import ring from './ring.mov';
<Video src={ring} fit="contain" />   // alpha kept when the scene uses Film › Transparent
```

- The clip is lossless (PNG frames in QuickTime, 8-bit RGBA) and frame-exact,
  so the composition stays deterministic. `--fps` must equal the scene's
  frame rate (Output › Frame Rate).
- Renders are cached: an unchanged `.blend` with the same settings and
  Blender version is not rendered again (`--force` re-renders). Textures the
  scene links from other files are not part of the cache key.
- Blender is **not** bundled and Khepri runs no Python inside it: it only
  calls Blender's command line (`-b -Y --offline-mode … -a`), with Python
  auto-run and network access off. Blender runs outside Khepri's sandbox
  with your rights — render scenes you trust. Found via `--blender`,
  `KHEPRI_BLENDER`, `PATH` or the usual install folders.
- EEVEE needs a GPU; on servers without one use `--engine cycles`.
- OpenEXR frames are converted from linear light to sRGB.

See [`examples/blender`](examples/blender).

### 3D in the browser (Three.js, glTF)

Real-time 3D runs inside the composition, like everything else: draw with
Three.js (or plain WebGL), load `.glb` models, and set the scene from the
frame's time. WebGL is **off** unless you turn it on:

```sh
npx khepri render video.ts --gl cpu -o out.mp4   # SwiftShader: same pixels on every machine of one CPU type
npx khepri render video.ts --gl gpu -o out.mp4   # your GPU: faster, pixels depend on the GPU
```

```ts
import model from './ring.glb';
const gltf = await new GLTFLoader().loadAsync(model);   // in setup()
mixer.setTime(seconds);                                // in render(): absolute time, never update(delta)
renderer.render(scene, camera);
```

- `--gl cpu` is the one to use for deterministic output. Every render is
  reproducible, and machines with the same CPU architecture agree byte for
  byte: CI checks that a Three.js frame is identical on Linux x64, Windows
  x64 and Windows on ARM (which runs the x64 build). Apple Silicon (arm64)
  differs slightly (in our test, 0.3 % of pixels off by one step of 255),
  so render final videos on one architecture. `--gl gpu` is reproducible on one machine, but GPUs and
  drivers round differently.
- Create the renderer with `preserveDrawingBuffer: true` and
  `setPixelRatio(1)`; draw once per `render()` call, no animation loop.
- Bundles can import `.glb` (self-contained glTF), `.hdr` and `.ktx2`.
- Why opt-in: composition code is treated as untrusted, and WebGL is a large
  part of Chrome's attack surface. Chrome's sandbox stays on in every mode.
- The flag works for `render`, `verify`, `check`, `info` and
  `cloud render`, and as `gl` on the MCP tools.

See [`examples/three`](examples/three).

## Developing Khepri

```sh
npm ci
cargo build --release --manifest-path engine/Cargo.toml
npm run khepri -- render examples/hello/video.ts -o hello.mp4 -j 4
npm run khepri -- render examples/react/video.tsx -o react.mp4      # React + video + music
npm run khepri -- render examples/html-gsap/index.html -o html.mp4  # plain HTML + GSAP
npm run khepri -- verify examples/worker/video.ts                   # Web Workers, deterministic
npm run khepri -- studio examples/react/video.tsx --open
npm run khepri -- render examples/react/video.tsx -o fast.mp4 --chunks 4 --cache .khepri-cache
```

```ts
import { z } from 'zod';
import { defineComposition, spring } from '@khepri-video/core';
import { mount } from '@khepri-video/vanilla';

const hello = defineComposition({
  id: 'hello',
  schema: z.object({ title: z.string() }),
  defaultProps: { title: 'Hello' },
  fps: 30,
  durationInFrames: 90,
  size: '16:9', // or ['16:9', '9:16', '1:1']
});

mount(hello, {
  setup: ({ root, props }) => {
    const h1 = root.appendChild(document.createElement('h1'));
    h1.textContent = props.title;
    return { h1 };
  },
  render: ({ state, seconds }) => {
    state.h1.style.transform = `scale(${spring({ time: seconds })})`;
  },
});
```

## Why another video framework?

|                         | Khepri (design goals; see the roadmap for what ships today) |
|-------------------------|-------------------------------------------------------|
| License                 | Apache-2.0. No seats, no headcount rules, no telemetry |
| Authoring               | React, HTML/GSAP, vanilla, Lottie, Rive, Three — one core |
| Determinism             | **Enforced**: virtual clock everywhere (incl. workers & audio), violations fail loudly, `khepri verify` double-renders |
| Quality                 | Lossless capture, exact rational time, true motion blur, color management/HDR, EBU R128 loudness |
| Security                | Chrome sandbox on, **network denied** except a content-addressed asset manifest, hash-verified binaries, studio on loopback with token |
| Formats                 | One composition → 9:16, 1:1 and 16:9 (responsive) |
| Scale                   | Same chunk protocol locally, on Kubernetes, Lambda and Cloud Run; incremental re-render cache |
| AI-native               | MCP server, agent skills, `khepri check` (layout + vision QA), OpenTimelineIO export |

## Layout

```
engine/            Rust workspace (khepri-engine): CDP, capture, encode, audio, sandbox, CLI
  crates/khepri-time     exact rational time (shared corpus with the TS SDK)
  crates/khepri-cdp      minimal CDP client (pipe transport, no debugging port)
  crates/khepri-browser  pinned, hash-verified chrome-headless-shell; hardened launch
  crates/khepri-encode   FFmpeg backend (protocol/format whitelists, BT.709), frame extraction, muxing
  crates/khepri-audio    offline mix, fades, two-pass loudness (EBU R128)
  crates/khepri-render   serve-via-CDP-Fetch (network denied), seek, capture, encode
  crates/khepri-cli      the `khepri` binary
packages/core      @khepri-video/core — compositions, schemas, exact time, animation
packages/vanilla   @khepri-video/vanilla — framework-free adapter (DOM/SVG/Canvas/WebGL)
packages/react     @khepri-video/react — React adapter (Sequence, Video, Audio, Img, hooks)
packages/html      @khepri-video/html — plain HTML + GSAP/CSS animations, <video>, <audio>
packages/player    @khepri-video/player — <khepri-player> web component (same clock as the engine)
packages/fonts     @khepri-video/fonts — embedded fonts (Inter 4.1, OFL)
packages/cli       @khepri-video/cli — bundles with esbuild, drives the engine, khepri studio
runtime/           clock.js + bridge.js shared by engine, player and studio
examples/hello     the scarab rolls the sun across the sky (vanilla)
examples/react     sequences, frame-exact video with sound, music (React)
examples/html-gsap plain HTML, GSAP timeline, CSS animation, video, audio
examples/lower-third transparent, responsive name banner (ProRes/WebM alpha, motion blur)
examples/captions  TransitionSeries (slide, wipe, iris) + karaoke captions from .srt
examples/worker    Web Workers: Julia set computed in a worker + OffscreenCanvas animation
examples/blender   3D from Blender: a lossless clip with alpha under an HTML title
examples/three     Three.js + a glTF model with its Blender animation (--gl cpu)
spec/              cross-language conformance corpora
docs/              architecture (German), threat model, README hero (docs/media/hero.tsx)
site/              documentation website, plain HTML/CSS (`node scripts/site.ts --out _site` adds the gallery)
```

## Development

Requirements: Rust (stable), Node ≥ 22.18, FFmpeg.

```sh
npm ci            # installs dev tooling only; install scripts are disabled
npm test          # TypeScript tests
npm run typecheck
npm run test:engine
npm run lint:engine
```

## Original work

Khepri is written from scratch. Contributions must be your own work; code
from permissively licensed projects may be reused only with attribution in
`NOTICE`.

## Contributing and security

Contributions are welcome — read [CONTRIBUTING.md](CONTRIBUTING.md) (setup,
standards, review) and the [Code of Conduct](CODE_OF_CONDUCT.md). How Khepri
protects users is described in [SECURITY.md](SECURITY.md) and the
[threat model](docs/THREAT_MODEL.md); report vulnerabilities privately via the
Security tab.

## License

[Apache-2.0](LICENSE)
