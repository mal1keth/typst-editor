# YP-3: Bench orchestrator compares several yrs builds, interleaved, and records machine load

Only `apps/server/scripts/crdt-bench/run.ts` changes. Read it and `rust-server/docs/yrs-vs-yjs.md` (Method).

1. `--yrs-bins name=path[,name=path…]` replaces `--bin` (keep `--bin <path>` as shorthand for
   `yrs=<path>`). Each name gets its own column; ratio columns are `yjs ÷ <name>` for each name.
   With two or more bins, also print a `<first> ÷ <last>` column (for example old ÷ new).
2. **Interleave:** for each scenario and each repetition r = 1..3, run yjs, then every yrs bin in the
   given order, before moving to r+1. Do this for typing, attack and load (load is still one process
   with runs=7 per runtime, run in the same interleaved order). Hold and idle stay as they are.
3. **Load:** record `os.loadavg()[0]` and `os.cpus().length` before each process. In the table,
   add a "machine load (1-min avg) min-max" line per section, and a warning line when the max is
   above the core count.
4. `--scenarios <comma list>`: run only these (attack slugs, or the words typing, load, hold, idle).
   The default is all.
5. Keep the raw-results JSON compatible: add fields only, rename nothing.

## Done when
`pnpm --filter @typst-editor/server lint` passes, and the same strict `tsc --noEmit` invocation as
CB-1 is clean on run.ts. A smoke run from apps/server passes:
`node --import tsx scripts/crdt-bench/run.ts --fix $TMPDIR/yp3-fix --scenarios typing,delete-splits-500k-ranges --yrs-bins a=<bin>,b=<bin>`,
with the same binary twice. Build it with `bash .swarm/cargo.sh build --release --example crdt_bench`;
the path is `rust-server/target/release/examples/crdt_bench`. The table must show columns a and b, an a ÷ b
ratio near 1, and the load line.
