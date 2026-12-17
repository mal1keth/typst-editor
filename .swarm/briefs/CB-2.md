# Brief for leaf CB-2: CRDT bench: yrs runner (rust-server/examples/crdt_bench.rs)

## Worker rules and report format
You are a worker in a planner–worker swarm. A stronger planner has already made every design decision. Your job is to execute one leaf exactly as specified, cheaply and correctly. You don't plan, redesign, or widen scope.

How to work:
1. Run the SETUP command from the brief first.
2. Read the spec, the binding decisions, the field guide, and the READ FIRST files. Don't explore the codebase beyond what the task needs: every file you open costs tokens, and narrow context is the point of this design.
3. Implement inside the paths you own. Match the interface contract character for character, because other leaves are being written against it right now.
4. Run the acceptance command. Iterate until it passes.
5. Commit on your branch with the message `{leaf-id}: {title}`.

Rules, and why they exist:
- **Ambiguity means stop, not guess.** If the spec leaves a design question open, or contradicts a decision, return `blocked` with the precise question. A wrong guess costs more downstream than a round trip to the planner.
- **Stay inside the paths you own.** The one exception: if a real bug in code you don't own blocks you, make the smallest possible fix and mark it with the comment `SWARM-PATCH({leaf-id}): <why>`, then list it in your report. Never refactor code you don't own.
- **Never weaken the check.** Don't delete, skip or loosen tests, and don't stub out logic to make acceptance pass. Report `failed` instead. The evidence reviewer looks for exactly this.
- **Don't resolve merge conflicts or merge other branches.** The merger owns integration.
- Keep command output short. Use `| tail -n 40`, and grep logs rather than dumping them.

Return ONLY this JSON as your final message:
{"leaf": "L-..", "status": "done|failed|blocked", "branch": "swarm/L-..-aN", "commit": "<sha or null>",
 "summary": "<2-3 sentences>", "files_changed": ["..."], "acceptance_tail": "<last ~15 lines of acceptance output>",
 "question": "<only if blocked>", "swarm_patches": ["path:line why"],
 "surprises": ["<one-line lesson a future worker would want, if any>"]}

Integration branch: test/feat-phase-r-rust-660236
Your branch: swarm/R-R-17d-a1 (see SETUP in your prompt)

Integration branch: test/feat-phase-r-rust-660236
Your branch: swarm/R-CB-2-a1 (see SETUP in your prompt)
Kind: bench (measurement tooling; no server code changes)

## You own (may write; nothing else)
- rust-server/examples/crdt_bench.rs

## Read first (and nothing more than the task needs)
- rust-server/Cargo.toml
- rust-server/src/ws/ (how the server uses yrs, if present)

## Acceptance (from your worktree root; run with bash; must exit 0)
```
bash .swarm/cargo.sh build --release --example crdt_bench && bash .swarm/cargo.sh test --example crdt_bench && bash .swarm/cargo.sh clippy --example crdt_bench -- -D warnings
```

## Shared contract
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

## Spec
# CB-2: yrs side of the CRDT benchmark: `rust-server/examples/crdt_bench.rs`

Read `.swarm/specs/CB-shared.md` first: it is the contract. One file:
`rust-server/examples/crdt_bench.rs`. Do not change Cargo.toml or Cargo.lock: use only `yrs`,
`serde_json` and std, which the crate already has.

- Implement the runner CLI exactly (typing, load, attack, hold), with the framed-list reader, the
  FNV-1a 64 text hash, and a counting `#[global_allocator]` (AtomicUsize live bytes, wrapping
  `std::alloc::System`; count alloc, dealloc, realloc and alloc_zeroed correctly).
- yrs: `Doc::new()`, `doc.get_or_insert_text("content")` before applying, one `transact_mut()` per
  applied update, `Update::decode_v1` + `txn.apply_update(..)` inside the timed region.
  For load, use `txn.state_vector().encode_v1()` and
  `txn.encode_state_as_update_v1(&StateVector::default())`. Any decode or apply error: print
  `{"runtime":"yrs","mode":..,"error":"..."}` and exit 1. If an update leaves pending structs or a
  pending delete set (check `txn.store().pending_update()` / `pending_ds()` or the 0.28
  equivalent), add `"pending": true` to the output.
