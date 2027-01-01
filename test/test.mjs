import test from "node:test";
import assert from "node:assert/strict";
import initModule from "../dist/teptris.mjs";
import teptrisInit, { init, initApi, engineVersion as engineVersionExport } from "../src/index.js";

// the consumer path: init() loads + instantiates + wraps
const { loads, dump, dumpJson, planBuild, planWalk, planFree,
  loadsDoc, dumpDoc, validate, engineVersion } = await init();

test("initApi wraps a raw module (advanced path)", async () => {
  const mod = await initModule();
  const api = initApi(mod);
  assert.deepEqual(api.loads("a = 1"), { a: 1 });
  assert.equal(api.engineVersion(), engineVersion());
});

test("loads returns natural JSON", () => {
  const doc = loads('name = "wasm"\nport = 8080\nratio = 1.5\non = true\n' +
                    '[server]\nhost = "0.0.0.0"\narr = [1, "two", 3.5]\n');
  assert.equal(doc.name, "wasm");
  assert.equal(doc.port, 8080);
  assert.equal(doc.ratio, 1.5);
  assert.equal(doc.on, true);
  assert.equal(doc.server.host, "0.0.0.0");
  assert.equal(doc.server.arr[2], 3.5);
});

test("datetimes come back as RFC 3339 strings", () => {
  const dts = loads('o = 1979-05-27T07:32:00-07:00\nd = 1979-05-27\nt = 07:32:00\n');
  assert.equal(dts.o, "1979-05-27T07:32:00-07:00");
  assert.equal(dts.d, "1979-05-27");
  assert.equal(dts.t, "07:32:00");
});

test("non-finite floats are null (documented lossy mapping)", () => {
  assert.equal(loads("x = nan\n").x, null);
});

test("errors carry message + line/column", () => {
  assert.throws(() => loads("bogus =\n"), (e) => e instanceof Error && e.line >= 1);
});

test("errors carry the E5 byte-offset span", () => {
  assert.throws(() => loads("a = 1\nb = ?\n"), (e) => {
    assert.equal(e.line, 2);
    assert.equal(e.column, 5);
    assert.deepEqual(e.span, [10, 10]);
    return true;
  });
  assert.throws(() => loads("x = ["), (e) => {
    assert.equal(e.span.length, 2);
    assert.equal(e.span[0], e.span[1]);
    return true;
  });
});

test("dump round-trips through the builder", () => {
  const src = 'name = "rt"\nport = 8080\nratio = 0.25\non = false\n' +
              'o = 1979-05-27T07:32:00-07:00\n' +
              '[server]\nhost = "h"\narr = [1, 2]\n' +
              '[[items]]\nid = 1\n[[items]]\nid = 2\n';
  const v = loads(src);
  const v2 = loads(dump(v));
  assert.deepEqual(v, v2);
});

test("dump accepts plain JS objects", () => {
  const back = loads(dump({ a: 1, b: [1.5, "x"], nested: { k: true } }));
  assert.equal(back.a, 1);
  assert.equal(back.b[0], 1.5);
  assert.equal(back.nested.k, true);
});

test("dump rejects non-table roots", () => {
  assert.throws(() => dump([1, 2]), TypeError);
});

test("dumpJson emits host JSON (untagged)", () => {
  const v = { i: 42, f: 3.5, t: true, s: "hi", at: "2026-10-09T12:00:00Z" };
  const j = JSON.parse(dumpJson(v));
  assert.deepEqual(j, v);
});

test("dumpJson maps non-finite floats to null", () => {
  const j = JSON.parse(dumpJson({ nan: NaN, inf: Infinity, ok: 1.0 }));
  assert.equal(j.nan, null);
  assert.equal(j.inf, null);
  assert.equal(j.ok, 1.0);
});

test("dumpJson rejects non-table roots like dump", () => {
  assert.throws(() => dumpJson([1, 2]), TypeError);
});

test("engineVersion reports", () => {
  assert.match(engineVersion(), /^\d+\.\d+\./);
});

test("the package-level engineVersion() export reports the same version", async () => {
  const v = await engineVersionExport();
  assert.match(v, /^\d+\.\d+\./);
  assert.equal(v, engineVersion());
});

test("planWalk materializes only planned keys", () => {
  const plan = planBuild([
    "title",
    "pi",
    { name: "owner", rows: ["name"] },
    "secret",
  ]);
  const view = planWalk(
    plan,
    'title = "d"\npi = 3.5\nsecret = "x"\n[owner]\nname = "r"\nk = 9\n');
  assert.deepEqual(view,
    { title: "d", pi: 3.5, secret: "x", owner: { name: "r" } });
  planFree(plan);
});

test("planWalk: missing and mismatched rows are absent (no nulls)", () => {
  const plan = planBuild([
    "missing",
    { name: "pi", kind: "collection" },
    { name: "missing_table", kind: "raw" },
  ]);
  const view = planWalk(plan, "pi = 3.5\n");
  assert.deepEqual(view, {});
  planFree(plan);
});

test("planWalk: datetimes come back as RFC 3339 strings", () => {
  const plan = planBuild(["at"]);
  const view = planWalk(plan, "at = 2026-10-09T12:00:00Z\n");
  assert.equal(view.at, "2026-10-09T12:00:00Z");
  planFree(plan);
});

test("planWalk: raw rows take the untouched subtree", () => {
  const plan = planBuild([
    { name: "extra", kind: "raw" },
    { name: "items", kind: "raw" },
  ]);
  const view = planWalk(
    plan,
    'x = 1\n[extra]\nk = 1\n[[items]]\nid = 1\n[[items]]\nid = 2\n');
  assert.deepEqual(view, { extra: { k: 1 }, items: [{ id: 1 }, { id: 2 }] });
  planFree(plan);
});

test("planWalk: sibling nested rows keep their own sub-plans", () => {
  const plan = planBuild([
    { name: "a", rows: ["x"] },
    { name: "b", rows: ["y"] },
  ]);
  const view = planWalk(plan, "[a]\nx = 1\n[b]\ny = 2\n");
  assert.deepEqual(view, { a: { x: 1 }, b: { y: 2 } });
  planFree(plan);
});

// Depth-2+ nesting walks the rs/py row shape exactly (issue #67): the
// nested sub's column span is assigned at ENTRY (before recursing),
// never as a post-recursion first.length - 1 patch — that patch
// captures the DEEPEST descendant laid out during the recursion, so
// the outer row walked its table against the wrong sub-plan (a's walk
// ran c's scalar plan: outer c materialized, inner b dropped).

test("planWalk: depth-2 nested sub walks the rs/py row shape", () => {
  const plan = planBuild([
    { name: "a", rows: [{ name: "b", rows: ["c"] }] },
  ]);
  // a is walked against ITS OWN sub-plan (rows [b]), not b's child
  // plan (rows [c]) — the reference shapes come from teptris-rs
  // src/plan.rs layout() and teptris.plan_build (PR #174).
  const view = planWalk(
    plan,
    '[a]\nc = "outer"\n[a.b]\nc = "inner"\n');
  assert.deepEqual(view, { a: { b: { c: "inner" } } });
  planFree(plan);
});

test("planWalk: depth-2 nested sub with no columns keeps the row", () => {
  // the {"a":{}} probe: an empty inner sub-plan still spans row b —
  // walking a against an EMPTY plan dropped b from the output
  const plan = planBuild([
    { name: "a", rows: [{ name: "b", rows: [] }] },
  ]);
  const view = planWalk(plan, "[a]\n[a.b]\nx = 1\n");
  assert.deepEqual(view, { a: { b: {} } });
  planFree(plan);
});

test("planWalk: depth-2 nested over arrays of tables", () => {
  const plan = planBuild([
    { name: "items", rows: [{ name: "meta", rows: ["tag"] }] },
  ]);
  const view = planWalk(
    plan,
    '[[items]]\n[items.meta]\ntag = "t1"\n[[items]]\n[items.meta]\ntag = "t2"\n');
  assert.deepEqual(view,
    { items: [{ meta: { tag: "t1" } }, { meta: { tag: "t2" } }] });
  planFree(plan);
});

test("planWalk: scalar rows keep their keys inside array elements", () => {
  // the same missing-element-container face of #67: planned scalars
  // inside [[..]] elements lost their keys (the row wrote into the
  // array frame, so items rendered [1, 2] instead of [{id: 1}, ...])
  const plan = planBuild([{ name: "items", rows: ["id"] }]);
  const view = planWalk(plan, "[[items]]\nid = 1\n[[items]]\nid = 2\n");
  assert.deepEqual(view, { items: [{ id: 1 }, { id: 2 }] });
  planFree(plan);
});

test("planWalk: sibling rows survive a depth-2 sibling (entry-time subs)", () => {
  // the sibling-capture face of #67: with the post-recursion patch,
  // n.sub captured m's child plan instead of its own
  const plan = planBuild([
    { name: "a", rows: ["x"] },
    { name: "n", rows: [{ name: "m", rows: ["y"] }] },
  ]);
  const view = planWalk(plan, "[a]\nx = 1\n[n]\n[n.m]\ny = 2\n");
  assert.deepEqual(view, { a: { x: 1 }, n: { m: { y: 2 } } });
  planFree(plan);
});

test("planWalk: depth-3 nesting follows the rs entry-time layout", () => {
  // documented per the rs implementation's behavior: layout() returns
  // the block's index captured at entry, so arbitrary depth composes —
  // each level's sub points at its own child block, never a
  // descendant's descendant
  const plan = planBuild([
    { name: "a", rows: [{ name: "b", rows: [{ name: "c", rows: ["d"] }] }] },
  ]);
  const view = planWalk(plan, "[a]\n[a.b]\n[a.b.c]\nd = 9\n");
  assert.deepEqual(view, { a: { b: { c: { d: 9 } } } });
  planFree(plan);
});

test("planWalk: one plan serves many documents", () => {
  const plan = planBuild(["v"]);
  assert.deepEqual(planWalk(plan, "v = 1\n"), { v: 1 });
  assert.deepEqual(planWalk(plan, "v = 2\n"), { v: 2 });
  planFree(plan);
});

