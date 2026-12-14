# Security Policy

Khepri renders code that may come from users or AI agents. Security is a core
feature, not an add-on.

## Reporting a vulnerability

Please **do not open a public issue**. Use GitHub's private vulnerability
reporting ("Security" tab → "Report a vulnerability"). We aim to acknowledge
reports within 72 hours.

## Security invariants

Why these exist and how each is enforced: [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md).

These are guarantees. Breaking one is a security bug:

1. **Chrome sandbox stays on.** If it cannot start sandboxed, Khepri fails with
   an explanation — it never silently retries without the sandbox.
2. **Network is denied during render.** The engine answers every page request
   itself (CDP `Fetch`) and only with files inside the bundle directory
   (canonicalized, symlinks out of the bundle refused). Everything else is
   blocked and reported; DNS and the proxy are black-holed as a second layer,
   and documents get a `connect-src 'self'` CSP. Web Worker scripts,
   `importScripts()` and worker `fetch()` go through the same interception
   (covered by `engine/crates/khepri-render/tests/workers.rs`), and JS
   responses carry the same CSP, which workers apply to themselves. The engine never fetches
   remote URLs, so private/metadata addresses are unreachable. *Planned:* a
   content-addressed (SHA-256) asset manifest per job.
3. **Local servers bind to loopback only**, require a per-session random token,
   and validate the `Host` header. Studio previews run on a separate origin.
   Concretely, `khepri studio`:
   - serves the UI and the preview from two `127.0.0.1` ports (two origins), so
     composition code can never script the studio;
   - uses 192-bit capability tokens in the URL path (no cookies — cookies
     ignore ports), `Referrer-Policy: no-referrer`, strict CSP, `frame-ancestors`
     limited to the studio, `X-Frame-Options: DENY` on the UI;
   - refuses foreign `Host` headers (DNS rebinding) and has **no write
     endpoints**; video frames are only decoded for files inside the bundle.
   These properties are covered by `packages/cli/test/studio.test.ts`.
4. **Downloaded binaries are verified.** `khepri browser install` checks the
   pinned chrome-headless-shell against a SHA-256 in the source. The CLI
   verifies the engine and Khepri's pinned static FFmpeg build against SHA-256
   hashes shipped inside the npm package before running them (a system FFmpeg
   is only used with `KHEPRI_SYSTEM_FFMPEG=1` or when no pinned build exists).
   FFmpeg runs with protocol/format whitelists (also when joining segments
   rendered on other machines).
5. **No telemetry** and no license phone-home.
6. **Renders never write through symlinks** and compositions can only import
   files from their own project (checked after following symlinks).
7. **Normal renders never use a browser profile with logins.** `khepri capture`
   against an external browser (e.g. BrowserOS) is explicit and never executes
   composition code there.

## Linux with restricted user namespaces (Ubuntu 23.10+)

Chrome's sandbox needs unprivileged user namespaces. Ubuntu 23.10 and later
only allow them for programs with an AppArmor profile. Instead of switching
the restriction off for the whole system, install the profile Khepri ships for
its own browser (it matches only `chrome-headless-shell` in Khepri's cache):

```sh
sudo install -m 644 scripts/apparmor-khepri-chrome /etc/apparmor.d/khepri-chrome
sudo apparmor_parser -r /etc/apparmor.d/khepri-chrome
```

Kubernetes nodes use `cloud/apparmor-khepri` instead (see cloud/README.md).

## Supply chain

- No `postinstall`/install scripts in Khepri packages; `ignore-scripts=true`.
- New dependency versions must be ≥ 7 days old (`min-release-age`).
- CI actions are pinned to commit SHAs; CI tokens are read-only.
- CI checks every commit: `cargo deny` (RustSec advisories, licenses, only
  crates.io), `npm audit`, and `zizmor` for the workflows themselves.
- Releases are built only by GitHub Actions from a protected tag and published
  to npm via Trusted Publishing (OIDC, no stored token), after a maintainer's
  approval in the protected `npm` environment. Every npm package carries an
  npm provenance attestation.
- Release assets (engines, tarballs, SBOMs) carry Sigstore-signed build
  provenance: `gh attestation verify <file> --repo theaisecurityarchitect/khepri`.
- Each release ships CycloneDX SBOMs for the npm packages and the engine.
- The only `unsafe` Rust is one documented Win32 call (making a pipe handle
  inheritable for Chrome on Windows); all other crates forbid `unsafe`.
