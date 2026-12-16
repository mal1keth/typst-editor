# typst-ts-compiler (patched typst.ts compiler)

Upstream typst.ts `v0.7.0-rc2` (pinned in `UPSTREAM`) plus `jump.patch`, which adds three methods to the
wasm `TypstCompiler`: `jump_from_click(page, x, y)`, `jump_from_cursor(path, utf16_offset)` and `clear_jump()`
(preview click to source, and source cursor to preview position, via `typst-ide`). Nothing from
upstream is vendored; the build clones it.

## Getting the compiler

Fast, needs a published release (see `RELEASE`):

    bash wasm/typst-ts-compiler/fetch.sh

It downloads the pinned release asset, verifies its sha256 and that it was built from the current `jump.patch`, and installs it
atomically into `wasm/dist/typst-ts-web-compiler`. Exit 2 means nothing usable is pinned (no release published yet, or the
pin is for another patch); exit 1 means the download or a check failed.

From source:

    bash wasm/typst-ts-compiler/build.sh

The script locks the checkout itself (`<TYPST_TS_DIR>.build-lock`), so concurrent builds queue.

## Publishing a release (owner only)

Run the "Typst compiler wasm" workflow manually with `publish: true`, or push the tag `typst-ts-compiler-<patch12>`
(`patch12` = first 12 hex of sha256 of `jump.patch`). The workflow builds, tests, packs (`pack.sh`) and creates the
release; it never overwrites an existing one. Then commit the `tag`, `asset`, `url` and `sha256` lines it prints (job
summary) as `wasm/typst-ts-compiler/RELEASE`.

A change to `jump.patch` makes the pin stale until a new release is published and `RELEASE` updated; the test in
`test/fetch.test.mjs` fails until then.

## Build details

Optional env vars: `TYPST_TS_DIR` (upstream checkout, default `~/.cache/typst-editor/typst.ts-af2047e`),
`CARGO_TARGET_DIR` (default `$TYPST_TS_DIR/target`), `OUT_DIR` (default `wasm/dist/typst-ts-web-compiler`).
Trailing slashes are stripped; a path resolving to `/` or `$HOME` is refused.

Output (`wasm/dist/` is git-ignored): `OUT_DIR/pkg/` (glue, `.d.ts`, `typst_ts_web_compiler_bg.wasm`),
`OUT_DIR/package.json` (private, `@typst-editor/typst-ts-web-compiler`), `OUT_DIR/BUILD_INFO.json`
(upstream commit, patch and wasm sha256, wasm size; no timestamps, so rebuilds are reproducible).
Load it with typst.ts `init({ getWrapper, getModule })` pointing at `pkg/wasm-pack-shim.mjs` and the wasm.

`JUMP_COMPILER_PKG` (used by `smoke.mjs` and the tests) selects the built package to test; it is resolved against the
repo root and defaults to `wasm/dist/typst-ts-web-compiler`. The checks also need the web app's dependencies
(`pnpm install` at the repo root).

Check: `node wasm/typst-ts-compiler/smoke.mjs && node --test wasm/typst-ts-compiler/test/*.test.mjs` (the glob form; `node --test <dir>/` fails on Node 23.8).

## Regenerating the patch

`build.sh` resets the checkout (`git reset`, `checkout`, `clean`), so any edit not captured into
`jump.patch` is lost. The checkout is shared (every build and every worktree uses it), so no build may run while you
edit and regenerate the patch. Edit in the checkout, then capture:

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

D-012 additions: `clear_jump()` forgets the stored jump state (click gives `undefined`, cursor gives `[]`) until the next
successful paged compile. Item 2: `jump_from_cursor` takes a UTF-16 `offset`, so pass `offset`, not line/column.
Item 3 caveats: `FileId` interning in `jump_from_cursor` is never freed (pass only project paths), and build.sh's lock
is a best-effort mkdir lock (it can race only if a build is SIGKILLed while others wait). `reset()` does not clear the
jump state; the app calls `clear_jump()` when it remounts a project.

## Toolchain

rustup (the checkout pins Rust 1.89 via `rust-toolchain.toml`), target `wasm32-unknown-unknown`,
`wasm-pack`, Node, git.
