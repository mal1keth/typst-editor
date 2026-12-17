# Notice: vendored and modified copy of yrs

This directory is a vendored copy of **yrs 0.28.2**, the Rust port of Yjs, by the y-crdt authors
(https://github.com/y-crdt/y-crdt). It was taken from the crates.io package `yrs-0.28.2`, which was
published from y-crdt commit `1c77e8b456828535ed7e71284cd43a14c5d9c237` (path `yrs`). yrs is licensed
under the MIT License. `LICENSE` in this directory is the licence text from the root of the y-crdt
repository at that commit.

**Modified** by two patches. On 2026-12-17 this copy was changed by `../yrs-split-smaller-side.patch`, in
`src/block.rs` only. When a string block is split, only the smaller side is copied and the larger side
keeps its buffer. This makes many ascending cuts of one block linear instead of quadratic. The patch
also adds tests. On the same date `../yrs-inspect.patch` changed `src/lib.rs` and `src/transaction.rs`
and added `src/inspect.rs`: a read-only `inspect` module (block counts, lengths, string sizes, GC flag, origins, right neighbour and root start per
client) and `TransactionMut::clear_pending`, with tests. Everything else is unchanged from the
published crate. `../README.md` describes how
to verify that and how to drop the copy once upstream ships an equivalent fix.
