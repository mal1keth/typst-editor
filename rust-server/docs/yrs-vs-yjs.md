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
- **yrs has a bad case that Yjs does not.** A 2 MB frame of 500k delete ranges, each splitting a
  block, takes 12.9 s in yrs and 1.2 s in Yjs, 11× slower. PR #14's cost limits were calibrated on
  Yjs. A port must recheck each threshold against yrs timings, and this shape needs its own bound.
- **The Rust WebSocket port needs the same protections as #14.** It needs the pre-apply cost limits
  and an apply step that can be killed. yrs's `apply_update` cannot be cancelled, and a Rust thread
  cannot be killed. `spawn_blocking` with a timeout only stops the waiting: the CPU work goes on,
  and the document is left mid-transaction. So "killable" in Rust means a separate process holding
  the document mirror, the same design as #14's worker. Running it is also cheaper than Node's
  (1.6 MiB bare process).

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
