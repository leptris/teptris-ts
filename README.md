# teptris (JavaScript/TypeScript)

[![ci](https://github.com/leptris/teptris-ts/actions/workflows/ci.yml/badge.svg)](https://github.com/leptris/teptris-ts/actions/workflows/ci.yml)

**Mission: be the best TOML parser and builder ever made — in C, Ruby,
Rust, and JS — measured, not claimed.** The bar and the family ledger:
[BEST-EVER.md](https://github.com/leptris/teptris/blob/main/BEST-EVER.md).

TOML for JavaScript at libteptris speed — the engine compiled to
WebAssembly (emscripten, ES module), no fallback.

```js
import { init } from "teptris";

const teptris = await init();
teptris.loads('a = 1');               // → { a: 1 }
teptris.dump(obj);                    // → canonical TOML string
teptris.dumpJson(obj);                // → natural JSON string
teptris.edit(src, "serve.port", "9090"); // → the file with ONE value rewritten
const schema = teptris.compileSchema('{"properties":{"port":{"type":"integer"}}}');
schema.validate('port = "x"');        // → [{"path","schemaPath","message"}]; [] = valid
teptris.engineVersion();              // → the libteptris inside
```

TypeScript ships first-class: `src/index.d.ts` types the full surface
(`init`, `TeptrisApi`, `TomlTable`, `TeptrisError` with
`line`/`column` and the byte-offset `span`) — strict `tsc` consumers are part of the test suite.
For custom instantiation (bundler-managed wasm loading), `initApi(mod)`
wraps an already-instantiated emscripten module.

**Surface (v1, engine 0.3.0):** `loads` uses the natural-JSON emit —
real numbers, booleans, RFC 3339 datetime strings, non-finite floats
as `null`. `dump` emits canonical TOML through the builder; `dumpJson`
emits the same tree as natural JSON — the string a host hands straight
to JSON consumers, and the engine's fastest emit mode. Errors carry
`message`/`line`/`column` and the byte-offset `span` (E5).

## Performance (JS tier)

Best-of-20 on GitHub Actions ubuntu-26.04 (Node 22.23.5), 2026-12-16,
engine v0.3.38, over the engine bench corpus (`benchmark/js_tier.mjs`
— runs in CI as a report-only lane):

- **vs @iarna/toml** (the ecosystem's long-standing standard):
  3.6–6.6× faster on the loads it accepts and 3.2–5.0× on the dumps
  it accepts — it rejects array-heavy and mixed loads (pre-1.0
  single-type-array rule) and array-heavy dumps.
- **vs smol-toml** (the modern fast pure-JS parser): ahead on all
  nine load shapes (1.7–3.6×) and all nine dump shapes (1.03–2.4×;
  the closest are scalar-string 1.03×, scalar-float 1.06× and
  array-heavy 1.12×).
- **native roundtrip (loadsDoc + dumpDoc, staying in C)**: wins all
  nine shapes, 4.3–17.4× smol-toml's parse+stringify (best-of-40).
- **dumpJson vs `JSON.stringify`**: the native baseline is 1.8–7.3×
  faster — same verdict as the ruby/python tiers. The API's value is
  the one-pass TOML→JSON contract, not beating the platform's JSON.

The JS tier's edge is the engine's correctness: full TOML 1.1 draft
grammar and the same parse/emit behavior as the ruby, python and
rust bindings.

## Build

```sh
ENGINESRC=../teptris/src ./build.sh   # emscripten required
npm test
```

The bridge copies input bytes INTO the wasm heap; the engine's
zero-copy buffer-lifetime contract stays internal — the host never
holds a heap pointer past the call.
