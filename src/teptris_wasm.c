/* The wasm surface: one contained bridge over the zero-copy core.
 * Input bytes are copied INTO the wasm heap; the document's views live
 * inside the heap for the duration of the call; the JSON answer leaves
 * before the document is freed. The host never holds a heap pointer
 * past the call - the C buffer-lifetime contract stays internal. */
#include <emscripten/emscripten.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "teptris/schema.h"
#include "teptris/teptris.h"

static char *g_json;
static size_t g_json_len;

static char last_error[256];
static int last_error_line;
static int last_error_column;
static int last_error_start_offset;
static int last_error_end_offset;

static void set_last_error_from(const teptris_error *e)
{
    snprintf(last_error, sizeof last_error, "%s", e->message);
    last_error_line = (int)e->line;
    last_error_column = (int)e->column;
    last_error_start_offset = (int)e->start_offset;
    last_error_end_offset = (int)e->end_offset;
}

static int finish_load(teptris_document *doc, teptris_status st) {
    if (st != TEPTRIS_OK || doc == NULL) {
        if (doc != NULL) {
            /* read the error BEFORE the free - it points into the doc */
            const teptris_error *e = teptris_document_error(doc);
            set_last_error_from(e);
            teptris_document_free(doc);
        } else {
            snprintf(last_error, sizeof last_error, "parse failed");
            last_error_line = 0;
            last_error_column = 0;
            last_error_start_offset = 0;
            last_error_end_offset = 0;
        }
        return (int)st;
    }
    st = teptris_document_emit_json_natural(doc, &g_json, &g_json_len);
    teptris_document_free(doc);
    return (int)st;
}

/* Exact-mode loads (teptris-ts#87): hand back the engine's
 * self-describing flat typed buffer (teptris_document_flatten) instead
 * of natural JSON. The JS side decodes it with the int/float kinds and
 * the full int64 payload intact - the natural-JSON emit is lossy for
 * integers past 2^53 and carries no int/float distinction. */
static int finish_load_flat(teptris_document *doc, teptris_status st) {
    if (st != TEPTRIS_OK || doc == NULL) {
        if (doc != NULL) {
            const teptris_error *e = teptris_document_error(doc);
            set_last_error_from(e);
            teptris_document_free(doc);
        } else {
            snprintf(last_error, sizeof last_error, "parse failed");
            last_error_line = 0;
            last_error_column = 0;
            last_error_start_offset = 0;
            last_error_end_offset = 0;
        }
        return (int)st;
    }
    uint8_t *buf = NULL;
    size_t blen = 0;
    st = teptris_document_flatten(doc, &buf, &blen);
    teptris_document_free(doc);
    if (st != TEPTRIS_OK) {
        free(buf);
        snprintf(last_error, sizeof last_error, "%s",
                 teptris_status_string(st));
        last_error_line = 0;
        last_error_column = 0;
        last_error_start_offset = 0;
        last_error_end_offset = 0;
        return (int)st;
    }
    g_json = (char *)buf;
    g_json_len = blen;
    return 0;
}

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_load_exact(const char *data, size_t len, int flags) {
    teptris_document *doc = NULL;
    teptris_options opts;
    memset(&opts, 0, sizeof(opts));
    opts.flags = (uint32_t)flags;
    teptris_status st = teptris_parse(data, len, &opts, &doc);
    return finish_load_flat(doc, st);
}

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_load(const char *data, size_t len) {
    teptris_document *doc = NULL;
    teptris_status st = teptris_parse(data, len, NULL, &doc);
    return finish_load(doc, st);
}

/* load with teptris_options.flags (TEPTRIS_OPT_STRICT_TOML_1_0 = 1):
 * the strict TOML 1.0 grammar mode. */
EMSCRIPTEN_KEEPALIVE
int teptris_wasm_load_ex(const char *data, size_t len, int flags) {
    teptris_document *doc = NULL;
    teptris_options opts;
    memset(&opts, 0, sizeof(opts));
    opts.flags = (uint32_t)flags;
    teptris_status st = teptris_parse(data, len, &opts, &doc);
    return finish_load(doc, st);
}

EMSCRIPTEN_KEEPALIVE
const char *teptris_wasm_last_error(void) { return last_error; }

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_last_error_line(void) { return last_error_line; }

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_last_error_column(void) { return last_error_column; }

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_last_error_start_offset(void) { return last_error_start_offset; }

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_last_error_end_offset(void) { return last_error_end_offset; }

EMSCRIPTEN_KEEPALIVE
const char *teptris_wasm_json(void) { return g_json; }

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_json_len(void) { return (int)g_json_len; }

EMSCRIPTEN_KEEPALIVE
void teptris_wasm_free(void *p) { free(p); }

/* JS-side allocations MUST go through the same allocator as free()
 * above: force-exporting _malloc alongside ASAN's own malloc/free
 * splits the heap across two allocators and every free misreports. */
EMSCRIPTEN_KEEPALIVE
void *teptris_wasm_alloc(size_t n) { return malloc(n); }

/* ---- builder surface (the dump side) ----------------------------- *
 * 1:1 with teptris_builder_*: the JS wrapper drives the same stack
 * discipline (open/close, NULL key = array element) the C and Rust
 * bindings use, so the emitter stays the single formatting truth. */

EMSCRIPTEN_KEEPALIVE
void *teptris_wasm_builder_new(void) { return teptris_builder_new(); }

EMSCRIPTEN_KEEPALIVE
void teptris_wasm_builder_free(void *b) { teptris_builder_free(b); }

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_builder_put_string(void *b, const char *key,
                                    const char *val) {
    return teptris_builder_put_string(b, key, key ? strlen(key) : 0,
                                      val, strlen(val));
}

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_builder_put_integer(void *b, const char *key,
                                     int64_t v) {
    return teptris_builder_put_integer(b, key, key ? strlen(key) : 0, v);
}

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_builder_put_float(void *b, const char *key, double v) {
    return teptris_builder_put_float(b, key, key ? strlen(key) : 0, v);
}

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_builder_put_boolean(void *b, const char *key, int v) {
    return teptris_builder_put_boolean(b, key, key ? strlen(key) : 0,
                                       v != 0);
}

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_builder_put_datetime(void *b, const char *key, int kind,
                                      int32_t year, uint8_t month,
                                      uint8_t day, uint8_t hour,
                                      uint8_t minute, uint8_t second,
                                      uint32_t nanosecond,
                                      int32_t offset_seconds) {
    teptris_datetime dt = {year, month, day, hour, minute, second,
                           nanosecond, offset_seconds};
    return teptris_builder_put_datetime(
        b, key, key ? strlen(key) : 0, (teptris_kind)kind, &dt);
}

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_builder_open_table(void *b, const char *key) {
    return teptris_builder_open_table(b, key, key ? strlen(key) : 0);
}

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_builder_open_array(void *b, const char *key) {
    return teptris_builder_open_array(b, key, key ? strlen(key) : 0);
}

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_builder_close(void *b) {
    return teptris_builder_close(b);
}

