# YP-2: Patch yrs so a split copies the smaller side (D-047), vendored under [patch.crates-io]

Read D-047 (binding) and `rust-server/docs/yrs-deletesplits.md` §3-4 (the design, with file:line).

1. **Vendor pristine.** Copy `~/.cargo/registry/src/index.crates.io-*/yrs-0.28.2/` to
   `rust-server/vendor/yrs/` (all files except `.cargo-ok`). Add to `rust-server/Cargo.toml`:
   `[patch.crates-io]` / `yrs = { path = "vendor/yrs" }`. Build, and commit this as its own commit,
   "vendor yrs 0.28.2 unmodified (y-crdt 1c77e8b)", with the Cargo.lock change. Then run yrs's own tests on the
   pristine copy and record the pass/fail/ignored counts (the BASELINE):
   `bash .swarm/heavy.sh env CARGO_TARGET_DIR=$PWD/rust-server/target/yrs-vendor cargo test --release --manifest-path rust-server/vendor/yrs/Cargo.toml`
   (`cargo.sh` only knows rust-server's manifest; heavy.sh gives you the lock. Cargo may download yrs's
   dev-dependencies from crates.io; that is expected). If tests that the package
   ships can't run (missing data files), list them; that is fine as long as the patched run has the same set.
2. **Patch** `rust-server/vendor/yrs/src/block.rs` as in §4: `SplittableString` gets a `start`
   offset (live bytes `content[start..]`); every reader goes through the live slice. Grep the whole
   vendored crate for direct uses of the `content` field and of `SplittableString` internals, and
   fix every one. `ItemContent::splice`, String arm: copy the smaller side (left smaller: the right
   side keeps the buffer with `start = cut`; right smaller: truncate the left in place). The
   surrogate path keeps today's behaviour. Add `compact_if_sparse` (copy the live bytes when
   `start > live len`) so memory stays ≤ 2× live. `push_str` appends after the live bytes. Into/From
   conversions are exact. Optional, ≤ 10 lines: §4's residual (`split_str` scans from the end when
   offset > len/2). Do it only if it is trivially correct, and say whether you did.
3. **Tests in the vendored crate** (block.rs `#[cfg(test)]`):
   (a) a randomized test (seeded, ≥ 2,000 ops) of split / push_str (squash) / encode against a plain
   `String` model, with ASCII, 2- to 4-byte chars and surrogate pairs, under both OffsetKind::Bytes
   and Utf16;
   (b) the deleteSplits shape at 200k in a Doc: the text after the delete equals the expected string,
   and the v1 encoding of the doc state equals the encoding produced by the pristine crate's logic.
   For the latter, produce the expected bytes with the pristine build once and store a hash (FNV-1a 64
   or sha) in the test.
   Then run yrs's whole test suite again. The pass set must equal the BASELINE plus your new tests.
4. **Server.** `bash .swarm/cargo.sh both`, `bash .swarm/cargo.sh clippy --all-targets -- -D warnings`,
   and full parity against Rust: `cd tests/parity && PARITY_TARGET=rust PARITY_MAX_WORKERS=2 pnpm exec vitest run`.
   Also `crdt_bench attack` on deleteSplits(500k) once, generating the fixture with
   `node --import tsx apps/server/scripts/crdt-bench/fixtures.ts $TMPDIR/yp2-fix` from apps/server.
   Report the time and the text hash, which must equal 1400cacdfb20b53f.
5. **Patch file and provenance.** `git diff <pristine-commit> -- rust-server/vendor/yrs >
   rust-server/vendor/yrs-split-smaller-side.patch`, with paths made relative to the yrs crate root
   (`a/src/block.rs`), so it applies to y-crdt's `yrs/` with `git apply --directory=yrs`.
   `rust-server/vendor/README.md` (≤ 30 lines): source (crates.io yrs 0.28.2, its .crate checksum from
   `~/.cargo/registry/cache`, y-crdt commit 1c77e8b), why it is vendored, how to verify that the
   pristine commit matches crates.io (`diff -r`), how to drop it once upstream ships the fix.

## Done when
Two commits (pristine vendor; patch + tests + patch file + README). yrs's test pass set equals the baseline
plus the new tests. Server build, tests, clippy and full Rust parity pass. deleteSplits(500k) keeps its
hash and is reported with its new time.
