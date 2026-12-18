# Chained merge runs and cuts inside surrogate pairs: two yrs costs, root causes and the fifth patch

Context: round 3 of the WebSocket-port security review found these two costs (X0 and X4). See also
[yrs-vs-yjs.md](yrs-vs-yjs.md), [yrs-deletesplits.md](yrs-deletesplits.md) (the smaller-side copy, D-047) and
[yrs-split-offset.md](yrs-split-offset.md). File references are to the vendored crate,
`rust-server/vendor/yrs/src/...`. "Before" means the crate with the first four patches. "After" adds
`rust-server/vendor/yrs-squash-run-surrogate.patch` ("the fifth patch").

Measured on an Apple M1 Pro (8 cores, 16 GiB, macOS), release builds (rustc 1.99.1), Yjs 13.6.29. Timing runs
held the machine-wide lock exclusively, but other projects kept the machine at a load of 15-30 (8 cores), so
differences under about 15% are noise. Each row that looked slower was re-run interleaved; see section 6.

## 1. The two shapes

- **X0, a chained merge run.** One frame of n one-character items from a fresh client. Item 0 has origin (S, 4)
  and item j has origin (c, j - 1). All n items have right origin (S, 5). The frame is valid, text-only and
  small: 40,000 items take 343 KB. At commit, yrs merges the n items into one block.
- **X4, cuts inside surrogate pairs.** An earlier frame inserts one block of 500,000 emoji, 2 MB. A small
  delete-set frame then deletes the ranges (4j + 1, 2). Both ends of every range fall between the two UTF-16
  halves of an emoji. After each such cut, the next one is again inside a pair.

## 2. Root causes, confirmed by profile

macOS `sample`, before, on each shape applied in a loop:

- **X0** (20,000 items): 79% of the samples are in the commit. `ClientBlockList::squash_left`
  (`src/block_store.rs`) walks the run from right to left, and each left block `try_squash`es its right
  neighbour. That neighbour has already absorbed everything to its right, so the `push_str` in
  `ItemContent::try_squash` (`src/block.rs`) copies all the text merged so far.
  - The memmove of those copies is 56% of all samples.
  - Growing the buffers is 10%.
  - Dropping the absorbed blocks' copies in `remove_range` is 9.5%.

  A run of n items therefore copies about n²/2 bytes. Every absorbed block also keeps its copy until the run
  is removed, so the memory peaks at the same n²/2 bytes.
- **X4** (1,000 ranges): 99.4% of the samples are in `split_block` from `apply_delete`. A cut inside a pair
  first builds two owned strings in `split_surrogate`, copying the whole piece (49%). Then `splice_inner`
  copies both again into the two new blocks (49%). The smaller-side copy of D-047 never applied to this
  case.

## 3. The fix

**X0.** `squash_left` now works in two phases:
1. It finds the run first, changing nothing. It walks left from `pos` while the left block can absorb its
   right neighbour.
2. It squashes the run into its leftmost block, from left to right.

Each block's content is appended once. The leftmost buffer grows by doubling, so a run costs O(items +
bytes), and absorbed blocks keep only their own content until they are removed.

Three predicates mirror the existing merges: `ItemContent::can_squash`, `Item::can_squash` and
`Block::can_squash`. `ItemPtr::try_squash` now calls `Item::can_squash` for its conditions, so the walk and
the merge use the same code. A unit test checks that `ItemContent::can_squash` agrees with `try_squash` for
every pair of content kinds.

Why the result is identical: whether a block merges into its left neighbour depends only on that pair. A merge
changes only the left block's length, right pointer, keep flag and content.
- The next pair's conditions then read exactly what the original pair's read: the end clock, the last id, the
  right pointer, the right origin (equal along a run), the deleted, redone and linked flags, and the content
  kind.
- Both directions therefore find the same run. They end with the same length, the same content (concatenated
  in order), the same right pointer and keep flag, and the same neighbour's left pointer.
- The parent map entry ends at the leftmost block whenever it pointed into the run. The same blocks are
  removed and the same count is returned.

