# App wiring plan (W-leaves) — drafted 2026-12-16 against `perf/phase-b` @ adc45ec

Status: DRAFT. Dispatch only after `perf/phase-a` (PR #6), `perf/phase-b` and the D3 leaf (self-hosted
wasm, perf D-018) have merged to `main`, and after the owner has published the first compiler release
(D-013), because the app build will need `fetch.sh`. Re-read the merged code before finalising the
specs: anything below that names perf code must be checked against what actually merged.

## What the perf work gives us (read at adc45ec)
- Worker (`apps/web/src/workers/typst-compiler.worker.ts`): `ensureCompiler(version, perf)` creates
  the compiler with `createTypstCompiler().init({ getModule, beforeBuild })`; preview compiles go
  through one held-open incremental server (`ensureIncr`, kinds `full`/`delta`, `generation`);
  PDF compiles stay non-incremental. Both update our jump slot (D-009 item 6). `onmessage` is async
  with no queue: compile handlers interleave at awaits.
- Hook (`useTypstCompiler`) returns `{ error, compiling, diagnostics, clearDiagnostics, pages, doc, triggerCompile }`
  where `doc: RenderDoc | null` (`apps/web/src/lib/render-doc.ts`, backed by a `LiveDoc` session).
- Preview (`PreviewPanel.tsx`, props `{ error, compiling, pages, doc }`): same geometry as before:
  `PADDING` 24, `PIXEL_PER_PT` 2, `PAGE_GAP` 16, `pageLayout` (unzoomed tops/heights), CSS `zoom` on the
  wrapper, `zoomRef`; drawing via IntersectionObserver with a cache of drawn pages (perf D-016).
- D3 (perf D-018, to come): `apps/web/src/lib/typst-wasm.ts` exports `compilerWasmUrl` from
  `@myriaddreamin/typst-ts-web-compiler/wasm?url`.

## Decisions to record when this plan is activated
- D-W1 (loading our compiler): add the workspace dependency
  `"@typst-editor/typst-ts-web-compiler": "link:../../wasm/dist/typst-ts-web-compiler"` to apps/web;
  `typst-wasm.ts` exports `compilerWasmUrl` from `@typst-editor/typst-ts-web-compiler/wasm?url`; the app
  worker inits with `getWrapper: () => import("@typst-editor/typst-ts-web-compiler")` and that URL. The
  perf reference oracle keeps the stock jsDelivr build (independent check). CI and the Dockerfile run
  `bash wasm/typst-ts-compiler/fetch.sh` before `pnpm install`.
- D-W2 (worker protocol): handling is serialised with a promise chain (every message waits for the
  previous one). New messages:
  `{type:"jump-click", id, page, x, y}` → `{id, type:"jumped", target: {kind:"file", path, offset, compiledText} | {kind:"url", url} | {kind:"position", page, x, y} | null}`
  (`compiledText` = the worker's copy of that file as of the last successful compile; `offset` is in it);
  `{type:"jump-cursor", id, path, offset, text}` → `{id, type:"located", positions: {page,x,y}[]}`
  (the worker maps `offset` from `text` into its compiled copy with `mapOffset` before calling
  `jump_from_cursor`). The worker snapshots its `textSources` map on every successful compile (any
  format), calls `clear_jump()` whenever it (re)mounts, and only passes project paths (D-012).
- D-W3 (`mapOffset(fromText, toText, offset)`, `apps/web/src/lib/textMap.ts`, pure): common prefix and
  suffix; positions before the changed region map 1:1, after it shift by the length delta, inside it
  clamp to the region start. Returns an integer in `[0, toText.length]`.
- D-W4 (UI behaviour): plain left click on preview text, no modifier, pointer moved ≤ 4 px, no text
  selection, not on narrow layouts → jump. Target in another project file → open it (same path as the
  file tree), then place the cursor at `mapOffset(compiledText, editorText, offset)`, scroll it into view
  (`y: "center"`) and focus. URL targets do nothing (links stay as today); position targets scroll the
  preview there. Cursor → preview: after a selection change from a pointer or keyboard action
  (`userEvent` select), debounced 150 ms, ask the worker; if the first position is off-screen, scroll
  the preview to it; show a short-lived marker at it. The marker's look is a design decision for Fable
  (owner's rule: Fable only for visual design), made before W-5's spec is final.

## Leaves (Sonnet minimum; check leaves first)
- W-0 (check): `apps/web` gets a `test` script `node --experimental-strip-types --test test/*.test.mjs`
  and CI runs it; tests for `clientToPagePoint` (W-1) and `mapOffset` (W-3) written from the decisions.
- W-1 (impl): `apps/web/src/components/Preview/previewPoint.ts`, pure, no imports
  (`clientToPagePoint`: scrollbar rejection, unzoomed content point `(scroll + anchor)/zoom`, page from
  `pageLayout`, `pt = (cx − PADDING) · ceil(w·2) / containerWidth / 2`, same for y from the page top).
- W-2 (impl): worker per D-W1/D-W2 (owns the worker file, `typst-wasm.ts`, apps/web/package.json).
- W-3 (impl): `textMap.ts` per D-W3.
- W-4 (impl): preview click → editor (owns PreviewPanel's minimal hook-up, a new `usePreviewJump` hook,
  EditorLayout and EditorPanel changes). Depends on W-1, W-2, W-3.
- W-5 (impl): cursor → preview with the Fable-designed marker. Depends on W-2, W-3, W-4.
- W-6 (impl): CI and Dockerfile run `fetch.sh` (needs the first published release).
Verification: W-0's unit tests; the frozen compiler suite; then the planner checks in the browser:
words in templates with `lib.typ` (a cross-file jump), a dict value, a repeated word, zoom 50%/200%
with scroll, pinch and ctrl+wheel still zooming, and the scrollbar not jumping.
