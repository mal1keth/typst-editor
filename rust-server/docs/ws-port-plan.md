# WebSocket port plan (Phase R, wave B): `/ws/yjs` protocol v2 on the Rust server

Subplanner draft. PROPOSED items (§6) wait for DESIGN.md; every other choice is internal to the WS subtree and binds
its leaves. Short names: `ys`/`yr`/`au` = apps/server/src/ws/yjs-server.ts, yjs-route.ts, authorize.ts (identical to
origin/main eb408f6: `git diff origin/main HEAD -- apps/server/src/ws apps/web/src/lib/collaboration` is empty);
`cl` = apps/web/src/lib/collaboration/yjs-setup.ts; `HO` = `perf/phase-c:docs/phase-c-for-rust.md` (5508129);
`C-D0xx` = Phase C decisions (gallant-wing-28e422/.swarm/DESIGN.md); `D-0xx` = this run's .swarm/DESIGN.md.

## 0. Facts that shape the design
1. **v2 frames carry the whole state.** `cl:431-439` sends `Y.encodeStateAsUpdate(doc)` 50 ms after the last local
   change (`cl:443-449`); only the post-sync catch-up (`cl:733-735`) and restores are diffs. Unreduced, every frame
   costs O(document).
2. **The 8 MiB cap bounds honest v2 documents.** A whole-state frame over 8 MiB gets 1009 (`yr:91`, `ys:41-43`) and
   the client stops (`cl:850-855`): honest documents stay under 8 MiB of JSON (≈ 2.3 MB of update). Only crafted
   incremental frames grow a document past that. C3 (§3.6) measures the exact limit.
3. **Close codes.** v2 stops on 1008/1009 and reconnects on anything else (`cl:841-867`); it merges only on the same
   lineage (`cl:675-676`), else rebuilds and restores (`cl:579-612, 722-736`). So 1008 = stop, 1013 = back off, and a
   new lineage is the only way to get a compact restore (HO:24).
4. **yrs is deterministic.** Fixed hasher (`vendor/yrs/src/block_store.rs:282`), clients integrated in sorted order
   (`update.rs:887-888`): two documents built from the same bytes and fed the same updates have the same block layout,
   so the same apply cost. §2.5 relies on this.
5. **No single event loop in Rust.** A document's yrs work on its own thread delays only that document. What must be
   bounded is uncancellable CPU: a runaway `apply_update` stops only when its process is killed (D-046.3).

## 1. Protocol v2 (as Node implements it)
Format: ID | behaviour | Node | Rust (module: design; "=" = copy exactly) | parity file in `tests/parity/test/ws/`.

