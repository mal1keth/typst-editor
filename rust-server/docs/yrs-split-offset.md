# Why a descending replace-all over one long block was slow on yrs: root cause and patch design

Context: [yrs-vs-yjs.md](yrs-vs-yjs.md), [yrs-deletesplits.md](yrs-deletesplits.md) and
[yrs-block-list.md](yrs-block-list.md) (section 10 named this cost). File references are to the vendored
crate, `rust-server/vendor/yrs/src/...`. "Before" means the crate with the first three patches; "after" means
the same plus `rust-server/vendor/yrs-split-offset.patch` ("the fourth patch").

Measured on an Apple M1 Pro (8 cores, 16 GiB, macOS 26.2), release builds (rustc 1.99.1), Yjs 13.6.29. The
timing runs held the machine-wide lock exclusively; other interactive work was still running.

## 1. The question and the answer

**Question.** Why does applying a transaction that cuts one long string block many times, last cut first,
take seconds?

**Answer.** `split_str` (`src/block.rs`) turns a UTF-16 offset into a byte offset by walking the string from
its start. A cut at offset p costs O(p), so k cuts of a block of L units cost O(k L) when they go towards
the start. After the patch the cut of an ASCII block is O(1), and any other block is walked from the nearer
end.

## 2. The profile

Shape ("paste replace"): a fresh document holds one string block of about 1 MB (ASCII: 10,310 lines of 97
bytes, one "foo" each). Another client replaces the first k "foo" with "barbaz" in one transaction, from the
last occurrence to the first ("descending"). The update is applied to a fresh replica that holds the base.
Timed: decode, apply and commit.

macOS `sample`, 15 s, k = 10,000 (6.4-6.6 s per apply). 11,448 samples fell inside
`TransactionMut::apply_update`; 11,431 (99.9%) were self time in `split_str`.

| caller of `split_str` | samples |
|---|---:|
| `ItemContent::splice` <- `Item::split_off` <- `ItemPtr::splice` <- `Store::materialize` <- `Update::integrate` | 11,427 |
| `BlockStore::split_block_inner`, from `TransactionMut::apply_delete` | 4 |

Nothing else was above 0.1%. The inserted "barbaz" items have origins inside the long block, so each one
cuts it; by the time the deletes are applied the pieces are short.

## 3. The code path

`split_str` is called from `ItemContent::splice`, which `Item::split_off` and `Item::trim` use for a string
item. Who calls those:

- `Store::materialize`, from `Update::integrate`: an item whose origin lies inside an existing block splits
  that block first. This is the 11,427 samples above.
- `BlockStore::split_block`, from `TransactionMut::apply_delete` (a delete range that starts or ends inside
  a block) and from text edits.
- `Block::splice`, from update merging.

Cutting from the end towards the start leaves a long left piece, so every cut walks almost the whole block.
Ascending cuts walk a short prefix each time, which is why that order was already fast.

## 4. The fix

An item already knows its string's UTF-16 length: `Item.len`, set from `content.len_utf16()` in
`Item::new` and kept by every UTF-16 split, trim and squash. The patch passes it down.

- `ItemContent::splice_item(offset, encoding, item_len)` calls the old `splice` body (now a private
  `splice_inner`) with the length. `ItemContent::splice` keeps its signature and behaviour. `Item::split_off`
  and `Item::trim` pass `self.len`, read before it is changed. A split with `OffsetKind::Bytes` still uses
  `split_str`.
- `split_str_utf16(str, offset, utf16_len)` is new, next to `split_str`. When `utf16_len` is the string's
  real UTF-16 length it returns exactly what `split_str(str, offset, OffsetKind::Utf16)` returns, including
  the same `Cow` variants. It has three cases:
  1. **ASCII.** A character's UTF-8 length is at least its UTF-16 length, and equal only for ASCII. So if the
     byte length equals `utf16_len`, every character is ASCII and the cut is at byte `offset.min(len)`.
     O(1).
  2. **Nearer the start, or out of range.** If `offset > utf16_len` or `offset <= utf16_len - offset`, the
     old forward walk runs unchanged.
  3. **Nearer the end.** Walk `chars().rev()` from the end, skipping `utf16_len - offset` units. If the cut
     lands inside a surrogate pair, the same `split_surrogate` as in the forward walk is used.
- The rest of the string arm (the smaller-side copy and the surrogate arm) is unchanged.

The function does not check `utf16_len` against the string, because that check is O(L) and would put the
cost back in debug builds.

## 5. Non-ASCII blocks