**X4.** Finding a cut is now separate from building strings. `utf16_cut` (the split-offset patch's walk) and
`utf16_cut_forward` (the old forward walk) return a `StrCut`: either `At(byte)` on a char boundary, or
`InPair(byte)` inside the 4-byte char that starts at that byte. `split_str` keeps its results.

For an in-pair cut, `splice_inner` copies only the smaller side, as it already did for a boundary cut:
- **Left side smaller:** copy `str[..b] + U+FFFD`. The right side keeps the buffer: the pair's four bytes
  become one NUL byte, which is now in the dead prefix and never read, followed by U+FFFD. The right side
  starts at the U+FFFD.
- **Right side smaller:** copy `U+FFFD + str[b + 4..]`. The left side keeps the buffer, truncated at the pair,
  and U+FFFD is appended; it fits in the freed bytes, so nothing is reallocated.

The live strings are exactly the old ones. That in-place write is the patch's only `unsafe` block, with a
SAFETY note: four bytes that held one 4-byte char become one ASCII byte and one 3-byte char, so the buffer
stays valid UTF-8.

An in-pair cut then costs what a boundary cut costs: a walk of at most min(p, L - p) units, plus a copy of the
smaller side and 3 bytes. A monotone sequence of cuts over one block is O(L) in total.

## 4. Byte identity and tests

- **Frozen checks.** `src/squash_surrogate_tests.rs` was written and pinned on the old code. It has two
  modules.
  - `pin`, 12 tests, all passing on the old and the new code:
    - chained runs of strings, of mixed items (2-, 3- and 4-byte characters, items of several characters),
      with breaks (deleted items, another client) and over two frames;
    - local typing in one transaction;
    - runs of array values;
    - map overwrites, with GC and with `skip_gc`;
    - deleted runs, with GC and with `skip_gc`;
    - surrogate cuts in ascending, descending and random order;
    - `splice_item` at every UTF-16 offset of eight strings, with and without a dead prefix.

    Each test pins v1 and v2 hashes and reloads the state into a fresh document. On the old code, three of
    four planted bugs were caught: a squash that merges only pairs (7 tests failed), a wrong half-pair
    replacement (4) and a wrong array merge (2). The fourth, a missing parent-map update in `squash_left`,
    leaves only a dangling pointer to a merged-away item whose reads still agree. No hash can see it; the
    patch keeps that code unchanged.
  - `bound`, 3 tests that measure this thread's heap through a test-only counting allocator. All 3 fail on
    the old code and pass on the new.
    - A 20,000-item run: on the old code, 301 MB at peak and 302 MB allocated, about 15× the 5,000-item
      run's figure.
    - 200 ascending in-pair cuts over 500,000 emoji: 1.6 GB allocated on the old code.
    - 200 descending ones: 0.8 GB on the old code.

    The limits are 32 MiB, linear growth (under 6× from 5,000 to 20,000 items), and 4 MiB per cut frame.
- **Unit tests** (5): the `can_squash` agreement above; `utf16_cut` against `split_str` (the same strings
  and `Cow` variants, every offset); buffer reuse for in-pair cuts on both sides (inline strings, and a dead
  prefix); `next_pos` across chunks; a 3,000-block GC run.
- **Fixtures.** All 80 crdt-bench fixtures end in identical v1 and v2 full-state encodings, state vectors
  and text before and after. That is the 74 existing fixtures plus 6 new ones: the two X0/X4 attacks of the
  default table, and four calibration cases (chained runs of 10k and 40k items, and 300 and 1,000
  surrogate-cut ranges over 500k emoji).
- **Upstream suite.** yrs's full suite at y-crdt `1c77e8b` with all five patches: 471 unit tests passed,
  1 ignored (upstream's own), 34 doctests. With four patches it is 451 + 1 + 34. The patch adds 20 tests and
  fails none.

## 5. Results

Before and after are interleaved per row. Each figure is the median of 5 in one process; time covers decode,
apply and commit.

| shape | update | yrs before | yrs after | before ÷ after |
|---|---:|---:|---:|---:|
| chained run, 5,000 items | 40 KB | 1.92 ms | 1.08 ms | 1.8 |
| chained run, 10,000 items | 80 KB | 5.76 ms | 1.96 ms | 2.9 |
| chained run, 20,000 items | 163 KB | 22.9 ms | 4.02 ms | 5.7 |
| chained run, 40,000 items | 343 KB | 102 ms | 8.14 ms | 13 |
| chained run, 80,000 / 160,000 items | 0.7 / 1.4 MB | - | 16.8 / 31.4 ms | |
| surrogate cuts, 100 ranges over 500k emoji | 272 B | 27.4 ms | 0.05 ms | 547 |
| surrogate cuts, 300 ranges | 873 B | 78.0 ms | 0.13 ms | 600 |
| surrogate cuts, 1,000 ranges | 2,973 B | 239 ms | 0.42 ms | 570 |
| surrogate cuts, 2,000 ranges | 5,973 B | 494 ms | 0.86 ms | 575 |

Peak RSS (`/usr/bin/time -l`, one apply per process, base document included):

| shape | before | after |
|---|---:|---:|
| empty run (100 items), baseline | 2.0 MB | 1.9 MB |
| chained run, 20,000 items | 306 MB | 7.2 MB |
| chained run, 40,000 items | 1,050 MB | 12.3 MB |
| chained run, 160,000 items | - | 42.7 MB |
| 500k emoji only | 8.0 MB | 8.0 MB |
| 500k emoji, then 1,000 surrogate-cut ranges | 10.7 MB | 8.6 MB |

After the patch the chained run grows linearly, about 0.2 µs per item. Yjs merges the same run in 37 ms
(40,000 items) and applies the 1,000 surrogate cuts in 1,052 ms. In the bench table, yrs is now faster than Yjs
on both shapes: 4.4× and about 2,000×.

## 6. Regression check

Only the rows whose code the patch touches were run: squash at commit, string splits and merges. In one pass
under load 15-23 (median of 3 fresh processes), the default-table rows were:
- in-frame delete splits 50k: 48.6 to 41.7 ms;
- merge groups 75k + 150k: 37.3 to 36.1;
- delete splits 500k: 245 to 255;
- typing p50: 0.88 to 0.92 µs; p99: 5.54 to 5.71 µs; peak RSS identical;
- merge pairs 150k: 51.9 to 76.4;
- merge-back 150k: 58.7 to 66.7.

The calibration rows were:
- merge pairs 20k: 10.4 to 7.7 ms;
- undo select-all 50k: 51.9 to 39.1;
- honest replace-all 9,000: 12.0 to 12.1;
- replace-all 10,000: 11.9 to 12.8;
- offline 10,000 edits: 1.65 to 1.66;
- delete splits of 50k scattered items: 25.6 to 25.5;
- descending origin splits 50k: 29.8 to 28.6;
- 1M one-char ContentDeleted: 262 to 296.

The three slower rows (merge pairs 150k, merge-back 150k, 1M ContentDeleted) were re-run interleaved, 5 times
each under the exclusive lock. The medians show no regression:
- merge pairs 150k: 52.8 to 50.5 ms;
- merge-back 150k: 51.1 to 52.0;
- 1M ContentDeleted: 241.5 to 225.4.

Text hashes matched Yjs in every scenario.

## 7. What it means for the estimator

These are findings for the owners of `cost.rs`, not decisions.

- **X0.** After the patch, a run costs one predicate check and one merge per item. Each byte of the run is
  copied once, plus at most about the same again while the leftmost buffer grows by doubling. The absorbed
  blocks are dropped with one `remove_range`.
  - Charge a run linearly: its items are already counted as new structs, and its bytes are at most the frame's
    bytes. Charge `merge_moves` per absorbed block, and at most 2 × the run's bytes as `bytes_moved` if a byte
    term is wanted.
  - Drop the interim charge (run bytes × run length / 2) once this patch is merged.
  - One remaining cost is linear in the document: a run that extends a large block of the same client from an
    earlier frame appends to that block. This can reallocate it, so one copy of its bytes per frame, amortised
    by doubling. Pristine yrs pays the same. The document size limits bound it.
- **X4.** An in-pair cut now costs what a boundary cut costs: a walk of at most min(p, L - p) units and a copy
  of the smaller side plus 3 bytes.
  - The existing string term (per block, the sum of min(left, right) over its cuts, times the walk factor)
    covers it unchanged.
  - Drop any interim charge that bills an in-pair cut as the whole piece (×2) once this patch is merged.
  - The pre-existing caveat of the split-offset patch still holds: an adversarial cut order (always the middle
    of the largest piece) costs up to L × log2(cuts) per block.
- **Not changed by this patch.** `squash_left_range_compaction`, the delete-set merge at commit, still merges
  right to left. With GC on (the server's setting), deleted items are already `ContentDeleted` there, so each
  merge is O(1). Only a `skip_gc` document, or items with the keep flag, would copy quadratically on that path.
  Array (`Any`) and JSON contents still copy both sides on a split. The server's text-only frames reach
  neither.
