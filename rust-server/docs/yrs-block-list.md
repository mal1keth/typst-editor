# Why honest replace-all was slow on yrs: root cause and patch design

Context: [yrs-vs-yjs.md](yrs-vs-yjs.md) and [yrs-deletesplits.md](yrs-deletesplits.md). A replace-all of
9,000 matches on a 30k-edit document took 205-224 ms to apply in yrs 0.28.2 with the first two patches
(the split patch, D-047, and the inspect patch), and 1,024 ms in Yjs 13.6.29. File references are to the
vendored crate, `rust-server/vendor/yrs/src/...`. "Before" means the crate with the first two patches;
"after" means the same plus `rust-server/vendor/yrs-chunked-block-list.patch` ("the block-list patch").

Measured on an Apple M1 Pro (8 cores, 16 GiB, macOS 26.2), release builds (rustc 1.99.1), Node 23.8.0,
Yjs 13.6.29. Other jobs were running on the machine; the load is given with each table.

## 1. The question and the answer

**Question.** Is the time of an honest replace-all spent in `Vec::insert` into the per-client block list,
which moves every later block on each split?

**Answer.** Yes, the guess was right. Both kinds of split (a delete range that starts or ends inside a
block, and an integration split at an item's origin) call `ClientBlockList::insert`, a `Vec::insert`
into a `Vec<UnsafeCell<Block>>` of 24-byte elements. k splits on a client's n blocks cost O(k n) bytes
moved. After the patch, `memmove` is 14% of a 12 ms apply.

## 2. The profile

Shape: the calibration case "honest: replace-all 9,000 on a 30k-edit doc" (`replaceAllOn(30_000, 9_000)`,
built by `apps/server/scripts/crdt-bench/shapes.ts`; the update is 215,188 bytes in v1). It applied in
205 ms in the earlier calibration and in 213-224 ms in these runs.

macOS `sample`, 60 rounds. 10,688 samples fell inside the timed apply; 10,020 of them (94%) were in
`_platform_memmove`:

| where | share of the apply |
|---|---:|
| `BlockStore::split_block`, called from `TransactionMut::apply_delete` | 49.5% |
| `Store::materialize`, called from `Update::integrate` (origin splits) | 49.1% |
| `Vec::drain` in `squash_left_range_compaction` | 1.2% |

## 3. The code path

- **`split_block` from `apply_delete`** (`src/block_store.rs`, `src/transaction.rs`). A delete range that
  starts or ends inside a block splits it, and the new right half is inserted into the client's list.
- **`materialize` from `Update::integrate`** (`src/store.rs`). An item whose origin lies inside an
  existing block splits that block first; the right half is inserted into the list.
- **The squash drains.** At commit, adjacent blocks are merged. `squash_left` and
  `squash_left_range_compaction` remove the merged blocks with `Vec::drain`, which moves every later
  element again: O(n) per merge.

Each of these moves the whole tail of the owning client's list. A replace-all splits many blocks of one
client, so the cost is O(k n).

## 4. The fix: design, invariants and costs

`ClientBlockList` (`src/block_store.rs`) becomes a chunked list.

- **Fields.** `chunks: Vec<Vec<UnsafeCell<Block>>>` with at most `CHUNK_MAX` = 1,024 blocks per chunk
  (8 under `cfg(test)`, so all 439 unit tests run on many chunks); `starts` (prefix counts); `firsts`
  (each chunk's first clock); `len`; and a lookup `hint`, an `AtomicUsize` used with `Relaxed` ordering,
  because read transactions may run on several threads.
- **Invariants.** No chunk is empty. A chunk holds at most `CHUNK_MAX` blocks. `starts` and `firsts` match
  the chunks. Any two adjacent chunks hold more than `CHUNK_MAX / 2` blocks together, so the number of
  chunks is at most 4 len / `CHUNK_MAX` + 1. A full chunk splits in half on insert. After a removal,
  adjacent chunks whose sum is at most `CHUNK_MAX / 2` merge.
- **Costs.** Insert and remove cost O(`CHUNK_MAX` + chunks) wherever they happen: a memmove of at most
  24 KiB plus a prefix update. `get` is O(1) for sequential access through the hint, otherwise
  O(log chunks). `find_index` picks the chunk from `firsts` (the last chunk, the hinted chunk, or a binary
  search) and then does an early-exit binary search inside it.
- **What changes for callers.** The API is the same. Two encode loops in `src/store.rs` now iterate
  (`iter()` and a new `iter_from(start)`) instead of indexing element by element.
  `squash_left_range_compaction` coalesces adjacent removals into one `remove_range`.
- **Memory.** The per-client struct grows from 24 to 88 bytes (chunks, starts, firsts, len, hint), plus
  36 bytes per chunk of up to 1,024 blocks. Measured heap holding the 500k-struct document fell from
  98.1 to 91.6 MiB, because the `Vec` doubling slack goes away. RSS fell from 143.9 to 131.2 MiB (default
  table, noisy).

## 5. Alternatives rejected

- **A gap buffer.** It fixes only monotone split orders, and its cost depends on access order, which the
  server's pre-apply estimator cannot model.
- **Batching the splits inside `apply_delete`.** Lookups between splits need a current list, and
  integration splits (49% of the cost) would stay quadratic.
- **A B-tree.** More code, and O(log n) `get` on every sequential access.

## 6. Byte identity and tests

- **Frozen checks.** `src/block_store_tests.rs` was written and its hashes were pinned on the unpatched
  code, then run unchanged on the patch. It holds a model test of every list operation (8 seeds x 20,000
  operations), a 5,000-block sequential test, and four document-level shapes (replace-all descending and
  ascending, 10,000 delete ranges, replace-all then undo) with pinned v1 and v2 state hashes. On the old
  code, 4 planted bugs were each caught.
- **Fixtures.** All 56 benchmark fixtures (the 500k-struct document after the 4,735-update typing trace,
  the 7 default attacks and the 47 calibration cases) end in identical v1 and v2 full-state encodings,
  state vectors and text (FNV-1a 64 hashes, before and after).
- **Upstream suite.** yrs's full suite at y-crdt `1c77e8b` with all three patches: 439 unit tests passed,
  1 ignored (upstream's own `#[ignore]`, `id_map::test::attribution_encoding`), 34 doctests, including
  the edit-trace and compatibility data-set tests. With the first two patches the figures are 424 + 1
  ignored + 34. The patch adds 15 tests (6 frozen, 9 for the chunked list) and fails none. The suite also
  passes with the test chunk size set to the production 1,024. The chunk tests pass under Miri.
  rust-server's own tests pass (302 + 12, 6 ignored).
- **Review.** An independent cold-read review found no defects.

## 7. Scaling: the upstream reproduction

Public API only. Client 1 types "aa" at index 0, n times: n two-character blocks that cannot merge. One
v1 update with no structs and a delete set of n ranges `[2k + 1, 1)` splits each block once.

| n | update | before | after |
|---:|---:|---:|---:|
| 25,000 | 92 KB | 179 ms | 12.4 ms |
| 50,000 | 192 KB | 618 ms | 24.2 ms |
| 100,000 | 392 KB | 2,478 ms | 50.0 ms |
| 200,000 | 792 KB | 9,820 ms | 100.5 ms |

Before, the time grows 4x per doubling of n (quadratic). After, it grows 2x (linear). State hashes are
identical before and after. Yjs has the same shape of cost: its per-client struct arrays are spliced,
with 8-byte pointers. On the replace-all 9,000 case Yjs takes 1,024 ms, yrs 213 ms before and 12 ms after.

## 8. Results

The full tables (typing, load, encode, attacks, memory) are in
[yrs-vs-yjs.md](yrs-vs-yjs.md#the-yrs-patch-for-block-list-splits-before-and-after). Final runs on a quiet
machine (load 3-7 on 8 cores), apply ms, median of 3 fresh processes:

| shape | before | after | before ÷ after |
|---|---:|---:|---:|
| honest: replace-all 9,000 on a 30k-edit doc | 215.48 | 12.59 | 17.12 |
| honest: replace-all 10,000 | 115.33 | 13.77 | 8.38 |
| honest: replace-all 1,000 | 13.85 | 1.40 | 9.89 |
| honest: undo select-all, 50k-edit doc | 97.43 | 35.78 | 2.72 |
| honest: undo select-all, 10k-edit doc | 9.74 | 7.04 | 1.38 |
| honest: select-all delete, 330k-struct doc | 1,338.80 | 53.04 | 25.24 |
| honest: select-all delete, 100k-struct doc | 132.86 | 14.42 | 9.21 |
| honest: restore (replaceText) | 9.46 | 2.98 | 3.17 |
| honest: 240k-char doc, deletes batch 1 / 2 / 3 | 19.00 / 20.44 / 21.30 | 18.02 / 18.16 / 18.37 | 1.05 / 1.13 / 1.16 |

The merge attacks that are quadratic in the list also fall: merge pairs over one frame of 150k items
1,404 to 48 ms, merge groups 75k + tail 150k then one delete range 7,723 to 35 ms, merge groups 100k +
tail 400k then 100k exact ranges 26,546 to 68 ms. Typing p50 is unchanged (0.88 us). Loading the 500k-struct
document went from 364 to 281 ms; encoding a full update from 15.4 to 16.0 ms (4% slower).

## 9. Residual slowdowns

Attack shapes only, confirmed by interleaved rechecks:

- A wide delete over 500k, 1.5M and 3M unmergeable items is 8-10% slower: 33.6 to 36.5 ms, 101 to 110 ms,
  201 to 223 ms. (The default table's fresh-process run showed 36.1 to 45.9 ms for 500k, noisier.)
- 1M one-character ContentDeleted is 9% slower: 200 to 219 ms.

**Cause (profile).** Loops outside the list type walk it by index, and each step goes through the lookup
hint: the backward walk in `DeleteSet::try_squash_with` (`src/id_set.rs`), `GCCollector::mark_in_scope`
(`src/gc.rs`) and the `apply_delete` loop (`src/transaction.rs`). A cursor API used by those loops would
remove it. It is not done here, to keep the patch to the list type.

**Calibration impact.** The covered term's k (68.4 ns per block, from wideDelete 3M) rises by about 10%;
the new-structs k, from deletedChain, by about 9%. Every other calibration row is unchanged or faster.

## 10. A second, separate quadratic (fixed by the fourth patch): string offsets

Splitting a string block at UTF-16 offset p costs O(p): `split_str` (`src/block.rs`) walks `chars()` to
convert the offset to bytes. Cutting one long block many times from the end towards the start therefore
costs O(k L). The block-list patch does not touch this.

Measured with a scratch driver (`paste_replace`): a fresh document holds one 1 MB ASCII block (one "foo"
per about 97-character line). Another client replaces the first k "foo" with "barbaz" in one transaction.

| k | descending (last to first) | ascending (first to last) |
|---:|---:|---:|
| 1,000 | 65 ms (before and after) | 1.1 to 1.0 ms |
| 5,000 | 1,611 to 1,650 ms | 9.2 to 5.3 ms |
| 10,000 | 6,712 to 6,560 ms | 34.3 to 10.4 ms |

This app's editor writes a replace-all in ascending order: `apps/web/src/lib/collaboration/editor-binding.ts`
and `yjs-setup.ts` apply CodeMirror's `iterChanges` with an offset. Honest replace-alls from this app
therefore take the ascending path. The descending shape can come from other clients only. A possible
fix, such as an ASCII fast path when the block's byte length equals its UTF-16 length, is a separate patch.

The fourth patch is that fix (`rust-server/vendor/yrs-split-offset.patch`, [yrs-split-offset.md](yrs-split-offset.md)): descending k = 10,000 goes from 6,430 to 10.3 ms.

## 11. What it means for the server

These are findings for the people who own the estimator and the limits. They are not decisions.

- **Honest rows at an assumed 4x slower machine, after the patch.** Replace-all 9,000 on a 30k-edit doc:
  4 x 12.6 = 50 ms. Replace-all 10,000: 55 ms. Undo select-all on the 50k-edit doc: 143 ms (the largest
  must-accept row). The three delete batches: 74 ms. Select-all delete 100k: 58 ms; 330k: 212 ms (both
  may be refused under Phase C).
- **Deadline.** A 250 ms apply deadline would hold every honest calibration row at 4x: the largest
  must-accept row at 143 ms leaves a 1.75x margin, and select-all 330k at 212 ms leaves 1.18x. A 500 ms
  deadline leaves 3.5x and 2.4x. The stricter rule (deadline at least 4x the largest must-accept honest
  apply, checked at 4x) needs at least 573 ms, with undo select-all as the largest row; replace-all alone
  would need 202 ms.
- **Precondition: the estimator still models a `Vec`.** In `rust-server/src/ws/cost.rs` the `bytes_moved`
  list term charges 24 B for every block after each split, and `merge_moves` charges every element after
  each drain. On the replace-all 9,000 case that is 1.17e10 bytes moved for a 12.6 ms apply, so with
  today's `max_bytes_moved` (3.1e9) the honest replace-all is still refused before it is applied.
- **What the chunked list moves instead.** A split or removal moves at most `CHUNK_MAX` = 1,024 elements
  (24 KiB) plus 8 bytes per later chunk of that client (the prefix counts). When a chunk splits or merges
  (at most once per 512 inserts or removals) it moves 36 bytes per chunk. The list term then becomes about
  min(tail, 1,024) x 24 B + 8 B x chunks per split, and the merge moves likewise. After changing the
  estimator, recalibrate with `run.ts --calib` on the merged code and re-measure on Linux.
- **Not covered.** A replace-all written last-to-first over one long block (section 10). The editor of
  this app does not write that order. Such a frame is bounded only by the apply deadline and the kill,
  because the estimator's `string` part of `bytes_moved` counts copied bytes, not the offset walk.
  The fourth patch removes that walk: this shape now applies in 10.3 ms (k = 10,000, ASCII); see
  [yrs-split-offset.md](yrs-split-offset.md).
