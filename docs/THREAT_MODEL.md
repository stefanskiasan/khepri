# Khepri threat model

This document describes what Khepri protects, against whom, where the trust
boundaries are and which control enforces each one. It is the reference for
reviewing changes: **a pull request that moves a trust boundary or weakens a
control must update this file**, and a way to break one of the guarantees
below is a security vulnerability (report it privately, see
[SECURITY.md](../SECURITY.md)).

The guarantees themselves are listed in SECURITY.md ("Security invariants").
This file explains why they exist and how they are enforced.

## 1. What Khepri is, from a security point of view

Khepri turns code into video. The code that describes a video (a
*composition*) is often **not written by the person running Khepri**: it comes
from templates, from other people, or from AI agents that write it on the
user's behalf. Khepri therefore treats composition code as untrusted and runs
it like a web browser runs a web page — in Chrome's sandbox, without network,
seeing only its own files.

```
 user / AI agent ──(MCP stdio, CLI args)──▶ khepri CLI (Node, user privileges)
                                               │ bundles with esbuild (no code execution)
                                               ▼
                                         Rust engine (user privileges)
             ┌──────────── CDP over a private pipe (no port) ───────────┐
             ▼                                                          │
   chrome-headless-shell, sandboxed            FFmpeg (separate process, protocol/format whitelists)
   runs composition code (untrusted)                 ▲ frames + audio from the engine
   network: denied; files: bundle only               │
```

Optional parts: `khepri studio` (local preview server), `khepri mcp` (agent
interface), `khepri cloud render` (Kubernetes pods), the release pipeline that
produces what users download, and the documentation website.

## 2. Assets

| Asset | Why it matters |
|---|---|
| The user's machine and files outside the project | Composition code must never read, write or exfiltrate them |
| The user's credentials and logged-in browser sessions | Never reachable from a render; renders never use a profile with logins |
| The user's network position (LAN, cloud metadata endpoints) | No SSRF: a render cannot make requests at all |
| Integrity of downloaded binaries (engine, browser, FFmpeg) and npm packages | Supply-chain attacks would run with the user's privileges |
| The user's Kubernetes cluster and kubectl credentials | Cloud rendering must not widen access or leave workloads behind |
| Determinism of output | Not a confidentiality issue, but a correctness promise users rely on |
| Maintainer accounts, release pipeline, npm scope `@khepri-video` | Compromise would reach every user |

## 3. Threat actors

1. **Malicious composition author** — ships a template, example or project
   that tries to escape the render (read files, reach the network, attack the
   host through the browser or FFmpeg).
2. **Prompt-injected or misbehaving AI agent** — calls the MCP tools with
   hostile arguments (paths outside the workspace, option injection) or
   writes hostile composition code.
3. **Malicious web page / other local process** — tries to reach Khepri's
   local servers (studio) from a browser tab (DNS rebinding, CSRF) or from
   another user on the same machine.
4. **Supply-chain attacker** — tampers with downloads, npm packages,
   dependencies, GitHub Actions, or impersonates the package name (the
   unscoped `khepri` package on npm belongs to someone else).
5. **Compromised or hostile cluster component** (cloud rendering) — a worker
   pod returns manipulated data.

Out of scope: an attacker who already runs code as the user or as root on the
machine; a compromised Kubernetes control plane; vulnerabilities in Chrome,
FFmpeg or the OS kernel themselves (we limit their impact and keep them
pinned and updatable, but do not fix them).

## 4. Trust boundaries and controls

### B1 — Composition code ↔ the host (the main boundary)

