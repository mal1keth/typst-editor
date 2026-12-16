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

1. **CodeMirror is not bound to Yjs.** `EditorPanel` creates its view once from `initialContent`. Remote updates change the Y.Doc, `contentRef` (the preview) and the store, never the visible editor. Local keystrokes are copied into the Y.Text by position (`applyLocalChange`). So the editor and the Y.Text must hold the same text, or the next keystroke lands in the wrong place. Fixed on 16 Dec by binding the editor (see `docs/editor-yjs-binding-2026-12-16.md`).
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
7. **Bounded full syncs.** A refused restore costs the server a whole sync in reply to a few bytes. A socket with more than 5 restores in 10 s (see item 10) is closed with **1013** ("Try again later") instead of getting another sync, and so is any socket with more than 8 MiB of unsent data when a sync is due. The client reconnects after a 1013, with backoff.
8. **Unreadable and incomplete updates are refused.** An `update` that cannot be read, or that refers to changes the server does not have (missing dependencies), is not kept: the server drops the pending parts, so the document stays clean, even when Yjs throws part-way, and closes the socket with 1008 ("Update could not be read" or "Update refers to changes the server does not have"). It records no seq, sends no acknowledgement, no `restored` and no History entry. Part of the update that did integrate is still relayed. Without this, one such update would block every save acknowledgement and make every restore fail.
9. **The server relays what integrated.** Other sockets get the update the document actually applied, not the client's message, which is the client's whole state on every keystroke. If nothing integrated, nothing is relayed. A recipient with more than 8 MiB waiting to be sent is closed with 1013.
10. **The restore budget counts every restore.** Accepted restores count as well as refused ones, since each accepted one writes History entries. More than 5 restores on one socket in 10 s close it with 1013 ("Too many restores; reconnect"). An honest tab sends at most 4 per socket, so it never reaches the limit.
11. **Restore labelling.** A restore is labelled "Offline edits restored over newer text" and put in its own History group only when `replaced` is true, that is, when it replaced text the tab had not seen. Otherwise it is recorded as an ordinary edit by the restorer, with no label and no group of its own. This is the common case after a restart.
12. **A push writes unsaved documents first.** `flushProjectDocs(projectId)` saves every unsaved in-memory document of the project. The GitHub push route calls it before it reads any file, so edits made less than 5 s before the push, by this user or another, are in the push.
13. **Awareness has the same limits as updates.** Awareness messages from read-only sockets are ignored. Relayed ones obey the same send-buffer cap as updates: a recipient with more than 8 MiB waiting to be sent is closed with 1013.

**Client** (`apps/web/src/lib/collaboration/yjs-setup.ts`):

