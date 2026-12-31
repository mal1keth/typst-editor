# WebSocket limits for yrs

> The tool behind these numbers, the CRDT bench (`crdt_bench`, `run.ts`, `fixtures.ts`), is no longer in the tree. The
> last commit that has it is `7fd0a94`; [Re-measure](#re-measure-on-the-linux-vps) says how to run it from there.

References to a plan section (§2.5, §3.6, §8.2) mean `git show fe90ae6:rust-server/docs/ws-port-plan.md`.

Every number of `rust-server/src/ws/limits.rs` that depends on the CRDT (R4), measured on
yrs. Each section gives the constant, its value, how it was measured, and its margin. Where a rule of
§3.6 has no value that satisfies it, the value is **left as it was** and the conflict is reported
(C-D044). Those are marked **unresolved**: the planner decides. D-068 resolved them: see
[D-068 decisions](#d-068-decisions), which supersedes the "unresolved" values in the tables below.
After the chunked block list, EST-1 recalibrated them again: see
[After the chunked block list (EST-1)](#after-the-chunked-block-list-est-1), which supersedes both,
and [D-082](#d-082-apply-deadline-600-ms) for the apply deadline it led to. yrs's fourth patch (split
offset) then removed the scan term: see [After the split-offset patch](#after-the-split-offset-patch-est-1-attempt-2),
which supersedes the scan-term parts of the EST-1 section. PERF-1 (D-092, D-093) changed the memory
ledger, the process bucket's capacity and the placement of expensive frames: see
[D-092 and D-093](#d-092-and-d-093-perf-1).

## After the chunked block list (EST-1)

yrs's third vendored patch (`vendor/yrs-chunked-block-list.patch`, [yrs-block-list.md](yrs-block-list.md))
replaced the per-client `Vec` of blocks with a chunked list. The estimator still charged the old `Vec`
memmove, so it estimated 1.17 × 10¹⁰ bytes moved for a replace-all that now applies in 12 ms. EST-1
changes the model in `cost.rs`, re-runs WS-13's calibration and sets the limits from the same rules.
**This section supersedes the C1-C2, C5 and C7 tables below where they differ.**

### The model

| Term | Before (WS-09) | EST-1 |
|---|---|---|
| list term, per split (bytes moved) | 24 B × every element after the split in the client's list | `24 × min(tail, CHUNK_MAX) + 44 × chunks_after(tail)`: a split moves at most one chunk (`CHUNK_MAX` = 1,024 blocks, 24 KiB), and each later chunk costs its prefix count (8 B) plus, on a full chunk's split, one entry in `chunks`, `starts` and `firsts` (36 B; charged on every split, an upper bound) |
| merge drain (`merge_moves`) | every element after the drain | `min(tail, CHUNK_MAX) + 2 × chunks_after(tail)` (the prefix counts `remove_range` recomputes, and a possible chunk merge) |
| string term | D-046.1's Σ min(left, right) per cut, ascending (D-047) | unchanged |
| scan term (new) | not modelled | `SCAN_WEIGHT` (64) × Σ max(0, left − right) × bytes per unit, per cut, in the order yrs cuts |

`chunks_after(tail)` = 4 × tail / 1,024 + 1 (0 when tail is 0): the chunked list keeps any two adjacent
chunks above 512 blocks together (its I4), so this bounds the chunks after a position.

**The scan term.** `split_str` (vendor `block.rs`) maps a UTF-16 offset to bytes by walking `chars()`
from the start of the piece that holds the cut, so a cut costs O(left side). The estimator replays the
cuts in the order yrs makes them (the update's items, clients from the highest and each in clock order,
the origin then the right origin; then the delete set, per client in ascending clock order) and keeps
each block's cuts so far in a sorted set, so every cut knows its piece [from, to). Where the left side
is the smaller one, D-046.1's string term already charges it; the excess, left − right, is charged
here, × `SCAN_WEIGHT`. Cuts made first-to-last (what this app's editor writes) have their piece start at
the previous cut and pay nothing; cuts made last-to-first over one long block pay their offset from the
block start, Σ O(k × L). The walk costs 1.32-1.35 ns per byte (fresh 1 MB doc, replace-all 1,000, 5,000
and 10,000 last-to-first; descendingOriginSplits 1.34), 52-53× the 25.2 ps of a list-term byte;
`SCAN_WEIGHT` is 64 (rounded up to a power of two), so the scan rows fit at about 21 ps per weighted
byte, under the bytes-moved k. `CostReport`
gains `bytes_scanned` (unweighted, informational; `bytes_moved` includes it × 64).

A side effect: `descendingOriginSplits(50k)`, which WS-13 left "not estimated" (K1), is now refused
by its scan term (1.6 × 10¹¹ bytes moved; apply 3,360 ms).

Known approximation: cuts that halve a block repeatedly (left ≈ right) are charged only the string
term for their walk. Their total walk is at most L × log₂ L per block of L bytes, about 2 × 10⁸ bytes for
an 8 MiB frame (≈ 250 ms at 1.3 ns/B): the deadline bounds it.

### Machine and method

As WS-13 (below): Apple M1 Pro, 8 cores, release build of `crdt_bench` and the server at 804d6f8 plus
this change, `run.ts --calib` (3 interleaved rounds of fresh processes; each time is the median of 3),
two complete runs, the worse value used. The numbers below come from two runs under the two-slot
`heavy.sh` in **exclusive** mode (`HEAVY_EXCLUSIVE=1`, no other heavy job on the machine):

- **Run A:** load 1.97 / 4.23 / 5.55 (min / median / max, 1-min average) during C1, 1.83-2.06 during
  the holds.
- **Run B:** load 1.59 / 2.34 / 3.50 during C1, 2.46-3.09 during the holds.

The two runs agree within 10% on every row that sets a number (most within 3%). Two earlier runs under
the old one-slot `heavy.sh`, which did not exclude a second-slot job, were 1-10% slower (wideDelete(500k)
40.0 ms against 36.1); they are not used.

`fixtures.ts --calib` gains four rows (`freshReplaceAll` in `shapes.ts`): a fresh 1 MB document (one
server block, "foo" every ~100 characters) on which a tab replaces the first k "foo" with "barbaz" in one
transaction, last-to-first (attacks, k = 1,000, 5,000, 10,000) and first-to-last (honest, k = 10,000).
`run.ts` charges the attack rows to bytes moved. `crdt_bench`'s report adds `bytes_scanned`.

### C1-C2: the fit and the limits

L = floor2(125 ms / k), as WS-13. 125 ms is half of a 250 ms deadline, so the limits hold for any
deadline the planner picks from 250 ms up (item C7 below), and at today's 2 s.

| Constant | WS-13 / D-068 | **EST-1** | k (worst row, worse run) | Largest must-accept honest | 2 × honest | Its apply × 4 | Verdict |
|---|---:|---:|---|---|---:|---:|---|
| `max_bytes_moved` | 25,000,000,000 | **4,900,000,000** | 25.2 ps/B (inFrameDeleteSplits 50k, 36 ms) | 787,109,490 (e. replace-all 10,000) | 1,574,218,980 | 59 ms | fits: 6.2 × the honest maximum |
| `max_merge_moves` | 600,000,000 | **180,000,000** | 0.682 ns/move (select-all delete 100k, honest; attacks 0.10-0.40) | 7,286,642 (replace-all 9,000 on 30k edits) | 14,573,284 | 49 ms | fits: 25 × the honest maximum; select-all 330k (may refuse) 1.02 × 10⁸ is admitted |
| `max_covered` | 1,800,000 | **1,700,000** | 72.5 ns/block (wideDelete 1.5M and 3M) | 19,557 (restore) | 39,114 | 11 ms | fits |
| `max_integration_steps` | 1,000,000 | 1,000,000 | 116 ns/step (rightNullEarlyOrigin 2k) | 71,689 (undo select-all 50k) | 143,378 | 142 ms | fits |
| `max_new_structs` (Phase C, D-066.1) | 150,000 | 150,000 | 496 ns/struct (undo select-all 50k) | 71,689 | 143,378 | 142 ms | cap: 74 ms at k |
| `max_new_ranges` (Phase C, D-066.1) | 250,000 | 250,000 | 1,083 ns/range (the honest first-to-last replace-all, whose dominant term under the fit is ranges; its time is its 10k items' integration; deleteSplits 500k is about 485 ns) | 10,000 | 20,000 | 43 ms | cap: 271 ms at the honest row's k, 121 ms at deleteSplits' |

Estimates of the honest rows, before and after: replace-all 9,000 on a 30k-edit doc 1.17 × 10¹⁰ →
7.55 × 10⁸ bytes moved and 2.74 × 10⁸ → 7.29 × 10⁶ merge moves; replace-all 10,000 4.41 × 10⁹ →
7.87 × 10⁸; undo select-all 50k 2.99 × 10⁹ → 2.93 × 10⁸; select-all delete 330k 5.8 × 10⁹ → 1.02 × 10⁸
merge moves. The first-to-last replace-all on the fresh 1 MB doc estimates 6.1 × 10⁷ (80× under).

With these limits, **no honest row is refused** and **no admitted row applies in more than 125 ms**
(`run.ts`'s two lists are empty). The admitted rows above 62.5 ms are wideDelete(1.5M) at 109 ms and the
last-to-first replace-all 1,000 at 67 ms. Refused: wideDelete(3M)
(covered), the merge-group attacks (merge moves), two-frame siblings, chain-in-gap, rightNullEarlyOrigin
and the later accumulated-siblings frames (steps), deleteSplits(500k) (ranges), deletedChain(1M)
(structs), descendingOriginSplits(50k) and the last-to-first replace-alls 5,000 and 10,000 (bytes moved,
by the scan term: 8.0 × 10¹⁰ and 3.2 × 10¹¹; apply 1,653 and 6,586 ms).

**inFrameDeleteSplits(50k) is now admitted** (1.43 × 10⁹ bytes moved; it applies in 36 ms). D-064
required it to stay over the limit through the list term, and `cost.rs`'s
`in_frame_delete_splits_50k_is_over_by_the_list_term` and `tests/parity/test/ws/validation.test.ts`
("inFrameDeleteSplits(50k) is refused by bytes moved") assert that. No value satisfies both that and
C2's ≥ 2 × honest rule (1.43 × 10⁹ < 1.57 × 10⁹). D-082.2 resolved it: see [D-082](#d-082-apply-deadline-600-ms).

### C3-C6

- C3-C4 unchanged: the sizes are Yjs's (V2_MAX 200,221 structs, SOFT 600,663, HARD 1,001,105).
- C5: the heap per struct fell with the chunked list (no `Vec` doubling slack): 190.5 B at V2_MAX,
  190.4 B at 500k and at HARD (heap 36.7, 91.6 and 183.4 MiB; RSS 56.3, 131.0 and 255.8 MiB). Both runs
  agree, in all four runs. **`bytes_per_struct` = 191** (was 214). The C5 check now gives 379.7 MiB per document at HARD
  and 75.8 MiB at V2_MAX: 2 at HARD plus 8 at V2_MAX need **1,366 MiB**, within D-068.2's 1536 default
  (and still over 1024).
- C6 keystroke on V2_MAX: parse p50 27.6 / p99 30.5 ms, admit 20.5 / 22.4 ms (one run's p99 42.3),
  total 48.2 / 51.7 ms (that run's p99 70.0); all 603 frames admitted in both runs. The budgets stay Phase C's × cores (D-070).

### C7: the apply deadline

EST-1 measured these numbers and left the choice to the planner. D-082 set the default to 600 ms: see
[D-082](#d-082-apply-deadline-600-ms). Measured (worse run):

- Largest must-accept honest apply: **35.5 ms at 1×** (undo select-all on the 50k-edit doc), so
  **142.2 ms at 4×**. Next: replace-all 10,000 14.7 ms (59 ms at 4×), replace-all 9,000 on 30k edits
  12.2 ms (49 ms), first-to-last replace-all on a fresh 1 MB doc 10.8 ms (43 ms).
- Largest may-refuse honest apply: select-all delete 330k, 53.3 ms (213.1 ms at 4×); the D-033 batches
  17.6 ms (70 ms).
- C7 strict rule (deadline ≥ 4 × the largest must-accept apply, checked at 4×): **≥ 569 ms**.
- The slowest admitted frame at 1×: wideDelete(1.5M), 108.7 ms (an attack).

| Deadline | Margin over must-accept at 4× (142.2 ms) | Margin over may-refuse at 4× (213.1 ms) | Honest rows killed at 4× | Slowdown at which the must-accept row is first killed | Slowest admitted attack (108.7 ms at 1×) killed from |
|---:|---:|---:|---|---:|---:|
| 250 ms | 1.76× | 1.17× | none | 7.0× | 2.3× slowdown |
| 500 ms | 3.52× | 2.35× | none | 14× | 4.6× |
| 569 ms (strict) | 4.0× | 2.67× | none | 16× | 5.2× |
| 2,000 ms (today) | 14× | 9.4× | none | 56× | 18× |

No deadline in the table refuses an honest row through the estimator: those limits refuse none. A frame
at two limits at once costs about 250 ms at 1× by construction, so at 4× an attacker's admitted frame can
cost about 1 s before the kill at any deadline up to that. `job_deadline` 2 s (kill 11-16 ms) and
`load_deadline` 30 s (reload of a HARD mirror 652-694 ms, 43×; V2_MAX 102-106 ms) keep their values.

### Tests

`cost.rs`: the list term is bounded per split (`list_split_bytes`, `drain_moves`), the hand-built rows
use the new formula, and the fresh 1 MB doc's replace-all 10,000 is over `max_bytes_moved` through the
scan term last-to-first (≥ 4.9 × 10⁹ bytes scanned) and 20× under first-to-last; the scan term stops
counting once over. `limits.rs`'s defaults test asserts the new values.

## D-082: apply deadline 600 ms

D-082 settled C7 from the EST-1 table above, and the D-064 conflict.

**The choice.** The default `YJS_APPLY_DEADLINE_MS` is **600 ms** (was 2,000 ms, D-068.1; Phase C's
250 ms before that). It stays env-tunable (D-069). The rule: C7 needs at least 4 × the largest
must-accept honest apply at 4× slowdown, 4 × 142.2 ms = 569 ms (undo select-all on the 50k-edit doc,
35.5 ms at 1×). 600 ms is the next round value above that, and it is 3.3× tighter than 2 s.

| Deadline | Margin over must-accept at 4× (142.2 ms) | Margin over may-refuse at 4× (213.1 ms) | Honest rows killed at 4× | Slowdown at which the must-accept row is first killed | Slowest admitted attack (108.7 ms at 1×) killed from |
|---:|---:|---:|---|---:|---:|
| 250 ms | 1.76× | 1.17× | none | 7.0× | 2.3× slowdown |
| 500 ms | 3.52× | 2.35× | none | 14× | 4.6× |
| 569 ms (strict C7) | 4.0× | 2.67× | none | 16× | 5.2× |
| **600 ms (D-082)** | **4.2×** | **2.8×** | **none** | **about 17×** | **5.5×** |
| 2,000 ms (D-068.1) | 14× | 9.4× | none | 56× | 18× |

At 600 ms an admitted attack frame burns at most 600 ms of apply-process CPU before the kill (D-048),
and the slowest one the limits admit (wideDelete(1.5M), 109 ms at 1×) is killed only on a machine
5.5× slower than the M1. `job_deadline` (2 s) and `load_deadline` (30 s) keep their values.

**D-064's list-term row is superseded (D-082.2).** On the chunked list `inFrameDeleteSplits(50k)` is
linear (36 ms; estimate 1.43 × 10⁹, under `max_bytes_moved` 4.9 × 10⁹), and C2 needs
`max_bytes_moved` ≥ 1.57 × 10⁹, so no valid limit refuses it. Its tests now assert that it is under every
limit and applied. The list-term refusal moves to `inFrameDeleteSplits(150k)`, measured at
**5.61 × 10⁹** bytes moved (list term 5,610,698,836; string term 300,000): over
`max_bytes_moved`, while its 150,000 structs and ranges are at or under the count caps and every other
term is under.

**The kill tests (D-082.3, then the planner's correction).** D-082.3 chose a last-to-first replace-all
over a fresh 1 MB document as the slow attack; the split-offset patch makes it apply in 10 ms, so the
kill tests now get a deterministic slow apply from a debug-only hook instead: see
[After the split-offset patch](#after-the-split-offset-patch-est-1-attempt-2).

### Tests

- `config.rs`: the `YJS_APPLY_DEADLINE_MS` default is 600 ms; `limits.rs`'s defaults test asserts it.
- `cost.rs`: `in_frame_delete_splits_50k_is_under_every_limit_and_applied` (under every limit, then
  applied: the text is 100,001 "a") and `in_frame_delete_splits_150k_is_over_by_the_list_term`.
- `validation.test.ts`: "inFrameDeleteSplits(50k) is under every limit: applied, saved and relayed" and
  "inFrameDeleteSplits(150k) is refused by bytes moved (the list term)".

## After the split-offset patch (EST-1, attempt 2)

yrs's fourth vendored patch (`vendor/yrs-split-offset.patch`, [yrs-split-offset.md](yrs-split-offset.md))
passes the item's UTF-16 length into the split, so an ASCII cut is O(1) and a non-ASCII one walks from
the nearer end (at most the smaller side). The last-to-first replace-all 10,000 over a fresh 1 MB doc
went from 6,586 ms to 10.3 ms, and descendingOriginSplits(50k) from 3,360 ms to 26.9 ms.

**The model.** The scan term, `SCAN_WEIGHT` and `CostReport::bytes_scanned` are removed (the field was
EST-1's own addition, read only by `crdt_bench`'s report, so no contract changes). The string term now
holds for any cut order: yrs makes the frame's origin and right-origin cuts first, in integration order,
then the delete set's, ascending (an IdSet). Per live string block (`cost.rs`, `split_units`):

- origin cuts: Σ min(left, right) over them ascending, × ⌈log₂(origin cuts in the block + 1)⌉. Ascending
  cuts copy the sum; any other order (bisecting is the worst) copies at most about the block once per
  halving level;
- delete-set cuts: each min(c − the cut before it among all cuts, end − c), summed once, since every cut
  before it is made by then. A delete-only frame (deleteSplits, inFrameDeleteSplits) keeps the linear
  term D-064 and D-066 describe;
- × min(3, ⌈utf8 / len⌉) bytes per unit, as before.

`cost.rs` tests: `the_string_term_bounds_a_bisecting_order` (a 20,000-cut bisecting frame over a 420k-char
block, ASCII and 2-byte: the estimator's term equals the formula and is ≥ the bytes yrs copies, which are
more than 4× the ascending copy), `the_string_term_bounds_random_orders` (3,000 random origin orders plus
ascending delete cuts), `the_order_factor_is_the_bit_length`, and
`a_replace_all_over_one_long_block_is_under_in_either_order` (replaces the two scan-term tests).
`shapes.ts` gains `bisectingOriginSplits(n, spacing, ch)`, and `fixtures.ts --calib` two rows (50k cuts over
1 MB, ASCII and 2-byte). `run.ts` no longer fits bytes moved on `freshReplaceAll` and the bisecting rows:
like descendingOriginSplits, they apply in the time of their items, not of their string term.

**Recalibration.** Two complete `run.ts --calib` runs (release build, `HEAVY_EXCLUSIVE=1`, 3 interleaved
rounds of fresh processes, medians), run A at load 2.01 / 2.42 / 4.15 during C1, run B at 2.93 / 6.22 /
8.13 (holds 2.69-6.69 and 2.80-2.87).

| Constant | k (run A / run B) | Rule value (A / B) | Kept | Note |
|---|---|---|---:|---|
| `max_bytes_moved` | 25.7 / 25.0 ps/B (inFrameDeleteSplits 50k: 36.9 / 35.8 ms) | 4.8 × 10⁹ / 5.0 × 10⁹ | 4.9 × 10⁹ | D-082.4's value; the worse run gives 4.8 × 10⁹, within the 3% run-to-run spread. ≥ 2 × honest 7.28 × 10⁸ either way; inFrameDeleteSplits(150k), 5.61 × 10⁹, is over both |
| `max_merge_moves` | 0.667 / 0.634 ns | 1.8 × 10⁸ / 1.9 × 10⁸ | 1.8 × 10⁸ | unchanged |
| `max_covered` | 72.8 / 72.7 ns | 1.7 × 10⁶ | 1.7 × 10⁶ | unchanged |
| `max_integration_steps` | 114.8 / 115.4 ns | 1.0 × 10⁶ | 1.0 × 10⁶ | unchanged |
| `bytes_per_struct` | heap 36.7 / 91.6 / 183.4 MiB at V2_MAX / 500k / HARD (both runs) | 191 | 191 | unchanged |

With the fitted limits, no honest row is refused and no admitted row applies in more than 125 ms (both
runs). The C6 keystroke on V2_MAX: total p50 47.2 ms, p99 53.9 ms (run A), all frames applied.

**C7.** Largest must-accept honest apply: **36.6 ms at 1×** (run A; 32.6 ms in run B), undo select-all on
the 50k-edit doc, so **146.3 ms at 4×**, and C7 needs **≥ 585 ms**. 600 ms still meets it (4.1× over the
honest apply at 4×), so the default stays **600 ms**; no round value under it meets the rule with margin.
The slowest admitted attack is still wideDelete(1.5M), 108.6 ms (killed from 5.5× slowdown at 600 ms).

**Finding: the non-ASCII walk costs more per byte than a copy.** The bisecting rows apply in 25.6 / 25.1 ms
(ASCII) and 39.5 / 37.3 ms (2-byte). The 2-byte row's extra 12-14 ms is the walk (`chars()` from the
nearer end) over about 1.6 × 10⁷ more estimated bytes, about 0.8 ns per byte, 30× the bytes-moved k. The
string term bounds the walk's bytes, not its time at k. Scaled to the largest such frame (a 6 MB 2-byte
block, 150k bisecting cuts), the walk is about 45 ms at 1×, so the frame stays well within the 600 ms
deadline, but its string term under-predicts it. A walk weight on non-ASCII blocks would close it; that
is the planner's call.

**The kill tests.** `worker.rs` has a test-only hook, compiled only with `debug_assertions`:
`YJS_TEST_APPLY_DELAY_MS=<ms>[:<min_bytes>]` makes the apply process sleep `ms` after PHASE (inside the
deadline) for updates of at least `min_bytes` bytes. The pool passes the variable to its children (whose
environment it clears) in debug builds only; `worker.rs`'s `the_apply_delay_hook_is_debug_only` asserts
the gate. `apply-process.test.ts`'s kill servers set `2000:100000` with `apply_deadline=600`, so the 1.3 MB
attack frame is killed while the base and the typing frames apply undelayed. The attack is Phase C's
`mergePairs` again, at 150,002 structs: on the chunked list its merge moves (1.2 × 10⁸) are under
`max_merge_moves`, so at 150,000 the default limits admitted it and "accepts an honest restore after a
reset" (which needs a refusal) timed out; two structs over `max_new_structs` it is refused before any apply.

## D-068 decisions

The owner's rule: limits must not refuse honest work on a machine 2-4× slower than the M1 these
numbers were measured on. WS-13b applied it (`limits.rs`, `config.rs`, `budget.rs`, `frames.rs`).

| Constant | WS-13 | **D-068** | Rule it now satisfies |
|---|---:|---:|---|
| `apply_deadline` | 250 ms | **2,000 ms** | C7: the largest must-accept honest apply (205 ms, replace-all 9,000 on 30k edits) is 822 ms at 4×, within 2 s, so honest work fits at more than 4× slowdown |
| `max_bytes_moved` | 3,125,000,000 | **25,000,000,000** | C2 at 2 s: ≥ 2 × honest (2.35 × 10¹⁰), and ≤ 2 s ÷ 30.3 ps/B = 6.6 × 10¹⁰ |
| `max_merge_moves` | 300,000,000 | **600,000,000** | C2 at 2 s: ≥ 2 × honest (5.5 × 10⁸), and ≤ 2 s ÷ 0.405 ns = 4.9 × 10⁹ |
| `YJS_MEMORY_BUDGET_MB` default | 1024 | **1536** | C5: 2 documents at HARD plus 8 at V2_MAX need 1,524 MiB |
| v2 budget charging | the whole frame after the parse | **reduce + estimate + apply** | C6: see below |

Every other limit keeps WS-13's value (`max_covered` and `max_integration_steps` stay sized to 125 ms,
so they hold with more margin at 2 s; `job_deadline` stays 2 s).

**v2 budget charging (D-068.3).** In v2 every keystroke frame carries the whole document: on a V2_MAX
document about 27 ms of JSON parse plus about 20 ms of scan (C6), which the copied session budget
throttled after about 26 s of typing at 1× (about 2 s at 4×). Now the session and identity budgets
are charged only what follows the scan: reduce, estimate, the mirror's and main's apply and the
replies (`budget::FrameParts::session_ms`). A frame with **nothing new** after reduction (a repeated
state) is charged its full time, parse and scan included, so re-sending one state is throttled like
Phase C's costly stream (1013, then 1008 on the third strike). The process-wide budget (AB:42-43) is
charged every frame's full time, and so is the identity's recorded spend that picks whom it sheds.
Node v2 in production today has no budget at all.

v3 frames (D-211) are incremental, so they are charged their own full time (parse, scan and the rest) to session
and identity; `YJS_V2_CHARGE` governs v2 sockets only. A diff sync for a resuming v3 socket is charged inside the
connect-sync charge and is capped at `DIFF_SYNC_MAX_BYTES` (32 KiB, D-226); above it the socket gets the shared full sync.

One consequence the unit tests show: a single typist at 4× on a V2_MAX document spends about
1,100 ms/s of whole frames, more than the process bucket's 700 ms/s refill. With nobody else spending,
the process bucket sheds that identity after about 25 s. At 1× it is about 275 ms/s and fits.

**The trade-off.** An attack frame can now burn up to 2 s of **apply-process** CPU before the kill
(D-048: the server's main loop and other documents' actors are not blocked). The first kill costs the
identity a full budget, and the second within 5 minutes starts the 5-minute cooldown (D-062, K2).

### Tunable on the VPS

Real environment variables, read at start-up with D-022's rules; `YJS_TEST_LIMITS` still applies on
top of them in tests.

| Variable | Default | Values | Bad value |
|---|---|---|---|
| `YJS_APPLY_DEADLINE_MS` | 600 (D-082; 2000 under D-068.1) | all ASCII digits after trimming, in ms; feeds `Limits::apply_deadline` | the default, as every integer variable |
| `YJS_MEMORY_BUDGET_MB` | 1536 | all ASCII digits after trimming | the default |
| `DIFF_SYNC_MAX_BYTES` | 32 KiB (32768), a constant in `ws/wire.rs`, not an environment variable | the largest diff a v3 resume may be answered with; it fits the 48 KiB per-socket charge (D-211, D-226) | not tunable |
| `YJS_V2_CHARGE` | `reduced` | `reduced` (D-068.3) or `full` (session and identity charged the whole frame: parse + scan + reduce + estimate + apply, Phase C's strict posture); trimmed, case-sensitive | the default, with a warning in the log |
| `YJS_PROCESS_BUDGET_CORES` | the machine's `available_parallelism` | an integer ≥ 1 after trimming (D-022); D-070 multiplies the process bucket by it: 2,000 ms capacity (D-093.3; 10,000 before PERF-1) and 700 ms/s refill per core, so 4 cores give 8,000 ms and 2,800 ms/s | the default, with a warning in the log |
| `YJS_LARGE_FRAME_MS` | 25 (D-093.2) | an integer ≥ 1 after trimming (D-022, D-090), in ms of predicted apply at 1×; feeds `Limits::large_frame_ms` | the default, with a warning in the log |

### Follow-ups (D-068.4, not in wave B)

- A cheaper v2 frame parse (27 ms per 7.8 MB of JSON today).
- A yrs patch that batches block-list inserts (honest replace-all is list-term-bound), with D-047 as
  precedent.
- Warming `KnownDeletes` at load (the first frame after a load re-sends every delete range).

### Tests

`limits.rs`'s defaults test asserts D-068's values, and a new test checks that the two env variables
feed `Limits` with `YJS_TEST_LIMITS` on top. `config.rs` tests each variable's default, a valid value
and bad values. `budget.rs` tests the three charging rules with the injected clock and measured parts,
and that `full` charges the parse and scan. `tests/parity/test/ws/budget.test.ts` adds three
Rust-only rows on a 1.2M-character document with the budgets shrunk to a tenth: an honest typist
sending 40 whole-state keystrokes is never told to slow down, the same typist under
`YJS_V2_CHARGE=full` is, and a client re-sending one state gets 1013, 1013, then 1008. No parity test
relied on the 250 ms default deadline: the ones that need a short deadline already set it with
`YJS_TEST_LIMITS` (`apply_deadline=…`).

## Machine, build and method

- Apple M1 Pro, 8 cores, 16 GiB, macOS 26.2. Release build (`cargo build --release`) of
  `examples/crdt_bench` and the server, with the vendored yrs 0.28.2 plus D-047's split patch and the
  inspect patch.
- Every process ran under `bash .swarm/heavy.sh` (one heavy job on the machine at a time), started by
  `tests/parity/crdt-bench/run.ts --calib` (in `apps/server/scripts/crdt-bench/` at the time):
  ```
  cd tests/parity
  node --import tsx crdt-bench/fixtures.ts "$FIX" && node --import tsx crdt-bench/fixtures.ts "$FIX" --calib
  bash ../../.swarm/heavy.sh node --import tsx crdt-bench/run.ts --fix "$FIX" --calib
  ```
  It runs 3 rounds, each round running every scenario once in a fresh process, so a change of load
  spreads over all scenarios. It samples the 1-minute load average before each process. Every time
  below is the median of the 3 processes.
- Two complete runs. **Run 1:** load 1.47-2.97 (median 1.91) during C1, and 1.47-1.65 during the
  holds. **Run 2:** another job was finishing when it started, so load was 26.3 for the first few C1
  processes, then fell to 1.8-3.8 (median 3.67), and was 2.1-2.5 during the holds. The two runs agree
  within 5% on every row that sets a number (for example, wideDelete(3M) took 196 ms and 205 ms,
  rightNullEarlyOrigin 4,819 ms and 4,841 ms, replace-all 9,000 200 ms and 205 ms). Where they
  differ, the worse value is used.
- **Slowdown assumption (planner, from CI on PR #12).** CI's Linux runners and the production VPS
  are 2-4× slower than this machine, so honest work is checked at **4× its time here**. Attacks need
  no such factor: they are bounded by the 250 ms deadline and the kill, and a slower machine costs
  the attacker more, not us.

### What `crdt_bench` measures (new modes)

- `estimate <dir>` (C1). The doc is loaded from `base.bin` and the prelude is applied. Then, for each
  measured frame, the server's own code runs against main, through the library API with no shim:
  `scan::scan_update_v1`, then `scan::reduce` with the delete ranges known so far, then
  `cost::estimate`, which returns the `CostReport` with no caps. After that the **reduced** update is
  applied and timed, as the actor applies it: decode, `apply_update` and commit in one write
  transaction, as `crdt_bench`'s other modes do.
- `keystroke <dir>` (C6). A tab holding the V2_MAX document types 201 keystrokes, captured in Yjs at
  random places (seed 99, client 77777, as Phase C's `keystrokeCost`). After each one it sends its
  **whole state** as a v2 text frame `{"type":"update","data":[…]}`. Each frame is timed through
  `protocol::parse_client_frame`, then `validate::admit` (scan, reduce, counts, ownership, the
  estimate) with the default limits, then the apply on a mirror doc and on main.
- `reload <dir> <server>` (C7). An `ApplyPool` of the real worker (`typst-editor-server
  --collab-worker`) loads the document. A 6 MB paste is killed by a 1 ms apply deadline, the pool then
  answers `Missing`, and the mirror is loaded again (respawn and reload).
- `hold` (C5) is unchanged: live heap (a counting allocator) and RSS after loading a document.
- `fixtures.ts --calib` writes C1's cases: every row of Phase C's `CASES`
  (`perf/phase-c:apps/server/scripts/measure-apply-cost.ts:584-632`), in its order, built by
  `shapes.ts`. It also writes C3's sizes, the V2_MAX document with its keystrokes, and a document at
  HARD. The default `generate()` and the default `run.ts` output are unchanged.

## C1-C2: cost bounds (§3.2)

**Fit.** Each attack row is charged to the term Phase C built it for:

| Term | Attack rows |
|---|---|
| covered | wideDelete |
| merge moves | mergePairs, oneRangeMerges, exactRangeMerges |
| bytes moved | frontSplits, twoFrameDeleteSplits, inFrameDeleteSplits |
| new ranges | deleteSplits (with the patch, its bytes moved are about 2 per range, D-064) |
| integration steps | twoFrame, accumulated, chainInGap, rightNullEarlyOrigin |
| new structs | deletedChain, mergeBack (yrs has no merge-backs, K1) |
| none | descendingOriginSplits (not estimated, K1) |

Each honest frame is charged to its dominant term under the attack fit. k is the worst apply ms per
unit over the frames charged to the term. Frames under 5 ms are left out, because their time is fixed
overhead.

**Rule.** L = 125 ms / k, floored to 2 significant digits. 125 ms is half the 250 ms apply deadline,
so a frame with two terms at their limits still applies within the deadline. Two checks follow:

- §3.6: L ≥ 2 × the largest honest value. Honest means the rows Phase C requires to be accepted.
  Phase C allows select-all delete and the D-033 batches to be refused and recovered
  (phase-c-for-rust.md), so they are listed apart.
- The planner's slowdown check: that honest row's apply × 4 ≤ 250 ms.

`run.ts --calib` prints this table ("C1/C2 fit"). These are run 2's figures, the worse of the two runs:

| Constant | Old | **New** | k (worst row) | 250 ms / k | Largest must-accept honest | 2 × honest | Its apply × 4 | Margin / verdict |
|---|---:|---:|---|---:|---|---:|---:|---|
| `max_covered` | 800,000 | **1,800,000** | 68.4 ns/block (wideDelete 3M; run 1 65.4) | 3.66 M | 19,557 (restore) | 39,114 | 36 ms | at L, 123 ms (2.0× under the deadline); 92× the honest maximum; select-all 330k (may refuse) 221,545 is 8× under |
| `max_integration_steps` | 1,000,000 | **1,000,000** | 117 ns/step (rightNullEarlyOrigin 2k; chain-in-gap 59, siblings 32-63) | 2.14 M | 71,689 (undo select-all, 50k) | 143,378 | 363 ms | at L, 117 ms (2.1×); 14× the honest maximum. The undo row is slow because of bytes moved, not steps (see below) |
| `max_bytes_moved` | 3,125,000,000 | **3,125,000,000 (unresolved)** | 30.3 ps/B (undo select-all 50k; attacks 19-20 ps) | 8.25 G | 11,737,881,369 (replace-all 9,000 on a 30k-edit doc) | 23.5 G | 822 ms | **no value fits**: the rule gives 4.1 G, but 2 × honest is 23.5 G |
| `max_merge_moves` | 300,000,000 | **300,000,000 (unresolved)** | 0.405 ns/move (merge groups 75k; run 1 0.386) | 617 M | 273,793,477 (replace-all 9,000 on a 30k-edit doc) | 548 M | 822 ms | **no value fits**: the rule gives 3.0-3.2 × 10⁸, but 2 × honest is 5.5 × 10⁸ |
| `max_new_structs` (Phase C, D-066.1) | 150,000 | 150,000 | 572 ns/struct (undo select-all 10k; deletedChain 186, mergeBack 316) | 437 k | 71,689 (undo 50k) | 143,378 | 363 ms | at the cap, 86 ms (2.9× under); at 4×, 343 ms, so killed rather than applied |
| `max_new_ranges` (Phase C, D-066.1) | 250,000 | 250,000 | 542 ns/range (deleteSplits 500k) | 461 k | 9,768 (replace-all 10,000) | 19,536 | 446 ms | at the cap, 135 ms (1.85× under; above the 125 ms half); at 4×, 542 ms, so killed |
| `LIST_ELEMENT_BYTES` (cost.rs) | 24 | 24 | – | – | – | – | – | It is a size, not a time: yrs's list element is `UnsafeCell<Block>`, which holds `Box<Item>` or a 16-byte `BlockRange` plus a tag, so 24 B. The time per byte is in k above |

Check against every C1 row with these limits (counts at Phase C's caps):

- Admitted rows whose apply passes 125 ms: only `descendingOriginSplits(50k)`, at 3,812 ms. It is not
  estimated (K1, HO:48), so it is admitted and then killed by the 250 ms deadline (D-046.3).
- `deleteSplits(100k)` (D-066.1's under-cap row) applies in 48 ms in the release build, and
  `deleteSplits(500k)` in 271 ms (it is refused by the range count). `inFrameDeleteSplits(50k)`
  estimates 3.0 × 10¹⁰ bytes moved, so it is over any limit above.
- Honest rows refused at the "New" values:
  - e. replace-all 10,000, by bytes moved (4.41 × 10⁹; apply 112 ms);
  - replace-all 9,000 on a 30k-edit doc, by bytes moved (1.17 × 10¹⁰; apply 205 ms);
  - select-all delete on 100k and 330k structs (may refuse), by merge moves (5.3 × 10⁸ and
    5.8 × 10⁹; apply 124 ms and 1,283 ms).

  undo select-all 50k is admitted, but its 2.99 × 10⁹ bytes moved are 96% of `max_bytes_moved`.

**Unresolved (C2, the planner decides).** yrs is genuinely slow on honest replace-alls: the list
term (24 B × the blocks after each insert) measures their time correctly, at 17-25 ps/B. Every bytes
limit that keeps an attack frame within the deadline also refuses replace-all 10,000 (Phase C requires
it to be accepted) and replace-all 9,000 on a 30k-edit doc. Under v2 such a refusal resets the
document (D-051). The options are not mine to pick:

- (a) Keep a safe bound (4.1 × 10⁹) and accept that large replace-alls reset the document.
- (b) Raise the bound to 2.35 × 10¹⁰ and rely on the deadline and the kill for attack frames up to it.
  That is the same outcome as (a) for those frames: a reset.
- (c) Make replace-all cheaper in yrs. One way is to batch the block-list inserts, a patch like
  D-047's.

The merge moves conflict comes from the same honest row. Leaving the placeholders as they are keeps
today's behaviour.

## C3-C4: V2_MAX, SOFT, HARD (§3.4)

C3 builds `fragmentedTo(N)` for N = 25k…250k and measures its v1 bytes, the length of
`JSON.stringify(Array.from(update))` and its structs (Yjs's count):

| N | structs | v1 bytes | JSON length |
|---:|---:|---:|---:|
| 175,000 | 175,564 | 2,083,352 | 6,811,245 |
| **200,000** | **200,221** | 2,389,334 | **7,806,117** (≤ 8 MiB = 8,388,608) |
| 225,000 | 226,165 | 2,711,607 | 8,854,584 (> 8 MiB) |

Smaller N scale linearly, at about 39 B of JSON per struct.

| Constant | Old | **New** | How | Margin |
|---|---:|---:|---|---|
| V2_MAX (not a constant) | – | 200,221 structs | the largest N whose whole-state JSON fits 8 MiB | between N = 200k and 225k; the 8 MiB cap itself lies at about 214k structs |
| `soft_structs` | 750,000 | **600,663** | 3 × V2_MAX | the largest honest v2 document is ≤ ⅓ SOFT (HO:139) |
| `hard_structs` | 1,250,000 | **1,001,105** | 5 × V2_MAX | – |

Exact multiples are kept: 600,000 would put V2_MAX above ⅓ SOFT.

## C5: bytes per struct and the memory budget (§3.4)

`crdt_bench hold`, 3 processes per document (heap is the counting allocator's live bytes; text is
ASCII, 1 B per char):

| Document | structs | text bytes | heap | RSS | (heap − text) / structs |
|---|---:|---:|---:|---:|---:|
| V2_MAX | 200,221 | 327,273 | 41.1 MiB | 63.4 MiB | **213.6 B** |
| 500k fixture | 500,017 | 823,289 | 98.1 MiB | 145.7 MiB | 204.2 B |
| at HARD | 1,001,432 | 1,643,592 | 196.5 MiB | 285.2 MiB | 204.1 B |
| none | 0 | 0 | 0.0 MiB | 5.8 MiB | – |

| Constant | Old | **New** | How | Margin |
|---|---:|---:|---|---|
| `bytes_per_struct` (B_STRUCT) | 200 | **214** | the worst of the three, rounded up | heap only. RSS is 1.45-1.55× the heap: allocator slack, which `est` does not count |
| `YJS_MEMORY_BUDGET_MB` default | 1024 | 1024 (D-058.4) | – | **rule fails, see below** |

**C5 check (fails).** est = 2 × (structs × 214 + text) + the cached sync bytes (taken as the v1 size):

- a document at HARD: 2 × (1,001,105 × 214 + 1,643,592) + 12,392,128 = 423.6 MiB;
- a document at V2_MAX: 2 × (200,221 × 214 + 327,273) + 2,389,334 = 84.6 MiB.

2 at HARD plus 8 at V2_MAX come to **1,524 MiB, more than 1024**. Within 1024 MiB fit 2 at HARD
plus 2 at V2_MAX (1,016 MiB), or 1 at HARD plus 7 at V2_MAX (1,016 MiB). Holding the rule's mix
needs a budget of about 1,525 MiB, or HARD at about 2 × V2_MAX. Both contradict a decided value
(D-058.4's 1024; C4's 5×), so this is reported, not chosen. In RSS, the true footprint is about
1.5× est's struct part.

## C6: budgets on a keystroke (§3.3, K3: copied, checked here)

`crdt_bench keystroke` on the V2_MAX document: 200,545 structs, a 2.39 MB frame and 7.82 MB of JSON
text. Each frame costs (ms, p50 is the median of the 3 runs, p99 the worst run):

| Part | Run 1 p50 / p99 | Run 2 p50 / p99 |
|---|---:|---:|
| parse (JSON) | 27.0 / 28.6 | 27.5 / 30.3 |
| admit (scan, reduce, estimate) | 19.9 / 22.3 | 20.3 / 24.5 |
| apply, mirror | 0.02 / 0.07 | 0.03 / 0.14 |
| apply, main | 0.005 / 0.04 | 0.007 / 0.07 |
| **total** | 47.0 / 50.5 | 47.8 / **55.6** |

All 603 frames were admitted. The first frame after a load re-sends every delete range (the server
knows none yet): 44,066 new ranges, 65,915 covered, 90 ms. That is far under every limit.

| Constant (Phase C, K3) | Value | Rule (p99 55.6 ms) | Required at 1× | Required at 4× | Verdict |
|---|---:|---|---:|---:|---|
| `session_refill_ms` | 200 /s | ≥ 2 × 20/s × p99 | 2,226 | 8,903 | **fails** |
| `session_capacity_ms` | 2,000 | ≥ 10 × p99 | 556 | 2,226 | fits at 1×; **fails at 4×** |
| `identity_refill_ms` / `identity_capacity_ms` | 600 / 6,000 | 3 × session | 6,677 / 1,669 | 26,709 / 6,677 | refill **fails** |
| `process_*` | 10,000 / 700 | – | – | – | – |

The numbers stay Phase C's (K3); the conflict is reported. In v2, every keystroke frame carries the
whole document, so its cost grows with the document: about 0.28 µs per struct, mostly the JSON parse
and the scan. A typist at 5 frames/s on a V2_MAX document spends 278 ms/s (1,112 at 4×) against a
200 ms/s refill. The 2,000 ms capacity runs out after about 26 s of steady typing (about 2 s at 4×),
and then the server answers 1013 "slow down". With the copied budgets, honest typing passes the rule
only on documents up to about 18k structs (about 4.5k at 4×). This is the K3 check the plan asked for.
The fix (budgets that scale, a cheaper v2 parse, or v3's incremental frames) is the planner's call.

## C7: deadlines (§2.5)

| Constant | Old | **New** | Measurement | Verdict |
|---|---:|---:|---|---|
| `apply_deadline` | 250 ms | 250 ms (unresolved) | largest must-accept honest apply: 205 ms (replace-all 9,000 on 30k edits); then 112 ms (replace-all 10,000), 91 ms (undo 50k) | the rule wants ≥ 4 × 205 = 821 ms (≥ 3,286 ms at 4×) and ≤ 250 ms: **no value fits**. It would need the largest honest apply ≤ 62 ms (≤ 15.6 ms at 4×). At 4×, those three honest rows are killed by 250 ms |
| `job_deadline` | 2 s | 2 s | kill: 10.9 ms (V2_MAX), 16 ms (HARD); the apply deadline plus the process kill | fits |
| `load_deadline` | 30 s | 30 s | respawn and reload of a mirror: 116 ms at V2_MAX, 899 ms at HARD; a cold first load is 123 ms and 909 ms | 33× at HARD (8× at 4×) |

`large_structs` (500k), `quarantine_for`, `idle_drop` and `idle_drop_pressure` have no rule in §3.6
and are unchanged.

## Not re-measured (copied, not Yjs internals; §8.2 R4)

These are copied: 2³¹ and 4 clients, 8 claims, the reset window of 10 s, the slow log of 1 s, 5
restores per 10 s, the 8 MiB message and sync buffer, `kills_to_cooldown` 2 (K2), and the budgets
(K3, checked in C6).

## Tests

No test relied on a replaced placeholder. `limits.rs`'s defaults test now asserts the new
`max_covered`, `bytes_per_struct`, `soft_structs` and `hard_structs`. `cost.rs` asserts `max_covered
≥ 2 × 222,000`, which still holds. The parity tests that need small limits set `YJS_TEST_LIMITS` and
are unaffected.

## Re-measure on the Linux VPS

Not done yet. On the VPS, with the release build and nothing else running:

1. Build the server you want to measure, then get the tool from the last commit that has it. If anything under
   `rust-server/src/ws` or yrs changed since, copy the commit's `rust-server/examples/crdt_bench.rs` into the new tree and
   build the example there, because it links the server's own code:
   ```
   export FIX=/tmp/crdt-bench   # an empty folder
   git worktree add ../bench 7fd0a94 && cd ../bench && pnpm install
   cargo build --release --manifest-path rust-server/Cargo.toml --example crdt_bench
   cd tests/parity
   node --import tsx crdt-bench/fixtures.ts "$FIX" && node --import tsx crdt-bench/fixtures.ts "$FIX" --calib
   node --import tsx crdt-bench/run.ts --fix "$FIX" --calib \
     --bin <release crdt_bench> --server-bin <release server>   # absolute paths
   ```
   Results go to `$FIX/calib-results.json`. `run.ts` was written on macOS: it starts each run with `/usr/bin/time -l`.
   On Linux install GNU time, change `-l` to `-v` (`run.ts:49`) and read `Maximum resident set size (kbytes): N`
   instead of `N maximum resident set size` (`run.ts:68`), times 1,024: GNU
   time counts in kilobytes, macOS in bytes.
2. Compare the slowdown against this machine. If any k is more than 4× this file's value, the 4×
   assumption is wrong: recompute L = 125 ms / k for `max_covered` and `max_integration_steps`.
3. Check the count caps' time (150k structs, 250k ranges) against the apply deadline (2 s, D-068).
4. Check the C6 keystroke p99 against the session and identity buckets (since D-068.3, its reduce,
   estimate and apply part), and its whole time against the process bucket.
5. Check `bytes_per_struct` and RSS / heap under glibc (macOS's allocator differs), and set
   `YJS_MEMORY_BUDGET_MB` from the host's free memory and C5's per-document estimates.
6. Measure the reload of a HARD mirror against `load_deadline`.

## D-092 and D-093 (PERF-1)

WS-14 attempt 3 measured RSS at about 2 × the memory ledger and honest typists shed under a sustained
attack at 4×. The decisions and what they set:

**D-092: the ledger counts mirror copies.** Each live document is held twice (D-048: the actor's document
and its lockstep mirror in an apply process). The ledger now counts a document's estimate
(`estimate_bytes` plus its cached sync) once, and once more while its mirror is loaded
(`Usage::total`; `Mirror::last_used` is Some exactly while the pool holds the mirror, and the actor
reports it after every load, prove and drop). Relief keeps its order (unload documents with no socket,
then drop idle mirrors, then refuse growth of the largest); unloading frees both copies, dropping a mirror
frees one estimate. `bytes_per_struct` stays 191: with the mirrors counted, the memory row's RSS is within
the idle server + the budget × 1.6, so it was not re-measured.

**D-093.1: a frame is charged its own apply.** The apply process measures each job from its read to the
commit and returns it in APPLIED (`own µs`). The actor's frame time minus (the prove call − the worker's
own time) is what the session and identity are charged (with D-068.3's split) and what the identity's
spend record counts; the wait for the apply slot and the pipe (`FrameParts::wait_ms`) is charged to the
process bucket only.

**D-093.2: `large_frame_ms` = 25 ms at 1× (`YJS_LARGE_FRAME_MS`).** A frame's predicted apply is the
largest of its estimate's terms times that term's k from the EST-1 table above (each k was fitted on a row
the term dominates, so the largest product predicts the whole; a sum would count one cost several times):

| Term | k (1×) | Term at 25 ms |
|---|---:|---:|
| bytes moved | 25.2 ps/B | 9.9 × 10⁸ |
| merge moves | 0.682 ns | 3.7 × 10⁷ |
| covered blocks | 72.5 ns | 345 k |
| integration steps | 116 ns | 216 k |
| new structs | 496 ns | 50.4 k |
| new ranges | 1,083 ns | 23.1 k |

A frame predicted over 25 ms is applied in LARGE (or quarantine); if its document's mirror is on a small
slot, the pool drops it there, marks the document heavy and answers `Missing` (charged to nobody, as a
LARGE move by struct count); the actor reloads the mirror, which goes to LARGE, and proves the frame there.
The document stays in LARGE until it is dropped. 25 ms is about a fifth of the 125 ms each limit stands for:
keystrokes, pastes and the 10k replace-all (about 20 ms predicted) stay on their small slot; undo select-all
on a 50k-edit document (71,689 new structs, 35.6 ms predicted), mergePairs(150k) and the other admitted attack
shapes near a limit go to LARGE.

**D-093.3: process capacity = cores × 2,000 ms**, refill cores × 700 ms/s (unchanged). A load of one
core-second per second per core beyond the refill drains it in 2 s (`d093_overload_is_detected_within_about_2_s_of_saturation`;
10 s with the old 10,000). Shedding picks the identity with the most own time (D-093.1) in the last 10 s.


## Every operator-facing environment variable (L0)

One table. All are read once at start-up (D-022). Unless the row says otherwise, a value is all ASCII
digits after trimming and an integer >= 1; anything else (empty, 0, a sign, a fraction, a suffix, too big)
warns in the log and keeps the default, as D-090 does. Every default is the number the code had before L0.
Variables marked "Limits" can also be overridden by field name in the Rust-only test hook `YJS_TEST_LIMITS`
(`field=value`, comma separated; durations in ms): the field is the name in the third column. The
Limits-backed ones are the `Limits` fields; `Config` holds the rest.

| Variable | Default | Unit | Decision | Raising / lowering it |
|---|---|---|---|---|
| `TRUSTED_PROXIES` | `127.0.0.1,::1` | comma-separated IPs and CIDRs | D-121.5 | Peers whose `X-Real-IP` is believed as the client IP (rate limits, socket caps, the reader gate). Under the compose port publish (`127.0.0.1:<port>`) the container sees the Docker bridge gateway (production measured `172.18.0.1`), not loopback: set it to that gateway (`docker network inspect <network> --format '{{(index .IPAM.Config 0).Gateway}}'`), keep the port published on `127.0.0.1` only (else anyone reaching it can forge `X-Real-IP`), and optionally pin the compose network's subnet so the gateway stays stable (operator choice; recreates the network). Otherwise every client behind the proxy shares its IP. A bad entry stops start-up. |
| `MALLOC_ARENA_MAX` | `2` in docker-compose.yml | arenas | D-123 | Read by glibc, not by the server. Fewer arenas return freed memory to the OS sooner (lower RSS after large frames); more arenas reduce allocator lock contention. |
| `YJS_MEMORY_BUDGET_MB` | 1536 | MiB | D-058.4, D-068.2 | The live documents' memory ledger. Raise it only with the machine's RAM; lower it to shed and compact earlier. |
| `YJS_SHED_LAG_MS` | 0 (off) | ms | D-220, D-223 | Event-loop lag shedding. When above 0, a probe thread measures how late a 20 ms sleep wakes (median over 1 s); a median at or above this value held for 2 s makes the heaviest expensive sender shed, as if the process bucket were in debt (cheap-only senders are never shed by lag). 0 starts no probe. Turning it on in production is the owner's call after a 2-core VPS run. |
| `YJS_PROCESS_BUDGET_CORES` | the machine's cores | cores (>= 1) | D-070 | Multiplies the process time bucket (2,000 ms capacity and 700 ms/s refill per core). Set it to the cores the container really gets. |
| `YJS_APPLY_WORKERS` | 0 = auto, min(2, cores - 1) | processes | D-058.4 | Small apply-process slots. More run more frames in parallel and use more memory. 0 is valid (auto). |
| `YJS_APPLY_DEADLINE_MS` | 600 | ms | D-082.1 | A frame's apply is killed past this. Lower tightens the attack bound; raise only if honest large documents are killed. 0 is valid as before L0. |
| `YJS_LARGE_FRAME_MS` | 25 | ms of predicted apply | D-093.2 | A frame predicted over this is applied in the LARGE process. Lower sends more frames to LARGE. |
| `YJS_V2_CHARGE` | `reduced` | `reduced` or `full` | D-068.3 | `full` charges session and identity budgets the whole frame (stricter). Anything else warns and keeps `reduced`. |
| `YJS_RESTORE_WINDOW_MS` | 10000 | ms | D-055 | The window over which restores are counted (5 restores close the socket 1013). 0 is valid. |
| `YJS_SYNC_BUFFER_BYTES` | 8388608 | bytes | D-055 | Queued bytes past which a socket is closed 1013. Raise for slow clients with large documents. 0 is valid. |
| `YJS_SAVE_DEBOUNCE_MS` | 5000 | ms | D-055 | Delay between the last edit and the save to disk. |
| `YJS_GC_MS` | 60000 | ms | D-055 | Interval of the document garbage collection. |
| `YJS_SOCKET_INFLIGHT_BYTES` | 16 MiB | bytes | D-080, D-090 | Frame bytes queued or in process per socket (Limits `socket_inflight_bytes`). Lower: a socket's sender waits sooner. |
| `YJS_DOC_INFLIGHT_BYTES` | 32 MiB | bytes | D-080, D-090, D-219 | The same per document (`doc_inflight_bytes`). One eighth of it (4 MiB at the default) is a separate lane for frames of at most 64 KiB, so a keystroke never waits behind 8 MiB acquires; the total is unchanged. |
| `YJS_PROCESS_INFLIGHT_BYTES` | 256 MiB | bytes | D-080, D-090, D-117.2, D-126, D-219 | The same per process (`process_inflight_bytes`), capped at the memory budget / (2 × `YJS_INFLIGHT_LEDGER_WEIGHT`): 96 MiB at the defaults (D-126). One eighth of the cap (12 MiB at the defaults) is the small-frame lane (D-219), carved out of it, not added. |
| `YJS_INFLIGHT_LEDGER_WEIGHT` | 8 | times | D-117.1 | A frame in flight counts this many times its bytes in the memory ledger (`inflight_ledger_weight`; parse, scan, reduce and estimate hold about 7x its text). Raise for a safer ledger, lower to admit more frames. |
| `YJS_BINARY_FRAME_FACTOR` | 4 | times | D-216, D-222 | A v3 binary frame is charged this many times D-117.1's `YJS_INFLIGHT_LEDGER_WEIGHT` x its length in the in-flight permits and the ledger once it holds its permits (while it waits it counts 1 x its length, D-222 amendment) (`binary_frame_factor`); text frames and the 1009 size check use the real length. A measured adversarial 8 MB binary frame peaks at 28 x its size against the 8 x the weight assumes, so 4 x 8 = 32 x covers it. |
| `YJS_AWARENESS_BURST_BYTES` | 8 MiB | bytes | D-080, D-090 | Awareness bytes a socket may send in a burst (`awareness_burst_bytes`). |
| `YJS_AWARENESS_REFILL_BYTES` | 65536 | bytes per second | D-080, D-090 | Awareness bytes refilled per second (`awareness_refill_bytes`). |
| `YJS_READER_IP_BURST` | 120 | connects | D-094 | Reader connects per client IP in a burst (`reader_ip_burst`). Raise for many viewers behind one NAT. |
| `YJS_READER_IP_REFILL_PER_S` | 3 | connects per second | D-094 | Refill of that bucket (`reader_ip_refill_per_s`). |
| `YJS_READER_POOL_PCT` | 25, at most 100 | percent | D-094 | The reader pool's share of the process bucket (`reader_pool_pct`); a larger value is cut to 100. |
| `YJS_READER_MAX_MESSAGE_BYTES` | 262144 | bytes | D-101 | A read-only socket's max message and frame (`reader_max_message_bytes`); oversize closes 1009. Keep it above the web client's reader frames (70 KiB in the shared parity row). Writers keep 8 MiB. |
| `YJS_WS_READ_BUFFER_BYTES` | 16384 | bytes | D-102 | tungstenite's per-socket read buffer (`ws_read_buffer_bytes`). Lower saves memory per socket; raise for fewer reads. |
| `YJS_WS_FRAGMENT_BYTES` | 32768 | bytes | D-102 | Messages over this go out as fragments (`ws_fragment_bytes`); a socket holds one fragment beyond the shared message. A connect sync counts one fragment of its shared data as queued, so keep it well below `YJS_SYNC_BUFFER_BYTES`. |
| `YJS_SOCKET_OVERHEAD_BYTES` | 49152 | bytes | D-102 | Each socket's ledger charge (`socket_overhead_bytes`). |
| `YJS_PARTIAL_FREE_BYTES` | 65536 | bytes | D-101 | Partial-frame bytes a socket holds without drawing from the partial budgets (`partial_free_bytes`). |
| `YJS_PARTIAL_BUDGET_BYTES` | 256 MiB | bytes | D-101 | The process budget of partial bytes above the free ones (`partial_budget_bytes`); full means TCP backpressure, never failure. |
| `YJS_PARTIAL_IP_BYTES` | 16 MiB | bytes | D-121.2c (D-101 said 64 MiB) | One client IP's share of that budget (`partial_ip_bytes`). |
| `YJS_STALL_MIN_BYTES` | 16384 | bytes | D-101, D-102 | While a message is partial (read) or output is pending (write), at least this many bytes must move per stall window (`stall_min_bytes`), or the connection is dropped without a close frame. One value for both directions. |
| `YJS_STALL_MS` | 30000 | ms | D-101, D-102 | The stall window (`stall_window`), for both directions. |
| `YJS_PARTIAL_MAX_MS` | 120000 | ms | D-121.2a | An unfinished message's lifetime from its first byte (`partial_max_lifetime`). |
| `YJS_PARTIAL_EVICT_AGE_MS` | 2000 | ms | D-121.2b | An unfinished message at least this old may be evicted to satisfy another draw (`partial_evict_age`). Victim order: holders under the 32 KiB/s floor over the last 2 s first (the IP holding the most drawn bytes, then the slowest overall rate; D-130, D-134.1); among holders at or above the floor the lowest recent rate first (D-208). Residual: attackers each trickling faster than an honest upload can still evict it, at a bandwidth cost of (IPs x the honest rate). |
| `YJS_PARTIAL_PROGRESS_FLOOR_BYTES_PER_S` | 32768 | bytes per second | D-134.1 | An unfinished message arriving at least this fast is evicted only when no slower one is left. |
| `YJS_MAX_SOCKETS_PER_IP` | 256 | sockets | D-104 | Per client IP, refused 1013 (`max_sockets_per_ip`). |
| `YJS_MAX_SOCKETS_PER_IDENTITY` | 64 | sockets | D-104 | Per account; shared link identities are exempt (`max_sockets_per_identity`). |
| `YJS_MAX_SOCKETS_PER_PROJECT` | 1000 | sockets | D-104, D-121.6 | Link sockets per project (`max_sockets_per_project`). |
| `YJS_READER_MISSING_DOCS` | 4 | documents | D-104 | Live documents a reader may hold for paths missing on disk (`reader_missing_docs`); the next closes 1008. |
| `YJS_WRITER_MISSING_DOCS` | 16 | documents | D-116 | The same for writers (`writer_missing_docs`), closed 1013. |
| `YJS_MAX_DOCS_PER_IDENTITY` | 64 | documents | D-104, D-116 | Distinct live documents per shed key (`max_docs_per_identity`). |
| `YJS_MAX_DOCS_PER_SHARED_IDENTITY` | 256 | documents | D-104, D-116 | The same for shared link identities (`max_docs_per_shared_identity`). |
| `YJS_MAX_LIVE_DOCS` | 2000 | documents | D-104 | Process live documents (`max_live_docs`), refused 1013 "Server busy". |
| `YJS_DOC_OVERHEAD_BYTES` | 65536 | bytes | D-104 | Each live document's ledger charge (`doc_overhead_bytes`). |
| `YJS_DOC_FAIR_SHARE_DIV` | 8 | divisor | D-116 | One key holds at most `YJS_MAX_LIVE_DOCS` / this (`doc_fair_share_div`). |
| `YJS_DOC_HEADROOM_PCT` | 90, at most 100 | percent | D-116 | Above this share of the live-document cap only light keys open new documents (`doc_headroom_pct`). |
| `YJS_DOC_LIGHT_USER_DOCS` | 8 | documents | D-116 | A key holding fewer than this is "light" (`doc_light_user_docs`). |
| `YJS_PRESENCE_COALESCE_ABOVE` | 32 | members | D-105 | Up to this many members, every join and leave is broadcast at once (`presence_coalesce_above`). |
| `YJS_PRESENCE_FLUSH_MS` | 250 | ms | D-105 | Above that, one trailing broadcast at most this often (`presence_flush_every`); its time is charged to the process bucket. |
| `YJS_HISTORY_QUEUE_MAX` | 64 | jobs | D-108.2 | History jobs queued per document before a save merges into the last one (`history_queue_max`). |
| `YJS_HISTORY_QUEUE_MAX_BYTES` | 67108864 (64 MiB) | bytes | D-135 | Text bytes queued in one document's history queue; over it jobs merge as with `YJS_HISTORY_QUEUE_MAX`. |
| `YJS_HISTORY_PROCESS_MAX_BYTES` | 134217728 (128 MiB) | bytes | D-209 | Text bytes queued in all documents' history queues together (`history_process_max_bytes`); over it a Save merges into the last queued Save, a Restore into the last queued Restore, else the job is dropped with a WARN (the file write is unaffected). Counted in the memory ledger. |
| `YJS_TRIM_RELEASE_BYTES` | 64 MiB | bytes | D-123, D-221 | The ledger falling this far below its peak triggers `malloc_trim` (Linux only); Config only. Also the apply processes' threshold: they get it through their cleared environment and parse it by the same rule (D-221). |
| `YJS_TRIM_CHECK_MS` | 10000 | ms | D-221 | How often the server reads the ledger for the trim check; Config only. |
| `ACCESS_SWEEP_MS` | 15000 | ms | D-405 | How often sockets on an expired sign-in or an unusable share link are closed; Config only. |
| `SHARE_LINK_MINT_PER_HOUR` | 60 | links per account per hour | D-107 | Over it: 429 with Retry-After; Config only. |
| `SHARE_LINK_MINT_PER_DAY` | 500 | links per account per day | D-107 | The same over a day; Config only. |
| `SHARE_LINK_MAX_ACTIVE` | 100 | links per account | D-107 | Active share links an account may hold; Config only. |
| `ACCOUNT_QUOTA_MB` | 1024 (0 = off) | MiB | D-440, D-443 | Disk an account may use: the bytes on disk of every project it owns plus those projects' edit history (D-443.1). A growing write over it is refused: HTTP 413 `quota_exceeded` ("Storage limit reached: your documents and their edit history can use up to <N> MB. Delete documents you no longer need to free space.", D-444.10), WebSocket close 1009. Every file and folder counts at least 4 KiB (D-444.5). Guests are under it too. |
| `MIN_FREE_DISK_MB` | 256 (0 = off) | MiB | D-440, D-443 | Free space `DATA_DIR`'s filesystem must keep. A growing write that would leave less is refused: HTTP 507 `disk_full`. The same guard refuses growth while free inodes are below 20,000 (a constant, not a setting; off when this is 0). WebSocket saves are not refused by it (D-444.7). Writes that do not grow always pass. |
| `HISTORY_PROJECT_MAX_MB` | 64 (0 = no pruning) | MiB | D-443.2, D-504 | Edit-history budget per project of a registered account, its compressed texts included (D-504). `record_edit` deletes the oldest entries (never the entry just recorded, D-444.1) until the project is within it; whose go first is in D-511.3. |
| `HISTORY_GUEST_PROJECT_MAX_MB` | 5 (0 = no pruning) | MiB | D-443.2 | The same budget for guest-owned projects. |
| `ACCOUNT_MAX_PROJECTS` | 200 (0 = off) | projects | D-443.4 | Projects a registered account may own, templates not counted. Creating, copying a template or importing past it answers 403 `project_limit`. Guests keep their own cap of 20. |
| `QUOTA_LAND_WITHIN_MS` | 30000 (min 100) | ms | D-446.9 | How long a passed growing write counts as pending in the account quota before the next walk is trusted to include it. Tests set it low (1500). |
| `RECOVERY_OWNER_MAX_MB` | 64 (0 = no cap) | MiB | D-448.1 | Recovery-file bytes (every project the account owns, under `DATA_DIR/recovery`) plus the new file must stay within this, and the write must pass the free-disk and inode guard. Over it, or when the guard refuses, the new file is not written and an ERROR names the project, path, reason and cause; existing recovery files are never deleted (D-448.6). Applies to the quota-refused and failed-write unload paths only; the guard-timeout recovery file (D-076) is unchanged. |
| `YJS_TEST_LIMITS` | empty | `field=value,...` | D-055 | Rust-only test hook; not for operators. |

Not in the table: the general settings (`PORT`, `NODE_ENV`, `JWT_SECRET`, `DATA_DIR`, `BASE_URL`,
`CORS_ORIGIN`, GitHub and typst paths, the thumbnail and cleanup timers) are in `docker-compose.yml` and `config.rs`.

### Quota checks never lower usage (D-447)

A quota check never lowers the cached usage of an account (D-447.1): a write with `added <= removed` passes without touching the cache and the next walk sees the shrink, so writes refused afterwards (write budget, guest cap, failed save) cannot walk the figure down. Owner state (`invalid_before`, `released_total`, pendings) and the cached figure are evicted together (D-447.3). A `statvfs` failure lets the free-disk and inode guard pass (fail open) and is logged at ERROR once per failure (D-447.6); the account quota still applies. Two known limits (D-447.7): template copy prices the copy by raw file sizes, not blocks; and one history entry larger than a project's budget (for example a pull touching hundreds of large text files) prunes all of that project's earlier history, by design.

Recovery files are bounded per owner (D-448, `RECOVERY_OWNER_MAX_MB`); the statvfs failure ERROR is logged at most once a minute (D-448.4). Two known limits (D-448.5): a client that disconnects in the middle of an import can leave up to its write-budget's worth past the quota; empty-directory entries created as side effects are not priced individually. When a recovery file is refused by the cap or the disk guard, the edits of that final save are not kept on the server (ERROR in the log); older recovery files are kept. Recovery files written at runtime are offered (D-202) only after the next start's scan (D-448.7).
