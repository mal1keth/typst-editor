# Vendored crates

## yrs (D-047)

- **Source:** crates.io `yrs` 0.28.2, `.crate` sha256
  `66d201de14c6b37b866118d07877abb471f07959c2c6a5cfb0f94235944804d3` (the checksum the
  lockfile recorded before vendoring), built from y-crdt commit
  `1c77e8b456828535ed7e71284cd43a14c5d9c237`, path `yrs` (see `yrs/.cargo_vcs_info.json`).
- **Wiring:** `rust-server/Cargo.toml` keeps `yrs = "0.28.2"` and adds
  `[patch.crates-io] yrs = { path = "vendor/yrs" }`.
- **Why:** unpatched yrs copies both halves of a string block on every split, so a delete set
  that cuts one long block n times copies O(n^2) bytes (deleteSplits(500k): ~14 s of CPU).
  The patch gives `SplittableString` a live-start offset and copies only the smaller side of a
  split (`rust-server/docs/yrs-deletesplits.md` sections 3-4). Encodings are byte-identical.
  After a split a heap buffer whose capacity exceeds 2x its live bytes (dead prefix or truncated
  tail) is re-stored at exact size, and a clone holds only the live bytes, so memory stays within
  2x of pristine. Cost: `start: usize` grows `SplittableString` 24 -> 32 B, `ItemContent`
  32 -> 40 B, `Item` 160 -> 168 B on 64-bit (a `u32` start pads to the same sizes).
- **Byte-identity proof:** the test `delete_splits_shape_200k` pins the v1 state hash
  `22f66e4e4afb044b`; the same test run on the pristine commit gives the same hash.
- **Patch:** `yrs-split-smaller-side.patch` (relative to the crate root; for upstream apply it in
  a y-crdt checkout with `git apply --directory=yrs yrs-split-smaller-side.patch`).
- **History:** the first commit adds the crate unmodified ("vendor yrs 0.28.2 unmodified"), the
  next commit applies the patch, its tests, this README and the patch file.

### Verify that the pristine commit matches crates.io

    cargo fetch --manifest-path rust-server/Cargo.toml   # or any build that has yrs 0.28.2 cached
    git worktree add /tmp/yrs-pristine <pristine-commit>
    diff -r ~/.cargo/registry/src/index.crates.io-*/yrs-0.28.2 /tmp/yrs-pristine/rust-server/vendor/yrs
    # only difference expected: `.cargo-ok` exists in the registry copy

### Drop the vendor copy once upstream ships the fix

Bump `yrs` in `rust-server/Cargo.toml` to the fixed release, delete the `[patch.crates-io]`
section and `rust-server/vendor/` (this directory), then rebuild to refresh `Cargo.lock`.
