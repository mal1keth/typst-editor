# Plan: fix the big-document bottlenecks (2026-12-06)

Source: the benchmark report `docs/perf-report-2026-12-05.md` on branch `test/perf-benchmark-c1bd55` (commit d6ba6fc). The branch also has the opt-in perf marks (`?perf=1`) and `pnpm bench`. The numbers below come from that report, measured on an M1 Pro with a warm cache.

## Goal and targets

Make documents up to about 100 pages feel instant, keep scrolling smooth well past 300 pages, and keep collaboration working on big documents. All of this stays in the browser. Whether to compile on the server is decided only after a rerun.

| measure | today | target |
|---|---:|---:|
| keystroke → preview, ~10 pages (templates), p50 | 362 ms | ≤ 120 ms |
| keystroke → preview, 100 pages, p50 | 525 ms | ≤ 300 ms |
| keystroke → preview, 1,028 pages, p50 | 3,946 ms | ≤ 3,000 ms |
| template, first page on load (warm) | 594–639 ms | ≤ 350 ms |
| scroll, 300 pages: blank share / frame p95 | 82 % / 150 ms | ≤ 5 % / ≤ 50 ms |
| scroll, 1,000 pages: blank share | 99 % | ≤ 20 % |
| Yjs bytes per keystroke, 1,028 pages | 13.2 MB | < 10 KB |
| collaboration above ~600 pages | socket closes (1009) | keeps working |

## What the code does today

- **Preview.** `apps/web/src/components/Preview/PreviewPanel.tsx`, around lines 118–179, draws activePage ±1. It calls `renderer.renderCanvas({ artifactContent, ... })` once per page, and each call decodes the whole compiled artifact. Pages that leave the window are cleared (`div.innerHTML = ""`).
- **Compile loop.** `apps/web/src/hooks/useTypstCompiler.ts`, around lines 195–275:
  - a 250 ms debounce;
  - a compile mutex;
  - a "typing wait" loop (`typingUntilRef`, polled every 50 ms);
  - a second full decode (`runWithSession` + `retrievePagesInfo`) just to get the page sizes.

  The worker posts the whole vector artifact back after every compile: 9 MB at 100 pages, 89 MB at 1,028.
- **Worker.** `apps/web/src/workers/typst-compiler.worker.ts` loads the compiler and renderer WASM from jsDelivr (line 17); fonts come from `/fonts/typst`. The 60 s compile timeout in `sendToWorker` includes the first WASM download.
- **Collaboration.** `apps/web/src/lib/collaboration/yjs-setup.ts`, `applyLocalChange`, sends `Y.encodeStateAsUpdate(doc)`, the whole document state, as a JSON array of numbers, 50 ms after each keystroke.
- **typst.ts 0.7.0-rc2 already has the pieces for a better pipeline:**
  - long-lived `RenderSession`s;
  - `retrievePagesInfoFromSession`;
  - `renderToCanvas` with a session;
  - `manipulateData(session, { action: 'reset' | 'merge', data })`;
  - the compiler's `withIncrementalServer` / `IncrementalServer`, which yields vector deltas;
  - an `OffscreenRenderCanvasOptions` canvas API.

  typst.ts's own preview works this way.

## Phases

### Phase A: one render session per document; drop the fixed waits (one PR)

**A1. One long-lived render session.**
- Create one `RenderSession` when an artifact arrives.
- Read the page sizes from it with `retrievePagesInfoFromSession`; the second decode goes.
- Draw every page with it.
- Free the previous session when it's replaced, and on unmount.

Measured: drawing 3 pages costs 28 ms from one session against 474 ms today at 1,028 pages. Estimated: −560 ms per edit at 1,028 pages and −30 ms at 100; scrolling stops getting slower as the document grows.

