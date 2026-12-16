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
2. **Owners also saved over HTTP.** `handleChange` wrote the editor's text to disk 1.5 s after typing, alongside the Yjs save (5 s on the server). Share-link writers save only through Yjs. Since the review fixes (16 Dec), a tab whose collaboration has synced no longer does (see "One writer while collaborating").

## Options weighed

**(a) Client rebuilds its doc on reconnect.** Fresh `Y.Doc` from the server's state, then re-apply the client's own offline edits. The brief imagined rebinding y-codemirror; there is no binding to redo (fact 1), so swapping the doc is cheap. The hard part is knowing *which* edits are the client's unsaved ones: Yjs state vectors do not record deletions, and the server never confirms a save.

**(b) Server keeps the doc's identity across GC and restart.** Persist the Yjs state (e.g. in SQLite) and reload it, so the client's old doc and the server's doc share history and merge cleanly.
- Pro: real CRDT merges across restarts; others' edits and offline edits both survive.
- Con: the file on disk can change without Yjs (the owner's HTTP save, GitHub pull, history restore). The stored state must then be reconciled with the file, and that reconciliation re-creates the bug in a narrower window: the HTTP save writes a keystroke to disk before the reconnect, the server diffs it in as new items, and the client merges its own items for the same keystroke. Also a new table, migration, cleanup on delete/rename, and a shutdown flush.
- Most of its benefit (merging two people's concurrent edits) is lost while the editor is not bound to Yjs (fact 1).

**(c) Handshake.** The server tells the client which doc it is talking to; the client refuses to merge two unrelated docs. Cheap and exact, but on its own it only detects the problem; it still needs a rule for what to do (a).

## Chosen: (c) + (a), with save acknowledgements

**Server** (`apps/server/src/ws/yjs-server.ts`, `yjs-route.ts`):

1. Each in-memory doc gets a random **lineage** id when it is built from disk. The `sync` message carries it: `{type: "sync", data, lineage, savedSeq?, missing?, diskHash?}`. `missing` says the file is not on disk. `diskHash` names the file's text as this doc last read it from disk or wrote it (SHA-1 of the UTF-8, base64url); it is left out when the file was not on disk when the doc was built and nothing has been written since. The client never computes a hash; it only stores and echoes it.
2. Each tab (each opened file) has a random **session** id, sent as `?session=` on the socket URL. The server keys it by the user as well, so another writer who learns the id cannot change its record. Its `update` messages carry a **seq** number (its local change count). The server remembers, per session, the last seq it applied.
3. After every successful file write, the server records each session's last applied seq as **saved** for that file. It sends **every** open socket of the doc `{type: "saved", lineage, diskHash, seq?}`; `seq` is there only if that socket's session has had an update applied. An update that changes nothing, applied to a doc with nothing unwritten, is acknowledged at once (with `diskHash` too). Nothing is acknowledged while Yjs holds back part of an update for missing dependencies.
4. The saved seqs outlive the in-memory doc (GC), though not a restart. A tab whose socket dropped before its `saved` arrived gets the value back as `savedSeq` in its next `sync`, even from a rebuilt doc: its edits are on disk, so the rebuilt doc has them. At most about 10,000 files are kept (least recently written dropped), each with up to 100 sessions.
5. **Based restores.** A tab restoring its text into a rebuilt doc sends the state vector of the sync it rebuilt from (`base`), and `ref`: the `diskHash` it last knew. The server applies the restore only if its doc is still at that state, and answers `{type: "restored", replaced}`. Otherwise it drops the restore and sends that socket a fresh `sync`. Restores therefore apply one at a time, each on top of the last: two tabs restoring into the same new doc cannot both insert their text.
   - An accepted restore that changes the text is recorded in History at once, before any save writes the new text: first, if someone typed into the rebuilt doc since its last save, those edits (attributed as a save would); then the restore itself (`textBefore → textAfter`, by the restoring user, or no user for an anonymous write link), summary "Offline edits restored over newer text", in a history group of its own. The next save's history diff then starts from the restored text.
   - `replaced` is true when the restore changed the text, the text was not empty, and `ref` is missing or is not the hash of the text it replaced. That is: it overwrote text this tab had not seen (someone else's change, a GitHub pull, an upload). It is false in the common restart case, where the server lost only this tab's last keystrokes and its text is the last save this tab saw.
6. **Protocol gate.** The client connects with `?v=2`. A socket without it is closed with 1008 ("reload the page"), checked before authorization. Without this, every tab still running the old JavaScript at the deploy that ships this fix would hit the bug one last time, since the deploy restarts the server. 1008 makes the old client stop instead of reconnecting. (The review fixes kept `v=2`: every new field is optional, and a v2 client without them behaves as before.)
7. **Bounded full syncs.** A refused restore costs the server a whole sync in reply to a few bytes. A socket with more than 5 refused restores in 10 s is closed with **1013** ("Try again later") instead of getting another sync, and so is any socket with more than 8 MiB of unsent data when a sync is due. The client reconnects after a 1013, with backoff.

**Client** (`apps/web/src/lib/collaboration/yjs-setup.ts`):

1. Remembers whether it has synced, and the lineage of its last sync. Counts local changes (`localSeq`) and the highest seq the server confirmed saved (`confirmedSeq`, from `saved` and from `sync`'s `savedSeq`). Unsaved local edits exist exactly when `localSeq > confirmedSeq`; this counts deletions too, which state vectors would miss.
2. Sends nothing on a socket until that socket's sync has arrived. (Otherwise a keystroke between `open` and `sync` would send the old doc's full state into a new server doc and double it there.)
3. On `sync`:
   - **The first sync**, or the **same lineage** (a short drop, the server doc was still in memory), with no restore pending: merge as before, then send whatever the server lacks if there are unsaved local edits. Offline edits now reach the server at once, not on the next keystroke. If the merge changed the text (another device edited meanwhile), the editor is remounted with the merged text. Nothing is lost: the merged doc contains the tab's own edits. "Same lineage" needs a lineage: after the first sync, a sync without one (a server rolled back to before this fix) is never merged.
   - **New lineage** (restart or GC), or a restore pending: never merge. Build a fresh `Y.Doc` from the server's state, then:
     - with unsaved local edits, or when the file is `missing` and the tab has text: make the fresh doc's text equal to this tab's text (one minimal replace: common prefix and suffix kept) and send it as a based restore. **This tab's text wins** (a `console.warn` says so when the texts differed). A missing file is recreated, as it was before this fix, rather than the editor going blank.
       - The restore carries `ref`, the `diskHash` this tab last knew. It is taken from the first sync, from a merged sync, from a rebuild where the server's text won, and from `saved` (current lineage, no restore pending); a rebuild that leads to a restore keeps the old one, since that is what the restore is judged against.
       - Until `restored` arrives, the tab sends nothing else and holds incoming updates. On `restored` it applies them (only deletions can arrive before an accepted restore, since an insert would have changed the state vector). On a fresh `sync` it drops them, because the sync includes them, and rebuilds again from it.
       - `restored` with `replaced: true` calls `onRestoredOver`. The editor then shows a warning under the toolbar: "Your offline changes replaced a newer version of this file. The newer version is kept in the project's History.", with Show History (where the History button is offered) and Dismiss. Nothing blocks, and there is no merge prompt.
       - A restore with no answer after 5 s is given up: the tab closes the socket (4000) and restores again on the next one. After 3 refusals in a row on one socket it closes it (4001) instead of restoring again, and tries on a new socket after the backoff. An honest tab therefore never reaches the server's limit of 5.
       - A read-only tab (`readOnly` in `sync`) never restores.
     - otherwise: **the server's text wins**. The tab's Y.Text takes the server's text, and the editor is remounted with it (`onReplaced`), cancelling any pending HTTP save, so the editor and the Y.Text agree again. Keystrokes between that moment and the remount are ignored.
4. On `saved` with the current lineage: `confirmedSeq = max(confirmedSeq, seq)` if it has a `seq`, and the tab's disk ref becomes its `diskHash` unless a restore awaits its answer.
5. **Reconnects back off.** Any close but 1008 and 1009 reconnects (1011, 1013 and the client's own 4000/4001 included), after `min(30 s, 2 s × 2^n)` with ±20 % jitter, where n counts the closes since the tab was last healthy: a sync handled with nothing to restore, or a restore accepted. 1008 and 1009 stop the collaboration for good.

### One writer while collaborating

From a collaboration's first sync until it stops for good (closed with 1008 or 1009, or destroyed), the Yjs save is the only writer of that file from that tab. `collaborationSaves(collab)` in `yjs-setup.ts` says whether that holds.

- The editor's 1.5 s autosave still updates the store, but saves over HTTP only if `collaborationSaves` is false when its timer fires. The same check applies when a pending save is flushed (file switch, History).
- A transient drop does not hand writing back to HTTP. The editor is not bound to the Y.Text, so its text lacks other writers' edits, and writing it would drop them; this tab's own edits are restored when it reconnects.
- A GitHub push must read up-to-date files. While the collaboration saves the file, the push first waits (`whenSaved`, up to 10 s) for the server to acknowledge every change this tab made; if that fails, the push stops with "Your latest edits are not saved yet, so nothing was pushed. Try again in a moment." in the GitHub panel.
- `destroy()` sends a change still in the 50 ms send debounce before it closes the socket, so a file switch right after a keystroke no longer drops it.

HTTP saving stays as before where the collaboration does not write: templates (no socket), read-only tabs and share links (never saved over HTTP), before the first sync or when the socket never syncs (refused, or no connection), and after a 1008 or 1009 close. A signed-in user's document over the 8 MiB websocket frame limit (1009) therefore keeps saving over HTTP.

### What happens in each case

| Case | Result |
|---|---|
| Restart or GC, one tab, edits saved | Tab text == server text. No doubling. |
| Restart within 5 s of typing (server lost the edits) | No ack for them, so the tab's text wins. Edits restored. No notice: the server's text is the last save the tab saw. |
| Typing while disconnected | Kept; sent right after the next sync. |
| Two tabs (or two people) both typed within 5 s before a restart | Both restore. The first restore is applied; the second is refused, re-done on top of it, and applied. One copy of the text. Each tab normally holds the other's edits already, so nothing is lost; any part one tab never received is overwritten by the other's text, recorded in History, and that tab shows the notice. |
| Two people with accounts both typed; the Yjs save ran; later a restart or GC | Both edits kept. Before the review fixes, the second writer's HTTP autosave wrote its editor's text (without the other's edits) after the Yjs save, and the rebuilt doc then took that text. |
| Someone typed into the rebuilt doc before a late tab's restore | The late tab's text wins. The typing is recorded in History first, then the restore in its own entry; the late tab shows the notice. |
| A restore keeps being refused (others type faster than it gets there) | At most 3 refusals per socket, then a new socket after a growing delay; it gets in at the first gap of one round trip. |
| Laptop asleep, file edited on another device that keeps it open (the server's doc stays in memory) | Same lineage: the two merge, and the laptop's editor is remounted with the merged text. |
| Laptop asleep > 60 s, file edited on another device meanwhile, laptop had no unsaved edits | Server's text wins; the laptop's editor is remounted with it. |
| Same, but the lid closed within 5 s of typing (the `saved` ack never reached the laptop) | The save still happened, and the server returns the laptop's saved seq in the next `sync`. The server's text wins, as above. |
| Same, but the server also restarted before the laptop returned | The record of saved seqs is lost, so the laptop's edits look unsaved: next row. |
| Laptop had unsaved edits and the file changed elsewhere | Real conflict with no shared history: the laptop's text wins. The text it overwrote is recorded in History ("Offline edits restored over newer text", also for an anonymous write link), and the laptop shows the notice. |
| File deleted or renamed elsewhere while the tab was away | The tab keeps its text and the file is recreated, as before this fix. |
| Read-only viewer after a restart | Takes the server's text; editor refreshed. Sends nothing. |
| Tab with the old JavaScript at the deploy | Closed with 1008; stays offline until reloaded. Owners' HTTP saves keep working; a share-link writer's later edits are not synced until reload (see follow-up 10). |
| Server rolled back to one that sends no lineage | Never merged after the first sync, so no doubling. Its `saved` is ignored (no lineage to match), so every reconnect after an edit restores; the texts match, so nothing changes. |

### Trade-offs accepted

- In the conflict row above, one side's text is replaced, though it is kept in History and the restoring tab is told. A three-way merge needs a common base the client cannot reconstruct once the server's history is gone; (b) is the way to remove that row. The same goes for the row where the server restarted after a lost ack: without stored history, a lost ack looks exactly like a lost save.
- A tab that loses its connection for good after its first sync keeps its edits only in memory: it no longer falls back to HTTP (one writer). Closing it loses them, as closing it with the server unreachable always did.
- When the editor is remounted, the cursor, scroll position and undo history reset. It only happens on a reconnect, when the file changed elsewhere.
- Multi-user editing stays as limited as before (fact 1): this fix does not make remote edits appear in the editor.

## Tests

`apps/server/test/ws-reconnect.test.ts` drives the real web client module against the real websocket server. A restart is simulated by dropping every socket and in-memory doc and loading the server's modules afresh; GC uses shortened timers. Before the fix, the restart and GC cases failed with doubled text on both the client and disk.

The review fixes added, in the same file: two writers with two accounts and the HTTP autosave run as `EditorLayout` decides, then a restart and a GC; `collaborationSaves` across first sync, drops, 1013, 1008, 1009 and destroy; `whenSaved`, `flushCollaboration` and the flush on destroy; `onRestoredOver` when the disk changed while the tab was away with unsaved edits, and not after a restart within 5 s of typing (with and without an earlier save); a restore contending with another socket typing every 20 ms; the 4001 close after 3 refusals; the 4000 close of an unanswered restore; and a server whose messages carry no lineage (stripped in the test's socket shim). Server-only rules (history entries, `replaced`, the 1013 limits, acknowledgements) are tested with raw sockets in `apps/server/test/ws-review.test.ts`.

## Follow-ups (not in this fix)

1. **Bind CodeMirror to Yjs** (`y-codemirror.next` is already a dependency, unused). Remote edits never reach the visible editor today, and a keystroke after a remote edit is applied at the wrong position. The HTTP save is already off while a collaboration saves the file; the binding would let it go entirely.
2. **Then persist the Yjs state (option b)**, so restarts keep CRDT history and the conflict row above disappears.
3. **External writes don't reach an open Yjs doc.** GitHub pull, file reset and history restore write the file on disk, but the server's in-memory doc and the open tabs keep the old text; the next Yjs save can write the old text back.
4. **No graceful shutdown.** SIGTERM exits without saving dirty docs (up to 5 s of edits). Clients now restore them on reconnect, but a tab closed during the deploy loses them.
5. **Show the 1008 reason.** A refused socket (including "This page is out of date") only shows as offline. Show the reason, as the 1009 notice does, so the next protocol bump tells old tabs to reload.

From the review of this fix (items M6 to M10, left as they are):

6. **A deleted or renamed file comes back without a keystroke.** After a restart, every signed-in tab that still has the old path open restores its text, because the sync says `missing`. Before the fix this needed a keystroke. A rename leaves two files.
7. **Other tabs' editors are not refreshed when a restore replaces text.** The server forwards a restore to the other sockets as a plain `update`, and only a `sync` calls `onReplaced`, so their editor and Y.Text differ and their next keystroke lands at the wrong offset (the unbound-editor problem of follow-up 1, now also triggered by restores). Also not handled: a first sync whose text differs from the editor's HTTP-loaded text (`initialContent` is unused), and typing before the first sync, which lands in the empty doc at a place that depends on client ids.
8. **Nothing retries after a failed save (1011).** The client reconnects and resends, but a resend that changes nothing fires no update event, so no save is scheduled; the doc stays dirty until the next edit or the GC. Nothing is lost (the tab still counts the edits as unsaved).
9. **Anonymous sessions share one namespace.** Every user without an account is keyed `anon:<session>`. Another anonymous writer who learned a tab's 128-bit session id could mark its edits as saved. The id is not broadcast, so the risk is low.
10. **Old share-link tabs stop silently at the deploy.** A share-link writer's tab running the JavaScript from before this fix gets 1008, shows only "Offline", and has no HTTP save, so anything typed after the deploy is lost at reload. The old client cannot be changed. **Needs a release note at the deploy**: ask share-link writers to reload open tabs.
