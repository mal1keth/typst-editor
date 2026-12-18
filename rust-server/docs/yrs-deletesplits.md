# Why yrs is slow on `deleteSplits(500k)`: root cause and patch design

Context: [yrs-vs-yjs.md](yrs-vs-yjs.md). One 1.99 MB update of 500k one-element delete ranges
(`deleteSplits(500_000)`, `apps/server/scripts/crdt-bench/shapes.ts:201`) took 12.9 s in yrs 0.28.2
and 1.2 s in Yjs 13.6.29. Citations are to the crates.io source of yrs 0.28.2 (`src/…`) and to
`node_modules/.pnpm/yjs@13.6.29/node_modules/yjs/src/…`.

**Answer.** The O(n) `Vec`-insert guess is **refuted for this shape** (the insert moves one entry
and takes no samples). The cost is the **string copy in `ItemContent::splice`**
(`src/block.rs:2094-2097`): every split copies the whole right half of the 1M-char string into a
new allocation, and ascending cuts copy the whole remaining tail each time, O(n²) bytes. Yjs
splits with `String.prototype.slice`, O(1) in V8, so it is linear. The guess **is right for
`inFrameDeleteSplits`**, which is quadratic in Yjs too.

## 1. Scaling

A scratch script importing `shapes.ts` wrote the CB-shared fixtures (`base.bin`, `prelude.bin`,
`updates.bin`); 3 fresh processes per size and runtime, medians shown; identical text hashes in
both, no pending structs in yrs. **The machine was overloaded** (load average 225-326 on 8 cores
from other sessions), so wall times are inflated; CPU time was stable to about 10%. yrs: user+sys from `/usr/bin/time -p` on
`crdt_bench attack <dir>` minus a baseline run with an empty `updates.bin` (10 ms resolution).
Yjs: `process.cpuUsage()` around `Y.applyUpdate` in a scratch copy of `yjs.mjs attack`.

| shape | n | yrs CPU ms | yrs wall ms | Yjs CPU ms | Yjs wall ms | yrs ÷ Yjs (CPU) |
|---|---:|---:|---:|---:|---:|---:|
| deleteSplits | 25k | 40 | 61 | 97 | 164 | 0.4 |
| deleteSplits | 50k | 400 | 1,079 | 153 | 421 | 2.6 |
| deleteSplits | 100k | 1,070 | 3,541 | 314 | 401 | 3.4 |
| deleteSplits | 200k | 2,770 | 3,109 | 574 | 833 | 4.8 |
| deleteSplits | 500k | 14,100 | 30,834 | 1,756 | 7,601 | 8.0 |
| inFrameDeleteSplits | 25k | 210 | 1,224 | 317 | 991 | 0.7 |
| inFrameDeleteSplits | 50k | 860 | 2,784 | 968 | 3,181 | 0.9 |
| inFrameDeleteSplits | 100k | 3,510 | 10,214 | 3,355 | 10,609 | 1.0 |

Exponents (least-squares slope of log CPU time against log n): **deleteSplits yrs 1.85, Yjs 0.97**
(100k-500k only: 1.61 and 1.08); **inFrameDeleteSplits yrs 2.03, Yjs 1.70**. yrs's 14.1 s CPU at
500k matches the original 12.9 s wall. Yjs is linear on deleteSplits; both are about quadratic on
inFrameDeleteSplits, from a different cause (3b). The yrs exponent is below 2 because the cost
per byte varies with tail size (section 5); the byte count is exactly quadratic.

## 2. Profile

Build: `CARGO_PROFILE_RELEASE_DEBUG=line-tables-only bash .swarm/cargo.sh build --release --example crdt_bench`.
Command: `sample <pid> 8` during `crdt_bench attack ds-500000`, which gave 6,790 samples, all
inside `apply_update`. Lines were resolved with `dsymutil` and `atos -i`. Excerpt, with symbols
shortened:

