# Brief for leaf YP-3: Bench orchestrator: several yrs builds, interleaved, with machine load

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
Your branch: swarm/R-YP-3-a1 (see SETUP in your prompt)

## You own (may write; nothing else)
- apps/server/scripts/crdt-bench/run.ts

## Read first (and nothing more than the task needs)
- apps/server/scripts/crdt-bench/run.ts
- rust-server/docs/yrs-vs-yjs.md (Method)

## Acceptance (from your worktree root; run with bash; must exit 0)
```
pnpm --filter @typst-editor/server lint
```
(plus everything under "Done when" in the spec)

## Spec
# YP-3: Bench orchestrator compares several yrs builds, interleaved, and records machine load

Only `apps/server/scripts/crdt-bench/run.ts` changes. Read it and `rust-server/docs/yrs-vs-yjs.md` (Method).

1. `--yrs-bins name=path[,name=path…]` replaces `--bin` (keep `--bin <path>` as shorthand for
   `yrs=<path>`). Each name gets its own column; ratio columns are `yjs ÷ <name>` for each name.
   With two or more bins, also print a `<first> ÷ <last>` column (for example old ÷ new).
2. **Interleave:** for each scenario and each repetition r = 1..3, run yjs, then every yrs bin in the
   given order, before moving to r+1. Do this for typing, attack and load (load is still one process
   with runs=7 per runtime, run in the same interleaved order). Hold and idle stay as they are.
3. **Load:** record `os.loadavg()[0]` and `os.cpus().length` before each process. In the table,
   add a "machine load (1-min avg) min-max" line per section, and a warning line when the max is
   above the core count.
4. `--scenarios <comma list>`: run only these (attack slugs, or the words typing, load, hold, idle).
   The default is all.
5. Keep the raw-results JSON compatible: add fields only, rename nothing.

## Done when
`pnpm --filter @typst-editor/server lint` passes, and the same strict `tsc --noEmit` invocation as
CB-1 is clean on run.ts. A smoke run from apps/server passes:
`node --import tsx scripts/crdt-bench/run.ts --fix $TMPDIR/yp3-fix --scenarios typing,delete-splits-500k-ranges --yrs-bins a=<bin>,b=<bin>`,
with the same binary twice. Build it with `bash .swarm/cargo.sh build --release --example crdt_bench`;
the path is `rust-server/target/release/examples/crdt_bench`. The table must show columns a and b, an a ÷ b
ratio near 1, and the load line.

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
- `cargo.sh both` is build + test only, NOT clippy. CI runs `clippy --all-targets -- -D warnings`:
  run `bash .swarm/cargo.sh clippy --all-targets -- -D warnings` too before reporting done.
