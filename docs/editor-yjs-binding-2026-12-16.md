# Editor bound to the shared text (16 Dec 2026)

Follow-up 1 of `docs/reconnect-duplication-2026-12-04.md`: bind CodeMirror to the collaboration's Y.Text. The binding lives in `apps/web/src/lib/collaboration/editor-binding.ts`; `yjs-setup.ts` exposes the text through `textSource(state)`.

## The bug

`EditorPanel` created its view once from `initialContent` and never applied remote edits. Remote updates changed the Y.Doc, the preview and the store, but not the visible editor. Local keystrokes were copied into the Y.Text by position (`applyLocalChange`), so after any remote edit the editor and the Y.Text disagreed and the next keystroke landed at a stale offset. That corrupted the text. A two-point edit, such as a format-bar wrap that inserts two markers, could also split around a collaborator's text, because its positions no longer matched the shared text.

## Why y-codemirror.next's yCollab (D-001)

- `yCollab(ytext, null, { undoManager })` only reads and writes a Y.Text. It does not care how updates reach the doc, so the binding does not depend on the wire format. It was written against the JSON protocol and kept working when perf Phase C replaced it with v3 (binary frames, incremental sends).
- Awareness is passed as `null`, so the project-level presence stays as it was.
- Its Y.UndoManager integration (selection restored on undo) is tested upstream.
- Its one misfit: a plugin binds one Y.Text for its whole life, while `yjs-setup` replaces the whole Y.Doc when the server's copy was rebuilt. So the binding rebinds in place instead of remounting the editor, which keeps focus and scroll.

## How a rebind works (D-001)

The editor holds one module-level `Compartment`. Unbound, it holds CodeMirror's `history()` and `historyKeymap`. Bound, it holds `isolateBefore`, `yCollab`, `isolateAfter` and the Yjs undo keymap. Binding to a Y.Text, on the first bind and on every rebind, is three synchronous dispatches:

1. Reconfigure the compartment to `[]`. This destroys the old `ySync` and `yUndoManager` plugin instances. Reconfiguring straight from `yCollab(old)` to `yCollab(new)` would not work: the plugin specs are module constants, so CodeMirror would reuse the old instance, still bound to the old Y.Text.
2. Make the editor's text equal the Y.Text's, in one dispatch annotated with `bindAnnotation` and `addToHistory: false`. While unbound, nothing is echoed into the Y.Text.
3. Reconfigure the compartment to the bound extensions with a new UndoManager.

The previous UndoManager is destroyed after step 1. Binding the same Y.Text again does nothing, since a merge on reconnect changes the same doc and the plugin applies it live.

## Undo tracks only this editor's edits (D-002)

The UndoManager is created with `trackedOrigins: new Set()`. The default set contains `null`, and remote updates used to be applied with `Y.applyUpdate(doc, update)`, whose origin is `null`, so undo would have undone collaborators' edits. Remote updates now carry an explicit `REMOTE_ORIGIN` as well (D-006). `REMOTE_ORIGIN` is exported from `yjs-setup.ts`, with `LOCAL_ORIGIN` and `RESTORE_ORIGIN`, so other code can tell server applies apart.

The format bar sets CodeMirror's `isolateHistory` annotation to start a new undo step. Yjs does not read it, so two small plugins bridge it: `isolateBefore` and `isolateAfter` call `um.stopCapturing()` for "before"/"full" and "after"/"full". They sit before and after `yCollab` in the compartment, so the call happens before and after the change is written into the Y.Text.

## The Typst parser and multi-change transactions (D-014, D-015)

The first version crashed in practice. `codemirror-lang-typst` ships an `updateListener` that replays every change of a transaction at start-document offsets, with no `try`, and its wasm parser traps on several edits between reparses. Remote updates and rebind diffs are multi-change transactions, so the trap threw inside ySync's dispatch. The editor then diverged from the Y.Text and froze.

`typstLanguage()` in `editorTheme.ts` no longer uses that listener. It returns a `parserSync` state field at the highest precedence, ahead of the language. The field never throws. When the language changes it clears the parser. For a transaction with more than one change it clears the parser, so the next parse reads the whole new document. For a single change it applies the parser's edit inside a `try` and clears the parser if that throws.

