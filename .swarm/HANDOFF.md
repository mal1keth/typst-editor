# Phase R handoff: the Rust server (as of 2026-12-17, evening)

Read this first if you are picking up Phase R. Background detail is in `.swarm/DESIGN.md` (decisions
D-001 to D-061), `.swarm/FIELD_GUIDE.md` (lessons for workers), `.swarm/ledger.jsonl` (every leaf attempt) and
`rust-server/docs/ws-port-plan.md` (the WebSocket port plan; §8 is the translation map).

## Goal and rules
- **Goal.** `rust-server/` (axum 0.8, rusqlite, yrs 0.28.2 patched) replaces the Node server `apps/server` as a
  drop-in, proven by the black-box parity suite `tests/parity`, which runs against both.
- **The Rust server is top priority (Adi, 2026-12-17).** The Node server is frozen: new server behaviour goes
  into Rust only. Node may change only for test seams.
- **The WebSocket port translates existing Node and Phase C code (D-059).** Redesign only what plan §8.2 lists.
- **Process.** Work runs through the planner-worker swarm:
  - Opus plans, workers run at Sonnet or above, never Haiku, and at most 3 run at once.
  - Heavy work takes the machine-wide lock: cargo through `bash .swarm/cargo.sh …`, anything else through
    `bash .swarm/heavy.sh <cmd>`.
  - Delete `rust-server/target` dirs when done; the disk is shared.
- **Git.** Commit, don't push. The coordinating session "Typst editor website down"
  (`local_e35bba42-6c5e-4202-a4a4-8ec5ae7b495d`) pushes PR #12 and handles the owner. Production and VPS steps
  are Adi's call.

## Where things are
| What | Where |
|---|---|
| Integration branch (swarm work, tracks `.swarm/`) | `test/feat-phase-r-rust-660236`, worktree `.claude/worktrees/feat-phase-r-rust-660236`, tip `5cdb0e3` |
| PR branch (no `.swarm/`) | `feat/rust-server`, worktree `.claude/worktrees/rust-server-pr`. The PR #12 head `de46ae1` (WS live, N9, HD-1) is **pushed**. |
| Shared notes, progress log, test-run screenshots | `~/Library/Application Support/Claude/side-session-notes/local_e35bba42-…/` (`phase-r-progress.md`, `rust-testrun-2026-12-17/`) |
| Brief builder | `python3 .swarm/mkbrief.py <worktree> <leaf.json>` writes the spec, the brief and the plan.json entry (see the script's docstring) |

**Updating the PR branch.** In `rust-server-pr`:
```
git merge --no-ff --no-commit test/feat-phase-r-rust-660236
git rm -r --cached .swarm; rm -rf .swarm
git checkout HEAD -- .gitignore   # it stays main's, plus the parity vitest line
```
Then commit, and check:
- it fast-forwards from the pushed head;
- nothing tracked under `target/`, `.sqlite`, `node_modules`, `wasm/dist` or `.swarm`;
- no local paths in our files.

Send the SHA to the coordinating session.

## Done
- **HTTP parity, complete.** Rust passes 570/570 parity tests; Node 564 pass and 6 skip (the skips are Rust-only
  tests). 152+ Rust unit tests pass, clippy is clean, and CI has the `rust`, `parity` and `docker-rust` jobs.
- **Merges and ports:**
  - main merged up to eb408f6;
  - PR #11's static caching and precompression ported (R-17b, c, d);
  - the "personal" template category (F-R13);
  - the 413 drain fix for a CI flake (F-R12, D-045);
  - the pinned compiler fetch in the image and CI (F-R11).
- **The yrs fix (D-047).** A text split now copies only the smaller side: 500k delete ranges went from 12.35 s
  to 278 ms. yrs is vendored under `[patch.crates-io]` in `rust-server/vendor/yrs`, with its LICENSE and
  NOTICE. yrs's full upstream suite passes. The cost is Item 160 -> 168 bytes (about 4% heap; macOS RSS
  +11-16%, to be measured on Linux before cut-over). Write-ups: `rust-server/docs/yrs-deletesplits.md` and
  `yrs-vs-yjs.md`.
- **The local test run (reported).** Everything over HTTP works, and all 23 templates show. Without the
  WebSocket: two tabs overwrite each other, share-link writers' edits are lost, and the client shows "Offline".
