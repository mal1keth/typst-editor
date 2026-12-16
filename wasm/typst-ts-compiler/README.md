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

Check: `node wasm/typst-ts-compiler/smoke.mjs && node --test wasm/typst-ts-compiler/test/*.test.mjs` (the glob form; `node --test <dir>/` fails on Node 23.8).

## Regenerating the patch

`build.sh` resets the checkout (`git reset`, `checkout`, `clean`), so any edit not captured into
`jump.patch` is lost. Edit in the checkout, then capture:

    C="$HOME/.cache/typst-editor/typst.ts-af2047e"
    git -C "$C" add -N packages/compiler/src/jump.rs   # only for a new file
    git -C "$C" diff > wasm/typst-ts-compiler/jump.patch
    git -C "$C" reset -q

Only `packages/compiler/{Cargo.toml,src/lib.rs,src/jump.rs}` and `Cargo.lock` may change.

## Contract caveats (D-009)

The jump state is the last successful paged compile of any kind (vector, incremental, PDF, query), not
necessarily the one the caller last displayed. Paths are root-relative and assume the compile root `/`.
Callers must pass only known project paths: typst's FileId interning is never freed, so arbitrary
paths leak. `page` and `utf16_offset` must be finite non-negative integers (else `undefined` / `[]`).

## Toolchain

rustup (the checkout pins Rust 1.89 via `rust-toolchain.toml`), target `wasm32-unknown-unknown`,
`wasm-pack`, Node, git.