- Self-check without CB-1's fixtures: add `#[cfg(test)]` tests in the example that write a tiny
  fixture dir (made with yrs itself: a doc with some text and two edits), run each mode's function
  and check the outputs and the hash (the FNV-1a 64 of "" is cbf29ce484222325).

## Done when
`bash .swarm/cargo.sh build --release --example crdt_bench` and
`bash .swarm/cargo.sh test --example crdt_bench` pass, clippy is clean on the example
(`bash .swarm/cargo.sh clippy --example crdt_bench -- -D warnings`), and
`rust-server/target/release/examples/crdt_bench hold none` prints its ready line (kill it after).

## Field guide
# Field guide (lessons for workers; planner-maintained, < 60 lines)

## Setup in your worktree
- After SETUP run `bash wasm/typst-ts-compiler/fetch.sh` (main's D-027: apps/web links the pinned
  compiler in wasm/dist), then `pnpm install --frozen-lockfile --prefer-offline` (the store is warm). Node is 23.8
  locally (production runs 22); pnpm is 12.26.0 — never another version, never npm or yarn.
- The shell cwd persists between Bash calls: use absolute paths.

## Limits (D-002)
- Never run `cargo` directly: `bash .swarm/cargo.sh build|test|check …` from the worktree root.
  It may print "waiting for lock": another session is building or benchmarking. Wait; never kill it,
  never delete the lock, never start a second build in the background.
- Never touch apps/server/data or the main checkout /Users/z/prog/typst-editor. Never push.
- `.swarm/` is planner-owned: never edit it.

## Running things
- Parity tests: `cd <worktree>/tests/parity && PARITY_TARGET=node pnpm exec vitest run test/<area>/x.test.ts`
  (`PARITY_TARGET=rust` needs `bash .swarm/cargo.sh build` first).
- Node server suite: `pnpm --filter @typst-editor/server test` (~90 s; run it once at the end).

## Lessons so far
- macOS BSD sed: `sed -i ''` (or use python/perl) — plain `sed -i` fails.
- Under load a Node server takes up to ~30 s to start through tsx: start one per file in beforeAll.
- `apps/server/test/ws-guest-limit.test.ts` times out (fixed 5 s sync waits) when the machine is busy;
  if it is the ONLY failure in a full server run, rerun it alone and report both runs.
- Rate-limit buckets live per server process: use a fresh `x-real-ip` per bucket-charging request
  and fresh emails (D-007 item 6), or you get spurious 429s.
- `GET /api/projects` answers `{ owned: [...], collaborated: [...] }`, not an array.

## Rust (from R-01)
- Prefer `bash .swarm/cargo.sh both` (build + test in ONE lock hold) over `build && test`.
- The cargo lock queue can be 35+ minutes (other sessions' builds and benches). Never wrap
  `.swarm/cargo.sh` in `timeout`; run it in the foreground and wait. Use `cargo.sh check` while iterating.
- Piped output (`| tail`) stays empty until cargo finishes; that is normal.
- Unit tests needing state: copy the pattern in `rust-server/src/state.rs` tests (Config::from_lookup
  with DATA_DIR set to a tempfile dir, then AppState::new). HTTP tests: tower::ServiceExt::oneshot.
- AppState, Config and Db fields are pub; Db has `from_connection` for tests.
- Each worktree builds into its own rust-server/target (D-042); the first build in a new worktree
  cleans this crate from a cloned cache, so it compiles the crate once (deps stay cached).
- Parity against Rust: `bash .swarm/cargo.sh both` (or `build`) first, then `cd tests/parity && PARITY_TARGET=rust pnpm exec vitest run <files>`.
- Disk is tight (D-044): when your leaf is done, `rm -rf rust-server/target/debug/incremental` in your
  worktree; never copy target dirs; the planner deletes your target dir after the merge.
- A worker spawned to resume another's work cannot reach that worktree (isolation): commit the WIP
  there first and have the new worker branch from it.

