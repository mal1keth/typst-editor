# Decision log: preview click-to-jump (own typst.ts compiler build)

Goal: clicking text in the live preview moves the editor cursor to that text's source, exactly as the
Typst web app does, using Typst's own `typst_ide::jump_from_click` compiled into a patched typst.ts
web compiler. Comments in `wasm/typst-ts-compiler` and in the web app's jump code cite these decisions as `D-0xx`.
A changed decision gets a new ID that says `Supersedes: D-xxx`. "Applies to" names the build run's work items
(J-1, W-4 and so on), which are not kept.

## D-001: Integration branch and workflow
Decision: The integration branch is `feat/preview-click-to-jump` (worktree
`<repo>`). Leaf branches are
`swarm/<leaf>-a<attempt>`, cut from it. Nothing is pushed. Workers never merge; the merger does.
`apps/server/data` is never read or written. Fable is never used for implementation.
Heavy commands (any `cargo`/`wasm-pack` build, any web build) run inside
`bash .swarm/heavy.sh <command…>`, a lock shared with other sessions on this Mac
(`/tmp/typst-editor-heavy.lock`); this Mac swaps when two builds run at once.
Why: owner's instructions; other sessions build on the same machine.
Applies to: all leaves

## D-002: The fork is a patch plus a reproducible build script
Decision: Our compiler is upstream typst.ts at tag `v0.7.0-rc2`
(commit `af2047eb986155ca5171a2370db359e5f4aa1404`, Typst 0.14.2, typst git rev `951788c`) plus one
patch. Nothing from upstream is vendored into this repo. Files (all under `wasm/typst-ts-compiler/`):
- `UPSTREAM`: three lines: `repo=https://github.com/Myriad-Dreamin/typst.ts.git`, `tag=v0.7.0-rc2`,
  `commit=af2047eb986155ca5171a2370db359e5f4aa1404`.
- `jump.patch`: output of `git diff` in the upstream checkout (paths relative to its root), touching
  only `packages/compiler/Cargo.toml`, `packages/compiler/src/lib.rs`, a new
  `packages/compiler/src/jump.rs`, and `Cargo.lock` (whatever cargo changes by itself).
- `build.sh` (bash, `set -euo pipefail`), environment (all optional):
  `TYPST_TS_DIR` (default `$HOME/.cache/typst-editor/typst.ts-af2047e`),
  `CARGO_TARGET_DIR` (default `$TYPST_TS_DIR/target`),
  `OUT_DIR` (default `<repo root>/wasm/dist/typst-ts-web-compiler`). Steps:
  1. If `TYPST_TS_DIR` doesn't exist: `git clone --depth 1 --branch v0.7.0-rc2 <repo> "$TYPST_TS_DIR"`.
     Fail unless `git -C "$TYPST_TS_DIR" rev-parse HEAD` equals the pinned commit.
  2. Reset it to pristine (`git checkout -- .` and `git clean -fd -- packages/compiler`), then
     `git apply` the patch (fail loudly if it doesn't apply).
  3. In `packages/compiler`: `wasm-pack build --release --target web --scope myriaddreamin --
     --no-default-features --features web,misc`, then `node ../tools/wasm-debundle.mjs`.
     (Upstream's own `build` script, plus `--release` spelled out.)
  4. Assemble `OUT_DIR` from scratch: `OUT_DIR/pkg/` gets `wasm-pack-shim.mjs`,
     `wasm-pack-shim.d.mts`, `typst_ts_web_compiler.mjs`, `typst_ts_web_compiler.d.ts`,
     `typst_ts_web_compiler_bg.wasm`, `typst_ts_web_compiler_bg.wasm.d.ts` from
     `packages/compiler/pkg/`; `OUT_DIR/package.json` is upstream's `packages/compiler/package.json`
     with `name` = `@typst-editor/typst-ts-web-compiler`, `version` = `0.7.0-rc2-jump.1`,
     `"private": true`, and `scripts`/`devDependencies` removed (keep `exports`, `files`, `module`,
     `types`, `type`); `OUT_DIR/BUILD_INFO.json` =
     `{ "upstreamCommit", "patchSha256", "wasmSha256", "wasmBytes" }` (no timestamps: reproducible).
  5. Print the wasm path and size.
- `wasm/dist/` is git-ignored (add `wasm/dist/` to the root `.gitignore`).
The JS glue must match the wasm, so the app will load our glue with typst.ts's
`init({ getWrapper: () => import(<our pkg>), getModule: () => <our wasm url> })`; no npm override,
so tools that pin the stock build (the perf reference oracle) keep the stock glue.
Why: a patch is reviewable and rebases onto later typst.ts tags; nothing large enters git.
Applies to: J-1, J-2

## D-003: The jump API added to the compiler (wasm-bindgen, on `TypstCompiler`)
Decision: Two methods on the existing `#[wasm_bindgen] impl TypstCompiler` (JS names are the Rust names):
```rust
pub fn jump_from_click(&self, page: u32, x: f64, y: f64) -> Result<JsValue, JsValue>;
pub fn jump_from_cursor(&self, path: String, utf16_offset: u32) -> Result<JsValue, JsValue>;
```
State: the last successfully compiled paged document and the world it was compiled in.
- `TypstCompiler` gains a private field `jump: Rc<RefCell<Option<JumpState>>>`
  (`struct JumpState { graph: Arc<WorldComputeGraph<BrowserCompilerFeat>>, doc: Arc<TypstPagedDocument> }`),
  created empty in `TypstCompiler::new`.
- `TypstCompiler::snapshot` hands a clone of that `Rc` to the `TypstCompileWorld` it creates
  (new private field). `TypstCompileWorld::do_compile_paged`, whenever it returns `Some(doc)`,
  stores `JumpState { graph: self.graph.clone(), doc }` in the slot. Every compile path goes
  through it (`get_artifact` for vector and PDF, `incr_compile`, `compile(0, ..)`, `query`).
  A compile that fails leaves the slot unchanged. `reset()` leaves it unchanged.
- `jump_from_click(page, x, y)`: `page` is 0-based, `x`/`y` are Typst pt from the page's
  top-left. Returns `undefined` when nothing was compiled yet, the page doesn't exist, or
  `typst_ide::jump_from_click(world, &doc, &doc.pages[page].frame, Point::new(Abs::pt(x), Abs::pt(y)))`
  is `None`. Otherwise a plain JS object:
  - `Jump::File(id, byte)` → `{ kind: "file", path, package, offset, line, column }` where
    `path` = `id.vpath().as_rootless_path()` with `/` separators (e.g. `"main.typ"`, `"sub/lib.typ"`);
    `package` = `null` for project files, else the package spec's Display (`"@preview/name:1.2.3"`);
    with `lines = source.lines()` of `world.source(id)`: `offset` = `lines.byte_to_utf16(byte)`,
    `line` = `lines.byte_to_line(byte)` (0-based),
    `column` = `offset - lines.byte_to_utf16(lines.line_to_byte(line))` (0-based, UTF-16 units).
    If any of these is `None` (byte past the end), clamp `byte` to the source length first.
  - `Jump::Url(url)` → `{ kind: "url", url: url.as_str() }`.
  - `Jump::Position(pos)` → `{ kind: "position", page: pos.page.get() - 1, x: pos.point.x.to_pt(), y: pos.point.y.to_pt() }`.
- `jump_from_cursor(path, utf16_offset)`: `path` is a rootless project path like `"sub/lib.typ"`
  (a leading `/` is stripped). Returns a JS array (possibly empty, never `undefined`) of
  `{ page, x, y }` (0-based page, pt) from `typst_ide::jump_from_cursor(&doc, &source, byte)`,
  where `source` = `world.source(FileId::new(None, VirtualPath::new(path)))` and
  `byte` = `lines.utf16_to_byte(utf16_offset)` (clamped to the source length when `None`).
  Nothing compiled, or the file isn't in the world → `[]`.
- The world passed to typst-ide is a private newtype in `jump.rs`
  (`struct IdeView<'a>(&'a dyn typst::World)`) implementing `typst::World` by delegating all seven
  methods (`library`, `book`, `main`, `source`, `file`, `font`, `today`) and
  `typst_ide::IdeWorld` with `upcast` returning `self`. The `&dyn World` is `&state.graph.snap.world`.
- Neither method panics on any input (NaN/negative/huge coordinates, unknown paths, empty documents):
  no `unwrap`/`expect`/indexing that can fail.
- `typst-ide` is added to `packages/compiler/Cargo.toml` as `typst-ide.workspace = true`
  (already in the workspace, patched to the same typst git tag as `typst`).
Why: `typst_ide::jump_from_click` is exactly what the Typst web app uses (Str literals jump to the
literal's start, markup text to the clicked glyph). Storing the state inside the compiler means the
worker needs no new protocol to hand documents around; UTF-16 offsets are what CodeMirror uses.
Applies to: J-1, J-2, later app leaves

## D-004: Known-answer checks for the jump API (Node, offline)
Decision: `wasm/typst-ts-compiler/test/` holds `node:test` suites run with
`node --test wasm/typst-ts-compiler/test/` from the repo root. They load the compiler package from
`process.env.JUMP_COMPILER_PKG` (default `wasm/dist/typst-ts-web-compiler`), using the typst.ts driver
and renderer from `apps/web/node_modules/@myriaddreamin/` (stock 0.7.0-rc2):
`createTypstCompiler().init({ getWrapper: () => import(<pkg>/pkg/wasm-pack-shim.mjs), getModule: () => readFileSync(<pkg>/pkg/typst_ts_web_compiler_bg.wasm), beforeBuild: [loadFonts(<Noto Sans bytes>, { assets: false }), withAccessModel(new MemoryAccessModel())] })`.
Fonts: only `apps/web/public/fonts/typst/NotoSans-*.ttf`; fixtures `#set text(font: "Noto Sans")`;
no network, no math. The raw wasm object is the driver's `compiler` property (`driver.compiler`).
Click targets come from the stock renderer's SVG (`renderSvg({ format: "vector", artifactContent })`),
never from the jump API itself: a text run is a `g.typst-text` element whose accumulated
`transform` maps run units to page pt, with one `<use x=…>` per glyph (1:1 with characters for
Noto Sans text without ligatures) and the run text in its `foreignObject`. A click at 25% of a
glyph's advance must land exactly on that character's offset (typst-ide moves to the next
character only past half the glyph).
The suites must fail against the stock compiler (no `jump_from_click`), and are frozen once merged:
no impl leaf may change them.
Applies to: J-1 (writes them), J-2 (must pass them after merge)

## D-005: Text shown from a value jumps to the expression that shows it
Supersedes: the D-003/D-004 claim that a string literal passed elsewhere is the jump target.
Decision: Typst gives displayed values the span of the displaying markup expression
(`typst-eval/src/markup.rs:74`: `value.display().spanned(expr.span())`), and typst-ide follows
that span. So text from `#name` or `#c.name` jumps to that expression (the identifier after `#`, e.g.
`sub/lib.typ` `[Hello *#name*…` → the `n` of `name`), not to where the string was written.
Only a string literal written directly in markup (`#"Mike November"`) jumps to its opening quote.
This is Typst's (and typst.app's) behaviour; we add no span tracking of our own. Making a click on
a template value open the value's definition is a possible later feature, not part of the fork.
Applies to: J-3, later app leaves

## D-006: Project files carry reflexo's synthetic workspace package
Decision: In typst.ts, project files' `FileId`s carry the synthetic package `@ws/p0:0.0.0` (namespace
`ws`). `jump_from_click` reports `package: null` for namespace `ws` and the package spec string for
real packages; `jump_from_cursor` builds its `FileId` with the main file's package (so project paths
resolve). Accepted as implemented in J-2.
Applies to: J-2, later app leaves