/* finish -> emit into a global buffer (same accessor pattern as the
 * parse-side JSON): the dump path offers canonical TOML and the
 * host-facing natural JSON (engine 0.3.0). */
static char *g_toml;
static size_t g_toml_len;

/* native-doc API: the retained DOM. loads_doc parses and HOLDS the
 * engine document in a single slot (a later load replaces and frees
 * it); dump_doc emits it with the C emitter. The roundtrip
 * dumpDoc(loadsDoc(s)) runs at C speed - no JS objects materialized.
 * Single-threaded, single-slot by contract. */
static teptris_document *g_doc;
/* the doc's keys/values are VIEWS into its parse input - the input
 * buffer must live as long as the retained document */
static char *g_doc_input;
/* the CST is built lazily on the first mutator call (ensure_cst) */
static int g_cst_ready;

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_load_doc(const char *data, size_t len) {
    if (g_doc != NULL) {
        teptris_document_free(g_doc);
        g_doc = NULL;
    }
    g_cst_ready = 0;
    if (g_doc_input != NULL) {
        free(g_doc_input);
        g_doc_input = NULL;
    }
    /* copy the input FIRST: the doc's keys/values are views into it,
     * and the caller's buffer is transient */
    char *input = malloc(len);
    if (input == NULL) {
        snprintf(last_error, sizeof last_error, "alloc failed");
        return (int)TEPTRIS_ERR_ALLOC;
    }
    memcpy(input, data, len);
    teptris_document *doc = NULL;
    teptris_status st = teptris_parse(input, len, NULL, &doc);
    if (st != TEPTRIS_OK || doc == NULL) {
        free(input);
        if (doc != NULL) {
            const teptris_error *e = teptris_document_error(doc);
            set_last_error_from(e);
            teptris_document_free(doc);
        } else {
            snprintf(last_error, sizeof last_error, "parse failed");
            last_error_start_offset = 0;
            last_error_end_offset = 0;
        }
        return (int)st;
    }
    g_doc_input = input;
    g_doc = doc;
    return 0;
}

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_dump_doc(void) {
    if (g_doc == NULL) {
        snprintf(last_error, sizeof last_error,
                 "no retained document (loadsDoc first)");
        return (int)TEPTRIS_ERR_STATE;
    }
    char *buf = NULL;
    size_t len = 0;
    teptris_status st = teptris_document_emit(g_doc, &buf, &len);
    if (st != TEPTRIS_OK) {
        snprintf(last_error, sizeof last_error, "%s",
                 teptris_status_string(st));
        return (int)st;
    }
    /* no free(g_toml) here: the JS readOut() frees the pointer it
     * read (the builder_finish convention) - freeing it here too is a
     * double free */
    g_toml = buf;
    g_toml_len = len;
    return 0;
}

/* ---- source map, diagnostics, CST edits (engine 0.3.40-0.3.42) ----
 * teptris-ts#80 (source-map spans), #81 (multi-error diagnostics) and
 * #82 (format-preserving CST edits) over the retained document. The
 * JSON/string handbacks ride g_json / g_toml like the rest of the
 * surface. */

/* a growable string buffer for the JSON answers (the jbuf helper) */
typedef struct jbuf {
    char *p;
    size_t len, cap;
    int oom;
} jbuf;

static void jb_reserve(jbuf *b, size_t k)
{
    if (b->oom || b->len + k <= b->cap) {
        return;
    }
    size_t cap = b->cap ? b->cap : 256;
    while (cap < b->len + k) {
        cap *= 2;
    }
    char *np = realloc(b->p, cap);
    if (np == NULL) {
        b->oom = 1;
        return;
    }
    b->p = np;
    b->cap = cap;
}

static void jb_putn(jbuf *b, const char *s, size_t n)
{
    jb_reserve(b, n);
    if (b->oom) {
        return;
    }
    memcpy(b->p + b->len, s, n);
    b->len += n;
}

static void jb_puts(jbuf *b, const char *s) { jb_putn(b, s, strlen(s)); }

static void jb_num(jbuf *b, size_t v)
{
    char tmp[32];
    int n = snprintf(tmp, sizeof tmp, "%zu", v);
    if (n > 0) {
        jb_putn(b, tmp, (size_t)n);
    }
}

static void jb_int(jbuf *b, int v)
{
    char tmp[32];
    int n = snprintf(tmp, sizeof tmp, "%d", v);
    if (n > 0) {
        jb_putn(b, tmp, (size_t)n);
    }
}

/* a JSON string with the required escapes; NULL -> null */
static void jb_jstr(jbuf *b, const char *s, size_t n)
{
    if (s == NULL) {
        jb_puts(b, "null");
        return;
    }
    jb_putn(b, "\"", 1);
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)s[i];
        switch (c) {
        case '"': jb_puts(b, "\\\""); break;
        case '\\': jb_puts(b, "\\\\"); break;
        case '\b': jb_puts(b, "\\b"); break;
        case '\f': jb_puts(b, "\\f"); break;
        case '\n': jb_puts(b, "\\n"); break;
        case '\r': jb_puts(b, "\\r"); break;
        case '\t': jb_puts(b, "\\t"); break;
        default:
            if (c < 0x20) {
                char esc[8];
                snprintf(esc, sizeof esc, "\\u%04x", (unsigned)c);
                jb_puts(b, esc);
            } else {
                jb_putn(b, (const char *)&s[i], 1);
            }
        }
    }
    jb_putn(b, "\"", 1);
}

/* hand a jbuf to the JS side through the g_json channel */
static int jb_handback_json(jbuf *b)
{
    jb_putn(b, "\0", 1); /* NUL for any C-string reader; length excludes it */
    if (b->oom) {
        free(b->p);
        snprintf(last_error, sizeof last_error, "out of memory");
        return (int)TEPTRIS_ERR_ALLOC;
    }
    g_json = b->p;
    g_json_len = b->len - 1;
    return 0;
}

/* Doc#sourcemap (teptris-ts#80): the byte-exact statement spans of the
 * retained document's source as a JSON array, one object per statement
 * in source order. */