test("planWalk: a scalar row over a table value is absent", () => {
  const plan = planBuild(["t"]);
  const view = planWalk(plan, "[t]\nk = 1\n");
  assert.deepEqual(view, {});
  planFree(plan);
});

test("planWalk surfaces parse errors with position", () => {
  const plan = planBuild(["a"]);
  assert.throws(() => planWalk(plan, "bogus ="), (e) => e.line >= 1);
  planFree(plan);
});

test("planBuild rejects empty plans", () => {
  assert.throws(() => planBuild([]), TypeError);
});

// ---- the dump integer-path guards (audit P0: silent int64 wraps) ----

test("i64-max-shaped loads output dumps as a float, not a wrap", () => {
  // JS numbers past 2^53 cannot carry 9223372036854775807 exactly; the
  // natural-JSON loads hands back 9223372036854776000. That value sits
  // past int64 max, so the dump integer path must refuse it and emit a
  // float instead - it used to WRAP to INT64_MIN silently.
  const doc = loads("a = 9223372036854775807\n");
  const text = dump(doc);
  assert.ok(!text.includes("-9223372036854775808"), text);
  assert.equal(loads(text).a, 9223372036854776000);
});

test("1e21 stays a float (Number.isInteger(1e21) is true)", () => {
  const text = dump(loads("a = 1e21\n"));
  assert.ok(!text.includes("3875820019684212736"), text);
  assert.ok(text.includes("1e21"), text);
  assert.equal(loads(text).a, 1e21);
});

test("nesting past 512 dumps with the named depth error", () => {
  let deep = { v: 1 };
  for (let i = 0; i < 5000; i++) deep = { n: deep };
  assert.throws(() => dump(deep), /nesting too deep/);
  let deepArr = { v: 1 };
  for (let i = 0; i < 600; i++) deepArr = [deepArr];
  assert.throws(() => dump({ a: deepArr }), /nesting too deep/);
});

test("integral-valued floats re-enter as integers (documented floor)", () => {
  // JSON numbers carry no int/float distinction: the engine's float
  // -776571136.0 loads as a plain JS number and dump's integer path
  // re-emits it without the .0 (py/ruby/rs keep the type). Pinned as
  // the documented loads floor - NOT a wrap, the value is exact.
  const text = dump(loads("a = -776571136.0\n"));
  assert.equal(text, "a = -776571136\n");
  assert.equal(loads(text).a, -776571136);
});

test("mixed arrays carry no key markers (grammar v0.3.11)", () => {
  // the v0.3.10 empty-key change made the old klen-0 array-element
  // marker a genuine pending empty key; the stale key tripped the
  // inline-element guard and [1, {c: "x"}] failed ERR_ARG (npm
  // 0.3.14 shipped it - this is the regression test)
  const text = dump({ b: [1, { c: "x" }] });
  assert.equal(text, "b = [1, {c = 'x'}]\n");
  assert.deepEqual(loads(text), { b: [1, { c: "x" }] });
  assert.equal(dump({ m: [[1, "a"], [2, "b"]] }), "m = [[1, 'a'], [2, 'b']]\n");
});

test("-0.0 keeps its sign", () => {
  assert.equal(dump(loads("a = -0.0\n")), "a = -0.0\n");
  assert.equal(dump({ a: -0.0 }), "a = -0.0\n");
});

test("dumpJson takes the same guards (builder path)", () => {
  const text = dumpJson(loads("a = 1e21\n"));
  assert.ok(!text.includes("3875820019684212736"), text);
  const neg = JSON.parse(dumpJson({ a: -0.0 }));
  assert.ok(Object.is(neg.a, -0) || neg.a === 0, "no wrap; sign handled");
});

test("bigints dump exactly inside int64, throw outside", () => {
  assert.equal(dump({ a: 9007199254740993n }), "a = 9007199254740993\n");
  assert.equal(dump({ a: -9223372036854775808n }), "a = -9223372036854775808\n");
  assert.throws(() => dump({ a: 9223372036854775808n }), /int64 range/);
  assert.throws(() => dump({ a: -9223372036854775809n }), /int64 range/);
});

test("2^63-1-shaped numbers take the float path (the literal rounds)", () => {
  // 9223372036854775807 is not representable; the JS literal IS 2^63,
  // which sits outside the exclusive bound - float, no wrap
  assert.equal(dump({ a: 9223372036854775807 }), "a = 9.223372036854776e18\n");
});

// ---- fused dump encoder: retained scratch / key cache / reentrancy --

test("dump after a rejected value leaves the encoder clean", () => {
  // a failed dump must reset depth/busy/scratch state for the next call
  for (const bad of [{ a: null }, { a: 9223372036854775808n },
                     { a: [1, null] }, { a: undefined }]) {
    assert.throws(() => dump(bad));
  }
  assert.equal(dump({ a: 1 }), "a = 1\n");
  assert.equal(dump({ a: { b: [1, 2] } }), "[a]\nb = [1, 2]\n");
  let deep = { v: 1 };
  for (let i = 0; i < 600; i++) deep = { n: deep };
  assert.throws(() => dump(deep), /nesting too deep/);
  assert.equal(dump({ ok: true }), "ok = true\n");
});

test("a getter that calls dump re-enters cleanly", () => {
  let inner;
  const obj = {
    x: 1,
    get a() {
      inner = dump({ z: 9, get w() { return { q: "r" }; } });
      return [1, 2];
    },
  };
  assert.equal(dump(obj), "x = 1\na = [1, 2]\n");
  assert.equal(inner, "z = 9\n[w]\nq = 'r'\n");
  // the outer encode continues normally afterwards
  assert.equal(dump({ a: 1 }), "a = 1\n");
});

test("repeated keyed rows dump identically across sizes (key cache + scratch)", () => {
  const rows = [];
  for (let i = 0; i < 40; i++) {
    rows.push({
      id: i,
      name: `User ${i}`,
      email: `user${i}@example.com`,
      created_at: "2023-01-02T10:00:00Z",
      profile: { age: 20 + i, city: `City ${i}` },
    });
  }
  const big = { users: rows };
  const first = dump(big);
  assert.ok(first.startsWith(
    "[[users]]\nid = 0\nname = 'User 0'\nemail = 'user0@example.com'\n" +
    "created_at = 2023-01-02T10:00:00Z\n[users.profile]\nage = 20\ncity = 'City 0'\n"));
  assert.ok(first.endsWith("age = 59\ncity = 'City 39'\n"));
  assert.equal(first.split("[[users]]\n").length - 1, 40);
  // a small doc between two big ones reuses the grown scratch without drift
  assert.equal(dump({ a: 1 }), "a = 1\n");
  assert.equal(dump(big), first);
  assert.equal(dump({ a: 1 }), "a = 1\n");
  // exact mode keeps the BigInt / float split through the same encoder
  const ex = { rows: [{ id: 1n, f: 1, s: "2023-01-02T10:00:00Z" }] };
  assert.equal(dump(ex, { exact: true }),
    "[[rows]]\nid = 1\nf = 1.0\ns = 2023-01-02T10:00:00Z\n");
});

test("unicode keys and long strings (native encoder path) round-trip", () => {
  const longVal = "x".repeat(40) + "日本語" + "🙂".repeat(3);
  const obj = {
    "ключ": { "日本語のキー": longVal },
    short: "abc",
    long: "é".repeat(20),
    surrogate: "a\uD800b",
  };
  const text = dump(obj);
  assert.equal(text,
    "short = 'abc'\nlong = '" + "é".repeat(20) + "'\n" +
    "surrogate = 'a\uFFFDb'\n['ключ']\n" +
    "'日本語のキー' = '" + longVal + "'\n");
  assert.deepEqual(loads(text), {
    short: "abc", long: "é".repeat(20), surrogate: "a\uFFFDb",
    "ключ": { "日本語のキー": longVal },
  });
});

// ---- exact numeric model (teptris-ts#87): loads/dump `exact` option --

test("exact loads: TOML integers become BigInt across the int64 range (#87)", () => {
  const d = loads(
    "min = -9223372036854775808\nmax = 9223372036854775807\n" +
    "p53 = 9007199254740993\nn53 = -9007199254740993\n" +
    "zero = 0\nhex = 0xdead_beef\n", { exact: true });
  assert.equal(typeof d.min, "bigint");
  assert.equal(d.min, -9223372036854775808n);
  assert.equal(d.max, 9223372036854775807n);
  assert.equal(d.p53, 9007199254740993n);
  assert.equal(d.n53, -9007199254740993n);
  assert.equal(d.zero, 0n);
  assert.equal(d.hex, 3735928559n);
});

test("exact loads: TOML floats stay Number (#87)", () => {
  const d = loads(
    "one = 1.0\npi = 3.5\nexp = 1e100\nneg = -0.0\n" +
    "nanV = nan\ninfV = inf\nninf = -inf\n", { exact: true });
  assert.ok(typeof d.one === "number" && d.one === 1);
  assert.equal(d.pi, 3.5);
  assert.equal(d.exp, 1e100);
  assert.ok(Object.is(d.neg, -0));
  assert.ok(Number.isNaN(d.nanV));
  assert.equal(d.infV, Infinity);
  assert.equal(d.ninf, -Infinity);
});

test("exact mode lifts the two documented floors; default keeps them (#87)", () => {
  assert.equal(loads("a = 9223372036854775807\n").a, 9223372036854776000);
  assert.equal(loads("a = 9223372036854775807\n", { exact: true }).a,
               9223372036854775807n);
  assert.equal(dump(loads("a = -776571136.0\n")), "a = -776571136\n");
  assert.equal(
    dump(loads("a = -776571136.0\n", { exact: true }), { exact: true }),
    "a = -776571136.0\n");
  assert.equal(loads("x = nan\n").x, null);
  assert.equal(loads("x = nan\n", { exact: false }).x, null);
  assert.equal(typeof loads("a = 1\n").a, "number");
  assert.equal(typeof loads("a = 1\n", { exact: false }).a, "number");
  assert.equal(dump({ a: 1 }, { exact: false }), "a = 1\n");
});

