# Contributing to Khepri

Thanks for helping! A few rules keep Khepri fast, safe and legally clean.

   . Apache/MIT code may be reused with attribution in `NOTICE`.
2. **Determinism first.** Everything that affects pixels must be a pure
   function of (composition, props, assets, time). Use `Rational`/`FrameRate`,
   never floating-point seconds, for scheduling.
3. **Cross-language parity.** Behavior shared by the Rust engine and the TS SDK
   is specified in `spec/` corpora; change both sides and the corpus together.
4. **Small kernel.** New features go into plugins/adapters unless they truly
   belong in the core.
5. **No new dependency without a reason** written in the PR (what it does, why
   we can't write it, its maintenance and license status).
6. **Security invariants** in `SECURITY.md` are non-negotiable.

## Checks

```sh
npm test && npm run typecheck
npm run test:engine && npm run lint:engine
cargo fmt --manifest-path engine/Cargo.toml --check
```

Sign off your commits (`git commit -s`) to certify the
[Developer Certificate of Origin](https://developercertificate.org/).