EMSCRIPTEN_KEEPALIVE
int teptris_wasm_doc_sourcemap(void)
{
    if (g_doc == NULL) {
        snprintf(last_error, sizeof last_error,
                 "no retained document (loadsDoc first)");
        return (int)TEPTRIS_ERR_STATE;
    }
    teptris_sourcemap *m = teptris_document_sourcemap(g_doc);
    if (m == NULL) {
        snprintf(last_error, sizeof last_error, "source map unavailable");
        return (int)TEPTRIS_ERR_STATE;
    }
    size_t n = teptris_sourcemap_count(m);
    jbuf b = {0};
    jb_puts(&b, "[");
    for (size_t i = 0; i < n; i++) {
        teptris_span_entry e;
        if (teptris_sourcemap_get(m, i, &e) != TEPTRIS_OK) {
            break;
        }
        if (i > 0) {
            jb_puts(&b, ",");
        }
        const char *kind = "comment";
        switch (e.kind) {
        case TEPTRIS_SPAN_KEYVALUE: kind = "keyvalue"; break;
        case TEPTRIS_SPAN_TABLE: kind = "table"; break;
        case TEPTRIS_SPAN_TABLE_ARRAY: kind = "tableArray"; break;
        case TEPTRIS_SPAN_COMMENT: kind = "comment"; break;
        }
        jb_puts(&b, "{\"kind\":\"");
        jb_puts(&b, kind);
        jb_puts(&b, "\",\"start\":");
        jb_num(&b, e.start_offset);
        jb_puts(&b, ",\"end\":");
        jb_num(&b, e.end_offset);
        jb_puts(&b, ",\"line\":");
        jb_num(&b, e.line);
        jb_puts(&b, ",\"column\":");
        jb_num(&b, e.column);
        jb_puts(&b, ",\"key\":");
        jb_jstr(&b, e.key, e.key == NULL ? 0 : e.key_len);
        jb_puts(&b, ",\"keyStart\":");
        jb_num(&b, e.key_start);
        jb_puts(&b, ",\"keyEnd\":");
        jb_num(&b, e.key_end);
        jb_puts(&b, ",\"valueStart\":");
        jb_num(&b, e.value_start);
        jb_puts(&b, ",\"valueEnd\":");
        jb_num(&b, e.value_end);
        jb_puts(&b, "}");
    }
    jb_puts(&b, "]");
    teptris_sourcemap_free(m);
    return jb_handback_json(&b);
}

/* Doc#span(path) (teptris-ts#80, #86): the byte span of the statement
 * that directly defines the node a TOML path addresses (engine lookup,
 * issue #259): the value bytes of a key/value statement, or the header
 * bytes of a [table] / [[array-of-tables]] statement. JSON
 * "[start,end]" on success; TEPTRIS_ERR_STATE when the path does not
 * resolve or the node has no statement of its own (the JS side maps it
 * to null); TEPTRIS_ERR_ARG on a malformed path. */
EMSCRIPTEN_KEEPALIVE
int teptris_wasm_doc_span(const char *path, size_t path_len)
{
    if (g_doc == NULL) {
        snprintf(last_error, sizeof last_error,
                 "no retained document (loadsDoc first)");
        return (int)TEPTRIS_ERR_STATE;
    }
    const teptris_node *node = NULL;
    teptris_status st = teptris_document_lookup(g_doc, path, path_len, &node);
    if (st != TEPTRIS_OK || node == NULL) {
        if (st == TEPTRIS_ERR_ALLOC) {
            snprintf(last_error, sizeof last_error, "out of memory");
        } else if (st == TEPTRIS_ERR_ARG) {
            snprintf(last_error, sizeof last_error,
                     "span: malformed key path");
        } else {
            snprintf(last_error, sizeof last_error, "span: path not found");
        }
        return (int)(st != TEPTRIS_OK ? st : TEPTRIS_ERR_STATE);
    }
    size_t start = 0, end = 0;
    st = teptris_document_node_span(g_doc, node, &start, &end);
    if (st != TEPTRIS_OK) {
        if (st == TEPTRIS_ERR_ALLOC) {
            snprintf(last_error, sizeof last_error, "out of memory");
        } else {
            snprintf(last_error, sizeof last_error,
                     "span: no statement defines the node");
        }
        return (int)st;
    }
    jbuf b = {0};
    jb_puts(&b, "[");
    jb_num(&b, start);
    jb_puts(&b, ",");
    jb_num(&b, end);
    jb_puts(&b, "]");
    return jb_handback_json(&b);
}

/* validate(toml, options) (teptris-ts#81, #86): the multi-error
 * recovery pass as a JSON array of {status, line, column, message,
 * span:[start,end]}, in source order. `flags` is the engine
 * teptris_options.flags bitmask (TEPTRIS_OPT_STRICT_TOML_1_0 = 1).
 * Returns 0 after handing the list back (even when it is non-empty);
 * nonzero only on an internal failure (out of memory). */
EMSCRIPTEN_KEEPALIVE
int teptris_wasm_validate(const char *data, size_t len, int flags)
{
    teptris_options opts;
    memset(&opts, 0, sizeof(opts));
    opts.flags = (uint32_t)flags;
    teptris_diagnostics *d = NULL;
    teptris_status st = teptris_parse_diagnostics(data, len, &opts, &d);
    (void)st;
    if (d == NULL) {
        snprintf(last_error, sizeof last_error, "out of memory");
        return (int)TEPTRIS_ERR_ALLOC;
    }
    size_t n = teptris_diagnostics_count(d);
    jbuf b = {0};
    jb_puts(&b, "[");
    for (size_t i = 0; i < n; i++) {
        const teptris_error *e = teptris_diagnostics_at(d, i);
        if (e == NULL) {
            break;
        }
        if (i > 0) {
            jb_puts(&b, ",");
        }
        jb_puts(&b, "{\"status\":");
        jb_int(&b, (int)e->status);
        jb_puts(&b, ",\"line\":");
        jb_num(&b, e->line);
        jb_puts(&b, ",\"column\":");
        jb_num(&b, e->column);
        jb_puts(&b, ",\"message\":");
        jb_jstr(&b, e->message, e->message == NULL ? 0 : strlen(e->message));
        jb_puts(&b, ",\"span\":[");
        jb_num(&b, e->start_offset);
        jb_puts(&b, ",");
        jb_num(&b, e->end_offset);
        jb_puts(&b, "]}");
    }
    jb_puts(&b, "]");
    teptris_diagnostics_free(d);
    return jb_handback_json(&b);
}

/* ---- path-addressed document tools (teptris-ts#86, engine 0.3.42) ---
 * The engine owns the TOML key-path grammar (teptris_document_lookup,
 * issue #259): bare / basic-quoted / literal-quoted key components and
 * 0-based decimal indices on arrays and arrays of tables, whitespace
 * ignored. The CST mutators (teptris-ts#82, engine issue #252) take
 * node pointers; this side resolves the path with the same engine
 * lookup. Errors keep the binding's status mapping: malformed path ->
 * TEPTRIS_ERR_ARG, unresolvable path -> TEPTRIS_ERR_STATE. */