test("exact int64 and integral-float round trip is exact (#87)", () => {
  const src = "min = -9223372036854775808\nmax = 9223372036854775807\n" +
    "p53 = 9007199254740993\nn53 = -9007199254740993\n" +
    "one = 1.0\nneg = -776571136.0\nexp = 1e100\nnzero = -0.0\n" +
    "nanV = nan\ninfV = inf\nninf = -inf\n";
  const v = loads(src, { exact: true });
  const text = dump(v, { exact: true });
  assert.equal(text, src);
  assert.deepEqual(loads(text, { exact: true }), v);
});

test("exact dump: bigint is an integer literal, number is a float literal (#87)", () => {
  assert.equal(
    dump({ i: 1n, f: 1, half: 0.5, neg: -0.0, b: true, s: "x" },
         { exact: true }),
    "i = 1\nf = 1.0\nhalf = 0.5\nneg = -0.0\nb = true\ns = 'x'\n");
  assert.equal(dump({ i: 9007199254740993n }, { exact: true }),
               "i = 9007199254740993\n");
  assert.equal(dump({ f: 1e100 }, { exact: true }), "f = 1e100\n");
});

test("small bigints dump through the int64 path (#87)", () => {
  // the setInt32 fast path must not feed a BigInt to ToNumber
  assert.equal(dump({ a: 5n, b: -7n, c: 2147483647n, d: -2147483648n }),
               "a = 5\nb = -7\nc = 2147483647\nd = -2147483648\n");
  assert.equal(dump({ a: [5n, 6n] }), "a = [5, 6]\n");
});

test("exact dump: out-of-range bigint throws; boundaries emit exactly (#87)", () => {
  assert.throws(() => dump({ a: 9223372036854775808n }, { exact: true }),
                /int64 range/);
  assert.throws(() => dump({ a: -9223372036854775809n }, { exact: true }),
                /int64 range/);
  assert.throws(() => dump({ a: [9223372036854775808n] }, { exact: true }),
                /int64 range/);
  assert.throws(() => dump({ t: { a: 9223372036854775808n } }, { exact: true }),
                /int64 range/);
  assert.equal(
    dump({ a: -9223372036854775808n, b: 9223372036854775807n }, { exact: true }),
    "a = -9223372036854775808\nb = 9223372036854775807\n");
});

test("exact mode: nested tables, arrays and mixed BigInt/Number trees (#87)", () => {
  const src = "[t]\nints = [1, -9223372036854775808, 9007199254740993]\n" +
    "floats = [1.0, 2.5, -0.0]\nmixed = [1, 1.0, 9007199254740993]\n" +
    "[[items]]\nid = 9007199254740993\nscore = 1.0\n" +
    "[[items]]\nid = 2\nscore = 2.0\n";
  const v = loads(src, { exact: true });
  assert.deepEqual(v.t.ints, [1n, -9223372036854775808n, 9007199254740993n]);
  assert.ok(v.t.floats.every((x) => typeof x === "number"));
  assert.equal(v.t.floats[0], 1);
  assert.equal(v.t.floats[1], 2.5);
  assert.ok(Object.is(v.t.floats[2], -0));
  assert.deepEqual(v.t.mixed, [1n, 1, 9007199254740993n]);
  assert.equal(v.items[0].id, 9007199254740993n);
  assert.ok(typeof v.items[0].score === "number" && v.items[0].score === 1);
  assert.equal(v.items[1].id, 2n);
  assert.equal(dump(v, { exact: true }), src);
  assert.deepEqual(loads(dump(v, { exact: true }), { exact: true }), v);
  const nested = loads("a = [[1, 2.0], [3]]\n", { exact: true });
  assert.deepEqual(nested.a, [[1n, 2], [3n]]);
  assert.equal(dump(nested, { exact: true }), "a = [[1, 2.0], [3]]\n");
});

test("exact loads: datetimes and strings match the default view (#87)", () => {
  const src = "o = 1979-05-27T07:32:00-07:00\nd = 1979-05-27\n" +
    "t = 07:32:00\nl = 1979-05-27T07:32:00.5\n" +
    "frac = 1979-05-27T07:32:00.000000001Z\ns = \"1\"\nb = true\n";
  const exact = loads(src, { exact: true });
  assert.deepEqual(exact, loads(src));
  assert.equal(exact.o, "1979-05-27T07:32:00-07:00");
  assert.equal(exact.frac, "1979-05-27T07:32:00.000000001Z");
  assert.equal(exact.s, "1");
  assert.equal(exact.b, true);
});

test("dumpJson keeps natural-JSON shapes with BigInt trees (#87)", () => {
  const v = loads("i = 9007199254740993\nsmall = 1\nf = 1.0\ns = 'x'\n",
                  { exact: true });
  const j = dumpJson(v);
  assert.equal(j, '{"i":9007199254740993,"small":1,"f":1,"s":"x"}');
  // JSON numbers cannot carry BigInt back - the documented non-round-trip
  assert.equal(JSON.parse(j).i, 9007199254740992);
  assert.equal(dumpJson({ a: 5n }), '{"a":5}');
  assert.throws(() => dumpJson({ a: 9223372036854775808n }), /int64 range/);
  assert.equal(dumpJson(loads("f = 1.0\n", { exact: true })), '{"f":1}');
});

test("exact option validation (#87)", () => {
  for (const bad of ["exact", 1, true, [], { exact: "yes" }, { exact: 1 },
                     { exact: null }]) {
    assert.throws(() => loads("a = 1\n", bad), TypeError);
    assert.throws(() => dump({ a: 1 }, bad), TypeError);
  }
  assert.deepEqual(loads("a = 1\n", null), { a: 1 });
  assert.equal(dump({ a: 1 }, null), "a = 1\n");
  assert.deepEqual(loads("a = 1\n", { exact: true, strictToml10: true }),
                   { a: 1n });
  assert.throws(() => loads('s = "\\e"\n', { exact: true, strictToml10: true }),
                (e) => e instanceof Error && e.line === 1);
});

test("exact loads errors carry line/column/span like the default path (#87)", () => {
  assert.throws(() => loads("a = 1\nb = ?\n", { exact: true }), (e) => {
    assert.equal(e.line, 2);
    assert.equal(e.column, 5);
    assert.deepEqual(e.span, [10, 10]);
    return true;
  });
});

test("edit rewrites exactly the value bytes", async () => {
  const { edit } = await init();
  const src = "# c\n[serve]\nport = 8080  # keep\n";
  assert.equal(
    edit(src, "serve.port", "9090"),
    "# c\n[serve]\nport = 9090  # keep\n");
});

test("edit splices multiline and inline targets, preserves CRLF", async () => {
  const { edit } = await init();
  assert.equal(
    edit("m = \"\"\"\nline\n\"\"\"\nz = 1\n", "m", "\"n\""),
    "m = \"n\"\nz = 1\n");
  assert.equal(edit("t = {a = 1}\n", "t", "{a = 2}"), "t = {a = 2}\n");
  assert.equal(
    edit("# c\r\nport = 8080\r\n", "port", "9090"),
    "# c\r\nport = 9090\r\n");
});

test("edit throws on a missing key and a malformed replacement", async () => {
  const { edit } = await init();
  assert.throws(() => edit("a = 1\n", "b", "2"), /edit failed/);
  assert.throws(() => edit("a = 1\n", "a", "@@@"), /edit failed|parse failed/);
});

test("AoT-element nested tables promote to sections (engine-canonical)", async () => {
  const { dump } = await init();
  assert.equal(dump({ t: [{ x: 1, y: { z: 2 } }] }), "[[t]]\nx = 1\n[t.y]\nz = 2\n");
  assert.equal(
    dump({ t: [{ x: 1, subs: [{ n: "a" }] }] }),
    "[[t]]\nx = 1\n[[t.subs]]\nn = 'a'\n");
  // a genuinely inline context (mixed array) keeps inline tables
  assert.equal(dump({ arr: [1, { a: 1 }] }), "arr = [1, {a = 1}]\n");
  // round-trip: the promoted sections parse back to the same tree
  const { loads } = await init();
  const doc = { t: [{ x: 1, y: { z: 2 } }] };
  assert.deepEqual(loads(dump(doc)), doc);
});

test("dump emits non-section arrays before a following table section (issue #84)", async () => {
  // a table key before a plain-array key used to fail with status 7
  // (invalid state): the engine writer is inside the section once the
  // table header is written, so the array op must come first
  const { dump, loads } = await init();
  const v = { a: { x: 1 }, b: [1, 2] };
  assert.equal(dump(v), "b = [1, 2]\n[a]\nx = 1\n");
  assert.deepEqual(loads(dump(v)), v);
  // empty array after a table
  assert.equal(dump({ t: { x: 1 }, e: [] }), "e = []\n[t]\nx = 1\n");
  // array of tables then a plain array
  assert.equal(dump({ t: [{ x: 1 }], a: [1] }), "a = [1]\n[[t]]\nx = 1\n");
  // an AoT element with a table before an array: the array emits first
  const el = { t: [{ y: { z: 1 }, a: [1, 2] }] };
  assert.equal(dump(el), "[[t]]\na = [1, 2]\n[t.y]\nz = 1\n");
  assert.deepEqual(loads(dump(el)), el);
  // inline context (mixed array elements) keeps insertion order
  assert.equal(dump({ b: [1, { t: { x: 1 }, a: [1] }] }),
    "b = [1, {t = {x = 1}, a = [1]}]\n");
});

test("dump accepts Date values (the JS ecosystem datetime shape)", async () => {
  const { dump, dumpJson, loads } = await init();
  assert.equal(dump({ d: new Date("2026-11-02T10:00:00Z") }),
    "d = 2026-11-02T10:00:00Z\n");
  assert.equal(dump({ ds: [new Date("2026-11-02T10:00:00Z")] }),
    "ds = [2026-11-02T10:00:00Z]\n");
  const nested = { o: { d: new Date("2026-11-02T10:00:00Z") } };
  assert.equal(dump(nested), "[o]\nd = 2026-11-02T10:00:00Z\n");
  assert.equal(dumpJson({ d: new Date("2026-11-02T10:00:00Z") }),
    '{"d":"2026-11-02T10:00:00Z"}');
  // a Date was previously mis-typed as a table (an opaque engine error)
  assert.deepEqual(loads(dump(nested)), { o: { d: "2026-11-02T10:00:00Z" } });
});

