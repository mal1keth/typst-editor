# typst-ts-compiler (patched typst.ts compiler)

Upstream typst.ts `v0.7.0-rc2` (pinned in `UPSTREAM`) plus `jump.patch`, which adds six methods to the
wasm `TypstCompiler`: `jump_from_click(page, x, y)`, `jump_from_cursor(path, utf16_offset)`, `text_at(page, x, y)` and
`clear_jump()` (preview click to source, and source cursor to preview position, via `typst-ide`; the text item box under a
preview point), and `evict(max_age)` and `evict_sources()`, which drop what is kept of earlier compiles (D-560). To the compile result (`TypstCompileWorld`) it adds `page_count()` and
`get_pdf(pages, standard, tagged)`, as upstream's PDF export takes no options (D-560). Nothing from
upstream is vendored; the build clones it.

## Getting the compiler

Fast, needs a published release (see `RELEASE`):

    bash wasm/typst-ts-compiler/fetch.sh

It downloads the pinned release asset, verifies its sha256, that `BUILD_INFO.json` carries the current inputs hash
(`inputsSha256`) and the `UPSTREAM` commit, and replaces `wasm/dist/typst-ts-web-compiler` with it (remove, then move; not
atomic). On success it writes `FETCHED.json` (`{tag, sha256}`) into the output, so a later stage can require a verified
fetch; `build.sh` outputs never have it. Exit 2 means nothing usable is pinned (no release published yet, or the pin is for
other build inputs); exit 1 means the download, a check, or the output-dir guard failed.

From source:

    bash wasm/typst-ts-compiler/build.sh

`build.sh` also replaces the output dir (build in a temp dir next to it, then remove and move) under the output lock
(`<out>.lock`, as `fetch.sh`). It locks the checkout itself (`<TYPST_TS_DIR>.build-lock`), so concurrent builds queue. It copies
its six input files first and hashes, parses and applies only those copies, so editing the working tree mid-build cannot
change what a build records. After applying the patch it requires the `wasm-bindgen` version in the checkout's `Cargo.lock`
to equal `TOOLCHAIN`'s `wasm_bindgen`; with `TYPST_COMPILER_REQUIRE_WASM_BINDGEN=1` (CI) `wasm-bindgen --version` on `PATH`
must match too.

Locks are `mkdir` directories holding an `owner` marker (`typst-compiler`) and the owner's `pid`. A lock is only taken over
when it has the marker and its pid is not running (or it has no pid and is older than 10 minutes); a directory without the
marker is never deleted (the script exits 1 and names it). `UPSTREAM`, `TOOLCHAIN` and `RELEASE` are plain `key=value` files
read verbatim by `kv_get` (first `key=` line, value to end of line; no quotes or comments) and never sourced.

## Release identity

A release is identified by all of its build inputs: `inputs_sha256` (in `lib/inputs.sh`) is the sha256 of a manifest with
one `<path> <sha256>` line for each of `UPSTREAM`, `TOOLCHAIN`, `jump.patch`, `build.sh`, `lib/paths.sh`, `lib/inputs.sh`.
`id12` is its first 12 hex digits; the tag is `typst-ts-compiler-<id12>` and the asset `typst-ts-web-compiler-<id12>.tar.gz`.
Changing any of those six files changes the id and makes the pin stale. `BUILD_INFO.json` records `inputsSha256` and the
per-file `inputs`; `pack.sh` refuses a build whose `inputsSha256` is not the current one.

`TOOLCHAIN` pins `rust` (must equal the upstream `rust-toolchain.toml` channel), `wasm_pack` (checked against
`wasm-pack --version`) and `wasm_bindgen` (installed by CI).

## Publishing a release (owner only)

Order of work when build inputs change:

1. In the PR that changes an input, commit `RELEASE` with the new `tag`, `asset` and `url` (from the new `id12`) and an
   empty `sha256=`. `test/pin.test.mjs` checks exactly this; `fetch.sh` exits 2 while `sha256` is empty.
2. After the PR is merged, run the "Typst compiler wasm" workflow manually with `publish: true` (on `main`), or push the
   tag `typst-ts-compiler-<id12>`. The workflow builds, tests, packs (`pack.sh`) and creates the release with a build
   provenance attestation; it never overwrites an existing one.
