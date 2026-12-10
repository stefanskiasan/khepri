## What and why

<!-- What does this change, and why is it needed? Link the issue. -->

## How it was tested

<!-- Commands you ran and their results. For pixel-affecting changes: `khepri verify` on the affected examples. -->

## Checklist

- [ ] Tests added or updated for every behaviour change
- [ ] `npm test`, `npm run typecheck`, `cargo fmt --check`, `cargo clippy -- -D warnings`, `cargo test` pass locally
- [ ] Docs updated (README, `plugin/skills/khepri/`, `site/`) where users or agents are affected
- [ ] Commits are signed off (`git commit -s`, Developer Certificate of Origin)
- [ ] Only original work, or material whose license allows it (attributed in `NOTICE`)

## Security

- [ ] This change does **not** touch a trust boundary (network, file access, processes, servers, MCP tools, downloads, CI/release, parsing of external data)
- [ ] …or it does, and `docs/THREAT_MODEL.md` / `SECURITY.md` are updated and a test covers the control

<!-- Found a vulnerability? Do not describe it here — use the private report form under the Security tab. -->