/* The shared preamble: a retained document must exist and the path must
 * resolve to a node. Returns the node (or NULL with last_error set and
 * *out_status carrying the status). */
static const teptris_node *doc_cst_target(const char *op, const char *path,
                                          size_t path_len,
                                          teptris_status *out_status)
{
    *out_status = TEPTRIS_OK;
    if (g_doc == NULL) {
        snprintf(last_error, sizeof last_error,
                 "no retained document (loadsDoc first)");
        *out_status = TEPTRIS_ERR_STATE;
        return NULL;
    }
    const teptris_node *node = NULL;
    teptris_status st = teptris_document_lookup(g_doc, path, path_len, &node);
    if (st != TEPTRIS_OK || node == NULL) {
        if (st == TEPTRIS_ERR_STATE) {
            snprintf(last_error, sizeof last_error, "%s: path not found", op);
        } else if (st == TEPTRIS_ERR_ALLOC) {
            snprintf(last_error, sizeof last_error, "out of memory");
        } else {
            snprintf(last_error, sizeof last_error, "%s: malformed key path",
                     op);
        }
        *out_status = st != TEPTRIS_OK ? st : TEPTRIS_ERR_ARG;
        return NULL;
    }
    return node;
}

/* The engine's emit_dt spelling (the emitter's shared layer): the
 * RFC 3339 text the natural-JSON emit carries for a datetime node. */
static void jb_dt(jbuf *b, const teptris_datetime *dt, teptris_kind k)
{
    char tmp[64];
    size_t n = 0;
    if (k != TEPTRIS_TIME_LOCAL) {
        n += (size_t)snprintf(tmp + n, sizeof tmp - n, "%04d-%02u-%02u",
                              (int)dt->year, (unsigned)dt->month,
                              (unsigned)dt->day);
        if (k != TEPTRIS_DATE_LOCAL) {
            tmp[n++] = 'T';
        }
    }
    if (k != TEPTRIS_DATE_LOCAL) {
        n += (size_t)snprintf(tmp + n, sizeof tmp - n, "%02u:%02u:%02u",
                              (unsigned)dt->hour, (unsigned)dt->minute,
                              (unsigned)dt->second);
    }
    if (dt->nanosecond != 0 && k != TEPTRIS_DATE_LOCAL) {
        tmp[n++] = '.';
        unsigned v = dt->nanosecond;
        for (int i = 8; i >= 0; i--) {
            tmp[n + (size_t)i] = (char)('0' + v % 10);
            v /= 10;
        }
        n += 9;
        while (n > 0 && tmp[n - 1] == '0') {
            n--; /* trim trailing fraction zeros */
        }
    }
    if (k == TEPTRIS_DATETIME_OFFSET) {
        int32_t off = dt->offset_seconds;
        if (off == 0) {
            tmp[n++] = 'Z';
        } else {
            int32_t a = (off < 0) ? -off : off;
            tmp[n++] = (off < 0) ? '-' : '+';
            n += (size_t)snprintf(tmp + n, sizeof tmp - n, "%02u:%02u",
                                  (unsigned)(a / 3600),
                                  (unsigned)((a % 3600) / 60));
        }
    }
    jb_putn(b, tmp, n);
}

/* One DOM node as natural JSON - the shapes of loads(): real numbers,
 * booleans, RFC 3339 datetime strings, arrays and objects, non-finite
 * floats as null. Same JSON contract as the engine's natural-JSON
 * emit; returns 0 on success, 1 on an engine accessor failure. */
static int jb_nat_value(jbuf *b, const teptris_node *n)
{
    teptris_view v;
    int64_t iv;
    double fv;
    bool bv;
    teptris_datetime dt;
    switch (teptris_node_kind(n)) {
    case TEPTRIS_TABLE: {
        jb_puts(b, "{");
        size_t len = teptris_node_table_length(n);
        for (size_t i = 0; i < len; i++) {
            teptris_view k;
            const teptris_node *child = teptris_node_table_at(n, i, &k);
            if (child == NULL) {
                return 1;
            }
            if (i > 0) {
                jb_puts(b, ",");
            }
            jb_jstr(b, k.ptr, k.len);
            jb_puts(b, ":");
            if (jb_nat_value(b, child) != 0) {
                return 1;
            }
        }
        jb_puts(b, "}");
        return 0;
    }
    case TEPTRIS_ARRAY: {
        jb_puts(b, "[");
        size_t len = teptris_node_array_length(n);
        for (size_t i = 0; i < len; i++) {
            const teptris_node *child = teptris_node_array_at(n, i);
            if (child == NULL) {
                return 1;
            }
            if (i > 0) {
                jb_puts(b, ",");
            }
            if (jb_nat_value(b, child) != 0) {
                return 1;
            }
        }
        jb_puts(b, "]");
        return 0;
    }
    case TEPTRIS_STRING:
        if (teptris_node_string(n, &v) != TEPTRIS_OK) {
            return 1;
        }
        jb_jstr(b, v.ptr, v.len);
        return 0;
    case TEPTRIS_INTEGER:
        if (teptris_node_integer(n, &iv) != TEPTRIS_OK) {
            return 1;
        }
        {
            char tmp[32];
            int len = snprintf(tmp, sizeof tmp, "%lld", (long long)iv);
            if (len > 0 && (size_t)len < sizeof tmp) {
                jb_putn(b, tmp, (size_t)len);
            }
        }
        return 0;
    case TEPTRIS_FLOAT:
        if (teptris_node_float(n, &fv) != TEPTRIS_OK) {
            return 1;
        }
        if (isnan(fv) || isinf(fv)) {
            jb_puts(b, "null");
        } else {
            char tmp[40];
            int len = snprintf(tmp, sizeof tmp, "%.17g", fv);
            if (len > 0 && (size_t)len < sizeof tmp) {
                jb_putn(b, tmp, (size_t)len);
            }
        }
        return 0;
    case TEPTRIS_BOOLEAN:
        if (teptris_node_boolean(n, &bv) != TEPTRIS_OK) {
            return 1;
        }
        jb_puts(b, bv ? "true" : "false");
        return 0;
    case TEPTRIS_DATETIME_OFFSET:
    case TEPTRIS_DATETIME_LOCAL:
    case TEPTRIS_DATE_LOCAL:
    case TEPTRIS_TIME_LOCAL: {
        if (teptris_node_datetime(n, &dt) != TEPTRIS_OK) {
            return 1;
        }
        jb_puts(b, "\"");
        jb_dt(b, &dt, teptris_node_kind(n));
        jb_puts(b, "\"");
        return 0;
    }
    default:
        return 1;
    }
}

