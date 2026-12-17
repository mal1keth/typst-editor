# Notice: vendored and modified copy of yrs

This directory is a vendored copy of **yrs 0.28.2**, the Rust port of Yjs, by the y-crdt authors
(https://github.com/y-crdt/y-crdt). It was taken from the crates.io package `yrs-0.28.2`, which was
published from y-crdt commit `1c77e8b456828535ed7e71284cd43a14c5d9c237` (path `yrs`). yrs is licensed
under the MIT License. `LICENSE` in this directory is the licence text from the root of the y-crdt
repository at that commit.

**Modified** by five patches. On 2026-12-17 this copy was changed by `../yrs-split-smaller-side.patch`, in
`src/block.rs` only. When a string block is split, only the smaller side is copied and the larger side
keeps its buffer. This makes many ascending cuts of one block linear instead of quadratic. The patch
also adds tests. On the same date `../yrs-inspect.patch` changed `src/lib.rs` and `src/transaction.rs`
and added `src/inspect.rs`: a read-only `inspect` module (block counts, lengths, string sizes, GC flag, origins, right neighbour and root start per
client) and `TransactionMut::clear_pending`, with tests. `../yrs-chunked-block-list.patch` changed
`src/block_store.rs`, `src/lib.rs` and `src/store.rs` and added `src/block_store_tests.rs`. The per-client
block list is stored in chunks of up to 1,024 blocks instead of one `Vec`, so a split or a squash no
longer moves every later block of that client. Two encode loops in `src/store.rs` iterate over the list
instead of indexing it. The patch adds tests. `../yrs-split-offset.patch` changed `src/block.rs` and
`src/lib.rs` and added `src/split_offset_tests.rs`. When a string block is split, the cut is found from the item's
stored UTF-16 length: in O(1) for an ASCII block, otherwise by walking from the nearer end of the string instead of
always from the start. The patch adds tests. `../yrs-squash-run-surrogate.patch` changed `src/block.rs`,
`src/block_store.rs` and `src/lib.rs` and added `src/squash_surrogate_tests.rs`. A run of blocks that merge at
commit is now found first and then squashed into its leftmost block from left to right, so each block's content is
copied once instead of the whole merged text at every step. A cut inside a surrogate pair now copies only the smaller
side, as a cut on a character boundary already did. The patch adds tests. Encodings are unchanged. Everything else is
unchanged from the published crate. `../README.md` describes how
to verify that and how to drop the copy once upstream ships an equivalent fix.
