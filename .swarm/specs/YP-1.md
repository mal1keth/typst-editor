# YP-1: Root cause of yrs's slow `deleteSplits(500k)` (analysis only, no code changes)

**Context:** `rust-server/docs/yrs-vs-yjs.md`. One 1.99 MB update holding 500k delete ranges
(`deleteSplits(500_000)` in `apps/server/scripts/crdt-bench/shapes.ts`) takes 12.9 s in yrs 0.28.2 and
1.2 s in Yjs 13.6.29. The base doc is a single 1M-char item by the server client, and range i deletes
clock 2i+1, length 1, so every range splits a block. One unverified guess: each split is an O(n)
`Vec` insert into the client's block list (O(n²) overall). Confirm or refute it with evidence; don't
assume.

yrs source: `~/.cargo/registry/src/index.crates.io-*/yrs-0.28.2/` (upstream y-crdt commit
1c77e8b456828535ed7e71284cd43a14c5d9c237, path `yrs`). Yjs source: `node_modules/.pnpm/yjs@13.6.29/`.

## Do
1. **Scaling.** Measure apply time in both runtimes for deleteSplits(n) at n = 25k, 50k, 100k, 200k
   and 500k, using the existing runners (`crdt_bench attack <dir>` and
   `node --expose-gc apps/server/scripts/crdt-bench/yjs.mjs attack <dir>`) on attack dirs you generate
   with a scratch script in $TMPDIR that imports `shapes.ts` and writes the CB-shared fixture layout
   (base.bin, prelude.bin, updates.bin). Report the exponent: the slope of log(time) against log(n).
   Do the same for `inFrameDeleteSplits(n)` at 25k, 50k and 100k, since it may share the path.
2. **Profile.** Build the yrs runner with symbols:
   `CARGO_PROFILE_RELEASE_DEBUG=line-tables-only bash .swarm/cargo.sh build --release --example crdt_bench`.
   Run the 500k attack and, while it runs, take `sample <pid> 8 -file <out>` (macOS built-in; no
   installs). Report the heaviest stacks with their sample share.
3. **Code path.** Read the yrs functions on the hot stack (file:line in 0.28.2) and explain the
   complexity: which loop or which data-structure operation is O(n) per range. Contrast it with
   Yjs's `readAndApplyDeleteSet` / `splitItem` path and say why Yjs is linear on this shape.
4. **Fix design.** Propose the smallest algorithmic patch to yrs that makes this shape linear (or
   n log n) without changing semantics or the encoding. Give a pseudo-diff naming the functions,
   an estimate of the lines changed, the invariants it must keep (block order, merge/squash at
   commit, the transaction's delete set, the GC), and which yrs tests cover that code. Name
   alternatives you rejected and why.
5. **Cost driver.** Say which count drives the cost: delete ranges, blocks split, blocks in the
   client's list, or a product of these. Fit the constant from step 1, so a pre-apply bound can be
   set (for example "cost ≈ k · ranges · blocks touched"). Note whether the count can be computed
   from the update bytes plus the current doc state before applying, and how cheaply.

## Deliverable
`rust-server/docs/yrs-deletesplits.md`: findings 1-5 with numbers, the profile excerpt (at most 40
lines), and the code citations. Keep it under 200 lines. Commit only that file.

## Done when
The file exists, every claim is backed by a measurement or a code citation, and the scaling table
covers both runtimes.
