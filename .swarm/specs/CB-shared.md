# CRDT benchmark: yrs 0.28.2 vs Yjs 13.6.29 (shared contract for CB-1, CB-2, CB-3)

**Purpose:** answer "is the Rust collaboration core faster, and does it have its own bad cases?"
Both runtimes apply the same bytes and answer the same questions. Nothing here touches either server.

## Fixture directory (written by CB-1's generator, read by both runners)
```
<FIX>/
  meta.json        {"structs": n, "chars": n, "textKey": "content", "generator": "...", "seed": n}
  base.bin         Y.encodeStateAsUpdate(doc) (v1) of a ~500k-struct document (fragmentedTo(500_000))
  typing.bin       framed list: the typing trace, one v1 update per keystroke, against base
  attacks/<slug>/  base.bin, prelude.bin (framed list), updates.bin (framed list),
                   meta.json {"name": "<scenario name as in measure-apply-cost.ts>", "builder": "<call>"}
```
**Framed list:** u32 little-endian count, then for each item a u32 LE byte length followed by the bytes.
**Text key:** `"content"`, as the server uses. **Text hash:** FNV-1a 64-bit over the UTF-8 bytes of
the doc's `content` text, printed as 16 lowercase hex digits. Both runners compute it the same way;
it proves both runtimes reached the same document.

## Runner CLI (identical for `node --expose-gc yjs.mjs …` and `crdt_bench …`)
Every invocation prints exactly ONE JSON line on stdout (nothing else on stdout) and exits 0, except
`hold`, which never exits on its own. Times are milliseconds as floats with at least µs precision
(Node: `performance.now()`; Rust: `Instant`).

- `typing <FIX>`: load base.bin into a fresh doc (untimed), then apply each typing update in order,
  timing each `applyUpdate` (Rust: `Update::decode_v1` + `apply_update` in one write transaction
  per update; decode is inside the timed region because Yjs's applyUpdate decodes too).
  → `{"runtime","mode":"typing","n":N,"per_update_ms":[...],"text_hash"}`
- `load <FIX> <runs>`: per run, in a fresh doc: time apply of base.bin (`load_ms`), then time
  `encodeStateVector` (`sv_ms`) and `encodeStateAsUpdate` against an empty state vector
  (`full_ms`). → `{"runtime","mode":"load","load_ms":[..],"sv_ms":[..],"full_ms":[..],
  "sv_bytes","full_bytes","text_hash"}`
- `attack <FIX>/attacks/<slug>`: load base.bin into a fresh doc, apply every prelude frame (timed
  separately as `prelude_ms`, a list), then time each update frame.
  → `{"runtime","mode":"attack","slug","frame_bytes":[..],"apply_ms":[..],"prelude_ms":[..],
  "text_hash"}`
- `hold <FIX|none>`: load base.bin (or nothing, for the baseline) into a doc, keep it alive, then
  measure heap: Node calls `global.gc()` twice and reports `process.memoryUsage().heapUsed`;
  Rust reports live bytes from a counting `#[global_allocator]` (wrapping `std::alloc::System`).
  Print `{"runtime","mode":"hold","ready":true,"heap_bytes"}`, flush, then sleep until killed.

`"runtime"` is `"yjs"` or `"yrs"`. Docs are created with default options on both sides (GC on).