test("dump: datetime literals ride as text (engine 0.3.27 DATETIME-TEXT)", () => {
  // the literal crosses the bridge RAW; the engine parses it at op
  // decode (teptris_datetime_from_str) and emits canonical bytes -
  // no JS regex/field-extraction on the dump hot path
  assert.equal(dump({ d: "2026-11-02T10:00:00Z" }), "d = 2026-11-02T10:00:00Z\n");
  // the ms form (Date.toISOString's shape) normalizes
  assert.equal(dump({ d: "2026-11-02T10:00:00.000Z" }), "d = 2026-11-02T10:00:00Z\n");
  // shape-valid, calendar-invalid literals error loudly (the engine
  // is the datetime authority)
  assert.throws(() => dump({ d: "2026-02-30" }), /invalid/);
});

// ---- schema validation (engine 0.3.20) ----

const { compileSchema } = await init();

const manifestSchema = JSON.stringify({
  type: "object",
  properties: {
    name: { type: "string", minLength: 1 },
    port: { type: "integer", minimum: 1 },
    mode: { enum: ["fast", "safe"] },
  },
  required: ["name", "port"],
});

test("compileSchema + validate: typed violations", () => {
  const schema = compileSchema(manifestSchema);
  const ok = schema.validate('name = "srv"\nport = 8080\n');
  assert.deepEqual(ok, []);
  assert.equal(schema.isValid('name = "srv"\nport = 8080\n'), true);

  const bad = schema.validate('name = ""\nport = 0\n');
  assert.equal(bad.length, 2);
  assert.deepEqual(
    Object.keys(bad[0]).sort(),
    ["message", "path", "schemaPath"]);
  assert.equal(bad[0].path, "name");
  assert.equal(bad[1].path, "port");

  const missing = schema.validate("port = 1\n");
  assert.equal(missing.length, 1);
  assert.equal(missing[0].path, "");
  assert.ok(missing[0].message.includes("name"));

  assert.equal(schema.isValid("port = 1\n"), false);
});

test("compileSchema: long plain tail after an escape", () => {
  // engine 0.3.26: the JSON reader sized the escaped-string rebuild
  // from the prefix alone; a long plain tail after the first escape
  // wrote past the arena block (fuzz finding)
  const json = '{"description":"A\\u00e9' + "B".repeat(128 * 1024) + '"}';
  const schema = compileSchema(json);
  assert.equal(schema.validate("k = 1\n").length, 0);
});

test("compile rejects unsupported constructs with the named keyword", () => {
  // unevaluatedProperties is enforced since engine 0.3.22
  const enforced = compileSchema('{"unevaluatedProperties":false}');
  assert.equal(enforced.validate("a = 1\n").length, 1);
  assert.throws(
    () => compileSchema('{"$ref":"https://x.example/s.json"}'),
    (e) => e instanceof Error && /remote/.test(e.message));
  assert.throws(
    () => compileSchema('{"$ref":"https://x.example/s.json"}'),
    (e) => e instanceof Error && /remote/.test(e.message));
  assert.throws(
    () => compileSchema('{"type":}'),
    (e) => e instanceof Error && /error/.test(e.message));
});

test("unknown keywords are extensions, not rejections", () => {
  const schema = compileSchema(
    '{"x-vendor":true,"properties":{"k":{"type":"integer"}}}');
  assert.equal(schema.isValid("k = 1\n"), true);
  assert.equal(schema.isValid('k = "s"\n'), false);
});

test("the four policies hold from JS", () => {
  // policy 2: float never integer; enum type-strict
  const strict = compileSchema('{"properties":{"k":{"enum":[1]}}}');
  assert.equal(strict.isValid("k = 1\n"), true);
  // 2020-12 numeric identity since engine 0.3.23
  assert.equal(strict.isValid("k = 1.0\n"), true);
  assert.equal(strict.isValid("k = 1.5\n"), false);

  // policy 3: datetimes are strings with formats
  const dt = compileSchema(
    '{"properties":{"k":{"type":"string","format":"date-time"}}}');
  assert.equal(dt.isValid("k = 2026-01-02T03:04:05Z\n"), true);
  assert.equal(dt.isValid('k = "soon"\n'), false);

  // policy 4: nan fails every ordered comparison, inf rides minimums
  const lo = compileSchema('{"properties":{"k":{"minimum":0}}}');
  assert.equal(lo.isValid("k = nan\n"), false);
  assert.equal(lo.isValid("k = inf\n"), true);

  // policy 1: bare null in a type array means "or absent"
  const opt = compileSchema('{"properties":{"k":{"type":["string",null]}}}');
  assert.equal(opt.isValid('k = "s"\n'), true);
  assert.equal(opt.isValid("j = 1\n"), true);
  assert.equal(opt.isValid("k = 1\n"), false);
});

test("recursive $ref memoizes", () => {
  const tree = compileSchema(
    '{"properties":{"v":{"type":"integer"},' +
    '"kids":{"type":"array","items":{"$ref":"#"}}},"required":["v"]}');
  assert.equal(
    tree.isValid("v = 0\n[[kids]]\nv = 1\n[[kids.kids]]\nv = 2\n"),
    true);
  const bad = tree.validate('v = 0\n[[kids]]\nv = "x"\n');
  assert.equal(bad.length, 1);
  assert.equal(bad[0].path, "kids.0.v");
});

test("syntax errors throw with the engine status", () => {
  const schema = compileSchema("{}");
  assert.throws(() => schema.validate("a = = 1\n"),
                (e) => e instanceof Error && e.status > 0);
});

test("free() releases and is idempotent", () => {
  const schema = compileSchema("{}");
  assert.equal(schema.isValid("k = 1\n"), true);
  schema.free();
  schema.free();
});

test("the taplo parity surface rides engine 0.3.21", async () => {
  const deps = compileSchema(
    '{"dependencies":{"credit_card":["billing_address"]}}'
  );
  assert.equal(deps.validate("a = 1\ncredit_card = 1\n").length, 1);
  assert.equal(
    deps.validate("credit_card = 1\nbilling_address = 'x'\n").length, 0);

  const tuple = compileSchema(
    '{"properties":{"t":{"items":[{"type":"string"}],"additionalItems":false}}}'
  );
  assert.equal(tuple.validate("t = ['x']\n").length, 0);
  assert.equal(tuple.validate("t = ['x', 1]\n").length, 1);

  const mult = compileSchema('{"properties":{"k":{"multipleOf":0.1}}}');
  assert.equal(mult.validate("k = 0.3\n").length, 0);
  assert.equal(mult.validate("k = 0.35\n").length, 1);

  const uuid = compileSchema('{"properties":{"k":{"format":"uuid"}}}');
  assert.equal(
    uuid.validate("k = '123e4567-e89b-12d3-a456-426614174000'\n").length, 0);
  assert.equal(uuid.validate("k = 'nope'\n").length, 1);
});


test("the schema surface rides engine 0.3.22", () => {
  // the cousin rule: allOf siblings do not share annotations
  const cousin = compileSchema(
    '{"allOf":[{"properties":{"a":{}}},{"unevaluatedProperties":false}]}'
  );
  assert.equal(cousin.validate("a = 1\n").length, 1);

  // same-object adjacency holds
  const adjacent = compileSchema(
    '{"properties":{"a":{}},"unevaluatedProperties":false}'
  );
  assert.equal(adjacent.validate("a = 1\n").length, 0);
  assert.equal(adjacent.validate("a = 1\nb = 2\n").length, 1);

  // dynamic refs resolve to the innermost anchor
  const tree = compileSchema(
    '{"$dynamicAnchor":"node","type":"object","properties":' +
    '{"value":{"type":"integer"},"children":{"type":"array",' +
    '"items":{"$dynamicRef":"#node"}}}}'
  );
  assert.equal(tree.validate("value = 1\n[[children]]\nvalue = 2\n").length, 0);
  assert.equal(tree.validate("value = 1\n[[children]]\nvalue = 'x'\n").length, 1);

  // contentSchema asserts the decoded content
  const content = compileSchema(
    '{"properties":{"k":{"contentEncoding":"base64",' +
    '"contentMediaType":"application/json",' +
    '"contentSchema":{"type":"object","required":["n"]}}}}'
  );
  assert.equal(content.validate("k = 'eyJuIjogMX0='\n").length, 0);
  assert.equal(content.validate("k = 'W10='\n").length, 1);

  // the TOML-native local formats
  const local = compileSchema(
    '{"properties":{"k":{"format":"time-local"}}}'
  );
  assert.equal(local.validate("k = 07:32:00\n").length, 0);
  assert.equal(local.validate("k = '07:32:00Z'\n").length, 1);
});

test("vendored metaschemas resolve in memory (engine 0.3.23)", () => {
  const schema = compileSchema(
    '{"$ref":"https://json-schema.org/draft/2020-12/schema"}'
  );
  assert.equal(schema.validate('type = "string"\n').length, 0);
  assert.equal(schema.validate("type = 123\n").length, 1);

  const d7 = compileSchema(
    '{"$ref":"http://json-schema.org/draft-07/schema#"}'
  );
  assert.equal(d7.validate('description = "d"\n').length, 0);

  assert.equal(engineVersion(), "0.3.44");
});

test("dialect-gated formats (engine 0.3.26)", () => {
  const plain = compileSchema('{"properties":{"k":{"format":"email"}}}');
  assert.equal(plain.validate("k = '2962'\n").length, 1);
  const anno = compileSchema(
    '{"$schema":"https://json-schema.org/draft/2020-12/schema",' +
    '"properties":{"k":{"format":"email"}}}'
  );
  assert.equal(anno.validate("k = '2962'\n").length, 0);
  const assertion = compileSchema(
    '{"$schema":"https://json-schema.org/draft/2020-12/format-assertion",' +
    '"properties":{"k":{"format":"email"}}}'
  );
  assert.equal(assertion.validate("k = '2962'\n").length, 1);
});