/* Doc#get(path) (teptris-ts#86): the value at a TOML path in natural
 * shapes - the same JSON views loads() yields (real numbers, booleans,
 * RFC 3339 datetime strings, arrays, objects; non-finite floats as
 * null). JSON on success through g_json; TEPTRIS_ERR_STATE when the
 * path does not resolve (the JS side returns undefined), TEPTRIS_ERR_ARG
 * on a malformed path. */
EMSCRIPTEN_KEEPALIVE
int teptris_wasm_doc_get(const char *path, size_t path_len)
{
    teptris_status st;
    const teptris_node *node = doc_cst_target("get", path, path_len, &st);
    if (node == NULL) {
        return (int)st;
    }
    jbuf b = {0};
    if (jb_nat_value(&b, node) != 0) {
        free(b.p);
        snprintf(last_error, sizeof last_error,
                 "get: value materialization failed");
        return (int)TEPTRIS_ERR_STATE;
    }
    return jb_handback_json(&b);
}

static int cst_status(const char *op, teptris_status st)
{
    if (st != TEPTRIS_OK) {
        snprintf(last_error, sizeof last_error, "%s: %s", op,
                 teptris_status_string(st));
    }
    return (int)st;
}

/* The CST must exist BEFORE the first mutation: the on-demand build in
 * teptris_document_emit_preserving links every source statement to
 * the DOM node it produced, and a statement whose node was already
 * detached (removed) or replaced cannot be linked afterwards — it
 * would stay verbatim. Build it lazily on the first mutator call (one
 * scan of the input; loadsDoc's parse path stays untouched). */
static int ensure_cst(const char *op)
{
    if (g_cst_ready) {
        return 0;
    }
    char *buf = NULL;
    size_t len = 0;
    teptris_status st = teptris_document_emit_preserving(g_doc, &buf, &len);
    free(buf);
    if (st != TEPTRIS_OK) {
        return cst_status(op, st);
    }
    g_cst_ready = 1;
    return 0;
}

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_doc_set_value(const char *path, size_t path_len,
                               const char *text, size_t text_len)
{
    teptris_status st;
    const teptris_node *node = doc_cst_target("setValue", path, path_len, &st);
    if (node == NULL) {
        return (int)st;
    }
    int rc = ensure_cst("setValue");
    if (rc != 0) {
        return rc;
    }
    st = teptris_node_set_value(g_doc, node, text, text_len);
    return cst_status("setValue", st);
}

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_doc_table_set(const char *path, size_t path_len,
                               const char *key, size_t key_len,
                               const char *text, size_t text_len)
{
    teptris_status st;
    const teptris_node *node = doc_cst_target("tableSet", path, path_len, &st);
    if (node == NULL) {
        return (int)st;
    }
    int rc = ensure_cst("tableSet");
    if (rc != 0) {
        return rc;
    }
    st = teptris_node_table_set_value(g_doc, node, key, key_len, text,
                                      text_len);
    return cst_status("tableSet", st);
}

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_doc_table_remove(const char *path, size_t path_len,
                                  const char *key, size_t key_len)
{
    teptris_status st;
    const teptris_node *node =
        doc_cst_target("tableRemove", path, path_len, &st);
    if (node == NULL) {
        return (int)st;
    }
    int rc = ensure_cst("tableRemove");
    if (rc != 0) {
        return rc;
    }
    st = teptris_node_table_remove(g_doc, node, key, key_len);
    return cst_status("tableRemove", st);
}

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_doc_array_append(const char *path, size_t path_len,
                                  const char *text, size_t text_len)
{
    teptris_status st;
    const teptris_node *node =
        doc_cst_target("arrayAppend", path, path_len, &st);
    if (node == NULL) {
        return (int)st;
    }
    int rc = ensure_cst("arrayAppend");
    if (rc != 0) {
        return rc;
    }
    st = teptris_node_array_append(g_doc, node, text, text_len);
    return cst_status("arrayAppend", st);
}

/* Doc#renameKey(tablePath, key, newKey) (teptris-ts#86, engine issue
 * #260): rename a key in the table the path resolves to, keeping the
 * value and the line's other bytes (canonical spelling of the new
 * name). `key`/`newKey` are decoded key names. */
EMSCRIPTEN_KEEPALIVE
int teptris_wasm_doc_rename_key(const char *path, size_t path_len,
                                const char *key, size_t key_len,
                                const char *new_key, size_t new_key_len)
{
    teptris_status st;
    const teptris_node *node =
        doc_cst_target("renameKey", path, path_len, &st);
    if (node == NULL) {
        return (int)st;
    }
    int rc = ensure_cst("renameKey");
    if (rc != 0) {
        return rc;
    }
    st = teptris_node_table_rename_key(g_doc, node, key, key_len,
                                       new_key, new_key_len);
    return cst_status("renameKey", st);
}

/* Doc#removeTable(path) (teptris-ts#86, engine issue #260): remove the
 * [table] or [[array-of-tables]] section the path resolves to, with
 * its whole subtree, format-preserving. */
EMSCRIPTEN_KEEPALIVE
int teptris_wasm_doc_remove_table(const char *path, size_t path_len)
{
    teptris_status st;
    const teptris_node *node =
        doc_cst_target("removeTable", path, path_len, &st);
    if (node == NULL) {
        return (int)st;
    }
    int rc = ensure_cst("removeTable");
    if (rc != 0) {
        return rc;
    }
    st = teptris_document_table_remove(g_doc, node);
    return cst_status("removeTable", st);
}

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_doc_emit_preserving(void)
{
    if (g_doc == NULL) {
        snprintf(last_error, sizeof last_error,
                 "no retained document (loadsDoc first)");
        return (int)TEPTRIS_ERR_STATE;
    }
    char *buf = NULL;
    size_t len = 0;
    teptris_status st = teptris_document_emit_preserving(g_doc, &buf, &len);
    if (st != TEPTRIS_OK) {
        return cst_status("emitPreserving", st);
    }
    g_toml = buf;
    g_toml_len = len;
    return 0;
}

/* fused dumps: the JS side encodes one op-stream (writer grammar),
 * this builds TOML in one crossing - no per-value builder calls, no
 * DOM */


