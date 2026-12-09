# Khepri

**Deterministic, secure-by-default programmatic video. Apache-2.0.**

> *Khepri* — the Egyptian scarab god who rolls the sun across the sky, frame by frame.

Khepri turns code into video. Write compositions in **React, HTML/GSAP, vanilla
JS/Canvas, Lottie, Rive or Three.js**; Khepri renders them frame-exactly through
a small, auditable **Rust engine**.

> ⚠️ **Status: M0 — foundation.** Nothing renders yet. See the
> [roadmap](docs/ARCHITEKTUR.md#5-fahrplan).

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
  crates/khepri-time   exact rational time (shared corpus with the TS SDK)
  crates/khepri-cli    the `khepri` binary
packages/core      @khepri/core — compositions, schemas, exact time (TypeScript)
spec/              cross-language conformance corpora
docs/              architecture (German) and
```

## Development

Requirements: Rust (stable), Node ≥ 22.18.

```sh
npm ci            # installs dev tooling only; install scripts are disabled
npm test          # TypeScript tests
npm run typecheck
npm run test:engine
npm run lint:engine
```

## License

[Apache-2.0](LICENSE)