test("unicode property escapes (engine 0.3.24)", () => {
  const letter = compileSchema(
    '{"properties":{"k":{"pattern":"^\\\\p{Letter}+$"}}}'
  );
  assert.equal(letter.validate('k = "π"\n').length, 0);
  assert.equal(letter.validate("k = '123'\n").length, 1);
  const neg = compileSchema(
    '{"properties":{"k":{"pattern":"^\\\\P{Letter}+$"}}}'
  );
  assert.equal(neg.validate("k = '123'\n").length, 0);
  assert.equal(engineVersion(), "0.3.44");
});

test("strict TOML 1.0 mode (engine 0.3.40)", () => {
  assert.equal(loads('s = "\\e"\n').s.length, 1);
  assert.ok(loads("t = 07:32\n").t);
  assert.deepEqual(loads("x = { a = 1, }\n"), { x: { a: 1 } });
  for (const src of ['s = "\\e"\n', 's = "\\x41"\n', "t = 07:32\n",
                     "x = { a = 1, }\n", "x = { a = 1,\n  b = 2 }\n"]) {
    assert.throws(() => loads(src, { strictToml10: true }),
                  (e) => e instanceof Error && e.line >= 1);
  }
  assert.deepEqual(loads("a = 1\n[t]\nb = 2\n", { strictToml10: true }),
                   { a: 1, t: { b: 2 } });
});

// ---- engine 0.3.40/0.3.41 tooling surface -----------------------------
// Source-map spans (teptris-ts#80), multi-error diagnostics (#81) and
// the CST format-preserving edits (#82) over the retained document.

const sliceBytes = (src, start, end) =>
  Buffer.from(src, "utf8").subarray(start, end).toString("utf8");

test("doc.sourcemap(): byte-exact statement spans in source order (#80)", () => {
  const src =
    "# header comment\n" +
    'title = "demo"  # inline\n' +
    "\n" +
    "[owner]\n" +
    "name = 'x'\n" +
    'bio = """\n' +
    "multi\n" +
    'line"""\n' +
    "[items]\n" +
    "a.b = [1, 2,\n" +
    "  3]\n" +
    "[[tools]]\n" +
    "x = { k = 1 }\n";
  const spans = loadsDoc(src).sourcemap();
  assert.equal(spans.length, 10);
  const want = [
    ["comment", "# header comment", null, null, 1, 1],
    ["keyvalue", 'title = "demo"', "title", '"demo"', 2, 1],
    ["comment", "# inline", null, null, 2, 17],
    ["table", "[owner]", "owner", null, 4, 1],
    ["keyvalue", "name = 'x'", "name", "'x'", 5, 1],
    ["keyvalue", 'bio = """\nmulti\nline"""', "bio",
     '"""\nmulti\nline"""', 6, 1],
    ["table", "[items]", "items", null, 9, 1],
    ["keyvalue", "a.b = [1, 2,\n  3]", "a.b", "[1, 2,\n  3]", 10, 1],
    ["tableArray", "[[tools]]", "tools", null, 12, 1],
    ["keyvalue", "x = { k = 1 }", "x", "{ k = 1 }", 13, 1],
  ];
  spans.forEach((s, i) => {
    const [kind, text, key, value, line, column] = want[i];
    assert.equal(s.kind, kind, `entry ${i} kind`);
    assert.equal(sliceBytes(src, s.start, s.end), text, `entry ${i} slice`);
    assert.equal(s.key, key, `entry ${i} key`);
    assert.equal(s.line, line, `entry ${i} line`);
    assert.equal(s.column, column, `entry ${i} column`);
    if (value !== null) {
      assert.equal(sliceBytes(src, s.valueStart, s.valueEnd), value,
                   `entry ${i} value`);
      assert.equal(sliceBytes(src, s.keyStart, s.keyEnd), key,
                   `entry ${i} key bytes`);
    }
  });
});

test("doc.span(path): dotted paths resolve to value byte spans (#80)", () => {
  const src =
    "top = 1\n" +
    "[owner]\n" +
    'name = "x"\n' +
    "sub.deep = 2\n" +
    "[items]\n" +
    "count = 3\n" +
    "[a.b]\n" +
    "c = 4\n";
  const doc = loadsDoc(src);
  const cases = [
    ["top", "1"],
    ["owner.name", '"x"'],
    ["owner.sub.deep", "2"],
    ["owner.deep", null],
    ["items.count", "3"],
    ["a.b.c", "4"],
    ["missing", null],
  ];
  for (const [path, value] of cases) {
    const sp = doc.span(path);
    if (value === null) {
      assert.equal(sp, null, path);
    } else {
      assert.ok(Array.isArray(sp) && sp.length === 2, path);
      assert.equal(sliceBytes(src, sp[0], sp[1]), value, path);
    }
  }
});

test("source map: CRLF, quoted keys and trailing comments (#80)", () => {
  const src = 'a = 1\r\n["t.1"]\r\n"k" = \'v\'\r\n# c\r\n';
  const doc = loadsDoc(src);
  const spans = doc.sourcemap();
  assert.equal(spans.length, 4);
  assert.equal(spans[0].kind, "keyvalue");
  assert.equal(sliceBytes(src, spans[0].start, spans[0].end), "a = 1");
  assert.equal(spans[0].line, 1);
  assert.equal(spans[1].kind, "table");
  assert.equal(sliceBytes(src, spans[1].start, spans[1].end), '["t.1"]');
  assert.equal(spans[1].key, '"t.1"');
  assert.equal(spans[1].line, 2);
  assert.equal(spans[2].kind, "keyvalue");
  assert.equal(sliceBytes(src, spans[2].start, spans[2].end), '"k" = \'v\'');
  assert.equal(spans[2].key, '"k"');
  assert.equal(sliceBytes(src, spans[2].valueStart, spans[2].valueEnd), "'v'");
  assert.equal(spans[2].line, 3);
  assert.equal(spans[2].column, 1);
  assert.equal(spans[3].kind, "comment");
  assert.equal(sliceBytes(src, spans[3].start, spans[3].end), "# c");
  assert.equal(spans[3].line, 4);
  assert.equal(spans[3].key, null);
  const found = doc.span('"t.1".k');
  assert.equal(sliceBytes(src, found[0], found[1]), "'v'");
});

test("doc handles are single-slot: a later loadsDoc invalidates the old handle", () => {
  const a = loadsDoc("x = 1\n");
  const b = loadsDoc("y = 2\n");
  assert.throws(() => a.sourcemap(), /no longer held/);
  assert.throws(() => a.setValue("x", "2"), /no longer held/);
  assert.throws(() => a.emitPreserving(), /no longer held/);
  assert.equal(b.span("y").length, 2);
  assert.throws(() => loadsDoc(42), TypeError);
  assert.throws(() => b.span(42), TypeError);
});

test("validate(toml): every confirmed error in source order (#81)", () => {
  const src =
    "ok1 = 1\n" +
    "x1 =\n" +
    "ok2 = 2\n" +
    'x2 = "unterminated\n' +
    "ok3 = 3\n" +
    "[bad\n" +
    "ok4 = 4\n" +
    "x4 = @\n" +
    "ok5 = 5\n" +
    "x5 = 1 1\n";
  const diags = validate(src);
  assert.equal(diags.length, 5);
  assert.deepEqual(diags.map((d) => d.line), [2, 4, 6, 8, 10]);
  let prev = 0;
  for (const d of diags) {
    assert.notEqual(d.status, 0);
    assert.ok(d.column >= 1);
    assert.ok(typeof d.message === "string" && d.message.length > 0);
    assert.ok(Array.isArray(d.span) && d.span.length === 2);
    assert.ok(d.span[0] >= prev);
    prev = d.span[0];
  }
});

test("validate(toml): ten independent errors yield ten (#81)", () => {
  let src = "";
  for (let i = 0; i < 10; i++) {
    src += `ok${i} = ${i}\n`;
    src += `bad${i} =\n`;
  }
  const diags = validate(src);
  assert.equal(diags.length, 10);
  for (let i = 0; i < 10; i++) {
    assert.equal(diags[i].line, 2 * i + 2);
  }
});

test("validate(toml): a valid document yields [] (#81)", () => {
  const src =
    "# comment\n" +
    'title = "demo"\n' +
    "nums = [1, 2, 3]\n" +
    'bio = """\n' +
    "multi\n" +
    'line"""\n' +
    "[owner]\n" +
    "name = 'x'\n";
  assert.deepEqual(validate(src), []);
  assert.deepEqual(validate(""), []);
  assert.throws(() => validate(42), TypeError);
});

test("validate(toml): the first diagnostic matches the loads() error (#81)", () => {
  const src = "a = 1\nb = [1, 2\nc = 3\nd = @\n";
  let err = null;
  try {
    loads(src);
  } catch (e) {
    err = e;
  }
  assert.ok(err, "loads should throw on the broken document");
  const diags = validate(src);
  assert.ok(diags.length >= 1);
  assert.equal(diags[0].line, err.line);
  assert.equal(diags[0].column, err.column);
  assert.deepEqual(diags[0].span, err.span);
  assert.equal(
    diags[0].message,
    err.message.replace(/ \(line \d+, column \d+\)$/, ""));
});

test("validate(toml): semantic errors are collected beside syntax errors (#81)", () => {
  const src = "a = 1\na = 2\nbad =\nc = 3\n";
  const diags = validate(src);
  assert.equal(diags.length, 2);
  assert.equal(diags[0].status, 3); // TEPTRIS_ERR_SEMANTIC
  assert.equal(diags[0].line, 2);
  assert.equal(diags[1].status, 2); // TEPTRIS_ERR_SYNTAX
  assert.equal(diags[1].line, 3);
});