1. Remembers whether it has synced, and the lineage of its last sync. Counts local changes (`localSeq`) and the highest seq the server confirmed saved (`confirmedSeq`, from `saved` and from `sync`'s `savedSeq`). Edits the server has not confirmed exist exactly when `localSeq > confirmedSeq`; this counts deletions too, which state vectors would miss. Whether they count as unsaved is a separate question (item 6).
2. Sends nothing on a socket until that socket's sync has arrived. (Otherwise a keystroke between `open` and `sync` would send the old doc's full state into a new server doc and double it there.)
3. On `sync`:
   - **The first sync**, or the **same lineage** (a short drop, the server doc was still in memory), with no restore pending: merge as before, then send whatever the server lacks if there are unsaved local edits. Offline edits now reach the server at once, not on the next keystroke. If the merge changed the text (another device edited meanwhile), the editor is remounted with the merged text. Nothing is lost: the merged doc contains the tab's own edits. "Same lineage" needs a lineage: after the first sync, a sync without one (a server rolled back to before this fix) is never merged.
   - **New lineage** (restart or GC), or a restore pending: never merge. Build a fresh `Y.Doc` from the server's state, then:
     - with unsaved local edits, or when the file is `missing` and the tab has text: make the fresh doc's text equal to this tab's text (one minimal replace: common prefix and suffix kept) and send it as a based restore. **This tab's text wins** (a `console.warn` says so when the texts differed). A missing file is recreated, as it was before this fix, rather than the editor going blank.
       - The restore carries `ref`, the `diskHash` this tab last knew. It is taken from the first sync, from a merged sync, from a rebuild where the server's text won, and from `saved` (current lineage, no restore pending); a rebuild that leads to a restore keeps the old one, since that is what the restore is judged against.
       - Until `restored` arrives, the tab sends nothing else and holds incoming updates. On `restored` it applies them (only deletions can arrive before an accepted restore, since an insert would have changed the state vector). On a fresh `sync` it drops them, because the sync includes them, and rebuilds again from it.
       - `restored` with `replaced: true` calls `onRestoredOver`. The editor then shows a warning under the toolbar: "Your offline changes replaced a newer version of this file. The newer version is kept in the project's History.", with Show History (where the History button is offered) and Dismiss. Nothing blocks, and there is no merge prompt.
       - A restore with no answer 5 s after it has been sent is given up (the timer starts once the socket has sent the data, not when the restore is queued, so a large restore on a slow connection is not cut off. If the buffer never empties, as on a half-open connection, the timer starts after 60 s at most): the tab closes the socket (4000) and restores again on the next one. After 3 refusals in a row on one socket it closes it (4001) instead of restoring again, and tries on a new socket after the backoff. An honest tab therefore never reaches the server's limit of 5.
       - A read-only tab (`readOnly` in `sync`) never restores.
     - otherwise: **the server's text wins**. The tab's Y.Text takes the server's text, and the editor is remounted with it (`onReplaced`), cancelling any pending HTTP save, so the editor and the Y.Text agree again. Keystrokes between that moment and the remount are ignored.
