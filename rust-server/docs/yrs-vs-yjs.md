# yrs 0.28.2 vs Yjs 13.6.29: the collaboration core, measured

Question: is the Rust server's CRDT work faster than the Node server's, and does yrs have bad cases
of its own? The benchmark measures only the CRDT library; no server or WebSocket code is involved.

## Results

Apple M1 Pro, 16 GB, macOS. Node 23.8.0 (production runs Node 22). The yrs side is a release build
(rustc 1.99.1). "Yjs ÷ yrs" above 1 means yrs is faster.

| Measure | Yjs (Node) | yrs (release) | Yjs ÷ yrs |
|---|---:|---:|---:|
| **Typing**: 4,735 one-keystroke updates into the 500k-struct doc | | | |
| per update, p50 | 2.96 µs | 0.92 µs | 3.2 |
| per update, p99 | 83.8 µs | 43.5 µs | 1.9 |
| per update, max | 6.84 ms | 0.84 ms | 8.1 |
| whole trace | 36.6 ms | 15.4 ms | 2.4 |
| **Loading**: 500,017 structs, 823k chars, 6.1 MB stored state (median of 7) | | | |
| apply the stored state to an empty doc | 1,432 ms | 403 ms | 3.6 |
| encode the state vector (18 B) | 0.06 ms | < 0.01 ms | n/a |
| encode a full sync update (6.1 MB, identical bytes) | 142 ms | 15.8 ms | 9.0 |
| **Attack frames** (apply time of the measured frame, median of 3 fresh processes) | | | |
| merge pairs, one fresh frame of 150k items (1.33 MB; the "1.45 MB frame") | 1,874 ms | 1,532 ms | 1.2 |
| merge groups 75k + tail 150k, then one 8 B delete range (after 2 setup frames) | 12,242 ms | 8,607 ms | 1.4 |
| merge-back of split pieces, m=150k (2.07 MB) | 4,120 ms | 716 ms | 5.8 |
| wide delete, one 9 B range over 3M unmergeable items (after 20 setup frames) | 1,620 ms | 213 ms | 7.6 |
| wide delete, one 8 B range over 500k unmergeable items | 108 ms | 34 ms | 3.2 |
| in-frame delete splits, N=50k (0.96 MB) | 764 ms | 711 ms | 1.07 |
| **delete splits, 500k ranges (1.99 MB)** | **1,190 ms** | **12,883 ms** | **0.09** |
| **Memory** | | | |
| RSS with the 500k-struct doc loaded | 260 MiB | 126 MiB | 2.1 |
| heap holding that doc (V8 heapUsed after GC; yrs live allocations) | 111 MiB | 94 MiB | 1.2 |
| bare process, no doc (RSS) | 58.6 MiB | 1.6 MiB | |
| idle server, empty data dir (RSS) | 184.5 MiB | 11.5 MiB | 16 |
| peak RSS during the typing run | 284 MiB | 127 MiB | 2.2 |
| peak RSS, wide delete over 3M items | 1,059 MiB | 591 MiB | 1.8 |

## What it means

- **Ordinary work is 2-9× faster with half the memory.** Typing, loading a big document and building
  a full sync all get faster. An idle Rust server needs 11.5 MiB against Node's 184.5 MiB.
- **The headline attacks are barely cheaper.** On the two shapes behind PR #14, yrs is 1.2× and 1.4×
  faster. One 8-byte delete frame still costs 8.6 s of CPU. The cost comes from the same item
  splitting and merging work that Yjs does, so changing runtime does not remove it.
- **yrs had a bad case that Yjs does not (now patched, see below).** A 2 MB frame of 500k delete
  ranges, each splitting a block, took 12.9 s in unpatched yrs and 1.2 s in Yjs, 11× slower. PR #14's cost limits were calibrated on
  Yjs. A port must recheck each threshold against yrs timings, and this shape needs its own bound.