test("validate(toml): a broken statement yields one diagnostic (#81)", () => {
  const src = "a = [1, 2,\n     @,\n     3]\nb = 4\n";
  const diags = validate(src);
  assert.equal(diags.length, 1);
  assert.equal(diags[0].line, 2);
});

// ---- CST format-preserving edits (teptris-ts#82) ----------------------

const KITCHEN_SINK =
  "# top comment\n" +
  "\n" +
  'title = "demo"   # trailing\n' +
  "  indented = 1\n" +
  "\n" +
  "# before header\n" +
  "[owner]  # header comment\n" +
  "name = 'x'\n" +
  'bio = """\n' +
  "line one\n" +
  "\n" +
  'line two"""  # after multiline\n' +
  "[items]\n" +
  "nums = [ 1, 2, # array comment\n" +
  "  3,\n" +
  "]\n" +
  "nested = { a = 1,   b = [ 1, { c = 2 } ] }\n" +
  "[[tools]]\n" +
  "x = { k = 1 }  # inline\n" +
  "\n" +
  "[[tools]]\n" +
  "x = { k = 2 }\n" +
  "\n" +
  "# tail comment\n";

test("CST: unmutated emitPreserving() is byte-identical and idempotent (#82)", () => {
  const doc = loadsDoc(KITCHEN_SINK);
  assert.equal(doc.emitPreserving(), KITCHEN_SINK);
  assert.equal(doc.emitPreserving(), KITCHEN_SINK);
});

test("CST: CRLF and missing final newline round-trip (#82)", () => {
  const crlf = "# c\r\na = 1  # t\r\n\r\n[t]\r\nb = 2\r\n";
  assert.equal(loadsDoc(crlf).emitPreserving(), crlf);
  const noNl = "a = 1\n[t]\nb = 2";
  assert.equal(loadsDoc(noNl).emitPreserving(), noNl);
});

test("CST: a replaced value keeps the line's other bytes (#82)", () => {
  const src =
    "# header\n" +
    'version = "1.2.3"   # trailing\n' +
    "port = 8080\n";
  const doc = loadsDoc(src);
  doc.setValue("version", '"2.0.0"');
  doc.setValue("port", '"eighty"');
  assert.equal(doc.emitPreserving(),
    "# header\n" +
    "version = '2.0.0'   # trailing\n" +
    "port = 'eighty'\n");
  // the DOM moved with the bytes
  assert.equal(dumpDoc(doc), "version = '2.0.0'\nport = 'eighty'\n");
});

test("CST: replaced values inside sections and dotted keys (#82)", () => {
  const src = "[t]\nx = 1  # keep\n[t.sub]\ny = 'a'\n[d]\na.b = 1\n";
  const doc = loadsDoc(src);
  doc.setValue("t.x", "2");
  doc.setValue("t.sub.y", "'zz'");
  doc.setValue("d.a.b", "5");
  assert.equal(doc.emitPreserving(),
    "[t]\nx = 2  # keep\n[t.sub]\ny = 'zz'\n[d]\na.b = 5\n");
});

test("CST: multiline and inline-collection targets (#82)", () => {
  let doc = loadsDoc('m = """\nline one\nline two\n"""  # keep\nz = 9\n');
  doc.setValue("m", '"new"');
  assert.equal(doc.emitPreserving(), "m = 'new'  # keep\nz = 9\n");

  doc = loadsDoc('t = {a = 1, b = "x"}  # c\nz = 0\n');
  doc.setValue("t", '{a = 2, b = "y"}');
  assert.equal(doc.emitPreserving(), "t = {a = 2, b = 'y'}  # c\nz = 0\n");

  doc = loadsDoc("arr = [\n  1,\n  2,\n]\nz = 0\n");
  doc.setValue("arr", "[3, 4]");
  assert.equal(doc.emitPreserving(), "arr = [3, 4]\nz = 0\n");
});

test("CST: an edit inside an inline table re-emits the value (#82)", () => {
  const doc = loadsDoc("t = { a = 1, b = 2 }  # keep\nz = 0\n");
  doc.setValue("t.a", "9");
  assert.equal(doc.emitPreserving(), "t = {a = 9, b = 2}  # keep\nz = 0\n");
});

test("CST: inserted keys land after the owner's last statement (#82)", () => {
  const src = "# hdr\na = 1\n\n[t]\nx = 1\n\n# between\n[u]\n\n[v]\n";
  const doc = loadsDoc(src);
  doc.tableSet("", "b", "2"); // root: after its last own statement
  doc.tableSet("t", "y", "'s'"); // [t]: after x
  doc.tableSet("v", "k", "{inner = true}"); // [v]: right after the header
  assert.equal(doc.emitPreserving(),
    "# hdr\n" +
    "a = 1\n" +
    "b = 2\n" +
    "\n" +
    "[t]\n" +
    "x = 1\n" +
    "y = 's'\n" +
    "\n" +
    "# between\n" +
    "[u]\n" +
    "\n" +
    "[v]\n" +
    "k = {inner = true}\n");
});

test("CST: inserted key anchors — root, dotted prefix, quotes, CRLF (#82)", () => {
  // root without a statement: before the first header; comments stay
  let doc = loadsDoc("# c\n[t]\nx = 1\n");
  doc.tableSet("", "r", "1");
  assert.equal(doc.emitPreserving(), "# c\nr = 1\n[t]\nx = 1\n");

  // dotted key: the fresh line repeats the written prefix
  doc = loadsDoc("[d]\na.b = 1\n\n[z]\n");
  doc.tableSet("d.a", "c", "2");
  assert.equal(doc.emitPreserving(), "[d]\na.b = 1\na.c = 2\n\n[z]\n");

  // a quoted key is spelled quoted; a bare one bare
  doc = loadsDoc("[t]\nx = 1\n");
  doc.tableSet("t", "my key", "1");
  doc.tableSet("t", "plain", "'v'");
  assert.equal(doc.emitPreserving(),
    "[t]\nx = 1\n'my key' = 1\nplain = 'v'\n");

  // a source without its final newline gets one before the new line
  doc = loadsDoc("a = 1");
  doc.tableSet("", "b", "2");
  assert.equal(doc.emitPreserving(), "a = 1\nb = 2\n");

  // CRLF documents keep CRLF on the fresh lines
  doc = loadsDoc("a = 1\r\n[t]\r\n");
  doc.tableSet("", "b", "2");
  doc.tableSet("t", "k", "3");
  assert.equal(doc.emitPreserving(), "a = 1\r\nb = 2\r\n[t]\r\nk = 3\r\n");

  // replacing through the table setter hits the existing statement
  doc = loadsDoc("a = 1  # c\n");
  doc.tableSet("", "a", "2");
  assert.equal(doc.emitPreserving(), "a = 2  # c\n");
});

test("CST: a removed key drops exactly its line (#82)", () => {
  let doc = loadsDoc("# before\na = 1  # trailing\n\nb = 2\nc = 3\n");
  doc.tableRemove("", "b");
  assert.equal(doc.emitPreserving(),
    "# before\na = 1  # trailing\n\nc = 3\n");

  // an inline member: the whole value re-emits
  doc = loadsDoc("t = { a = 1, b = 2 }\nz = 0\n");
  doc.tableRemove("t", "a");
  assert.equal(doc.emitPreserving(), "t = {b = 2}\nz = 0\n");

  // a dotted key line
  doc = loadsDoc("[d]\na.b = 1\nz = 0\n");
  doc.tableRemove("d.a", "b");
  assert.equal(doc.emitPreserving(), "[d]\nz = 0\n");

  // a removed last statement and an inserted key: the new line takes
  // the removed one's place
  doc = loadsDoc("a = 1\nb = 2\n");
  doc.tableRemove("", "b");
  doc.tableSet("", "c", "3");
  assert.equal(doc.emitPreserving(), "a = 1\nc = 3\n");
});

test("CST: an appended array element (#82)", () => {
  let doc = loadsDoc("arr = [1, 2]  # keep\nz = 0\n");
  doc.arrayAppend("arr", "3");
  assert.equal(doc.emitPreserving(), "arr = [1, 2, 3]  # keep\nz = 0\n");

  // a multi-line array is re-emitted wholesale (documented)
  doc = loadsDoc("arr = [\n  1, # one\n  2,\n]\n");
  doc.arrayAppend("arr", "'x'");
  assert.equal(doc.emitPreserving(), "arr = [1, 2, 'x']\n");
});

test("CST: the preserved output parses to the mutated DOM (#82)", () => {
  const src = "# hdr\na = 1  # c\n\n[t]\nx = { k = 1 }\narr = [1, 2]\n";
  const doc = loadsDoc(src);
  doc.setValue("a", '"s"');
  doc.setValue("t.x.k", "9");
  doc.arrayAppend("t.arr", "3");
  doc.tableSet("t", "new", "'v'");
  const preserved = doc.emitPreserving();
  assert.equal(preserved,
    "# hdr\n" +
    "a = 's'  # c\n" +
    "\n" +
    "[t]\n" +
    "x = {k = 9}\n" +
    "arr = [1, 2, 3]\n" +
    "new = 'v'\n");
  // semantic identity: parse(preserved) canonical == mutated canonical
  // (dump() would hit the unrelated object-dump ordering floor here, so
  // compare the engine's canonical emit of the two documents)
  const canon = dumpDoc(doc);
  // the canonical emitter still sees the mutated DOM through the marks,
  // and the preserving emitter is idempotent
  assert.equal(doc.emitPreserving(), preserved);
  const reparsed = loadsDoc(preserved);
  assert.equal(dumpDoc(reparsed), canon);
});

test("CST: quoted key paths and bare-vs-quoted components (#82)", () => {
  let doc = loadsDoc('["t.1"]\n"k" = \'v\'\n');
  doc.setValue('"t.1"."k"', "'w'");
  assert.equal(doc.emitPreserving(), '["t.1"]\n"k" = \'w\'\n');
  // a literal-quoted component works the same
  doc = loadsDoc("['t.1']\n'k' = 'v'\n");
  doc.setValue("'t.1'.'k'", "'w'");
  assert.equal(doc.emitPreserving(), "['t.1']\n'k' = 'w'\n");
});

