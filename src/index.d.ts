/**
 * teptris — TOML 1.1 for JavaScript/TypeScript at libteptris
 * speed (WebAssembly, no fallback).
 *
 *   const teptris = await init();
 *   const doc = teptris.loads('title = "demo"');
 *   const toml = teptris.dump(doc);
 *   const json = teptris.dumpJson(doc);
 */

/** A parsed TOML value. Default (non-exact) loads: integers and floats
 *  are both `number`, datetimes are RFC 3339 strings, non-finite
 *  floats (nan/inf) are null. Exact loads (`options.exact: true`):
 *  integers are `bigint` across the full int64 range, floats are
 *  `number` (including `-0`, `NaN` and `±Infinity`), datetimes are
 *  RFC 3339 strings. */
export type TomlValue =
  | string
  | number
  | bigint
  | boolean
  | null
  | TomlTable
  | TomlValue[];

/** A TOML table: string keys, insertion-ordered. */
export interface TomlTable {
  [key: string]: TomlValue;
}

/** Parse errors carry the engine's line/column (1-based) and the
 *  byte-offset span [start, end] of the offending position (point
 *  spans carry start == end). */
export interface TeptrisError extends Error {
  line: number;
  column: number;
  span: [number, number];
}

/** Options for loads(). */
export interface LoadOptions {
  /** Take the engine's strict TOML 1.0 grammar mode: reject the
   *  constructs TOML 1.1 legalized (\e and \xNN escapes, optional
   *  seconds in times, newlines/comments/trailing commas inside
   *  inline tables) so an accepted document is portable to a TOML
   *  1.0-only parser. Default false: the permissive TOML 1.1
   *  superset. */
  strictToml10?: boolean;
  /** Exact numeric model (issue #87): TOML integers become `BigInt`
   *  across the full int64 range (no 2^53 rounding) and TOML floats
   *  stay `number` — under exact a `bigint` is always an integer and
   *  a `number` is always a float. Integral floats keep their type
   *  (`-776571136.0` loads as the number -776571136 and dumps back as
   *  `-776571136.0` under `dump(..., { exact: true })`), and
   *  non-finite floats load as Number `NaN`/`±Infinity` instead of the
   *  default's null. Strings, booleans and RFC 3339 datetime strings
   *  are unchanged. Default false: the two documented floors
   *  (precision past 2^53, int/float collapse) remain. */
  exact?: boolean;
}

/** Options for dump(). */
export interface DumpOptions {
  /** Exact numeric model (issue #87): `bigint` emits as an integer
   *  literal (outside int64 throws, as always); `number` emits as a
   *  float literal even when integral (`1` → `1.0`), so an exact
   *  loads()/dump() round trip preserves the int/float distinction.
   *  Strings, booleans and datetimes are unchanged. Default false:
   *  number-only behaviour, where integral numbers emit as integers
   *  unless they are -0 or outside the int64 bounds. */
  exact?: boolean;
}

export interface TeptrisApi {
  /** Parse TOML into a JS object. Throws TeptrisError on invalid
   *  input.
   *
   *  Default (exact absent/false): the natural-JSON view — real
   *  numbers, booleans, RFC 3339 datetime strings, non-finite floats
   *  as null. Two documented floors apply here:
   *  Precision floor: JS numbers lose precision past 2^53, so
   *  integer literals beyond that round (9223372036854775807 reads
   *  back as 9223372036854776000). dump() never wraps: values past
   *  the int64 bounds emit as floats, and bigints outside int64
   *  throw.
   *  Type floor: JSON numbers carry no int/float distinction, so an
   *  integral-valued float (-776571136.0) loads as a plain number and
   *  dump() re-emits it as an integer - the .0-ness is unrecoverable
   *  (py/ruby/rs keep it; their loads carry typed values).
   *
   *  Exact (`options.exact: true`): BOTH floors are lifted — every
   *  TOML integer loads as `BigInt` (full int64 range exact; `bigint`
   *  is always an integer), every TOML float loads as `Number`
   *  (always a float; integral floats stay `number`, non-finite
   *  floats are `NaN`/`±Infinity` rather than null), and strings,
   *  booleans and RFC 3339 datetime strings are unchanged. Pair with
   *  `dump(table, { exact: true })` for a type-preserving round trip.
   *
   *  Nesting past the engine's 512 ceiling dumps with a named
   *  'nesting too deep' error. */
  loads(toml: string, options?: LoadOptions): TomlTable;