```
6790 crdt_bench::apply (crdt_bench.rs:103)
 6790 TransactionMut::apply_update -> Update::integrate
  3379 TransactionMut::apply_delete            (+1852: the other split call, transaction.rs:728*)
  + 3378 BlockStore::split_block               (block_store.rs:466)
  + ! 3373 ItemPtr::splice -> Item::split_off  (block.rs:898)
  + ! : 3142 ItemContent::splice               (block.rs:2096  `right.as_ref().into()`)
  + ! : | 3142 _platform_memmove               <- copy of the right half
  + ! : 125 ItemContent::splice (block.rs:2097 drop old buffer) -> __rust_dealloc -> mach_vm_reclaim_*
  + ! : 69 ItemContent::splice (block.rs:2096 allocation) -> _xzm_malloc_large_huge
  3314 TransactionMut::apply_delete            (transaction.rs:708, split at range start)
  + 3292 BlockStore::split_block -> ItemPtr::splice -> Item::split_off
  +   3046 ItemContent::splice (block.rs:2096) -> _platform_memmove
  50 apply_delete (self) / 34 TransactionMut::delete / 13 IdRanges::insert
Sort by top of stack: _platform_memmove 6188 (91.1%), mach_vm_reclaim_..._trap 220 (3.2%),
  apply_delete 50, ItemContent::splice 28, BlockStore::split_block 23
```

\* `atos` maps +1180 to `transaction.rs:708` and +1852 to line 0 (inlined); `:728` is the only
other `split_block_inner` call in `apply_delete`. All 6,188 `_platform_memmove` samples have
`ItemContent::splice` at `block.rs:2096` as caller; none comes from `Vec::insert`
(`block_store.rs:89`, called at `:467`). Allocation and free add about 5%. Commit-time work (GC,
`try_squash_with`, `merge_blocks`) does not appear.

`inFrameDeleteSplits(100k)`, profiled the same way (3,401 samples), has the opposite profile:
3,256 samples (96%) are `_platform_memmove` inside `Vec::insert` (`block_store.rs:89`), called
from `BlockStore::split_block` (`block_store.rs:468`) via `apply_delete` (`transaction.rs:708`).
Only 22 samples are in the string copy.

## 3. Code path

**(a) deleteSplits.** The base is a single item, `S:0..2n+10`. Range i is `[2i+1, 2i+2)`.
In `TransactionMut::apply_delete` (`src/transaction.rs:686`), `find_index` is a binary search
(`block_store.rs:49-77`). The range starts inside the tail block `[2i, end)`, so it splits at
offset 1 (`transaction.rs:706-711`), then splits `[2i+1, end)` again at `clock_end`
(`transaction.rs:724-731`). `BlockStore::split_block` (`block_store.rs:457-469`) → `Item::splice`
(`block.rs:634`) → `Item::split_off` (`block.rs:891-898`) → `ItemContent::splice`
(`block.rs:2083`). `split_str` (`block.rs:1699-1726`) maps the UTF-16 offset to bytes by walking
`chars()` from the start (O(offset), and offset is 1 here). Then **two fresh `SplittableString`s**
are built (`block.rs:2095-2096`) and the original dropped (`:2097`): the left copy is 1 byte, the
right copy is the whole tail, L−1 then L−2 bytes with L = 2n+10−2i. The block-list insert
(`block_store.rs:467`) lands one slot before the last element and moves 1 entry.

Total bytes copied are Σᵢ (2Lᵢ − 3) = **2n² + 19n**, which is 5.0·10¹¹ bytes at n = 500k. That is
O(n) per range from the string copy, not from the `Vec`.