- **The Rust WebSocket port needs the same protections as #14.** It needs the pre-apply cost limits
  and an apply step that can be killed. yrs's `apply_update` cannot be cancelled, and a Rust thread
  cannot be killed. `spawn_blocking` with a timeout only stops the waiting: the CPU work goes on,
  and the document is left mid-transaction. So "killable" in Rust means a separate process holding
  the document mirror, the same design as #14's worker. Running it is also cheaper than Node's
  (1.6 MiB bare process).

## The yrs patch for `deleteSplits` (D-047): before and after

The yrs-only bad case is fixed by a small patch to yrs. It is vendored in `rust-server/vendor/yrs/`
under `[patch.crates-io]`; `rust-server/vendor/README.md` says where it came from, and the patch
itself is `rust-server/vendor/yrs-split-smaller-side.patch`. The root cause and the design are in
`rust-server/docs/yrs-deletesplits.md`. When a text block is cut, only the smaller side is copied.

The same harness ran unpatched yrs 0.28.2 ("old") and the patched build ("new") alternately with Yjs.
Machine load was 6-11 on 8 cores, so timing differences under about 10% are noise.

| Measure | Yjs | yrs old | yrs new | old ÷ new |
|---|---:|---:|---:|---:|
| **delete splits, 500k ranges (1.99 MB)** | 908 ms | 12,350 ms | **278 ms** | **44** |
| **merge-back of split pieces, m=150k (2.07 MB)** | 3,881 ms | 690 ms | **50 ms** | **13.7** |
| merge pairs, one fresh frame of 150k items | 1,930 ms | 1,399 ms | 1,378 ms | 1.02 |
| merge groups 75k + tail 150k, then one delete range | 11,699 ms | 7,340 ms | 7,221 ms | 1.02 |
| in-frame delete splits, N=50k | 603 ms | 674 ms | 644 ms | 1.05 |
| wide delete over 500k / 3M unmergeable items | 79 / 575 ms | 33 / 202 ms | 33 / 203 ms | 1.0 |
| typing: p50 / p99 per update | 2.71 / 72.5 µs | 0.88 / 35.8 µs | 0.88 / 35.8 µs | 1.0 |
| loading the 500k-struct doc / encoding a full sync | 987 / 112 ms | 395 / 15.5 ms | 410 / 15.4 ms | 0.96 / 1.0 |
| heap holding the 500k-struct doc | 110.7 MiB | 94.3 MiB | 98.1 MiB | 0.96 |
| RSS with the 500k-struct doc loaded | 261 MiB | 126 MiB | 142 MiB | 0.89 |
| peak RSS, wide delete over 3M items | 1,088 MiB | 591 MiB | 684 MiB | 0.87 |

- yrs is now faster than Yjs on every shape measured except in-frame delete splits (0.94×, within noise).
  `deleteSplits` went from 11× slower than Yjs to 3.3× faster. The final text and the v1 state encoding are
  byte-identical to unpatched yrs: the 200k-range test pins the hash, and that hash was produced by the
  unpatched crate.
- **Cost: memory.** The string type gains an offset, so `SplittableString` grows from 24 to 32 bytes,
  `ItemContent` from 32 to 40 and `Item` from 160 to 168 (+5%). A `u32` offset doesn't help, because of
  alignment. Live heap grows by about 4% (8 bytes per item). RSS on macOS grows more, 11-16% on these
  documents. That is likely the macOS allocator's 16-byte size classes: a 168-byte item lands in the
  176-byte class, while 160 fit exactly. glibc, used in production, already rounds both sizes to the
  same 176-byte chunk, so production RSS should grow by about the heap figure. This is not yet measured
  on Linux.
- Tests: yrs's full upstream suite at commit 1c77e8b passes with the patch. That is 414 unit tests,
  including the edit-trace and compatibility data-set tests, and 34 doctests. The patch adds tests and
  fails none.

## The yrs patch for block-list splits: before and after