  /** Serialize a table to canonical TOML via the engine builder.
   *  RFC 3339 strings re-enter as datetimes. Throws TypeError for
   *  non-table roots, Error for unsupported values.
   *
   *  With `options.exact: true`: `bigint` emits as an integer literal
   *  (outside int64 throws, as today); `number` emits as a float
   *  literal even when integral (`1` → `1.0`); strings, booleans and
   *  datetimes are unchanged. Without `exact` the number-only default
   *  is unchanged (integral numbers emit as integers unless -0 or out
   *  of the int64 bounds). */
  dump(value: TomlTable, options?: DumpOptions): string;

  /** Serialize a table to natural JSON (the engine's fastest emit
   *  mode): real numbers, booleans, RFC 3339 datetime strings,
   *  non-finite floats as null. Natural-JSON shapes are kept in both
   *  modes: `bigint` emits as an integer literal (outside int64
   *  throws), but JSON numbers carry neither BigInt nor int/float
   *  distinctions through `JSON.parse`, so a BigInt in an exact tree
   *  cannot round-trip through JSON. */
  dumpJson(value: TomlTable): string;

  /** The libteptris engine version inside this build. */
  engineVersion(): string;

  /** Parse TOML into a retained engine document (no host objects):
   *  the LOSSLESS round-trip surface. JS numbers cannot carry TOML's
   *  int/float distinction (loads' documented floor) - doc handles
   *  can: dumpDoc(loadsDoc(s)) re-emits the parsed tree exactly, at
   *  C speed with nothing materialized in JS. Single slot: a later
   *  loadsDoc replaces the held document. */
  loadsDoc(toml: string): TeptrisDoc;

  /** Emit a loadsDoc() document back to canonical TOML — the
   *  lossless half of the doc round-trip. */
  dumpDoc(doc: TeptrisDoc): string;

  /** Format-preserving edit: rewrite exactly the value bytes of one
   *  key = value line; every other byte of the source survives
   *  (comments, blank lines, formatting, CRLF endings). keyPath may
   *  carry a [table] prefix ("t.x" edits x inside [t]); a dotted key
   *  line may continue the open section. replacement is the value's
   *  TEXT, validated by the engine; multiline strings and inline
   *  collections splice (parse-verified). Throws Error on an absent
   *  key or a malformed span/replacement. */
  edit(source: string, keyPath: string, replacement: string): string;

  /** Multi-error diagnostics (engine 0.3.40; options engine 0.3.42,
   *  issue #86): every error the statement-recovery pass confirms, in
   *  source order — an empty array for a valid document.
   *  `loads`/`loadsDoc` keep throwing the first error (its
   *  line/column/span equal `diagnostics[0]`'s). `options.strictToml10`
   *  applies the strict TOML 1.0 grammar exactly as `loads` does
   *  (`options.exact` has no effect on diagnostics). */
  validate(toml: string, options?: LoadOptions): TeptrisDiagnostic[];

  /** Compile a descriptor plan (once) — materialize only the planned
   *  keys of any document via planWalk. Rows: a string name is a
   *  scalar; kind "collection" walks an array; kind "raw" takes the
   *  untouched subtree; rows: [...] walks a nested table. */
  planBuild(rows: PlanRowSpec[]): number;

  /** Walk one TOML document against the plan; returns only the
   *  planned keys (natural shapes: RFC 3339 datetime strings,
   *  non-finite floats as null). Throws on parse/plan errors. */
  planWalk(plan: number, toml: string): TomlTable;

  /** Release a compiled plan. */
  planFree(plan: number): void;

