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
- **Second patch (D-053):** `yrs-inspect.patch`, its own commit ("WS-01: yrs inspect and
  clear_pending"), touches `src/lib.rs`, `src/transaction.rs` and the new `src/inspect.rs` only
  (not `src/block.rs`), so each patch applies on its own to the pristine crate. It adds:
  - `yrs::inspect`: a read-only `Inspect` trait on every `ReadTxn` with `client_len`,
    `find_index` (the block holding a clock), `block_at` (`BlockInfo{clock, len, utf8_len,
    deleted, string, gc, origin, right_origin, right}`), `total_blocks` and `root_start` (the first
    item of a named root type; C1, added by a second commit "WS-01b: yrs inspect: gc, origin,
    right_origin, right, root_start", whose diff is appended to the patch file), for the
    WebSocket cost estimator. Nothing is mutated.
  - `TransactionMut::clear_pending`: drops `store.pending` and `store.pending_ds`, so an update
    that refers to missing data leaves nothing behind.
  Tests are in `src/inspect.rs`. Apply both in order with `git apply yrs-split-smaller-side.patch`
  then `git apply yrs-inspect.patch` inside the pristine crate.
- **Third patch: chunked block list**, `yrs-chunked-block-list.patch`. It touches `src/block_store.rs`, `src/block_store_tests.rs` (new),
  `src/lib.rs` and `src/store.rs`.
  - **Why:** a profile of replace-all 9,000 on a 30k-edit document (213-224 ms) put 94% of the samples in
    `memmove`, from `BlockStore::split_block` (49.5%) and `Store::materialize` (49.1%): every split
    inserts into one `Vec` per client and moves every later block, so k splits on n blocks cost O(k n).
  - **Design:** `ClientBlockList` (`src/block_store.rs`) stores the blocks in chunks of at most 1,024
    (8 under `cfg(test)`), with prefix counts, each chunk's first clock and a lookup hint. An insert or a
    removal moves at most one chunk plus a prefix update, wherever it happens. The API and the block
    sequence are unchanged; two encode loops in `src/store.rs` iterate instead of indexing. Details in
    `rust-server/docs/yrs-block-list.md`.
  - **Byte-identity proof:** the frozen checks in `src/block_store_tests.rs` (a model test of every list
    operation, a 5,000-block sequential test, four document-level shapes with pinned v1 and v2 state
    hashes) were written and pinned on the unpatched code and run unchanged on the patch. The 56 benchmark
    fixtures end in identical v1 and v2 full-state encodings, state vectors and text before and after.
  - **Tests:** yrs's upstream suite at `1c77e8b` with all three patches: 439 unit tests passed, 1 ignored
    (upstream's own `#[ignore]`), 34 doctests. With the first two patches it is 424 + 1 ignored + 34, so
    the patch adds 15 tests and fails none. The suite also passes with the test chunk size set to the
    production 1,024. The chunk tests pass under Miri.
  - **Apply:** after the two others, `git apply yrs-chunked-block-list.patch` inside the crate; for
    upstream, `git apply --directory=yrs yrs-chunked-block-list.patch` in a y-crdt checkout.
  - **Standalone:** it touches `src/block_store.rs`, `src/block_store_tests.rs` (new), `src/lib.rs` and
    `src/store.rs`, and `git apply --check` succeeds both on the crate with the other two patches and on
    the pristine commit `1c77e8b` alone.
- **Fourth patch: split offsets**, `yrs-split-offset.patch`. It touches `src/block.rs`, `src/lib.rs` and
  `src/split_offset_tests.rs` (new).
  - **Why:** a profile of a paste replace (one ~1 MB ASCII string block; another client replaces the first
    10,000 "foo" with "barbaz" in one transaction, last to first; 6.4-6.6 s per apply) put 99.9% of the 11,448
    samples inside `apply_update` in `split_str`, which converts a UTF-16 offset to a byte offset by walking
    the string from its start. 11,427 samples came through `ItemContent::splice` from `Item::split_off`,
    `Store::materialize` and `Update::integrate`. k cuts of one block cost O(k L).
  - **Design:** `Item::split_off` and `Item::trim` pass the item's `len` (its string's UTF-16 length) to a new
    `ItemContent::splice_item`, which calls `split_str_utf16`. If the string's byte length equals that
    length, every character is ASCII and the cut is at the byte `offset`, in O(1). Otherwise the walk starts at
    the nearer end, so it covers at most min(p, L - p) units and never more than the bytes the smaller-side copy
    already copies. `ItemContent::splice` keeps its signature. Details in `rust-server/docs/yrs-split-offset.md`.
  - **Byte-identity proof:** the frozen checks in `src/split_offset_tests.rs` were written and pinned on the
    unpatched code and run unchanged on the patch. All 68 benchmark fixtures end in identical v1 and v2
    full-state encodings, state vectors and text before and after.
  - **Tests:** yrs's upstream suite at `1c77e8b` with all four patches: 451 unit tests passed, 1 ignored
    (upstream's own `#[ignore]`), 34 doctests. With the first three patches it is 439 + 1 ignored + 34, so
    the patch adds 12 tests (8 frozen, 4 in `src/block.rs`) and fails none.
  - **Apply:** after the other three, `git apply yrs-split-offset.patch` inside the crate; for upstream,
    `git apply --directory=yrs yrs-split-offset.patch` in a y-crdt checkout.
  - **Standalone:** it does not apply on its own. `git apply --check` on the pristine crate plus only
    `yrs-split-smaller-side.patch` fails in `src/lib.rs` (hunk at line 650: it needs the context the third
    patch adds there); the `src/block.rs` part applies. It applies on the crate with all three other patches.
- **Fifth patch: squash runs and surrogate cuts**, `yrs-squash-run-surrogate.patch`. It touches `src/block.rs`,
  `src/block_store.rs`, `src/lib.rs` and `src/squash_surrogate_tests.rs` (new).
  - **Why:** two costs found by the round-3 review of the WebSocket port.
    - X0: one 343 KB frame of 40,000 chained one-character items took 102 ms and peaked at 1.05 GB RSS.
      `ClientBlockList::squash_left` merged the run from right to left, so every step copied all the text
      merged so far (n²/2 bytes), and each absorbed block kept its copy until the end.
    - X4: 1,000 delete ranges cutting inside the surrogate pairs of a 500,000-emoji block took 239 ms.
      `split_surrogate` copied the whole piece and `splice_inner` copied it again.
  - **Design:** `squash_left` finds the run first, using `Block::can_squash`, `Item::can_squash` and
    `ItemContent::can_squash`, the same conditions `try_squash` uses. It then squashes the run into its leftmost
    block from left to right. Splits find the cut as a `StrCut` (`utf16_cut`, `utf16_cut_forward`) and copy only
    the smaller side of an in-pair cut. The larger side keeps the buffer, with U+FFFD written over the pair's last
    three bytes or appended in its place. Details are in `rust-server/docs/yrs-squash-run-surrogate.md`.
  - **Byte-identity proof:** the `pin` tests in `src/squash_surrogate_tests.rs` (12) were written and pinned on
    the unpatched code and run unchanged on the patch. All 80 benchmark fixtures end in identical v1 and v2
    full-state encodings, state vectors and text before and after.
  - **Regression tests:** the `bound` tests (3) measure heap allocation with a test-only counting allocator. They
    fail on the unpatched code (301 MB peak for a 20,000-item run; 1.6 GB allocated for 200 in-pair cuts) and
    pass on the patch.
  - **Tests:** yrs's upstream suite at `1c77e8b` with all five patches: 471 unit tests passed, 1 ignored, 34
    doctests. With the first four patches it is 451 + 1 ignored + 34, so the patch adds 20 tests and fails none.
  - **Apply:** after the other four, `git apply yrs-squash-run-surrogate.patch` inside the crate; for upstream,
    `git apply --directory=yrs yrs-squash-run-surrogate.patch` in a y-crdt checkout.
- **Tests:** `cargo test --release --manifest-path rust-server/vendor/yrs/Cargo.toml --lib --
  --skip compatibility_tests --skip edit_traces_tests` (the skipped tests read data files that
  the crates.io package does not ship).

### Verify that the pristine commit matches crates.io

    cargo fetch --manifest-path rust-server/Cargo.toml   # or any build that has yrs 0.28.2 cached
    git worktree add /tmp/yrs-pristine <pristine-commit>
    diff -r ~/.cargo/registry/src/index.crates.io-*/yrs-0.28.2 /tmp/yrs-pristine/rust-server/vendor/yrs
    # only difference expected: `.cargo-ok` exists in the registry copy

### Drop the vendor copy once upstream ships the fix

Bump `yrs` in `rust-server/Cargo.toml` to the fixed release, delete the `[patch.crates-io]`
section and `rust-server/vendor/` (this directory), then rebuild to refresh `Cargo.lock`.

## tungstenite (D-127)

- **Source:** crates.io `tungstenite` 0.29.0, `.crate` sha256
  `6c01152af293afb9c7c2a57e4b559c5620b421f6d133261c60dd2d0cdb38e6b8` (the lockfile checksum before
  vendoring), git `c2921718b76f0ed8c69a895397ed981e4a321f6f` (see `tungstenite/.cargo_vcs_info.json`).
  Licences: `tungstenite/LICENSE-MIT`, `tungstenite/LICENSE-APACHE`.
- **Wiring:** the dependency stays `tokio-tungstenite = "0.29.0"`; `[patch.crates-io] tungstenite =
  { path = "vendor/tungstenite" }`. `cargo tree -i tungstenite` shows the path copy under
  tokio-tungstenite (direct and through axum). The crate is also a workspace member so that
  `cargo test -p tungstenite` runs its own suite (its dev-dependencies are in `Cargo.lock` for that).
- **Why:** `FrameCodec::read_frame` reserves the frame length in `in_buffer`, then `split_to(len)`s the
  payload out. Once the message drops, `in_buffer` is the only owner of the frame-sized allocation and
  later reserves reuse all of it, so a socket that once received an ~8 MiB frame keeps ~8-10 MiB until it
  closes (R7-TB: +89.9 MiB for 10 such sockets against a small-frame control).
- **Files that differ from crates.io:** `src/protocol/frame/mod.rs` (the D-127 patch and its test) and `src/protocol/message.rs` (`usize::max_value()` -> `usize::MAX`, for clippy).
- **Patch** (one hunk in `src/protocol/frame/mod.rs`, marked `typst-editor patch (D-127)`): when the
  buffer's capacity before the split exceeds max(2 x read buffer size, 64 KiB) and the leftover is
  shorter than one read (~16 KiB here), the leftover bytes move to a fresh `BytesMut` of the read buffer
  size. The 2x keeps busy small-frame streams off the branch (`bytes` doubles a full buffer by itself);
  the leftover check stops quadratic copying when a large `from_partially_read` part holds many frames
  (4 MiB of 1 KiB frames: 794 ms before this check, 0.19 ms after). Same condition as the upstream PR,
  https://github.com/snapview/tungstenite-rs/pull/588. The capacity is taken before
  the split because afterwards it only counts the tail's room. Test:
  `protocol::frame::tests::read_buffer_shrinks_after_large_frame` (fails on the pristine copy: capacity
  8,403,968 after the first small frame that follows an 8 MiB frame).
- **History:** first commit "R7-TB2: vendor tungstenite 0.29.0 unmodified", then "R7-TB2: free the read
  buffer after a large frame (D-127)", which touches only `tungstenite/src/protocol/frame/mod.rs`; its diff
  is the upstreamable patch (strip the `rust-server/vendor/tungstenite/` prefix).
- **Drop** the directory, the patch entry and the workspace member once upstream frees the buffer.
