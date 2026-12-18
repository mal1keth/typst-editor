# K-impl: Read-only until checked; no held saves (D-043)
OUTCOME: D-043 items 1–4 hold. You own `apps/web/src/lib/openVerifier.ts` (rewrite to the D-043.1 API;
keep `instantOpenMode`), `apps/web/src/components/Editor/EditorPanel.tsx` (the `locked` prop, D-043.2),
`apps/web/src/hooks/useInstantOpen.ts` (new, D-043.3) and `apps/web/src/components/Layout/EditorLayout.tsx`
(D-043.4). Do not write or edit tests: two other leaves rewrite `openVerifier.test.ts` and
`openVerifier.integration.test.ts` and add `useInstantOpen.test.ts` and `EditorPanel.lock.test.ts` in parallel
against D-043 — match the APIs character for character.
Notes:
- `bindAnnotation` is exported from `@/lib/collaboration/editor-binding`; `ySyncAnnotation` from
  `y-codemirror.next`; `Prec`, `Compartment`, `EditorState` from `@codemirror/state`.
- In EditorLayout keep everything not named in D-043.4 unchanged (jump wiring, notices, history, sharing).
  The jump's `handleOpenFile(path, compiledText?)` signature stays.
- `textSource` comes from `@/lib/collaboration/yjs-setup` (the hook uses it; tests mock that module).
Done when: web type-check, lint and build (heavy lock) pass by exit code, and `pnpm --filter
@typst-editor/web test` passes except the two old frozen files `src/lib/openVerifier.test.ts` and
`src/lib/openVerifier.integration.test.ts`, which target the removed API (report their failures as
expected; do not touch them).
