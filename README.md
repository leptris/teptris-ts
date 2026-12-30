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
teptris.loads('a = 9007199254740993', { exact: true }); // → { a: 9007199254740993n }
teptris.dump(obj);                    // → canonical TOML string
teptris.dump({ a: 1n, b: 1 }, { exact: true }); // → "a = 1\nb = 1.0\n"
teptris.dumpJson(obj);                // → natural JSON string
teptris.edit(src, "serve.port", "9090"); // → the file with ONE value rewritten
const schema = teptris.compileSchema('{"properties":{"port":{"type":"integer"}}}');
schema.validate('port = "x"');        // → [{"path","schemaPath","message"}]; [] = valid
teptris.validate("a = 1\nb =\n");     // → every parse error [{status,line,column,message,span}]; [] = valid
teptris.engineVersion();              // → the libteptris inside
```

Tooling face on the retained document (`loadsDoc`, engine 0.3.40–0.3.42):

```js
const doc = teptris.loadsDoc(src);    // retained engine document (single slot)
doc.sourcemap();                      // → [{kind,start,end,line,column,key,keyStart,keyEnd,valueStart,valueEnd}]
doc.span("serve.port");               // → [start, end] | null (header span for [table]/[[aot]])
doc.get("serve.port");                // → 8080 | undefined (natural shapes, TOML path)
doc.get("items.0.sku");               // → "A" (indices on arrays and arrays of tables)
doc.setValue("serve.port", "9090");   // CST edit: only the value's bytes move
doc.tableSet("serve", "host", "'x'"); // set or insert a key in a table ("" = root)
doc.tableRemove("serve", "port");     // remove a key (its whole line goes)
doc.arrayAppend("serve.hosts", "'y'");// append one array element
doc.renameKey("serve", "host", "hostname"); // rename a key in place
doc.removeTable("serve");             // remove a [table] / [[array-of-tables]] section
doc.emitPreserving();                 // → the original bytes with only the edits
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

**Exact numeric model (issue #87):** `loads(toml, { exact: true })` lifts
both documented floors — TOML integers load as `BigInt` across the full
int64 range (`-9223372036854775808` … `9223372036854775807` exact, no
2^53 rounding) and TOML floats stay `Number` (under `exact` a `BigInt`
is always an integer and a `Number` is always a float: `-776571136.0`
stays a float, and non-finite floats are `NaN`/`±Infinity` instead of
`null`). `dump(value, { exact: true })` emits `bigint` as an integer
literal (outside int64 throws, as always) and `number` as a float
literal even when integral (`1` → `1.0`); strings, booleans and
datetimes are unchanged. The default (no `exact`) is unchanged:
number-only natural JSON with the 2^53 precision floor and the
int/float collapse. `dumpJson` keeps its natural-JSON shapes — `bigint`
emits as an integer literal, but JSON numbers cannot carry `BigInt` (or
int/float distinctions) through `JSON.parse`, so BigInt in an exact tree
does not round-trip through JSON.

**Tooling surface (engine 0.3.40–0.3.42):**

- **Path lookup** (`doc.get(path)`, engine 0.3.42) — the value at a TOML
  path in the natural shapes of `loads()` (real numbers, booleans,
  RFC 3339 datetime strings, arrays, objects; non-finite floats as
  `null`), or `undefined` when the path does not resolve; a malformed
  path throws an `Error` carrying `.status`. The engine owns the path
  grammar: bare keys, basic strings with TOML escapes decoded, literal
  strings, and 0-based decimal indices on arrays and arrays of tables
  (`items.0.sku`); whitespace around components and dots is ignored.
  `get` always returns natural shapes — document handles carry no
  `exact` option.
- **Source-map spans** (`doc.sourcemap()`, `doc.span(path)`) — byte-exact
  statement spans over the retained document's source: one entry per
  key/value line, `[table]` / `[[array-of-tables]]` header and comment
  (full-line or trailing), in source order, with 1-based line/column and
  the key/value byte spans. `doc.span(path)` resolves the path through
  the engine lookup and returns the statement that directly defines the
  node: a key/value statement's value bytes, or a `[table]` /
  `[[array-of-tables]]` header statement's bytes (array-indexed paths
  like `items.0.sku` resolve); `null` when the path does not resolve or
  the node has no statement of its own.
- **Multi-error diagnostics** (`validate(toml, options)`) — every error
  the statement-recovery pass confirms, in source order, as
  `{status,line,column,message,span}`; `[]` for a valid document.
  `options.strictToml10` applies the strict TOML 1.0 grammar exactly as
  `loads` does. `loads`/`loadsDoc` keep throwing the first error.
- **CST format-preserving edits** on the `loadsDoc` handle — `setValue`,
  `tableSet`, `tableRemove`, `arrayAppend`, `renameKey`, `removeTable`
  mutate the DOM and mark what changed; `emitPreserving()` writes the
  original bytes back for every statement a mutator did not touch
  (comments, blank lines, indentation, spacing around `=`, trailing
  comments and CRLF endings survive). Paths use the engine path lookup
  above (array indices included); the empty string `""` addresses the
  root table for `tableSet`/`tableRemove`. `renameKey(tablePath, key,
  newKey)` keeps the value and the line's other bytes (the new name
  takes its canonical spelling); `removeTable(path)` drops a `[table]`
  or `[[array-of-tables]]` section (or one `items.0` element) with its
  whole subtree. A rejected edit (bad value text, a section target, a
  missing path, a key collision) throws an `Error` with `.status` and
  leaves the document untouched. `[[array-of-tables]]` elements are not
  addressed by value/table ops through the array itself (a path
  resolving to an array is a section and is rejected by `arrayAppend`),
  but their elements are addressable by index (`items.0.sku`).

The handle is single-slot: a later `loadsDoc` replaces the held document
and invalidates the earlier handle.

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
