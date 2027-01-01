// The public surface: natural-JSON loads + builder-driven dumps.
// Engine FFI through ../dist/teptris.mjs (built by build.sh).

const KIND_OFFSET = 4, KIND_LOCAL_DT = 5, KIND_DATE = 6, KIND_TIME = 7;

// Date instances are the JS ecosystem's datetime shape (smol-toml
// hands them back) - they re-enter as the engine's datetime op. The
// fields come straight off the Date (toISOString + the parse regex
// per value measured as the datetime-heavy hot cost); Date carries
// millisecond precision, so nanoseconds = ms * 1e6.
const dateToDt = (d) => ({
  kind: KIND_OFFSET, /* toISOString always yields Z */
  year: d.getUTCFullYear(), month: d.getUTCMonth() + 1,
  day: d.getUTCDate(), hour: d.getUTCHours(),
  minute: d.getUTCMinutes(), second: d.getUTCSeconds(),
  nanosecond: d.getUTCMilliseconds() * 1e6, offset_seconds: 0,
});

function cstr(mod, s) {
  const bytes = mod.lengthBytesUTF8(s) + 1;
  const ptr = mod._teptris_wasm_alloc(bytes);
  mod.stringToUTF8(s, ptr, bytes);
  return ptr;
}

// The len-bounded fast path: TextEncoder.encodeInto writes UTF-8
// STRAIGHT into the wasm heap with the native encoder, replacing
// emscripten's two JS-loop passes (lengthBytesUTF8 + stringToUTF8) -
// the measured biggest JS-side cost of the loads crossing. Only for
// entry points whose C side takes an explicit length (no NUL needed);
// NUL-terminated destinations keep cstr.
const utf8Encoder = new TextEncoder();

function cstrLen(mod, s) {
  const cap = s.length * 3 + 4; /* UTF-8 worst case: 3 bytes/unit */
  const ptr = mod._teptris_wasm_alloc(cap);
  const { written } = utf8Encoder.encodeInto(s, mod.HEAPU8.subarray(ptr, ptr + cap));
  return { ptr, len: written };
}

function freeCstr(mod, ptr) { mod._teptris_wasm_free(ptr); }

// RFC 3339-ish (the four TOML shapes) back into builder fields
function parseDateTime(str) {
  let m = str.match(
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})?$/);
  if (m) {
    const kind = m[8] ? KIND_OFFSET : KIND_LOCAL_DT;
    let offset = 0;
    if (m[8] && m[8] !== "Z") {
      const sign = m[8][0] === "-" ? -1 : 1;
      const hh = parseInt(m[8].slice(1, 3), 10);
      const mm = parseInt(m[8].slice(4, 6), 10);
      offset = sign * (hh * 3600 + mm * 60);
    }
    return {
      kind, year: +m[1], month: +m[2], day: +m[3], hour: +m[4],
      minute: +m[5], second: +m[6],
      // integer string padding, not FP: 0.507029 * 1e9 floors to
      // 507028999 (off by one)
      nanosecond: m[7] ? +((m[7] + "000000000").slice(0, 9)) : 0,
      offset_seconds: offset,
    };
  }
  m = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
    return { kind: KIND_DATE, year: +m[1], month: +m[2], day: +m[3],
             hour: 0, minute: 0, second: 0, nanosecond: 0,
             offset_seconds: 0 };
  }
  m = str.match(/^(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/);
  if (m) {
    return { kind: KIND_TIME, year: 0, month: 0, day: 0, hour: +m[1],
             minute: +m[2], second: +m[3],
             nanosecond: m[4] ? +((m[4] + "000000000").slice(0, 9)) : 0,
             offset_seconds: 0 };
  }
  return null;
}

const RFC3339 =
  /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?)?$|^\d{2}:\d{2}:\d{2}(\.\d+)?$/;

// int64 bounds for the dump integer path: Number.isInteger is true for
// values like 1e21, and the op-stream's int64 encode wraps silently
// past these bounds. The bound is 2^63 EXCLUSIVE (exactly representable
// as a number; 2^63-1 is not - its literal rounds up to 2^63).
// BigInt(number) of an integral in-range f64 is exact, so anything
// between 2^53 and 2^63 is still lossless.
const I64_BOUND = 9223372036854775808; /* 2 ** 63 */
const I64_MIN_BIG = -9223372036854775808n;
const I64_MAX_BIG = 9223372036854775807n;

// cheap charset pre-check before the RFC 3339 regex: datetimes start
// with a digit and only ever contain digits, date/time punctuation
// and TZ marks - rejects nearly all plain strings without the regex.
// One whole-string regex pass (the per-char loop allocated a
// single-char string per character).
const DATETIME_CHARS = /^[0-9Tt: .+Zz-]*$/;
const utf8 = new TextDecoder("utf-8");
const utf8enc = new TextEncoder();

// options validation shared by loads/dump: absent/null is the default,
// anything else must be an object and `exact` (when present) a boolean.
// The default is one shared frozen-in-practice object: the per-call {}
// literal was an allocation on every loads()/dump() (small-document path).
const DEFAULT_OPTIONS = Object.freeze({});
function readOptions(options, name) {
  if (options === undefined || options === null) return DEFAULT_OPTIONS;
  if (typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError(`${name} options must be an object`);
  }
  if (options.exact !== undefined && typeof options.exact !== "boolean") {
    throw new TypeError(`${name}: options.exact must be a boolean`);
  }
  return options;
}

