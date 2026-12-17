# Brief for leaf EST-1: Estimator for the chunked block list + offset-proportional split cost; recalibrate (C1-C7)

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
Your branch: swarm/R-EST-1-a1 (see SETUP in your prompt)
Kind: fix

## You own (may write; nothing else)
- rust-server/src/ws/cost.rs
- rust-server/src/ws/limits.rs (constants only)
- rust-server/docs/ws-limits.md
- rust-server/examples/crdt_bench.rs and apps/server/scripts/crdt-bench/{run,fixtures,shapes}.ts (only what calibration needs; keep existing outputs identical)
- rust-server/src/config.rs (only the YJS_APPLY_DEADLINE_MS default -> 600 and its test)
- tests/parity/test/ws/validation.test.ts (only the D-064 inFrameDeleteSplits row)
- tests/parity/test/ws/apply-process.test.ts (only the attack used by the four kill tests)

## Read first (and nothing more than the task needs)
- /Users/z/Library/Application Support/Claude/side-session-notes/local_e35bba42-6c5e-4202-a4a4-8ec5ae7b495d/yrs-block-list-handover.md (the patch session's handover: root cause, numbers, the split_str O(offset) finding)
- rust-server/docs/yrs-block-list.md and rust-server/vendor/yrs/src/block_store.rs (the chunked ClientBlockList: what insert, split and drain now cost)
- rust-server/src/ws/cost.rs (today's list term = 24 B memmove per element after the insertion point; string term per D-046.1/D-064)
- rust-server/docs/ws-limits.md (WS-13's method and run.ts --calib)
- D-046, D-060 K1, D-064, D-066, D-068..D-070

## Acceptance (from your worktree root; run with bash; must exit 0)
```
bash .swarm/cargo.sh build && bash .swarm/cargo.sh test && bash .swarm/cargo.sh clippy --all-targets -- -D warnings && cd tests/parity && PARITY_TARGET=rust PARITY_MAX_WORKERS=2 pnpm exec vitest run test/ws/
```

## Spec
The yrs block list is now chunked (third vendored patch, `rust-server/vendor/yrs-chunked-block-list.patch`): Vec::insert's memmove of every element after the insertion point is gone. The estimator still charges that memmove (WS-09's list term), so it estimates ~1.17e10 bytes moved for an honest replace-all that now applies in 12.6 ms. Fix the estimator to model the real costs, then recalibrate:
1. **List term:** replace the 24 B × elements-after-insertion model with the chunked list's actual cost per insert/split/drain (read block_store.rs: chunk size, prefix-count updates, chunk splits/merges). Express it in the same `bytes_moved`-style unit or a new term — your call, documented; keep `CostReport`'s public fields (add one if needed; the contract allows additions).
2. **String term, offset-proportional split (handover finding):** `split_str` maps a UTF-16 offset to bytes by scanning from the block start, so a cut at offset k costs O(k). A replace-all written last-to-first over one long block (fresh 1 MB doc, 10k occurrences) takes 6.6 s. Charge Σ over cuts of the bytes scanned to reach the cut (in addition to D-046.1's min(left,right) copy), so such frames are refused by the estimator rather than only killed by the deadline; first-to-last order (what the editor writes, ~10 ms) must stay cheap. Add the shape to shapes.ts/fixtures (both orders) if missing, and unit tests: last-to-first 10k over 1 MB → over the limit; first-to-last → far under.
3. **Recalibrate C1-C7** exactly as WS-13 did (`run.ts --calib`, release build, under heavy.sh, interleaved, machine load recorded, medians of fresh processes), with the 4× slowdown assumption for honest work (D-068/D-069). Set every limit from the rules. Budgets stay Phase C's × cores (D-070); count caps stay (D-066.1).
4. **Deadline: do NOT pick it.** Report, from your measurements: the largest must-accept honest apply at 1× and at 4×; the C7 strict value (≥ 4 × that at 4×); and what 250 ms, 500 ms and your strict value would each leave as margin and refuse. The planner decides (it will be D-082). Keep the default at 2000 ms in this leaf.
5. ws-limits.md: a new section 'After the chunked block list (EST-1)' with the model, the fits, the new limits and the deadline table from item 4.
All of test/ws/ must stay green on Rust.

## Attempt 2: apply D-082 (read it in the brief)
Your attempt-1 WIP (2b8f313) has the estimator, the scan term, the recalibrated limits and the deadline table — keep them. Now:
1. Default apply deadline 600 ms (config.rs default + its test; ws-limits.md: a 'D-082' section with the table and the choice).
2. D-064's inFrameDeleteSplits(50k): the unit test and validation.test.ts:413 now assert it is under every limit and applied within the deadline. Measure inFrameDeleteSplits(150k): if over max_bytes_moved, add a unit test (and optionally a Rust-only parity row) that it is refused by the list term; if not, note it.
3. The four apply-process.test.ts kill tests: switch their attack to a last-to-first replace-all over a fresh 1 MB document (add a builder in shapes.ts if missing), cost limits lifted as today, so the deadline kills it; keep every assertion. Run them under HEAVY_EXCLUSIVE.
Acceptance as before; all of test/ws/ must pass on Rust.

## Binding decisions (do not reinterpret)
## D-046: The Rust WebSocket port bounds the bytes an update will move, before applying it
**Context:** `rust-server/docs/yrs-deletesplits.md` (YP-1). yrs's cost on split-heavy frames is driven by
**bytes moved**, not ranges: (a) the string term, Σ over cuts of the bytes the split copies (unpatched
yrs 0.28.2: the containing block's bytes right of the cut; with the D-047 patch: min(left, right));
(b) the list term, Σ over block insertions of 24 B × the blocks after the insertion index in that
client's block list (shared with Yjs; the inFrameDeleteSplits shape). Measured k ≈ 28-80 ps/byte on
the M1 Pro (80 is the worst fit). Ranges alone mispredict by orders of magnitude.
**Decision (for the port; nothing is built now):**
1. Before applying a frame, the port estimates `bytes_moved = string_term + list_term` without
   mutating the doc: decode the delete set and the struct headers (O(ranges + structs)), locate each
   cut with the block list's binary search on the current doc (O(ranges · log blocks)), count structs
   the same frame creates per client first (deletes may hit them), multiply UTF-16 clocks by up to 3
   for bytes. The string term uses the formula for the yrs actually linked (patched or not).
2. Threshold: the frame's predicted CPU, `bytes_moved × 80 ps`, must fit the same per-frame budget as
   #14's cost limits (whatever #14 merges with), i.e. `bytes_moved ≤ budget_ms × 1.25·10⁷`. A frame
   over the bound is refused exactly as #14 refuses an over-cost frame. #14's other Yjs-calibrated
   terms are ported too, and every threshold is re-measured against yrs, not copied.
3. The bound is a first line, not a substitute for the killable worker: apply still runs in a
   separate process with a deadline (yrs's `apply_update` cannot be cancelled and a thread cannot be
   killed), because an estimator can be wrong in ways an attacker finds first.
4. A parity-style test for the port feeds every attack shape of `measure-apply-cost.ts` and asserts
   each is either applied within budget or refused, never applied over budget.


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


## D-069: D-068 is approved, with two conditions (coordinating session, 2026-12-17)
1. **Tunable in production:** `YJS_APPLY_DEADLINE_MS` (default 2000), `YJS_MEMORY_BUDGET_MB` (default 1536) and
   `YJS_V2_CHARGE` (`reduced` by default, or `full` for the strict Phase C charging) are real env vars (WS-13b).
   Their defaults are documented in `docs/phase-r-cutover.md` (WS-14), so the posture can be tightened on the
   VPS without a rebuild. If Adi prefers the strict posture, the switch is `YJS_APPLY_DEADLINE_MS=250` plus
   `YJS_V2_CHARGE=full`.
2. **WS-14 measures the 2 s case under a VPS-like 4× slowdown.** During a sustained attack in which several
   identities hit the deadline and keep the apply processes busy, honest documents on other apply processes
   keep their keystroke round trip within the stated bound. Process-wide shedding must kick in before a
   4-core VPS saturates.


## D-070: The process-wide budget scales with the cores the server has (from WS-13b)
Phase C's process bucket (AB:42-43: capacity 10,000 ms, refill 700 ms/s) budgets Node's **single** event-loop
thread: 700 ms/s is 70% of one core. The Rust server spreads frames over many threads (per-document actors and
apply processes), so a single-core figure sheds honest load far too early. WS-13b measured a lone honest
typist on a V2_MAX document at 4× slowdown using about 1,100 ms/s of whole-frame time, which is shed after
about 25 s. **Decision:** the process bucket's refill and capacity are Phase C's values × the number of cores
the server may use (`std::thread::available_parallelism`, the same source as `YJS_APPLY_WORKERS` auto). On a
4-core VPS that is 2,800 ms/s and 40,000 ms. `YJS_PROCESS_BUDGET_CORES` overrides the multiplier (an integer
≥ 1, D-022 rules) so the VPS can tighten it. Shedding then starts at about 70% of the machine's CPU, which is
what Phase C intended for its one thread. WS-14 checks that shedding begins before saturation (D-069.2).
WS-13b's `validate::admit_timed` addition (timing the scan inside admit) is accepted.
**D-070 addendum (coordinating session):** the VPS is shared with other services (a Signal bot, the MCP connector,
agent tmux jobs). So the cut-over doc recommends setting `YJS_PROCESS_BUDGET_CORES=2` explicitly on the 4-core
VPS, rather than relying on detection. WS-14's sustained-attack test reports honest latency at budget cores 2
and 4, so the value can be picked from numbers.


## D-082: Apply deadline 600 ms, and D-064's inFrameDeleteSplits requirement is superseded (from EST-1)
EST-1 recalibrated on the chunked block list (two exclusive runs). The largest must-accept honest apply is
35.5 ms at 1× and 142 ms at 4× (undo select-all, 50k-edit doc). Phase C's C7 rule (deadline ≥ 4 × the largest
honest apply at 4×) needs at least 569 ms. The slowest attack the recalibrated limits admit is wideDelete(1.5M)
at 109 ms (435 ms at 4×). **Decisions:**
1. **Default `YJS_APPLY_DEADLINE_MS` = 600** (was 2000, D-068.1). It meets C7 with a 4.2× margin at 4× (the first
   honest kill would come at about 16× slowdown), and it is 3.3× tighter than 2 s, as the coordinating session
   asked. It stays env-tunable (D-069).
2. **D-064's "inFrameDeleteSplits(50k) stays over the limit through the list term" is superseded.** On the
   chunked list that shape is linear (36 ms; estimate 1.43e9, under max_bytes_moved 4.9e9), and C2 needs
   max_bytes_moved ≥ 1.57e9, so no valid limit refuses it. Its tests now assert: under every limit, and applied
   within the deadline. A list-term refusal test moves to a shape that really is over: inFrameDeleteSplits(150k),
   if its measured estimate is above the limit; otherwise the test is dropped with a note.
3. **The kill tests** in apply-process.test.ts use an attack that the chunked list doesn't speed up: a last-to-first
   replace-all over a fresh 1 MB document (6.6 s), with cost limits lifted in those tests so the deadline is what
   stops it. descendingOriginSplits(50k) (3.3 s) is the fallback.
4. EST-1's other recalibrated values stand:
   - max_bytes_moved 4.9e9, max_merge_moves 1.8e8, max_covered 1.7e6, max_integration_steps 1e6;
   - bytes_per_struct 191;
   - the new `bytes_scanned` term (SCAN_WEIGHT 64), which refuses the last-to-first replace-all and
     descendingOriginSplits.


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
- `cargo.sh test --lib ws::` needs the server binary for mirror:: tests: run `bash .swarm/cargo.sh build` first.
- `cargo.sh both <args>` passes args to build too: run `cargo.sh build` then `cargo.sh test --lib ws::x` separately.
- heavy.sh now allows 2 heavy jobs at once (slot 1 = /tmp/typst-editor-heavy.lock, slot 2 = .lock.2; cargo capped at 4 jobs). **Timing-sensitive runs (benchmarks, latency, RSS, calibration, attack acceptance) must use `HEAVY_EXCLUSIVE=1 bash .swarm/heavy.sh …`** so no parallel build skews them.