test("CST: rejections leave the document untouched (#82)", () => {
  const src = "[t]\nx = 1\narr = [1]\nitems = [{a = 1}]\n";
  const doc = loadsDoc(src);
  const canon = dumpDoc(doc);
  const bad = (fn, status) =>
    assert.throws(fn, (e) => e instanceof Error && e.status === status);

  bad(() => doc.setValue("", "1"), 6); // the root is not a value
  bad(() => doc.setValue("t", "1"), 6); // a [section] is structure
  bad(() => doc.arrayAppend("t.x", "1"), 6); // not an array
  bad(() => doc.tableRemove("t.x", "x"), 6); // not a table
  bad(() => doc.tableRemove("", "t"), 6); // a section is not removable
  bad(() => doc.tableRemove("t", "nope"), 7); // absent key
  bad(() => doc.setValue("nope.x", "1"), 7); // absent path
  bad(() => doc.tableSet("nope", "k", "1"), 7);
  bad(() => doc.setValue("a..b", "1"), 6); // malformed key path
  bad(() => doc.setValue('"unterminated', "1"), 6);
  // text that is not exactly one TOML value
  bad(() => doc.setValue("t.x", "1 2"), 6);
  bad(() => doc.setValue("t.x", "1 # c"), 6);
  bad(() => doc.setValue("t.x", "[1,"), 6);
  bad(() => doc.tableSet("t", "k", "="), 6);
  // a rejected mutation leaves the document untouched
  assert.equal(doc.emitPreserving(), src);
  assert.equal(dumpDoc(doc), canon);

  // argument type checks
  assert.throws(() => doc.setValue(1, "1"), TypeError);
  assert.throws(() => doc.tableSet("t", 1, "1"), TypeError);
  assert.throws(() => doc.tableRemove("t", 1), TypeError);
  assert.throws(() => doc.arrayAppend(null, "1"), TypeError);

  // an [[array-of-tables]] is a section: not appendable, not a table
  const aot = loadsDoc("[[items]]\nx = 1\n");
  bad(() => aot.arrayAppend("items", "{a = 2}"), 6);
  bad(() => aot.setValue("items", "1"), 6);

  // a key inserted into the implicit parent of [a.b] has no anchor:
  // the insert succeeds, the preserving emit refuses with ERR_STATE
  const implicit = loadsDoc("[a.b]\nx = 1\n");
  implicit.tableSet("a", "c", "1");
  bad(() => implicit.emitPreserving(), 7);
});


// ---- engine 0.3.42: path lookup, get, renameKey/removeTable (#86) ----

test("doc.get(path): natural value shapes of loads() (#86)", () => {
  const src =
    "int = 42\n" +
    "flt = 3.5\n" +
    "neg_zero = -0.0\n" +
    "big = 9223372036854775807\n" +
    "bool = true\n" +
    'str = "hi"\n' +
    "dt = 1979-05-27T07:32:00Z\n" +
    "dtl = 1979-05-27T07:32:00.25\n" +
    "dt_offset = 1979-05-27T07:32:00-07:00\n" +
    "ld = 1979-05-27\n" +
    "lt = 07:32:00\n" +
    "nanv = nan\n" +
    "infv = -inf\n" +
    'arr = [1, "two", [3.5, false]]\n' +
    'inline = { a = 1, b = ["x"] }\n' +
    "[server]\n" +
    'host = "localhost"\n' +
    "ports = [80, 443]\n" +
    "[server.tls]\n" +
    "on = true\n";
  const doc = loadsDoc(src);
  assert.equal(doc.get("int"), 42);
  assert.equal(doc.get("flt"), 3.5);
  assert.ok(Object.is(doc.get("neg_zero"), -0));
  assert.equal(doc.get("big"), 9223372036854776000);
  assert.equal(doc.get("bool"), true);
  assert.equal(doc.get("str"), "hi");
  assert.equal(doc.get("dt"), "1979-05-27T07:32:00Z");
  assert.equal(doc.get("dtl"), "1979-05-27T07:32:00.25");
  assert.equal(doc.get("dt_offset"), "1979-05-27T07:32:00-07:00");
  assert.equal(doc.get("ld"), "1979-05-27");
  assert.equal(doc.get("lt"), "07:32:00");
  assert.equal(doc.get("nanv"), null);
  assert.equal(doc.get("infv"), null);
  assert.deepEqual(doc.get("arr"), [1, "two", [3.5, false]]);
  assert.deepEqual(doc.get("inline"), { a: 1, b: ["x"] });
  assert.equal(doc.get("server.host"), "localhost");
  assert.deepEqual(doc.get("server.ports"), [80, 443]);
  assert.equal(doc.get("server.tls.on"), true);
  assert.deepEqual(doc.get("server"), {
    host: "localhost", ports: [80, 443], tls: { on: true },
  });
  // the root is the same natural view loads() returns
  assert.deepEqual(doc.get(""), loads(src));
  // whitespace around components and dots is ignored
  assert.equal(doc.get(" server . tls . on "), true);
});

test("doc.get(path): array indices and quoted/escaped keys (#86)", () => {
  const src =
    '"a.b" = 1\n' +
    'zero = { "0" = 10 }\n' +
    "[[items]]\n" +
    'sku = "A"\n' +
    'tags = ["x", "y"]\n' +
    "[[items]]\n" +
    'sku = "B"\n' +
    'tags = ["z"]\n' +
    '["x y"]\n' +
    '"q\\"k" = 2\n' +
    "'lit\\k' = 3\n" +
    '["caf\\u00e9"]\n' +
    "z = 4\n" +
    "[neg]\n" +
    '"-1" = 7\n';
  const doc = loadsDoc(src);
  assert.equal(doc.get('"a.b"'), 1);
  assert.equal(doc.get('"x y"."q\\"k"'), 2);
  assert.equal(doc.get('\'x y\'.\'lit\\k\''), 3);
  assert.equal(doc.get('"caf\\u00e9".z'), 4);
  assert.equal(doc.get('"caf\\u00E9".z'), 4); // uppercase hex too
  assert.equal(doc.get("items.0.sku"), "A");
  assert.equal(doc.get("items.1.sku"), "B");
  assert.equal(doc.get("items.0.tags.1"), "y");
  assert.equal(doc.get("items.1.tags.0"), "z");
  assert.deepEqual(doc.get("items.0"), { sku: "A", tags: ["x", "y"] });
  assert.deepEqual(doc.get("items"), [
    { sku: "A", tags: ["x", "y"] },
    { sku: "B", tags: ["z"] },
  ]);
  // a bare digit token is an index on an array, a key on a table
  assert.equal(doc.get("zero.0"), 10);
  assert.equal(doc.get('zero."0"'), 10);
  // a bare "-1" is a key name, not an index
  assert.equal(doc.get("neg.-1"), 7);
  assert.equal(doc.get("neg.-1.x"), undefined);
});

test("doc.get(path): undefined unresolved, Error .status malformed (#86)", () => {
  const doc = loadsDoc(
    "[t]\nx = 1\narr = [1, 2]\n[[items]]\nsku = \"A\"\n");
  assert.equal(doc.get("missing"), undefined);
  assert.equal(doc.get("t.missing"), undefined);
  assert.equal(doc.get("t.x.deeper"), undefined);
  assert.equal(doc.get("t.arr.5"), undefined);
  assert.equal(doc.get("t.arr.-1"), undefined); // key into an array
  assert.equal(doc.get('t.arr."0"'), undefined); // quoted -> key, not index
  assert.equal(doc.get("items.1"), undefined); // out of range
  assert.equal(doc.get('nope."x"'), undefined);
  assert.equal(doc.get("t.arr.0"), 1);
  for (const bad of ["a..b", ".a", "a.", "t x", '"unterminated',
                     "'unterminated", '"a\\q"', '"\\uD800"', "t.[0]"]) {
    assert.throws(() => doc.get(bad),
                  (e) => e instanceof Error && e.status === 6, bad);
  }
  assert.throws(() => doc.get(42), TypeError);
  assert.throws(() => doc.get(null), TypeError);
  // a stale handle throws before reaching the engine
  const stale = loadsDoc("a = 1\n");
  loadsDoc("b = 2\n");
  assert.throws(() => stale.get("a"), /no longer held/);
});