// Exact-mode loads (teptris-ts#87): decode the engine's self-describing
// flat typed buffer (teptris_document_flatten) - integers as BigInt
// across the full int64 range, floats as Number, datetimes as the same
// RFC 3339 strings the natural-JSON emit produces. Layout (teptris.h):
//   table  0x01 u32 n *(u32 klen key node)
//   array  0x02 u32 n *(node)
//   string 0x03 u32 len bytes
//   int    0x04 i64
//   float  0x05 f64
//   bool   0x06 / 0x07
//   dt     0x08..0x0B i64 y u8 mo d h mi s u32 ns i64 off (25 B)
// Scalars are little-endian. Non-finite floats stay Number NaN/±Infinity
// here (the default natural-JSON path's null mapping is its own floor).
function decodeFlat(heap, ptr, len) {
  const bytes = heap.subarray(ptr, ptr + len);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, len);
  let pos = 0;
  const u32 = () => { const v = dv.getUint32(pos, true); pos += 4; return v; };
  const u8 = () => dv.getUint8(pos++);
  const i64 = () => { const v = dv.getBigInt64(pos, true); pos += 8; return v; };
  const f64 = () => { const v = dv.getFloat64(pos, true); pos += 8; return v; };
  const str = (n) => {
    const s = utf8.decode(bytes.subarray(pos, pos + n));
    pos += n;
    return s;
  };
  const pad2 = (n) => (n < 10 ? "0" + n : "" + n);
  const pad4 = (n) => (n < 10 ? "000" + n : n < 100 ? "00" + n :
                       n < 1000 ? "0" + n : "" + n);
  // byte-for-byte the engine's emit_dt (emitter shared layer): the same
  // strings as the default natural-JSON loads.
  const datetime = (kind) => {
    const year = Number(i64()), month = u8(), day = u8(), hour = u8(),
          minute = u8(), second = u8(), ns = u32(),
          off = Number(i64());
    let s = "";
    if (kind !== 0x0B) { /* not time-local */
      s = pad4(year) + "-" + pad2(month) + "-" + pad2(day);
      if (kind !== 0x0A) s += "T"; /* not date-local */
    }
    if (kind !== 0x0A) {
      s += pad2(hour) + ":" + pad2(minute) + ":" + pad2(second);
    }
    if (ns !== 0 && kind !== 0x0A) {
      const d = String(ns).padStart(9, "0");
      let e = 9;
      while (d.charCodeAt(e - 1) === 48) e--;
      s += "." + d.slice(0, e);
    }
    if (kind === 0x08) {
      if (off === 0) {
        s += "Z";
      } else {
        const a = off < 0 ? -off : off;
        s += (off < 0 ? "-" : "+") + pad2(Math.floor(a / 3600)) + ":" +
             pad2(Math.floor((a % 3600) / 60));
      }
    }
    return s;
  };
  const value = () => {
    const tag = u8();
    switch (tag) {
      case 0x01: { /* table */
        const n = u32();
        const o = {};
        for (let i = 0; i < n; i++) {
          const key = str(u32());
          const v = value();
          if (key === "__proto__") {
            // own property, like JSON.parse - never the prototype setter
            Object.defineProperty(o, key, {
              value: v, writable: true, enumerable: true, configurable: true,
            });
          } else {
            o[key] = v;
          }
        }
        return o;
      }
      case 0x02: { /* array */
        const n = u32();
        const a = new Array(n);
        for (let i = 0; i < n; i++) a[i] = value();
        return a;
      }
      case 0x03: return str(u32());
      case 0x04: return i64();
      case 0x05: return f64();
      case 0x06: return false;
      case 0x07: return true;
      case 0x08: case 0x09: case 0x0A: case 0x0B: return datetime(tag);
      default:
        throw new Error(`exact loads: bad flat node tag ${tag}`);
    }
  };
  const out = value();
  if (pos !== len) {
    throw new Error("exact loads: flat buffer has trailing bytes");
  }
  return out;
}

function buildValue(mod, b, key, v, errs) {
  const kp = key == null ? 0 : cstr(mod, key);
  try {
    if (v === null || v === undefined) {
      throw new Error("null/undefined cannot round-trip through TOML (nan/inf parse to null in loads() and cannot re-enter)");
    }
    switch (typeof v) {
      case "number":
        // same int64-exactness guard as the op-stream path: put_integer
        // truncates BigInts past the int64 bounds, and -0.0 keeps its
        // sign only as a float
        if (Object.is(v, -0)) {
          mod._teptris_wasm_builder_put_float(b, kp, v);
        } else if (Number.isInteger(v) &&
                   v >= -I64_BOUND && v < I64_BOUND) {
          mod._teptris_wasm_builder_put_integer(b, kp, BigInt(v));
        } else {
          mod._teptris_wasm_builder_put_float(b, kp, v);
        }
        return;
      case "bigint":
        // exact-tree integers reach the builder path (dumpJson);
        // outside int64 the builder would silently truncate
        if (v < I64_MIN_BIG || v > I64_MAX_BIG) {
          errs.push(new Error(`bigint out of int64 range: ${v}`));
          return;
        }
        mod._teptris_wasm_builder_put_integer(b, kp, v);
        return;
      case "boolean":
        mod._teptris_wasm_builder_put_boolean(b, kp, v ? 1 : 0);
        return;
      case "string":
        // RFC 3339 strings from loads() re-enter as datetimes; a
        // plain string stays a string
        if (RFC3339.test(v)) {
          const dt = parseDateTime(v);
          mod._teptris_wasm_builder_put_datetime(
            b, kp, dt.kind, dt.year, dt.month, dt.day, dt.hour,
            dt.minute, dt.second, dt.nanosecond, dt.offset_seconds);
          return;
        }
        const vp = cstr(mod, v);
        mod._teptris_wasm_builder_put_string(b, kp, vp);
        freeCstr(mod, vp);
        return;
      default:
        break;
    }
    if (v instanceof Date) {
      // the JS ecosystem's datetime shape re-enters as the engine's
      // datetime op (same mapping as the RFC 3339 string form)
      const dt = dateToDt(v);
      mod._teptris_wasm_builder_put_datetime(
        b, kp, dt.kind, dt.year, dt.month, dt.day, dt.hour,
        dt.minute, dt.second, dt.nanosecond, dt.offset_seconds);
      return;
    }
    if (Array.isArray(v)) {
      mod._teptris_wasm_builder_open_array(b, kp);
      for (const item of v) buildValue(mod, b, null, item, errs);
      mod._teptris_wasm_builder_close(b);
      return;
    }
    if (typeof v === "object") {
      // open_table with a NULL key = element of the current array
      // (array-of-tables); the root table itself is implicit (see
      // dump - it iterates root entries directly)
      mod._teptris_wasm_builder_open_table(b, kp);
      for (const [k, item] of Object.entries(v)) {
        buildValue(mod, b, k, item, errs);
      }
      mod._teptris_wasm_builder_close(b);
      return;
    }
    errs.push(new Error(`unsupported value: ${String(v)}`));
  } finally {
    if (kp) freeCstr(mod, kp);
  }
}

import createModule from "../dist/teptris.mjs";