A third patch to the vendored yrs makes the per-client block list a chunked list (up to 1,024 blocks per
chunk), so a split or a squash no longer moves every later block. It fixes the cost of many splits in one
transaction, such as an honest replace-all. The root cause, the design and the costs are in
`rust-server/docs/yrs-block-list.md`; the patch itself is `rust-server/vendor/yrs-chunked-block-list.patch`.
"Before" here is yrs with the first two patches; "after" adds this one.

Same harness and fixtures as above, Yjs 13.6.29, release builds, Apple M1 Pro (8 cores). The 1-minute
machine load during the runs was 3.8-4.1 (typing), 3.4-3.8 (load), 3.2-4.2 (attacks); the calibration rows
below ran at 3.6-7.0 (median 5.3). Other sessions were running, so differences under about 10% are noise.

| Measure | Yjs | yrs before | yrs after | before ÷ after |
|---|---:|---:|---:|---:|
| typing p50 per update | 2.92 us | 0.88 us | 0.88 us | 1.00 |
| typing p99 | 74.75 us | 33.83 us | 5.25 us | 6.44 |
| typing max | 4,514 us | 414.75 us | 14.54 us | 28.52 |
| typing total (5,000 keystrokes) | 30.93 ms | 9.49 ms | 4.84 ms | 1.96 |
| load of the 500k-struct doc (median of 7) | 862.87 ms | 364.36 ms | 281.02 ms | 1.30 |
| encode full update | 93.95 ms | 15.41 ms | 16.00 ms | 0.96 |
| **merge pairs, one fresh frame of 150k items**, apply | 1,831.0 ms | 1,337.3 ms | **47.7 ms** | **28.01** |
| **merge groups 75k + tail 150k, then one delete range**, apply | 11,507.3 ms | 7,974.7 ms | **35.6 ms** | **223.84** |
| **in-frame delete splits, N=50k**, apply | 609.0 ms | 669.6 ms | **39.4 ms** | **16.98** |
| delete splits, 500k ranges, apply | 943.1 ms | 286.5 ms | 233.1 ms | 1.23 |
| wide delete over 500k unmergeable items, apply | 85.9 ms | 36.1 ms | 45.9 ms | 0.79 |
| wide delete over 3M unmergeable items, apply | 591.3 ms | 206.7 ms | 228.7 ms | 0.90 |
| merge-back of split pieces, m=150k, apply | 3,928.1 ms | 52.8 ms | 49.6 ms | 1.06 |
| doc RSS (500k-struct doc loaded) | 260.9 MiB | 145.8 MiB | 131.1 MiB | 1.11 |
| doc heap | 110.7 MiB | 98.1 MiB | 91.6 MiB | 1.07 |

Honest calibration rows (apply ms, median of 3 fresh processes):

| Measure | yrs before | yrs after | before ÷ after |
|---|---:|---:|---:|
| **replace-all 9,000 on a 30k-edit doc** | 215.48 | **12.59** | **17.12** |
| replace-all 10,000 | 115.33 | 13.77 | 8.38 |
| replace-all 1,000 | 13.85 | 1.40 | 9.89 |
| undo select-all, 50k-edit doc | 97.43 | 35.78 | 2.72 |
| undo select-all, 10k-edit doc | 9.74 | 7.04 | 1.38 |
| select-all delete, 330k-struct doc | 1,338.80 | 53.04 | 25.24 |
| select-all delete, 100k-struct doc | 132.86 | 14.42 | 9.21 |
| restore (replaceText) | 9.46 | 2.98 | 3.17 |
| 240k-char doc, deletes batch 1 / 2 / 3 | 19.00 / 20.44 / 21.30 | 18.02 / 18.16 / 18.37 | 1.05 / 1.13 / 1.16 |

- **Honest replace-all gains.** Replace-all 9,000 on a 30k-edit doc goes from 215 to 12.6 ms (17x) and
  replace-all 10,000 from 115 to 13.8 ms (8.4x). Yjs takes 1,024 ms on the 9,000 case. Before the patch
  the time grew 4x per doubling of the number of splits; after it, 2x.