EMSCRIPTEN_KEEPALIVE
int teptris_wasm_dump_ops(const uint8_t *ops, size_t len) {
    teptris_writer *w = teptris_writer_new();
    if (w == NULL) {
        snprintf(last_error, sizeof last_error, "writer alloc failed");
        return (int)TEPTRIS_ERR_ALLOC;
    }
    teptris_status st = teptris_writer_feed(w, ops, len);
    if (st == TEPTRIS_OK) {
        st = teptris_writer_finish(w, &g_toml, &g_toml_len);
    } else {
        teptris_writer_free(w);
        snprintf(last_error, sizeof last_error, "%s",
                 teptris_status_string(st));
        return (int)st;
    }
    teptris_writer_free(w);
    if (st != TEPTRIS_OK) {
        snprintf(last_error, sizeof last_error, "%s",
                 teptris_status_string(st));
    }
    return (int)st;
}

static int finish_with(void *b,
                       teptris_status (*emit)(const teptris_document *,
                                              char **, size_t *)) {
    teptris_document *doc = NULL;
    teptris_status st = teptris_builder_finish(b, &doc);
    if (st != TEPTRIS_OK) {
        return (int)st;
    }
    char *buf = NULL;
    size_t len = 0;
    st = emit(doc, &buf, &len);
    teptris_document_free(doc);
    if (st != TEPTRIS_OK) {
        return (int)st;
    }
    g_toml = buf;
    g_toml_len = len;
    return TEPTRIS_OK;
}

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_builder_finish(void *b) {
    return finish_with(b, teptris_document_emit);
}

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_builder_finish_json_natural(void *b) {
    return finish_with(b, teptris_document_emit_json_natural);
}

EMSCRIPTEN_KEEPALIVE
const char *teptris_wasm_toml(void) { return g_toml; }

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_toml_len(void) { return (int)g_toml_len; }

/* ------------------------------------------------ descriptor plans -- *
 * Plan an once, walk many documents: only the planned keys are
 * materialized (the engine plan API). The JS side flattens the plan
 * tree honoring plan p's contiguous range [first[p], first[p+1]) and
 * passes parallel arrays; materialization goes through the builder so
 * the emitter stays the single formatting truth, and RAW rows re-use
 * the plain node accessors. */

#include "teptris/plan.h"

EMSCRIPTEN_KEEPALIVE
void *teptris_wasm_plan_build(const char **names, const uint8_t *kinds,
                              const uint32_t *subs, uint32_t nrows,
                              const uint32_t *first, uint32_t nfirst) {
    if (nrows == 0 || nfirst < 2) {
        snprintf(last_error, sizeof last_error, "plan needs rows");
        return NULL;
    }
    teptris_plan_row *rows = malloc(nrows * sizeof *rows);
    if (rows == NULL) {
        return NULL;
    }
    for (uint32_t i = 0; i < nrows; i++) {
        rows[i].name = names[i];
        rows[i].kind = kinds[i];
        rows[i].sub = subs[i];
    }
    teptris_plan_spec spec;
    spec.abi_version = TEPTRIS_PLAN_ABI_VERSION;
    spec.plan_count = nfirst - 1;
    spec.plans = rows;
    spec.plan_first_row = first;
    teptris_status st;
    teptris_plan *p = teptris_plan_build(&spec, &st);
    free(rows);
    if (st != TEPTRIS_OK) {
        snprintf(last_error, sizeof last_error, "plan build failed (%s)",
                 teptris_status_string(st));
        return NULL;
    }
    return p;
}

EMSCRIPTEN_KEEPALIVE
void teptris_wasm_plan_free(teptris_plan *plan) { teptris_plan_free(plan); }

/* JS cannot write typed memory without heap views (which detach on
 * memory growth) — two trivial pokes keep plan-spec assembly on the
 * C side of the line. */
EMSCRIPTEN_KEEPALIVE
void teptris_wasm_poke_u32(uint32_t *p, uint32_t i, uint32_t v) {
    p[i] = v;
}

EMSCRIPTEN_KEEPALIVE
void teptris_wasm_poke_u8(uint8_t *p, uint32_t i, uint8_t v) {
    p[i] = v;
}

static int put_scalar_result(teptris_builder *b, const char *key,
                             const teptris_plan_result *res, uint32_t i) {
    teptris_datetime dt;
    switch (teptris_plan_result_value_kind_at(res, i)) {
    case TEPTRIS_STRING: {
        teptris_view v;
        if (teptris_plan_result_string_at(res, i, &v) != TEPTRIS_OK) {
            return 1;
        }
        return teptris_builder_put_string(b, key, strlen(key), v.ptr, v.len)
               != TEPTRIS_OK;
    }
    case TEPTRIS_INTEGER: {
        int64_t iv;
        if (teptris_plan_result_integer_at(res, i, &iv) != TEPTRIS_OK) {
            return 1;
        }
        return teptris_builder_put_integer(b, key, strlen(key), iv)
               != TEPTRIS_OK;
    }
    case TEPTRIS_FLOAT: {
        double dv;
        if (teptris_plan_result_float_at(res, i, &dv) != TEPTRIS_OK) {
            return 1;
        }
        return teptris_builder_put_float(b, key, strlen(key), dv) != TEPTRIS_OK;
    }
    case TEPTRIS_BOOLEAN: {
        bool bv;
        if (teptris_plan_result_boolean_at(res, i, &bv) != TEPTRIS_OK) {
            return 1;
        }
        return teptris_builder_put_boolean(b, key, strlen(key), bv)
               != TEPTRIS_OK;
    }
    case TEPTRIS_DATETIME_OFFSET:
    case TEPTRIS_DATETIME_LOCAL:
    case TEPTRIS_DATE_LOCAL:
    case TEPTRIS_TIME_LOCAL:
        if (teptris_plan_result_datetime_at(res, i, &dt) != TEPTRIS_OK) {
            return 1;
        }
        return teptris_builder_put_datetime(b, key, strlen(key),
                                            (teptris_kind)teptris_plan_result_value_kind_at(
                                                res, i),
                                            &dt)
               != TEPTRIS_OK;
    default:
        return 1;
    }
}