A block with 2-, 3- or 4-byte characters takes case 3 or case 2. A split at offset p of a block of L units
walks min(p, L - p) units' worth of characters. The existing smaller-side copy (D-047) copies the smaller side
by bytes, and each side has at least as many bytes as UTF-16 units. So the walk never exceeds the copy, and
every string split costs O(smaller side), walk and copy together. Any monotone cut order over one block
(ascending or descending) is O(L) in total. The worst order, always cutting the middle of the largest
piece, is O(L log L).

Rejected:

- **A per-string ASCII flag or a cached UTF-16 length.** It grows `SplittableString` and `ItemContent`, and
  there is more code to keep in sync with every edit of the string.
- **An `is_ascii()` scan per split.** It is still O(offset); only the constant is smaller.

## 6. The precondition and the one upstream path that breaks it

The patch relies on `Item.len` equalling the string's UTF-16 length. yrs's clocks, ids and encodings
already rely on it. One upstream path breaks it: `Branch::insert_at` (used by `XmlFragment::insert`) in a
document with `OffsetKind::Bytes` converts the index to UTF-16 and then splits with `Bytes`, so it cuts that
many bytes and records UTF-16 lengths. That needs a string item directly inside an XML fragment (a
type-confused document), and unpatched yrs then already holds an item whose clocks do not match its
content. `Branch::remove_at` has no callers; text, array and update paths split by clock, in UTF-16. The
server uses `OffsetKind::Utf16` everywhere.

The patch keeps trusting `len`. It takes the ASCII cut only if the byte is a character boundary, and
otherwise falls through to cases 2 and 3, which walk real characters. With a correct `len` the result is
unchanged (every index of an ASCII string is a boundary). With a wrong `len` the result may differ from the
old walk's, but it cannot panic where the old walk did not.

## 7. Byte identity and tests

- **Frozen checks.** `src/split_offset_tests.rs` (8 tests) was written and pinned on the unpatched code (the
  suite passed with `src/block.rs` unchanged) and run unchanged on the patch: replace-all over one long
  ASCII block and over one long mixed block (2-, 3- and 4-byte characters), both orders; 400 delete splits
  at random UTF-16 clocks of a 4,000-character string with surrogate pairs (many land inside a pair); 300
  one-character inserts inside such a string, both orders; 6 seeds of 500 random inserts and deletes in one
  transaction (ASCII, BMP, with surrogates). Each test pins v1 and v2 hashes, checks that the replicas
  converge, reloads the state into a fresh document, and checks that every string item's length equals its
  string's UTF-16 length. On the old code, 4 planted bugs in `split_str` and `split_surrogate` were each
  caught.
- **Unit tests in `src/block.rs`** (4): `split_str_utf16` against `split_str` for every string of 0-6
  characters over `a`, `é`, `女` and `😀` (5,461 strings) and every offset up to 2 past the end, with the same
  strings and the same `Cow` variants; the same for 2,200 random strings (ASCII up to 3,000 characters, every
  surrogate interior offset of 50 of them); `splice_item` against `splice` (500 strings); and wrong lengths
  (341 strings, every length, every offset), which panicked before the boundary check and passes after it.
  On the new code, 4 planted bugs were caught; a fifth that only moves the forward/backward threshold
  changed nothing, as expected.
- **Fixtures.** All 68 fixtures end in identical v1 and v2 full-state encodings, state vectors and text
  (FNV-1a 64 hashes, before and after): the 500k-struct document after the 4,735-update typing trace, the 7
  default attacks, the 48 calibration cases and 12 paste-replace fixtures (ASCII and mixed, both orders,
  k = 1,000 / 5,000 / 10,000).
