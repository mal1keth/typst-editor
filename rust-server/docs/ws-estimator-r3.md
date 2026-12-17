# Estimator after review round 3 (R3-A, D-098)

The round-3 review (`ws-review-round3-ecc540b.md`) found four estimator gaps, X0, X4, X7 and X8.
D-098 closes X7 and X8 in `cost.rs` and adds interim charges for X0 and X4 until their yrs patch
lands. This note gives the model, its calibration and the honest check.
[ws-limits.md](ws-limits.md) keeps the limits themselves (PERF-1 owns that file).

## The model (`rust-server/src/ws/cost.rs`)

Every new charge goes into `bytes_moved`, in units of its k (25 ps per byte, EST-1), so the
limits stay as they are.

- **X8: the frame's own earlier splits.** `bytes_moved` replays the cuts in yrs's order. Origin
  and right-origin points come first, in integration order. The delete set's boundaries come
  after, per client and ascending. Each new cut's tail also counts the pieces that the frame's
  earlier cuts made after it: per client, a Fenwick tree over (list index, clock).
  - A cut at a point the frame has already cut splits nothing more, so it keeps its Phase C
    charge (`list_split_bytes` of the pre-frame tail).
  - Example: three descending cuts in a block with tail 0 now cost `list_split_bytes(0) + (1) + (2)`.
    Before, they cost 0.
- **X7: the walk weight.** A block whose UTF-8 length differs from its UTF-16 length is walked
  (`chars()` from the nearer end) on every split. The patched split's walk is at most the copied
  side, so the string term's copied bytes are charged again at `WALK_WEIGHT = 32`, for 33× in all.
  32 is 0.8 ns per byte (ws-limits.md, "the non-ASCII walk") divided by 25 ps. ASCII blocks are
  unchanged.
- **X0 (INTERIM, D-098): chained runs.** `merge_copy_bytes` finds runs that yrs's `squash_left`
  merges right to left. In a run, each item starts where the run ends, its origin is the run's
  last clock, and it shares the run's right origin. The run includes the client's last doc block
  if it is a live string, and covers live strings only.
  - A run r₀ … r_{N−1} copies at most Σ bytes(r_k) × (k + 1). For one-character items that is
    run_bytes × (N + 1) / 2.
  - The charge is that sum × `MERGE_COPY_WEIGHT = 16`.
- **X4 (INTERIM, D-098): surrogate cuts.** The check applies to a block of 4-byte characters
  only, where UTF-8 bytes = 2 × units. In such a block, a cut at an odd UTF-16 offset from the
  block's start falls inside a pair, and `split_surrogate` copies the whole piece. Each such cut
  is charged its piece × 2 bytes per unit × `SURROGATE_WEIGHT = 3`. The piece is:
  - for an origin cut (any order), at most the block;
  - for a delete-set cut, from the cut before it to the next origin cut.

Each interim item carries `INTERIM(D-098): remove when the X0/X4 yrs patch merges`. That covers
the two constants, the two functions and their two call sites.

## Repro tests (all failed on the base 3eb80fb, all pass now)

`cost.rs` tests:

| Test | Shape | Base 3eb80fb estimate | Now |
|---|---|---|---|
| `r3_x7_a_non_ascii_multi_block_bisect_is_refused_by_the_walk_weight` | 10 blocks of 4.2M "é" (84 MB), 15k bisecting cuts each | list 2.2e7, string 1.18e9 (admitted, about 29 ms at k) | string > 4.9e9, refused; the ASCII twin stays under |
| `r3_x8_the_list_term_counts_the_frames_own_earlier_splits` | 3 descending cuts; then 150k descending cuts + 250k ranges below them | list 0 for the 3 cuts | exact `list_split_bytes` sum; the review shape's list > 4.9e9, refused |
| `r3_x0_a_chained_one_char_run_is_refused` | `chained_run(40k)`, `chained_run(150k)` | bytes_moved 5 (admitted) | refused by bytes_moved only; a 100-item run is 1,000× under |
| `r3_x4_cuts_inside_surrogate_pairs_are_refused` | 500k emoji, 1,000 and 2,000 ranges (4j + 1, 2) | bytes_moved 7,998 (admitted) | refused by bytes_moved only; the same ranges at even offsets are 1,000× under |

Two existing tests change with the model. Neither loosens a limit check.