The extension list now lives in one function, `editorExtensions({ readOnly, onUpdate })` in `components/Editor/editorExtensions.ts`. `EditorPanel` and every test build their editors with `editorExtensions()`, so the Typst language is always loaded and a test cannot pass only because the parser was missing. Tests that load the language run in vitest's node environment with a hand-made DOM (`apps/web/src/test/dom.ts`), because the wasm does not load under jsdom.

## Line endings (D-018, D-021, D-026)

Text is normalised to "\n" where a file enters the system. The server does it once when it reads the file for a new document, and the Y.Text, the saved-text bookkeeping and the disk hash all use the normalised text. The client does it in `normalizeLineEndings` (`lib/lineEndings.ts`) when it loads a file, in `openFile` and in reset-file. CodeMirror's own line splitting is left at its default, so a pasted "\r\n" or "\r" becomes a line break and ySync writes "\n".

Files are saved with "\n". A CRLF file therefore changes its line endings once, at its next save. Normalising on the server's read keeps the disk hash equal to the document's text, so a restore onto an unsaved CRLF file is not reported as a replacement and adds no CRLF-to-LF history entry.

A "\r" can still reach the Y.Text, for example from a tab running the old bundle at the deploy. `normalizeYText` rewrites it in one transaction with `BIND_ORIGIN`: it deletes the "\r" of each "\r\n" and turns a lone "\r" into "\n". It runs in bind and before the divergence check. A rewrite is not counted as divergence, because failing every updated client would make the file read-only for everyone. Several clients doing the same rewrite converge, since deleting the "\r" of a pair is idempotent.

## Typing before the first sync (D-019, D-023, D-025)

Before the first sync the editor holds the HTTP-loaded text plus whatever the user typed. The server's text may already contain some of that typing. A `presync` state field tracks candidates: the text the editor was created with, plus one for every HTTP save the editor made (`notePresyncSave`, at most 8, the first one always kept). Each candidate carries the changes typed since it was taken.

At the first bind, if nothing was typed, the editor takes the server's text. Otherwise the binding rebases only from a base it knows exactly:

