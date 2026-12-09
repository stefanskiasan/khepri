# Khepri

**Deterministic, secure-by-default programmatic video. Apache-2.0.**

> *Khepri* — the Egyptian scarab god who rolls the sun across the sky, frame by frame.

Khepri turns code into video. Write compositions in **React, HTML/GSAP, vanilla
JS/Canvas, Lottie, Rive or Three.js**; Khepri renders them frame-exactly through
a small, auditable **Rust engine**.

> ⚠️ **Status: M6 — scale & AI.** Segment protocol + `concat`, `--chunks`,
> content-addressed cache, `khepri check` (layout lint), MCP server for agents.
> Also: M5 — pro features. Alpha formats (ProRes 4444, VP9), GIF, PNG
> sequences, linear-light motion blur, responsive sizes, captions, transitions,
> studio & player. Plus everything from M3: Vanilla, **React** and **plain HTML + GSAP**
> compositions; frame-exact video (engine-decoded); audio mixed offline with
> two-pass EBU R128 loudness. Enforced determinism, parallel rendering
> (bit-identical incl. audio) and `khepri verify`. macOS/Linux.
> See the [roadmap](docs/ARCHITEKTUR.md#5-fahrplan).

## Quick start

```sh
npm ci
cargo build --release --manifest-path engine/Cargo.toml
engine/target/release/khepri browser install     # pinned + SHA-256 verified
npm run khepri -- render examples/hello/video.ts -o hello.mp4 -j 4
npm run khepri -- verify examples/hello/video.ts   # proves pixel-identical re-renders
npm run khepri -- render examples/react/video.tsx -o react.mp4      # React + video + music
npm run khepri -- render examples/html-gsap/index.html -o html.mp4  # plain HTML + GSAP
npm run khepri -- studio examples/react/video.tsx --open             # live preview & scrubbing
npm run khepri -- render examples/lower-third/video.ts -o lt.mov --transparent --motion-blur 8 --size all
npm run khepri -- render examples/react/video.tsx -o fast.mp4 --chunks 4 --cache .khepri-cache
npm run khepri -- check examples/lower-third/video.ts --size 9:16      # layout lint
npm run khepri -- mcp                                                 # MCP server for AI agents (docs/MCP.md)
npm run khepri -- render examples/hello/video.ts --props '{"title":"Guten Morgen","subtitle":"…","accent":"#ff5500"}'
```

```ts
import { z } from 'zod';
import { defineComposition, spring } from '@khepri/core';
import { mount } from '@khepri/vanilla';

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

|                         | Khepri (goal)                                         |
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
packages/core      @khepri/core — compositions, schemas, exact time, animation
packages/vanilla   @khepri/vanilla — framework-free adapter (DOM/SVG/Canvas/WebGL)
packages/react     @khepri/react — React adapter (Sequence, Video, Audio, Img, hooks)
packages/html      @khepri/html — plain HTML + GSAP/CSS animations, <video>, <audio>
packages/player    @khepri/player — <khepri-player> web component (same clock as the engine)
packages/fonts     @khepri/fonts — embedded fonts (Inter 4.1, OFL)
packages/cli       @khepri/cli — bundles with esbuild, drives the engine, khepri studio
runtime/           clock.js + bridge.js shared by engine, player and studio
examples/hello     the scarab rolls the sun across the sky (vanilla)
examples/react     sequences, frame-exact video with sound, music (React)
examples/html-gsap plain HTML, GSAP timeline, CSS animation, video, audio
examples/lower-third transparent, responsive name banner (ProRes/WebM alpha, motion blur)
examples/captions  TransitionSeries (slide, wipe, iris) + karaoke captions from .srt
spec/              cross-language conformance corpora
docs/              architecture (German) and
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

## License

[Apache-2.0](LICENSE)
