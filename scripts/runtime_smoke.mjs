// Registry smoke (docs/runtime-native-release.md §3.3): this script is
// copied OUTSIDE the checkout and run against the INSTALLED package —
// the bare "teptris" specifier resolves to node_modules/teptris, never
// the repo source. It round-trips a wasm parse and exits non-zero on
// any failure.
import assert from "node:assert/strict";
import { init, engineVersion } from "teptris";

const api = await init();

const src = [
  'title = "smoke"',
  "port = 8080",
  "ratio = 0.25",
  "on = true",
  "at = 2026-10-09T12:00:00Z",
  "[server]",
  'host = "127.0.0.1"',
  "ports = [8080, 8081]",
  "",
].join("\n");

// loads -> dump -> loads and dumpJson round-trip through the wasm engine
const doc = api.loads(src);
assert.equal(doc.title, "smoke");
assert.equal(doc.port, 8080);
assert.equal(doc.server.host, "127.0.0.1");
assert.deepEqual(api.loads(api.dump(doc)), doc);
assert.deepEqual(JSON.parse(api.dumpJson(doc)), doc);

// the retained-document surface: loadsDoc -> emitPreserving is byte-exact
const held = api.loadsDoc(src);
assert.equal(held.emitPreserving(), src);
assert.deepEqual(api.loads(api.dumpDoc(held)), doc);

// the SSOT [ts].engine_version_fn accessor: the package-level named export
const v = api.engineVersion();
assert.match(v, /^\d+\.\d+\.\d+$/);
assert.equal(await engineVersion(), v);

// a parse error surfaces as an Error with a position
assert.throws(() => api.loads("bogus =\n"), (e) => e instanceof Error && e.line >= 1);

console.log(`runtime smoke OK: teptris engine ${v}`);