4. On `saved` with the current lineage: `confirmedSeq = max(confirmedSeq, seq)` if it has a `seq`, and the tab's disk ref becomes its `diskHash` unless a restore awaits its answer.
5. **Reconnects back off.** Any close but 1008 and 1009 reconnects (1011, 1013 and the client's own 4000/4001 included), after `min(30 s, 2 s × 2^n)` with ±20 % jitter, where n counts the closes since the tab was last healthy: a sync handled with nothing to restore, or a restore accepted. 1008 and 1009 stop the collaboration for good.
6. **Leaving a file keeps unsaved edits.** When the user switches file, goes Back or closes the project, the editor calls `releaseCollaboration` instead of `destroy()`. "Unsaved" means the server might not have the edits: `hasUnsavedChanges` is true when the tab can write, `localSeq > confirmedSeq`, and the edits are not already on their way. Edits already sent on a healthy synced socket (open, no restore pending, nothing left in the send buffer) are the server's to save, so they do not count. With no unsaved edits `releaseCollaboration` destroys the collaboration as before. With unsaved edits it detaches the editor's callbacks and keeps the collaboration reconnecting in the background. It ends only once nothing is unsaved, checked every 5 s; one saved confirmation alone does not end it, since newer edits may be in flight. Reopening the file meanwhile reuses that collaboration and shows its text. There is no time limit.
7. **The browser asks before the page goes.** While any collaboration, attached or released, has unsaved edits (`anyUnsavedChanges`), closing or reloading the page brings up the browser's confirmation. Reloading right after typing online does not, since the server already has those edits.
8. **Deleting a file and logging out discard collaborations.** `discardCollaborations` destroys every live collaboration that matches, attached or in the background. Deleting a file calls it for that file (or every file under a deleted folder) once the delete has succeeded, so a deleted file is not recreated by a background reconnect. Logging out calls it for all of them, first, so nothing stays connected as a signed-out user.
9. **Share-link writers' restore notice.** A share-link writer cannot open History, so the notice has no Show History button. It reads "Your offline changes replaced a newer version of this file. The project's owner can find the newer version in History."

### One writer while collaborating

From a collaboration's first sync until it stops for good (closed with 1008 or 1009, or destroyed), the Yjs save is the only writer of that file from that tab. `collaborationSaves(collab)` in `yjs-setup.ts` says whether that holds.

- The editor's 1.5 s autosave still updates the store, but saves over HTTP only if `collaborationSaves` is false when its timer fires. The same check applies when a pending save is flushed (file switch, History).
- A transient drop does not hand writing back to HTTP. The editor is not bound to the Y.Text, so its text lacks other writers' edits, and writing it would drop them; this tab's own edits are restored when it reconnects.
- A GitHub push must read up-to-date files. While the collaboration saves the file, the push skips the HTTP save and waits (`whenProjectSaved`, up to 10 s) for the server to acknowledge every change of every collaboration of the project, background ones included; if that fails, the push stops with "Your latest edits are not saved yet, so nothing was pushed. Try again in a moment." in the GitHub panel.
- `destroy()` sends a change still in the 50 ms send debounce before it closes the socket, so a file switch right after a keystroke no longer drops it.

HTTP saving stays as before where the collaboration does not write: templates (no socket), read-only tabs and share links (never saved over HTTP), before the first sync or when the socket never syncs (refused, or no connection), and after a 1008 or 1009 close. A signed-in user's document over the 8 MiB websocket frame limit (1009) therefore keeps saving over HTTP.

`tp:http-save` no longer fires for tabs whose collaboration saves the file, so the benchmark's HTTP-save column is empty for collaborating runs.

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
| Socket down; user types, then switches file or goes Back | Kept in a background collaboration; saved when the server is back. Reopening the file meanwhile shows the typed text. |
| User types online, then switches file or reloads at once | Nothing to keep: the server already has the edits and saves them; no prompt. |
| Socket down with unsaved edits; user reloads or closes the tab | The browser asks first. |
| A client sends an update that cannot be read, or that refers to changes the server never got | Its socket is closed with 1008; nothing of it that could not integrate is kept or relayed; saves and restores go on. |
| Server rolled back to one that sends no lineage | Never merged after the first sync, so no doubling. Its `saved` is ignored (no lineage to match), so every reconnect after an edit restores; the texts match, so nothing changes. |

### Trade-offs accepted

- In the conflict row above, one side's text is replaced, though it is kept in History and the restoring tab is told. A three-way merge needs a common base the client cannot reconstruct once the server's history is gone; (b) is the way to remove that row. The same goes for the row where the server restarted after a lost ack: without stored history, a lost ack looks exactly like a lost save.
- A tab that loses its connection for good after its first sync keeps its edits only in memory: it no longer falls back to HTTP (one writer). Closing it loses them, as closing it with the server unreachable always did.
- When the editor is remounted, the cursor, scroll position and undo history reset. It only happens on a reconnect, when the file changed elsewhere.
- Multi-user editing stays as limited as before (fact 1): this fix does not make remote edits appear in the editor.

## Wire format v3 (Phase C, 16-17 Dec)

Phase C changed how the Yjs bytes travel. The rules above still hold; this section says what is true now. The code is the reference: `apps/server/src/ws/wire.ts` and `apps/web/src/lib/collaboration/wire.ts` (the two codecs), `apps/server/src/ws/yjs-route.ts`, `yjs-server.ts`, and `yjs-setup.ts`. `apps/server/test/ws-frames.ts` is a third, independent codec written from this description, used by the tests.

### Connect URL

`/ws/yjs/:projectId/:filePath?v=3&session=<id>[&shareToken=<t>][&lineage=<l>&sv=<base64url>]`

- `v` must be `3`. The route checks it before authorization. Any other value, including the old `2`, is closed with 1008 and the reason "This page is out of date. Reload it to keep editing.". A page running the old client does not reconnect.
- `session` is the tab's session id, as before. `shareToken` is for share-link sessions.
- `lineage` and `sv` ask for a state-vector sync (below). They are sent together or not at all. The server ignores both if one is missing, if `lineage` is not 1 to 64 characters of `A-Za-z0-9_-`, or if `sv` is longer than 4,096 characters or not base64url. The client leaves them out when its state vector would be longer than 4,096 characters.

### Binary frames

Every Yjs byte travels in a binary frame. A frame is one tag byte, then sections. Each section is a length (u32, big-endian) and that many bytes. There are no other bytes. A header is a UTF-8 JSON object.

| Tag | Name | Direction | Sections |
| --- | --- | --- | --- |
| 1 | sync | server to client | header, update, stateVector |
| 2 | update | client to server | header, update, and for a restore also base |
| 2 | update | server to client (relay) | header (always `{}`), update |

- The sync header is `{lineage, full, diskHash?, savedSeq?, missing?, readOnly?}`. `full` is `true` when `update` is the whole document and `false` when it is a diff against the `sv` from the URL. `missing` and `readOnly` are left out when false. `stateVector` is `Y.encodeStateVector` of the server's document at that moment. The client uses it as the `base` of a restore.
- The client's update header is `{seq, ref?}`. `seq` is the tab's local change count after the changes in `update`. `ref` is the restore's disk hash, and is sent only with `base`. A third section, `base`, makes the frame a restore.
- A relay carries what integrated of another socket's update, as before. It is never sent to a socket before that socket's own sync.
- `saved`, `restored`, `presence` and `awareness` are unchanged JSON text frames. The client sets `binaryType = "arraybuffer"`. The server accepts a Buffer, an ArrayBuffer or an array of Buffers.
- A keystroke is about 50 bytes. The 8 MiB limit holds about 3.6 times more document than the JSON form did.

### Incremental sends

- Updates from the server (a sync merge, a relay, held updates, a rebuild from the server's state) are applied with the origin `REMOTE_ORIGIN`. Our own writes use `LOCAL_ORIGIN`, but sending does not depend on it.
- Every doc the collaboration holds (the first one and each rebuilt one) listens for `update`. The send rule: every local transaction is queued, counted and sent, whatever its origin. The exceptions are `RESTORE_ORIGIN`, the origin of the rebuild's own text replacement, which goes out only inside its base-checked restore, and any write tagged `REMOTE_ORIGIN`, local or not. The exceptions are `RESTORE_ORIGIN` and any write tagged `REMOTE_ORIGIN`, local or not. Nothing `Y.applyUpdate` integrates is sent. Updates after destroy are ignored too. This is a deny-list, not only `LOCAL`: `y-codemirror` writes with its own origin and `Y.UndoManager` applies undo and redo with itself as origin, and an allow-list would never send them.
- `applyLocalChange` only writes; the count and the send come from the doc's `update` event.
- The 50 ms debounce sends `Y.mergeUpdates(queue)` as one frame with the current `seq`, then empties the queue. An empty queue sends nothing.
- Queue invariant: the queue holds every local change made since the latest of (a handled sync, a send). The sync handler runs in this order: merge or rebuild; mark synced, set the lineage and the synced socket; run the sync listeners (`textSource(state).onSync`); clear the queue, because the diff or restore that follows covers those changes, including the listeners' writes; then decide on a restore and send. While the handler runs, no other send goes out.
- The client sends nothing before its first sync, and nothing while a restore waits for `restored`. Edits made in that time stay in the queue and go out after `restored` arrives.

### State-vector sync

- The client puts `lineage` and `sv` in the URL only when it would merge the answer: it has synced before, it knows the lineage, no restore is pending, and the `sv` fits. After a 4002 close it leaves them out once.
- The server answers the socket's first sync with a diff (`full: false`) only when the lineage matches its document and `sv` decodes. Otherwise the sync is full. The sync that follows a refused restore is always full.
- A client that gets `full: false` in a case where it must rebuild (a restore is pending, or the lineage differs from its own) closes with 4002 "need full sync" and reconnects without `sv`. It then gets a full sync. A sync the tab cannot handle (for example a malformed state vector) closes the socket with 4002 the same way, and the tab reconnects for a full sync.

### Refusals

A writer's binary frame is either applied or the socket is closed with 1008. Nothing is ignored silently, because ignoring one update and acknowledging the next one's `seq` would mark the first as saved when the server never had it.

- "Update could not be read": a frame with a wrong layout or tag, a section count other than 2 or 3, a header that is not a JSON object, a `seq` that is not a non-negative integer, a `base` that is not a state vector, an update that Yjs cannot apply, or a text frame of type `update`.
- "Update refers to changes the server does not have": the update leaves part of itself waiting for dependencies. What did integrate is still relayed first.
- "Update contains another tab's changes": a struct (item or GC) under a Yjs clientID that another session owns, or that the document already has but no session owns (the server's own, which built the doc from disk). A tab claims a clientID the document has not seen, but the claim is recorded only after the apply, and only if the doc's state vector then has an entry for it. A session owns at most 8 clientIDs per doc; a 9th claim is refused with this same reason. Ownership is keyed by the socket's session id alone, not user plus session, so a share-link tab whose login changed between reconnects keeps its clientIDs. Delete sets may name any client. Owners live with the in-memory doc. Checked before anything is applied: no seq, no ack, no relay.
- "Update changes something other than the file's text": any item whose content is not a string or a deletion (format, embed, type, any, JSON, binary, doc), that has a map key, or whose parent is not the `content` root (another root, or a parent given by ID: a nested type). Restores go through every check.
- "Update could not be read" also covers the structural limits, checked before applying: a Skip struct (the web client never sends one), a struct whose `clock + length` passes 2^31, more than 4 distinct struct clients in one update, GC lengths summing past 8,388,608, delete-set ranges that overlap or are out of order within a client, or a range ending past 2^31. The number of delete-set ranges is not capped: a reconnecting tab's diff carries the whole document's delete set, so a cap refused honest tabs on documents with many deletions. Any single validation and apply over 1,000 ms is logged with the session, project and file.
- Safety net: the validator is the only gate, so after every apply (and on the threw or incomplete path) the server compares the doc's root keys with those from before. If a key other than `content` appeared, it logs an error with the session, saves the text (only text is saved), closes every socket of that doc with 1013 "Document reset; reconnect" and drops the in-memory doc. Tabs reconnect to a clean rebuild with a new lineage. It never applies an update and then closes only the sender.
- Read-only sockets: every frame is ignored, whatever it holds, and nothing is acknowledged.
- A restore whose `base` is a valid state vector that is not the server's current one is refused as before: the socket gets a full sync, not a close.
- Other limits are unchanged: 8 MiB per message (`maxPayload`, a second check in the handler, and 1009), the send-buffer limit and the restore limits (1013), the guest caps (1009), 1011 for a failed save.

### What each PR #4 rule became

| PR #4 rule | In v3 |
| --- | --- |
| Lineage in `sync`, merge only on a matching lineage | Same. The lineage is also sent in the URL to ask for a diff. |
| `session` in the URL, per-user key | Same. |
| `seq` on every `update`, `saved` acknowledgements, `savedSeq` in `sync` | Same. `seq` is in the update frame's header. |
| Every sync is the whole document | Only a first sync that asked with a matching lineage is a diff; the rest are full. |
| Update sends the whole state | Sends only the merged local queue. |
| Restore with `base`, `ref`, `restored` | Same fields, in the frame. `base` is the `stateVector` section of the last sync. |
| Edits during a restore are held back | Same, as queue entries instead of a full state. |
| Malformed or unreadable messages were ignored | The socket is closed with 1008 (writers only). |
| Missing dependencies refused with 1008 | Same. |
| 8 MiB, 1009, 1013, 1011, 1008 | Same. |
| 4000 (restore unanswered), 4001 (refused 3 times) | Same. 4002 is new. |
| `saved`, `restored`, `presence`, `awareness` | Unchanged text frames. |

One thing in the code differs from the Phase C plan: the plan listed "extra bytes" as an unreadable frame. A frame has no extra bytes by construction (the layout is sections to the end), so a bad section length shows up as a bad layout. The code is what this section describes.

## Tests

`apps/server/test/ws-reconnect.test.ts` drives the real web client module against the real websocket server. A restart is simulated by dropping every socket and in-memory doc and loading the server's modules afresh; GC uses shortened timers. Before the fix, the restart and GC cases failed with doubled text on both the client and disk.

The review fixes added, in the same file: two writers with two accounts and the HTTP autosave run as `EditorLayout` decides, then a restart and a GC; `collaborationSaves` across first sync, drops, 1013, 1008, 1009 and destroy; `whenSaved`, `flushCollaboration` and the flush on destroy; `onRestoredOver` when the disk changed while the tab was away with unsaved edits, and not after a restart within 5 s of typing (with and without an earlier save); a restore contending with another socket typing every 20 ms; the 4001 close after 3 refusals; the 4000 close of an unanswered restore; and a server whose messages carry no lineage (stripped in the test's socket shim). Server-only rules (history entries, `replaced`, the 1013 limits, acknowledgements) are tested with raw sockets in `apps/server/test/ws-review.test.ts`.

## Follow-ups (not in this fix)

1. **Done by PR #7 (16 Dec):** see `docs/editor-yjs-binding-2026-12-16.md`. **Bind CodeMirror to Yjs** (`y-codemirror.next` is already a dependency, unused). Remote edits never reach the visible editor today, and a keystroke after a remote edit is applied at the wrong position. The HTTP save is already off while a collaboration saves the file; the binding would let it go entirely.
2. **Then persist the Yjs state (option b)**, so restarts keep CRDT history and the conflict row above disappears.
3. **External writes don't reach an open Yjs doc.** GitHub pull, file reset and history restore write the file on disk, but the server's in-memory doc and the open tabs keep the old text; the next Yjs save can write the old text back.
4. **No graceful shutdown.** SIGTERM exits without saving dirty docs (up to 5 s of edits). Clients now restore them on reconnect, but a tab closed during the deploy loses them.
5. **Show the 1008 reason.** A refused socket (including "This page is out of date") only shows as offline. Show the reason, as the 1009 notice does, so the next protocol bump tells old tabs to reload.

From the review of this fix (items M6 to M10, left as they are):

6. **A deleted or renamed file comes back without a keystroke.** After a restart, every signed-in tab that still has the old path open restores its text, because the sync says `missing`. Before the fix this needed a keystroke. A rename leaves two files.
7. **Other tabs' editors are not refreshed when a restore replaces text.** The server forwards a restore to the other sockets as a plain `update`, and only a `sync` calls `onReplaced`, so their editor and Y.Text differ and their next keystroke lands at the wrong offset (the unbound-editor problem of follow-up 1, now also triggered by restores). The binding (16 Dec, `docs/editor-yjs-binding-2026-12-16.md`) fixes the editor part: other tabs now apply a restore live, the first sync's text replaces the HTTP-loaded text, and typing before the first sync is rebased onto it.
8. **Nothing retries after a failed save (1011).** The client reconnects and resends, but a resend that changes nothing fires no update event, so no save is scheduled; the doc stays dirty until the next edit or the GC. Nothing is lost (the tab still counts the edits as unsaved).
9. **Anonymous sessions share one namespace.** Every user without an account is keyed `anon:<session>`. Another anonymous writer who learned a tab's 128-bit session id could mark its edits as saved. The id is not broadcast, so the risk is low.
10. **Old share-link tabs stop silently at the deploy.** A share-link writer's tab running the JavaScript from before this fix gets 1008, shows only "Offline", and has no HTTP save, so anything typed after the deploy is lost at reload. The old client cannot be changed. **Needs a release note at the deploy**: ask share-link writers to reload open tabs. After a rollback to a server older than this fix, tabs running the new client restore their text on every reconnect (the old server never answers `restored`), re-applying it over others' edits each time, and their GitHub push fails. Ask users to reload after a rollback.

From the second review:

11. **Revert a restore from History.** History keeps the replaced text as a diff with 3 lines of context and no revert action, so getting it back means copying the removed lines by hand. Add a "Revert this restore" action.
12. **Co-writers are not told when a restore replaces their text,** and their editor is not refreshed (item 7): their next keystrokes land at stale offsets. Binding the editor (item 1) fixes the editor part: co-writers' editors now refresh (16 Dec). The notice part is not fixed. The two-writer test types the second writer's edit at the Y.Text offset, not at that writer's editor offset, so it does not exercise this.
13. **Connection-level limits.** There is no rate limit on new connections, and a socket's first sync is sent without a buffer check.
14. **The restore budget is per socket.** A client that reconnects gets a new one. Folding one session's restores within 5 minutes into one History group would bound History per session.
15. **A released collaboration with unsaved edits retries with no time limit** while the page stays open. Leaving the page is guarded only by the browser's prompt.

From the third review:

16. **A background collaboration after a failed save (1011) never finishes.** The server schedules no save for a resend that changes nothing (item 8), so the tab keeps retrying and the browser keeps asking before unload until the next edit or the document is dropped.
17. **A background collaboration that hits the guest cap (1009) is dropped silently,** with its edits: they could not be saved anyway, but nothing says so.
18. **A share-link writer who leaves the file before the first sync loses that typing.** There is no HTTP save for share links. With the editor binding (16 Dec) the binding rebases the typing onto the first sync's text, so it is kept if the writer stays on the file until the sync (see item 7).
19. **History diffs have no cost limit.** Recording a diff between two very different large texts (two 10k-line files) blocks the server for about a minute; every save and every accepted restore records one. Bound it with the diff library's timeout and store a whole-file diff when it gives up.

From the Phase C cold read (all of them older than Phase C, not fixed; item 20 is cured by the binding, PR #7):

20. **Typing before the first sync lands at wrong offsets** (see items 7 and 18); the place it landed depended on client ids. Done by PR #7: the editor binding (item 1) rebases it onto the first sync's text.
21. **Awareness relay is unlimited.** Any writer can send awareness messages at any rate and size up to 8 MiB, and the server relays each one to every other socket. Writers' frames are relayed with no size or rate limit beyond the 8 MiB message limit.
22. **`appliedSeqs` grows for updates that change nothing from fresh sessions.** Each new session id adds an entry, even for a no-op update, until the document is dropped. This holds for any update that changes nothing, not only fresh sessions.

From the security reviews, also left as they are:

23. **Refusal reasons are shared.** The 9th-claim refusal reuses "Update contains another tab's changes", and every structural limit reuses "Update could not be read", so a tab cannot tell a limit from a bug. Ownership does not survive the 1013 reset: tabs reconnect with new clientIDs and claim again, so the claim cap counts per in-memory doc, not per session over time.

From the third security review, still open:

24. **An authenticated writer can still make the server do disproportionate work.** A per-writer CPU budget and per-document struct and client caps were tried and rolled back: they throttled honest typists. Measured: a keystroke's apply cost grows with the doc's struct count (0.02 ms at 400 structs, 58 ms at 537k); a split-heavy delete set on a fragmented doc costs 2k ranges 3.1 s and 20k ranges 37 s on ~800k structs; splitting into 1-character structs amplifies memory about 100x. Direction: compaction (persist and reset past ~100k structs), a split-cost pre-check, budgets per project rather than per share token, and no backoff reset after a 1013. The exposure is the same as before Phase C.

25. **Deleting a file that has unsaved collaborative edits can bring it back.** The delete route removes the file but not the server's in-memory document. A pending save or the GC's final save writes it again, and destroying the tab's collaboration first flushes a keystroke still in the 50 ms debounce. Fix direction: the delete (and rename) route drops the document and its pending save, and the client discards without flushing when the file is being deleted. Pre-existing (PR #4), not changed by Phase C.