- **Upstream suite.** yrs's full suite at y-crdt `1c77e8b` with all four patches: 451 unit tests passed,
  1 ignored (upstream's own), 34 doctests. With three patches it is 439 + 1 ignored + 34, so the patch adds
  12 tests and fails none. `sync::awareness::test::awareness_summary` is flaky upstream (a 1 ms timestamp
  race); it failed once on the three-patch baseline and passed on rerun.
- **rust-server.** Its own tests (debug, as CI) with all four patches: 360 passed, 6 ignored, plus 12
  (`ws_pool`).
- **Review.** An independent review found one real defect, the `len` precondition of section 6, and it is
  fixed.

## 8. Results

Paste replace, apply ms (median of 3 in one process, before and after interleaved per k; Yjs is the median
of 3 fresh processes on the same update bytes). Machine load was 3.3-9.3 at the start of the run.

| text | order | k | update | yrs before | yrs after | before ÷ after | Yjs |
|---|---|---:|---:|---:|---:|---:|---:|
| ASCII | descending | 1,000 | 19,493 B | 64.49 | 1.91 | 34 | 6.36 |
| ASCII | descending | 5,000 | 99,493 B | 1,614.96 | 5.16 | 313 | 21.07 |
| ASCII | descending | 10,000 | 199,493 B | 6,430.02 | 10.34 | 622 | 40.12 |
| ASCII | ascending | 1,000 | 19,493 B | 0.98 | 1.01 | 0.97 | 6.57 |
| ASCII | ascending | 5,000 | 99,493 B | 4.99 | 3.64 | 1.37 | 19.08 |
| ASCII | ascending | 10,000 | 199,493 B | 10.29 | 7.52 | 1.37 | 34.20 |
| mixed | descending | 1,000 | 19,430 B | 57.72 | 1.17 | 49 | 6.47 |
| mixed | descending | 5,000 | 99,430 B | 1,423.61 | 6.28 | 227 | 20.56 |
| mixed | descending | 10,000 | 199,430 B | 5,637.78 | 11.56 | 488 | 40.21 |
| mixed | ascending | 1,000 | 19,430 B | 0.93 | 0.83 | 1.12 | 6.51 |
| mixed | ascending | 5,000 | 99,430 B | 4.74 | 4.26 | 1.11 | 18.97 |
| mixed | ascending | 10,000 | 199,430 B | 9.78 | 8.73 | 1.12 | 33.97 |

"Mixed" is 10,000 lines of about 103 bytes with 2-, 3- and 4-byte characters, one "foo" each (1.03 MB). The
update is about 19.5 bytes per occurrence.

Before, the descending time grows about 4x per doubling of k (quadratic); after, about 2x (linear), within
1.4x of ascending. All runs of a row end in the same text hash (yrs before, yrs after, Yjs), and yrs before
and after give identical v1 state hashes.

**After-profile** (ASCII descending, k = 10,000, 9.6-10.4 ms per apply): `split_str` has no samples. Of 7,991
samples inside `apply_update`, `memmove` is 45.7% (97% of it in the chunked block list's bounded inserts,
from `Store::materialize` 71.5% and `split_block_inner` 25.4%) and `ClientBlockList::find_index` is 21.8%.
Nothing else is above 3%.

**Regression check.** On the full table every before ÷ after ratio is 0.98-1.03, except typing max (59.3 to
14.6 us, the maximum of 4,735 samples, noisy) and encodeStateVector (0.00 ms in both). Of the 48 calibration
cases, 47 are within 0.98-1.06 or faster, and the text hashes are identical in every case. The details are in
[yrs-vs-yjs.md](yrs-vs-yjs.md#the-yrs-patch-for-string-split-offsets-before-and-after). Notable calibration
rows, apply ms before to after:

- descending origin splits, n = 50k (the "not estimated" attack): 3,323.76 to 26.65 (125x), the same offset
  walk.
- replace-all 10,000: 13.28 to 10.91 (1.22x); replace-all 1,000: 1.35 to 1.13 (1.20x); honest replace-all
  9,000 on a 30k-edit doc: 11.19 to 10.22 (1.10x).
- unchanged: undo select-all 50k 32.45 to 32.56; select-all delete 330k 50.95 to 50.95; wide delete 3M
  216.21 to 216.31; two-frame siblings 20k 25,172.82 to 25,113.76.

## 9. What it means for the server

These are findings for the people who own the estimator and the limits. They are not decisions.

- **No separate offset-walk term is needed.** After the patch a split of a string block costs O(1) to find
  the cut when the block is ASCII, and otherwise walks at most min(p, L - p) units' worth of characters.
  That never exceeds the smaller side's bytes, which the smaller-side copy already costs and which the
  estimator's string term already charges per cut (D-046.1 with the D-047 formula: per block, the sum of
  min(left, right) over its cuts, times min(3, ceil(utf8 / len))). Walk plus copy is at most about twice
  what that term charges.
- **A term that charges the old walk would now overcharge.** A term that charges the bytes scanned from the
  block start to each cut would charge about 10,000 x 0.5 MB = 5e9 bytes for the 10 ms apply of ASCII
  descending k = 10,000. If such a term has been added, it can be removed once this patch is merged.
- **The descending replace-all is no longer a slow shape.** 10-12 ms for 10,000 occurrences over 1 MB, within
  1.4x of the ascending order and 3.5-4x faster than Yjs. The calibration attack "descending origin splits
  n=50k (not estimated)" falls from 3.3 s to 27 ms.
- **Pre-existing, unchanged by the patch (an analysis, not measured).** The string term models a block's
  cuts in ascending order. An adversarial cut order (always the middle of the largest remaining piece) costs
  up to about L x log2(cuts) bytes per block for the copy, because each byte is on the smaller side at most
  log2 times; the walk adds at most the same again. The ascending model charges about L. For a bound that
  holds for every order, scale the term by ceil(log2(cuts + 1)) per block.
- **Recalibrate** as usual (`run.ts --calib`) on the merged code. The honest replace-all rows get 10-22%
  faster.
