# H-3b: Hover controller, highlight node and PreviewPanel wiring (H-005..H-007)
OUTCOME: H-005, H-006 and H-007 hold. You own `apps/web/src/components/Preview/hoverController.ts`,
`apps/web/src/components/Preview/HoverHighlight.ts`, `apps/web/src/components/Preview/PreviewPanel.tsx`
and `apps/web/src/components/Layout/EditorLayout.tsx` (only the new `textAt` prop line on
`<PreviewPanel>`; take `textAt` from the `useTypstCompiler(...)` destructuring; another leaf adds it to
the hook in parallel, so add it to the destructuring and pass `sourceJump.onPageClick ? textAt :
undefined`). `TextBox` is in `@/lib/jump`. Do not write tests (another leaf does).
PreviewPanel: follow H-007 exactly. Keep the existing click, reveal, marker, zoom and scroll behaviour
unchanged. Use refs for the latest `textAt` prop; create the controller and highlight once
(`useRef` + lazy init as `markerRef` does, or `useState(() => ...)`).
Done when: web type-check, lint, test and build (heavy lock) pass by exit code. Type-check may fail only
because `textAt` is not yet returned by `useTypstCompiler`; if so, report that line and nothing else.