static int put_array_scalar_result(teptris_builder *b,
                                   const teptris_plan_result *res, uint32_t i,
                                   uint32_t j) {
    teptris_datetime dt;
    switch (teptris_plan_result_array_value_kind_at(res, i, j)) {
    case TEPTRIS_STRING: {
        teptris_view v;
        if (teptris_plan_result_array_string_at(res, i, j, &v) != TEPTRIS_OK) {
            return 1;
        }
        return teptris_builder_put_string(b, NULL, 0, v.ptr, v.len)
               != TEPTRIS_OK;
    }
    case TEPTRIS_INTEGER: {
        int64_t iv;
        if (teptris_plan_result_array_integer_at(res, i, j, &iv)
            != TEPTRIS_OK) {
            return 1;
        }
        return teptris_builder_put_integer(b, NULL, 0, iv) != TEPTRIS_OK;
    }
    case TEPTRIS_FLOAT: {
        double dv;
        if (teptris_plan_result_array_float_at(res, i, j, &dv) != TEPTRIS_OK) {
            return 1;
        }
        return teptris_builder_put_float(b, NULL, 0, dv) != TEPTRIS_OK;
    }
    case TEPTRIS_BOOLEAN: {
        bool bv;
        if (teptris_plan_result_array_boolean_at(res, i, j, &bv)
            != TEPTRIS_OK) {
            return 1;
        }
        return teptris_builder_put_boolean(b, NULL, 0, bv) != TEPTRIS_OK;
    }
    case TEPTRIS_DATETIME_OFFSET:
    case TEPTRIS_DATETIME_LOCAL:
    case TEPTRIS_DATE_LOCAL:
    case TEPTRIS_TIME_LOCAL:
        if (teptris_plan_result_array_datetime_at(res, i, j, &dt)
            != TEPTRIS_OK) {
            return 1;
        }
        return teptris_builder_put_datetime(b, NULL, 0,
                                            (teptris_kind)teptris_plan_result_array_value_kind_at(
                                                res, i, j),
                                            &dt)
               != TEPTRIS_OK;
    default:
        return 1;
    }
}

static int put_node(teptris_builder *b, const char *key, size_t klen,
                    const teptris_node *n);

static int put_node_array(teptris_builder *b, const char *key,
                          const teptris_node *n) {
    if (teptris_builder_open_array(b, key, key ? strlen(key) : 0)
        != TEPTRIS_OK) {
        snprintf(last_error, sizeof last_error,
                 "plan asm: open_array failed");
        return 1;
    }
    size_t n2 = teptris_node_array_length(n);
    for (size_t j = 0; j < n2; j++) {
            if (put_node(b, NULL, 0, teptris_node_array_at(n, j)) != 0) {
            snprintf(last_error, sizeof last_error,
                     "plan asm: array elem %zu put_node failed", (size_t)j);
            return 1;
        }
    }
    if (teptris_builder_close(b) != TEPTRIS_OK) {
        snprintf(last_error, sizeof last_error,
                 "plan asm: close array failed");
        return 1;
    }
    return 0;
}

static int put_node(teptris_builder *b, const char *key, size_t klen,
                    const teptris_node *n) {
    teptris_view v;
    int64_t iv;
    double dv;
    bool bv;
    teptris_datetime dt;
    switch (teptris_node_kind(n)) {
    case TEPTRIS_STRING:
        if (teptris_node_string(n, &v) != TEPTRIS_OK) {
            return 1;
        }
        return teptris_builder_put_string(b, key, klen, v.ptr, v.len)
               != TEPTRIS_OK;
    case TEPTRIS_INTEGER:
        if (teptris_node_integer(n, &iv) != TEPTRIS_OK) {
            return 1;
        }
        return teptris_builder_put_integer(b, key, klen, iv) != TEPTRIS_OK;
    case TEPTRIS_FLOAT:
        if (teptris_node_float(n, &dv) != TEPTRIS_OK) {
            return 1;
        }
        return teptris_builder_put_float(b, key, klen, dv) != TEPTRIS_OK;
    case TEPTRIS_BOOLEAN:
        if (teptris_node_boolean(n, &bv) != TEPTRIS_OK) {
            return 1;
        }
        return teptris_builder_put_boolean(b, key, klen, bv ? 1 : 0)
               != TEPTRIS_OK;
    case TEPTRIS_DATETIME_OFFSET:
    case TEPTRIS_DATETIME_LOCAL:
    case TEPTRIS_DATE_LOCAL:
    case TEPTRIS_TIME_LOCAL:
        if (teptris_node_datetime(n, &dt) != TEPTRIS_OK) {
            return 1;
        }
        return teptris_builder_put_datetime(b, key, klen,
                                            teptris_node_kind(n), &dt)
               != TEPTRIS_OK;
    case TEPTRIS_TABLE: {
        if (teptris_builder_open_table(b, key, klen) != TEPTRIS_OK) {
            snprintf(last_error, sizeof last_error,
                     "plan asm: open_table failed (klen %zu)", klen);
            return 1;
        }
        size_t n2 = teptris_node_table_length(n);
        for (size_t j = 0; j < n2; j++) {
            teptris_view child_key;
            const teptris_node *child =
                teptris_node_table_at(n, j, &child_key);
            if (child != NULL
                && put_node(b, child_key.ptr, child_key.len, child) != 0) {
                snprintf(last_error, sizeof last_error,
                         "plan asm: table child %zu put_node failed",
                         (size_t)j);
                return 1;
            }
        }
        if (teptris_builder_close(b) != TEPTRIS_OK) {
            snprintf(last_error, sizeof last_error,
                     "plan asm: close table failed");
            return 1;
        }
        return 0;
    }
    case TEPTRIS_ARRAY:
        return put_node_array(b, key, n);
    default:
        return 1;
    }
}

static int asm_table_rows(teptris_builder *b, const teptris_plan *p,
                          const teptris_plan_result *res, uint32_t plan_idx);

