# Security Policy

Khepri renders code that may come from users or AI agents. Security is a core
feature, not an add-on.

## Reporting a vulnerability

Please **do not open a public issue**. Use GitHub's private vulnerability
reporting ("Security" tab → "Report a vulnerability"). We aim to acknowledge
reports within 72 hours.

## Security invariants

These are guarantees. Breaking one is a security bug:

1. **Chrome sandbox stays on.** If it cannot start sandboxed, Khepri fails with
   an explanation — it never silently retries without the sandbox.
2. **Network is denied during render.** Only assets listed in the job's
   content-addressed manifest (SHA-256) are served. No private, loopback,
   link-local or cloud-metadata addresses are ever fetched (checked after DNS
   resolution).
3. **Local servers bind to loopback only**, require a per-session random token,
   and validate the `Host` header. Studio previews run on a separate origin.
4. **Downloaded binaries** (Chrome, FFmpeg) are verified by hash/signature
   before execution.
5. **No telemetry** and no license phone-home.
6. **Normal renders never use a browser profile with logins.** `khepri capture`
   against an external browser (e.g. BrowserOS) is explicit and never executes
   composition code there.

## Supply chain

- No `postinstall`/install scripts in Khepri packages; `ignore-scripts=true`.
- New dependency versions must be ≥ 7 days old (`min-release-age`).
- CI actions are pinned to commit SHAs; CI tokens are read-only.
- Releases (planned): npm trusted publishing (OIDC), SLSA provenance,
  CycloneDX SBOM, Sigstore-signed engine binaries.
