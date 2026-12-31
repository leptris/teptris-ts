# CLAUDE.md — teptris-ts (npm: teptris)

## Mission

Be the best TOML parser and builder ever made — in C, Ruby, Rust, and
JS — measured, not claimed. This binding's bar, and the family
ledger/plan, live in the engine's
[BEST-EVER.md](https://github.com/leptris/teptris/blob/main/BEST-EVER.md).
"At parity" or "unmeasured" is an open gap. **The open JS gap: smol-toml
is only at parity — the mission requires strictly beating it on every
shape, parse and emit.**

## Operating laws (this binding)

- The runtime SSOT is `leptris-runtime.toml` (docs/runtime-native-release.md
  in leptris/.github): `engine_version`, `package_version` (==
  package.json version), the node/OS matrix, the emsdk pin and the
  engine-version accessor (`engineVersion`). No workflow inlines an
  engine ref, an emsdk version or a node version — a version bump edits
  the SSOT + package metadata in the same PR.
- Releases: the shared train (release.yml → leptris/.github
  npm-wasm-release.yml, or dispatch release.yml) checks out the engine
  at the SSOT tag, builds under the zero-warning gate, runs the full
  `npm test` on the SSOT node x OS matrix, publishes through npm
  Trusted Publishing (OIDC, provenance) after the check-first guard,
  then owns the `v<package_version>` tag and the GitHub release with
  the wasm assets. `release-dryrun.yml` rehearses the matrix on PRs.
  Verify from the registry: npm CDN lags minutes behind a successful
  publish.
- Every release is gated by the shared published-package smoke
  (wasm-smoke.yml → npm-wasm-smoke.yml): install from npm, call the
  `engineVersion()` named export and assert it equals the SSOT pin,
  then round-trip `scripts/runtime_smoke.mjs`.
- The wasm module is built with the zero-warning gate; WASM_BIGINT=1
  is explicit (emsdk defaults drift); never force-export `_malloc`
  alongside ASAN (allocator split) — use the `wasm_alloc` bridge.
- All changes through PRs (rebase-merge); the shared node matrix + the
  repo lanes in ci.yml (headless browser smoke, smol-toml differential,
  js-tier bench) gate the merge. binding-surface-parity runs
  report-only against the engine pin.
