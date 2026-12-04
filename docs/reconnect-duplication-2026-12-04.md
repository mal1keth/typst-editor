# Reconnect doubling: design (4 Dec 2026)

Bug 1 in `docs/followups-2026-12-04.md`: reconnecting a collaborative editor can double a document's text. "Hello world" becomes "Hello worldHello world", and the next save writes it to disk.

## Cause

Reproduced in the server suite with the real web client (`apps/web/src/lib/collaboration/yjs-setup.ts`) against the real websocket server:

```
after first sync: "Hello world"
after reconnect:  "Hello worldHello world"     <- server restarted, client reconnected
disk after "!":   "Hello world!Hello world"    <- next keystroke, next save
```

- The client keeps one `Y.Doc` for the life of an open file, across reconnects.
- The server keeps a `Y.Doc` per file only in memory. It builds a new one from the file on disk after a restart, or 60 s after the last socket closed (`scheduleGC`).
- The new server doc inserts the same text again, as new Yjs items with a new client ID. To Yjs these are two independent inserts at position 0, so applying the server's sync to the client's old doc keeps both copies.
- The client sends its whole state on the next keystroke, so the server's doc doubles too, and the next save writes it.

Two facts about this codebase shaped the fix:

1. **CodeMirror is not bound to Yjs.** `EditorPanel` creates its view once from `initialContent`. Remote updates change the Y.Doc, `contentRef` (the preview) and the store, never the visible editor. Local keystrokes are copied into the Y.Text by position (`applyLocalChange`). So the editor and the Y.Text must hold the same text, or the next keystroke lands in the wrong place.
2. **Owners also save over HTTP.** `handleChange` writes the editor's text to disk 1.5 s after typing, alongside the Yjs save (5 s on the server). Share-link writers save only through Yjs.

## Options weighed

**(a) Client rebuilds its doc on reconnect.** Fresh `Y.Doc` from the server's state, then re-apply the client's own offline edits. The brief imagined rebinding y-codemirror; there is no binding to redo (fact 1), so swapping the doc is cheap. The hard part is knowing *which* edits are the client's unsaved ones: Yjs state vectors do not record deletions, and the server never confirms a save.

