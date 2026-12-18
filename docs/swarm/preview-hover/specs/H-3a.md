# H-3a: Worker message, jumpState and hook for `text-at` (H-003, H-004)
OUTCOME: H-003 and H-004 hold. You own `apps/web/src/workers/jumpState.ts`,
`apps/web/src/workers/typst-compiler.worker.ts`, `apps/web/src/hooks/useTypstCompiler.ts`. `TextBox` is
already in `apps/web/src/lib/jump.ts`. Do not write tests (another leaf does, against H-004).
- jumpState: add the four members of H-004 to the `JumpState` interface and implementation, and
  `text_at?(page: number, x: number, y: number): unknown` to `RawJump`. Counters are plain numbers.
- Worker: in `self.onmessage`, before chaining: `type === "compile"` → `jump.noteCompileArrival()`;
  `type === "text-at"` → `jump.noteTextAt(e.data.id)` (keep the existing jump-click / jump-cursor lines).
  In `handleMessage`, a `text-at` branch next to `jump-click` posting `{ id: msg.id, type: "text-box",
  box, unsupported }`.
- Hook: `textAt` as H-004 says (useCallback, no deps beyond refs), returned next to `jumpFromClick`;
  `unsupportedRef` set from a reply with `unsupported: true`; when the compile guard ref is busy, resolve
  null without posting.
Done when: web type-check, lint, test and build (heavy lock) pass by exit code.
