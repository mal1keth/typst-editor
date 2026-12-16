# typst-ts-compiler (patched typst.ts compiler)

Upstream typst.ts `v0.7.0-rc2` (pinned in `UPSTREAM`) plus `jump.patch`, which adds two methods to the
wasm `TypstCompiler`: `jump_from_click(page, x, y)` and `jump_from_cursor(path, utf16_offset)`
(preview click to source, and source cursor to preview position, via `typst-ide`). Nothing from
upstream is vendored; the build clones it.

## Build

    bash wasm/typst-ts-compiler/build.sh

Swarm form (machine-wide lock): `bash .swarm/heavy.sh bash wasm/typst-ts-compiler/build.sh`.

Optional env vars: `TYPST_TS_DIR` (upstream checkout, default `~/.cache/typst-editor/typst.ts-af2047e`),
`CARGO_TARGET_DIR` (default `$TYPST_TS_DIR/target`), `OUT_DIR` (default `wasm/dist/typst-ts-web-compiler`).

Output (`wasm/dist/` is git-ignored): `OUT_DIR/pkg/` (glue, `.d.ts`, `typst_ts_web_compiler_bg.wasm`),
`OUT_DIR/package.json` (private, `@typst-editor/typst-ts-web-compiler`), `OUT_DIR/BUILD_INFO.json`
(upstream commit, patch and wasm sha256, wasm size; no timestamps, so rebuilds are reproducible).
Load it with typst.ts `init({ getWrapper, getModule })` pointing at `pkg/wasm-pack-shim.mjs` and the wasm.

Check: `node wasm/typst-ts-compiler/smoke.mjs && node --test wasm/typst-ts-compiler/test/`.

## Regenerating the patch

`build.sh` resets the checkout and re-applies the patch, so capture edits first:

    git -C "$HOME/.cache/typst-editor/typst.ts-af2047e" diff > wasm/typst-ts-compiler/jump.patch

Only `packages/compiler/{Cargo.toml,src/lib.rs,src/jump.rs}` and `Cargo.lock` may change. New
files must be `git add -N`'d in the checkout to appear in the diff.

## Toolchain

rustup (the checkout pins Rust 1.89 via `rust-toolchain.toml`), target `wasm32-unknown-unknown`,
`wasm-pack`, Node, git.