**(b) Server keeps the doc's identity across GC and restart.** Persist the Yjs state (e.g. in SQLite) and reload it, so the client's old doc and the server's doc share history and merge cleanly.
- Pro: real CRDT merges across restarts; others' edits and offline edits both survive.
- Con: the file on disk can change without Yjs (the owner's HTTP save, GitHub pull, history restore). The stored state must then be reconciled with the file, and that reconciliation re-creates the bug in a narrower window: the HTTP save writes a keystroke to disk before the reconnect, the server diffs it in as new items, and the client merges its own items for the same keystroke. Also a new table, migration, cleanup on delete/rename, and a shutdown flush.
- Most of its benefit (merging two people's concurrent edits) is lost while the editor is not bound to Yjs (fact 1).

**(c) Handshake.** The server tells the client which doc it is talking to; the client refuses to merge two unrelated docs. Cheap and exact, but on its own it only detects the problem; it still needs a rule for what to do (a).

## Chosen: (c) + (a), with save acknowledgements

**Server** (`apps/server/src/ws/yjs-server.ts`, `yjs-route.ts`):

1. Each in-memory doc gets a random **lineage** id when it is built from disk. The `sync` message carries it: `{type: "sync", data, lineage, savedSeq?, missing?}`. `missing` says the file is not on disk.
2. Each tab (each opened file) has a random **session** id, sent as `?session=` on the socket URL. The server keys it by the user as well, so another writer who learns the id cannot change its record. Its `update` messages carry a **seq** number (its local change count). The server remembers, per session, the last seq it applied.
3. After every successful file write, the server records each session's last applied seq as **saved** for that file. It sends each open socket `{type: "saved", lineage, seq}`. An update that changes nothing, applied to a doc with nothing unwritten, is acknowledged at once.
4. The saved seqs outlive the in-memory doc (GC), though not a restart. A tab whose socket dropped before its `saved` arrived gets the value back as `savedSeq` in its next `sync`, even from a rebuilt doc: its edits are on disk, so the rebuilt doc has them. At most about 10,000 files are kept (least recently written dropped), each with up to 100 sessions.
5. **Based restores.** A tab restoring its text into a rebuilt doc sends the state vector of the sync it rebuilt from (`base`). The server applies the restore only if its doc is still at that state, and answers `restored`. Otherwise it drops the restore and sends that socket a fresh `sync`. Restores therefore apply one at a time, each on top of the last: two tabs restoring into the same new doc cannot both insert their text.
6. **Protocol gate.** The client connects with `?v=2`. A socket without it is closed with 1008 ("reload the page"), checked before authorization. Without this, every tab still running the old JavaScript at the deploy that ships this fix would hit the bug one last time, since the deploy restarts the server. 1008 makes the old client stop instead of reconnecting.

**Client** (`apps/web/src/lib/collaboration/yjs-setup.ts`):

1. Remembers the lineage of its first sync. Counts local changes (`localSeq`) and the highest seq the server confirmed saved (`confirmedSeq`, from `saved` and from `sync`'s `savedSeq`). Unsaved local edits exist exactly when `localSeq > confirmedSeq`; this counts deletions too, which state vectors would miss.
2. Sends nothing on a socket until that socket's sync has arrived. (Otherwise a keystroke between `open` and `sync` would send the old doc's full state into a new server doc and double it there.)
3. On `sync`:
   - **Same lineage** (a short drop, the server doc was still in memory), with no restore pending: merge as before, then send whatever the server lacks if there are unsaved local edits. Offline edits now reach the server at once, not on the next keystroke. If the merge changed the text (another device edited meanwhile), the editor is remounted with the merged text. Nothing is lost: the merged doc contains the tab's own edits.
   - **New lineage** (restart or GC), or a restore pending: never merge. Build a fresh `Y.Doc` from the server's state, then:
     - with unsaved local edits, or when the file is `missing` and the tab has text: make the fresh doc's text equal to this tab's text (one minimal replace: common prefix and suffix kept) and send it as a based restore. **This tab's text wins** (a `console.warn` says so when the texts differed). A missing file is recreated, as it was before this fix, rather than the editor going blank.
       - Until `restored` arrives, the tab sends nothing else and holds incoming updates. On `restored` it applies them (only deletions can arrive before an accepted restore, since an insert would have changed the state vector). On a fresh `sync` it drops them, because the sync includes them, and rebuilds again from it.
       - A read-only tab (`readOnly` in `sync`) never restores.
     - otherwise: **the server's text wins**. The tab's Y.Text takes the server's text, and the editor is remounted with it (`onReplaced`), cancelling any pending HTTP save, so the editor and the Y.Text agree again. Keystrokes between that moment and the remount are ignored.
4. On `saved` with the current lineage: `confirmedSeq = max(confirmedSeq, seq)`.

### What happens in each case

| Case | Result |
|---|---|
| Restart or GC, one tab, edits saved | Tab text == server text. No doubling. |
| Restart within 5 s of typing (server lost the edits) | No ack for them, so the tab's text wins. Edits restored. |
| Typing while disconnected | Kept; sent right after the next sync. |
| Two tabs (or two people) both typed within 5 s before a restart | Both restore. The first restore is applied; the second is refused, re-done on top of it, and applied. One copy of the text. Each tab normally holds the other's edits already, so nothing is lost; any part one tab never received is overwritten by the other's text. |
| Laptop asleep, file edited on another device that keeps it open (the server's doc stays in memory) | Same lineage: the two merge, and the laptop's editor is remounted with the merged text. |
| Laptop asleep > 60 s, file edited on another device meanwhile, laptop had no unsaved edits | Server's text wins; the laptop's editor is remounted with it. |
| Same, but the lid closed within 5 s of typing (the `saved` ack never reached the laptop) | The save still happened, and the server returns the laptop's saved seq in the next `sync`. The server's text wins, as above. |
| Same, but the server also restarted before the laptop returned | The record of saved seqs is lost, so the laptop's edits look unsaved: next row. |
| Laptop had unsaved edits and the file changed elsewhere | Real conflict with no shared history: the laptop's text wins and the other device's changes since are overwritten. Logged with `console.warn`. Rare: needs unsaved edits on both sides. |
| File deleted or renamed elsewhere while the tab was away | The tab keeps its text and the file is recreated, as before this fix. |
| Read-only viewer after a restart | Takes the server's text; editor refreshed. Sends nothing. |
| Tab with the old JavaScript at the deploy | Closed with 1008; stays offline until reloaded. Owners' HTTP saves keep working; a share-link writer's later edits are not synced until reload. |

### Trade-offs accepted

- In the conflict row above, one side loses. A three-way merge needs a common base the client cannot reconstruct once the server's history is gone; (b) is the way to remove that row. The same goes for the row where the server restarted after a lost ack: without stored history, a lost ack looks exactly like a lost save.
- When the editor is remounted, the cursor, scroll position and undo history reset. It only happens on a reconnect, when the file changed elsewhere.
- Multi-user editing stays as limited as before (fact 1): this fix does not make remote edits appear in the editor.

## Tests

`apps/server/test/ws-reconnect.test.ts` drives the real web client module against the real websocket server. A restart is simulated by dropping every socket and in-memory doc and loading the server's modules afresh; GC uses shortened timers. Before the fix, the restart and GC cases failed with doubled text on both the client and disk.

## Follow-ups (not in this fix)

1. **Bind CodeMirror to Yjs** (`y-codemirror.next` is already a dependency, unused). Remote edits never reach the visible editor today, and a keystroke after a remote edit is applied at the wrong position. Drop the owner's parallel HTTP save at the same time.
2. **Then persist the Yjs state (option b)**, so restarts keep CRDT history and the conflict row above disappears.
3. **External writes don't reach an open Yjs doc.** GitHub pull, file reset and history restore write the file on disk, but the server's in-memory doc and the open tabs keep the old text; the next Yjs save can write the old text back.
4. **No graceful shutdown.** SIGTERM exits without saving dirty docs (up to 5 s of edits). Clients now restore them on reconnect, but a tab closed during the deploy loses them.
5. **Show the 1008 reason.** A refused socket (including "This page is out of date") only shows as offline. Show the reason, as the 1009 notice does, so the next protocol bump tells old tabs to reload.
