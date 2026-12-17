# CB-2: yrs side of the CRDT benchmark: `rust-server/examples/crdt_bench.rs`

Read `.swarm/specs/CB-shared.md` first: it is the contract. One file:
`rust-server/examples/crdt_bench.rs`. Do not change Cargo.toml or Cargo.lock: use only `yrs`,
`serde_json` and std, which the crate already has.

- Implement the runner CLI exactly (typing, load, attack, hold), with the framed-list reader, the
  FNV-1a 64 text hash, and a counting `#[global_allocator]` (AtomicUsize live bytes, wrapping
  `std::alloc::System`; count alloc, dealloc, realloc and alloc_zeroed correctly).
- yrs: `Doc::new()`, `doc.get_or_insert_text("content")` before applying, one `transact_mut()` per
  applied update, `Update::decode_v1` + `txn.apply_update(..)` inside the timed region.
  For load, use `txn.state_vector().encode_v1()` and
  `txn.encode_state_as_update_v1(&StateVector::default())`. Any decode or apply error: print
  `{"runtime":"yrs","mode":..,"error":"..."}` and exit 1. If an update leaves pending structs or a
  pending delete set (check `txn.store().pending_update()` / `pending_ds()` or the 0.28
  equivalent), add `"pending": true` to the output.
- Self-check without CB-1's fixtures: add `#[cfg(test)]` tests in the example that write a tiny
  fixture dir (made with yrs itself: a doc with some text and two edits), run each mode's function
  and check the outputs and the hash (the FNV-1a 64 of "" is cbf29ce484222325).

## Done when
`bash .swarm/cargo.sh build --release --example crdt_bench` and
`bash .swarm/cargo.sh test --example crdt_bench` pass, clippy is clean on the example
(`bash .swarm/cargo.sh clippy --example crdt_bench -- -D warnings`), and
`rust-server/target/release/examples/crdt_bench hold none` prints its ready line (kill it after).