  /** Compile a JSON Schema (the 2020-12 practical subset:
   *  [SCHEMAS.md](https://github.com/leptris/teptris)). Compile once,
   *  validate many; the handle is reusable across documents. Throws
   *  Error carrying the engine's diag JSON when the schema is
   *  rejected (unsupported constructs are named, never silently
   *  ignored). */
  compileSchema(schemaJson: string): Schema;
}

/** One validation failure: `path` is the materialized TOML path,
 *  `schemaPath` the position in the schema, `message` the reason. */
export interface SchemaViolation {
  path: string;
  schemaPath: string;
  message: string;
}

/** A compiled schema handle (immutable; thread of use = the wasm
 *  module it came from). free() releases the engine side. */
export class Schema {
  /** Validate raw TOML; returns every violation (empty = valid).
   *  Throws (with .status) when the document does not parse. */
  validate(toml: string): SchemaViolation[];

  /** True when the document parses and has no violations. */
  isValid(toml: string): boolean;

  /** Release the compiled schema. Idempotent. */
  free(): void;
}

/** An opaque retained-document handle from {@link TeptrisApi.loadsDoc}
 *  (single slot: a later loadsDoc replaces the held document and
 *  invalidates the earlier handle).
 *
 *  Paths use the engine's TOML key-path grammar (engine 0.3.42): dotted
 *  components that are bare keys, single-line basic strings (escapes
 *  decoded), literal strings, or 0-based decimal indices when the
 *  current node is an array or an array of tables (`items.0.sku`);
 *  whitespace around components and dots is ignored, and the empty
 *  string `""` addresses the document root. */
export interface TeptrisDoc {
  /** Renders "[teptris doc]". */
  toString(): string;

  /** Source-map spans (engine 0.3.40, issue #250): the byte-exact
   *  statement spans of the document's source, in source order — one
   *  entry per key/value line, `[table]` / `[[array-of-tables]]`
   *  header and comment (full-line or trailing). */
  sourcemap(): TeptrisSpan[];

  /** The byte span of the statement that directly defines the node a
   *  TOML path resolves to (engine 0.3.42: engine lookup + node span):
   *  `[valueStart, valueEnd]` of a key/value statement's value, or
   *  `[start, end]` of a `[table]` / `[[array-of-tables]]` header
   *  statement. Array-indexed paths (`items.0.sku`) resolve. Returns
   *  null when the path does not resolve or the node has no statement
   *  of its own (an element inside an inline array, a member of an
   *  inline table, an implicit table, a `[[..]]` array node). Throws an
   *  Error carrying `.status` (6) on a malformed path. */
  span(path: string): [number, number] | null;

  /** The value at a TOML path (engine 0.3.42, issue #86) in the natural
   *  shapes of `loads()`: real numbers, booleans, RFC 3339 datetime
   *  strings, arrays and objects (non-finite floats as null). Always
   *  natural shapes — document handles carry no `exact` option, so
   *  integers are JS numbers (the 2^53 precision floor and the
   *  int/float collapse of the default `loads()` apply). Returns
   *  undefined when the path does not resolve; a malformed path throws
   *  an Error carrying `.status` (6). */
  get(path: string): TomlValue | undefined;

  /** CST edit (engine 0.3.41, issue #252): replace the value at a TOML
   *  path with TOML value TEXT ("42", "\"s\"", "[1, 2]", "{a = 1}").
   *  Array-indexed paths resolve (`items.0.sku`). Throws an Error
   *  carrying `.status` on a rejected text, a section/root target or
   *  an absent path; a rejected edit leaves the document untouched. */
  setValue(path: string, text: string): void;

  /** Set or insert `key` in the table a TOML path addresses ("" is
   *  the root table): an existing key's value is replaced, an absent
   *  key is inserted as a fresh statement after the table's last own
   *  statement. Rejects with `.status` like setValue. */
  tableSet(path: string, key: string, text: string): void;

  /** Remove `key` from the table a TOML path addresses; the
   *  statement's whole line goes with it. Throws an Error carrying
   *  `.status` on an absent key or a section. */
  tableRemove(path: string, key: string): void;