export function initApi(mod) {
  const { UTF8ToString, stringToUTF8, lengthBytesUTF8 } = mod;

  // Persistent input scratch for loads(): one wasm-heap buffer grown on
  // demand, with its Uint8Array view cached until wasm memory grows. It
  // removes the per-call emscripten alloc/free pair and HEAPU8.subarray
  // view from the loads crossing (the serialbench harness makes only 3
  // warmup + 10 timed calls, so per-call work in the unoptimized tiers
  // counts). A re-entrant call (not reachable today) keeps the old
  // per-call copy.
  let scratchPtr = 0;
  let scratchCap = 0;
  let scratchView = null;
  let scratchHeap = null;
  let scratchBusy = false;

  function encodeInput(s) {
    const need = s.length * 3 + 4;
    if (scratchCap < need) {
      let cap = scratchCap ? scratchCap * 2 : 4096;
      while (cap < need) cap *= 2;
      const np = mod._teptris_wasm_alloc(cap);
      if (np === 0) throw new Error("loads scratch allocation failed");
      if (scratchPtr !== 0) mod._teptris_wasm_free(scratchPtr);
      scratchPtr = np;
      scratchCap = cap;
      scratchView = null;
    }
    const hb = mod.HEAPU8.buffer;
    if (scratchHeap !== hb || scratchView === null) {
      scratchHeap = hb;
      scratchView = new Uint8Array(hb, scratchPtr, scratchCap);
    }
    return utf8Encoder.encodeInto(s, scratchView).written;
  }

  function loads(toml, options) {
    if (typeof toml !== "string") {
      throw new TypeError("loads expects a string");
    }
    const opts = readOptions(options, "loads");
    const strict = !!opts.strictToml10;
    const exact = opts.exact === true;
    let ptr, len;
    const pooled = !scratchBusy;
    if (pooled) {
      scratchBusy = true;
      try {
        len = encodeInput(toml);
      } catch (e) {
        scratchBusy = false;
        throw e;
      }
      ptr = scratchPtr;
    } else {
      const r = cstrLen(mod, toml);
      ptr = r.ptr;
      len = r.len;
    }
    const st = exact
      ? mod._teptris_wasm_load_exact(ptr, len, strict ? 1 : 0)
      : strict ? mod._teptris_wasm_load_ex(ptr, len, 1)
               : mod._teptris_wasm_load(ptr, len);
    // the input bytes are consumed by the load call (the document is
    // freed inside it), so the scratch is reusable again before the
    // JSON decode / error formatting below — no try/finally frame on
    // the hot path (the unoptimized tier pays for it)
    if (pooled) scratchBusy = false;
    else freeCstr(mod, ptr);
    let value = null, error = null;
    if (st === 0) {
      const jptr = mod._teptris_wasm_json();
      const jlen = mod._teptris_wasm_json_len();
      if (exact) {
        try {
          value = decodeFlat(mod.HEAPU8, jptr, jlen);
        } finally {
          mod._teptris_wasm_free(jptr);
        }
      } else {
        value = JSON.parse(
          utf8.decode(mod.HEAPU8.subarray(jptr, jptr + jlen)));
        mod._teptris_wasm_free(jptr);
      }
    } else {
      error = {
        message: UTF8ToString(mod._teptris_wasm_last_error()),
        line: mod._teptris_wasm_last_error_line(),
        column: mod._teptris_wasm_last_error_column(),
        start: mod._teptris_wasm_last_error_start_offset(),
        end: mod._teptris_wasm_last_error_end_offset(),
        status: st,
      };
    }
    if (error) {
      const e = new Error(
        `${error.message} (line ${error.line}, column ${error.column})`);
      e.line = error.line;
      e.column = error.column;
      e.span = [error.start, error.end];
      throw e;
    }
    return value;
  }

  function buildTree(obj) {
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
      throw new TypeError("dump expects a table object (TOML roots are tables)");
    }
    const b = mod._teptris_wasm_builder_new();
    const errs = [];
    // the root table is implicit: entries attach directly
    for (const [k, item] of Object.entries(obj)) {
      buildValue(mod, b, k, item, errs);
    }
    if (errs.length) {
      mod._teptris_wasm_builder_free(b);
      throw errs[0];
    }
    return b;
  }

  function readOut(ptr) {
    // explicit length: the emit buffer is not NUL-terminated for us;
    // decode exactly len bytes (emscripten's UTF8ToString first scans
    // for a NUL in a JS byte loop - measurable on the unoptimized tier)
    const len = mod._teptris_wasm_toml_len();
    const out = utf8.decode(mod.HEAPU8.subarray(ptr, ptr + len));
    mod._teptris_wasm_free(ptr);
    return out;
  }

  // Fused dumps: the object tree is encoded ONCE into a writer
  // op-stream, then a single crossing builds the TOML text - no
  // per-value builder calls, no DOM, no second walk. The op-stream is
  // written straight into a retained wasm-heap scratch (grown on
  // demand, kept across calls): no per-call JS buffer allocation and
  // no copy across the boundary.
  //
  // The encoder state lives in per-instance closure variables, not in
  // per-call closures: the serialbench harness measures dump at 3
  // warmup + 1..10 iterations, so the first calls run in V8's
  // unoptimized tiers, where per-call closure creation, deep call
  // chains and per-char ASCII loops dominated the small/medium
  // generation timings. Keys are cached as encoded op records (they
  // repeat across array-of-tables rows), and strings of 12+ code units
  // take the native TextEncoder fast path.
  let encN = 0;
  let encBuf = null;
  let encDv = null;
  let encCap = 0;
  let encPtr = 0;
  let encExact = false;
  let encDepth = 0;
  let encLocal = false;
  let encBusy = false;
  let dumpPtr = 0;
  let dumpCap = 0;
  let dumpView = null;
  let dumpDv = null;
  let dumpHeapBuf = null;
  const encKeyCache = new Map();

  const I32_MIN = -2147483648, I32_MAX = 2147483647;
  const NULL_ERR = "null/undefined cannot round-trip through TOML (nan/inf parse to null in loads() and cannot re-enter)";
  const DEEP_ERR = "nesting too deep (> 512)";

  function encGrow(need) {
    let cap = encCap * 2;
    const want = encN + need;
    while (want > cap) cap *= 2;
    if (encLocal) {
      const nb = new Uint8Array(cap);
      nb.set(encBuf.subarray(0, encN));
      encBuf = nb;
      encDv = new DataView(nb.buffer);
      encCap = cap;
      return;
    }
    const ptr = mod._teptris_wasm_alloc(cap);
    if (ptr === 0) throw new Error("dump scratch allocation failed");
    const n = encN, old = encPtr;
    // malloc may have grown memory: read HEAPU8 fresh; old content
    // stays at `old` across growth (wasm offsets are stable)
    mod.HEAPU8.copyWithin(ptr, old, old + n);
    mod._teptris_wasm_free(old);
    dumpPtr = ptr;
    dumpCap = cap;
    const hb = mod.HEAPU8.buffer;
    dumpHeapBuf = hb;
    dumpView = new Uint8Array(hb, ptr, cap);
    dumpDv = new DataView(hb, ptr, cap);
    encPtr = ptr;
    encCap = cap;
    encBuf = dumpView;
    encDv = dumpDv;
  }

  function encByte(c) {
    if (encN >= encBuf.length) encGrow(1);
    encBuf[encN++] = c;
  }

  // W_KEY: op 1, u8 klen, UTF-8 key bytes. The whole record is cached
  // per key string (keys repeat across rows); a miss is encoded once.
  function encKey(k) {
    let rec = encKeyCache.get(k);
    if (rec === undefined) {
      const bytes = utf8enc.encode(k);
      rec = new Uint8Array(2 + bytes.length);
      rec[0] = 1;
      rec[1] = bytes.length; /* u8: same truncation as the inline path */
      rec.set(bytes, 2);
      if (bytes.length <= 64 && encKeyCache.size < 512) {
        encKeyCache.set(k, rec);
      }
    }
    const len = rec.length;
    if (encN + len > encBuf.length) encGrow(len);
    encBuf.set(rec, encN);
    encN += len;
  }

  // W_STRING / W_DATETIME_TEXT body: op, u32 byte length, UTF-8 bytes
  function encString(v) {
    // RFC 3339-SHAPED strings re-enter as datetimes. The literal rides
    // as raw TEXT (writer op 0x0F, engine 0.3.27) and the ENGINE
    // parses it at op decode - the JS regex field extraction is gone
    // from the hot path. Output stays byte-identical: the writer
    // emits canonical datetime text from the parsed fields. A
    // shape-valid, calendar-invalid literal (2026-02-30) errors
    // loudly instead of re-entering as invalid TOML.
    const c0 = v.charCodeAt(0);
    const op = (c0 >= 48 && c0 <= 57 && DATETIME_CHARS.test(v) &&
                RFC3339.test(v)) ? 15 : 2;
    const len = v.length;
    if (encN + 5 + len * 3 > encBuf.length) encGrow(5 + len * 3);
    const buf = encBuf;
    let n = encN;
    buf[n++] = op;
    let blen;
    if (len >= 12) {
      // native encoder: one call beats the per-char JS loop in the
      // unoptimized tiers (and handles non-ASCII in the same step);
      // short strings stay on the ASCII fast loop, which is faster in
      // the optimized tier than encodeInto's per-call view allocation
      blen = utf8enc.encodeInto(v, buf.subarray(n + 4)).written;
    } else {
      let ascii = true;
      for (let i = 0; i < len; i++) {
        const c = v.charCodeAt(i);
        if (c > 127) { ascii = false; break; }
        buf[n + 4 + i] = c;
      }
      if (ascii) blen = len;
      else blen = utf8enc.encodeInto(v, buf.subarray(n + 4)).written;
    }
    encDv.setUint32(n, blen, true);
    encN = n + 4 + blen;
  }

  // keyless numeric value: the integer op only for numbers the int64
  // op can carry EXACTLY (Number.isInteger alone is true for 1e21 and
  // for loads-rounded values past i64max, and setBigInt64 silently
  // WRAPS out-of-range values); -0.0 must keep its sign, so it goes
  // to the float path too. Under `exact` a Number is ALWAYS a float.
  function encNumber(v) {
    if (encN + 9 > encBuf.length) encGrow(9);
    const buf = encBuf, dv = encDv;
    let n = encN;
    if (!encExact && !Object.is(v, -0) && Number.isInteger(v) &&
        v >= -I64_BOUND && v < I64_BOUND) {
      buf[n++] = 3;
      if (v >= I32_MIN && v <= I32_MAX) {
        dv.setInt32(n, v, true);
        dv.setInt32(n + 4, v < 0 ? -1 : 0, true);
      } else {
        dv.setBigInt64(n, BigInt(v), true);
      }
    } else {
      buf[n++] = 4;
      dv.setFloat64(n, v, true);
    }
    encN = n + 8;
  }

  function encBigint(v) {
    // exact-tree integers reach the writer path; outside int64 the
    // writer would silently truncate
    if (v < I64_MIN_BIG || v > I64_MAX_BIG) {
      throw new Error(`bigint out of int64 range: ${v}`);
    }
    if (encN + 9 > encBuf.length) encGrow(9);
    encBuf[encN] = 3;
    encDv.setBigInt64(encN + 1, v, true);
    encN += 9;
  }

  // W_DATETIME record is value-only (the key op precedes it)
  function encDatetime(dt) {
    if (encN + 27 > encBuf.length) encGrow(27);
    const buf = encBuf, dv = encDv;
    let n = encN;
    buf[n++] = 7;
    buf[n++] = dt.kind;
    const y = dt.year;
    if (y >= I32_MIN && y <= I32_MAX) {
      dv.setInt32(n, y, true);
      dv.setInt32(n + 4, y < 0 ? -1 : 0, true);
    } else {
      dv.setBigInt64(n, BigInt(y), true);
    }
    n += 8;
    buf[n++] = dt.month;
    buf[n++] = dt.day;
    buf[n++] = dt.hour;
    buf[n++] = dt.minute;
    buf[n++] = dt.second;
    dv.setUint32(n, dt.nanosecond, true);
    n += 4;
    const off = dt.offset_seconds;
    if (off >= I32_MIN && off <= I32_MAX) {
      dv.setInt32(n, off, true);
      dv.setInt32(n + 4, off < 0 ? -1 : 0, true);
    } else {
      dv.setBigInt64(n, BigInt(off), true);
    }
    encN = n + 8;
  }

  function isAotElement(x) {
    return x !== null && typeof x === "object" &&
      !Array.isArray(x) && !(x instanceof Date);
  }

  function isScalarVal(v) {
    return v !== null && (typeof v !== "object" || v instanceof Date);
  }

  // array-element scalar (no key): number and boolean are handled by
  // the array loops before reaching here
  function encScalarNoKey(v, tv) {
    if (tv === "string") { encString(v); return; }
    if (tv === "bigint") { encBigint(v); return; }
    if (tv === "number") { encNumber(v); return; }
    if (tv === "boolean") { encByte(v ? 6 : 5); return; }
    if (v instanceof Date) { encDatetime(dateToDt(v)); return; }
    throw new Error(NULL_ERR);
  }

  // one inline array value (op 0x09 .. 0x0C)
  function encInlineArray(v) {
    encByte(9);
    const len = v.length;
    for (let i = 0; i < len; i++) {
      const el = v[i];
      const et = typeof el;
      if (et === "number") encNumber(el);
      else if (et === "boolean") encByte(el ? 6 : 5);
      else encArrayVal(el);
    }
    encByte(0x0C);
  }

  function encArrayVal(el) {
    const at = typeof el;
    if (at === "number") { encNumber(el); return; }
    if (at === "boolean") { encByte(el ? 6 : 5); return; }
    if (isScalarVal(el)) { encScalarNoKey(el, at); return; }
    if (Array.isArray(el)) {
      if (++encDepth > 512) throw new Error(DEEP_ERR);
      try {
        encByte(9);
        const len = el.length;
        for (let i = 0; i < len; i++) {
          const x = el[i];
          const xt = typeof x;
          if (xt === "number") encNumber(x);
          else if (xt === "boolean") encByte(x ? 6 : 5);
          else encArrayVal(x);
        }
        encByte(0x0C);
      } finally {
        encDepth--;
      }
      return;
    }
    if (el === null || el === undefined) throw new Error(NULL_ERR);
    encByte(0x0B);
    encMembers(el, true);
    encByte(0x0C);
  }

  // A TOML table's members: scalars emit immediately in key order,
  // then inline arrays, then tables / AoTs (canonical order the
  // writer enforces - no key may follow a section header). One
  // classification pass; container values and kinds are kept in
  // parallel arrays so nothing is re-read or re-tested.
  function encMembers(o, inline) {
    if (++encDepth > 512) throw new Error(DEEP_ERR);
    try {
      const keys = Object.keys(o);
      const nkeys = keys.length;
      let ckeys = null, cvals = null, ckinds = null, nc = 0;
      for (let i = 0; i < nkeys; i++) {
        const k = keys[i];
        const v = o[k];
        const tv = typeof v;
        if (tv === "string") {
          encKey(k);
          encString(v);
        } else if (tv === "number") {
          encKey(k);
          encNumber(v);
        } else if (tv === "boolean") {
          encKey(k);
          encByte(v ? 6 : 5);
        } else if (tv === "bigint") {
          encKey(k);
          encBigint(v);
        } else if (tv === "object" && v !== null && v instanceof Date) {
          encKey(k);
          encDatetime(dateToDt(v));
        } else {
          if (ckeys === null) { ckeys = []; cvals = []; ckinds = []; }
          ckeys[nc] = k;
          cvals[nc] = v;
          ckinds[nc] = (tv === "object" && Array.isArray(v))
            ? ((!inline && v.length > 0 && v.every(isAotElement)) ? 2 : 1)
            : 0;
          nc++;
        }
      }
      if (nc > 0) {
        if (!inline) {
          // Pass 1b (section context): inline arrays emit before any
          // table section opens (the engine writer is inside a section
          // once a header is written). Inline context keeps insertion
          // order: no section state.
          for (let i = 0; i < nc; i++) {
            if (ckinds[i] === 1) {
              encKey(ckeys[i]);
              encInlineArray(cvals[i]);
            }
          }
        }
        for (let i = 0; i < nc; i++) {
          const kind = ckinds[i];
          if (kind === 1) {
            if (inline) {
              encKey(ckeys[i]);
              encInlineArray(cvals[i]);
            }
            continue;
          }
          const k = ckeys[i], v = cvals[i];
          if (v === null || v === undefined) throw new Error(NULL_ERR);
          if (kind === 2) {
            // AoT: element bodies are EXPLICIT (each element opens
            // with the section op); nested tables promote to
            // [path.sub] sections
            encKey(k);
            encByte(0x0A);
            const len = v.length;
            for (let j = 0; j < len; j++) {
              encByte(8);
              encMembers(v[j], false);
              encByte(0x0C);
            }
            encByte(0x0C);
          } else {
            encKey(k);
            encByte(inline ? 0x0B : 0x08);
            encMembers(v, inline);
            encByte(0x0C);
          }
        }
      }
    } finally {
      encDepth--;
    }
  }

  function dump(obj, options) {
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
      throw new TypeError("dump expects a table object (TOML roots are tables)");
    }
    const opts = readOptions(options, "dump");
    const exact = opts.exact === true;

    // a getter with side effects can re-enter dump mid-encode: save
    // this call's state and encode the nested tree in a private buffer
    const sN = encN, sBuf = encBuf, sDv = encDv, sCap = encCap, sPtr = encPtr;
    const sExact = encExact, sDepth = encDepth, sLocal = encLocal, busy = encBusy;
    encBusy = true;
    try {
      if (!busy) {
        if (dumpCap === 0) {
          dumpCap = 4096;
          dumpPtr = mod._teptris_wasm_alloc(dumpCap);
        }
        const hb = mod.HEAPU8.buffer;
        if (dumpHeapBuf !== hb) {
          dumpHeapBuf = hb;
          dumpView = new Uint8Array(hb, dumpPtr, dumpCap);
          dumpDv = new DataView(hb, dumpPtr, dumpCap);
        }
        encBuf = dumpView;
        encDv = dumpDv;
        encCap = dumpCap;
        encPtr = dumpPtr;
        encLocal = false;
      } else {
        const lb = new Uint8Array(1024);
        encBuf = lb;
        encDv = new DataView(lb.buffer);
        encCap = 1024;
        encPtr = 0;
        encLocal = true;
      }
      encN = 0;
      encExact = exact;
      encDepth = 0;
      encMembers(obj, false);
      encByte(0);
      let ptr = encPtr;
      const n = encN;
      if (encLocal) {
        ptr = mod._teptris_wasm_alloc(n);
        mod.HEAPU8.set(encBuf.subarray(0, n), ptr);
      }
      const status = mod._teptris_wasm_dump_ops(ptr, n);
      if (encLocal) mod._teptris_wasm_free(ptr);
      if (status !== 0) {
        throw new Error(`dump failed (status ${status}): ${
          UTF8ToString(mod._teptris_wasm_last_error())}`);
      }
      return readOut(mod._teptris_wasm_toml());
    } finally {
      encN = sN; encBuf = sBuf; encDv = sDv; encCap = sCap; encPtr = sPtr;
      encExact = sExact; encDepth = sDepth; encLocal = sLocal; encBusy = busy;
    }
  }

  // Natural JSON (engine 0.3.0): real numbers, booleans, RFC 3339
  // datetime strings; non-finite floats become null. The string a
  // host can hand straight to JSON consumers.
  function dumpJson(obj) {
    const b = buildTree(obj);
    try {
      const st = mod._teptris_wasm_builder_finish_json_natural(b);
      if (st !== 0) {
        throw new Error(`dumpJson failed (status ${st})`);
      }
      return readOut(mod._teptris_wasm_toml());
    } finally {
      mod._teptris_wasm_builder_free(b);
    }
  }

  // native-doc API: the retained document. loadsDoc parses and HOLDS
  // the engine document in the module (a later loadsDoc replaces it -
  // single slot); dumpDoc emits it with the C emitter. The roundtrip
  // dumpDoc(loadsDoc(s)) runs at C speed, no JS objects materialized.
  // The handle also carries the engine tooling faces (0.3.40-0.3.42):
  // sourcemap()/span() (issue #250), get() (issue #259), the CST
  // mutators + emitPreserving() (issue #252) - all in the same single
  // slot.
  let docHeld = false;
  let docSeq = 0;

  // the engine status codes the JS layer names (teptris_status)
  const ERR_ARG = 6, ERR_STATE = 7;

  function docError(st, fallback) {
    const e = new Error(UTF8ToString(mod._teptris_wasm_last_error()) ||
      (fallback || `teptris error (status ${st})`));
    e.status = st;
    return e;
  }

  function readJsonOut() {
    const jptr = mod._teptris_wasm_json();
    const jlen = mod._teptris_wasm_json_len();
    const value = JSON.parse(
      utf8.decode(mod.HEAPU8.subarray(jptr, jptr + jlen)));
    mod._teptris_wasm_free(jptr);
    return value;
  }

  function loadsDoc(toml) {
    if (typeof toml !== "string") {
      throw new TypeError("loadsDoc expects a string");
    }
    const { ptr, len } = cstrLen(mod, toml);
    const st = mod._teptris_wasm_load_doc(ptr, len);
    freeCstr(mod, ptr);
    if (st !== 0) {
      docHeld = false;
      const e = new Error(
        `${UTF8ToString(mod._teptris_wasm_last_error())} (line ` +
        `${mod._teptris_wasm_last_error_line()}, column ` +
        `${mod._teptris_wasm_last_error_column()})`);
      e.line = mod._teptris_wasm_last_error_line();
      e.column = mod._teptris_wasm_last_error_column();
      e.span = [mod._teptris_wasm_last_error_start_offset(),
                mod._teptris_wasm_last_error_end_offset()];
      throw e;
    }
    docHeld = true;
    const id = ++docSeq;
    const live = () => {
      if (!docHeld || id !== docSeq) {
        throw new Error(
          "this document is no longer held - a later loadsDoc replaces " +
          "it (single slot)");
      }
    };

    // Source-map spans (issue #250): the byte-exact statement spans of
    // the document's source, in source order.
    function sourcemap() {
      live();
      const st = mod._teptris_wasm_doc_sourcemap();
      if (st !== 0) throw docError(st);
      return readJsonOut();
    }

    // The value at a TOML path in the natural shapes of loads() (engine
    // lookup, issue #259 / teptris-ts#86), or undefined when the path
    // does not resolve. A malformed path throws with .status. The
    // document carries no exact option: integer values are JS numbers.
    function get(path) {
      live();
      if (typeof path !== "string") {
        throw new TypeError("get expects a string key path");
      }
      const { ptr, len } = cstrLen(mod, path);
      const st = mod._teptris_wasm_doc_get(ptr, len);
      freeCstr(mod, ptr);
      if (st === ERR_STATE) return undefined;
      if (st !== 0) throw docError(st);
      return readJsonOut();
    }

    // The byte span of the statement that directly defines the node a
    // TOML path resolves to: a key/value statement's value bytes, or a
    // [table] / [[array-of-tables]] header. Array-indexed paths
    // (`items.0.sku`) resolve through the engine lookup; null when the
    // path does not resolve or the node has no statement of its own.
    function span(path) {
      live();
      if (typeof path !== "string") {
        throw new TypeError("span expects a string key path");
      }
      const { ptr, len } = cstrLen(mod, path);
      const st = mod._teptris_wasm_doc_span(ptr, len);
      freeCstr(mod, ptr);
      if (st === 0) return readJsonOut();
      if (st === ERR_STATE) return null;
      throw docError(st);
    }

    // ---- CST format-preserving edits (issue #252) --------------------
    // Every mutator takes a dotted key path (bare or quoted TOML key
    // components, from the document root; "" is the root table) and
    // leaves the document unchanged when the engine rejects the edit.
    // emitPreserving() writes the original bytes back for every
    // statement a mutator did not touch.
    function setValue(path, text) {
      live();
      if (typeof path !== "string" || typeof text !== "string") {
        throw new TypeError("setValue expects (path, text) strings");
      }
      const p = cstrLen(mod, path), t = cstrLen(mod, text);
      const st = mod._teptris_wasm_doc_set_value(p.ptr, p.len, t.ptr, t.len);
      freeCstr(mod, p.ptr);
      freeCstr(mod, t.ptr);
      if (st !== 0) throw docError(st);
    }

    function tableSet(path, key, text) {
      live();
      for (const v of [path, key, text]) {
        if (typeof v !== "string") {
          throw new TypeError("tableSet expects (path, key, text) strings");
        }
      }
      const p = cstrLen(mod, path), k = cstrLen(mod, key),
            t = cstrLen(mod, text);
      const st = mod._teptris_wasm_doc_table_set(
        p.ptr, p.len, k.ptr, k.len, t.ptr, t.len);
      freeCstr(mod, p.ptr);
      freeCstr(mod, k.ptr);
      freeCstr(mod, t.ptr);
      if (st !== 0) throw docError(st);
    }

    function tableRemove(path, key) {
      live();
      if (typeof path !== "string" || typeof key !== "string") {
        throw new TypeError("tableRemove expects (path, key) strings");
      }
      const p = cstrLen(mod, path), k = cstrLen(mod, key);
      const st = mod._teptris_wasm_doc_table_remove(p.ptr, p.len, k.ptr, k.len);
      freeCstr(mod, p.ptr);
      freeCstr(mod, k.ptr);
      if (st !== 0) throw docError(st);
    }

    function arrayAppend(path, text) {
      live();
      if (typeof path !== "string" || typeof text !== "string") {
        throw new TypeError("arrayAppend expects (path, text) strings");
      }
      const p = cstrLen(mod, path), t = cstrLen(mod, text);
      const st = mod._teptris_wasm_doc_array_append(p.ptr, p.len, t.ptr, t.len);
      freeCstr(mod, p.ptr);
      freeCstr(mod, t.ptr);
      if (st !== 0) throw docError(st);
    }

    function renameKey(path, key, newKey) {
      live();
      for (const v of [path, key, newKey]) {
        if (typeof v !== "string") {
          throw new TypeError("renameKey expects (path, key, newKey) strings");
        }
      }
      const p = cstrLen(mod, path), k = cstrLen(mod, key),
            n = cstrLen(mod, newKey);
      const st = mod._teptris_wasm_doc_rename_key(
        p.ptr, p.len, k.ptr, k.len, n.ptr, n.len);
      freeCstr(mod, p.ptr);
      freeCstr(mod, k.ptr);
      freeCstr(mod, n.ptr);
      if (st !== 0) throw docError(st);
    }

    function removeTable(path) {
      live();
      if (typeof path !== "string") {
        throw new TypeError("removeTable expects a string key path");
      }
      const p = cstrLen(mod, path);
      const st = mod._teptris_wasm_doc_remove_table(p.ptr, p.len);
      freeCstr(mod, p.ptr);
      if (st !== 0) throw docError(st);
    }

    function emitPreserving() {
      live();
      const st = mod._teptris_wasm_doc_emit_preserving();
      if (st !== 0) throw docError(st);
      return readOut(mod._teptris_wasm_toml());
    }

    return {
      toString() { return "[teptris doc]"; },
      sourcemap, span, get, setValue, tableSet, tableRemove, arrayAppend,
      renameKey, removeTable, emitPreserving,
    };
  }

  function dumpDoc(doc) {
    if (!docHeld || doc == null || typeof doc !== "object") {
      throw new Error("dumpDoc expects the document from loadsDoc " +
        "(a later loadsDoc replaces it - single slot)");
    }
    const st = mod._teptris_wasm_dump_doc();
    if (st !== 0) {
      throw new Error(UTF8ToString(mod._teptris_wasm_last_error()));
    }
    return readOut(mod._teptris_wasm_toml());
  }

  // Multi-error diagnostics (engine 0.3.40, issue #249): every error
  // the statement-recovery pass confirms, in source order - an empty
  // array for a valid document. loads()/loadsDoc() keep throwing the
  // first error (its line/column/span equal diagnostics[0]'s). Options
  // carry the engine parse flags (strictToml10 -> the strict TOML 1.0
  // grammar, teptris-ts#86).
  function validate(toml, options) {
    if (typeof toml !== "string") {
      throw new TypeError("validate expects a string");
    }
    const opts = readOptions(options, "validate");
    const strict = !!opts.strictToml10;
    const { ptr, len } = cstrLen(mod, toml);
    const st = mod._teptris_wasm_validate(ptr, len, strict ? 1 : 0);
    freeCstr(mod, ptr);
    if (st !== 0) throw docError(st);
    return readJsonOut();
  }

  function engineVersion() {
    return UTF8ToString(mod._teptris_version_string());
  }

  // ---- descriptor plans: compile once, materialize only planned keys

  function planError() {
    const e = new Error(UTF8ToString(mod._teptris_wasm_last_error()));
    e.line = mod._teptris_wasm_last_error_line();
    e.column = mod._teptris_wasm_last_error_column();
    e.span = [mod._teptris_wasm_last_error_start_offset(),
              mod._teptris_wasm_last_error_end_offset()];
    return e;
  }

  // rows: "name" (scalar) | { name, kind: "collection" | "raw" } |
  // { name, rows: [...] } (nested). Returns an opaque plan handle.
  function planBuild(rows) {
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new TypeError("planBuild expects a non-empty array of rows");
    }
    const flat = []; // { np, kind, sub }
    const first = [0];
    const namePtrs = [];
    const pending = []; // [flatSlot, children]
    for (const r of rows) {
      const name = typeof r === "string" ? r : r.name;
      let kind = 1; // scalar
      if (typeof r === "object" && Array.isArray(r.rows)) {
        kind = 3; // nested — sub patched after the child block
        const slot = flat.length;
        const np = mod._teptris_wasm_alloc(name.length + 1);
        stringToUTF8(name, np, name.length + 1);
        namePtrs.push(np);
        flat.push({ np, kind, sub: 0 });
        pending.push([slot, r.rows]);
      } else {
        if (typeof r === "object" && r.kind === "collection") kind = 2;
        else if (typeof r === "object" && r.kind === "raw") kind = 4;
        const np = mod._teptris_wasm_alloc(name.length + 1);
        stringToUTF8(name, np, name.length + 1);
        namePtrs.push(np);
        flat.push({ np, kind, sub: 0 });
      }
    }
    // parent rows first; sub-plans laid out after them (first[] grows
    // in plan order — the C layout contract). Each child block's plan
    // index is its own flattenInto call's ENTRY-time first.length - 1 —
    // NOT a post-recursion first.length - 1 read, which captures the
    // deepest descendant laid out during the recursion (issue #67: a
    // depth-2 parent then walked its table against the grandchild's
    // plan). SIBLING nested rows still patch from their own child
    // block's returned index, so they never capture the same slot.
    for (const [slot, children] of pending) {
      first.push(flat.length);
      flat[slot].sub = flattenInto(children, flat, first, namePtrs);
    }
    // the end sentinel for the last plan (first[] has plan_count+1
    // entries — its absence made every sub index point past the end)
    first.push(flat.length);
    const namesBuf = mod._teptris_wasm_alloc(4 * flat.length);
    const kindsBuf = mod._teptris_wasm_alloc(flat.length);
    const subsBuf = mod._teptris_wasm_alloc(4 * flat.length);
    const firstBuf = mod._teptris_wasm_alloc(4 * first.length);
    flat.forEach((f, i) => {
      mod._teptris_wasm_poke_u32(namesBuf, i, f.np);
      mod._teptris_wasm_poke_u8(kindsBuf, i, f.kind);
      mod._teptris_wasm_poke_u32(subsBuf, i, f.sub);
    });
    first.forEach((v, i) => mod._teptris_wasm_poke_u32(firstBuf, i, v));
    const plan = mod._teptris_wasm_plan_build(
      namesBuf, kindsBuf, subsBuf, flat.length, firstBuf, first.length);
    namePtrs.forEach((np) => mod._teptris_wasm_free(np));
    mod._teptris_wasm_free(namesBuf);
    mod._teptris_wasm_free(kindsBuf);
    mod._teptris_wasm_free(subsBuf);
    mod._teptris_wasm_free(firstBuf);
    if (!plan) {
      throw planError();
    }
    return plan;
  }

  // Depth-first plan layout — the rust/py entry-time contract: the
  // block's plan index is first.length - 1 AT ENTRY (the parent pushed
  // its first[] slot before the call), and a nested row's sub is that
  // child block's RETURNED index even when the recursion lays out
  // further plans below it. Returns this block's plan index.
  function flattenInto(rows, flat, first, namePtrs) {
    const idx = first.length - 1;
    const slots = []; // [flatSlot, children]
    for (const r of rows) {
      const name = typeof r === "string" ? r : r.name;
      let kind = 1;
      if (typeof r === "object" && Array.isArray(r.rows)) {
        kind = 3;
        const slot = flat.length;
        const np = mod._teptris_wasm_alloc(name.length + 1);
        stringToUTF8(name, np, name.length + 1);
        namePtrs.push(np);
        flat.push({ np, kind, sub: 0 });
        slots.push([slot, r.rows]);
      } else {
        if (typeof r === "object" && r.kind === "collection") kind = 2;
        else if (typeof r === "object" && r.kind === "raw") kind = 4;
        const np = mod._teptris_wasm_alloc(name.length + 1);
        stringToUTF8(name, np, name.length + 1);
        namePtrs.push(np);
        flat.push({ np, kind, sub: 0 });
      }
    }
    for (const [slot, children] of slots) {
      first.push(flat.length);
      flat[slot].sub = flattenInto(children, flat, first, namePtrs);
    }
    return idx;
  }

  function planWalk(plan, toml) {
    if (typeof toml !== "string") {
      throw new TypeError("planWalk expects a TOML string");
    }
    const { ptr: p, len: plen } = cstrLen(mod, toml);
    const st = mod._teptris_wasm_plan_walk(plan, p, plen);
    freeCstr(mod, p);
    if (st !== 0) {
      throw planError();
    }
    const jptr = mod._teptris_wasm_json();
    const value = JSON.parse(UTF8ToString(jptr));
    mod._teptris_wasm_free(jptr);
    return value;
  }

  function planFree(plan) {
    mod._teptris_wasm_plan_free(plan);
  }

  // Format-preserving edit: rewrite exactly the value bytes of one
  // key = value line; every other byte of the source survives.
  // Multiline strings and inline collections splice too
  // (parse-verified); the engine rejects an absent key or a malformed
  // span/replacement with a thrown Error.
  function edit(source, keyPath, replacement) {
    for (const v of [source, keyPath, replacement]) {
      if (typeof v !== "string") {
        throw new TypeError("edit expects three strings");
      }
    }
    const { ptr: sp, len: slen } = cstrLen(mod, source);
    const kp = cstr(mod, keyPath);
    const rp = cstr(mod, replacement);
    let out = null, error = null;
    const st = mod._teptris_wasm_edit(sp, slen, kp, rp);
    if (st === 0) {
      const optr = mod._teptris_wasm_json();
      const olen = mod._teptris_wasm_json_len();
      out = utf8.decode(mod.HEAPU8.subarray(optr, optr + olen));
      mod._teptris_wasm_free(optr);
    } else {
      error = {
        message: UTF8ToString(mod._teptris_wasm_last_error()),
        status: st,
      };
    }
    freeCstr(mod, sp);
    freeCstr(mod, kp);
    freeCstr(mod, rp);
    if (error) {
      const e = new Error(error.message);
      e.status = error.status;
      throw e;
    }
    return out;
  }

  // The schema surface: compile-once/validate-many over the engine's
  // JSON Schema 2020-12 practical subset. Compile failures carry the
  // engine's diag JSON (unsupported constructs are named, never
  // silently ignored); validation returns the engine's
  // {"path","schemaPath","message"} array (empty = valid), and a
  // document that does not parse throws with the engine status.
  class Schema {
    constructor(handle) {
      this._handle = handle;
    }

    validate(toml) {
      if (typeof toml !== "string") {
        throw new TypeError("validate expects a TOML string");
      }
      const { ptr, len } = cstrLen(mod, toml);
      const st = mod._teptris_wasm_schema_validate(this._handle, ptr, len);
      freeCstr(mod, ptr);
      if (st !== 0) {
        const e = new Error(
          UTF8ToString(mod._teptris_wasm_last_error()));
        e.status = st;
        throw e;
      }
      const jptr = mod._teptris_wasm_json();
      const jlen = mod._teptris_wasm_json_len();
      const violations = JSON.parse(
        utf8.decode(mod.HEAPU8.subarray(jptr, jptr + jlen)));
      mod._teptris_wasm_free(jptr);
      return violations;
    }

    isValid(toml) {
      try {
        return this.validate(toml).length === 0;
      } catch (e) {
        return false;
      }
    }

    free() {
      if (this._handle) {
        mod._teptris_wasm_schema_free(this._handle);
        this._handle = null;
      }
    }
  }

  function compileSchema(schemaJson) {
    if (typeof schemaJson !== "string") {
      throw new TypeError("compileSchema expects a JSON string");
    }
    const { ptr, len } = cstrLen(mod, schemaJson);
    const handle = mod._teptris_wasm_schema_compile(ptr, len);
    freeCstr(mod, ptr);
    if (!handle) {
      throw new Error(UTF8ToString(mod._teptris_wasm_schema_diag()));
    }
    return new Schema(handle);
  }

  return { loads, dump, dumpJson, planBuild, planWalk, planFree, loadsDoc, dumpDoc, engineVersion, edit, validate, compileSchema, Schema };
}

// The consumer entry: instantiate the engine once, get the API.
//   const teptris = await init();
//   teptris.loads("a = 1");
export async function init() {
  const mod = await createModule();
  return initApi(mod);
}

// The package-level engine-version accessor named by leptris-runtime.toml
// ([ts].engine_version_fn): consumers (and the registry smoke) call it
// straight off the package namespace. Same string as the API's
// engineVersion(); the engine is instantiated once and cached.
let engineVersionPromise = null;

export async function engineVersion() {
  engineVersionPromise ??= init().then((api) => api.engineVersion());
  return engineVersionPromise;
}

export default init;
