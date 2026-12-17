# Brief for leaf WS-13b: Apply D-068: deadline, limits, memory default, v2 budget charging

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
Your branch: swarm/R-WS-13b-a1 (see SETUP in your prompt)
Kind: fix

## You own (may write; nothing else)
- rust-server/src/ws/limits.rs
- rust-server/src/config.rs (the YJS_MEMORY_BUDGET_MB default only)
- rust-server/src/ws/frames.rs and rust-server/src/ws/doc/*.rs (the budget-charging step only)
- rust-server/src/ws/budget.rs (only if charging needs a new helper; public API stays)
- rust-server/docs/ws-limits.md (record D-068's values and why)
- tests/parity/test/ws/budget.test.ts (new rows for D-068.3)

## Read first (and nothing more than the task needs)
- D-068 (binding), D-062, D-066, D-051 in .swarm/DESIGN.md
- rust-server/docs/ws-limits.md (WS-13's measurements)
- rust-server/src/ws/{frames.rs,doc/,budget.rs,limits.rs}
- perf/phase-c's apply-budget.ts AB:42-43 (process budget semantics)

## Acceptance (from your worktree root; run with bash; must exit 0)
```
bash .swarm/cargo.sh both && bash .swarm/cargo.sh clippy --all-targets -- -D warnings && cd tests/parity && PARITY_TARGET=rust PARITY_MAX_WORKERS=2 pnpm exec vitest run test/ws/
```

## Spec
Apply D-068 exactly:
1. limits.rs: apply deadline 2,000 ms; max_bytes_moved 25,000,000,000; max_merge_moves 600,000,000 (keep WS-13's other values). Update the `defaults_are_the_sources_numbers`-style test to cite D-068.
2. config.rs: YJS_MEMORY_BUDGET_MB default 1536 (update its default test).
3. v2 budget charging (frames.rs / the actor's charge step): the session and identity budgets are charged reduce + estimate + apply time (mirror and main), NOT the JSON parse + scan of the whole-state frame; a frame that carries no new content after reduction (nothing beyond its seq) is charged its full time including parse and scan; the process-wide budget keeps charging every frame's full time. Unit-test each of the three with the injected clock / measured parts.
4. budget.test.ts (Rust-only): an honest typist on a large document (as large as the parity debug build allows within the test time; use YJS_TEST_LIMITS to shrink budgets proportionally if needed) types steadily without ever getting 1013 'slow down'; a client re-sending the same whole state repeatedly IS throttled (1013 then 1008 as Phase C's session rule).
5. ws-limits.md: a 'D-068 decisions' section with the new values, the rule each now satisfies (C2 at 2 s, C7 with 4× slowdown, C5 at 1536 MB) and the trade-off (an attack frame burns up to 2 s of apply-process CPU before the kill), plus D-068.4's follow-ups.
All of test/ws/ must stay green on Rust (tests that set YJS_TEST_LIMITS are unaffected; adjust any test that relied on the 250 ms default deadline only by setting the deadline explicitly, and say which).

## Binding decisions (do not reinterpret)
## D-068: Resolving WS-13's calibration conflicts: never refuse honest work, even on a 4× slower machine
WS-13 found that Phase C's rules can't all hold on yrs. Honest replace-alls apply in 112-205 ms on the M1
(4× = up to 822 ms), but the 250 ms deadline and the bytes-moved and merge limits that fit it refuse them,
and under v2 a refusal resets the document. In v2 each keystroke frame carries the whole document: on a
V2_MAX document that is about 47-56 ms of JSON parse plus scan, which the copied session budgets throttle
after about 26 s of typing at 1×, or 2 s at 4×. The owner's rule (coordinating session): limits must not
refuse honest work on a machine 2-4× slower. **Decisions:**
1. **Apply deadline 2,000 ms** (was 250). Honest work fits at more than 4× slowdown. The C2 rules then hold:
   `max_bytes_moved` = 2.5 × 10¹⁰ (≥ 2 × honest 2.35 × 10¹⁰; 2 s ÷ 30.3 ps/B = 6.6 × 10¹⁰) and
   `max_merge_moves` = 6 × 10⁸ (≥ 2 × honest 5.5 × 10⁸; 2 s ÷ 0.405 ns = 4.9 × 10⁹). Other limits keep
   WS-13's values. An attack frame can now burn up to 2 s of **apply-process** CPU before the kill
   (D-048: the server's main loop and other documents' actors are not blocked). The first kill costs the
   identity a full budget, and the second starts the 5-minute cooldown (D-062, K2).
2. **`YJS_MEMORY_BUDGET_MB` default 1536** (was 1024; C5 needs 1,524 MiB for 2 at HARD plus 8 at V2_MAX). It
   is configurable, and the cut-over sizes it to the VPS. Relief (unload idle, drop mirrors, refuse growth)
   handles pressure.
3. **v2 budget charging.** The session and identity budgets are charged a frame's reduce + estimate + apply
   time, not the JSON parse and scan of v2's whole-state frame, which the protocol makes every honest
   client pay. A frame that carries **no new content** after reduction (a repeated state) is charged its
   full time, parse and scan included. The process-wide budget (AB:42-43) still charges every frame's full
   time and sheds load when the server as a whole is overloaded. Node v2 in production today has no budget
   at all.
4. **Follow-ups, not in wave B:** a cheaper v2 frame parse (27 ms per 7.8 MB of JSON today); a yrs patch
   that batches block-list inserts (honest replace-all is list-term-bound), with D-047 as precedent; and
   warming KnownDeletes at load (the first frame re-sends every delete range).


## D-062: WS-04's pool choices, where the plan was silent (accepted)
1. A job deadline that expires before PHASE (Busy) kills the process. It is accounted like Phase C's single
   timeout: the other mirrors are Missing and charged to the job's identity, and the killer's document is
   quarantined.
2. A worker that dies or breaks the protocol counts as killed (Phase C's `lost` path).
3. Shutdown is final: apply returns Busy, load returns Failed, and nothing respawns.
4. A LOAD that won't decode maps to Failed; an APPLY for a document the worker doesn't hold maps to Missing.
5. Only an APPLIED report over `large_structs` from a small slot moves the mirror to LARGE; on load, the load
   hint decides.
6. The idle-drop sweeper is a lazy tokio task. Dropping mirrors under memory pressure is the actor's job
   (WS-11).
7. A small slot is chosen by fewest mirrors, instead of Phase C's lineage hash.

Note for the actor: count structs on main after the transaction commits, because yrs merges on commit.


## D-066: Correction to D-064, and the close order on a kill (from WS-SOCK's findings)
1. **The range-count cap stays.** `max_new_ranges` is 250,000, copied from Phase C (K3). The D-047 patch fixed
   yrs's *cost* on many ranges; it did not make attack-sized frames acceptable. `deleteSplits(500k)` has
   500,000 new ranges, so `validate::admit` refuses it by count, cheaply and before any apply, exactly as
   Phase C does. D-064's "must be ACCEPTED" was wrong for that size. What D-064 must still show:
   - the string term is linear (bytes_moved ≈ 2 × ranges, far under `max_bytes_moved`);
   - a deleteSplits frame **under** the count cap (for example 100k ranges) is accepted and applied
     within the deadline. Tests on the debug parity build raise the apply deadline with YJS_TEST_LIMITS;
     the release-build timing is WS-13's job.
2. **The close order on a kill.** When the apply deadline kills a frame, every socket on that document,
   the sender included, is closed with §3.5's reason: "Document reset; reconnect" when the reset is allowed
   (D-051), otherwise 1013 "Update too costly to apply; reconnect" for the sender. The budget charge
   (D-062, K2) is applied **after** the closes, so it affects the sender's next connect or frames, not
   this close's reason. Today the charge runs first and the sender sees "slow down"; WS-11b fixes it in
   frames.rs and tightens the apply-process test.


**D-051** The v2 refusal table of §3.5: reset to a new lineage at most once per 10 s per document key,
  otherwise 1013 for the sender. The reason texts are as written.

## D-058: Answers to the WebSocket plan's open questions (§7)
1. **v2 now.** v3 is not on main, and Phase C stopped in Node (C-D051), so the port speaks today's v2. A
   later protocol is a separate decision, made by the owner when it comes up. D-039 ("wait for v3") is
   superseded, and the cut-over doc is updated.
2. **Live text ships now** in Rust, as an intentional difference. Node is frozen, so PR #17 is not awaited.
3. **HTTP writes to a live document keep "the document wins"** (Node's rule). Routing them through the
   document could erase another tab's unsaved edits.
4. **Sizing defaults:** `YJS_APPLY_WORKERS` 0 = auto (min(2, cores - 1), at least 1) and
   `YJS_MEMORY_BUDGET_MB` 1024. Both are configurable. The cut-over doc gets a step to set them for the
   VPS, using its cores and memory as measured there.
5. **delete-drops-doc stays Rust-only**, because Node is frozen. Its test runs against Rust only and is
   listed as an intentional difference.
6. **Cut-over rule:** two running servers never serve one volume's live documents. Step 2 runs Rust on
   a copy of the volume. At the switch, Node stops (and flushes) before Rust starts on the real volume.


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
- Linux CI has 2.5-4 MiB loopback socket buffers (macOS far less): never assume a fixed pause backs data up; use a seq/saved barrier.
- Use UNIQUE log names (e.g. $TMPDIR/<leaf-id>-both.log): scratch dirs may be shared with sibling workers.
