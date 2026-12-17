# Brief for leaf WS-SOCK: Socket tests for validation/ownership/cost and budgets (+ D-064 unit test)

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
Your branch: swarm/R-WS-SOCK-a1 (see SETUP in your prompt)
Kind: check

## You own (may write; nothing else)
- tests/parity/test/ws/validation.test.ts (new)
- tests/parity/test/ws/budget.test.ts (new)
- rust-server/src/ws/cost.rs (the #[cfg(test)] module only)

## Read first (and nothing more than the task needs)
- rust-server/docs/ws-port-plan.md §3.1-3.3, §5.2 WS-09 and WS-10 (their socket-test sentences), §8.1 WS-09/WS-10 (the parity rows)
- D-064, D-051, D-050
- rust-server/src/ws/{validate,cost,budget}.rs (behaviour under test; do not change non-test code)
- tests/parity/src/ws.ts; apps/server/scripts/crdt-bench/shapes.ts
- perf/phase-c's ws-cost.test.ts and ws-budget.test.ts (socket-level rows to translate)

## Acceptance (from your worktree root; run with bash; must exit 0)
```
bash .swarm/cargo.sh both && bash .swarm/cargo.sh clippy --all-targets -- -D warnings && cd tests/parity && PARITY_TARGET=rust PARITY_MAX_WORKERS=2 pnpm exec vitest run test/ws/validation.test.ts test/ws/budget.test.ts
```

## Spec
Translate Phase C's socket-level cost/validation and budget tests (ws-cost.test.ts, ws-budget.test.ts rows §8.1 maps to parity) into tests/parity/test/ws/validation.test.ts and budget.test.ts, Rust-only (Node v2 has none of these protections), using YJS_TEST_LIMITS (C8) for small limits. Must include: each refusal reason over a socket with its close code (D-051: reset at most once per 10 s per doc key, else 1013 to the sender); C-D033's reconnect diff on > 100k deleted ranges accepted; two tabs' whole-state frames with ownership on (D-050); claim eviction (8 per session, the evicted client still refused); inFrameDeleteSplits(50k) refused by bytes moved with nothing relayed; deleteSplits(500k) ACCEPTED and applied (D-064); the budget rows (session bucket 1013 then 1008, identity bucket, process shedding, kill cooldown, writers-only connect check). Also add, in cost.rs's #[cfg(test)] module only, the unit test D-064 requires (deleteSplits(500k) under every limit, bytes_moved within a small constant of the cut count). If a protection doesn't behave as the plan says, do NOT change non-test code: report it with the failing row (that is the point of these tests).

## Binding decisions (do not reinterpret)
## D-064: With the patched yrs, deleteSplits is cheap and must be ACCEPTED (corrects WS-09's brief)
WS-09's brief said `deleteSplits(500k)` must exceed its limit through the string term. That was wrong. With
D-047's patch, ascending cuts copy only the 1-char left side, so D-046.1's patched string term gives
bytes_moved ≈ 1,000,000 for 500k ranges. That is linear and about 3,000× under `max_bytes_moved`, matching
the measured 278 ms. The required tests:
- `deleteSplits(500k)` is under every limit, with bytes_moved within a small constant of the cut count;
  over a socket, it is accepted and applied within the deadline;
- `inFrameDeleteSplits(50k)` stays over the limit through the list term;
- an honest typing frame is far under every limit.

The D-046 "deleteSplits bound" is met by the patch and the patched string formula. The unpatched formula
(Σ (B − c)) is not used.


**D-051** The v2 refusal table of §3.5: reset to a new lineage at most once per 10 s per document key,
  otherwise 1013 for the sender. The reason texts are as written.

**D-050** Client-id ownership is enforced in v2 now: keyed by the raw sid, 8 claims per session, the
  oldest evicted.

## D-059: The WebSocket port is a translation, not a new design (owner's direction, 2026-12-17)
Each wave-B leaf **ports existing code, function by function**, and names its source by file and function:
- **Protocol and persistence (plan §1-2)** come from the Node server on main: `apps/server/src/ws/yjs-server.ts`,
  `yjs-route.ts`, `authorize.ts` and the functions they call. That covers the handshake, lineage, based restores,
  save acks, 1013/1008 limits, persistence and debounce timings, and close codes.
- **Protections (plan §3)** come from the Phase C code on the local branch `perf/phase-c` @ 5508129 (worktree
  `.claude/worktrees/perf-phase-c`), not only from its handover doc: `apps/server/src/ws/validate*`,
  `apply-cost.ts`, `apply-budget.ts`, `authorize.ts` (minter identity), the log redaction and the
  history-diff bounds. `delete-drops-doc` comes from `fix/delete-drops-doc` @ 70f304b.
- **Their tests are translated too**, into Rust unit tests or parity tests: `ws-cost.test.ts`,
  `ws-budget.test.ts`, `ws-reconnect.test.ts`, `apply-cost.test.ts` and the rest. They encode edge cases
  that the attack passes already found.
- **Redesigned, and only these:**
  - mechanisms that exist only in Node: worker_threads mirrors (replaced by D-048's process mirror), the
    integrate guard on Yjs internals, and the main-thread re-apply;
  - cost numbers that depend on Yjs internals, which are recalibrated for yrs.

  Where Rust's structure (actor threads) forces a difference, the observable behaviour stays identical,
  and the leaf says so. The plan's §8 lists every source to translate and every redesigned part.
This refines D-052. Phase C's estimator terms are translated wherever yrs exposes the inputs, through
D-053's `inspect` (extended if needed). A term is dropped only when it measures a Yjs internal that yrs
doesn't have, and the leaf says so.


## D-060: The translation map (plan §8) is accepted (2026-12-17)
- **Contract amendments C1-C8 (§8.3) are accepted.** Leaf **WS-01b** applies them to the merged WS-01 stubs
  before WS-03 and WS-04 start. C1 extends the yrs inspect patch with gc, origin, right_origin, right and
  root_start, in a second commit on `yrs-inspect.patch`. C8 adds the Rust-only `YJS_TEST_LIMITS` hook, which
  replaces Phase C's in-process seams; parity tests that set it run against Rust only.
- **Corrections K1-K8 (§8.4) are accepted.**
  - K1 amends D-052 again: yrs runs the same YATA loop and cleanup merges as Yjs, so Phase C's integration-steps
    and merge-moves terms are translated and estimated. Only the merge-back term drops (yrs has no merge-back).
  - K2: `kills_to_cooldown` is 2, as in Phase C.
  - K3: budget numbers are copied from Phase C, not re-derived; WS-13 checks that honest workloads fit them.
  - K4: new leaf **WS-15** ports Phase C's attack and honest builders into crdt-bench/shapes.ts, in wave B1.
  - K5: WS-12 also owns `rust-server/src/http/logging.rs` (the redaction).
  - K7: D-057's history-diff leaf includes jsdiff's 100 ms timeout.
  - K8: the scan reports in Phase C's order; a frame that breaks two rules is unpinned.
- **The v2 refusals stay as D-051 says.** Phase C's sender-only close for over-count frames depends on v3's
  4003 handling, so it is not translated. **No forced reset after a kill (R2):** with the lockstep mirror, main
  never applies a killed frame.
- WS-07 translates Phase C's five random-typing seed tests into parity reconnect tests. If a seed fails on Node
  v2, the leaf reports blocked.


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
- `apps/server` WS tests (test-hooks, ws-review, ws-reconnect) take ~160 s: run them in the background or with a long timeout.
- Parity WS client: `tests/parity/src/ws.ts` (connect/next/count/syncDoc/updateFrame...) and `web-client.ts` (real web client under Node; restart keeps port + data dir). connect() returns synchronously; a refused upgrade resolves `closed` as {code: 1006, reason: "HTTP <status>"}.
- `WsConn.next({after})` indexes the whole messages array (not per type): pass `after: conn.messages.length`. Presence is project-wide: build a fresh project per test.
- tests/parity/test/ws/reconnect.test.ts takes ~3 min on Node; run WS parity files in the background.
- cargo.sh output is buffered and long: redirect to a log file and grep it; run in the background if it may exceed ~2 min.
- ws/persist.rs `run()` already calls thumbnails.notify_project_changed after a write: callers (the doc actor) must not notify again.
- yrs gotchas: get_or_insert_text() while a read txn is open on the same doc deadlocks (take the TextRef first); Update::state_vector() only covers clients starting at clock 0 (use state_vector_lower() for starts).
- Check for leftover workers with `pgrep -f '[c]ollab-worker'` (the bracket keeps it from matching shells whose command text contains the word).