| ID | Behaviour | Node | Rust | Test |
|---|---|---|---|---|
| H1 | Route `GET /ws/yjs/:projectId/:filePath{.+}`; client sends `encodeURIComponent(path)` | yr:30-31, cl:619 | route.rs `/ws/yjs/{project_id}/{*rest}`; tail decoded once by `security::paths::decode_path_tail` (D-027); bad decode or unsafe path → upgrade then 1008 "Unauthorized"; non-upgrade GET → axum `WebSocketUpgrade` rejection, a 4xx (serving/static.test.ts:169-180) | connect |
| H2 | `?v=` other than "2" → upgrade, close 1008 "This page is out of date. Reload it to keep editing.", before auth, no message | yr:14-15, 39-45 | = (first check) | connect |
| H3 | Credentials: cookie `token`, else `?token=`; `?shareToken=` | yr:47-49 | = (no Authorization header, no last_seen touch) | connect |
| H4 | Auth: valid id, safe path, project exists; JWT user → owner or collaborator permission; share link active, same project, `expiresAt >= now`, `useCount < maxUses` → its permission; higher wins; none or a throw → 1008 "Unauthorized", zero messages | au:39-112, yr:51-65 | authorize.rs `authorize_ws` → `WsAuth{permission, user, identity}`; identity = `user:<userId>`, else `user:<link.created_by>` (HO:93-99) | connect |
| H5 | Message > 8 MiB → 1009 | yr:85-93, ys:41-43, 800-805 | `max_message_size` and `max_frame_size` 8 MiB; a capacity error on read → `Close(1009, "Message too big")` (D-034) | connect |
| H6 | `?session=` matching `^[A-Za-z0-9_-]{8,64}$` → seq key `<userId or "anon">:<sid>`; otherwise a random UUID per socket | ys:254-255, 727-735 | sessions.rs `session_keys` → (seq_key, owner_sid); owner_sid = sid or that UUID (PROPOSED D-050) | sessions |
| O1 | Open: stat. NotFound = missing. Missing + guest owner (a failed owner lookup counts as guest) → 1008 "File not found". Not a regular file → 1008 "Not a file", even if its document is still in memory. Any other error → 1008 "File cannot be opened" | ys:143-170, 618-633, 720-724 | Collab::open, before the registry is touched; only `io::ErrorKind::NotFound` is missing (D-034) | save |
| O2 | Build: read, `\r\n?`→`\n`, insert into Y.Text "content" if non-empty; lineage UUID; diskHash = SHA-1 base64url of the text (undefined if missing); ownerIsGuest cached; diskBehind = missing | ys:359-401, 98-100 | doc.rs on the actor thread: `Options{offset_kind: Utf16}`, client id = random u32 (Yjs range; yrs's default is 53-bit); eol = `persist::detect_eol(raw)` | save |
| O3 | A new socket cancels the GC timer | ys:403-407 | the actor cancels it on Attach | save |
| O4 | Order for the joining socket: sync, then presence | ys:792-797 | the actor queues sync before it answers Attach; presence join follows | connect |
| S1 | `sync{type,data,lineage,diskHash?,savedSeq?,missing?:true,readOnly?:true}`, sent at open and after a refused restore. More than 8 MiB queued → 1013 "Too much data waiting to be sent; reconnect" instead | ys:748-769, 792, 838 | doc.rs; `data` JSON cached per document version (HO:158); queued = bytes handed to the socket writer and not yet written | sessions |
| S2 | `update{type,data}` = what integrated, sent to the file's other open sockets. A recipient with > 8 MiB queued is closed 1013 instead; the sender is never checked | ys:772-790, 846-858, 904 | frames.rs: `TransactionMut::encode_update_v1()` of main's apply (transaction.rs:650) | protocol |
| S3 | `saved{type,lineage,diskHash,seq?}` to every open socket after a save, seq = that socket's applied seq; also sent at once for an update that changed nothing while clean | ys:311-313, 473-492, 891-902 | doc.rs | sessions |
| S4 | `restored{type,replaced}`, after the relay | ys:905 | = | protocol |
| S5 | `presence{type,users}` to the whole project on every join and leave; one entry per userId in join order; anonymous sockets become one trailing `{userId:"__anonymous__", displayName:"Anonymous" or "<n> anonymous", avatarUrl:null, anonymous:true}` | ys:637-704, 795-797, 927-933 | presence.rs (registry outside the actors) | connect |
| C1 | A text or binary frame is parsed as UTF-8 JSON. Malformed, non-object or unknown type → ignored | ys:799-807, 912-914 | protocol.rs `parse_client_frame`; duplicate keys: last wins (JSON.parse); read-only frames are dropped unparsed (not observable) | protocol |
| C2 | `update`: ignored if read-only, if `data` is not an array, or if `base` is present and not an array; bytes = `new Uint8Array(arr)` | ys:809-813, 842 | numbers → JS ToUint8 (truncate, mod 256, NaN and ±Inf → 0); a non-number element → 1008 "Update could not be read" (PROPOSED D-056) | protocol |
| C3 | A restore (`base` present) is counted before anything else; ≥ 5 in the last 10 s → 1013 "Too many restores; reconnect" | ys:76-78, 819-830 | = (window = `YJS_RESTORE_WINDOW_MS`, PROPOSED D-055) | protocol |
| C4 | Decoded `base` ≠ the server's state vector (map compare; clock-0 entries count) → `sync`; an undecodable base → frame ignored (still counted) | ys:289-295, 831-840 | scan.rs `decode_state_vector` (lib0: count, then pairs, last wins, trailing bytes ignored) | protocol |
| C5 | Apply. A decode throw or pending structs → clear pending, relay what integrated, close 1008 "Update could not be read" or "Update refers to changes the server does not have"; no seq | ys:842-872 | decode error → MALFORMED before any apply; pending → `clear_pending()` (PROPOSED D-053), relay, INCOMPLETE | protocol |
| C6 | Restore that changed the text: replaced = changed ∧ before ≠ "" ∧ (ref not a string ∨ hash(before) ≠ ref). History: unsaved part by the first editor, then the restore by its sender (summary "Offline edits restored over newer text", newGroup if replaced). Every frame that changed no text and has a user → recentEditors.set | ys:519-573, 874-890 | persist.rs HistoryQueue (strict order) | protocol |
| C7 | `seq` (any JSON number): applied = max(prev ?? 0, seq); immediate ack with msg.seq (not the max) when !dirty ∧ !diskBehind | ys:891-902 | = plus "no save in flight" (§2.4); printed via `protocol::js_number` | sessions |
| C8 | Relay, then `restored` | ys:904-905 | = | protocol |
| C9 | `awareness`: ignored if read-only, else the parsed object re-serialised to the file's other sockets (same 1013 rule) | ys:906-911 | = up to 64 KiB, larger frames dropped (PROPOSED D-056). The web client never sends awareness (none in apps/web/src) | protocol |
| L1 | Close: leave the document and presence; the last socket arms GC | ys:917-934 | route.rs sends Detach, then leaves presence | connect |
| L2 | Save: the first change arms one timer, which is not restarted | ys:316, 394-398, 412-427 | `YJS_SAVE_DEBOUNCE_MS` (D-004, D-034) | save |
| L3 | Persist. Guest cap (file 5 MiB; project 20 MiB with the old file counted out; owner re-checked) → no write, every socket 1009 "Document too large. Sign in to store larger documents.", dirty = false, diskBehind. Cap check throws → skip, stay dirty. Write fails → every socket 1011 "Could not save the file", stay dirty. Success → diskHash, acks, `saved`, history by the first editor if the text changed, thumbnails notified | ys:172-191, 429-517 | persist.rs (§2.4) | save |
| L4 | GC: `YJS_GC_MS` after the last close, final persist, then drop even if it failed | ys:596-616 | doc.rs Unload | save |
| L5 | savedSeqs: ≤ 100 sessions per doc key, ≤ 10,000 keys, LRU; survives drops, lost on restart | ys:241-286 | sessions.rs SavedSeqs | sessions |
| L6 | `flushProjectDocs` runs before a GitHub push reads files | ys:579-594, routes/github.ts:435 | `Collab::flush_project` (already called at github_sync_routes.rs:157) | protocol |
| K1 | Client side: 1008 stops; 1009 stops and calls onTooLarge(reason); anything else reconnects after 2 s·2ⁿ ≤ 30 s ± 20 %; 3 refused restores → 4001; an unanswered restore → 4000 after 5 s | cl:18-32, 650-660, 750-755, 841-867 | §3.5 maps every refusal to these codes | reconnect |
| K2 | Editor binding (PR #7) reads the text via textSource and rebinds on rebuild; CRLF files reach it as `\n` | cl:125-140; ws-editor-binding.test.ts:463 | O2 | save |

Codes only Rust sends: 1001 "Server shutting down" (D-025); 1008 "This file was deleted" (§2.6); 1008 validation
reasons (§3.1); 1013 budget, cost and reset reasons (§3.5).

## 2. Architecture (internal decisions unless marked)
### 2.1 Components
- **Collab** (`ws/mod.rs`, Clone): registry doc key `"<projectId>:<path>"` → `DocEntry{tx, gen}`; SavedSeqs; Presence;
  Budgets; `Option<ApplyPool>`; MemoryLedger; `resets` (LRU doc key → Instant, 10,000); Limits.
- **Socket task** (`route.rs`, tokio, one per socket). Reader → `DocCmd::Frame{conn_id, text}` (read-only frames
  dropped). Writer drains `UnboundedReceiver<Out>` (`Out::Text(Arc<str>)`, `Out::Close(u16, String)`) and keeps
  `queued: Arc<AtomicUsize>` (+ on enqueue, − once the send completes) for the 1013 rules.
- **Doc actor** (`doc.rs` + `frames.rs`): one OS thread per live document (`std::thread::Builder`, name `doc-<gen>`),
  mailbox `tokio::sync::mpsc::UnboundedReceiver<DocCmd>` read with `blocking_recv`. Owns the yrs Doc, every field of
  `ys:194-236`, owners, KnownDeletes, `version`, Mirror, the cached sync JSON. All yrs work runs here; timers, persists
  and history are tokio tasks (captured `Handle`) posting DocCmds back; pool calls use `Handle::block_on`. A thread per
  document never blocks tokio workers nor starves `Db::call`'s `spawn_blocking` pool.
- **DocCmd**: `Attach{conn: ConnInit, missing, reply}`, `Frame`, `Detach{conn_id}`, `SaveTimer`, `GcTimer`,
  `QuietTimer`, `PersistDone{job, result}`, `Flush{lock_held, reply}`, `LiveText{reply}`, `Discard{reply}`,
  `Shutdown{reply}`. `ConnInit{id, out, queued, permission, user, identity, seq_key, owner_sid}`.

### 2.2 Lifecycle
- **Open**: `Collab::open` runs O1, then under the registry mutex takes the live entry or spawns an actor (gen + 1) and
  sends Attach; a `Gone` reply (actor unloading) → spawn anew, retry once.
- **Load** (on the actor thread): O2, build main, `mirror.ensure_loaded` (§2.5), serve the mailbox.
- **Unload** (GC timer; memory pressure with no sockets): final persist (awaited) → remove own entry if `gen` matches →
  answer `Gone` to queued Attaches → drop mirror → end thread.
- **Reset** (§3.5): final persist, every socket 1013 with the reset reason, `resets[key] = now`, then Unload.
- **Discard** (§2.6): no persist, every socket 1008 "This file was deleted", remove entry, end thread.
- A socket the actor closed is marked; its later frames are dropped (HO:101).

### 2.3 Writer-frame path (actor thread)
1. Drop the frame if its socket is closed; `budgets.admit_frame` (§3.3).
2. `parse_client_frame` (C1, C2); start the charge timer. Awareness → C9. Update → C3, then C4 (base vs main's SV).
3. `validate::admit` (§3.1-3.2): `Invalid(r)` → 1008 r; `TooCostly` → §3.5; `Nothing` → step 7;
   `Apply{update, claims, new_ds}` → continue.
4. `ceilings::classify` is Hard and the update adds structs → §3.5.
5. `mirror.prove(update)`: `Applied` → continue; `Error` → 1008 MALFORMED and reload the mirror; `Killed` →
   `budgets.note_kill`, then §3.5; `Busy` → 1013 "Server busy; reconnect".
6. Main: `Update::decode_v1`, `apply_update`, capture `TransactionMut::encode_update_v1()` (transaction.rs:650). Pending
   → `clear_pending()`, relay the capture, 1008 INCOMPLETE (C5). Then `owners.commit_claims`,
   `known.add_clamped(new_ds, post-apply SV)`, `version += 1`, dirty and save timer (L2), ledger update, Soft → QuietTimer.
7. C6, C7, C8; charge the elapsed ms to session, identity and process (a refusal closes the socket).

### 2.4 Persistence
- Snapshot on the actor (text, `written = apply_eol(text, eol)`, version v, applied-seq snapshot, first editor) →
  spawn `persist::run(job)`. The actor never waits for a project guard (D-043): the task holds
  `project_locks.lock(project)` around guest check + write (`LockMode::Acquire`) or relies on the caller's guard
  (`HeldByCaller`, §2.6). One persist in flight per document.
- `Written` → diskHash; ack the snapshot's seqs (the current ones if `version == v`: they describe the written text);
  `saved` (S3); history; `notify_project_changed`; `dirty = (version != v)`. `OverGuestCap`/`WriteFailed` → L3
  closes. C7's immediate ack waits while a persist is in flight.
- HistoryQueue (per document): a tokio task draining an mpsc in order; each `record_edit` runs in
  `spawn_blocking(|| handle.block_on(..))`, so a large jsdiff never holds a runtime worker (history/mod.rs unchanged).
- N9 hook (D-903(b)): eol detected from the raw text at load; the save writes `apply_eol(text, eol)`; guest caps count
  written bytes; diskHash, previousContent and history use the normalised text. Until N9: `detect_eol` → Lf,
  `apply_eol` = identity (today's main).

### 2.5 Killable apply: lockstep mirror (PROPOSED D-048)
- Main's actor owns the authoritative Doc; an apply process holds a mirror built from the same bytes. A frame reaches
  main only after the mirror applied it within the deadline; by fact 4 main then pays the same cost.
- Same bytes: at load and every reload `B = encode_state_as_update_v1(main)`; `main := new Doc(same client id, Utf16) +
  apply(B)`; mirror `LOAD(B)`. Each accepted update goes to mirror then main, each followed by `clear_pending`. No
  journal (C-D050 needed one only because Node's main held no document).
- Process: `typst-editor-server --collab-worker` (`current_exe()`), stdin/stdout piped, stderr inherited, env cleared
  but PATH, `kill_on_drop`; single-threaded; exits on stdin EOF; in the server's process group (the harness kills it).
- Slots: `clamp(available_parallelism − 2, 2, 4)` small (or `YJS_APPLY_WORKERS`), one LARGE (> LARGE_STRUCTS), one
  quarantine spawned on demand. Placement by struct count at load; a report over LARGE_STRUCTS drops the mirror and the
  next apply reloads it in LARGE.
- IPC frame `[u32 LE len][u8 op][u64 LE job][u64 LE doc][payload]` (len counts what follows). Main → worker: `1`
  LOAD(update), `2` APPLY(update), `3` DROP. Worker → main: `0x81` LOADED(u64 structs), `0x82` PHASE (just before
  `apply_update`), `0x83` APPLIED(u8 flags: bit0 pending, bit1 error; u64 structs), `0x84` DROPPED. One job in flight
  per process, FIFO; a document has ≤ 1 job queued, so FIFO is round-robin across documents (C-D049.3).
- Deadlines (`PoolConfig`, injectable): job 2 s from send, apply 250 ms from PHASE, load 30 s. Expiry → `start_kill` +
  wait → `Killed` (after PHASE) or `Busy` (before).
- After a kill: respawn; every document of that process is `Missing`; the killer goes to quarantine for 10 min. A
  `Missing` apply makes the actor reload main and mirror from B. The killed frame was applied nowhere: main intact,
  other tabs untouched, lineage unchanged.
- Idle mirrors (10 min without a job, 30 s under memory pressure) are dropped and reloaded on the next frame. With
  `deps.pool == None` (unit tests) `prove` → `Applied` and nothing spawns.

### 2.6 HTTP writes and live text (D-043; PROPOSED D-054)
- Lock order: route → project guard → Collab call. Actors never take a guard; Collab APIs callable under a guard never
  wait for one.
- API (WS-08): `live_text(p, path)` = `Some(text)` iff a document is open and dirty (that text overwrites the disk at
  the next save), else `None` (caller reads disk); `flush_project(p)` (no guard held, e.g. push);
  `flush_locked(&guard, p, path)` (`HeldByCaller`); `discard(p, path)` (filePath == path or under `path + "/"`; the
  whole project when None).
- Sites (WS-12): file GET (owner, shared, template) and PUT/DELETE old content → `live_text`; files-all (all three),
  download, template copy, project duplicate → flush first; DELETE file under one guard: `flush_locked(path)` → read
  old → delete → `discard(path)`; project DELETE, guest cleanup (cleanup.rs), claim's removed dirs (claim.rs) →
  `discard(project)` after the dir is gone. Unchanged (Node): PUT, POST, import, pull leave the document unaware and
  its next save wins; thumbnails not flushed (a render runs ≥ THUMBNAIL_DEBOUNCE after the save that scheduled it).

### 2.7 Shutdown (D-025)
On the trigger every socket gets 1001 "Server shutting down" and new upgrades are closed 1001; lib.rs's existing
`flush_all` (2 s cap) saves dirty documents; `pool.shutdown` kills the workers.

## 3. Protections (Rust only; Node v2 has none)
### 3.1 Validation and ownership, by diff (scan.rs, validate.rs)
- Whole-frame scan of the v1 layout; 1008 "Update could not be read" on truncation, bad varint or UTF-8, GC or Skip
  structs, zero-length content, zero-length or unsorted/overlapping delete ranges per client, clock + len > 2³¹
  (C-D030, C-D039). 1008 "Update changes something other than the file's text" on content other than String/Deleted,
  parentSub, a parent ID, a root other than "content" (C-D028.2).
- Reduce (PROPOSED D-049): keep structs with `clock + len > sv[client]` (a straddler whole; yrs slices it) and delete
  ranges minus KnownDeletes (accepted ranges clamped to the post-apply SV, so a dropped pending delete is never
  "known"); re-encode v1 (struct spans copied; group headers and delete set rewritten). Empty → `Nothing`.
- Ownership on the reduced part (PROPOSED D-050): owners map client → owner_sid; a new-struct client must be owned by
  the sender's owner_sid or absent from the SV (a claim), else 1008 "Update contains another tab's changes". ≤ 4
  new-struct clients per frame (else 1008 "Update could not be read"); ≤ 8 claims per session, the oldest evicted
  (still known, so nobody writes under it). Owners die with the document.

### 3.2 Cost bounds (cost.rs; inputs from `yrs::inspect`)
| Term | On the reduced update, against main | Placeholder until C2 |
|---|---|---|
| new structs / new delete ranges | counts | 150,000 / 250,000 |
| bytes moved (D-046) | cuts = delete-range boundaries and origin/rightOrigin points strictly inside a block (the frame's new structs appended to their client's list first). String term per block: Σ min(left, right) over its cuts in ascending order × min(3, ⌈utf8/len⌉), deleted blocks 0 (patched yrs, D-047). List term: Σ 24 × (n_client − index − 1) | 3.125e9 B (250 ms × 1.25e7, D-046.2) |
| covered blocks | Σ block-index span of each new range | 800,000 |

YATA conflict scans, cleanup merges and merge-backs are not estimated; the 250 ms apply deadline bounds them
(PROPOSED D-052).

### 3.3 Budgets (budget.rs; C-D043, C-D048.3-4, C-D049.5)
Measured actor-thread ms (parse, scan, reduce, estimate, prove, apply, sync encodes incl. read-only syncs) charged to
token buckets (placeholders until C6): session 2,000 ms cap / 200 ms/s; identity 6,000 / 600; process 10,000 / 700,
which below zero refuses only the identity with the largest spend in the last 10 s. Refusal 1013 "Too many costly
changes; slow down"; the same session refused 3 times in 5 min → 1008 same reason; an identity in debt or cooldown →
1013 at connect (after upgrade, before sync). A kill sets the identity bucket to −capacity; the third kill by one
identity in 5 min → 5 min cooldown. Buckets idle 10 min are dropped.

### 3.4 Size and memory ceilings (ceilings.rs)
Per document: `structs = inspect::total_blocks(main)`, `est = 2 × (structs × B_STRUCT + text_utf8) + cached sync
bytes`. Past SOFT: compact at a quiet moment (no apply for 5 s, not dirty, no persist in flight, every open session
acknowledged; ≤ once per 10 min per doc key) through Reset with reason "Document compacted; reconnect". Past HARD:
frames that add structs are refused (§3.5). Process: MemoryLedger Σ est vs `YJS_MEMORY_BUDGET_MB` (1024); over it →
unload documents with no sockets, drop mirrors idle > 30 s, then treat growth of the largest document as HARD.

### 3.5 Refusals for v2 (PROPOSED D-051)
| Cause | Sender | Other sockets | Document |
|---|---|---|---|
| validation or ownership | 1008 with the reason | – | – |
| cost (counts, estimate or kill), HARD or memory; last reset of this key more than 10 s ago | 1013 "Document reset; reconnect" | the same 1013 | Reset: saved, dropped; the next open gets a new lineage and a one-item document |
| the same causes within 10 s of the last reset | 1013 "Update too costly to apply; reconnect" | – | – |
| Busy | 1013 "Server busy; reconnect" | – | – |
| budget | 1013 or 1008 (§3.3) | – | – |

Why this terminates:
- The sender backs off, reconnects to the new lineage, rebuilds, and sends one restore built by `replaceText`
  (cl:889-907: at most one delete and one insert). That restore is cheap on a one-item document.
- Other tabs with unsaved edits restore too. The last restore wins, and the text the others replaced is in
  History (C-D047.3).

### 3.6 Calibration (WS-13; M1 Pro, release build, under `.swarm/heavy.sh`)
| # | Sets | Measurement | Rule |
|---|---|---|---|
| C1 | ns per unit of each §3.2 term | every row of `CASES` in `perf/phase-c:apps/server/scripts/measure-apply-cost.ts`, ported into crdt-bench/shapes.ts; `crdt_bench estimate <fix>` prints the terms and the apply ms (median of 3 fresh processes) | worst ms per unit over every row |
| C2 | the §3.2 limits | C1 | L ≤ 250 ms ÷ worst cost per unit, and L ≥ 2 × the largest honest value; if no value fits both, report and do not choose (C-D044) |
| C3 | V2_MAX | `fragmentedTo(N)`, N = 25k…250k: v1 bytes, `JSON.stringify(Array.from(u)).length`, structs | the largest N whose JSON is ≤ 8 MiB |
| C4 | SOFT, HARD | C3 | SOFT = 3 × V2_MAX structs, HARD = 5 × V2_MAX structs (keeps honest documents ≤ ⅓ SOFT, HO:139) |
| C5 | B_STRUCT, memory budget | `crdt_bench hold` heap at V2_MAX and at the 500k fixture | 1024 MB must hold 2 documents at HARD plus 8 at V2_MAX, or report |
| C6 | session and identity buckets | one keystroke's whole-state frame on the V2_MAX document: parse + scan + reduce + estimate + 2 applies, p50/p99 | session refill ≥ 2 × 20/s × p99; capacity ≥ 10 × p99; identity = 3 × session |
| C7 | deadlines | the largest honest apply in C1; kill + respawn + reload of a V2_MAX mirror | apply deadline ≥ 4 × the largest honest apply and ≤ 250 ms |

## 4. Parity tests (against Node v2 and Rust)
Helpers (WS-02): `src/ws.ts` (raw protocol client) and `src/web-client.ts`, which drives the real `yjs-setup.ts`
through the TestSocket shim of ws-reconnect.test.ts:160-240 (toggles holdNewSockets, holdAfterRestore, loseRestores,
spoilRestores, stripLineage, messageDelayMs), imported by a computed-path dynamic import so parity's tsc never checks
the web app; vitest alias `@` → `apps/web/src`. Restart = `stop("SIGKILL")` + `startServer({dataDir, port, env})`.

| File (test/ws/) | Owner | Pins | Ports from apps/server/test |
|---|---|---|---|
| connect.test.ts | WS-06 | H1-H6, O4, S5, L1 | ws-authorize, all 25 as sockets (sync or 1008 "Unauthorized"); ws-integration but :228, :249; templates-routes:513 |
| save.test.ts | WS-06 | O1-O3, L2-L4, K2 | ws-guest-limit but :396-449; write failure 1011 (path turned into a directory); ws-text-source "l."; history on save |
| sessions.test.ts | WS-06 | S1, S3, C7, L5 | ws-reconnect:834-997 (raw-socket parts); ws-review:286-341, 533-561 |
| protocol.test.ts | WS-07 | C1-C9, S2, S4, L6 | ws-review:342-532, 592-885; :886-end through a GitHub push (`test/github/fake-github.ts`) |
| reconnect.test.ts | WS-07 | K1 end to end | ws-reconnect:460-833, 998-1813 (:1814-2096 is client-only, not ported) |
| shutdown.test.ts | WS-08 | 1001, dirty documents written on SIGTERM | – (D-025) |
| validation, budget, apply-process, live-text, attack, latency | WS-09…14 | §3, §2.6, HO:165-177 | – |

- Rust-only behaviour (all of §3, live text, delete-drops-doc where Node keeps the document and its next save
  re-creates the file, 1001 at shutdown) is tested with `it.skipIf(TARGET === "node")` naming its decision.
- Not pinned: non-number byte elements, awareness > 64 KiB, awareness re-serialisation (JS puts integer-like keys
  first, prints 1.0 as 1), seq formatting of non-integers, the reason of the transport-level 1009.
- UNIT_ONLY rows (WS-06 adds; Rust tests by WS-08): savedSeqs 10,000-key limit (ws-reconnect:963), a throw inside a
  save (ws-review:563), owner lookup failures (ws-guest-limit:403, :426), the guard without maxPayload
  (ws-integration:249), the 8 MiB constant (ws-integration:228). ws-review:549 asserts through `savedSeq` instead.

## 5. Leaves and waves
`CARGO` = `bash .swarm/cargo.sh both && bash .swarm/cargo.sh clippy --all-targets -- -D warnings`; `PCHK` =
`pnpm --filter @typst-editor/parity type-check && pnpm --filter @typst-editor/parity lint`; `PN f…` / `PR f…` =
`cd tests/parity && PARITY_TARGET=node|rust pnpm exec vitest run f…`. Rust files stay under 800 lines.
**Waves:** B0 WS-01, WS-02 → B1 WS-03, 04, 05, 06, 07 → B2 WS-08 → B3 WS-09, 10, 11, 12 → B4 WS-13 → B5 WS-14.

### 5.1 Interface contract (WS-01 writes it; owners replace bodies only)
- `mod.rs`: `#[derive(Clone)] pub struct Collab`; `pub struct CollabDeps{config: Arc<Config>, db: Db, storage:
  Storage, thumbnails: Thumbnails, locks: ProjectLocks, shutdown: Shutdown, pool: Option<pool::ApplyPool>}`;
  `Collab::new(CollabDeps)`; async `flush_all(&self)`, `flush_project(&self, &str)`, `flush_locked(&self,
  &OwnedMutexGuard<()>, &str, Option<&str>)`, `live_text(&self, &str, &str) -> Option<String>`, `discard(&self, &str,
  Option<&str>)`; `pub fn router() -> Router<AppState>` (empty until WS-08).
- `types.rs`: `Out`, `ConnInit`, `DocCmd` (§2.1), `WsUser{user_id, display_name, avatar_url}`,
  `Permission{Read, Write, Admin, Owner}`.
- `protocol.rs`: `enum ClientFrame{Ignore, Update{data: Vec<u8>, base: Option<Vec<u8>>, seq: Option<f64>, ref_:
  Option<String>, bad_bytes: bool}, Awareness{json: String, len: usize}}`; `parse_client_frame(&str) -> ClientFrame`;
  `bytes_json(&[u8]) -> String`; `sync_msg(data_json: &str, lineage: &str, disk_hash: Option<&str>, saved_seq:
  Option<f64>, missing: bool, read_only: bool) -> String`; `update_msg(&[u8])`; `saved_msg(&str, Option<&str>,
  Option<f64>)`; `restored_msg(bool)`; `presence_msg(&[PresenceUser])`; `js_number(f64)` (all `-> String`); a `pub
  const` for every close code and reason text of §1 and §3.5.
- `scan.rs`: `Scanned`; `enum ScanError{Malformed, NonText}`; `scan_update_v1(&[u8]) -> Result<Scanned, ScanError>`;
  `decode_state_vector(&[u8]) -> Option<HashMap<u64, u32>>`; `#[derive(Default)] KnownDeletes` with
  `add_clamped(&mut self, &[(u64, u32, u32)], &HashMap<u64, u32>)`; `Reduced{update: Vec<u8>, new_struct_clients:
  Vec<u64>, new_structs: u32, new_ds: Vec<(u64, u32, u32)>, empty: bool}`; `reduce(&Scanned, frame: &[u8], sv:
  &HashMap<u64, u32>, &KnownDeletes) -> Reduced`.
- `sessions.rs`: `session_keys(user_id: Option<&str>, requested: Option<&str>) -> (String, String)`;
  `SavedSeqs::{new(max_docs), record(&mut self, key, session, f64), get(&self, key, session) -> Option<f64>}`.
- `limits.rs`: `#[derive(Clone)] Limits{every number of §3, deadlines, restore window, sync buffer bytes}`;
  `Limits::from_config(&Config)`.
- `validate.rs`: `Owners::{new(), commit_claims(&mut self, sid: &str, claims: &[u64], cap: usize)}`; `enum
  Verdict{Apply{update: Vec<u8>, claims: Vec<u64>, new_ds: Vec<(u64, u32, u32)>}, Nothing, Invalid(&'static str),
  TooCostly}`; `admit(txn: &yrs::Transaction, frame: &[u8], sv: &HashMap<u64, u32>, known: &KnownDeletes, owners:
  &Owners, sid: &str, l: &Limits) -> Verdict` (stub `Apply{update: frame.to_vec(), ..}`).
- `cost.rs`: `CostReport{new_structs, new_ranges, bytes_moved, covered}`; `estimate(&yrs::Transaction, &Scanned,
  &Reduced) -> CostReport`.
- `budget.rs`: `#[derive(Clone)] Budgets`; `enum BudgetRefusal{SlowDown, Stop}`; `new(&Limits)`;
  `admit_connect(&self, identity)`, `admit_frame(&self, sid, identity)`, `charge(&self, sid, identity, ms: f64)` (all
  `-> Result<(), BudgetRefusal>`); `note_kill(&self, sid, identity) -> BudgetRefusal` (stubs Ok / SlowDown).
- `mirror.rs`: `enum Proof{Applied, Error, Killed, Busy}`; `Mirror::{new(Option<ApplyPool>, Handle, doc_id: u64),
  ensure_loaded(&mut self, encode: &dyn Fn() -> Vec<u8>) -> Option<Vec<u8>>, prove(&mut self, &[u8]) -> Proof,
  drop_mirror(&mut self)}`; `Some(bytes)` = rebuild main from those bytes (stubs None / Applied).
- `ceilings.rs`: `enum Growth{Ok, Soft, Hard}`; `classify(structs, est, &Limits)`; `estimate_bytes(structs,
  text_bytes, &Limits) -> u64`; `#[derive(Clone)] MemoryLedger::{new(budget_bytes), set(doc, bytes), remove(doc),
  over_budget() -> bool, largest() -> Option<u64>}` (stubs Ok / 0 / false).
- `persist.rs`: `enum Eol{Lf, Crlf}`; `detect_eol(&str) -> Eol`; `apply_eol(&str, Eol) -> Cow<str>`;
  `normalize_eol(&str) -> String`; `text_hash(&str) -> String`; `enum LockMode{Acquire, HeldByCaller}`;
  `PersistJob{project_id, file_path, written: String, owner_is_guest: bool, lock: LockMode}`; `enum
  PersistResult{Written, OverGuestCap{owner_is_guest: bool}, CapCheckFailed, WriteFailed{code: String}}`;
  `#[derive(Clone)] PersistDeps{db, storage, locks, thumbnails}`; async `run(&PersistDeps, PersistJob) ->
  PersistResult`, `owner_is_guest_or_unknown(&Db, &str) -> bool`; `HistoryQueue::{new(Db, Handle), save(..),
  restore(..)}`.
- `pool.rs`: `PoolConfig{exe: PathBuf, small_slots: usize, apply_deadline, job_deadline, load_deadline: Duration,
  large_structs: u64, quarantine_for, idle_drop: Duration}`; `#[derive(Clone)] ApplyPool::{new(PoolConfig), async
  load(doc: u64, structs_hint: u64, Arc<[u8]>) -> LoadOutcome, async apply(doc: u64, Arc<[u8]>) -> ApplyOutcome, async
  drop_doc(u64), async shutdown()}`; `enum ApplyOutcome{Applied{pending: bool, structs: u64, apply_ms: f64, job_ms:
  f64}, Error{job_ms}, Missing, Killed{job_ms}, Busy{job_ms}}`; `enum LoadOutcome{Loaded{structs, ms},
  Failed(String), Killed{ms}}`. `ipc.rs`: `read_frame`/`write_frame` (§2.5). `worker.rs`: `pub fn run() -> i32`.
- `vendor/yrs` (PROPOSED D-053): `pub mod inspect{pub struct BlockInfo{pub clock: u32, pub len: u32, pub utf8_len:
  u32, pub deleted: bool, pub string: bool}; pub trait Inspect{fn client_len(&self, c: u64) -> usize; fn
  find_index(&self, c: u64, clock: u32) -> Option<usize>; fn block_at(&self, c: u64, i: usize) -> Option<BlockInfo>;
  fn total_blocks(&self) -> u64;} impl<T: ReadTxn> Inspect for T}`; `impl TransactionMut<'_>{pub fn
  clear_pending(&mut self)}` (sets `store.pending` and `store.pending_ds` to None).

### 5.2 Leaves
| Id | Title | Tier | Wave | After | Owns |
|---|---|---|---|---|---|
| WS-01 | Scaffold + yrs inspect patch | std | B0 | – | `rust-server/src/ws/` (all §5.1 files), `src/{config,state,main}.rs`, `vendor/yrs/src/{inspect,lib,transaction}.rs`, `vendor/yrs-inspect.patch`, `vendor/README.md` |
| WS-02 | Node hooks + parity WS client | std | B0 | – | `apps/server/src/ws/yjs-server.ts`, `apps/server/test/test-hooks.test.ts`, `tests/parity/src/{ws,web-client}.ts`, `tests/parity/vitest.config.ts`, `tests/parity/test/harness/ws-client.test.ts` |
| WS-03 | Protocol, v1 scanner, sessions, limits | opus | B1 | 01 | `ws/{protocol,scan,sessions,limits}.rs` |
| WS-04 | Apply process pool | opus | B1 | 01 | `ws/{ipc,pool,worker}.rs`, `rust-server/tests/ws_pool.rs` |
| WS-05 | Persistence | std | B1 | 01 | `ws/persist.rs` |
| WS-06 | Parity: connect, save, sessions | std | B1 | 02 | `tests/parity/test/ws/{connect,save,sessions}.test.ts`, `tests/parity/UNIT_ONLY.md` |
| WS-07 | Parity: protocol, reconnect | opus | B1 | 02 | `tests/parity/test/ws/{protocol,reconnect}.test.ts` |
| WS-08 | Socket layer + document actor | opus | B2 | 03-07 | `ws/{mod,types,route,authorize,presence,doc,frames}.rs`, `test/ws/shutdown.test.ts` |
| WS-09 | Validation, ownership, cost | opus | B3 | 08 | `ws/{validate,cost}.rs`, `test/ws/validation.test.ts` |
| WS-10 | Budgets | std | B3 | 08 | `ws/budget.rs`, `test/ws/budget.test.ts` |
| WS-11 | Mirror, kills, reset, ceilings | opus | B3 | 04, 08 | `ws/{mirror,ceilings}.rs`, `test/ws/apply-process.test.ts` |
| WS-12 | Live text + delete-drops-doc | std | B3 | 08 | `src/routes/{projects,project_read,share,templates}.rs`, `src/templates/mod.rs`, `src/claim.rs`, `src/cleanup.rs`, `test/ws/live-text.test.ts` |
| WS-13 | Calibration | opus | B4 | 09-11 | `apps/server/scripts/crdt-bench/{shapes,fixtures}.ts`, `rust-server/examples/crdt_bench.rs`, `rust-server/docs/ws-limits.md`, `ws/limits.rs` |
| WS-14 | Attack/latency/memory acceptance, docs | opus | B5 | 12, 13 | `test/ws/{attack,latency}.test.ts`, `rust-server/docs/ws-port.md`, `docs/phase-r-cutover.md`, `docs/phase-r-parity-inventory.md` |

- **WS-01.** (1) §5.1 with stub bodies. (2) Config: `YJS_RESTORE_WINDOW_MS` 10000, `YJS_SYNC_BUFFER_BYTES` 8388608,
  `YJS_MEMORY_BUDGET_MB` 1024, `YJS_APPLY_WORKERS` 0 = auto (D-022 int rules). (3) `AppState::new` builds Collab after
  thumbnails and locks, `pool: Some(ApplyPool::new(..current_exe()..))` (lazy spawn). (4) main.rs: `--collab-worker` →
  `std::process::exit(ws::worker::run())` before tracing. (5) The yrs patch as its own commit with tests for `inspect`
  and `clear_pending`. Acceptance: `CARGO && bash .swarm/heavy.sh env
  CARGO_TARGET_DIR=$PWD/rust-server/target/yrs-vendor cargo test --release --manifest-path
  rust-server/vendor/yrs/Cargo.toml --lib && PR test/serving/static.test.ts test/security/smoke.test.ts`
- **WS-02.** (1) ys:76-80, 316-318 initialised by `envInt` from YJS_SAVE_DEBOUNCE_MS, YJS_GC_MS, YJS_RESTORE_WINDOW_MS,
  YJS_SYNC_BUFFER_BYTES (D-004, PROPOSED D-055); one test-hooks case each. (2) ws.ts: `connect(server, projectId, file,
  {cookie, shareToken, session, v, token, path}) -> WsConn{ws, messages, closed: Promise<{code, reason}>, next(type,
  {after, ms}), count, send, sendRaw, pause, resume, terminate}`, `syncDoc`, `textHash`, `updateFrame(update, {seq,
  base, ref})`, `serverText`, `until`, `settle`. (3) web-client.ts: `loadWebClient`, `shim` (toggles + `reset()`),
  `openClient`, `type`, `edit`, `restart(server, env?)`. (4) ws-client.test.ts on Node: a sync arrives, text
  round-trips, a restart gives a new lineage. Acceptance: `cd apps/server && pnpm exec vitest run
  test/test-hooks.test.ts test/ws-review.test.ts test/ws-reconnect.test.ts && cd ../.. && PCHK && PN
  test/harness/ws-client.test.ts`
- **WS-03.** C1, C2, C4, H6, L5, the S1-S5 builders, §3.1 scan, reduce and KnownDeletes. Unit tests: reduced vs full
  apply give equal states for yrs-built whole-state frames; hand-built bytes per §3.1 refusal; ToUint8 table;
  state-vector edge cases; SavedSeqs LRU; builders byte-equal to `JSON.stringify` fixtures. Acceptance: `CARGO`
- **WS-04.** §2.5 process side. Tests (`CARGO_BIN_EXE_typst-editor-server`): load + apply leave state and
  `total_blocks` equal to an in-process document; a 150k-item mergePairs-shaped frame → `Killed` within deadline +
  150 ms; after a kill the others are `Missing` and reload; job deadline 1 ms → `Busy`; quarantine and LARGE
  placement; EOF exit; shutdown. Acceptance: `CARGO`
- **WS-05.** L3 without the socket closes, §2.4 history order and eol hooks, O1's owner lookup. Unit tests: exactly at
  the file cap, one byte over, project cap with the old file counted out, owner re-check, write failure, history rows
  in order, normalise/hash vectors. Acceptance: `CARGO`
- **WS-06 / WS-07.** Port §4's rows. Acceptance: `PCHK && PN test/ws/connect.test.ts test/ws/save.test.ts
  test/ws/sessions.test.ts` / `PCHK && PN test/ws/protocol.test.ts test/ws/reconnect.test.ts`
- **WS-08.** Every §1 row, §2.1-2.4, §2.6's API, §2.7, §3.5's routing through the stubs, Rust tests for the UNIT_ONLY
  rows. ≈ 2,000 lines; if split: socket layer (route, authorize, presence, mod) and actor (doc, frames) against
  `types.rs`. Acceptance: `CARGO && PR test/ws/ && PN test/ws/shutdown.test.ts`
- **WS-09.** §3.1-3.2. Socket tests: each refusal reason; C-D033's reconnect diff on > 100k deleted ranges accepted;
  two tabs' whole-state frames with ownership on; claim eviction; `inFrameDeleteSplits(50k)` refused by bytes moved,
  nothing relayed. Acceptance: `CARGO && PR test/ws/`
- **WS-10.** §3.3, clock injected into Budgets for unit tests. Acceptance: `CARGO && PR test/ws/budget.test.ts
  test/ws/protocol.test.ts`
- **WS-11.** §2.5 actor side, §3.4, §3.5. Socket tests: `mergePairs(150_000)` (base installed by the attacker on an
  empty file) killed → every socket 1013, next sync new lineage; a second costly frame within 10 s → sender-only 1013;
  a tab on another document keeps editing through the kill; an honest restore after reset accepted; Soft compaction
  only when quiet. Acceptance: `CARGO && PR test/ws/`
- **WS-12.** §2.6 sites. Acceptance: `CARGO && PR test/ws/live-text.test.ts test/projects/ test/share/ test/templates/
  test/guests/ test/github/ && PN test/ws/live-text.test.ts`
- **WS-13.** §3.6 C1-C7 (adds `crdt_bench estimate`), writes the constants. Acceptance: `CARGO && PR test/ws/ && test
  -s rust-server/docs/ws-limits.md`
- **WS-14.** HO:165-177 items 1-6 for v2; latency.test.ts runs only with `PARITY_WS_LATENCY=1` and `uptime` load < 16
  (C-D049.9). Acceptance: `CARGO && PR test/ws/ && PARITY_WS_LATENCY=1 PR test/ws/latency.test.ts && pnpm --filter
  @typst-editor/parity test:node`

## 6. Proposed decisions (the planner decides)
- **PROPOSED D-048: where the authoritative document lives.** (A) lockstep mirror (§2.5); (B) C-D050: the document in
  the apply process, byte journal on main. **Recommend A**: reads (sync, save, live text, flush, shutdown) never wait
  on a worker and a kill reloads lazily from main without a journal; C-D050 chose B for Node's single event loop,
  which Rust lacks (fact 5). Cost: two copies of each active document (idle mirrors dropped), a reload on main after a
  mirror loss.
- **PROPOSED D-049: reduce each v2 frame** before validation, cost and apply (§3.1). (a) reduce; (b) apply whole frames
  (O(document) per keystroke; HO:22's diff still needed for ownership). **Recommend (a).**
- **PROPOSED D-050: ownership in v2** keyed by raw sid, 8 claims per session, oldest evicted. (a) enforce now; (b)
  defer to v3 (HO:77 says "v3 only"). **Recommend (a)**: with the reduction, v2 frames carry new structs only under the
  tab's own client id, as v3 frames do.
- **PROPOSED D-051: the v2 refusal table** (§3.5), with the 10 s reset rate limit per doc key and its reason texts.
  **Recommend as written.**
- **PROPOSED D-052: which cost terms to port** (amends D-046.2, "port all of #14's terms"). (a) counts, bytes moved,
  covered blocks; the deadline bounds YATA scans and merges; (b) also the whole apply-cost.ts estimator (needs origin
  and neighbour access in the yrs patch). **Recommend (a)**: a kill now costs one lazy reload plus the attacker's debt
  and quarantine.
- **PROPOSED D-053: extend D-047's vendored patch** with read-only `yrs::inspect` and `clear_pending`, as a separate
  patch file. The alternative, a hand-written shadow block store, is error-prone. **Recommend extending.**
- **PROPOSED D-054: live text and HTTP writes** (§2.6): live text = the document's text while dirty, else the disk;
  files-all, download and copy flush first; delete drops the document; PUT, POST and pull keep Node's "document wins".
  Intentional differences where Node lacks the behaviour. **Recommend as written.**
- **PROPOSED D-055: hooks** `YJS_RESTORE_WINDOW_MS` and `YJS_SYNC_BUFFER_BYTES` in both servers (amends D-004);
  without them ws-review:450 and :469 need > 10 s waits and multi-MB documents, or become UNIT_ONLY. **Recommend
  adding.**
- **PROPOSED D-056: unpinned differences:** non-number byte elements → 1008; awareness > 64 KiB dropped; awareness
  re-serialisation; seq formatting. **Recommend accepting, unpinned.**
- **PROPOSED D-057: bound history diff CPU** (trim prefix/suffix, one hunk past a 256 KiB middle, HO:102). It changes
  `history/diff.rs` for HTTP too, where D-028 requires jsdiff-identical output. **Recommend a separate fix leaf outside
  this wave**, keeping D-028 for middles ≤ 256 KiB; this plan already keeps diffs off runtime workers (§2.4).

## 7. Open questions (planner or owner)
1. Port v2 now and v3 later? `phase-r-cutover.md:7-9` and D-039 still say "wait for Phase C v3"; C-D051 stopped Phase
   C in Node.
2. Ship live text now (intentional difference) or wait for PR #17 (not on main)?
3. HTTP writes to a live document: keep "the document wins" for PUT and pull (recommended), or route them through the
   document (which can erase another tab's unsaved edits)?
4. Production sizing: cores for apply slots on the VPS; is a 1024 MB default right on an 8 GB shared host?
5. `fix/delete-drops-doc` is built on v3: backport it to v2 Node so the test is shared, or keep it Rust-only?
6. Cut-over step 2 runs Rust on a copy of the volume: confirm no two running servers ever serve one project's live
   documents at once (they would fork the text).

## 8. Translation map (D-059)
Short names, besides the header's. `ys`/`yr`/`au` are cited at the integration HEAD 67f9381: WS-02 added an import at
ys:20, so ys lines ≥ 20 are one more than in §1-§4 (eb408f6). Phase C @ 5508129, `apps/server/src/ws/`: `PY`
yjs-server.ts, `AC` apply-cost.ts, `AB` apply-budget.ts, `VU` validate-update.ts, `AP` apply-pool.ts, `AW`
apply-worker.ts, `PA` authorize.ts, `WI` wire.ts; `HI` src/lib/history.ts, `APP` src/app.ts, `MS`
scripts/measure-apply-cost.ts. Its open-file.ts, presence.ts and saved-seqs.ts move ys code unchanged, so ys is cited.
`fix/delete-drops-doc` @ 70f304b: `DY` src/ws/yjs-server.ts, `DP` src/routes/projects.ts, `DU` src/lib/users.ts. Tests
(`apps/server/test/` @ 5508129): `tc` ws-cost, `tb` ws-budget, `tr` ws-reconnect, `tac` apply-cost, `tvu`
validate-update, `ts` ws-security, `tap` apply-pool, `trv` ws-review, `tau` ws-authorize, `thp` history-patch, `tlg`
logging; `tdl` ws-delete @ 70f304b. Targets: `u` = Rust unit test in the named file; `p:x` = parity
`tests/parity/test/ws/x.test.ts`; `R` = Rust only (`it.skipIf(TARGET === "node")`); `×` = not translatable. **v3!**
marks Phase C code that assumes v3 framing; its v2 mapping follows. D-049/D-050 first reduce each v2 frame to a v3-like
increment, so below "the update" always means the reduced update, estimated against main.

Rules for every translated Phase C socket test:
- **Frames.** v3 binary frames (ws-frames.ts) → `updateFrame(update, {seq, base, ref})` (tests/parity/src/ws.ts:181).
- **4003 → D-051.** v3's cost close (4003 to the sender; a reset only for a refused restore, PY:721-728) becomes §3.5:
  if the doc key's last reset is older than `reset_window`, every socket gets 1013 DOC_RESET and the next sync has a
  new lineage; otherwise only the sender gets 1013 TOO_COSTLY. v3's sender-only rule is not translated: a v2 tab would
  re-send the same state forever (HO:24).
- **Seeding** (replaces `_docForTests` + `Y.applyUpdate`: tc:157, tb:141, tr:2800). The file is created empty; the
  attacker's session sends `Y.encodeStateAsUpdate(base)` in frames of ≤ 4 struct clients, each awaited to its `saved`
  seq. A seed over a limit raises that limit in the test's `YJS_TEST_LIMITS` (C8), and the test says so.
- **Seams.** `_setYjsLimitsForTests({cost})`, `_setBudgetForTests` → `YJS_TEST_LIMITS` at server start (R). Server text
  → `serverText` (ws.ts:193); "same document" (`toBe(doc)`) → same lineage in a fresh sync; `_ownersForTests` → a `u`
  test of `Owners`; assertions on console output are dropped (logs are not pinned).

### 8.1 Per-leaf translation table
**WS-03.** protocol.rs: `parse_client_frame` ← ys:808-814 (parse, type, read-only drop :812/:910, arrays), :843
(ToUint8), :884 (ref), :892 (seq); `sync_msg` ← ys:754-769, `update_msg` ← :788-791, `saved_msg` ← :312-314,
`restored_msg` ← :906, `presence_msg` ← :698; constants ← ys:38-69, :126, yr:15, :62, PY:64-68, WI:46, DY's
FILE_DELETED_REASON. **v3!** WI:66-180 (binary frames; integer seq, WI:160) → not ported; v2 keeps C1, C2, C7.
scan.rs: `scan_update_v1` ← AC:34-107 (scanUpdate), VU:39-49 (deleteSetOk), VU:66-72 (Skip, GC, empty, 2³¹);
`decode_state_vector` ← ys:290-296; `reduce`/`KnownDeletes`: no source (D-049), straddlers as AC:259-267. **v3!** AC's
counts (AC:53-102) and VU's client cap (VU:73-74) count a v3 frame → the reduced update (WS-09). sessions.rs:
`session_keys` ← ys:732-736, PY:635-636 (owner = `sid:<sid>` when the sid matches ys:256, else the socket's UUID);
`SavedSeqs` ← ys:250-282; `session_tag` (C7) ← PY:527-529. limits.rs ← ys:78-81, AC:117-149, VU:26-28, PY:85, :88,
AB:34-47, AP:24; `kills_to_cooldown` 2 (K2); C3's two fields.
- Tests: tac:108-191 (5) → u scan.rs, with a `#[cfg(test)] pub(crate) mod v1w` porting MS:19, :71-123 (`v1`, `strItem`,
  `delItem`), :256-263 (`siblings`, `twoFrame`), :466-482 (`mergePairs`), :574-583 (`mergeBack`) and `serverDoc` as a yrs
  doc of client 1,000,000 (WS-09 reuses it); tvu (26 of 29) → u scan.rs, tvu:120-133 → WS-09; ts:45, :61, :73-118 (GC,
  unreadable, 7 forbidden contents, 5 text-only rules) → u scan.rs. Updates built with `Y.Doc` become yrs-built bytes
  (`offset_kind: Utf16`, fixed client ids).
- Structural: invalid UTF-8 in a string is Malformed (yrs cannot decode it; Yjs substitutes U+FFFD). Unpinned.

**WS-04** is redesigned (R1). Kept from AP/AW: per-document FIFO (AP:235-289); a kill fails the job in flight and loses
every mirror of that process, each reload charged to the killer (AP:190-210) → C5's `Missing{charge_to}`; the first load
is charged to nobody (AP:262-266); shutdown ends every job (AP:386-402); LOAD and APPLY clear pending structs and APPLY
reports them (AW:98-104, :120-126; APPLIED bit0). Tests → `tests/ws_pool.rs`: tap:106 (state equals an in-process doc;
the first apply after `load` is not `Missing`); tap:134 (bit0, then the next apply integrates); tap:169 (`drop_doc`, then
`Missing{charge_to: None}`); tap:194 (mergePairs, oneRangeMerges, mergeBack: `Killed` within deadline + 150 ms or
`Applied` within the deadline, never later, D-046.4); tap:244 (order kept; the next apply returns
`Missing{charge_to: Some("user:attacker")}`); tap:299 (p50 < 20 ms over 200 one-char applies). × tap:116 (validation is
on the actor, WS-09), tap:146 (Yjs wedge, R5), tap:157 (no worker encode, D-048), tap:276 (no heap cap).

**WS-05.** `owner_is_guest_or_unknown` ← ys:129-151; `run`'s guest-cap step ← ys:182-192; `run` ← ys:430-518 without
the socket closes (the actor sends them); `text_hash` ← ys:99-101; `normalize_eol` ← ys:372; `HistoryQueue::save` ←
ys:495-511, `restore` ← ys:534-574 (strict order :563-573). PY:344-347's reset save is a `PersistJob` the actor builds
while clean. Tests: §5.2's list; Phase C adds none. Structural: timers become actor messages.

**WS-06.** §4's rows; the write-failure case swaps the file for a folder on disk, as 70f304b's 4221516 does in
ws-guest-limit, because a Rust HTTP DELETE now closes the tab 1008 first (D-054).

**WS-07.** §4's rows, plus → p:protocol (both targets): ts:611 (oversized non-matching base → sync, no close), ts:620
(matching base accepted), tc:571 (a read-only socket's malformed or long frames close nothing); → p:reconnect (both):
tr:2438-2573 (seeds 1-5, summary) through web-client.ts; a seed failing on Node v2 makes the leaf report `blocked` (Node
is the oracle). × (v3 only): trv:509, :529, :543, :559, :580 (in v2 an undecodable base is ignored, ys:832-841, :913-915);
tr:661-700, :1966-2100, :2397-2414, :2574-2758 (v3 send rule, sv sync, 4002, client wedge). trv:764 restates main's
"cut short" test (§4). Phase C hunks of ws-integration, ws-guest-limit, ws-text-source, ws-editor-binding only switch
to v3 frames: covered by §4.

**WS-08.** route.rs ← yr:26-79, :85-94, and PY:607-612: a writer whose identity fails `admit_connect` gets 1013
SLOW_DOWN after auth and before `Collab::open` (it wins over O1). authorize.rs ← au:18-24, :39-112, PA:17, :69,
:110-113, :117: identity `user:<userId>`, else `user:<link.created_by>` (PY:608); PY:644's `session:` fallback is
unreachable (`created_by` NOT NULL, apps/server/src/db/schema.ts:74-76). presence.rs ← ys:638-705, :796-798, :928-934. mod.rs:
`flush_project` ← ys:580-595, `flush_locked(.., path)` ← DY:471-491, `discard` ← DY:499-510. doc.rs ← ys:195-237,
:360-411 (O2), :413-428 (L2), :597-617 (L4), :624-634 with :161-171 (O1), :918-935 (L1); PY:516-524 (only this
generation's entry is removed); PY:540-552 (Reset: save even if clean, drop, close all 1013); DY's `dropped` (:282, :322,
:514, :676, :879): a discarded document saves nothing, serves no frame, arms no GC. frames.rs ← ys:749-791 (S1, S2),
:800-916 (C1-C9); PY:730-743 (frames of a dropped document or a closing socket are dropped; writers pass `admit_frame`
before parsing); PY:872, :920-928 (after main's apply, a root other than "content" in `txn.root_refs()` → Reset with
DOC_RESET, whatever the window); PY:944-959 (claims committed only for clients present after the apply); PY:993-1005
(each update frame past C3/C4 is charged its time, refused ones too; over 1,000 ms it logs `session_tag`).
- Tests: §4's UNIT_ONLY rows; tau's 3 `shareMinterId` asserts → u authorize.rs; the root net → u frames.rs on a doc fed
  a non-content root directly (ts:391 itself ×: it needs `_setValidatorForTests`); p:shutdown.
- Structural: one actor thread per document instead of one event loop; the closes and their order are the same.

**WS-09.** validate.rs `admit` ← VU:57-102: client cap VU:68-75 on new-struct clients, ownership VU:78-90 with known =
an SV entry (PY:844); content is scan.rs's. Order PY:819-864 (scan error, counts, client cap, ownership, estimate)
except K8. `Owners::commit_claims` ← PY:949-959 (8 per session, oldest first). cost.rs `estimate` ← AC:243-664 on
AC:255-267's sliced view: AC:300-566 → `integration_steps`; AC:568-604 → the list term of `bytes_moved` (24 B per tail
element, plus origin cuts, which no guard covers in Rust); AC:606-660 → `covered`; AC:773-900 → `merge_moves`, counted
per yrs drain (R4); AC:677-750 dropped (R4); AC:205-213 → `Verdict::TooCostly`. Needs C1-C3.
- Tests: u cost.rs (yrs docs, `v1w`): tac:194 (counts only), :217 (hand-built rows), :264, :271-311 (mergeBack(4) leaves 5 blocks in yrs,
  `merge_moves` 0), :313-355, :357-394, :460; u validate.rs: tvu:120-133, ts:31-64 (ownership); p:validation R:
  ts:262-436 but :391 (H1, H2, H3, M4, M1, server client), :437-478, :479-528 (D-033), :550, :565, trv:1051, :1074, tb:368,
  tc:226-296 (twoFrame, chainInGap, rightNullEarlyOrigin, inFrameDeleteSplits, frontSplits, over counts). ×: ts:573.

**WS-10.** budget.rs ← AB:50-271: `admit_connect` = inDebt(null) (AB:248-271: identity debt, cooldown, overload);
`admit_frame` = inDebt(session) with its strike (AB:253-261); `charge` = chargeApplyTime (AB:210-229); `note_kill` =
AB:185-195 (first kill in 5 min: chargeFullCapacity AB:236-240 → SlowDown; second: cooldown → Stop); `charge_rebuild`
(C4) = AB:198-204; sweep AB:111-122; overloadedFor AB:159-167; process bucket AB:125-135; clock injected like AB's
`now` parameters. Tests: tb:171, :218, :251, :273, :317, :388 → p:budget R, each with its `_setBudgetForTests` values
as `YJS_TEST_LIMITS`; tb:273's `overloadedFor` asserts, tb:295's `noteKill`/`inCooldown` asserts, tb:307 → u budget.rs.

**WS-11.** mirror.rs: no source (R1-R3). Resets ← AC:181-203 (claimCostReset, noteCostReset → `Collab.resets`);
PY:721-728 **v3!** → D-051; PY:890-904 (overrun) → `note_kill` and §3.5, no forced reset (R2). Ceilings: R8. Tests →
p:apply-process R: tc:298-308 (estimate-refused or killed); tc:310 in v2 form (junk over the counts resets; a second in
the window closes only its sender; on a server started with `reset_window=1` each one resets); tc:361 (an honest tab with an unsaved
edit gets its text back once; web-client); tc:457 with mergePairs(150,000) killed (every socket 1013, the sender in
debt, the honest tab loses nothing); tr:2834 with `max_new_structs=1` (the tab's 2-struct frame resets the doc, its
restore lands, "XHello worldY" on server and disk); tb:295 (two kills by one identity → its next connect 1013).

**WS-12.** DP:500-524 → projects.rs `delete_file` (:564): `flush_locked` before the read, `discard` after `st.delete`;
DP:274-283 → `delete_project` (:366); DU:57-61 → cleanup.rs:67 and claim.rs:57, `discard` per id after
`remove_project_dirs`; APP:22-23 (redactShareToken) → http/logging.rs `log_requests` (K5). Tests: tdl:92-168 (7) →
p:live-text R (tdl:113's `_openDocKeysForTests` → a fresh sync on a new lineage; tdl:153 through guest cleanup with
`GUEST_CLEANUP_FIRST_RUN_MS`; tdl:163 through the history route); tlg:7, :24 → u logging.rs.

**WS-13.** MS:584-636 (CASES) in `crdt_bench estimate`; MS:638-639 (STEP_NS, MOVE_NS) → C1, per term, integration
steps and merge moves included. tac:194 (timing ratio), :203, :217 (shape rows), :241, :395-432, :522-568 (soundness) → checks in
ws-limits.md: each attack over a limit or killed; honest ≤ ½ limit, except select-all deletes of ≥ 100k structs, which
the reset recovers; estimate ≥ measured cost.

**WS-14.** tc:405-455 (merge-back shapes), tc:519-543 (honest, 8), tb:421-488 (5), tr:2846, :2881, :2918 → p:attack R
or p:latency R, under D-046.4's rule; HO:165-177.

**D-057 leaf** (after wave B): HI:17-163 (splitLines, filePatch, wholeFilePatch) → history/diff.rs; thp:34-210 (9) → u
diff.rs (equality rows against tests/fixtures/jsdiff-vectors.json, timing rows in `--release`). See K7.

### 8.2 Redesigned parts (complete list)
- **R1 worker_threads mirrors** (AP:1-402, AW:1-156) → D-048's process mirror. Validation and estimate move from the
  worker (AW:68-87) to the actor, before `prove`; lineage-hash slots (AP:122-144) → struct-count placement, quarantine,
  LARGE; the `encode` op (AP:349-357, AW:136-145) and `ping` go (syncs encode on main); V8 heap caps (AP:26, :146-150)
  → none, the MemoryLedger bounds memory; one job timer (AP:223-233) → apply 250 ms from PHASE, job 2 s (HO:128-131).
- **R2 integrate guard and pre-image** (AC:902-973, PY:876-904) → the kill deadline. Main never holds part of an update:
  no pre-image save, no forced reset, so a kill within `reset_window` of the last reset closes only the sender (D-051),
  where PY:891-903 always resets.
- **R3 main-thread re-apply** (HO:119, on 9d91e3a) → main applies after the mirror, on its own actor thread (fact 5);
  determinism (fact 4) makes that apply cost what the mirror proved.
- **R4 cost constants on Yjs internals:**

| Phase C | Yjs internal | yrs replacement | `inspect` |
|---|---|---|---|
| MAX_STRUCTS 150k, MAX_DS_RANGES 250k (AC:118-119) | decode + integrate per item, range | the same counts, reduced update | not needed |
| MAX_INTEGRATION_STEPS 1M (AC:121) | YATA scan, Item.integrate | `resolve_conflict` (block.rs:924-983), same loop plus a HashSet insert and a `get_item` search per step | C1 extension |
| MAX_SPLIT_MOVES 250M (AC:127) | array splice per delete-set split | list term (Vec insert, block_store.rs:89, :468; origin splits, store.rs:324) + D-046's string term | exists |
| MAX_MERGE_MOVES 300M (AC:137) | one splice per merge run, merge-backs | `try_squash_with` drains per item merge, per GC run (id_set.rs:475-498, block_store.rs:129-212); insert-set and `merge_blocks` squashes drain per run (block_store.rs:222-252, transaction.rs:1122-1146); no merge-back (`materialize` never queues the pieces, store.rs:302-330) | C1 extension |
| MAX_COVERED_STRUCTS 800k (AC:145) | delete-set visit per struct | delete-set apply (transaction.rs:690-760), GC, squash | exists |
| APPLY_DEADLINE_MS 1,000 (AC:147), 250 (AP:24) | guard; worker timer | 250 ms from PHASE (§3.6 C7) | – |
| STEP_NS 100, MOVE_NS 2 (MS:638-639) | Yjs ns per unit | §3.6 C1, per term | – |

  Copied unchanged (not Yjs internals): 2³¹ and 4 clients (VU:26-28), 8 claims (PY:85), reset window 10 s (AC:149),
  slow log 1 s (PY:88), 5 restores per 10 s, 8 MiB sync buffer, budgets (AB:34-47).
- **R5 wedge detection** (PY:531-534, :906-914; AW:60-62, :94-97) reads Yjs's `_transactionCleanups`, which yrs lacks. A
  yrs panic in the worker ends that process → `Proof::Error` (1008 MALFORMED, mirror reloaded); main is untouched.
- **R6 v3-only code:** WI:66-180, PY:651-685 (resume sync), Phase C yr:17-27 (parseResume), PY:752-758 (64 KiB text cap
  → D-056 drops awareness > 64 KiB: v2 updates are text frames), PY:798-806 (base length cut, 1008 on an undecodable
  base → v2 C4, ys:832-841; PY:796's byte-equal fast path is kept, with the same result).
- **R7 in-process seams** with no Rust counterpart: `_setValidatorForTests` (PY:90-102), `_setPoolForTests`,
  `_docForTests`, `_ownersForTests` → the rules at the top of §8.
- **R8 not in the 5508129 sources** (designed from HO; `swarm/WA-WIRE-a1` @ 9d91e3a is a reference, not a D-059 source):
  size ceilings, the MemoryLedger, quarantine, LARGE placement, idle drops, sync-encode charging (HO:158), live text.

### 8.3 Contract impact
WS-01 is merged (f6b2f9f), so each change amends its stubs:
- **C1** vendor/yrs `inspect`: `BlockInfo` gains `pub gc: bool` (Block::GC; `deleted` stays true), `pub origin:
  Option<(u64, u32)>`, `pub right_origin: Option<(u64, u32)>`, `pub right: Option<(u64, u32)>` (the id of `Item::right`),
  all None for GC; `Inspect` gains `fn root_start(&self, name: &str) -> Option<(u64, u32)>` (the named root's first
  item). A second commit on `yrs-inspect.patch`, with tests.
- **C2** scan.rs: `pub struct Scanned{pub structs: Vec<StructHead>, pub ds: Vec<(u64, u32, u32)>}`; `pub struct
  StructHead{pub client: u64, pub clock: u32, pub len: u32, pub origin: Option<(u64, u32)>, pub right_origin:
  Option<(u64, u32)>, pub deleted: bool, pub utf8_len: u32}`; `Reduced` gains `pub kept: Vec<usize>` (into `structs`).
- **C3** cost.rs: `CostReport` gains `pub integration_steps: u64, pub merge_moves: u64`; `Limits` gains `pub
  max_integration_steps: u64` (1,000,000) and `pub max_merge_moves: u64` (300,000,000), placeholders until §3.6 C2.
- **C4** budget.rs: `pub fn charge_rebuild(&self, identity: Option<&str>, ms: f64)`.
- **C5** pool.rs: `pub async fn apply(&self, doc: u64, identity: Option<Arc<str>>, update: Arc<[u8]>) -> ApplyOutcome`;
  `ApplyOutcome::Missing{charge_to: Option<Arc<str>>}`: the identity whose job killed the process that held the
  mirror; None after a drop or before any load.
- **C6** mirror.rs: `prove(&mut self, update: &[u8], identity: Option<Arc<str>>) -> Proof`; `Proof` gains
  `Missing{charge_to: Option<Arc<str>>}` and derives `Clone`, not `Copy`. On `Missing` the actor times `ensure_loaded`
  (with main's rebuild), calls `charge_rebuild`, and proves once more; a second `Missing` counts as Busy.
- **C7** sessions.rs: `pub fn session_tag(session: &str) -> String` (the first 12 hex digits of SHA-256, PY:527-529).
- **C8** config.rs: `pub yjs_test_limits: String` from `YJS_TEST_LIMITS` (default ""). `Limits::from_config` applies its
  comma-separated `field=value` pairs: field = a `Limits` field name; value all ASCII digits (D-022), in ms for a
  Duration, as that number for an f64; unknown fields and bad values are ignored. Rust only: tests that set it are R.

Nothing else changes: `Verdict`, `admit`, `Owners`, the `Collab` API and `ConnInit.identity` translate as they are.

### 8.4 Corrections to earlier sections
- **K1 (D-052, §3.2; the main one).** Integration steps (AC:300-566) and cleanup merge moves (AC:773-900) are
  translatable through C1, so they are estimated; only merge-backs (AC:677-750) drop, because yrs never merges
  origin-split pieces back. §3.2 gains both terms (C3); §3.6 C1 measures them. Still unestimated: descending origin
  splits (HO:48) and what the 250 ms deadline bounds.
- **K2 (§3.3, limits.rs).** The second kill by one identity in 5 min, not the third, starts the cooldown (AB:189-191):
  `kills_to_cooldown` 2. A first kill charges the session and the identity one full capacity (AB:193, :236-240).
- **K3 (§3.3, §2.3).** The connect check covers writers only and runs before `Collab::open` (PY:607-612). Each writer
  update frame past C3/C4 is charged, refused ones too (PY:814-1005); awareness, read-only frames and C3/C4 exits are
  not (sync encodes: R8). The process overload refusal (AB:159-167) applies at connect and per frame. Budget numbers
  are copied (AB:34-47; they bound measured ms, not Yjs internals): §3.6 C6 checks that honest workloads fit, and
  reports, instead of re-deriving them.
- **K4 (§5.2).** crdt-bench/shapes.ts on main has 8 of MS's builders, and B3's parity tests need the rest. Proposed leaf
  **WS-15 Shapes** (std, B1): owns `apps/server/scripts/crdt-bench/shapes.ts` and ports MS:19-583 verbatim, keeping the
  existing exports; parity imports it by a computed-path dynamic import, as web-client.ts does. Acceptance: `cd
  apps/server && pnpm exec eslint scripts/crdt-bench && node --import tsx scripts/crdt-bench/fixtures.ts "$TMPDIR/cb"
  --force`. WS-13 drops shapes.ts from its owns.
- **K5 (§5.2).** WS-12 also owns `rust-server/src/http/logging.rs` (APP:22-23's redaction; Rust already logs no query
  string, logging.rs:26-36).
- **K6 (§5.2).** C1-C8 need a contract-amendment leaf before WS-03 and WS-04 start. Proposed **WS-01b** (std): owns
  vendor/yrs/src/inspect.rs, vendor/yrs-inspect.patch, config.rs and the signatures in
  ws/{scan,cost,budget,pool,mirror,sessions,limits}.rs; acceptance: WS-01's.
- **K7 (D-057).** The history-diff leaf translates HI:8-163, jsdiff's 100 ms timeout (HI:8) included, which diff.rs
  lacks. A timed-out diff's output depends on speed, so parity pins only diffs that finish.
- **K8 (§2.3 step 3).** Phase C checks the counts before clocks, delete-set order and the client cap (PY:819-860); the
  single scan reports those first, as Malformed. Only a frame that breaks two rules gets another code; accepted, unpinned.
