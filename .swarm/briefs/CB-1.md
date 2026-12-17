# Brief for leaf CB-1: CRDT bench: Yjs side (shapes, fixtures, Yjs runner, orchestrator)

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
Your branch: swarm/R-CB-1-a1 (see SETUP in your prompt)
Kind: bench (measurement tooling; no server code changes)

## You own (may write; nothing else)
- apps/server/scripts/crdt-bench/

## Read first (and nothing more than the task needs)
- perf/phase-c:apps/server/scripts/measure-apply-cost.ts (via git show)
- bench/lib/server.mjs (how the Node server is started)
- apps/server/package.json

## Acceptance (from your worktree root; run with bash; must exit 0)
```
cd apps/server && node --import tsx scripts/crdt-bench/run.ts --fix $TMPDIR/crdt-bench-cb1 --timeout 120 && pnpm --filter @typst-editor/server lint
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
# CB-1: Yjs side of the CRDT benchmark: shapes, fixtures, Yjs runner, orchestrator

Read `.swarm/specs/CB-shared.md` first: it is the contract. Everything goes under
`apps/server/scripts/crdt-bench/`.

1. `shapes.ts`: copy from `git show perf/phase-c:apps/server/scripts/measure-apply-cost.ts` (a
   local branch, commit 4e095f6) ONLY what the scenarios below need, unchanged: the v1 encoder
   helpers, `rng`, `prose`, `serverDoc`, `tabOf`, `captured`, `fragment`, `fragmentedBase`,
   `fragmentedTo`, and the attack builders named in your dispatch prompt with their helpers. Begin the file with
   a comment naming the source path and commit. Keep TEXT_KEY = "content" and SERVER_CLIENT.
2. `fixtures.ts` (run with `node --import tsx`; arg: output dir, `--force` to regenerate):
   - base: `fragmentedTo(500_000)`; record its actual struct count in meta.json.
   - typing trace, seed 42: `tab = tabOf(base, 4242)`, cursor at a random position. 5,000
     keystrokes: 85% insert one char of `prose` at the cursor (cursor+1), 10% backspace
     (delete cursor-1 if cursor>0), 5% move the cursor to a random position (no update). Each
     keystroke is one transaction; capture its update with `captured`.
   - one `attacks/<slug>/` per attack scenario named in the dispatch prompt: base, prelude and
     updates exactly as its builder returns them. slug = kebab-case of the name.
3. `yjs.mjs`: plain ESM JavaScript (NOT TypeScript, so that no tsx loader is in memory), the Yjs
   runner implementing the CLI exactly. `import * as Y from "yjs"` resolves from apps/server.
4. `run.ts` (orchestrator, run with `node --import tsx` from apps/server):
   args `--fix <dir>` (default `$TMPDIR/crdt-bench`), `--bin <crdt_bench path>`
   (default `../../rust-server/target/release/examples/crdt_bench`), `--server-bin <rust server>`
   (default `../../rust-server/target/release/typst-editor-server`), `--timeout <s>` (default 180),
   `--out <file.json>`. Generates fixtures if missing. Then, for each runtime:
   - typing: 3 fresh processes; keep each run's per-update list.
   - load: 1 process with runs=7.
   - attack: 3 fresh processes per scenario.
   - every process is spawned as `/usr/bin/time -l <cmd>`; parse "maximum resident set size"
     (bytes on macOS) from stderr as `peak_rss_bytes`. A process that exceeds the timeout is
     killed (SIGKILL) and recorded as `{"killed_after_s": t}` instead of results.
   - memory: `hold <FIX>` and `hold none`: wait for the ready line, sleep 1 s, read
     `ps -o rss= -p <pid>` (KiB), kill. Record rss and heap_bytes.
   - idle servers: start the Node server (`node --import tsx src/index.ts` in apps/server) and
     the Rust server binary, each with a fresh temp DATA_DIR and TEMPLATES_DIR, PORT (free port),
     JWT_SECRET (random), TYPST_BIN=/usr/bin/false, NODE_ENV unset. Wait for
     `GET /api/health` → 200, sleep 2 s, read rss with ps, kill, delete the temp dirs.
   - check: for each scenario the yjs and yrs `text_hash` must be equal; record mismatches.
   Writes all raw results to `--out` and prints a markdown table to stdout:
   typing p50 / p99 / max per update in µs and total ms (from the run with the median total),
   load / SV / full-update ms (median of 7) and bytes, each attack's frame size and apply ms
   (median of 3, per frame) plus peak RSS, hold RSS / heap MiB for doc and baseline,
   idle-server RSS, and a yjs/yrs ratio column. It runs the yrs side only if `--bin` exists.
5. Type-check: these files are outside apps/server's tsconfig; make `pnpm --filter
   @typst-editor/server lint` pass on them and run `pnpm exec tsc --noEmit --module esnext
   --moduleResolution bundler --target es2022 --strict --skipLibCheck <the .ts files>` clean.

## Done when
`node --import tsx scripts/crdt-bench/run.ts --fix $TMPDIR/crdt-bench-cb1 --timeout 120` (from
apps/server) generates the fixtures and prints the table with the Yjs column filled (the yrs
column may be empty: CB-2 builds in parallel), lint passes, and the tsc command is clean.
Report the table and the generated frame sizes in acceptance_tail.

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

