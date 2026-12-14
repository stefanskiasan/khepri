# Contributing to Khepri

Thanks for helping! Khepri renders code that other people — and AI agents —
write, so correctness, determinism and security are features, not chores.
This guide explains how to set up, what we expect from a change, and how
review works.

- Questions, bugs and ideas: [GitHub issues](https://github.com/theaisecurityarchitect/khepri/issues)
- Security problems: **never in a public issue** — see [SECURITY.md](SECURITY.md)
- Behaviour: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)

## 1. Ground rules

1. **Original work only.** Submit only code, docs, templates and tests you
   wrote yourself or may contribute under Apache-2.0; never copy material
   whose license does not allow it, and do not paste such material into AI
   tools to "rewrite" it. Code under Apache-2.0, MIT, BSD or similar may be
   reused with attribution in `NOTICE`.
2. **Security invariants are non-negotiable.** [SECURITY.md](SECURITY.md)
   lists them; [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) explains the trust
   boundaries. A change that touches a boundary must update the threat model
   in the same pull request.
3. **Determinism first.** Everything that affects pixels must be a pure
   function of (composition, props, assets, time). Use `Rational`/`FrameRate`,
   never floating-point seconds, for scheduling. `khepri verify` must stay
   green for every example.
4. **Cross-language parity.** Behaviour shared by the Rust engine and the TS
   SDK is specified in `spec/` corpora; change both sides and the corpus
   together.
5. **Small kernel.** New features go into adapters or optional modules unless
   they truly belong in the core.
6. **Honest docs.** Document what the code does today. Mark limitations
   plainly (see how HDR is described as "SDR content in an HDR container").

## 2. Setup

Requirements: Node ≥ 22.18, a stable Rust toolchain (rustup), Git.

```sh
git clone https://github.com/theaisecurityarchitect/khepri && cd khepri
npm ci --ignore-scripts
cargo build --release --manifest-path engine/Cargo.toml
npm run khepri -- render examples/hello/video.ts -o out/hello.mp4   # downloads the pinned browser + FFmpeg once
```

The dev CLI (`npm run khepri -- …`) uses `engine/target/release/khepri`
automatically. Useful entry points: `docs/ARCHITEKTUR.md` (architecture,
German), `runtime/clock.js` (virtual clock), `engine/crates/khepri-render`
(render pipeline), `packages/cli/src` (CLI, MCP, studio, cloud).

## 3. Making a change

1. **Open an issue first** for anything bigger than a bug fix or docs tweak,
   so we can agree on the approach before you invest time.
2. Work on a branch in your fork; keep pull requests focused (one concern
   per PR).
3. Add or update tests for every behaviour change (see §5).
4. Update docs in the same PR: README, `plugin/skills/khepri/` (what AI
   agents read), `site/` (the website), and SECURITY.md / THREAT_MODEL.md if
   security-relevant.
5. Run the checks (§6) locally; CI runs the same and more.
6. Fill in the pull request template honestly — including the security
   section.

## 4. Coding standards

### Rust (`engine/`)

- `cargo fmt`; `cargo clippy --all-targets -- -D warnings` with the
  workspace's **pedantic** lints.
- `unsafe_code` is **forbidden** workspace-wide. The single exception is one
  documented Win32 call in `khepri-browser`; new `unsafe` needs a maintainer's
  explicit agreement, a `// SAFETY:` comment and a threat-model note.
- No panics on input from outside the process (pages, files, CLI args, pods):
  return errors with an actionable message.
- Bounded resources: every loop over external data, every buffer and every
  wait has a limit or timeout.
- External processes (Chrome, FFmpeg, kubectl) are started with argument
  arrays, never through a shell, with protocol/format whitelists where the
  tool supports them.

### TypeScript (`packages/`, `runtime/`)

- `strict` TypeScript; `npm run typecheck` clean. Avoid `any` in public APIs.
- Node's native TypeScript (type stripping): no enums, namespaces or
  parameter properties in files Node runs directly.
- Never build shell command strings; use `spawn`/`spawnSync` with arrays
  (`shell: true` only for Windows `.cmd` shims with fixed arguments).
- Every path that comes from an MCP client must pass through `insideRoot`
  (and `realpath` for inputs that are read).
- `runtime/*.js` runs inside compositions: keep it dependency-free and
  deterministic.

### Dependencies

- Prefer writing a small piece of code over adding a dependency.
- A new dependency needs a reason in the PR: what it does, why we can't write
  it, its maintenance status and license.
- Licenses: permissive only (Apache-2.0, MIT, BSD, ISC, Zlib, Unicode); the
  Rust policy is enforced by `engine/deny.toml`.
- Versions are exact and at least **7 days old** (`min-release-age`); no
  install scripts (`ignore-scripts=true`).
- GitHub Actions are pinned to full commit SHAs with a version comment.

### Workflows (`.github/workflows/`)

Top-level `permissions: contents: read`; job permissions minimal and
commented; `persist-credentials: false`; no `${{ }}` expressions inside `run:`
scripts (pass them via `env:`); no caches in release builds. `zizmor` must
report nothing at low severity or above.

## 5. Tests

| Change | Expected test |
|---|---|
| Engine logic | `cargo test` unit test; browser tests skip if Chrome is missing |
| Anything that affects pixels | an example or test that passes `khepri verify` |
| CLI / MCP / studio | `node --test` in `packages/cli/test` (including the hostile-input cases) |
| Parsers of external data | malformed-input tests (huge sizes, NaN, truncation, traversal) |
| Templates | renders, `khepri check` without errors, `verify` green (CI new-user flow) |
| Security controls | a test that fails if the control is removed |

## 6. Checks before you push

```sh
npm test && npm run typecheck
cargo fmt --manifest-path engine/Cargo.toml --check
cargo clippy --manifest-path engine/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path engine/Cargo.toml
cargo deny --manifest-path engine/Cargo.toml check      # cargo install cargo-deny
npm run khepri -- verify examples/hello/video.ts
```

## 7. Commits and sign-off

- Write commit messages in English: a short summary line (≤ 72 characters),
  a blank line, then *why* the change is needed.
- Sign off every commit (`git commit -s`) to certify the
  [Developer Certificate of Origin](https://developercertificate.org/): you
  wrote the change or have the right to submit it under Apache-2.0.
- AI-assisted contributions are welcome. You are responsible for every line
  you submit: review it, test it, and make sure it does not reproduce code
  from incompatible sources.

## 8. Review and merging

- Every PR needs a maintainer's approval and green CI (Linux, macOS, Windows,
  supply-chain checks).
- Changes to security controls, the release pipeline, `unsafe` code or the
  threat model get an extra security review.
- Maintainers merge; `main` is protected against force-pushes and deletion.

## 9. Releases (maintainers)

Releases are built only by GitHub Actions: bump the versions, tag `vX.Y.Z`
(protected tags), and approve the `npm` environment deployment. npm
publishing uses Trusted Publishing (OIDC) with provenance; release assets get
signed build provenance and SBOMs. Nobody publishes from a laptop.

## License

By contributing you agree that your contributions are licensed under the
[Apache License 2.0](LICENSE).