- **`the_string_term_bounds_a_bisecting_order`.** Its `string_term` helper now includes the walk
  weight for the 2-byte block. Equality with the estimator and ≥ the bytes yrs copies still hold.
- **`a_replace_all_over_one_long_block_is_under_in_either_order`.** The margin assert changes
  from 20× to 8×. X8 now counts the real list moves: 2.57e8 first-to-last and 4.99e8
  last-to-first. At k that is 6-12 ms, against 8-11 ms measured. The test still asserts "under
  every limit".

## Calibration (release, `HEAVY_EXCLUSIVE=1`, 3 interleaved fresh-process rounds, medians)

The run used `run.ts --calib` on every C1 row (`fixtures.ts`'s `CALIB_CASES`, with the new rows
below). Load was high during the run: 1-min load min/median/max 4.40 / 7.87 / 27.53 on 8 cores,
from other sessions outside heavy.sh. Every row ran interleaved, so the ratios hold.

The run's estimates were taken with `MERGE_COPY_WEIGHT = 12`. In the X0 rows below they are
rescaled to the final 16: X0's term is linear in the weight, and the apply time doesn't depend
on it.

| Row (shapes.ts) | bytes_moved | Apply ms | ps per byte | Verdict |
|---|---:|---:|---:|---|
| inFrameDeleteSplits(50k), EST-1's k row | 1,432,999,716 | 37.15 | 25.9 | admitted |
| descendingOriginSplits(50k) | 1,433,749,716 | 28.41 | 19.8 | admitted (X8: was 1.6e6) |
| bisectingOriginSplits(50k), ASCII | 1,234,583,596 | 27.38 | 22.2 | admitted (X8: was 1.6e7) |
| bisectingOriginSplits(50k), 2-byte | 2,274,583,596 | 40.35 | 17.7 | admitted (X7, X8) |
| freshReplaceAll(10k), last-to-first | 498,899,842 | 11.03 | 22.1 | admitted |
| multiBlockBisect(2, 15k, 280, "a"), ASCII control | 730,583,564 | 21.96 | 30.1 | admitted |
| multiBlockBisect(2, 15k, 280, "é") | 8,374,583,564 | 121.19 | 14.5 | **refused** (X7) |
| multiBlockBisect(10, 15k, 280, "é"), the review's X7 | 41,877,755,788 | 610.40 | 14.6 | **refused** (X7; was 1.2e9 ≈ 29 ms at k) |
| ownSplitsThenRanges(50k, 50k) | 4,755,449,652 | 69.24 | 14.6 | admitted (X8) |
| ownSplitsThenRanges(150k, 250k), the review's X8 | 30,801,998,764 | 338.08 | 11.0 | **refused** (X8) |
| chainedRun(10k) | 800,080,005 | 12.75 | 15.9 | admitted (X0) |
| chainedRun(20k) | 3,200,160,005 | 63.36 | 19.8 | admitted (X0) |
| chainedRun(40k), the review's X0 | 12,800,320,005 | 345.06 | 27.0 | **refused** (X0) |
| surrogateCuts(500k, 100) | 1,199,788,728 | 27.33 | 22.8 | admitted (X4) |
| surrogateCuts(500k, 300) | 3,597,926,328 | 80.56 | 22.4 | admitted (X4) |
| surrogateCuts(500k, 1,000), the review's X4 | 11,976,287,928 | 260.75 | 21.8 | **refused** (X4) |

### The fits

- **X7, `WALK_WEIGHT` = 32.** The 2-byte rows apply at 14.5-17.7 ps per estimated byte, under
  the reference k. Fitted on the X7 rows alone, the walk is 0.41 ns per copied byte, 15× k. It
  is 0.77 ns per byte on the 1 MB bisecting row (12.3 ms over 1.6e7 bytes), which is
  ws-limits.md's 0.8 ns. 32 covers the worse of the two.
- **X0, `MERGE_COPY_WEIGHT` = 16.**
  - The cost per copied byte rises with N, as memory grows: about 0.8 GB of copies are live at
    40k (the review measured 1.11 GB RSS). It measured 255-317 ps per raw copied byte at 10k-20k,
    and 431 ps at 40k.
  - A first run (load median 17) gave 232 ms at 40k, which needs 11. This run gave 345 ms,
    which needs 14.4 to stay under 30 ps per estimated byte. 16 keeps the 40k row at 27 ps.
  - The largest run admitted is now N = 24,748: about 0.1 s and about 0.3 GB of transient
    copies, against 150,000 before.
