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

## Attack scenarios (planner, confirmed by the perf session)
Headline: "merge pairs, one fresh frame of 150k items" `mergePairs(150_000)` (the ~1.45 MB fresh frame;
builder emits ~1.33 MB) and "merge groups 75k + tail 150k, then one delete range"
`oneRangeMerges(75_000, 150_000)` (small delete after setup frames). Context:
"wide delete: one range over 3M unmergeable items" `wideDelete(3_000_000)`,
"merge-back of split pieces, m=150k" `mergeBack(150_000)`, "in-frame delete splits N=50k (one frame)"
`inFrameDeleteSplits(50_000)`, "delete splits 500k ranges" `deleteSplits(500_000)`,
"wide delete: one range over 500k unmergeable items" `wideDelete(500_000)`.