test("engine lookup: CST mutators and span address arrays (#86)", () => {
  const src =
    "top = 1\n" +
    "[serve]\n" +
    "port = 8080\n" +
    'host = "localhost"\n' +
    "[[items]]\n" +
    'sku = "A"\n' +
    "qty = 2\n" +
    'tags = ["x"]\n' +
    "[[items]]\n" +
    'sku = "B"\n' +
    "qty = 5\n";
  const doc = loadsDoc(src);
  doc.setValue("items.0.sku", '"Z"');
  doc.tableSet("items.1", "note", '"n"');
  doc.arrayAppend("items.0.tags", "'y'");
  doc.tableRemove("items.0", "qty");
  doc.setValue('serve."host"', "'h'");
  const out = doc.emitPreserving();
  assert.equal(out,
    "top = 1\n" +
    "[serve]\n" +
    "port = 8080\n" +
    "host = 'h'\n" +
    "[[items]]\n" +
    "sku = 'Z'\n" +
    "tags = ['x', 'y']\n" +
    "[[items]]\n" +
    'sku = "B"\n' +
    "qty = 5\n" +
    "note = 'n'\n");
  // the DOM and the preserved bytes agree
  assert.equal(doc.get("items.0.sku"), "Z");
  assert.equal(doc.get("items.0.qty"), undefined);
  assert.deepEqual(doc.get("items.0.tags"), ["x", "y"]);
  assert.equal(doc.get("items.1.note"), "n");
  const canon = dumpDoc(doc);
  const reparsed = loadsDoc(out);
  assert.equal(dumpDoc(reparsed), canon);

  // span: header / value spans through array indices
  const src2 =
    "t = 1\n" +
    "[owner]\n" +
    "name = 'x'\n" +
    "[items]\n" +
    "arr = [1, 2]\n" +
    "[a.b]\n" +
    "c = 4\n" +
    "[[tools]]\n" +
    "x = 9\n" +
    "[[tools]]\n" +
    "x = 10\n";
  const d2 = loadsDoc(src2);
  const slice = (sp) => sliceBytes(src2, sp[0], sp[1]);
  assert.equal(slice(d2.span("owner.name")), "'x'");
  assert.equal(slice(d2.span("owner")), "[owner]");
  assert.equal(slice(d2.span("items.arr")), "[1, 2]");
  assert.equal(slice(d2.span("a.b")), "[a.b]");
  assert.equal(slice(d2.span("tools.0.x")), "9");
  assert.equal(slice(d2.span("tools.1.x")), "10");
  const h0 = d2.span("tools.0"), h1 = d2.span("tools.1");
  assert.equal(slice(h0), "[[tools]]");
  assert.equal(slice(h1), "[[tools]]");
  assert.ok(h0[0] < h1[0], "tools.0 and tools.1 are distinct headers");
  assert.equal(d2.span("tools.2"), null); // out of range
  assert.equal(d2.span("tools.0.x.y"), null); // scalar descent
  assert.equal(d2.span("items.arr.1"), null); // element has no statement
  assert.equal(d2.span("a"), null); // implicit table has no header
  assert.throws(() => d2.span("tools..x"),
                (e) => e instanceof Error && e.status === 6);
  // malformed paths keep the mutators' ERR_ARG mapping
  const bad = (fn) => assert.throws(fn,
    (e) => e instanceof Error && e.status === 6);
  bad(() => d2.setValue("a..b", "1"));
  bad(() => d2.tableSet("a..b", "k", "1"));
  bad(() => d2.tableRemove("a..b", "k"));
  bad(() => d2.arrayAppend("a..b", "1"));
  bad(() => d2.renameKey("a..b", "k", "j"));
  bad(() => d2.removeTable("a..b"));
});

test("CST: renameKey renames in place, preserving the line (#86)", () => {
  const src =
    "# header\n" +
    'title = "demo"  # keep\n' +
    "\n" +
    "[owner]\n" +
    "name = 'x'\n" +
    "id = 1\n" +
    "\n" +
    "[serve]\n" +
    "port = 8080\n" +
    "\n" +
    "[[items]]\n" +
    'sku = "A"\n' +
    "qty = 2\n";
  const doc = loadsDoc(src);
  doc.renameKey("", "title", "name2");
  doc.renameKey("owner", "name", "full name"); // quoted when needed
  doc.renameKey("serve", "port", "listen");
  doc.renameKey("items.0", "sku", "code"); // indexed table path
  const out = doc.emitPreserving();
  assert.equal(out,
    "# header\n" +
    'name2 = "demo"  # keep\n' +
    "\n" +
    "[owner]\n" +
    "'full name' = 'x'\n" +
    "id = 1\n" +
    "\n" +
    "[serve]\n" +
    "listen = 8080\n" +
    "\n" +
    "[[items]]\n" +
    'code = "A"\n' +
    "qty = 2\n");
  // the DOM moved with the bytes
  assert.equal(doc.get("name2"), "demo");
  assert.equal(doc.get("owner.\"full name\""), "x");
  assert.equal(doc.get("serve.listen"), 8080);
  assert.equal(doc.get("items.0.code"), "A");
  assert.equal(doc.get("items.0.sku"), undefined);
  const canon = dumpDoc(doc);
  const reparsed = loadsDoc(out);
  assert.equal(dumpDoc(reparsed), canon);

  // a dotted key line renames only its last component
  let d = loadsDoc("[d]\na.b = 1\n");
  d.renameKey("d.a", "b", "c");
  assert.equal(d.emitPreserving(), "[d]\na.c = 1\n");

  // an inline-table member re-emits the inline table
  d = loadsDoc("t = { a = 1, b = 2 }\n");
  d.renameKey("t", "a", "z");
  assert.equal(d.emitPreserving(), "t = {z = 1, b = 2}\n");

  // quoted keys: the old spelling is replaced by the canonical new one;
  // the same decoded name is a no-op that keeps the original spelling
  d = loadsDoc('["t.1"]\n\'k\' = \'v\'\n');
  d.renameKey('"t.1"', "k", "k2");
  assert.equal(d.emitPreserving(), '["t.1"]\nk2 = \'v\'\n');
  d = loadsDoc('"k" = 1\n');
  d.renameKey("", "k", "k");
  assert.equal(d.emitPreserving(), '"k" = 1\n');
});

test("CST: renameKey rejections leave the document untouched (#86)", () => {
  const src = "[t]\nx = 1\ny = 2\ninl = { a = 1 }\n[t.sub]\nz = 3\n";
  const doc = loadsDoc(src);
  const canon = dumpDoc(doc);
  const bad = (fn, status) =>
    assert.throws(fn, (e) => e instanceof Error && e.status === status);
  bad(() => doc.renameKey("", "nope", "q"), 7); // absent key
  bad(() => doc.renameKey("nope", "x", "q"), 7); // absent path
  bad(() => doc.renameKey("t", "x", "y"), 6); // collides with y
  bad(() => doc.renameKey("", "t", "t2"), 6); // a section is not a key
  bad(() => doc.renameKey("t.x", "x", "q"), 6); // not a table
  bad(() => doc.renameKey("t", "x", ""), 6); // empty newKey
  bad(() => doc.renameKey("t", "x", "a\nb"), 6); // control byte
  bad(() => doc.renameKey("a..b", "x", "q"), 6); // malformed path
  assert.equal(doc.emitPreserving(), src);
  assert.equal(dumpDoc(doc), canon);
  assert.throws(() => doc.renameKey("t", 1, "q"), TypeError);
  assert.throws(() => doc.renameKey("t", "x", 1), TypeError);
  assert.throws(() => doc.renameKey(null, "x", "q"), TypeError);
});

test("CST: removeTable drops a section subtree (#86)", () => {
  const src =
    "# top comment\n" +
    "title = 1\n" +
    "\n" +
    "[keep]\n" +
    "k = 1\n" +
    "\n" +
    "[drop]\n" +
    "x = 1  # gone\n" +
    "\n" +
    "[drop.sub]\n" +
    "y = 2\n" +
    "\n" +
    "[keep2]\n" +
    "z = 3\n";
  const doc = loadsDoc(src);
  doc.removeTable("drop");
  const out = doc.emitPreserving();
  // the section's statements and descendant statements go whole-line;
  // standalone comments and blank lines stay
  assert.equal(out,
    "# top comment\n" +
    "title = 1\n" +
    "\n" +
    "[keep]\n" +
    "k = 1\n" +
    "\n" +
    "\n" +
    "\n" +
    "[keep2]\n" +
    "z = 3\n");
  assert.equal(doc.get("drop"), undefined);
  assert.equal(doc.get("keep.k"), 1);
  const canon = dumpDoc(doc);
  const reparsed = loadsDoc(out);
  assert.equal(dumpDoc(reparsed), canon);

  // array-of-tables: one indexed element, or the whole [[..]] section
  const aot = "top = 1\n[[items]]\nsku = \"A\"\n[[items]]\nsku = \"B\"\n[tail]\nz = 9\n";
  let d = loadsDoc(aot);
  d.removeTable("items.1");
  assert.equal(d.emitPreserving(),
    'top = 1\n[[items]]\nsku = "A"\n[tail]\nz = 9\n');
  assert.equal(d.get("items.0.sku"), "A");
  d = loadsDoc(aot);
  d.removeTable("items");
  assert.equal(d.emitPreserving(), "top = 1\n[tail]\nz = 9\n");
  assert.equal(d.get("items"), undefined);

  // rejections
  const bad = (fn, status) =>
    assert.throws(fn, (e) => e instanceof Error && e.status === status);
  d = loadsDoc("[a.b]\nc = 1\n[t]\ninl = { y = 1 }\n");
  const canon2 = dumpDoc(d);
  bad(() => d.removeTable(""), 6); // the root is not a section
  bad(() => d.removeTable("a"), 6); // implicit parent: no header
  bad(() => d.removeTable("t.inl"), 6); // inline table
  bad(() => d.removeTable("t.inl.y"), 6); // scalar
  bad(() => d.removeTable("nope"), 7); // absent path
  assert.equal(d.emitPreserving(), "[a.b]\nc = 1\n[t]\ninl = { y = 1 }\n");
  assert.equal(dumpDoc(d), canon2);
  d.removeTable("a.b");
  bad(() => d.removeTable("a.b"), 7); // removal is not idempotent
  assert.throws(() => d.removeTable(1), TypeError);
});

test("validate(toml, options): strictToml10 uses the strict grammar (#86)", () => {
  const strictOnly = [
    's = "\\e"\n',
    's = "\\x41"\n',
    "t = 07:32\n",
    "x = { a = 1, }\n",
    "x = { a = 1,\n  b = 2 }\n",
  ];
  for (const src of strictOnly) {
    assert.deepEqual(validate(src), [], src);
    const diags = validate(src, { strictToml10: true });
    assert.equal(diags.length, 1, src);
    assert.equal(diags[0].line, 1, src);
    assert.equal(diags[0].status, 2, src);
    assert.ok(diags[0].message.length > 0, src);
  }
  assert.deepEqual(validate("a = 1\n[t]\nb = 2\n", { strictToml10: true }),
                   []);
  // every strict diagnostic is collected, in source order
  const multi = validate('a = "\\e"\nb = 2\nc = 07:32\n',
                         { strictToml10: true });
  assert.deepEqual(multi.map((d) => d.line), [1, 3]);
  assert.deepEqual(validate('a = "\\e"\nb = 2\nc = 07:32\n'), []);
  // options are validated like loads/dump options
  assert.throws(() => validate("a = 1\n", 42), TypeError);
  assert.throws(() => validate("a = 1\n", { exact: "yes" }), TypeError);
  assert.throws(() => validate(42), TypeError);
  assert.deepEqual(validate("a = 1\n", { strictToml10: false, exact: true }),
                   []);
});