- **X4, `SURROGATE_WEIGHT` = 3.** A cut costs about 65 ps per byte of its piece (0.13 ms per
  cut on the 2 MB piece), 2.4× k. 3 keeps every row at or under 22.8 ps. The largest admitted
  attack is about 400 ranges over a 2 MB piece, about 0.1 s.
- **X8.** No new constant. The replayed list term predicts the review's shape at 11 ps per
  byte. The review inferred 0.3-0.45 s; it measures 338 ms, and it is refused.

The run's own C1/C2 fit, on every row:

- bytes_moved's worst row is X0 40k: 35.9 ps per byte at weight 12, 27 ps at 16.
- With 16, the worst admitted-class row is the ASCII control `multiBlockBisect(2, 15k, "a")`,
  at 30.1 ps (22 ms; its list term is X8's replay).
- floor2(125 ms / k) is then 4.1 × 10⁹. The kept 4.9 × 10⁹ ([ws-limits.md](ws-limits.md),
  PERF-1's) is 1.2× over it, at a 22 ms row, under load.
- covered, integration_steps and merge_moves fit unchanged.

**Admitted rows over 60 ms** (with the kept limits):

| Row | Apply ms |
|---|---:|
| wideDelete(1.5M), already known | 112 |
| surrogateCuts(300) | 81 |
| ownSplitsThenRanges(50k, 50k) | 69 |
| chainedRun(20k) | 63 |
| accumulated siblings | 61-64 |

No admitted row passes 125 ms.

## Honest check (WS-13's method, the same run, at 4×)

No honest row is refused. The changes reach only the bytes_moved of honest rows:

- Every honest row's text is ASCII, so the walk weight changes none of them.
- None has a run of chained items, except "f. two tabs" frame 2/2, which gained 408 bytes.
- None cuts inside a surrogate pair.

| Honest row | bytes_moved before (EST-1b run A) | Now | Apply ms (× 4) |
|---|---:|---:|---:|
| replace-all 9,000 on a 30k-edit doc (largest) | 728,205,487 | 741,239,815 | 11.62 (46.5) |
| e. replace-all 10,000 | 716,288,980 | 740,341,724 | 11.82 (47.3) |
| fresh 1 MB doc, replace-all 10,000 first-to-last | 14,968,506 | 256,947,342 | 8.32 (33.3) |
| c. undo select-all, 50k-edit doc | 292,660,012 | 292,660,012 | 37.51 (150.0) |
| b. offline 10,000 edits | 28,044,238 | 28,616,286 | 1.67 (6.7) |

- **C2.** The largest honest value is 7.41 × 10⁸, and 2 × that is 1.48 × 10⁹, ≤ 4.9 × 10⁹, so
  C2 holds.
- **C7.** The largest must-accept honest apply is still undo select-all 50k: 37.5 ms, 150 ms
  at 4×. The estimator doesn't change apply times; this run's figure is 2.5% over EST-1b's 36.6
  ms, under load.
- Every honest frame's estimate is under every limit.

## Open points for the planner

- **X4's detection is by counts only.** `Inspect` gives a block's UTF-8 and UTF-16 lengths, not
  where its 4-byte characters are. So the interim charge takes "a 4-byte-character run" to mean
  a block with bytes = 2 × units.
  - That holds for pure-emoji blocks, and also for pure 2-byte text with no spaces (rare in
    honest text). It is charged the same way.
  - An attacker who puts one ASCII character in the emoji item falls outside the check. The
    odd-offset rule then doesn't apply, and the 30,000× gap remains for that shape.
  - The yrs patch (smaller-side copy in `split_surrogate`) is the real fix.
- **X0 leaves memory behind at the admitted maximum.** A 24.7k run still makes about 0.3 GB of
  transient copies, in the worker and again on main, until the yrs patch lands.
- **The estimator's own time went up.** The replay adds a sort and a Fenwick tree over the
  frame's cuts. The worst rows:

  | Row | Estimate ms (EST-1b → now) |
  |---|---|
  | bisectingOriginSplits(50k) | 23 → 31-32 |
  | inFrameDeleteSplits(50k) | 45 → 61 |
  | ownSplitsThenRanges(150k, 250k), 650k cuts, refused | 245 |

  Part of the increase is load: apply times rose 5-10% in the same run.