3. Before committing the release's sha256, verify the asset:

       gh attestation verify <asset> --repo mal1keth/typst-editor \
         --signer-workflow mal1keth/typst-editor/.github/workflows/typst-compiler-wasm.yml

   and confirm in the output that the source ref is `refs/heads/main` or a `typst-ts-compiler-*` tag.
4. Commit the `sha256` line the workflow prints (job summary) into `wasm/typst-ts-compiler/RELEASE`.

## Build details

Optional env vars: `TYPST_TS_DIR` (upstream checkout, default `~/.cache/typst-editor/typst.ts-af2047e`),
`CARGO_TARGET_DIR` (default `$TYPST_TS_DIR/target`), `TYPST_COMPILER_OUT_DIR` (default
`wasm/dist/typst-ts-web-compiler`; used by `build.sh`, `fetch.sh`, `pack.sh`), `TYPST_COMPILER_PACK_DIR` (`pack.sh`),
`TYPST_COMPILER_RELEASE_FILE` and `TYPST_COMPILER_URL` (`fetch.sh`). The generic names `OUT_DIR`, `PACK_DIR`, `RELEASE_FILE`
are ignored.

Deletion guard (`build.sh`, `fetch.sh`, `pack.sh`): a directory is refused when it is `/`, or equals or contains (is an
ancestor of) the repo root, the working directory, `$HOME` or, for the output dir, the checkout or cargo target dir. The
output dir is only replaced when it is missing, empty, or a previous build output (a top-level `BUILD_INFO.json`, a `pkg/`
directory and a `package.json` named `@typst-editor/typst-ts-web-compiler`); this is checked before any work and again right
before deleting.

Output (`wasm/dist/` is git-ignored): `<out>/pkg/` (glue, `.d.ts`, `typst_ts_web_compiler_bg.wasm`),
`<out>/package.json` (private, `@typst-editor/typst-ts-web-compiler`), `<out>/BUILD_INFO.json`
(upstream commit, inputs hash and per-file hashes, patch and wasm sha256, wasm size). Rebuilds are not byte-reproducible
(the wasm sha256 differs between builds of the same inputs), so trust comes from the published release asset's sha256, not
from rebuilding.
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

Four things of earlier compiles stay in the wasm memory for good unless the caller drops them; `reset()` clears none of them:
- Typst's stored results. `evict(max_age)` (`comemo::evict`) drops those not used between its last `max_age + 1` calls; 0 drops all.
- Every version of a file's text, some three times its size each. `evict_sources()` drops them. The next compile parses a changed
  file as a whole and may take as long as a first one (280 pages: 1.2 s instead of 0.2), so call it rarely. There is no age
  to give: `SourceCache::evict` has one, but tinymist never notes when a file was last read, so it would drop all the same.
- The document of a `TypstCompileWorld`, until its `free()`. typst.ts's `compile()` leaves that to JavaScript's garbage collector.
- In an incremental server, the bytes of every item it has seen, until its own `reset()` or `free()`.

Neither method touches the jump state or an incremental server.

H-002: `text_at(page, x, y)` gives `undefined` or `{ x, y, w, h }` (pt, page coordinates, top-left origin, `w > 0`, `h > 0`):
the axis-aligned page-space box of the topmost text item whose box contains the point. An item box runs from the item position
to position + `text.width()` and from baseline − ascender to baseline + |descender| (font metrics at the text size), edges
inclusive. The traversal mirrors `typst_ide::jump_from_click` (items in reverse order; a group maps the point by the inverse
of its transform relative to its position, and is skipped when that transform is not invertible or its clip does not contain
the mapped point). It uses the same jump state and caveats as `jump_from_click`: last successful paged compile of any kind,
`clear_jump()` makes it `undefined`, and an invalid `page` (non-finite, negative, fractional, out of range) or non-finite
`x`/`y` gives `undefined`.

## Toolchain

rustup (the checkout pins Rust 1.89 via `rust-toolchain.toml`; see `TOOLCHAIN`), target `wasm32-unknown-unknown`,
`wasm-pack` 0.15.1, Node, git. The cargo build runs with `--locked`.

## Release trust (D-021)

By the owner's choice there is no environment protection and no tag ruleset on the release. The gate is the pin PR:
before merging it, verify the asset with `gh attestation verify --source-ref refs/heads/main`. The workflow still
declares `environment: compiler-release`, so protection can be added later without changing it.