  /** Append one element (TOML value TEXT) to the array a TOML path
   *  addresses; the array re-emits in canonical form. Throws an Error
   *  carrying `.status` when the target is not an array (a
   *  `[[array-of-tables]]` is a section and is rejected). */
  arrayAppend(path: string, text: string): void;

  /** CST edit (engine 0.3.42, issue #86): rename `key` in the table
   *  `tablePath` addresses, keeping the value and the line's other
   *  bytes (spacing around `=`, trailing comments; the new name takes
   *  its canonical TOML spelling — bare when possible, quoted
   *  otherwise). `key` and `newKey` are decoded key names, not TOML
   *  spellings. A dotted key line has only its last component
   *  replaced; an inline-table member re-emits the inline table
   *  wholesale. Renaming to the same decoded name is a no-op. Throws
   *  an Error carrying `.status` on an absent key or path (7), or on a
   *  collision with an existing key, a section value, a non-table
   *  target, an invalid newKey or a malformed path (6); a rejected
   *  rename leaves the document untouched. */
  renameKey(tablePath: string, key: string, newKey: string): void;

  /** CST edit (engine 0.3.42, issue #86): remove the `[table]` or
   *  `[[array-of-tables]]` section the path resolves to, with its
   *  whole subtree, format-preserving: every header and key/value
   *  statement of the section and its descendant sections is dropped
   *  whole-line (trailing comments included); standalone comments and
   *  blank lines stay. `items.0` removes one array-of-tables element;
   *  `items` removes the whole `[[items]]` section. Throws an Error
   *  carrying `.status` on the root, an inline or implicit table, a
   *  non-table target or a malformed path (6), and on an absent or
   *  already-removed path (7; removal is not idempotent). */
  removeTable(path: string): void;

  /** Emit the document over its own source bytes: every statement a
   *  mutator did not touch is written back byte-for-byte — comments,
   *  blank lines, indentation, spacing around `=`, trailing comments
   *  and CRLF endings included — and only the edited values, removed
   *  lines and inserted keys differ. Throws an Error carrying
   *  `.status` when an inserted key has no statement to anchor to. */
  emitPreserving(): string;
}

/** The kind of one statement in a source map (engine 0.3.40). */
export type TeptrisSpanKind = "keyvalue" | "table" | "tableArray" | "comment";

/** One statement span from {@link TeptrisDoc.sourcemap}. Offsets are
 *  UTF-8 byte offsets into the parse input; line and column are
 *  1-based. `key` is the dotted path text as written (null for a
 *  comment); `keyStart`/`keyEnd` bound the key/path bytes and
 *  `valueStart`/`valueEnd` the value bytes (key/value statements only). */
export interface TeptrisSpan {
  kind: TeptrisSpanKind;
  start: number;
  end: number;
  line: number;
  column: number;
  key: string | null;
  keyStart: number;
  keyEnd: number;
  valueStart: number;
  valueEnd: number;
}

/** One diagnostic from {@link TeptrisApi.validate} (engine 0.3.40). */
export interface TeptrisDiagnostic {
  /** The engine status of this error (2 syntax, 3 semantic, ...). */
  status: number;
  line: number;
  column: number;
  message: string;
  /** Byte offsets [start, end] of the offending position. */
  span: [number, number];
}

/** One planned key of a {@link PlanRowSpec} tree. */
export interface PlanRowSpec {
  name: string;
  kind?: "scalar" | "collection" | "raw";
  /** Nested table rows — makes this row a nested table. */
  rows?: PlanRowSpec[];
}

/** Instantiate the WebAssembly engine and return the API. */
export function init(): Promise<TeptrisApi>;

/** Advanced: wrap an already-instantiated engine module (custom
 *  instantiation, browser bundlers with special wasm loading). */
export function initApi(mod: unknown): TeptrisApi;

/** The libteptris engine version of the shipped wasm build — the
 *  package-level accessor named by leptris-runtime.toml
 *  ([ts].engine_version_fn); the same string as the API's
 *  engineVersion(). */
export function engineVersion(): Promise<string>;

export default init;
