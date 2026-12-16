# W-marker: the jump marker and the editor target flash (Fable's design, 2026-12-17; binding for W-4 and W-5)

## MARKER (code → preview)
Shape: one short horizontal rule that starts exactly at the known point and runs right, just under the
baseline. Not a caret, box or ring (those need a glyph box or font size we don't have).

Element: a single empty div, `<div data-jump-marker data-theme="light" aria-hidden="true">`, the last
child of the target page div. No children, text, role, tabindex or live region. At most one in the whole preview.

Unit: `--pt` = CSS px per Typst pt on that page = PIXEL_PER_PT × containerWidth / Math.ceil(page.width × PIXEL_PER_PT)
(PIXEL_PER_PT × the `scale` already computed in the page JSX). Put `--pt: <n>px` in every page div's style so the
marker inherits it and follows pane resizes; CSS zoom then scales it with the page. Put `--x` and `--y` (the reveal
point, unitless pt) on the marker.

Styles in both states (inline or a class, same values):
```
position: absolute; z-index: 1; pointer-events: none; forced-color-adjust: none;
left: calc(var(--pt) * var(--x));                  /* starts exactly at x */
top: calc(var(--pt) * (var(--y) + 2));             /* 2 pt gap under the baseline */
width: max(calc(var(--pt) * 24), 18px);            /* 24 pt long */
height: max(calc(var(--pt) * 2), 2px);             /* 2 pt thick */
border-radius: calc(var(--pt) * 0.5);
background-color: var(--accent);                   /* solid; peak opacity 1 */
box-shadow: 0 0 0 max(calc(var(--pt) * 0.75), 1px) #ffffff;  /* hard keyline, zero blur */
transform-origin: 0 50%;
```
Hidden state (initial and exit): `opacity: 0; transform: scaleX(0.3); transition: opacity 300ms linear, transform 0s linear 300ms;`
Shown state: `opacity: 1; transform: none; transition: opacity 120ms linear, transform 180ms var(--ease-ui);`
Sizes are constants (tuned for 11 pt text); never scaled by a measured font size. The 18px/2px/1px floors keep it findable.

Timeline (two timers, never transitionend):
- t = 0: append hidden, flush styles (`void el.offsetWidth`), switch to shown (fades in 120 ms, draws out 30%→100% over 180 ms).
- t = 1200 ms: switch to hidden (fades out 300 ms, no movement).
- t = 1500 ms: remove the element.
Order: scroll first, instantly (no smooth scrolling), then show the marker in the same frame.

Replacement: same point (same page, x and y within 0.01 pt) while one is live → keep the element, no
replayed entrance, switch to shown (reverses a started fade) and restart both timers. Different point →
remove the old element at once (never two), then run the timeline for the new one.

Redraws: the marker lives its full 1.5 s whatever the canvases do. A canvas attach wipes the page div
(`div.innerHTML = ""` in PreviewPanel's draw and release paths), so keep or re-append the same node as
the last child after every attach; it therefore cannot be a plain React child or portal of the page div.
Drop it and clear the timers if its page unmounts.

Reduced motion: no draw-out, no fade; full strength, 1200 ms, then gone. globals.css already forces
transition durations/delays to 0s with !important; keep the same timers.

Themes: identical in light and dark. `data-theme="light"` on the marker pins `--accent` to #1d5fa8 (the
page is white in dark mode too); it must never resolve to the dark accent #8ab8ee.
Position jumps from preview links (D-026.2) use the same marker unchanged. aria: `aria-hidden="true"`; nothing announced.

## EDITOR TARGET (preview → code)
Yes: one soft flash of the whole target line (the caret marks the character; the flash helps the eye
find the line after a scroll or file switch).
Decoration: `Decoration.line({ class: "cm-jumpTarget" })` at `state.doc.lineAt(pos).from`, in a
`StateField<DecorationSet>` (provided to `EditorView.decorations`, mapped through changes), set by a
`StateEffect` dispatched in the same transaction as the jump's selection. No mark decoration, no gutter
change, no attributes.
Styling (an `EditorView.baseTheme` in `jumpHighlight.ts`):
```
".cm-line.cm-jumpTarget": { position: "relative" }
".cm-line.cm-jumpTarget::after": { content: '""', position: "absolute", inset: "0", pointerEvents: "none",
  backgroundColor: "color-mix(in srgb, var(--accent) 12%, transparent)", animation: "cm-jumpTarget 1000ms linear both" }
"@keyframes cm-jumpTarget": { "0%, 40%": { opacity: "1" }, "100%": { opacity: "0" } }
"@media (prefers-reduced-motion: reduce)": { ".cm-line.cm-jumpTarget::after": { animation: "none" } }
```
Timing: full strength at once, holds 400 ms, fades over 600 ms. Lifetime: one timer clears the
decoration (the effect with null) 1000 ms after the latest jump; a newer jump moves it and restarts the
timer; clear the timer on view destroy; a repeat jump to a line still flashing does not restart the flash.
Reduced motion: the media rule above is required (steady tint for 1000 ms, then the timer removes it).
Colour follows the app theme (as the editor does).

## RATIONALE
We know a baseline start, not a glyph box or a font size, so the mark is a rule anchored at that point,
sitting in the white under the line. The page is white in both themes, so the marker pins the light
accent (6.5:1 on white). Motion is Paper's: opacity and transform only, `--ease-ui`, under 200 ms in,
timer-driven, no replay while the point stays the same, no movement under reduced motion.
