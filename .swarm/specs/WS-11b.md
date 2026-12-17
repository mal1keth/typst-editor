# WS-11b: Wire mirror and ceilings into the actor (after WS-08c)

From WS-11's report. doc.rs / frames.rs changes, to make after WS-08c merges:
1. after_commit arms compaction when classify != Growth::Ok (not only == Soft), and the QuietTimer is gated
   with ceilings::may_compact(growth, &Quiet, &Limits).
2. Before frames.rs checks classify == Hard, also check env.ledger.refuses_growth(env.gen); true counts as Hard.
3. Call ledger.set_sockets(gen, conns.len()) on attach and detach, and
   ledger.set_mirror_used(gen, mirror.last_used()) after each prove or ensure_loaded. Collab or the actors run
   ledger.relief(now, limits.idle_drop_pressure) when over_budget() and act on it: Unload means flush and
   unload that actor; DropMirror means that actor calls mirror.drop_mirror(); RefuseGrowth is handled by item 2.
4. On Proof::Missing: time reload_mirror(), call charge_rebuild(charge_to, ms), then prove once more. A second
   Missing counts as Busy. ensure_loaded returning None means the load failed: don't rebuild main.

Then the socket tests: tests/parity/test/ws/apply-process.test.ts (plan §5.2 WS-11: mergePairs(150k) installed
on an empty file is killed, so every socket gets 1013 and the next sync has a new lineage; a second costly frame
within 10 s closes only the sender with 1013; a tab on another document keeps editing through the kill; an
honest restore after a reset is accepted; Soft compaction happens only when quiet).


apply-process.test.ts rows are Rust-only (Node v2 has no apply process); use YJS_TEST_LIMITS (C8) to make deadlines/limits small enough for fast tests. All of test/ws/ must stay green on Rust; no collab-worker process may remain (`pgrep -f '[c]ollab-worker'`).