**A2. Adaptive debounce.**
- Compile the first time with no debounce.
- After that, set the delay from the last compile time, roughly `clamp(lastCompileMs × 0.5, 30, 250)` ms. Tune it with the bench.
- Remove the typing-wait loop, or keep it only when the last draw took over about 50 ms.

Keep the current "one compile per typing burst, no stale compiles" behaviour on big documents; the bench has a burst scenario that checks it. Estimated: −250 ms per edit at every size.

**A3. Start the worker and compiler early.** Start the worker and initialise the compiler WASM at app boot (or when the editor or template route mounts), in parallel with the project fetch, not after the first debounce. Estimated: −100–180 ms on load.

**Exit check:**
- `pnpm bench --quick`, plus `--only prose-10,prose-100,prose-300,tables-300 --scenarios load,edit,scroll`;
- page counts unchanged;
- a pixel compare of page 1 and the last page against a fresh full render (add it to the harness);
- zoom, page indicator and template pages still work.

### Phase B: incremental deltas, keeping pages, drawing ahead (one PR)

**B1. Vector deltas.**
- The worker compiles through `withIncrementalServer` and posts only the delta.
- The main thread merges it with `manipulateData(session, { action: 'merge' })`.
- It sends `reset` on mount, file switch, worker restart and any merge error. A failed merge falls back to a full artifact, so it can never leave the preview wrong.

This cuts the per-edit transfer and decode from megabytes to roughly the size of the change. It is also the format a server compiler would send later (see D4), so the browser side is built once.

**B2. Keep drawn pages and draw ahead.**
- Stop clearing pages as soon as they leave the window.
- Keep a capped cache of drawn canvases, about 24 pages or 200 MB at 2× scale.
- Draw ±2 pages ahead in idle time.
- Use an IntersectionObserver for what is on screen, instead of activePage ±1.

After an edit:
- redraw the visible pages first, then the rest lazily;
- redraw only changed pages if typst.ts exposes a per-page fingerprint;
- otherwise mark cached pages stale and redraw them on view.

**B3. Wheel listener.**
The report suggests making it passive. A trackpad pinch arrives as ctrl+wheel with no key pressed, so making the listener passive, or adding it only while Ctrl is held, would break pinch zoom on Chrome and Firefox. Most of the measured wheel delay is the main thread busy drawing, which A1 and B2 remove. So: re-measure after A1/B2. If the delay is still visible, look for a way to keep pinch zoom; otherwise drop this item.

**Exit check:** as for Phase A, plus a long edit session (50+ edits on prose-300 and include-300) with a pixel compare against a fresh render every 10 edits, so merge drift would show up.

### Phase C: binary, incremental Yjs (one PR, after the reconnect fix merges)