static int asm_table_rows(teptris_builder *b, const teptris_plan *p,
                          const teptris_plan_result *res, uint32_t plan_idx) {
    uint32_t n = teptris_plan_row_count(p, plan_idx);
    for (uint32_t i = 0; i < n; i++) {
        uint8_t kind = teptris_plan_result_kind_at(res, i);
        if (kind == 0 /* MISSING */) {
            continue;
        }
        const char *key = teptris_plan_row_name_at(p, plan_idx, i);
        switch (kind) {
        case 1 /* SCALAR */:
            if (put_scalar_result(b, key, res, i) != 0) {
                return 1;
            }
            break;
        case 2 /* ARRAY */: {
            uint32_t n2 = teptris_plan_result_array_len_at(res, i);
            uint32_t sub = teptris_plan_row_sub_at(p, plan_idx, i);
            if (teptris_builder_open_array(b, key, strlen(key)) != TEPTRIS_OK) {
                return 1;
            }
            for (uint32_t j = 0; j < n2; j++) {
                if (teptris_plan_result_array_kind_at(res, i, j) == 3 /* TABLE */) {
                    teptris_plan_result *entry =
                        teptris_plan_result_array_entry_at(res, i, j);
                    if (entry == NULL) {
                        return 1;
                    }
                    /* each AoT element is its own container (issue #67):
                     * the keyless open_table attaches the element to the
                     * array the same way put_node does for RAW rows —
                     * without it the entry's rows wrote straight into
                     * the array frame and the element's first keyed row
                     * became the element itself, collapsing the level */
                    if (teptris_builder_open_table(b, NULL, 0) != TEPTRIS_OK) {
                        return 1;
                    }
                    int rc = asm_table_rows(b, p, entry, sub);
                    int crc = rc == 0 ? teptris_builder_close(b) : TEPTRIS_OK;
                    teptris_plan_result_view_free(entry);
                    if (rc != 0 || crc != TEPTRIS_OK) {
                        return 1;
                    }
                } else if (put_array_scalar_result(b, res, i, j) != 0) {
                    return 1;
                }
            }
            if (teptris_builder_close(b) != TEPTRIS_OK) {
                return 1;
            }
            break;
        }
        case 3 /* TABLE */: {
            teptris_plan_result *sub = teptris_plan_result_row_view(res, i);
            if (sub == NULL) {
                return 1;
            }
            uint32_t sub_idx = teptris_plan_row_sub_at(p, plan_idx, i);
            if (teptris_builder_open_table(b, key, strlen(key))
                != TEPTRIS_OK) {
                return 1;
            }
            int rc = asm_table_rows(b, p, sub, sub_idx);
            teptris_plan_result_view_free(sub);
            if (rc != 0 || teptris_builder_close(b) != TEPTRIS_OK) {
                return 1;
            }
            break;
        }
        case 4 /* RAW */: {
            const teptris_node *raw = teptris_plan_result_raw_at(res, i);
            if (raw == NULL) {
                snprintf(last_error, sizeof last_error,
                         "plan asm: raw row %u has no node", (unsigned)i);
                return 1;
            }
            /* put_node sets its own specific message */
            if (put_node(b, key, strlen(key), raw) != 0) {
                return 1;
            }
            break;
            break;
        }
        default:
            snprintf(last_error, sizeof last_error,
                     "plan asm: row %u unexpected kind %d", (unsigned)i,
                     (int)kind);
            return 1;
        }
    }
    return 0;
}

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_plan_walk(void *plan, const char *data, size_t len) {
    teptris_document *doc = NULL;
    teptris_status st = teptris_parse(data, len, NULL, &doc);
    if (st != TEPTRIS_OK || doc == NULL) {
        if (doc != NULL) {
            const teptris_error *e = teptris_document_error(doc);
            set_last_error_from(e);
            teptris_document_free(doc);
        } else {
            snprintf(last_error, sizeof last_error, "parse failed");
            last_error_start_offset = 0;
            last_error_end_offset = 0;
        }
        return (int)st;
    }
    teptris_status wst;
    teptris_plan_result *res = teptris_plan_walk(
        (const teptris_plan *)plan, teptris_document_root(doc), &wst);
    if (wst != TEPTRIS_OK || res == NULL) {
        snprintf(last_error, sizeof last_error, "plan walk failed (%s)",
                 teptris_status_string(wst));
        teptris_document_free(doc);
        return (int)wst;
    }
    teptris_builder *b = teptris_builder_new();
    int rc = 0;
    if (b == NULL) {
        snprintf(last_error, sizeof last_error,
                 "plan materialize: out of memory");
        rc = TEPTRIS_ERR_STATE;
    } else if (asm_table_rows(b, (const teptris_plan *)plan, res, 0) != 0) {
        /* asm_table_rows set last_error with the failing row */
        rc = TEPTRIS_ERR_STATE;
    }
    if (rc == 0) {
        teptris_document *out = NULL;
        st = teptris_builder_finish(b, &out);
        teptris_builder_free(b);
        if (st != TEPTRIS_OK) {
            teptris_document_free(out);
            teptris_document_free(doc);
            teptris_plan_result_free(res);
            return (int)st;
        }
        char *buf = NULL;
        size_t blen = 0;
        st = teptris_document_emit_json_natural(out, &buf, &blen);
        teptris_document_free(out);
        if (st != TEPTRIS_OK) {
            teptris_document_free(doc);
            teptris_plan_result_free(res);
            return (int)st;
        }
        g_json = buf;
        g_json_len = blen;
    } else {
        teptris_builder_free(b);
    }
    teptris_plan_result_free(res);
    teptris_document_free(doc);
    return rc;
}

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_edit(const char *src, size_t len, const char *keypath,
                      const char *replacement)
{
    char *buf = NULL;
    size_t out_len = 0;
    teptris_status st = teptris_edit_scalar(src, len, keypath, replacement,
                                            &buf, &out_len);
    if (st != TEPTRIS_OK || buf == NULL) {
        snprintf(last_error, sizeof last_error, "edit failed (status %d)",
                 (int)st);
        last_error_line = 0;
        last_error_column = 0;
        return (int)st;
    }
    g_json = buf;
    g_json_len = out_len;
    return (int)TEPTRIS_OK;
}

/* ---- schema surface (teptris/schema.h) ----------------------------
 * Compile once, validate many: the handle crosses as an opaque
 * pointer like the builder; the validation answer rides the same
 * g_json channel as every other string handback. Compile failures put
 * the engine's diag JSON ("{"error": ...}") into last_error. */

EMSCRIPTEN_KEEPALIVE
void *teptris_wasm_schema_compile(const char *json, size_t len)
{
    teptris_schema *sch = NULL;
    char *diag = NULL;
    size_t diag_len = 0;
    teptris_status st =
        teptris_schema_compile(json, len, &sch, &diag, &diag_len);
    if (st != TEPTRIS_OK || sch == NULL) {
        snprintf(last_error, sizeof last_error, "%s",
                 diag != NULL ? diag : "invalid schema");
        last_error_line = 0;
        last_error_column = 0;
        teptris_diag_free(diag);
        if (sch != NULL) {
            teptris_schema_free(sch);
        }
        return NULL;
    }
    return sch;
}

EMSCRIPTEN_KEEPALIVE
const char *teptris_wasm_schema_diag(void) { return last_error; }

EMSCRIPTEN_KEEPALIVE
int teptris_wasm_schema_validate(void *sch, const char *toml, size_t len)
{
    char *buf = NULL;
    size_t out_len = 0;
    teptris_status st = teptris_schema_validate(sch, toml, len, &buf,
                                                &out_len);
    if (st != TEPTRIS_OK) {
        snprintf(last_error, sizeof last_error,
                 "validation failed (status %d)", (int)st);
        last_error_line = 0;
        last_error_column = 0;
        return (int)st;
    }
    g_json = buf;
    g_json_len = out_len;
    return (int)TEPTRIS_OK;
}

EMSCRIPTEN_KEEPALIVE
void teptris_wasm_schema_free(void *sch) { teptris_schema_free(sch); }