| Threat | Control | Where |
|---|---|---|
| Attack surface of the 3D APIs (WebGL/WebGPU, GPU drivers, SwiftShader's shader compiler) | Off by default (`--disable-3d-apis`); only `--gl cpu` (SwiftShader) or `--gl gpu` turns WebGL on, per render, never from composition code. Every mode keeps the GPU process and renderer sandboxed | `launch.rs` (`Gl`, tested), `workers.rs` (off by default, tested) |
| Escape from the renderer process | Chrome's sandbox is always on; flags that weaken it (`--no-sandbox`, `--disable-web-security`, `--single-process`, …) are refused even when requested | `khepri-browser/src/launch.rs` (`FORBIDDEN_FLAGS`, tested) |
| Network access, SSRF, data exfiltration | Every request is answered by the engine via CDP `Fetch`, only from files inside the bundle; DNS and proxy are black-holed as a second layer; documents get `connect-src 'self'`; blocked requests are reported | `khepri-render/src/serve.rs`, `page.rs`, launch flags |
| Reading files outside the bundle | Paths are percent-decoded, `..`/absolute/backslash segments refused, canonicalized, symlinks out of the bundle refused | `serve.rs::resolve` (tested, incl. symlink test) |
| Control of the browser via a debugging port | No port at all: CDP runs over a private pipe (fd 3/4 on Unix, inherited anonymous pipe handles on Windows) | `launch.rs` |
| Using the user's logins | Every render uses a fresh, empty, temporary profile, deleted afterwards | `launch.rs` |
| Page-controlled data reaching files or FFmpeg | Audio clip sources from the page are resolved only inside the bundle; OTIO sequence/caption names are serialized as JSON data; media copies create folders one level at a time and refuse symlinked folders | `lib.rs::collect_clips`, `otio.rs` |
| Overwriting user files through symlinks planted in a project (e.g. `out/.x.tmp -> ~/.bashrc`) | The engine never writes through a symlink: every output, temp file, frame, sidecar, timeline and cache copy is written to a new file with an unpredictable name (`create_new`) and renamed into place, which replaces a link instead of following it | `lib.rs::write_replace`, `copy_replace`, `sibling` (regression test) |
| Pulling host files into the bundle (`import '../../secret.txt'`, `?worker`, dynamic `import()`/`require` patterns, symlinks) | Every file esbuild resolves *or loads* — also inside worker builds — must lie inside the project root after following symlinks; HTML assets likewise | `bundle.ts::containPlugin` (onResolve + onLoad), `assertInside` (tests) |
| Hostile media / LUT files attacking parsers | FFmpeg runs as a separate process with protocol and format whitelists; `.cube` LUTs are parsed by Khepri with size, count and finiteness limits and never reach an FFmpeg filtergraph | `khepri-encode`, `color.rs` (fuzz-style malformed-input tests) |
| Resource exhaustion (disk, CPU) | Bounded channels and audio padding (`apad=whole_dur` + `-t`), timeouts on page operations, hold/timer checks | `khepri-render`, `khepri-audio` |

Residual risk: a Chrome sandbox escape (a Chrome 0-day) would run with the
user's privileges. Mitigation: pinned, hash-verified Chrome updated through
releases; for untrusted code at scale, render in the hardened Kubernetes
workers (B5) or another isolated environment.

### B2 — AI agent ↔ the user's workspace (MCP)

| Threat | Control |
|---|---|
| Paths outside the workspace (`../`, absolute paths, symlinks) | Every path argument goes through `insideRoot`; inputs (entry, LUT) are checked again after `realpath`; outputs (`writableInsideRoot`) must not be symlinks and their deepest existing folder must resolve inside the workspace; bundling is limited to the workspace |
| Option injection into the engine | Arguments are built as arrays, typed and validated against the tool schema; no shell is involved |
| The agent fetching an unrelated package | Project `.mcp.json` uses `npx --no-install khepri mcp`; docs never recommend a bare `npx khepri` outside a project |
| stdout corruption of the protocol | Downloads and installs log to stderr only |

The MCP server has no tool that writes arbitrary files, runs shell commands or
reaches the network; it renders, checks, verifies and inspects. The one
external program it can start besides the engine is the user's own Blender
(`khepri_blender`, see B8).

### B3 — Local servers ↔ other web origins and local users (studio)

Loopback-only binding, two separate origins (UI and preview), 192-bit
capability tokens in the URL path, `Host` header validation against DNS
rebinding, strict CSP, `frame-ancestors`, `X-Frame-Options: DENY` on the UI,
`Referrer-Policy: no-referrer`, and no write endpoints. Covered by
`packages/cli/test/studio.test.ts`.

### B4 — Khepri ↔ the internet at install and first run (supply chain)

| Threat | Control |
|---|---|
| Tampered engine download | SHA-256 of every engine is embedded in the npm CLI package, which itself carries npm provenance; mismatch → refuse to run |
| Tampered browser download | SHA-256 per platform pinned in the engine source (Chrome for Testing publishes none) |
| Tampered FFmpeg | Khepri builds FFmpeg itself from hash-pinned sources in CI; SHA-256 per binary pinned in the CLI; complete corresponding source published |
| Malicious npm dependency code at install | `ignore-scripts=true` in the repo and in every generated project; exact versions; new versions only after 7 days (`min-release-age`) |
| Typosquatting / name confusion | Everything lives under the `@khepri-video` scope; `create-khepri` is the entry point |
| Vulnerable dependencies | `cargo deny` (RustSec advisories, licenses, crates.io only) and `npm audit` on every commit |

### B5 — Coordinator ↔ Kubernetes worker pods (cloud rendering)

Pods run the worker image (built only from verified binaries, base image
pinned by digest) as non-root with a read-only root filesystem, no
capabilities, `allowPrivilegeEscalation: false`, no service-account token, no
host namespaces, a deadline, a deny-all NetworkPolicy and a seccomp profile
that is Docker's default plus exactly `clone`, `unshare` and `chroot` (what
Chrome's sandbox needs). On nodes that restrict unprivileged user namespaces,
an AppArmor profile (containerd's default plus `userns`) grants them to the
worker only. Chrome's sandbox stays on inside the pod.

The coordinator uses only `kubectl` with the user's own credentials and
arguments built as arrays; namespace, context, image and profile names are
validated. Everything a pod returns is treated as untrusted: size limits on
segments and sidecars, sidecar schema validation, segment contiguity checks,
FFmpeg concat restricted to the `file` protocol, audio resolved only from the
local bundle, sidecars compared with the exact range and format each pod was
assigned, a size limit per segment and for the whole run, and pod output
stripped of terminal control sequences before it is printed. Pods are deleted
on success, failure and interruption (SIGINT, SIGTERM, SIGHUP; deletion is
retried and a manual command printed if it fails), and end by themselves at
their deadline. SBOM tools in the release pipeline run in a job without write
or signing permissions, and the release job accepts exactly its two SBOM files
after checking their format. The worker image takes engine hashes from the npm
package after `npm audit signatures` has verified registry signatures and
provenance. Temporary work folders are private (0700) and unpredictably named.

Platforms without user namespaces (e.g. AWS Lambda) are deliberately not
supported, because Chrome could only run there with its sandbox disabled.

### B6 — Contributors ↔ users (release pipeline)

| Threat | Control |
|---|---|
| Stolen npm token | No token exists: npm Trusted Publishing (OIDC) from one workflow file, in a protected `npm` environment that requires a maintainer's approval |
| Malicious tag or rewritten history | Rulesets protect release tags (`v*`, `ffmpeg-*`) and `main` (no deletion, no force push) |
| Compromised GitHub Action | Every action pinned to a full commit SHA; read-only default token; job-level minimal permissions; `persist-credentials: false`; no template expansion inside scripts; no caches in release builds; `zizmor` audits the workflows on every commit |
| Undetectable tampering after the fact | npm provenance for every package; Sigstore-signed build provenance and CycloneDX SBOMs for release assets |

Residual risk: a compromised maintainer account. Mitigations: hardware-key 2FA
on GitHub and npm, required approval for publishing, signed provenance that
makes unexpected builds visible.

### B7 — Documentation website ↔ visitors

Static HTML/CSS without JavaScript, no third-party requests or trackers,
self-hosted fonts, a restrictive Content-Security-Policy, deployed only from
`main` by a pinned GitHub Pages workflow.

### B8 — Khepri ↔ the user's Blender (3D clips)

`khepri blender` and `khepri_blender` start a Blender the user installed;
Khepri never downloads or bundles it.

| Threat | Control |
|---|---|
| Python embedded in a `.blend` file (drivers, startup scripts) | Blender always runs with `-Y` (auto-run off, also if the user enabled it in preferences); Khepri itself passes no Python to Blender |
| A scene reaching the network | `--offline-mode` on every run |
| Option injection | Arguments are an array (no shell); engine, device, fps and frame range are validated against fixed lists and patterns; the scene path is one argument |
| An agent choosing the executable | The MCP tool has no binary parameter; Blender comes from `KHEPRI_BLENDER`, `PATH` or the install folders |
| Frames redirected to other files | Blender renders into a fresh private temporary folder; only regular files (no symlinks) are read back; the clip is written to an unpredictable temporary name and renamed over the target, never through a symlink |
| FFmpeg interpreting file names or patterns | Frames are streamed to FFmpeg over stdin (`image2pipe`); FFmpeg opens no input path |

Blender itself runs **outside** Khepri's sandbox with the user's rights and
parses the `.blend` file natively. A malicious scene is not contained by
Khepri; render scenes you trust (listed under known limitations).

## 5. Known limitations

- **Determinism vs. history:** compositions that keep state across frames can
  render differently depending on order; `khepri verify` detects this. It is a
  correctness issue, not a security boundary.
- **System FFmpeg:** with `KHEPRI_SYSTEM_FFMPEG=1` or on platforms without a
  pinned build, Khepri uses whatever FFmpeg is installed; its integrity is
  then the user's responsibility.
- **Fonts and media inside a bundle** are parsed by Chrome and FFmpeg; a
  malicious file is contained by the sandbox (Chrome) or process isolation
  (FFmpeg), not prevented.
- **Bundling** uses esbuild, which does not execute project code; but
  dependencies the user installs into their own project are their own supply
  chain (Khepri's templates disable install scripts by default).
- **Path checks and concurrent attackers:** symlink checks on MCP inputs (e.g.
  a LUT) happen before the engine opens the file. An attacker who can change
  the workspace *while* a render starts could swap a path in between; the
  engine re-checks that the LUT is a regular file and bounds what it reads.
  Defending against a concurrent local attacker with write access to the
  workspace is out of scope.
- **WebGL when turned on:** `--gl cpu` uses SwiftShader, which Chrome calls
  "unsafe" as a fallback for arbitrary websites because its shader compiler
  adds attack surface; `--gl gpu` exposes the GPU driver. Both stay inside
  Chrome's GPU-process sandbox. Only turn WebGL on for compositions you
  would render anyway; for untrusted code at scale use the isolated
  Kubernetes workers.
- **Blender is not sandboxed by Khepri:** `khepri blender` runs the user's
  Blender with their rights. Python auto-run and network are off, but a
  crafted `.blend` that exploits Blender's own file parser is not contained.
  Treat `.blend` files like any other program input you open yourself.
- **Windows pipe handles:** while Chrome starts, its two pipe handles are
  briefly inheritable; another process the engine starts at that instant
  (e.g. FFmpeg in a parallel chunk) could inherit them. The effect is slower
  crash detection (CDP timeouts still apply), not data exposure.

## 6. Keeping this document true

- Every control above names where it lives; tests that cover it must keep
  passing, and new boundaries need new tests.
- Review this file when adding a command, a server, a network access, a file
  write, a new binary, a CI workflow, or a new place where external data is
  parsed.
- Last full review: 2026-12-10 (independent review of everything since
  v0.3.0; one high and several medium findings fixed before release, each
  with a regression test).