**Yjs on the same shape.** `readAndApplyDeleteSet` (`utils/DeleteSet.js:278-332`) has the same
loop shape: `findIndexSS`, then `splitItem` at the start (`:303`) and at the end (`:312`), with
`structs.splice(index+1, 0, …)` also landing next to the last element. `splitItem`
(`structs/Item.js:85-121`) calls `ContentString.splice` (`structs/ContentString.js:51-66`). That
does `this.str.slice(offset)` and `this.str.slice(0, offset)`, which V8 implements as a
SlicedString: O(1), sharing the parent buffer, for results of 13 characters or more (a V8
internal, not in this repo). The measured Yjs exponent of 0.97 agrees: each split is O(1).

**(b) inFrameDeleteSplits** (n new 2-char items under client 3, then one range inside each).
Each first split (`transaction.rs:708`) inserts into client 3's `Vec` at index 2i+1 of an n+i
element list. That moves n−i−1 entries of 24 B each (assumed size: `Block` is `Box<Item>` or a 16-byte
`BlockRange`, plus the tag; `block.rs:216`, `:1355`). That is Σ ≈ 24·n²/2 bytes, 1.2·10¹¹ at
100k, which matches the profile. Yjs does the same `structs.splice` (`DeleteSet.js:303`) on a JS
array, so it is quadratic too (exponent 1.70). This shape is outside this leaf's fix; see 4.

## 4. Fix design

**Patch: split by copying the smaller side.** This is in `yrs/src/block.rs` only. It does not
change the encoding or the order of operations.

```diff
 pub struct SplittableString { content: SmallString<[u8; 8]>,
+    start: usize }   // bytes [0, start) are dead; the live string is content[start..]
-  as_str/Deref/len_utf8/block_offset/from_block_offset/Display/Into<..>: self.content
+  ... &self.content[self.start..]  (Into<SmallString>/Into<Box<str>> copy when start > 0;
+  From<..> sets start = 0; push_str unchanged: it appends after the live bytes)
 ItemContent::splice, String arm (block.rs:2092-2099):
   let (l, r) = split_str(&string, offset, encoding);
-  let left = l.as_ref().into(); let right = r.as_ref().into();
-  *self = ItemContent::String(left); Some(ItemContent::String(right))
+  match (l, r) {
+    (Cow::Borrowed(l), Cow::Borrowed(_)) => {
+      let cut = string.start + l.len();
+      if l.len() <= string.len_utf8() - l.len() {
+        // the left side is smaller: copy it, and the right side takes the buffer
+        let left = SplittableString::from(l);
+        let mut right = std::mem::replace(string, left);
+        right.start = cut;
+        right.compact_if_sparse();   // copy the live bytes when start > live len (amortised O(1))
+        Some(ItemContent::String(right))
+      } else { // the right side is smaller: copy it, and truncate the left in place
+        let right = SplittableString::from(&string.content[cut..]);
+        string.content.truncate(cut); Some(ItemContent::String(right)) }
+    }
+    (l, r) => { /* surrogate path, block.rs:1729: keep today's two copies */ }
+  }
```

Each split then costs O(min(left, right)) bytes: O(1) per range here, so the shape becomes linear;
any cut sequence on one block totals O(L log L) (smaller-half argument). **Estimated size: about
50 lines** changed in `block.rs`: about 25 in `SplittableString` and its
impls (`block.rs:1583-1691`), about 20 in `ItemContent::splice`, and 5 in `compact_if_sparse`.
Add about 30 lines of tests.

**Invariants it keeps.** *Block order and pointers:* the left `Box<Item>` is still `self`; only
the content buffer moves; `split_block` and the `Vec` insert are untouched. *Merge/squash at
commit:* `try_squash` (`block.rs:664`, `:2120`) uses `push_str`, which appends after the live
bytes, so it stays correct with `start > 0`. *Encoding:* every reader goes through
`as_str`/`Deref`, which return exactly the live bytes, so updates are byte-identical. *Delete
set:* untouched (IDs and lengths only). *GC:* replacing a deleted item's content drops the
buffer; `compact_if_sparse` bounds memory at 2× the live bytes. `len_utf16`/`block_offset` must
use the live slice; the item's UTF-16 `len` is stored separately.