1. The newest candidate whose text equals the server's text. Its changes apply to the server's text as they are, so they are written into the Y.Text in one `BIND_ORIGIN` transaction. This is the deploy case: the owner typed, the 1.5 s HTTP save landed, the server rebuilt from that file, and only the typing after the save is replayed.
2. Otherwise, if there is exactly one candidate (no HTTP save happened, so the server cannot hold any of this tab's typing), a 3-way rebase from the initial text onto the server's text.
3. Otherwise the saved snapshots exist and none matches the server. The shared version wins: the editor takes the server's text and nothing is written to the Y.Text.

Whenever the tab's own text was replaced, the user is told. `onUnmerged(text)` is called with the tab's text, unless the final text equals it, and the page shows a notice with "Download your version". This covers case 3, a failed bind and a forced rebind. Typing is never doubled and never dropped silently. The notice clears when the editor remounts and is cleared when there is no active file.

## When something throws (D-016, D-017, D-025)

`bindEditor(view, source, { onError, onUnmerged })` ends bound or fails loudly. Each of the three steps of a bind is guarded. If step 2 throws, the bind retries once as a single full-range replace. If the retry, the consistency check or step 3 throws, or step 1 does, `fail()` runs once. It unbinds (removes ySync and the UndoManager, so nothing in the editor can write to the Y.Text), makes the editor read-only, and calls `onError`. The page shows a "lost sync" notice. A failed binding stays failed until destroy.

After a successful bind, a Y.Text observer and an editor update listener check that the editor and the Y.Text have the same length, deferred out of any CodeMirror update, with a full string compare debounced to 1 s. Remote and local changes both trigger it, because ySync may have crashed and stopped writing. A mismatch forces one rebind, and the editor's text is offered through `onUnmerged` first if it differs. A second divergence within 10 s calls `fail()`.

In `yjs-setup.ts`, Yjs integrates an update before it calls observers and rethrows their errors afterwards. The three `Y.applyUpdate` calls in `onmessage` (sync merge, update, held updates) are wrapped in `try/catch`, so the bookkeeping that follows still runs: `hasSynced`, lineage, listeners and the send block. The outer catch logs instead of swallowing.

## Undo (D-020, D-022)

A paste or drop is its own undo step: `isolateBefore` and `isolateAfter` also stop capturing for `input.paste` and `input.drop`. `isLocalUpdate(update)` is true for typing and also for this editor's own undo and redo, which the binding wraps with a depth counter. Undo and redo are saved by HTTP like typing and reset a pending save timer. Remote and bind changes are not local, so they are not saved by HTTP. Mod-u and Alt-u (selection undo) are gone, because they belonged to CodeMirror's history and Y.UndoManager has no equivalent. Mod-u is now underline.

## What changed in yjs-setup

- `textSource(state)` (D-003) returns `text()` (the current Y.Text, which a rebuild replaces), `synced()` and `onSync(listener)`. Listeners run synchronously in the `sync` handler after the socket is marked synced, so their local writes go out in the same diff or restore. In Phase C the handler merges or rebuilds, runs the listeners, clears the send queue (the diff or restore carries the listeners' writes), then decides on the restore and sends. While the handler runs, no other send goes out. A listener that throws is logged and cannot break sync handling. `yjs-setup` does not import from `editor-binding`.
- Local changes are counted from the Y.Doc (D-006): one update listener (`onDocUpdate`) counts and queues every local write. On a rebuild it is moved to the new document. Writes by the plugin, by undo and by D-005 are therefore counted and sent, and `applyLocalChange` no longer counts them itself. With Phase C (v3, incremental sends) the rule is: every local transaction is sent and counted, whatever its origin. The exceptions are `RESTORE_ORIGIN`, the origin of the rebuild's own text replacement, which goes out only inside its base-checked restore, and any write tagged `REMOTE_ORIGIN`, local or not. Nothing `Y.applyUpdate` integrates is sent.
- The review's rules for the rebuild (N10) are implemented in Phase C: the `RESTORE_ORIGIN` exception above, and sends held until the sync handler finishes.

## Tests

Web:
- `apps/web/src/lib/collaboration/editor-binding.test.ts`: binding to a synced and an unsynced source, cursor kept across remote edits, a format-bar wrap against a concurrent edit, undo scope and `isolateHistory`, rebinding, destroy, read-only, surrogate-safe diffs, random rebinds, the failure paths (a throwing two-hunk bind, a throwing field, one repaired divergence, a second divergence that fails), the pre-sync cases (snapshot equal to the server, none equal and reported, no save and rebased, already contained), `isLocalUpdate`, and paste as its own undo step.
- `apps/web/src/components/Editor/typstLanguage.test.ts`: with the real Typst parser, streams of remote multi-edit updates, a local multi-change edit, a two-hunk rebind and an edit at offset 0 plus the end all keep the editor, Y.Text and tree in step.
- `apps/web/src/lib/lineEndings.test.ts`: CRLF and lone CR become LF, text without CR is unchanged.

Server:
- `apps/server/test/ws-editor-binding.test.ts`: real editors through the real client and websocket server: concurrent typing converges, a CRLF file reads and saves with LF, multi-change streams, reconnect with offline edits, cursor kept, format-bar wrap, undo after a remote edit, restarts (unsaved edits restored once, server's text wins, two-hunk difference), typing before the first sync, same-document reconnect, background takeover, undo after a rebuild, share links.
- `apps/server/test/ws-text-source.test.ts`: `textSource` against the real server: `synced` and `onSync` timing, a new Y.Text after a rebuild, custom-origin writes and undo reach the disk, a co-writer's edit is not counted as local, throwing listeners and observers do not stop sync, unsubscribe, one `applyLocalChange` counts once, a server-wins rebuild counts nothing, and a CRLF file saved without "\r".

## Known limits

- Undo history resets when the server's copy is rebuilt, since the editor rebinds to a new Y.Doc and a new UndoManager.
- Typing before the first sync cannot be undone after the bind: those edits are written with `BIND_ORIGIN`, which the UndoManager does not track.
- Pre-sync typing that was HTTP-saved can only be merged when the server's text matches a saved snapshot exactly. Otherwise the shared version wins and the tab's text is offered for download.
- External writes (GitHub pull, file reset, history restore) still do not reach an open document (follow-up 3 of `docs/reconnect-duplication-2026-12-04.md`). So after a pull remounts the editor, it shows the collaboration's text, not the pulled file.
- A share-link writer who leaves a file before its first sync loses that typing: there is no HTTP save for them and the collaboration is not synced yet.
- Undo groups edits made within 500 ms into one step (the UndoManager's capture window).
- IME and Android composition may lose a keystroke when a remote edit lands inside the composition. This is untested.
- Diffs never split a surrogate pair but are not grapheme-aware, so a rebind can split a combined emoji or accent sequence at the edit boundary.
