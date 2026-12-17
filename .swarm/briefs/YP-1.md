# Brief for leaf YP-1: Root cause of yrs's slow deleteSplits(500k) (analysis)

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
Your branch: swarm/R-YP-1-a1 (see SETUP in your prompt)
Kind: impl

## You own (may write; nothing else)
- rust-server/docs/yrs-deletesplits.md (new)
- scratch files under $TMPDIR (never committed)

## Read first (and nothing more than the task needs)
- rust-server/docs/yrs-vs-yjs.md (the benchmark and its method)
- apps/server/scripts/crdt-bench/shapes.ts (deleteSplits, inFrameDeleteSplits), fixtures.ts (fixture layout)
- the yrs 0.28.2 functions on the hot stack; Yjs's DeleteSet.js readAndApplyDeleteSet and Item.js splitItem

## Acceptance (from your worktree root; run with bash; must exit 0)
```
test -s rust-server/docs/yrs-deletesplits.md
```

## Spec
# YP-1: Root cause of yrs's slow `deleteSplits(500k)` (analysis only, no code changes)

**Context:** `rust-server/docs/yrs-vs-yjs.md`. One 1.99 MB update holding 500k delete ranges
(`deleteSplits(500_000)` in `apps/server/scripts/crdt-bench/shapes.ts`) takes 12.9 s in yrs 0.28.2 and
1.2 s in Yjs 13.6.29. The base doc is a single 1M-char item by the server client, and range i deletes
clock 2i+1, length 1, so every range splits a block. One unverified guess: each split is an O(n)
`Vec` insert into the client's block list (O(n²) overall). Confirm or refute it with evidence; don't
assume.

yrs source: `~/.cargo/registry/src/index.crates.io-*/yrs-0.28.2/` (upstream y-crdt commit
1c77e8b456828535ed7e71284cd43a14c5d9c237, path `yrs`). Yjs source: `node_modules/.pnpm/yjs@13.6.29/`.

## Do
1. **Scaling.** Measure apply time in both runtimes for deleteSplits(n) at n = 25k, 50k, 100k, 200k
   and 500k, using the existing runners (`crdt_bench attack <dir>` and
   `node --expose-gc apps/server/scripts/crdt-bench/yjs.mjs attack <dir>`) on attack dirs you generate
   with a scratch script in $TMPDIR that imports `shapes.ts` and writes the CB-shared fixture layout
   (base.bin, prelude.bin, updates.bin). Report the exponent: the slope of log(time) against log(n).
   Do the same for `inFrameDeleteSplits(n)` at 25k, 50k and 100k, since it may share the path.
2. **Profile.** Build the yrs runner with symbols:
   `CARGO_PROFILE_RELEASE_DEBUG=line-tables-only bash .swarm/cargo.sh build --release --example crdt_bench`.
   Run the 500k attack and, while it runs, take `sample <pid> 8 -file <out>` (macOS built-in; no
   installs). Report the heaviest stacks with their sample share.
3. **Code path.** Read the yrs functions on the hot stack (file:line in 0.28.2) and explain the
   complexity: which loop or which data-structure operation is O(n) per range. Contrast it with
   Yjs's `readAndApplyDeleteSet` / `splitItem` path and say why Yjs is linear on this shape.
4. **Fix design.** Propose the smallest algorithmic patch to yrs that makes this shape linear (or
   n log n) without changing semantics or the encoding. Give a pseudo-diff naming the functions,
   an estimate of the lines changed, the invariants it must keep (block order, merge/squash at
   commit, the transaction's delete set, the GC), and which yrs tests cover that code. Name
   alternatives you rejected and why.
5. **Cost driver.** Say which count drives the cost: delete ranges, blocks split, blocks in the
   client's list, or a product of these. Fit the constant from step 1, so a pre-apply bound can be
   set (for example "cost ≈ k · ranges · blocks touched"). Note whether the count can be computed
   from the update bytes plus the current doc state before applying, and how cheaply.

## Deliverable
`rust-server/docs/yrs-deletesplits.md`: findings 1-5 with numbers, the profile excerpt (at most 40
lines), and the code citations. Keep it under 200 lines. Commit only that file.

## Done when
The file exists, every claim is backed by a measurement or a code citation, and the scaling table
covers both runtimes.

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

