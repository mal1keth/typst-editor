# Preview hover highlight: design decisions

Goal: hovering text in the preview turns it red, as tinymist's preview does. Branch `feat/preview-hover-red`.

## H-001: What is highlighted (tinymist parity)
tinymist (`tools/typst-preview-frontend/src/typst.css`) styles `.typst-text:hover { --glyph_fill: #f75c2f;
--glyph_stroke: #f75c2f }` with `.typst-text { pointer-events: bounding-box }`. A `typst-text` group is one
Typst `FrameItem::Text` (one shaped glyph run: same font, size and fill, within one line). So: the single
text item under the pointer is highlighted, its whole bounding box is the hover area, the colour is
#f75c2f, and there is no transition (so reduced motion needs nothing extra). Any text item counts
(package-generated text too), like tinymist.

## H-002: Compiler export `text_at`
`TypstCompiler.text_at(page: f64, x: f64, y: f64) -> Result<JsValue, JsValue>`: `undefined`, or
`{ x, y, w, h }` (numbers, pt, page coordinates, top-left origin, `w > 0`, `h > 0`): the box of the
topmost text item whose box contains the point. It uses the jump state (the last successful paged compile,
D-009/D-012 in docs/swarm/click-to-jump), so `clear_jump()` makes it `undefined` too. Invalid `page`
(non-finite, negative, fractional, out of range) or non-finite `x`/`y` → `undefined`.
Item box, in the item's own frame: x from the item position to position + `text.width()`; y from
baseline − ascender to baseline + |descender| (font metrics at the text size). Traversal mirrors
`typst_ide::jump_from_click` (typst-ide 0.14): items in reverse order (topmost first); entering a group
maps the point by the inverse of the group's transform relative to its position and skips the group when
its clip does not contain the point. The returned box is the axis-aligned bounding box, in page
coordinates, of the item box's four corners mapped through the accumulated transforms. A group whose
transform is not invertible is skipped.

## H-003: Compiles first
A compile is never queued behind a hover hit-test. The worker counts compile messages as they arrive
(synchronously in `onmessage`); a `text-at` message remembers that count on arrival, and when its turn
comes it is answered `null` with no wasm call if any compile arrived after it, or if a newer `text-at`
arrived. The app also sends no `text-at` while a compile is in flight (its compile guard is busy).

## H-004: Worker and hook contract
- jumpState (`apps/web/src/workers/jumpState.ts`) gains: `RawJump.text_at?(page, x, y): unknown`;
  `noteCompileArrival(): void`; `noteTextAt(id: number): void` (records the newest id and the compile
  count at that moment); `textAtSupported(raw: RawJump | null): boolean` (`typeof raw?.text_at ===
  "function"`); `textAt(raw, id, serial, page, x, y): TextBox | null` — null when `id` is not the newest
  noted, a compile arrived after it, `!serial || serial !== this.serial`, `text_at` is missing, it throws,
  or the result is not an object with finite `x`, `y` and finite `w > 0`, `h > 0`; else a fresh
  `{ x, y, w, h }`. `TextBox` is exported from `apps/web/src/lib/jump.ts`:
  `export interface TextBox { x: number; y: number; w: number; h: number }`.
- Worker: `onmessage` calls `jump.noteCompileArrival()` for `type === "compile"` and `jump.noteTextAt(id)`
  for `type === "text-at"`, before chaining. Handler: `{ type: "text-at", id, serial, page, x, y }` →
  posts `{ id, type: "text-box", box, unsupported }` with `box = jump.textAt(...)` and `unsupported =
  !jump.textAtSupported(raw)`.
- `useTypstCompiler` returns `textAt(page, x, y, artifactId): Promise<TextBox | null>`: resolves null at
  once without posting when the compile guard is busy or a previous reply said `unsupported`; else posts
  with `serial` chosen exactly as `jumpFromClick` does (shown artifact must match) and a 2000 ms timeout;
  errors and timeouts → null.

## H-005: Hover controller (pure, `apps/web/src/components/Preview/hoverController.ts`)
```ts
import type { TextBox } from "@/lib/jump";
export const MISS_RADIUS_PT = 2;
export interface HoverPoint { page: number; x: number; y: number }
export interface HoverHit { page: number; box: TextBox }
export interface HoverController {
  move(p: HoverPoint | null): void;
  clear(): void;
  clearPage(page: number): void;
  readonly current: HoverHit | null;
}
export function createHoverController(opts: {
  hitTest: (page: number, x: number, y: number) => Promise<TextBox | null>;
  onChange: (hit: HoverHit | null) => void;
}): HoverController;
```
1. `move(null)` = `clear()`.
2. A point on `current`'s page inside `current.box` (edges inclusive): nothing at all.
3. Otherwise, if `current` is set: `current = null` and `onChange(null)` at once. Then a point on the page
   of the last miss within `MISS_RADIUS_PT` (Euclidean) of it: no request. Otherwise request.
