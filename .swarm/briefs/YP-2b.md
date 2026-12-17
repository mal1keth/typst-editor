# Brief for leaf YP-2b: Review fixes for the yrs split patch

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
Your branch: swarm/R-YP-2b-a1 (see SETUP in your prompt)

## You own (may write; nothing else)
- rust-server/vendor/yrs/src/block.rs
- rust-server/vendor/yrs-split-smaller-side.patch (regenerated)
- rust-server/vendor/README.md

## Read first (and nothing more than the task needs)
- `git show f481e51 -- rust-server/vendor/yrs/src/block.rs` (the patch under review)
- rust-server/vendor/README.md

## Acceptance (from your worktree root; run with bash; must exit 0)
```
bash .swarm/cargo.sh both && bash .swarm/cargo.sh clippy --all-targets -- -D warnings
```
(plus everything under "Done when" in the spec)

## Spec
# YP-2b: Review fixes for the yrs split patch (capacity, clone, guard test, hash provenance, size)

Read D-047 and YP-2's commit f481e51 (the patch). An independent review found:

1. **Capacity is never released after a truncate** (important). In the right-is-smaller branch,
   `string.content.truncate(cut)` keeps the whole allocation, and `compact_if_sparse` doesn't fire
   because `start == 0`. Backspacing a pasted 1 MiB block leaves a few live bytes in a 1 MiB buffer.
   Pristine yrs re-allocated at exact size on every split. Fix: extend the compaction test to
   capacity. When the live length × 2 < `content.capacity()` and the string is on the heap, re-store
   the live bytes at exact size, which also resets `start` to 0. Apply the same check after either
   branch. Keep the amortised bound: each compaction at least halves the capacity, so the copies
   total O(original bytes). State this argument in a comment.
2. **Clone copies the dead prefix.** Implement `Clone` by hand: the clone holds only the live bytes,
   with start 0 and exact size.
3. **No guard against the quadratic path coming back.** Add a deterministic, white-box test:
   - split a 1 MiB heap string at a small offset; the right side's buffer pointer must equal the
     original buffer pointer (no copy), and the left side must be a new small allocation;
   - split at `len - 1`; the left side keeps the buffer and the right side is new;
   - a backspace loop of 1,000 splits from the end of a 64 KiB string must leave `capacity <= 2 ×
     max(live, 8)`.
   No timing assertions.
4. **Prove the pinned hash comes from pristine yrs.** Check out the pristine vendor commit fadc2ed in a
   scratch worktree (`git worktree add $TMPDIR/yp2b-pristine fadc2ed`), apply ONLY the
   `delete_splits_shape_200k` test and its helpers/const there, and run it. It must pass with the same
   hash 22f66e4e4afb044b. Report the command and the result, then remove the scratch worktree.
5. **Measure the layout cost.** Add a test that prints, and asserts as an upper bound,
   `size_of::<SplittableString>()`, `size_of::<ItemContent>()` and `size_of::<Item>()`. Report the
   pristine values (build a tiny scratch test at fadc2ed in the same scratch worktree) and the patched
   values. If `start` can be a `u32` without growing any of the three beyond the u64 version, and
   without new failure modes (refuse to slice beyond u32::MAX: fall back to copying), do that. If it
   doesn't reduce the size, keep `usize`, and say so.

Then:
- run yrs's lib tests (patched): the pass set must equal YP-2's patched set plus your new tests;
- run `bash .swarm/cargo.sh both` and `bash .swarm/cargo.sh clippy --all-targets -- -D warnings`;
- regenerate `rust-server/vendor/yrs-split-smaller-side.patch` from fadc2ed;
- update the README if the facts in it changed.

## Done when
All five items are done. The lib tests have the same pass set plus the new ones. cargo both and
clippy pass. The patch file is regenerated. Report the sizes (pristine vs patched) and the hash
proof.

## Binding decisions (do not reinterpret)
## D-047: Carry a yrs patch as a vendored crate under `[patch.crates-io]`
**Decision:** vendor yrs 0.28.2 exactly as published on crates.io (= y-crdt commit 1c77e8b, path `yrs`)
into `rust-server/vendor/yrs/`, committed pristine first, then the patch as its own commit, wired with
`[patch.crates-io] yrs = { path = "vendor/yrs" }`. The dependency line stays `yrs = "0.28.2"`. The
patch (YP-1 §4: SplittableString gets a live-start offset; a split copies the smaller side) is also kept
as `rust-server/vendor/yrs-split-smaller-side.patch` for upstreaming. yrs's own tests must pass with the
patch (same pass set as pristine). When upstream ships the fix, drop the vendor dir and the patch entry.
Nothing is published without Adi's go-ahead.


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