- **Merge attacks.** The shapes that were quadratic in the block list fall by 17x to 224x (table above); the
  merge groups 100k + tail 400k then 100k exact ranges case goes from 26,546 to 68 ms. The other attack rows
  (two-frame siblings, chain-in-gap, rightOrigin null, the 100-frame sibling series) are unchanged within
  1-4%.
- **Residual slowdowns.** Wide deletes over 500k, 1.5M and 3M unmergeable items are 8-10% slower in the
  calibration run (33.6 to 36.5, 101 to 110, 201 to 223 ms), and 1M one-character ContentDeleted is 9%
  slower (200 to 219 ms). The default table's fresh-process run showed 36.1 to 45.9 ms for 500k, noisier.
  The cause is loops outside the list type that walk it by index through the lookup hint; see section 9 of
  `yrs-block-list.md`.
- **Memory.** Live heap holding the 500k-struct doc fell from 98.1 to 91.6 MiB and RSS from 145.8 to
  131.1 MiB (the old `Vec` growth slack goes away). Each client's list struct grows from 24 to 88 bytes,
  plus 36 bytes per chunk of up to 1,024 blocks. Peak RSS of the attack runs is lower or within 1%. Not
  yet measured on Linux.
- **Tests and byte identity.** Frozen checks pinned on the unpatched code (a model test, a sequential
  test, four document-level shapes with pinned v1 and v2 hashes) pass unchanged on the patch. All 56
  benchmark fixtures end in identical v1 and v2 full-state encodings, state vectors and text. yrs's full
  upstream suite with all three patches: 439 unit tests passed, 1 ignored (upstream's own), 34 doctests;
  the patch adds 15 tests and fails none.

## Method

- **Same bytes in both.** `apps/server/scripts/crdt-bench/fixtures.ts` generates every input once,
  with Yjs. The attack builders are copied unchanged from perf/phase-c's `measure-apply-cost.ts`
  (4e095f6) into `shapes.ts`, and the 500k-struct doc is `fragmentedTo(500_000)`. The typing trace
  has seed 42 and 5,000 keystrokes: 85% type a character, 10% backspace, 5% move the cursor. That
  gives 4,735 updates. Each runtime applies the same files. In every scenario both runtimes ended
  with identical text (FNV-1a 64 hash of `content`), and yrs reported no pending structs.
- **What is timed.** Decoding, applying and committing one update. In Yjs that is
  `Y.applyUpdate`, which includes its transaction cleanup. In yrs it is `Update::decode_v1`, then
  `apply_update`, then dropping the transaction (the commit, where yrs does GC and merging). Setup
  frames are applied first and timed separately.
- **Runs.** Every scenario runs in a fresh process: typing 3 times (the table shows the run with the
  median total), attacks 3 times (median), loading 7 times in one process (median).
- **Memory.** RSS comes from `ps` one second after the doc is loaded. Heap is V8 `heapUsed` after two
  `gc()` calls, against a counting global allocator in the yrs runner. Peak RSS comes from
  `/usr/bin/time -l`. The idle-server figures are each real server started on an empty temporary
  data directory and read with `ps` after `/api/health` answers.
- **Noise.** Runs were serialized under the machine-wide heavy-job lock, but other sessions were
  active. Yjs loading drifted from 1.1 s to 2.3 s over its 7 runs, and Yjs attack runs varied by up
  to 1.5×. yrs runs varied by about 10%. Both use the macOS allocator; production runs Linux and
  glibc, so absolute numbers will differ there, though the ratios should roughly hold.

Reproduce from the repository root. The run takes about 15 minutes, plus a 1 minute fixture build
the first time:

```sh
cargo build --release --manifest-path rust-server/Cargo.toml --bin typst-editor-server --example crdt_bench
cd apps/server && node --import tsx scripts/crdt-bench/run.ts --fix "$TMPDIR/crdt-bench" --out results.json
```

The yrs runner is `rust-server/examples/crdt_bench.rs`; the Yjs runner is
`apps/server/scripts/crdt-bench/yjs.mjs`.