4. At most one `hitTest` in flight. A request while one is in flight replaces the single pending point
   (latest wins). When the in-flight one settles: if a pending point exists, the result is discarded and
   the pending point is requested (after re-applying rule 2/3 against the current state); else, if no
   `clear`/`clearPage` happened since it was sent: a box containing the requested point (inclusive) sets
   `current = { page, box }` and calls `onChange`; null (or a box not containing the point, or a
   rejection) records the point as the last miss.
5. `clear()`: drops the pending point and the last miss, invalidates the in-flight result, and if
   `current` was set, sets it null and calls `onChange(null)`. `onChange` is never called with null when
   `current` was already null.
6. `clearPage(page)`: `clear()` if `current`, the pending point or the in-flight request is on that page.

## H-006: Highlight node (`apps/web/src/components/Preview/HoverHighlight.ts`)
`export function highlightCss(box: TextBox): string` returns exactly
`"position:absolute;z-index:1;pointer-events:none;forced-color-adjust:none;mix-blend-mode:lighten;" +
"background-color:#f75c2f;" + "left:calc(var(--pt) * X);top:calc(var(--pt) * Y);width:calc(var(--pt) * W);height:calc(var(--pt) * H);"`
with X, Y, W, H the box numbers (`String(n)`). `export class HoverHighlight { show(hit: HoverHit, host:
HTMLElement): void; clear(): void; get page(): number | null }`: one live `div` at most, with attributes
`data-hover-highlight=""` and `aria-hidden="true"`; `show` reuses the node when the host is the same (only
`style.cssText` changes), else removes it and appends a new one to `host`; `clear` removes it. Pages are
always white (#ffffff), so `lighten` turns dark glyphs #f75c2f and leaves the paper white.

## H-007: PreviewPanel wiring
- New optional prop `textAt?: (page: number, x: number, y: number, artifactId: number) => Promise<TextBox | null>`.
  EditorLayout passes `textAt` from `useTypstCompiler` only when the jump is enabled (`sourceJump.onPageClick`
  defined: not narrow, not History); otherwise `undefined`, which turns hover off.
- One controller and one `HoverHighlight` per panel. `hitTest(page, x, y)` = `textAtRef.current?.(page, x, y,
  drawnRef.current.get(page)?.artifactId ?? -1) ?? Promise.resolve(null)`. `onChange(hit)` shows the
  highlight in `pageRefsMap.current.get(hit.page)` (clears if missing) or clears it.
- `onPointerMove` on the scroll container: if `textAt` is undefined, `e.pointerType !== "mouse"` or
  `e.buttons !== 0`, `clear()`; else `move(pt ? { page, x, y } : null)` with `pt` from `clientToPagePoint`
  (same inputs as the click handler).
- `clear()` on pointer leave, on every scroll event of the scroll container, when `zoom` changes, when the
  `pages` array changes, when `textAt` becomes undefined, and on unmount (also `highlight.clear()`).
- After a page canvas is attached (right after `div.appendChild(wrapper)`), `clearPage(idx)`.

Note (H-1): a group's clip is tested against the point in the group's own frame (after the inverse
transform), as typst-render applies it; typst-ide 0.14 tests it before the transform. They differ only
for groups with both a clip and a non-identity transform. typst-ide is a git dependency
(~/.cargo/git/checkouts/typst-*/951788c/crates/typst-ide).

Note (H-0): the SVG oracle's text box leaves out the descender, so test 5 (rotated) compares the three
edges that do not depend on it and requires the descender side to extend 0.2–0.5 em past the oracle.
The test loader has only Noto Sans (no math font), so the fixture has no equation; test 8 is a nested,
inset group instead.

## Results (2026-12-17)
- Checks: web type-check 0, lint 0 (2 existing warnings), vitest 147/147 in 11 files plus node 19/19;
  compiler tests 65/65 (jump, text-at, svg-runs, build-guards, fetch) against the local build of this
  branch's patch (inputs ee5d1e55a902); web build 0.
- `test/pin.test.mjs` fails until a release is published for the new inputs: `RELEASE` still names
  typst-ts-compiler-5ccf76da9396; CI's "Build the patched compiler" job builds ee5d1e55a902, and after it
  is published `RELEASE` must be updated (tag and sha256). With the old release the app keeps working:
  the worker replies `unsupported` and hover stays off.
- Browser (Aside, local dev server, fixture shaped like a private 57-page project): hovering a theorem's
  text turns that run #f75c2f while the neighbouring math (separate text items) and the yellow box stay
  as they are; moves inside the box send no hit-test (0 for 10 moves); moving onto new text sends one
  each; leaving the preview and scrolling clear it.