- **The WebSocket port (wave B).** Plan, translation map and decisions D-048 to D-061 are done. Merged:
  - WS-01: the scaffold, the contract stubs and the yrs `inspect` patch;
  - WS-01b: contract amendments C1-C8;
  - WS-02: Node test seams and the parity WS client in `tests/parity/src/ws.ts` and `web-client.ts`;
  - WS-03: protocol, scanner and v2 frame reduction;
  - WS-05: persistence;
  - WS-06 and WS-07: 226 WS parity tests, all green on Node v2;
  - WS-04: the killable apply pool (D-062);
  - WS-15: Phase C's builders in crdt-bench `shapes.ts`;
  - WS-08a: the socket layer;
  - WS-08b: the document actor (`doc::start`, `DocRegistry`);
  - HD-1: the history-diff CPU bound (D-057/D-063);
  - WS-10: the budgets core (unit tests; socket tests after WS-08c);
  - CI-1: the slow-reader tests wait on a seq barrier (Linux socket buffers; Rust already matches Node);
  - F-D070: the process budget scales with cores (`YJS_PROCESS_BUDGET_CORES`; the VPS recommendation is 2);
  - WS-13b: D-068 applied, plus D-069's env vars (YJS_APPLY_DEADLINE_MS, YJS_MEMORY_BUDGET_MB, YJS_V2_CHARGE);
  - **CI green on Linux at 001b6c6** (PR #12; all jobs);
  - WS-13: calibration (C1-C7, `rust-server/docs/ws-limits.md`). Its conflicts are resolved by D-068 (honest work first; deadline 2 s);
  - F-D067: SQLite synchronous=NORMAL (D-067);
  - CI-2: a history entry and its file rows commit atomically (a torn read on Linux fsync);
  - WS-11b: mirror and ceilings wired into the actor; apply-process tests; D-066.2's close order;
  - WS-SOCK: socket tests for validation, cost and budgets (D-066);
  - F-N9b: the CRLF WebSocket-save row asserts per target (D-065);
  - **WS-08c: integration. `/ws/yjs` is live in Rust: WS parity 246/246, whole Rust suite 822/822.**
  - WS-12: live text, delete-drops-doc, log redaction (live-text.test.ts not yet run on Rust);
  - WS-11: the mirror/kills/ceilings core (actor wiring = WS-11b, spec in `.swarm/specs/WS-11b.md`);
  - WS-09: the validation/ownership/cost core. D-064: deleteSplits is accepted with the patched yrs; that unit test goes into WS-09's socket follow-up.

## In flight (workers launched from the integration branch)
**Known red on the tip until EST-1 merges:** 3 apply-process.test.ts kill tests time out (mergePairs is too fast since the chunked-list patch). EST-1's D-091 delay hook fixes them.
**Parallel sessions started by the coordinating session (they don't edit `rust-server/src/ws`; this session integrates):**
- "rust-ws-review" (`local_0830d00c-6881-4f71-993c-85ea8eb844d7`): a read-only multi-lens review of `origin/feat/rust-server`. Its real findings arrive through the coordinating session; fix them as leaves.
- "yrs-replace-all" (`local_0cde4672-cb64-42eb-b815-58140b10623d`): a second vendored yrs patch for honest replace-all, touching only `rust-server/vendor/**`, the bench and docs, on its own branch. Merge it when it's sent; re-tightening the deadline is this session's call, recorded as a decision.
Both use the same heavy lock.

Check with `git branch --list 'swarm/R-WS-*'` and `git worktree list`. A `+` in the branch list means a
worktree is checked out.
- **Review fixes (BLOCKING, before WS-14 and any cut-over).** Plan: `rust-server/docs/ws-review-fixes-plan.md`; decisions D-071 to D-080. Waves: 0 = RF-00 (seams, merged); 1 = RF-01 frame gate, RF-02 socket layer, RF-03 actor (all merged; D-081: the joiner's own presence list is exempt from the send rule); 2 = RF-04, RF-05, RF-06 (all merged). **Review fixes complete.** D-076 is AMENDED: a recovery file, never an unguarded live write. All briefs are in `.swarm/briefs/RF-0*.md`. After each wave, run all of test/ws/ on Rust. WS-14 is paused (WIP 93615fc on `swarm/R-WS-14-a1`); it restarts after wave 2, with `.github/workflows/ci.yml` and `tests/parity/src/server.ts` added to its owns (plan §4).
- **yrs chunked block list** (from session yrs-replace-all, branch `yrs/replace-all-batch-inserts` @ 11ad9eb) is merged on **`swarm/merge-yrs` @ 804d6f8**, built in a temporary worktree (`$TMPDIR/merge-yrs`) because a verification was running here. Merge `swarm/merge-yrs` into the integration branch once that verification finishes; `.swarm/` there is identical to 604edee.
- **EST-1 attempt 2** (D-082 and D-091): merge the fourth yrs patch (`yrs/split-str-offset` @ 790cbed), drop `bytes_scanned`, scale the string term by log2 for any cut order, add a debug-only `YJS_TEST_APPLY_DELAY_MS` kill hook in worker.rs, re-check the 600 ms deadline (tighten only). Branch `swarm/R-EST-1-a2`. EST-1 owns cost.rs, the limits.rs constants, ws-limits.md, crdt-bench, config.rs (the deadline default), worker.rs (the hook), the D-064 validation row and the apply-process kill tests until it merges.
- The review-fix tip 604edee is verified green (Rust 867/867). PR #12 head **7736dc1** (review fixes, no yrs or EST-1) is **pushed**; Linux CI and the re-review (session local_0830d00c) are running on it.
- **Review round 2** (re-verification of 7736dc1: notes folder `ws-review-fixes-7736dc1.md` and `ws-review-repro-7736dc1.patch`). Plan: `rust-server/docs/ws-review-fixes-plan-2.md`; decisions D-083 to D-090 (D-086 replaces D-077; D-087 replaces D-081). Waves:
  - 0: RF2-00, seams (merged);
  - 1: RF2-01 frame floor (merged; N0 fixed, the RSS gap went from 531 MB to 47 MB), RF2-03 actor and real pool (**running**), RF2-04 shutdown recovery (merged; N2 fixed);
  - 2: RF2-02 identities (**running**), RF2-05 presence (next free slot), RF2-06 env vars (after EST-1 merges).
  The briefs are `.swarm/briefs/RF2-*.md`. Then WS-14 (attempt 3), then a candidate head for CI and re-review.
- CI-1 and CI-2 are validated on Linux by sending fast-forward candidate commits on `feat/rust-server` to the coordinating session. It pushes them to PR #12 (ci.yml runs only on pull_request and on pushes to main) and reports the Linux parity job (~7 min). Don't set up a local VM.

If a worker is gone (its session ended), see what its branch holds. Commit any WIP in its worktree, then start a
fresh worker on that branch. Never resume a worker by message (FIELD_GUIDE).

## Next, in order
1. **Review fixes:** plan, decide, run waves (see "In flight"). Then WS-14 (restart from 93615fc), a full verification, a new PR head, and a re-review by session `local_0830d00c-6881-4f71-993c-85ea8eb844d7`.
3. **Wave B3**, briefs to write from plan §5.2 and §8.1 with `mkbrief.py`:
   - WS-09's socket tests (validation.test.ts, Rust-only), plus D-064's deleteSplits-accepted unit test;
   - WS-10's socket tests, after its core lands (budget.test.ts);
   - WS-11b: wire mirror and ceilings into the actor, plus apply-process.test.ts (`.swarm/specs/WS-11b.md`);
   - WS-12's Rust run of live-text.test.ts, after WS-08c.
4. **WS-13**, calibration: recalibrate every limit for yrs and write `rust-server/docs/ws-limits.md`.
5. **WS-14**, acceptance: attack, latency and memory tests, docs, the cut-over doc and the parity inventory.
6. **D-057:** done (HD-1).
7. **C, N9 line endings: DONE (N9-1, D-065).** It is Rust-only; the details below are kept for reference.
   - Parity tests: local branch `n9/parity-line-endings` @ 6f293d1 (`tests/parity/test/github/line-endings.test.ts`).
   - Node reference: `fix/n9-line-endings` @ d9c8aed (`docs/line-endings-2026-12-17.md`; D-901 to D-909).
   - The WS save hook from D-903(b) is already stubbed in `ws/persist.rs`.
8. **D, cut-over** per `docs/phase-r-cutover.md`. Every step is Adi's call. Measure RSS on Linux first, and
   size `YJS_APPLY_WORKERS` and `YJS_MEMORY_BUDGET_MB`.

## Separate thread: upstreaming the yrs fix
`~/prog/open-source/yrs-split-fix/` holds `BRIEF.md` and `context/` (the patch, analysis, drafts and a
reproduction). Start a session there and say "Do BRIEF.md". Nothing goes to GitHub without Adi's yes.

## Things to know
- `cargo.sh both` runs build + test only. **Run clippy separately**:
  `bash .swarm/cargo.sh clippy --all-targets -- -D warnings`. CI's toolchain is 1.99.0; the local one is
  1.99.1, which has the same clippy.
- **A full check takes about 25 min under load:**
  - fetch.sh, install, `pnpm -r type-check`, `pnpm -r lint`;
  - server and web tests;
  - cargo both and clippy;
  - parity against Node and against Rust (`PARITY_MAX_WORKERS=2`);
  - actionlint.

  Run it in the background, with output in log files.
- **Node quirks pinned by WS-06** (candidates for later decisions):
  - the first save of a new file is recorded as "modify";
  - anonymous share-link writers get no history;
  - an invalid cookie blocks a valid `?token=`;
  - a WS connect doesn't count a share-link use.
- **The load average is often far above 8 cores** because of other sessions. Timings are noisy, so compare
  builds in interleaved runs (`run.ts --yrs-bins old=…,new=…`).