## D-007: How the suites are run
Decision: `node --test <dir>/` fails on Node 23.8 (treated as one module). Every command runs
`node --test wasm/typst-ts-compiler/test/*.test.mjs` instead. Review and verification passes run as
Opus subagents (owner's rule, 2026-12-16); code comes from Sonnet workers; Fable only for visual design.
Applies to: all leaves

## D-008: How the patched compiler ships (owner's choice, 2026-12-16: CI release asset)
Decision: A GitHub Actions workflow builds the wasm from `wasm/typst-ts-compiler/` (only when that
directory changes, or on manual dispatch) and attaches it to a GitHub release on
mal1keth/typst-editor tagged `typst-ts-compiler-<first 12 hex of patchSha256>`, as one tarball of
`wasm/dist/typst-ts-web-compiler/` plus its sha256. A committed pin file names the URL and sha256;
a fetch script downloads and verifies it into `wasm/dist/typst-ts-web-compiler/`. Docker, CI and local
dev use the fetch script; `build.sh` stays the from-source path. Nothing large enters git.
Pushing branches, creating releases and opening PRs still need the owner's go-ahead.
Exact file names and the workflow are decided when that leaf is planned.
Applies to: later shipping leaf

## D-009: Hardening the jump API (supersedes D-003's parameter types)
Supersedes: D-003 (signatures only; return shapes unchanged)
Decision:
1. Signatures: `jump_from_click(&self, page: f64, x: f64, y: f64)` and
   `jump_from_cursor(&self, path: String, utf16_offset: f64)`. A `page` or `utf16_offset` that is not
   finite, negative, or not an integer → `undefined` (click) / `[]` (cursor). (The wasm-bindgen glue
   would silently turn NaN/undefined into 0 for `u32`.)
2. Every byte offset from typst-ide is floored to a char boundary of the source text before any
   conversion (`while !text.is_char_boundary(b) { b -= 1 }`, after clamping to `text.len()`).
   typst-ide can return mid-character bytes (text transforms such as `upper` change byte lengths).
   The result must always satisfy: `offset` == UTF-16 offset of (`line`, `column`) in the file.
3. If `world.source(id)` fails for a `Jump::File`, return `undefined` (never a 0/0/0 result).
4. A `Jump::Position` whose page is not in the document → `undefined`.
5. The jump methods clone the `Arc`s out of the slot and drop the `RefCell` borrow before calling
   into typst-ide (a JS callback re-entering a compile must not hit a BorrowMutError).
6. Documented contract (doc comments on both methods): the state is the last successful paged
   compile of ANY kind (vector, incremental, PDF, query); paths are root-relative and assume the
   compile root `/`; callers pass only known project paths (FileId interning is never freed).
Applies to: J-4, J-5, later app leaves

## D-010: The app maps positions between the editor and the compiled text (no Rust change)
Decision: The worker keeps, for the jump state, a copy of the exact text of every source as of the
last successful compile (any format; it mirrors what it fed `addSource`). A jump request carries the
editor's current text of the file involved; the worker maps offsets between the compiled text and the
current text with a common-prefix/common-suffix diff (positions before the changed region map 1:1,
after it shift by the length delta, inside it clamp to the region's start). Cursor→preview and
preview→cursor both go through this mapping. Only project file paths are ever passed to
`jump_from_cursor`.
Why: the cold-read review showed edits made while compiles fail would otherwise land offsets in the
wrong text; the worker already knows exactly what it compiled.
Applies to: later app leaves

## D-011: The wasm build is not byte-reproducible
Decision: Rebuilding the same patch gives the same size but a different `wasmSha256` every time (no
build timestamp is embedded; the source of the nondeterminism is somewhere in rustc / wasm-bindgen /
wasm-opt and is not investigated). `BUILD_INFO.wasmSha256` is informational. Trust comes from D-008:
CI builds the release once and the committed pin holds that asset's sha256; `patchSha256` identifies
which patch a build came from.
Applies to: later shipping leaf

## D-012: Explicit clear, offset-based positioning
Decision:
1. Add `#[wasm_bindgen] pub fn clear_jump(&self)` on `TypstCompiler`: empties the slot (frees the
   retained world and document). `reset()` still does not clear it (the worker resets before many
   compiles while the preview keeps showing the last document). The app worker calls `clear_jump()`
   whenever it (re)mounts a project's files.
2. Apps position the editor cursor by `offset` (UTF-16, mapped per D-010), never by `line`/`column`:
   Typst's `Lines` also breaks lines at VT, FF, NEL, U+2028 and U+2029, CodeMirror does not.
   `line`/`column` stay in the result as information.
3. Known and accepted (documented in the README, not fixed): `FileId` interning in
   `jump_from_cursor` is never freed (pass only project paths); build.sh's lock is a best-effort
   mkdir lock (races only if a build is SIGKILLed while others wait).
Applies to: J-6, later app leaves

## D-013: CI release workflow, pin file and fetch script (refines D-008)
Decision:
1. Workflow `.github/workflows/typst-compiler-wasm.yml`, name `Typst compiler wasm`. Triggers:
   `pull_request` with `paths: [wasm/typst-ts-compiler/**, .github/workflows/typst-compiler-wasm.yml]`
   (build + test only), `workflow_dispatch` with a boolean input `publish` (default `false`), and
   `push: tags: ['typst-ts-compiler-*']`. A release is created ONLY by a tag push or by a manual run
   with `publish: true`. Top-level `permissions: contents: read`; the publish job alone gets
   `contents: write`. Style as `.github/workflows/ci.yml`: `ubuntu-24.04`, actions pinned by full SHA
   with a `# vX` comment (reuse ci.yml's checkout/pnpm/setup-node pins), `persist-credentials: false`,
   `defaults.run.shell: bash`. No cache action (release builds are rare; keep the pinned surface small).
2. Job `build` (timeout 120 min): checkout; pnpm + Node 22 + `pnpm install --frozen-lockfile`;
   `rustup target add wasm32-unknown-unknown --toolchain 1.89`; `cargo install wasm-pack --locked
   --version 0.15.1`; `TYPST_TS_DIR=$RUNNER_TEMP/typst.ts bash wasm/typst-ts-compiler/build.sh`;
   `node wasm/typst-ts-compiler/smoke.mjs`; `node --test wasm/typst-ts-compiler/test/*.test.mjs`;
   then `bash wasm/typst-ts-compiler/pack.sh` which writes `$RUNNER_TEMP/release/<asset>` and
   `<asset>.sha256` and prints `tag=…`, `asset=…`, `sha256=…` (also appended to `$GITHUB_STEP_SUMMARY`
   as the exact RELEASE lines to commit); upload `$RUNNER_TEMP/release/` with actions/upload-artifact
   (pinned SHA).
3. Job `publish` (needs build; `if: startsWith(github.ref, 'refs/tags/typst-ts-compiler-') || (github.event_name == 'workflow_dispatch' && inputs.publish)`):
   download the artifact; when triggered by a tag, fail unless the tag equals the computed `tag`;
   `gh release create "$tag" <asset> <asset>.sha256 --repo "$GITHUB_REPOSITORY" --title "$tag"
   --notes "<BUILD_INFO.json contents>"` with `GH_TOKEN: ${{ github.token }}`; if the release already
   exists, fail (never overwrite an asset).
4. Names: `patch12` = first 12 hex of sha256(jump.patch). `tag` = `typst-ts-compiler-<patch12>`,
   `asset` = `typst-ts-web-compiler-<patch12>.tar.gz` (gzip tarball whose single top directory is
   `typst-ts-web-compiler/`, the contents of `wasm/dist/typst-ts-web-compiler/`).
5. Pin file `wasm/typst-ts-compiler/RELEASE` (shell-sourceable `key=value` lines): `tag=`, `asset=`,
   `url=https://github.com/mal1keth/typst-editor/releases/download/<tag>/<asset>`, `sha256=`.
   Until the owner publishes the first release, `sha256=` is empty (pending).
6. `wasm/typst-ts-compiler/fetch.sh` (bash, `set -euo pipefail`), env: `RELEASE_FILE` (default the pin
   file), `OUT_DIR` (default `<repo>/wasm/dist/typst-ts-web-compiler`), `TYPST_COMPILER_URL` (override of
   `url`, for tests; `file://` allowed). Steps: source the pin; exit 2 with `fetch.sh: no published
   release pinned (sha256 empty); build it with wasm/typst-ts-compiler/build.sh` when `sha256` is empty;
   exit 2 if `tag` ≠ `typst-ts-compiler-<patch12 of the current jump.patch>` (pin is for another patch);
   download with `curl -fsSL` to a temp file; verify sha256 (`shasum -a 256` or `sha256sum`), exit 1 on
   mismatch; extract to a temp dir; check `BUILD_INFO.json`'s `patchSha256` equals the current patch's
   full sha256, exit 1 otherwise; replace `OUT_DIR` atomically (same path rules as build.sh: absolute,
   no trailing slash, never `/` or `$HOME`); print `fetched: <OUT_DIR> (<tag>)`.
7. `pack.sh` lives next to build.sh, reads `wasm/dist/typst-ts-web-compiler` (or `OUT_DIR`) and
   `PACK_DIR` (default `$RUNNER_TEMP/release`, falling back to a `mktemp -d` when unset).
Applies to: J-7

## D-014: build.sh path guards are a sourced library
Decision: The path normalisation and refusal logic moves from build.sh into
`wasm/typst-ts-compiler/lib/paths.sh`, sourced by build.sh and fetch.sh. Functions:
`abs_path <path>` (absolute, trailing slashes stripped, relative to `$PWD`; prints the result) and
`refuse_dangerous <name> <abs-path>` (exits/returns 1 with `<script>: refusing <name>=<path>` on stderr
when the path is `/` or equals `$HOME` after normalisation). Tested in isolation: the tests call these
functions with literal strings and never run a build or delete anything; one end-to-end test runs
build.sh with `HOME` and `OUT_DIR` both set to the same fresh temp directory and expects exit 1 with the
refusal message before any clone, lock or build.
Applies to: J-8, J-7 (fetch.sh sources it)

## D-015: Release tag target (amends D-013 item 3)
Decision: `gh release create` passes `--target "$GITHUB_SHA"`, so a manual run (no tag yet) tags the
commit that was built and tested, not the default branch's head. Accepted from J-7.
Applies to: J-7

## Round 2: PR #8 review fixes (2026-12-17)
Review: I1–I3 Important, M1–M14 Minor.

## D-016: Output directories are namespaced, and only build outputs are ever deleted (I3)
Decision:
1. Env vars are renamed; the generic names are ignored entirely: `TYPST_COMPILER_OUT_DIR` (was `OUT_DIR`,
   used by build.sh, fetch.sh, pack.sh), `TYPST_COMPILER_PACK_DIR` (was `PACK_DIR`),
   `TYPST_COMPILER_RELEASE_FILE` (was `RELEASE_FILE`), `TYPST_COMPILER_URL` (unchanged).
   `TYPST_TS_DIR` and `CARGO_TARGET_DIR` keep their names.
2. `lib/paths.sh` gains `refuse_protected <name> <abs-path> <protected-abs-path>...`: returns 1 with
   `<script>: refusing <name>=<path> (it is or contains <protected>)` when the path equals, or is an
   ancestor of, any protected path. `/` is always refused. Callers pass: the repo root, `$PWD`,
   `$HOME`, and (for the output dir) `TYPST_TS_DIR` and `CARGO_TARGET_DIR`; (for `TYPST_TS_DIR`) the
   repo root, `$PWD`, `$HOME`. The old `refuse_dangerous` is replaced by it.
3. `lib/paths.sh` gains `replaceable_dir <name> <abs-path>`: returns 0 when the path doesn't exist, is
   an empty directory, or is a directory holding a top-level `BUILD_INFO.json` file and a `pkg/`
   directory (a previous output); otherwise returns 1 with `<script>: refusing to replace <name>=<path>
   (not empty and not a previous build output)`. build.sh and fetch.sh check it before any lock, clone,
   download or build, AND again immediately before deleting.
4. Replacing the output: build in `mktemp -d "$(dirname "$OUT")/.typst-compiler.XXXXXX"`, then
   `rm -rf "$OUT" && mv "$TMP" "$OUT"` (documented as "replaced", not "atomically"). fetch.sh takes a
   lock on the output dir (`"$OUT.lock"`, same mkdir scheme as build.sh's checkout lock).
5. Tests run only in temp dirs. Refusals of the repo root / `$PWD` / ancestors are tested with a fake
   repo: a temp copy of `wasm/typst-ts-compiler/` at `<tmp>/repo/wasm/typst-ts-compiler/` (so its ROOT
   is `<tmp>/repo`), run with `TYPST_COMPILER_OUT_DIR` = `<tmp>/repo`, `<tmp>`, and (with cwd
   `<tmp>/work`) `<tmp>/work`; plus a non-empty, non-build dir. The real repo and `$HOME` are never used.
Applies to: K-1

## D-017: A release is identified by all of its build inputs (I1)
Decision:
1. New committed file `wasm/typst-ts-compiler/TOOLCHAIN` (`key=value`): `rust=1.89`,
   `wasm_pack=0.15.1`, `wasm_bindgen=0.2.106`. build.sh fails if `rust` differs from the upstream
   checkout's `rust-toolchain.toml` channel, or if `wasm-pack --version` differs from `wasm_pack`.
2. New `lib/inputs.sh` with `inputs_sha256 <compiler-dir>`: for each of `UPSTREAM`, `TOOLCHAIN`,
   `jump.patch`, `build.sh`, `lib/paths.sh`, `lib/inputs.sh` (in this order) append the line
   `<relative path> <sha256 of the file>` to a manifest; print sha256 of the manifest text.
3. `BUILD_INFO.json` gains `inputsSha256` and `inputs` (object path → sha256); keeps `patchSha256`,
   `upstreamCommit`, `wasmSha256`, `wasmBytes`.
4. `id12` = first 12 hex of `inputsSha256`; tag `typst-ts-compiler-<id12>`, asset
   `typst-ts-web-compiler-<id12>.tar.gz`. pack.sh refuses a dist whose `inputsSha256` differs from the
   current inputs. fetch.sh: pin tag must equal the current `id12` (else exit 2); after extraction
   `BUILD_INFO.inputsSha256` must equal the current full hash AND `upstreamCommit` the `UPSTREAM`
   commit (else exit 1). fetch.sh also writes `FETCHED.json` (`{tag, sha256}`) into the output so stage 2
   can require a verified fetch (M14); build.sh outputs never have it.
5. The `RELEASE` pin is regenerated for the new id12 with `sha256=` empty; the pin test lives in its
   own fast file `test/pin.test.mjs` (no build needed) and checks tag/asset/url against
   `inputs_sha256`.
Applies to: K-1, K-2

## D-018: Publishing is tied to main and carries provenance (I2)
Decision (workflow `.github/workflows/typst-compiler-wasm.yml`):
1. publish `if:` `(github.event_name == 'push' && startsWith(github.ref, 'refs/tags/typst-ts-compiler-')) || (github.event_name == 'workflow_dispatch' && inputs.publish && github.ref == 'refs/heads/main')`.
2. Publish job, before creating: `TAG` must match `^typst-ts-compiler-[0-9a-f]{12}$`; for tag pushes
   `REF_NAME` must equal `TAG` and `gh api repos/$GITHUB_REPOSITORY/compare/$GITHUB_SHA...main --jq .status`
   must be `ahead` or `identical`; if the tag already exists it must point (peeled) at `GITHUB_SHA`;
   an existing release is refused. `gh release create … --target "$GITHUB_SHA" --latest=false`.
3. Release notes: BUILD_INFO.json plus `commit`, `ref` and the run URL
   (`$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID`).
4. Attestation: `actions/attest-build-provenance` (pinned SHA) on the tarball in the publish job, which
   alone gets `id-token: write` and `attestations: write` besides `contents: write`. The README tells
   the pinner to run `gh attestation verify <asset> --repo mal1keth/typst-editor` before committing
   the sha256.
5. Not changed here (GitHub settings, owner only; listed in the PR body): a protected
   `compiler-release` environment with the owner as reviewer, and a tag ruleset for `typst-ts-compiler-*`.
Applies to: K-2

## D-019: Workflow shape (M3, M4, M8, M9, M10)
Decision: three jobs. `build` (no `pnpm install`; Node from setup-node only): install the toolchain
from `TOOLCHAIN` with `rustup toolchain install <rust> --profile minimal -c rust-src -t wasm32-unknown-unknown`,
`cargo install wasm-pack --locked --version <wasm_pack>` and `cargo install wasm-bindgen-cli --locked
--version <wasm_bindgen>` (wasm-pack then uses it instead of downloading), build, pack, upload the
release dir (retention 7 days). `test` (needs build): download, verify the tarball's sha256, unpack into
`wasm/dist/`, `pnpm install --frozen-lockfile --filter @typst-editor/web... --ignore-scripts` (adjust the
filter syntax to what pnpm accepts), smoke + all tests. `publish` needs both. Artifact actions bumped to
their current major, pinned by SHA. PR-only `concurrency` with cancel-in-progress (never on tags). Path
filters add `apps/web/package.json`, `pnpm-lock.yaml`, `apps/web/public/fonts/typst/**`. `ci.yml` gets
one fast step running `node --test wasm/typst-ts-compiler/test/build-guards.test.mjs wasm/typst-ts-compiler/test/pin.test.mjs`.
build.sh passes `--locked` to cargo (after `--`). Binaryen stays downloaded by wasm-pack (listed as
remaining in the PR body).
Applies to: K-1 (build.sh `--locked`), K-2

## D-020: Round-2 review follow-ups (all Minor)
Decision (scripts, leaf K-3):
1. Locks (`acquire_lock` in lib/paths.sh): right after `mkdir "$lock"` write `pid` and a marker file
   `owner` containing `typst-compiler`. A lock is taken over only if it has that marker AND (its pid is
   not running per `ps -p <pid>`, which also sees other users' processes, OR it has no pid and is older
   than 10 minutes). A lock dir without the marker is never deleted: exit 1 naming the path. If
   removing a stale lock fails: exit 1 (never loop without sleeping).
2. build.sh also takes `"$OUT.lock"` (same scheme as fetch.sh) around its final check-and-replace.
3. `replaceable_dir` additionally requires `package.json` whose `name` is
   `@typst-editor/typst-ts-web-compiler` (read with `node -e`).
4. One `key=value` reader in lib (`kv_get <file> <key>`: first `key=` line, value verbatim to end of
   line, no quote or comment processing) is used for UPSTREAM, TOOLCHAIN and RELEASE by every script;
   build.sh no longer sources UPSTREAM.
5. sha256 always via stdin (`shasum -a 256 < file` / `sha256sum < file`, first field).
6. build.sh copies the six input files into its temp dir first and computes `inputsSha256`,
   `patchSha256` and applies the patch from those copies.
7. After applying the patch, build.sh fails unless TOOLCHAIN `wasm_bindgen` equals the `wasm-bindgen`
   version in the checkout's Cargo.lock; with `TYPST_COMPILER_REQUIRE_WASM_BINDGEN=1` it also fails
   unless `wasm-bindgen --version` on PATH reports that version (CI sets it).
8. fetch.sh's curl: `--proto '=https,file' --connect-timeout 30 --max-time 900 --max-filesize 209715200`.
9. Tests: the "ignores OUT_DIR" test is made able to fail (fetch.sh with `OUT_DIR=<fake repo root>` and
   an empty-sha256 pin must exit 2 without "refusing"); a HOME-only refusal case; lock-marker cases
   (a foreign dir at the lock path is left untouched and the script exits 1; a marked lock with a dead
   pid is taken over); the new replaceable_dir rule; the kv reader with quotes/comments kept verbatim.
10. README: the pin workflow order (commit RELEASE with the new tag/asset/url and empty sha256 in the
    PR that changes inputs; publish after merge; then commit the sha256); the attestation check adds
    `--signer-workflow mal1keth/typst-editor/.github/workflows/typst-compiler-wasm.yml` and tells the
    pinner to confirm the source ref is `refs/heads/main` or a `typst-ts-compiler-*` tag; fetch.sh's
    guard wording (it protects the repo root, the working directory and `$HOME`).
Decision (workflow, leaf K-4):
11. Build job outputs `sha256` (from pack.sh's `sha256=` line); publish verifies the downloaded
    tarball's sha256 equals it before attesting or creating anything.
12. The tag lookup distinguishes 404 (tag absent) from any other failure (fail the job).
13. publish gets `environment: compiler-release` (GitHub creates it unprotected; the owner adds
    protection later, see the PR body).
14. The build step sets `TYPST_COMPILER_REQUIRE_WASM_BINDGEN: "1"`.
Not fixed (PR body): artifact tampering by the test job is limited by 11 but the test job can still
read the runtime token; a tag ruleset is the real fix for workflows edited on non-main refs; binaryen.
Applies to: K-3, K-4

## Round 3: app wiring (planned 2026-12-17 against main @ bb50df6; dispatched after D3 merges)

## D-021: Release gate (owner's decision, 2026-12-17)
Decision: No protection on the `compiler-release` environment and no tag ruleset. The pin PR (which
commits `RELEASE`'s sha256 after `gh attestation verify … --source-ref refs/heads/main`) is the gate.
The workflow keeps `environment: compiler-release` so protection can be added later without a
workflow change. First release: `typst-ts-compiler-5ccf76da9396`, built from main @ 3218a32.
Applies to: W-6 (README)

## D-022: Loading our compiler in the app
Decision: apps/web depends on `"@typst-editor/typst-ts-web-compiler": "link:../../wasm/dist/typst-ts-web-compiler"`
(lockfile regenerated with pnpm 12.26.0). The wasm URL comes from D3's `apps/web/src/lib/typst-wasm.ts`,
whose `compilerWasmUrl` import becomes `@typst-editor/typst-ts-web-compiler/wasm?url`; the app worker's
`createTypstCompiler().init` gains `getWrapper: () => import("@typst-editor/typst-ts-web-compiler")`.
The perf reference oracle keeps the stock jsDelivr build. `wasm/dist/typst-ts-web-compiler` must exist
before `pnpm install`/type-check/build: run `bash wasm/typst-ts-compiler/fetch.sh` (D-027).
Applies to: W-2, W-6

## D-023: Worker protocol for jumps
Decision (apps/web/src/workers/typst-compiler.worker.ts):
1. Message handling is serialised: every incoming message runs after the previous one finished
   (a module-level promise chain; each handler keeps its own try/catch and reply). No other change to
   compile behaviour.
2. The worker keeps `sources: Map<string, string>` (project path without leading `/` → text): filled
   for every non-binary file in `doMount` (cleared first), updated whenever `addSource` is called for
   the active file. After every SUCCESSFUL compile (any format) it snapshots it:
   `compiled = new Map(sources)`. On (re)mount and on `reset` it calls `compiler.compiler.clear_jump()`
   (the raw wasm object is the driver's `compiler` property; if absent, skip) and clears `compiled`.
3. `{ type: "jump-click", id, page, x, y }` → `{ id, type: "jumped", target }` with `target` one of
   `{ kind: "file", path, offset, compiledText }` (path rootless; `offset` UTF-16 in `compiledText` =
   `compiled.get(path)`; if that file is not in `compiled` → `null`),
   `{ kind: "url", url }`, `{ kind: "position", page, x, y }`, or `null` (no compiler, no result, or any
   error). Calls `raw.jump_from_click(page, x, y)`.
4. `{ type: "jump-cursor", id, path, offset, text }` → `{ id, type: "located", positions }`:
   if `path` is not in `compiled` → `[]`; else `o = mapOffset(text, compiled.get(path), offset)` (D-025)
   and `positions = raw.jump_from_cursor(path, o)` (array of `{page,x,y}`), or `[]` on any error.
5. Client (useTypstCompiler): the hook returns two more stable functions,
   `jumpFromClick(page, x, y): Promise<JumpTarget | null>` and
   `locateCursor(path, offset, text): Promise<{page:number;x:number;y:number}[]>`, using `sendToWorker`
   with a 10 s timeout; any rejection → `null` / `[]`. They never reset the worker. `JumpTarget` is
   exported from a new `apps/web/src/lib/jump.ts` (types only plus D-025's import re-export if useful).
Applies to: W-2

## D-024: Click → page point (`apps/web/src/components/Preview/previewPoint.ts`, pure, no imports)
```ts
export interface PagePoint { page: number; x: number; y: number }   // x, y in Typst pt from the page's top-left
export function clientToPagePoint(i: {
  clientX: number; clientY: number;
  rectLeft: number; rectTop: number;          // scroll container getBoundingClientRect()
  clientLeft: number; clientTop: number;      // its borders
  clientWidth: number; clientHeight: number;  // excludes scrollbars
  scrollLeft: number; scrollTop: number;
  zoom: number; padding: number; containerWidth: number; pixelPerPt: number;
  pages: { width: number; height: number }[]; // pt
  layout: { top: number; height: number }[];  // unzoomed px, as PreviewPanel's pageLayout
}): PagePoint | null
export function pagePointToContent(i: { page: number; x: number; y: number; padding: number;
  containerWidth: number; pixelPerPt: number; pages: {width:number;height:number}[];
  layout: {top:number;height:number}[] }): { left: number; top: number } | null // unzoomed content px (inverse)
```
Rules: vx = clientX − rectLeft − clientLeft, vy likewise; outside [0, clientWidth) × [0, clientHeight)
→ null. cx = (scrollLeft + vx) / zoom, cy = (scrollTop + vy) / zoom. Page i with layout[i].top ≤ cy <
top + height and padding ≤ cx < padding + containerWidth, else null. cw = ceil(width·pixelPerPt);
s = containerWidth / cw; x = (cx − padding) / s / pixelPerPt; y = (cy − top) / s / pixelPerPt; null if
x ∉ [0, width] or y ∉ [0, height]. `pagePointToContent` inverts it: left = padding + x·pixelPerPt·s,
top = layout[page].top + y·pixelPerPt·s (null for an unknown page). Non-finite input → null.
Applies to: W-0, W-1, W-4, W-5

## D-025: Offset mapping (`apps/web/src/lib/textMap.ts`, pure)
`export function mapOffset(fromText: string, toText: string, offset: number): number`. Both texts are
compared with line endings normalised (`\r\n`→`\n`, lone `\r`→`\n`, as `normalizeLineEndings` in
`lib/lineEndings.ts`): convert `offset` (clamped to [0, fromText.length]; an offset between `\r` and
`\n` counts as before the `\r`) into the normalised from-text; find the longest common prefix P and
suffix S of the normalised texts (S not overlapping P); a position ≤ P maps 1:1; a position ≥
len(from) − S maps to itself + (len(to) − len(from)); a position inside the changed region maps to P;
then convert back into raw `toText` coordinates (add one for every `\r\n` before it). Result is an
integer in [0, toText.length]. Identity when the texts are equal.
Applies to: W-0, W-3, W-2, W-4

## D-026: Preview → code behaviour
1. PreviewPanel gets one optional prop `onPageClick?: (p: PagePoint) => void` and calls it from the
   scroll container's `onClick` when: `e.button === 0`, no ctrl/meta/alt/shift, the pointer moved ≤ 4 CSS
   px since its `pointerdown` on that container, and `window.getSelection()` is empty or collapsed;
   point via `clientToPagePoint` with `zoomRef.current`, `pageLayout`, `containerWidth`, `pages`,
   `PADDING`, `PIXEL_PER_PT`. Nothing else in PreviewPanel changes for W-4.
2. A new hook `apps/web/src/hooks/useSourceJump.ts` owns the logic: on a page click it calls
   `jumpFromClick`; `kind "file"` whose path is a project file (in `allFiles`) → if it is not the active
   file, open it with the same handler the file tree uses (`handleOpenFile`); then set
   `pendingJump = { path, offset, compiledText, seq }`. `kind "position"` → ask the preview to reveal it
   (W-5's reveal prop; until W-5 exists, ignore). `kind "url"` and `null` → nothing. A newer click
   replaces an older pending jump. Disabled when `narrow` (one pane at a time) or while history is shown.
3. EditorPanel gets `jumpTo?: { offset: number; compiledText: string; seq: number } | null` and
   `onJumpApplied?: (seq: number) => void`. It applies a jump only when the view exists AND (there is no
   `collab`, or `textSource(collab).synced()` is true — if not yet, it subscribes with `onSync` and applies
   on the first sync, after the binding's own transaction: defer with `queueMicrotask`). Apply:
   `pos = mapOffset(compiledText, view.state.doc.toString(), offset)`; dispatch
   `{ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "center" }), annotations: jumpAnnotation.of(true) }`,
   then `view.focus()` and `onJumpApplied(seq)`; plus the editor target highlight from D-028. Works
   read-only. EditorLayout passes `jumpTo` only when `pendingJump.path === activeFilePath`, clears it on
   `onJumpApplied`, and adds no other logic (it is a megafile: ≤ 30 changed lines).
4. `jumpAnnotation` is exported from `apps/web/src/lib/jump.ts`.
Applies to: W-4

## D-027: Shipping the compiler with the app
Decision: CI (`ci.yml` checks job and the compiler workflow's test job where it installs web deps) and
the Dockerfile's `web-builder` stage run `bash wasm/typst-ts-compiler/fetch.sh` before `pnpm install`;
the Dockerfile installs `curl` and `ca-certificates` in that stage only and copies
`wasm/typst-ts-compiler/` (not `wasm/dist`). `.dockerignore` must not exclude `wasm/typst-ts-compiler`.
Never `fetch.sh || build.sh` in Docker or CI (M14): a missing release fails the build. The web build
requires `wasm/dist/typst-ts-web-compiler/FETCHED.json` in Docker and CI (a check step), so an
unverified local build can never ship. The root README gets a "Compiler" paragraph: run `fetch.sh` once
after cloning (or `build.sh` to build from source).
Applies to: W-6

## D-028: Code → preview behaviour and the marker
1. EditorPanel gets `onCursorActivity?: (offset: number, text: string) => void`, called from the update
   listener when `update.selectionSet` and some transaction `isUserEvent("select")` and none carries
   `jumpAnnotation` (typing does not move the preview).
2. useSourceJump debounces 150 ms (latest wins), calls `locateCursor(activeFilePath, offset, text)`,
   takes the first position, and sets `reveal = { page, x, y, seq }`.
3. PreviewPanel gets `reveal?: { page: number; x: number; y: number; seq: number } | null`: on a new
   `seq`, if the point (via `pagePointToContent` × zoom, against the scroll container's visible box with a
   48 px margin) is not visible, scroll so it sits at 35% of the container's height (horizontally only if
   it is outside); then show the marker (item 4) inside that page div (pointer
   events off). A `position` jump from D-026.2 uses the same prop.
4. The look, whose values are in `JumpMarker.ts` and `jumpHighlight.ts`:
   - **Marker:** a short rule just under the baseline, starting at the known point. We know where a baseline
     starts, not a glyph box or a font size, so it is no caret, box or ring, and its size never follows the text.
     The page is white in dark mode too, so the marker pins the light accent. It is one DOM node that is
     re-appended after a canvas attach (which wipes the page div), so it can't be a React child of the page.
     It runs on two timers, never on `transitionend`: a second jump to the same point restarts them without
     replaying the entrance, and a different point removes the old marker first. Pixel floors keep it visible
     when zoomed out.
   - **Editor:** one soft flash of the whole target line. The caret marks the character; the flash helps the eye
     find the line after a scroll or a file switch. Under reduced motion both hold steady and then go.
Applies to: W-5, W-4 (editor highlight)

## D-029: D-025 tie rule
Decision: when a position satisfies both "≤ P" and "≥ len(from) − S" (a pure insertion exactly at it),
the first rule wins: it maps 1:1 (stays before the inserted text). Rules are applied in D-025's order.
Applies to: W-3

## D-030: D-025 tie rule, reversed
Supersedes: D-029
Decision: when a position satisfies both "≤ P" and "≥ len(from) − S" (a pure insertion exactly at it),
the SUFFIX rule wins: it maps to itself + (len(to) − len(from)), i.e. after the inserted text, so the
position keeps its character. Why: a jump targets the clicked character; text typed just before it
must not pull the cursor off it. W-0's property test encodes this; D-029 contradicted it.
Applies to: W-3

## D-031: mapOffset rule (supersedes D-025's middle rules, D-029 and D-030)
Supersedes: D-029, D-030; D-025's "S not overlapping P" and rule order
Decision: in normalised coordinates, with L = len(from), M = len(to), Δ = M − L,
P = longest common prefix length and S = longest common suffix length, BOTH computed independently
(each ≤ min(L, M); S may overlap P), apply in this order:
1. p ≥ L − S → p + Δ;
2. else p ≤ P → p;
3. else → P.
Line-ending normalisation and the conversions into and out of normalised coordinates stay as D-025.
Why: edits next to repeated characters are ambiguous; checking the overlapping suffix first keeps every
character outside any single-region edit (W-0's property test), and where prefix and suffix overlap both
readings keep the character.
Applies to: W-3

## D-032: Wiring review fixes (round 3)
Decision:
Worker and client (leaf X-1):
1. `jump-click`: a result whose `package` is not null/undefined → `target: null` (package files are not
   project files, even when their path matches one).
2. Text stored in `sources` (and so `compiled`) has a leading U+FEFF removed, as Typst removes it.
3. After a successful PDF compile, if `sources` differs from `compiled` (a path added, removed, or with
   different text), call `clear_jump()` and set `compiled = new Map()` (the preview on screen is from
   an older compile; clicks do nothing until the next preview compile). If they are equal, keep both.
4. `sendToWorker` starts its timeout at send time for every message type except `compile` and `init`
   (which keep the "started" scheme). `jumpFromClick` and `locateCursor` use 5000 ms.
5. `mapOffset` never splits a surrogate pair: P and S are reduced so no boundary falls between a high
   and a low surrogate in either text, and a result that lands between a pair in `toText` moves back
   one. New tests in `apps/web/src/lib/textMap.surrogate.test.ts` (W-0's file stays frozen).
UI (leaf X-2):
6. useSourceJump drops a click's result unless, when it arrives, the active file is still the one that
   was active at click time, no newer click happened, and the editor saw no user activity after the
   click (a local edit via `onChange(…, local=true)` or a select event); EditorLayout tells the hook
   about local edits with one call (`noteEditorActivity()`).
7. EditorPanel gets `collabExpected?: boolean` (EditorLayout passes `!templateSlug`, the same condition
   under which it sets up collaboration). With `collabExpected` and no `collab` yet, a pending jump
   waits for `collab`, then for its sync. A pending jump is cancelled by any local edit or select event
   in the editor, and if still pending 2000 ms after it arrived it is applied anyway (offline or slow
   sockets still get the jump).
8. `onCursorActivity(offset, getText)` passes a getter; useSourceJump captures the path at event time
   and calls `getText()` only when the 150 ms debounce fires.
9. Reveal: if the point is not visible on either axis, scroll vertically so it sits at 35% of the
   height; scroll horizontally only if it is outside, centring it.
10. Kept by decision: a jump focuses the editor (the task's explicit requirement, as typst.app does); the
    PR body says so. The Docker `server` stage also fetches the compiler (kept; harmless, the final image
    is unchanged).
Follow-up (PR body): PRs that change compiler inputs leave RELEASE pending, which fails CI/Docker fetch
until the release is published and pinned; the process needs a CI path for "pin pending".
Applies to: X-1, X-2

## Round 4: PR #13 review fixes (2026-12-17)

## D-033: Jumps are tied to the document on screen; fallback corrected on sync; minors
Decision (worker and client, leaf Y-1):
1. The worker's jump bookkeeping moves into a pure module `apps/web/src/workers/jumpState.ts` (no
   typst/DOM imports; the raw wasm object is passed in as `{ jump_from_click, jump_from_cursor, clear_jump }`).
   It holds `sources`, `compiled` and `serial`, with functions for: mount (clear everything, clear_jump),
   setting a source (BOM stripped, D-032.2), a successful preview compile (`compiled = new Map(sources)`,
   `serial = ++counter` where `counter` only ever grows), a successful PDF compile (D-032.3: if sources
   differ from `compiled` → clear; else unchanged, serial included), a failed or throwing compile (the
   catch path of a `compile` message: clear, review M6), reset (clear), and answering clicks and cursor
   lookups (D-023/D-032 rules). "Clear" = `clear_jump()`, `compiled` emptied, `serial = 0`.
2. The `compiled` reply of every successful preview compile carries `jumpSerial`. useTypstCompiler
   records the serial of the result it actually commits to the preview (`shownSerialRef`), and
   `jumpFromClick` sends `serial: shownSerialRef.current`. The worker answers `target: null` when the
   request's serial differs from the current one or is 0.
3. Coalescing: the worker records the id of the newest `jump-click` and the newest `jump-cursor`
   synchronously in `onmessage` (before chaining); when an older one's turn comes it replies `null`/`[]`
   at once without calling into wasm. useTypstCompiler keeps at most one `locateCursor` in flight; a
   call made while one is in flight replaces any queued one and is sent when the in-flight one settles
   (superseded calls resolve `[]`).
4. Tests (vitest, `jumpState.test.ts`, written first against a stub): with a fake raw object, compile A
   (serial s1) then compile B (s2): a click carrying s1 gets `null`, s2 gets the target; a PDF compile with
   equal sources keeps s2; one with different sources clears (any click → null); a throwing compile clears;
   mount clears; package targets → null; BOM stripping; superseded ids answer without calling raw.
Decision (UI, leaf Y-2):
5. Fallback corrected on sync (supersedes D-032.7's last clause): when the 2000 ms fallback applies a
   jump before the binding has synced, the `onSync` subscription stays; on the first sync, if there was
   no user activity since the fallback, the cursor is re-mapped from `compiledText` against the synced
   text and the selection moved again (no second focus, no second flash). Any user activity drops it.
6. IME: `apply` (both the first placement and the re-placement) cancels instead when `view.composing`.
7. A pending jump expires 10 s after it was created, and is dropped when the active file changes to a
   path other than its own or when the history view opens.
8. Focus: PreviewPanel passes the click's `pointerType` (recorded at pointerdown) to `onPageClick`; the
   editor takes focus only when it is `"mouse"`. Touch and pen still move the cursor and flash the line.
Remaining review minors (PR body, not fixed): M4 (sources keeps non-.typ text), M5 (a reveal is dropped
if its page or width is not ready), M8 (jump handlers swallow wasm traps).
Applies to: Y-1, Y-2

## D-034: Which compile failures clear the jump state (clarifies D-033.1)
Decision: only a compile message that THROWS (its catch path) clears the jump state. A preview compile
that ends with errors and no result leaves it as is: the preview still shows the last good document,
whose serial and jump state remain valid, so clicks keep working while the source has an error.
Accepted from Y-1.
Applies to: Y-1

## Round 5: PR #13 re-review (2026-12-17)

## D-035: Serials are unique per worker and tied to drawn pages; re-placement outlives expiry
Decision (leaf Z-1: jumpState, useTypstCompiler, useSourceJump, PreviewPanel):
1. `createJumpState(base?: number)`: the serial counter starts at `base`, defaulting to a random
   integer in [1, 2^30); serials keep increasing from there. Tests: two default instances issue
   different first serials; an explicit base is used; serial 0 still means "none".
2. useTypstCompiler keeps `shownRef = { artifactId, serial }`, set at commit from the committed
   snapshot's `artifactId` and the result's `jumpSerial`. It is reset to `{ artifactId: -1, serial: 0 }`
   next to EVERY `resetWorker()` call and on the main-file reset path (review I-1).
3. `jumpFromClick(page, x, y, artifactId)`: sends `serial: shownRef.serial` only when `artifactId`
   equals `shownRef.artifactId`, otherwise `serial: 0` (the worker then answers null). PreviewPanel
   passes, with each click, the artifact id whose canvas the clicked page currently shows (its
   `drawnRef` entry; -1 when that page has no canvas yet); useSourceJump passes it through (review m1).
Decision (leaf Z-2: EditorPanel):
4. When the 2000 ms fallback places a jump before the binding has synced, EditorPanel calls
   `onJumpApplied(seq)` at once (so the 10 s expiry no longer applies) and keeps the re-placement in a
   ref (compiledText, offset, its onSync unsubscribe) that ends only on user activity (local edit or
   select event), on the first sync (after re-placing), when a new jump arrives, or on unmount. The
   IME rule (D-033.6) still applies to the re-placement. `cancel` reports the jump applied once, not
   twice (review nit) (review m2).
Not fixed (PR body): re-placement scrolls the editor back to the target even if the user has scrolled
away in the meantime (review m3).
Applies to: Z-1, Z-2

## Round 6: review minor m3 (2026-12-17)

## D-036: The sync re-placement scrolls only when the user has not scrolled, within 2000 ms
Decision: the fallback re-placement of D-035 item 4 moves into a module,
`apps/web/src/components/Editor/jumpReplacement.ts`, and changes as follows.
1. API (exact):
   ```ts
   export const RESCROLL_WINDOW_MS = 2000;
   export interface SyncSource { synced(): boolean; onSync(listener: () => void): () => void }
   export interface JumpReplacementOptions {
     view: EditorView; source: SyncSource; compiledText: string; offset: number;
     now?: () => number;   // default Date.now
     onEnd?: () => void;   // called exactly once, when the replacement ends for any reason
   }
   export interface JumpReplacement { noteScroll(): void; end(): void; readonly ended: boolean }
   export function startJumpReplacement(opts: JumpReplacementOptions): JumpReplacement;
   ```
2. `startJumpReplacement` records `placedAt = now()`, subscribes `source.onSync`, and adds DOM
   listeners that call `noteScroll()`: `wheel`, `touchmove` (both `{ passive: true }`) and
   `pointerdown` on `view.scrollDOM`; `keydown` on `view.dom`. It never calls `onEnd` or dispatches
   synchronously.
3. `noteScroll()` marks that the user has scrolled: the re-placement will not scroll. It does not
   end the replacement.
4. `end()`: idempotent. Unsubscribes from `source`, removes the four DOM listeners, sets `ended`, then
   calls `onEnd` (once in total).
5. On a sync event: ignored if ended or `!source.synced()`. Otherwise, in a `queueMicrotask` (so the
   binding's own sync transaction lands first): if ended, nothing; else `end()`; then if
   `view.composing`, nothing (IME rule, D-033.6); else `pos = mapOffset(compiledText,
   view.state.doc.toString(), offset)` and ONE `view.dispatch` with `selection: { anchor: pos }`,
   `annotations: jumpAnnotation.of(true)`, and, only when the user has not scrolled AND
   `now() - placedAt <= RESCROLL_WINDOW_MS`, `effects: [EditorView.scrollIntoView(pos, { y: "center" })]`.
   Without the scroll, the spec has no `effects` key at all. No `setJumpLine` (unchanged).
6. EditorPanel: `replRef` holds the `JumpReplacement`. `endReplacement` = `replRef.current?.end()`.
   The fallback path starts it after `place(true)` with `source = textSource(collab)` and an `onEnd`
   that, if `replRef.current` is still this replacement, sets `replRef.current = null` and resets
   `userActivityRef` to a no-op when it is `endReplacementFn.current`. Local edits and select events
   still end it (no selection re-placement: the user moved the cursor); a new jump or unmount ends it.
Why: review m3. A scroll back long after the click, or after the user scrolled, typed or clicked,
yanks the view away; the selection re-placement is still right while the user has not moved it.
Applies to: M3-1, M3-2

## Round 7: jump speed for multi-file projects (2026-12-17)

Measured on localhost (fixture: main.typ + 4 included chapters of ~6 KB, 8 pages; Aside clicks; times
after the click event): same-file jump placed in ~5 ms; cross-file jump in ~45 ms, placed only on the
new file's first sync (file fetch done +15 ms, socket open +40 ms, sync +45 ms). With 150 ms emulated
latency: cross-file ~340 ms (fetch +160, socket open +330, sync +338), same-file ~5 ms. Production
RTT from here is ~200 ms (TCP 0.2 s, TLS 0.4 s), and the jump's WebSocket is a new TLS connection, so a
cross-file jump there waits ~1 RTT (fetch) + ~3–4 RTT (socket + sync) ≈ 1 s. Compiles never delay a
jump in practice: at most one compile is in flight (compileGuard) and a running wasm compile cannot be
interrupted; file switches trigger no compile. So the fix is to stop waiting for the socket.

## D-037: Place a jump at once; re-place on the first sync (supersedes the wait and the 2000 ms fallback)
Decision: new module `apps/web/src/components/Editor/applyJump.ts`.
1. API (exact):
   ```ts
   export interface SyncRelay {
     /** Sync events of whichever source is attached; synced() is false while none is. */
     readonly source: SyncSource;
     /** Forwards `src`'s sync events until the returned detach is called. */
     attach(src: SyncSource): () => void;
   }
   export function createSyncRelay(): SyncRelay;
   export interface ApplyJumpOptions {
     view: EditorView; offset: number; compiledText: string; focus: boolean;
     /** Sync events of the collaboration this editor is or will be bound to; null when none is expected. */
     source: SyncSource | null;
     now?: () => number; onEnd?: () => void; // both passed to startJumpReplacement
   }
   export interface ApplyJumpResult { placed: boolean; replacement: JumpReplacement | null }
   export function applyJump(opts: ApplyJumpOptions): ApplyJumpResult;
   ```
   (`SyncSource`, `JumpReplacement`, `startJumpReplacement` come from `./jumpReplacement`.)
2. `applyJump`: if `view.composing`, nothing (no dispatch, no focus) and `{ placed: false, replacement:
   null }` (D-033.6: the caller drops the jump). Else `pos = mapOffset(compiledText,
   view.state.doc.toString(), offset)`; ONE dispatch `{ selection: { anchor: pos }, effects:
   [EditorView.scrollIntoView(pos, { y: "center" }), setJumpLine.of(pos)], annotations:
   jumpAnnotation.of(true) }`; then `view.focus()` iff `focus`. Then, iff `source !== null &&
   !source.synced()`, `replacement = startJumpReplacement({ view, source, compiledText, offset, now,
   onEnd })` (started after the dispatch, so D-036's 2000 ms window runs from the placement); else null.
   Returns `{ placed: true, replacement }`.
3. `createSyncRelay`: `source.synced()` returns the attached source's `synced()`, false when none is
   attached; `source.onSync(l)` adds `l` to the relay's own listener set and returns its removal (works
   whether or not a source is attached). `attach(src)` detaches any previous source, subscribes to
   `src.onSync` (forwarding each event to a copy of the listener set), then, if `src.synced()` is
   already true, calls the listeners once synchronously (a source that synced before it was attached
   still triggers a waiting re-placement). The returned detach unsubscribes and makes `synced()` false;
   calling it twice, or after another attach, does nothing to the newer attachment.
4. EditorPanel: `const [relay] = useState(createSyncRelay);`. The binding effect attaches
   `relay.attach(textSource(collab))` right after `bindEditor` (so the binding's own sync listener is
   registered first) and detaches in its cleanup. The jump effect becomes: return unless view and
   jumpTo; `replRef.current?.end()`; `applyJump({ view, offset, compiledText, focus, source:
   collabExpected ? relay.source : null, onEnd })` with the same `onEnd`/`endThis` pattern as D-036.6
   (store the replacement in `replRef` and set `userActivityRef.current = endThis` only when it is
   non-null); then `onJumpApplied(seq)` in every case. Deps `[jumpTo, collabExpected, relay]`. Removed:
   the wait for `collab`/sync, the 2000 ms timer, `arrivedRef`, `done`/`cleanup`/`cancel`, and imports
   that become unused. Local edits and select events still end a waiting re-placement (D-036.6).
Why: the wait for the new file's socket and sync costs ~3–4 RTT per cross-file jump in production. The
binding applies its first sync as a minimal diff (`diffChanges`), so a placement on the fetched text
survives an unchanged sync, and D-036 re-places it (with m3's scroll rules) when the text did change.
Applies to: S-1, S-2

Production baseline (a private 57-page project, main.typ 3.8 KB including 8 chapters of 0.2–33 KB that
each import theorem.typ, macros.typ and diagram.typ, which import 3 @preview packages; Live mode; read-only
Aside clicks; times from the click event): cross-file n=29, median 1426 ms (best 851, worst 2525);
step medians: worker answer 14, file fetched 333, editor mounted 381, socket open 1047, sync = placed
1426. Same-file n=12, median 26 ms (best 4, worst 425: one 331 ms worker answer). No compile was running
at any of the 41 clicks and none ran during them.

## D-038: Re-placement lifetime, modifier keys, and a once-per-jump guard (cold-read review of D-036/D-037)
Decision:
1. `jumpReplacement.ts`: `export const REPLACEMENT_LIFETIME_MS = 10_000;` A sync handled when
   `now() - placedAt > REPLACEMENT_LIFETIME_MS` ends the replacement without any dispatch (checked in the
   microtask, before `view.composing`). Same horizon as a pending jump's expiry (D-032.7).
2. A `keydown` whose `key` is one of "Shift", "Control", "Alt", "Meta", "CapsLock", "Fn", "OS" does not
   count as scrolling; any other keydown (including one with no `key`) still does (D-036.2).
3. EditorPanel: `appliedRef = useRef<{ view: EditorView; seq: number } | null>(null)`. The jump effect
   returns early when `appliedRef.current` has the same view and `jumpTo.seq`; otherwise it runs as in
   D-037.4 and then sets `appliedRef.current = { view, seq: jumpTo.seq }` (also when not placed). Keyed
   on the view too, so a remounted editor (StrictMode, reset) still applies the jump.
4. The comment above `replRef` reads: "A jump placed before the first sync, waiting to be re-placed
   then (D-036, D-037)."
Applies to: F-1

Local before/after (synthetic fixture shaped like that project: 8 chapters of the same sizes, the same three
helper files and @preview packages, 48 pages; Live mode; 10 rounds each; times from the click event):
| run | cross-file median (best–worst) | same-file median |
|---|---|---|
| before, localhost | 51 ms (24–127), n=14 | 8 ms, n=5 |
| after, localhost | 36 ms (19–123), n=14; placed at editor mount | 7 ms, n=5 |
| before, 200 ms emulated latency | 453 ms (429–489); placed on sync | 8 ms |
| after, 200 ms emulated latency | 234 ms (220–275); placed after the fetch, socket opens ~210 ms later | 7 ms |
Emulated latency adds one delay per request and none for TLS, so it understates the production
"before" (1426 ms median, where the jump's socket is a new TLS connection). After the fix, production
should land near its editor-mount median (381 ms; the file GET is the remaining cost).

## Round 8: "make it 1000x faster" (Adi, 2026-12-17)

## D-039: Open a jump's target file at once from the compiled text; verify it in the background
After D-037 the remaining cross-file cost is the file GET (~330 ms median in production). The jump
answer already carries the target file's compiled text, which is what the preview shows. The editor
opens on that text at once and the GET runs in the background as a check. Floor: worker answer +
editor mount (~30–60 ms in production; same-file jumps are ~26 ms).
Safety (why this is allowed): the collaboration never sends the editor's initial text (setupCollaboration
uses it only to compare on re-attach); the binding's first sync diffs the editor to the server text when
nothing was typed, replays typing when the typed-on base equals the server text (D-019), and otherwise
keeps the server text and offers the typing as unmerged edits (D-025). The one hazard is the HTTP save
before the first sync (EditorLayout handleChange/flushSave), which could write typing on a stale base
over newer server text. So HTTP saves of a file opened this way are held until its text is verified.
1. New pure module `apps/web/src/lib/openVerifier.ts`:
   ```ts
   export const VERIFY_RETRY_MS = 2000;
   export interface OpenVerifier {
     openUnverified(path: string, text: string): void;
     openVerified(path: string): void;
     markSynced(path: string): void;
     isVerified(path: string): boolean;
     requestSave(path: string, content: string): void;
   }
   export function createOpenVerifier(opts: {
     fetchText: (path: string) => Promise<string>;
     save: (path: string, content: string) => void;
     onMismatch: (info: { path: string; serverText: string; heldContent: string | null }) => void;
     normalize?: (s: string) => string; // default: identity
   }): OpenVerifier;
   ```
   - Per path it keeps `{ verified, opened, held, token }`. A path never opened through the verifier is
     verified (`isVerified` true, `requestSave` saves at once).
   - `openUnverified(path, text)`: state = unverified, `opened = normalize(text)`, `held = null`, a new
     token; calls `fetchText(path)`. On resolve with this token still current and the path still
     unverified: if `normalize(server) === opened` → verified, and a held content is saved
     (`save(path, held)`) and cleared; else → `onMismatch({ path, serverText: normalize(server),
     heldContent: held })`, then the path is verified (the caller shows the server text) and `held`
     cleared. On reject with the token current: one retry after `VERIFY_RETRY_MS` (setTimeout); a
     second rejection leaves the path unverified (saves stay held).
   - `openVerified(path)`: verified, held cleared, token bumped (any in-flight check is ignored).
   - `markSynced(path)`: the collaboration synced: verified, `held` dropped (the collaboration saves
     now; the binding owns the typing), token bumped.
   - `requestSave(path, content)`: verified → `save(path, content)`; else `held = content` (latest wins).
2. `projectStore`: `fetchFileText(path): Promise<string>` (the same API choice as `openFile`:
   template, share or project; returns `normalizeLineEndings(content)`; rejects on error) and
   `openFileInstant(path, content)`: synchronously `set({ activeFilePath: path, activeFileContent:
   normalizeLineEndings(content) })` when a project is loaded. `openFile` uses `fetchFileText`
   (behaviour unchanged, including the `""` fallback on error).
3. `useSourceJump`: `handleOpenFile(path: string, compiledText?: string)`; a cross-file jump calls
   `handleOpenFile(t.path, t.compiledText)`. It keeps the last jump `{ path, offset, compiledText,
   focus, at }` and exposes `reapply(path)`: if the last jump is for `path` and under 10 s old, it is
   set pending again with a new seq (so a remounted editor places it again).
4. EditorLayout:
   - One verifier per layout (`useState(() => createOpenVerifier(...))`, callbacks read refs).
     `fetchText = useProjectStore.getState().fetchFileText`; `save = httpSave`; `normalize =
     normalizeLineEndings`.
   - `httpSave(path, content)`: the existing body of the save timer after its `collaborationSaves`
     check: `setActiveFileContent` is NOT part of it; it is `if (collaborationSaves(collabRef.current))
     return; editorHandleRef.current?.notePresyncSave(content); <perf span>; saveFile(path, content)`
     — and it returns at once when `path` is no longer the active file and the content would go to the
     wrong editor handle: in that case it calls `saveFile(path, content)` only (no notePresyncSave).
   - The save timer and `flushSave` call `verifier.requestSave(path, content)` where they called
     `saveFile` (keeping their `collaborationSaves` checks first).
   - `handleOpenFile(path, compiledText?)`: `flushSave()`; with `compiledText` (and a loaded project):
     `openFileInstant(path, compiledText)` then `verifier.openUnverified(path, compiledText)`; without:
     `verifier.openVerified(path)` then `openFile(path)` as before.
   - The collaboration effect subscribes `textSource(collab).onSync` and calls
     `verifier.markSynced(activeFilePath)` when `synced()` is true; unsubscribes in cleanup.
   - `onMismatch({ path, serverText, heldContent })`: ignored unless `path` is the active file and the
     active collaboration has not synced. Else: `const editorText = contentRef.current;` set the store's
     `activeFileContent` to `serverText`, `contentRef.current = serverText`, bump `editorResetKey`
     (remount on the server text), and if `editorText !== null && editorText !== serverText &&
     heldContent !== null` add `editorText` to the unmerged-edits notice (`setUnmergedTexts`); then
     `sourceJump.reapply(path)`.
5. Unchanged: same-file jumps; files opened from the tree, tabs or history (they still fetch first).
Applies to: V-1, V-2

## D-040: Sessions with no HTTP save trust the compiled text; integration checks for stale text
Decision:
1. `openVerifier.ts` also exports `export function instantOpenMode(session: { readOnly: boolean;
   shareToken?: string | null; templateSlug?: string | null }): "verify" | "trust"`: "trust" when
   `readOnly`, `shareToken` or `templateSlug` is truthy, else "verify". Those sessions never save over
   HTTP (EditorLayout's save timer requires `!readOnly && !shareToken`; templates are never saved), so
   nothing could be held and nothing waits on a check.
2. EditorLayout `handleOpenFile(path, compiledText)`: `openFileInstant(path, compiledText)`, then
   `verifier.openUnverified(path, compiledText)` in "verify" mode, `verifier.openVerified(path)` in
   "trust" mode. Stale compiled text in a trust session is corrected by its collaboration's first sync
   (share links and read-only viewers are collaborative); template text is static.
3. Required evidence (review of D-039): integration tests with the real `bindEditor` and a Yjs-backed
   source show that compiled text older than the server's is corrected by the first sync or the GET
   check, that typing on it is never lost (merged, or offered as unmerged edits / held content), and that
   no HTTP save ever writes typing made on the stale text.
Applies to: V-3, V-4

## D-041: Planner review of V-2 (D-039 wiring)
Decision (leaf V-4, EditorLayout + openVerifier):
1. `httpSave(path, content)`: the non-active-path branch comes FIRST (`saveFile(path, content)` only);
   the `collaborationSaves(collabRef.current)` check applies only to the active file. (A held save for a
   file the user has left must not be skipped because the new file's collaboration saves.)
2. `onMismatch`: first clear a pending debounced save timer; then report the editor text as unmerged
   when the user changed it: `editorText !== null && editorText !== serverText && editorText !==
   savedContentRef.current.get(path)` (the text the editor was opened with), whether or not a save was
   held. (Typing within the 1.5 s save debounce is otherwise lost on the remount.)
3. The GitHub-push flush path: when `!verifier.isVerified(path)`, call `verifier.requestSave(path,
   content)` and throw `new Error("The open file is still loading; push again in a moment.")` instead
   of saving.
4. D-040 items 1–2 (trust mode).
Applies to: V-4
Note (V-3): with nothing saved before the first sync (httpSave is held while unverified, so
`notePresyncSave` never runs), the binding rebases typing made on stale compiled text onto the server
text (D-019 step 2): it is merged, not offered. Overlapping edits must still never be lost.

## D-042: Independent review of ab26a0c (minors) and the open race
Decision:
1. The re-placement dispatch always re-flashes: `effects` is `[EditorView.scrollIntoView(pos, { y:
   "center" }), setJumpLine.of(pos)]` when it scrolls, else `[setJumpLine.of(pos)]` (replaces D-036.5's
   "no `effects` key"; jumpHighlight ignores a repeat flash on the same line). Re-placing onto changed
   text then flashes the right line.
2. `startJumpReplacement` also starts `setTimeout(() => repl.end(), REPLACEMENT_LIFETIME_MS)`; `end()`
   clears it (no listeners or relay subscription outlive 10 s without a sync). D-038.1's check stays.
3. Latest open wins. `projectStore` gains state `openSeq: number` (0 at start). `openFile` and
   `openFileInstant`, after their `currentProject` check, take `const seq = get().openSeq + 1;
   set({ openSeq: seq })`; `openFile` applies its result (the fetched text, or the `""` fallback) only
   if `get().openSeq === seq`. `useSourceJump` reads `useProjectStore.getState().openSeq` at the click
   and drops the answer if it changed before the answer arrived (a file was opened in between), in
   addition to its current checks. Two quick cross-file clicks B then C end in C with C's jump.
4. Tests: the frozen jump tests that pinned D-036.5 are updated by the scheduled fix leaf (F-2); the
   review's EditorPanel scratch tests become `EditorPanel.test.ts` (V-5); store and hook race tests (V-6).
Applies to: F-2, S-3, V-5, V-6

D-039 results (local fixture shaped like a private 57-page project: 8 included chapters, 3 helper
files, the same public packages; times from the click event, medians, n=14 cross-file / 5 same-file):
| build | localhost cross-file | 200 ms emulated latency cross-file | same-file |
|---|---|---|---|
| main before D-036 | 51 ms | 453 ms | 8 ms |
| D-036..D-038 (PR #15) | 36 ms | 234 ms | 7 ms |
| D-039..D-042 | 27 ms (13–55) | 25 ms (10–56) | 8 ms |
With D-039 the cross-file jump no longer depends on the network: the fetch (~212 ms) and the socket
(~228 ms) finish after the cursor is placed. Stale compiled text (two lines added on the server first):
the jump lands at once, the first sync brings the server text, and the re-placement puts the cursor on
the same sentence two lines lower; no unmerged notice (nothing typed).

## Round 9: independent review of PR #17 (2026-12-17)

## D-043: No held saves. A file opened from compiled text is read-only until checked (supersedes D-039 item 1's held saves and D-041)
The review found that holding typing made on unverified text cannot be made safe without many special
cases: C1 (a held snapshot released after more typing doubles text through the binding's rebase), I1
(held typing dropped on mismatch after leaving the file, on History open, on reopening the path), I2 (the
tree re-selecting the active unverified file marks it verified), I3 (held forever after two failures; no
unload guard or unsaved state), M1–M4. Decision: nothing is ever typed on unverified text, so nothing is
held. Display and cursor placement stay instant (D-039's gain); editing starts when the check passes, which
is about one GET (≈330 ms median in production), the same moment editing started before D-039. Keys pressed
in that window are ignored; a notice explains a lock longer than 1.5 s.
1. `apps/web/src/lib/openVerifier.ts` (rewrite; `instantOpenMode` unchanged):
   ```ts
   export const VERIFY_RETRY_BASE_MS = 2000;
   export const VERIFY_RETRY_MAX_MS = 30_000;
   export interface OnlineTarget {
     addEventListener(type: "online", l: () => void): void;
     removeEventListener(type: "online", l: () => void): void;
   }
   export interface OpenVerifier {
     openUnverified(projectId: string, path: string, text: string): void;
     markSynced(path: string): void;
     forget(path: string): void;
     clear(): void;
     dispose(): void;
     isVerified(path: string): boolean;
   }
   export function createOpenVerifier(opts: {
     fetchText: (projectId: string, path: string) => Promise<string>;
     onVerified: (path: string) => void;
     onMismatch: (info: { projectId: string; path: string; serverText: string }) => void;
     normalize?: (s: string) => string;          // default identity
     online?: OnlineTarget | null;               // default: globalThis.window if it has addEventListener, else null
     setTimer?: (fn: () => void, ms: number) => unknown;  // default setTimeout
     clearTimer?: (handle: unknown) => void;              // default clearTimeout
   }): OpenVerifier;
   ```
   - At most one record per path: `{ projectId, opened: normalize(text), token, attempt, timer }`.
     `isVerified(path)` is `!records.has(path)`.
   - `openUnverified`: replaces the path's record (new token, attempt 0, cancels its timer) and calls
     `fetchText(projectId, path)`.
   - Resolve with the current token and the record present: `normalize(server) === opened` → delete
     record, `onVerified(path)`; else → delete record, `onMismatch({ projectId, path, serverText:
     normalize(server) })`.
   - Reject with the current token: `attempt += 1`; retry after `min(BASE * 2 ** (attempt - 1), MAX)`
     (2, 4, 8, 16, 30, 30, … s), forever.
   - An `online` event retries at once every record waiting for a retry (timer cancelled, attempt kept).
     The listener is added on creation and removed by `dispose`.
   - `markSynced(path)`: if a record exists, delete it (cancel timer) and `onVerified(path)`.
   - `forget(path)`: delete the record (cancel timer); no callback. `clear()`: forget all.
   - `dispose()`: `clear()`, remove the online listener, and from then on no callback ever fires and every
     method is a no-op (`isVerified` returns true). Idempotent.
2. `EditorPanel` prop `locked?: boolean` (default false), through a compartment: locked →
   `[EditorState.readOnly.of(true), Prec.highest(EditorState.changeFilter.of((tr) =>
   tr.annotation(bindAnnotation) === true || tr.annotation(ySyncAnnotation) !== undefined))]`, else `[]`;
   reconfigured when the prop changes. Selection, scrolling and jump placements still work; the binding's
   own and remote transactions still change the text; every other change (typing, paste, format bar,
   commands) is dropped.
3. New hook `apps/web/src/hooks/useInstantOpen.ts`:
   ```ts
   export const LOCK_NOTICE_MS = 1500;
   export function useInstantOpen(opts: {
     projectId: string;
     activeFilePath: string | null;
     collab: CollabState | null;            // the active file's collaboration, or null
     mode: InstantOpenMode;
     openFileInstant: (path: string, text: string) => void;
     fetchFileText: (projectId: string, path: string) => Promise<string>;
     onMismatch: (path: string, serverText: string) => void;
   }): {
     locked: boolean;      // activeFilePath !== null && !isVerified(activeFilePath)
     lockedLong: boolean;  // locked continuously for LOCK_NOTICE_MS
     openInstant(path: string, compiledText: string): void;
     isVerified(path: string): boolean;
     forget(path: string): void;
     clear(): void;
   };
   ```
   - One verifier per hook instance (`useState` lazy init), disposed on unmount. Callbacks read the
     latest `opts` through a ref. Verification changes re-render (a version counter in state).
   - `openInstant(path, text)`: `openFileInstant(path, text)`; mode "verify" → `openUnverified(projectId,
     path, text)`; mode "trust" → `forget(path)`.
   - The verifier's `onMismatch(info)`: ignored unless `info.projectId === projectId` and `info.path ===
     activeFilePath`; else `opts.onMismatch(path, serverText)`.
   - When `activeFilePath` changes, the previous path's record (if any) is forgotten (nothing can have
     been typed there).
   - An effect on `[collab, activeFilePath]` subscribes `textSource(collab).onSync`: when `synced()` →
     `markSynced(activeFilePath)`; it also calls that at once if `synced()` is already true (review M4);
     unsubscribes in cleanup.
   - `lockedLong`: becomes true LOCK_NOTICE_MS after `locked` became true (timer), false when unlocked.
4. EditorLayout:
   - Remove the verifier, `httpSave` and every held-save path; the save timer and `flushSave` go back to
     saving directly (`notePresyncSave(current)` then `saveFile`), as before D-039; their
     `collaborationSaves` checks stay. Remove the push-flush unverified guard (D-041.3): nothing can be
     typed on unverified text.
   - `const instant = useInstantOpen({ projectId, activeFilePath, collab: <the active collab or null>,
     mode: instantOpenMode({ readOnly, shareToken, templateSlug }), openFileInstant, fetchFileText:
     (pid, p) => useProjectStore.getState().fetchFileText(p) /* pid checked by the hook */, onMismatch })`.
     `onMismatch(path, serverText)`: set the store's `activeFileContent` and `contentRef.current` to
     `serverText`, bump `editorResetKey`, `sourceJump.reapply(path)`.
   - `handleOpenFile(path, compiledText?)`: `flushSave()`; with `compiledText` and a loaded project →
     `instant.openInstant(path, compiledText)`; else if `path === activeFilePath &&
     !instant.isVerified(path)` → return (review I2); else `instant.forget(path); openFile(path)`.
   - `<EditorPanel locked={instant.locked} …>`; when `instant.lockedLong`, show a notice above the editor
     (same style as the existing editor notices): "Loading the latest version of this file. You can edit
     it in a moment."
   - `handleResetFile` → `instant.forget(path)` before it remounts; `onPullComplete` and the auto-pull
     success path → `instant.clear()`; file delete → `instant.forget(path)` (review M2).
   - `projectStore.fetchFileText` is unchanged; the hook passes `projectId` and ignores results for another
     project (review M1).
5. Review M5 (display only): in a "trust" session (read-only, share link, template) whose collaboration
   never syncs, the compiled text stays on screen. Nothing is saved from it. Accepted.
Applies to: K-1..K-6

## D-044: Blocked input shows the lock notice at once (review of D-043)
Decision:
1. `EditorPanel` prop `onLockedInput?: () => void`. While `locked`: a `beforeinput` event on
   `view.contentDOM` calls it (typing, paste, drop, delete: CodeMirror's readOnly turns these into no
   transaction at all), and the lock's change filter calls it (through `queueMicrotask`, at most once per
   transaction) when it drops a transaction that has changes (format bar, commands). Not called when
   unlocked. The listener is added and removed with the lock.
2. `useInstantOpen` adds `noteLockedInput(): void` and output `notice: boolean` = `locked && (lockedLong ||
   inputTried)`, where `inputTried` is set by `noteLockedInput()` while locked and cleared when unlocked;
   `noteLockedInput()` while unlocked does nothing. `lockedLong` stays as in D-043.3.
3. EditorLayout passes `onLockedInput={instant.noteLockedInput}` and shows the notice when `instant.notice`
   (instead of `instant.lockedLong`).
4. Required evidence: a keypress (`beforeinput`) during the lock calls `onLockedInput`, shows the notice
   (hook) and changes nothing; a format-bar-like dispatch during the lock is dropped and calls it; the
   collab's first sync gets through the filter and the mismatch remount shows the server text unlocked;
   after unlock, undo cannot step back into the compiled text (sync path: the binding's replacement is not
   undoable; remount path: a fresh editor has no history of it).
Applies to: K-3, K-4

D-043/D-044 results: production before #15 1426 ms (n=29) → with #15 473 ms (n=13, private 57-page project,
foreground tab). Local 600 ms emulated latency with D-043: cursor placed 41 ms after the click; editing
unlocked when the GET matched (~619 ms); a key pressed during the lock shows the notice at once and changes
nothing.