**yrs tests covering this code:** `block.rs:2452/2460/2474` (`splittable_string_len`, `_push_str`,
`_split_str`); `types/text.rs:1733-1806` (`delete_*`), `:2412-2480` (multi-byte deletes),
`:2945-3044` (`utf16_*` surrogate splits); `doc.rs:1123-1173` (snapshot splitting);
`update.rs:1227` (`test_v2_encoding_of_fragmented_delete_set`). Add: the deleteSplits shape at
about 200k (time bound, text equal to the unpatched result), and a randomized split/squash/encode
test against a plain `String` model that covers `start > 0` with `push_str`.

**Alternatives rejected.** (1) A B-tree or rope for `ClientBlockList` (the planner's guess): no
effect on this shape (0 samples in `Vec::insert`); it would fix inFrameDeleteSplits, but it is a
large change and Yjs has the same O(n) splice there. (2) Shared `Arc<str>` slices (the V8
analogue): O(1) both sides, but needs refcounts, copy-on-write in `push_str`, and a one-char
survivor pins the whole buffer (1 MB here). (3) Batching all cuts of a block in `apply_delete`:
fixes delete sets only; integration splits via `get_item_clean_start/end`
(`block_store.rs:419-434`) stay quadratic; about 100 lines in the hardest loop. (4) Descending
range order plus truncate: still pays the O(offset) UTF-16 scan in `split_str` per cut, reorders
`merge_blocks`, and covers `apply_delete` only. *Residual (not this shape):* `split_str` scans
from the start, so descending cuts in one huge block (possible via integration splits) cost
O(offset) each; a ~10-line follow-up scanning from the end (`chars().rev()` with the stored UTF-16
`len`) when offset > len/2 makes the mapping O(min) too. The fourth patch does this and more (an O(1) cut for ASCII blocks); see
[yrs-split-offset.md](yrs-split-offset.md).

## 5. Cost driver and a pre-apply bound

The cost is driven by **bytes moved**, not by the number of ranges. *String term*
(deleteSplits): Σ over cuts of the bytes of the containing block right of the cut; ranges are
ascending, so a block of B bytes with cuts c₁ < … < c_k costs Σⱼ 2(B − cⱼ) (each range cuts at its
start and its end), 2n² + 19n here. *List term* (inFrameDeleteSplits): Σ over splits of
24 B × (blocks right of the insertion index in that client's list).

Fitted constants (CPU median ÷ modelled bytes): string term 32 / 80 / 54 / 35 / 28 ps/byte at
n = 25k / 50k / 100k / 200k / 500k; list term 28.0 / 28.7 / 29.3 ps/byte at 25k / 50k / 100k.
The list term is stable. The string term is higher at 100-200 KB tails, likely the allocator
(`_xzm_malloc_large_huge` and `mach_vm_reclaim` take about 5% of samples at 500k). The bound is
therefore **cost ≈ k · bytes_moved, with k ≤ 80 ps/byte (about 30 ps/byte for large tails)** on
this M1 Pro. At 500k that predicts 5.0·10¹¹ B × 28 ps = 14 s, against 14.1 s measured. A coarser
bound is ranges × 2 × (largest string-block bytes touched).

**Pre-apply computation: cheap.** Decode the delete set (O(ranges)), run `find_index` per range on
the current doc without mutating it (O(ranges · log blocks)), group cuts by block, and sum
2(B − cⱼ) and 24·(len − index); B is `len_utf8`, O(1). Clocks are UTF-16, so multiply by up to 3
for bytes. Caveat: when the update also carries structs (inFrameDeleteSplits), the deletes hit
blocks it creates, so first count its structs per client from the struct headers. After the patch
the string term drops to Σ min(left, right) (O(1) per range here); only the list term, shared with
Yjs, remains.
