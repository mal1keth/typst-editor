# Editor bound to the shared text (16 Dec 2026)

Follow-up 1 of `docs/reconnect-duplication-2026-12-04.md`: bind CodeMirror to the collaboration's Y.Text. The binding lives in `apps/web/src/lib/collaboration/editor-binding.ts`; `yjs-setup.ts` exposes the text through `textSource(state)`.

## The bug

`EditorPanel` created its view once from `initialContent` and never applied remote edits. Remote updates changed the Y.Doc, the preview and the store, but not the visible editor. Local keystrokes were copied into the Y.Text by position (`applyLocalChange`), so after any remote edit the editor and the Y.Text disagreed and the next keystroke landed at a stale offset. That corrupted the text. A two-point edit, such as a format-bar wrap that inserts two markers, could also split around a collaborator's text, because its positions no longer matched the shared text.

## Why y-codemirror.next's yCollab (D-001)

- `yCollab(ytext, null, { undoManager })` only reads and writes a Y.Text. It does not care how updates reach the doc, so the JSON protocol is untouched and the planned binary protocol (perf Phase C) keeps working. Nothing depends on the wire format.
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

The UndoManager is created with `trackedOrigins: new Set()`. The default set contains `null`, and remote updates used to be applied with `Y.applyUpdate(doc, update)`, whose origin is `null`, so undo would have undone collaborators' edits. Remote updates now carry an explicit `REMOTE_ORIGIN` as well (D-006).

The format bar sets CodeMirror's `isolateHistory` annotation to start a new undo step. Yjs does not read it, so two small plugins bridge it: `isolateBefore` and `isolateAfter` call `um.stopCapturing()` for "before"/"full" and "after"/"full". They sit before and after `yCollab` in the compartment, so the call happens before and after the change is written into the Y.Text.

## Typing before the first sync (D-005)

Before the first sync the editor holds the HTTP-loaded text plus whatever the user typed. The server's text may already contain some of that typing. A `presync` state field tracks candidates: the text the editor was created with, plus one candidate for every HTTP save the editor made (`notePresyncSave`, at most 8, the first one always kept). Each candidate carries the changes typed since it was taken.

At the first bind, if nothing was typed, the editor just takes the server's text. Otherwise the binding picks the candidate closest to the server's text (smallest prefix/suffix diff, ties to the newest), maps the typed changes onto the server's text, writes them into the Y.Text in one transaction with `BIND_ORIGIN`, and applies the server's changes to the editor. Both end up equal.

The HTTP-save candidates exist because of the deploy restart. The owner types, the 1.5 s HTTP save lands on disk, then the socket syncs against a doc rebuilt from that file. The server's text already holds the typing, and rebasing from the editor's initial text would insert it a second time. The closest candidate is the text as saved, so only typing after the save is replayed. The same choice covers a save that did not land, a save an open server doc ignored (follow-up 3 of the reconnect note) and a co-writer's edits made after the doc was built.

## What changed in yjs-setup

- `textSource(state)` (D-003) returns `text()` (the current Y.Text, which a rebuild replaces), `synced()` and `onSync(listener)`. Listeners run synchronously in the `sync` handler after the socket is marked synced, so their local writes go out in the same "send what the server lacks" step. A listener that throws is logged and cannot break sync handling. `yjs-setup` does not import from `editor-binding`.
- Local changes are counted from the Y.Doc (D-006): `trackLocalChanges(doc)` listens to `update` events with `transaction.local`. Writes by the plugin, by undo and by D-005 are therefore counted and sent, and `applyLocalChange` no longer counts them itself.

## Tests

- `apps/web/src/lib/collaboration/editor-binding.test.ts`: the binding in jsdom with two Y.Docs and a fake source: live remote edits with the cursor kept, a format-bar wrap against a concurrent edit, undo scope (remote edits and null-origin updates are never undone), `isolateHistory`, rebinding to a new Y.Text, the pre-sync rebase cases (including an HTTP-saved snapshot that must not double), destroy, and a read-only editor.
- `apps/server/test/ws-editor-binding.test.ts`: real EditorViews bound through the real web client to the real websocket server: three editors typing concurrently converge in every editor, Y.Text and on disk; the cursor kept across a remote edit; a format-bar wrap during concurrent typing; undo after a remote edit; a restart with unsaved edits (restored once) and one where the server's text wins (nothing counted as unsaved); typing before the first sync; a reconnect to the same document; a background collaboration taken over without duplication; undo after a rebuild; read-only and write share links.
- `apps/server/test/ws-text-source.test.ts`: `textSource` against the real server: `synced` and `onSync` timing, a new Y.Text after a rebuild, writes and undos made straight into the Y.Text reach the disk, a co-writer's edit is not counted as local, a throwing listener, unsubscribe, one `applyLocalChange` counts once, and a server-wins rebuild counts nothing.

## Known limits

- Undo history resets when the server's copy is rebuilt, since the editor rebinds to a new Y.Doc and a new UndoManager.
- Typing before the first sync cannot be undone after the bind: those edits are written with `BIND_ORIGIN`, which the UndoManager does not track.
- External writes (GitHub pull, file reset, history restore) still do not reach an open document (follow-up 3 of `docs/reconnect-duplication-2026-12-04.md`). So after a pull remounts the editor, it shows the collaboration's text, not the pulled file.
- A share-link writer who leaves a file before its first sync loses that typing: there is no HTTP save for them and the collaboration is not synced yet.