**Status:** implemented on branch `perf/phase-c` (PR pending), on top of the editor binding (PR #7). The reconnect fix (PR #4) has merged. The wire format as built is in `docs/reconnect-duplication-2026-12-04.md`, section "Wire format v3".

- Send each local update from `doc.on('update')` as a binary WebSocket frame, not the full state as JSON.
- The server applies the update and relays it as is.
- The first sync and reconnects use state vectors: send only what the other side lacks.

This has to build on the reconnect fix (branch `test/nervous-swanson-edef9d`, design in `docs/reconnect-duplication-2026-12-04.md`). That fix changes the same handshake in `yjs-setup.ts` and `yjs-server.ts`, and it isn't merged yet. Don't start Phase C until it has merged.

Keep:
- the 8 MiB message cap;
- the close codes (1008 refused, 1009 too large, 1011 save failed);
- the guest size caps;
- all WebSocket tests, updated for the new framing.

The Rust server (Phase R, paused) must port this protocol. See "Stable seam" below; `docs/phase-r-session-brief-2026-12-05.md` should point there.

### Phase D: decide after a full rerun

Run the full `pnpm bench` on a quiet, plugged-in Mac, then choose among:

- **D1.** Show the last compiled pages on reopen (IndexedDB, keyed by project and content hash), marked as stale until the fresh compile arrives. Today 91 % of the time to first page at 1,000 pages is compiling.
- **D2.** Draw in a worker with OffscreenCanvas, if typing or scrolling still stalls at 1,000 pages after A and B.
- **D3.** Self-host the compiler and renderer WASM with long cache headers, and leave the download out of the compile timeout. First visits are 2.8–5.4 s slower, about 2.6 s of it the jsDelivr download. This is also step one of the click-to-jump plan (`click-to-jump-research.md`), which needs our own build of the compiler WASM, so do it once for both.
- **D4.** Report the two WASM failures upstream: the tables-1000 `unreachable` trap and the include-1000 `parking_lot` panic. Also try whether a newer typst.ts fixes them. A Typst version change also moves the thumbnail CLI and the templates, so upgrade only as a whole.
- **D5.** A native compile service only for documents over ~500 pages. If chosen, put it in the Rust server (Phase R): it can embed Typst and send the same vector deltas as B1, so the browser renderer doesn't change.

## Stable seam (for the editor binding fix and Phase R)

Phase C changed the wire and split two big files. It kept the interface that the editor uses. The editor binding fix (follow-up 1 in the reconnect doc) has merged (PR #7), and Phase C builds on it. The binding and Phase R can rely on what follows.

### What the editor sees (as of the binding)

- `setupCollaboration(projectId, filePath, initialContent, onRemoteUpdate, onConnectionChange, onPresenceChange?, shareToken?, onTooLarge?, onReplaced?, onRestoredOver?)` in `apps/web/src/lib/collaboration/yjs-setup.ts`. It returns a `CollabState` (`doc`, `ytext`, `ws`, `connected`, `peerCount`, `destroy`). `doc` and `ytext` are replaced when the server's copy was rebuilt, so read them from the state each time.
- `applyLocalChange(state, changes)`: takes a CodeMirror `ChangeSet` and applies only the changed ranges to `state.ytext`, in one transaction. It tags the transaction `LOCAL_ORIGIN` internally. The signature and meaning did not change, but it only writes: the collaboration counts and sends from the doc's `update` event, not from `applyLocalChange`.
- The send rule: every local transaction is sent and counted, whatever its origin. The exceptions are `RESTORE_ORIGIN`, the origin of the rebuild's own text replacement, which goes out only inside its base-checked restore, and any write tagged `REMOTE_ORIGIN`, local or not. Nothing `Y.applyUpdate` integrates is sent. A sync the tab cannot handle (for example a malformed state vector) closes the socket with 4002, and the tab reconnects for a full sync. Server applies still pass `REMOTE_ORIGIN`, so that undo managers can tell them apart. `REMOTE_ORIGIN`, `LOCAL_ORIGIN` and `RESTORE_ORIGIN` are exported from `yjs-setup.ts`.
- `textSource(state)`: returns `text()` (the current Y.Text, which a rebuild replaces), `synced()` and `onSync(listener)`. Listeners run after the sync is merged or rebuilt and before the diff or restore is sent, so that message carries their writes. Other sends wait until the sync handler is done.
- The `ui.` callbacks, by name: `onRemoteUpdate(content)`, `onConnectionChange(connected, peerCount)`, `onPresenceChange(users)`, `onTooLarge(reason)`, `onReplaced(content)`, `onRestoredOver()`. They can be swapped while the collaboration runs (`detach` makes them no-ops, `attach` installs new ones).
- Background collaborations and restores are as in PR #4. A released collaboration with unsaved edits keeps running and retrying (`draining`) and can be taken back by the same file. A restore is sent when the server's document was rebuilt; edits made while it waits stay queued and go out after `restored`.
- The exports from `yjs-setup.ts` that other code imports (`collaborationSaves`, `flushCollaboration`, `whenSaved`, `hasUnsavedChanges`, `anyUnsavedChanges`, `whenProjectSaved`, `releaseCollaboration`, `discardCollaborations`, `textSource`, `CollabState`, `PresenceUser`) are re-exported from `registry.ts` and have the same behaviour.

### Module split

Client, `apps/web/src/lib/collaboration/`:

- `wire.ts`: the codec. `PROTOCOL_VERSION`, `decodeServerMessage`, `encodeUpdate`, `socketQuery` (the URL query, including `lineage` and `sv`), `frameSize`. It knows the frame layout and nothing about sockets.
- `registry.ts`: the module-level state and the functions over it. The `live` and `draining` sets, the `controls` map, the save waiters (`whenSaved` and its project-wide form), the unload guard, `register` and `release`.
- `text.ts`: `randomId` and `replaceText`.
- `yjs-setup.ts`: the connection itself. Socket, reconnects, sync handling, the send queue, restores, `applyLocalChange`.

Server, `apps/server/src/ws/`:

- `wire.ts`: the codec and the limits. `YJS_PROTOCOL_VERSION`, the message size limit, the close codes, `decodeClientMessage`, `encodeSync`, `encodeUpdate`, `encodeSaved`, `encodeRestored`, `encodePresence`, `encodeAwareness`. It imports nothing from `yjs-server.ts`.
- `yjs-route.ts`: the route. The version gate (1008 before authorization), authorization, parsing `session`, `lineage` and `sv`.
- `yjs-server.ts`: documents, sync, update handling, saving, history, GC.
- `presence.ts`: project-level presence (`joinPresence`, `leavePresence`).
- `saved-seqs.ts`: the saved seqs that outlive a dropped document (`recordSaved`, `savedSeqOf`, `clearSavedSeqs`).
- `open-file.ts`: opening a file for a socket: path checks, guest caps, the refusal reasons.

### For Phase R (the Rust server)

The Rust server must speak v3 exactly as specified in the section "Wire format v3 (Phase C, 16-17 Dec)" of `docs/reconnect-duplication-2026-12-04.md`. In particular:

- the connect URL and the refusal of any `v` other than `3` with 1008, before authorization;
- the binary frame layout (tag byte, then sections of a u32 big-endian length and bytes, no trailing bytes) and the three frame kinds in that section;
- the apply-or-close rules: a writer's frame is applied (and its `seq` recorded) or the socket is closed with 1008 and one of the two reasons. Never ignore a writer's frame. Read-only sockets are ignored;
- state-vector diffs only for a matching lineage, only for a socket's first sync, and only when `sv` decodes. Every other sync is full. The lineage is a property of the in-memory document and changes when it is rebuilt;
- the `saved` rules, saved seqs, restore rules and limits as in the reconnect doc.

`apps/server/test/ws-frames.ts` is the reference for frame encoding. It was written from the frame description without sharing code with the app, so a Rust implementation can be checked against it and against the server tests that use it (`ws-review.test.ts`, `ws-reconnect.test.ts`, and the others that drive raw sockets).

`docs/phase-r-session-brief-2026-12-05.md` is not in this branch. It should point to this section and to the v3 section of the reconnect doc.

## Risks

- **Session lifetime.** A leaked `RenderSession` is a WASM memory leak, and a 1,000-page document already peaks at 2.2–2.4 GB. Free old sessions and check memory in the bench.
- **Delta drift.** A merge bug shows stale text. The pixel compares and the always-safe reset path cover this.
- **Debounce too short.** On a slow laptop, compiles could pile up. Tie the delay to the measured compile time and keep the mutex.
- **Swap pressure.** This Mac swaps under load. Use `--quick` and `--only` while developing, and do the full run at the end.

## Order and PRs

1. Phase A: the biggest win, smallest risk.
2. Phase B.
3. D3, self-hosting the WASM. It's small and unblocks click-to-jump.
4. Phase C, once the reconnect fix is merged.
5. Full rerun, then a D decision with the owner.

Each PR comes with before/after numbers from the bench.
