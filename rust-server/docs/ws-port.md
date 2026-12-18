# The Rust WebSocket (`/ws/yjs`, protocols v2 and v3): how it works

> The Node server was retired in cut-over step 7 (D-229, `docs/phase-r-decisions.md`): it is no longer the
> emergency rollback (a rollback is to a previous Rust image tag). `apps/server` paths below refer to the code
> before that commit (git history).

Wave B ported the collaboration socket from the Node server to `rust-server` (plan:
[ws-port-plan.md](ws-port-plan.md); review fixes: [ws-review-fixes-plan.md](ws-review-fixes-plan.md) and
[ws-review-fixes-plan-2.md](ws-review-fixes-plan-2.md); limits: [ws-limits.md](ws-limits.md)). This page is the
summary for whoever maintains it: the architecture, the protections, where each part was translated from, what
was redesigned and why, every intentional difference from Node v2, which test pins what, the measured acceptance
numbers, and the known gaps. Decision numbers (D-0xx) are in `.swarm/DESIGN.md` on the integration branch; §9 indexes D-092 to D-124 (rounds 3 and 4) in one line each.

## 1. Protocol

The Rust server speaks today's v2 (D-058.1), as `apps/server/src/ws/yjs-server.ts`, `yjs-route.ts` and
`authorize.ts` on `main` implement it: the `?v=2` gate, per-tab `?session=` ids, a lineage per in-memory document,
`seq` on updates, `saved` acknowledgements and `savedSeq`, `missing`/`diskHash` in `sync`, based restores answered
by `restored`, history entries for restores, and the 1013/1008 limits. Updates are Yjs v1 updates as JSON number
arrays in text frames.

Since Stage C the server also speaks v3 (D-211), so it accepts `?v=2` and `?v=3` for one release; any other `v` is
1008 OUT_OF_DATE. A v2 socket is byte-identical to before. v3 uses binary frames (a tag byte, then sections of a 4-byte
big-endian length and bytes; headers are small JSON objects): the server sends one sync (header, update, state
vector) and relays (header, update); a writer sends updates as (header with `seq`, update), or with a `base` for a
restore. A tab that already held the document may reconnect with `lineage` and `sv` and be sent only what it lacks;
the server may always answer with a full sync instead (`full:true`). `saved`, `applied`, `restored`, `presence`,
`awareness` and `recovery` stay JSON text frames. The web client speaks v3 only (D-212): it sends only what changed
(a keystroke is tens of bytes), resumes from its state vector, and closes 4002 for a sync it cannot merge. The tests
that drive the web client run against Rust only (D-213: tests/parity reconnect, reconnect-node-rows, editor-binding,
text-source; Node's copies are skipped). Removing v2 later is the owner's call.

## 2. Architecture (plan §2)

| Part | File | What it does |
|---|---|---|
| Route and socket task | `ws/route.rs` | Authorizes before the upgrade (`ws/authorize.rs`), then one tokio task per socket: a reader that checks sizes before any parse, takes in-flight permits and forwards `DocCmd::Frame`, and a writer that drains the socket's queue and counts its `queued` bytes for the 1013 send rules. Close timeout 30 s (D-075, as Node's `ws`). |
| Collab | `ws/mod.rs` | The registry of live documents (`"<projectId>:<canonical path>"`, D-073), presence, budgets, the apply pool, the memory ledger, the reset LRU and the limits. Every HTTP entry point that touches a live document goes through it. |
| Document actor | `ws/doc.rs`, `ws/frames.rs`, `ws/doc/save.rs` | One OS thread per live document owns the yrs `Doc`, the owners map, KnownDeletes, the version, the mirror handle and the cached sync. All yrs work runs here; timers, saves and history are tokio tasks that post back. |
| Apply processes | `ws/pool.rs`, `ws/mirror.rs`, `ws/worker.rs`, `ws/ipc.rs` | D-048's lockstep mirror: each document has a mirror in a separate process (`typst-editor-server --collab-worker`), which applies a frame first, within the apply deadline; main applies only what the mirror applied. A frame past the deadline kills the process, never the server. |
| Protections | `ws/scan.rs`, `ws/validate.rs`, `ws/cost.rs`, `ws/budget.rs`, `ws/ceilings.rs` | §3 below. |
| Own transport (round 4) | `ws/transport/{mod,io,stream,sink,partial,caps}.rs` | The upgrade for `/ws/yjs` (D-101): axum's handshake checks (copied from axum 0.8.9, MIT) and a manual 101 answer, then tungstenite over a byte-counting IO. Per-permission message limits, partial-frame accounting and budgets (`partial.rs`), fragmented zero-copy writes and the write-stall rule (`sink.rs`, `stream.rs`), and socket caps (`caps.rs`). §3.10-3.12. |
| Allocator trimming | `memtrim.rs` | Linux: a task every 10 s calls `malloc_trim(0)` when the ledger total has fallen 64 MiB below its peak since the last trim (D-123). §3.19. |
| Persistence | `ws/persist.rs`, `ws/doc/save.rs` | Node's save timing (the first change arms one timer), guest caps, history on save, thumbnails. The actor never waits for a project guard (D-043); the save task holds it. On shutdown, D-076 amended and D-084/D-085: recovery files. |

Lifecycle: open (load from disk, build the mirror), live, then unload (GC 60 s after the last socket, or memory
relief with no sockets), reset (§3.5) or discard (the file was deleted, D-058.5). Shutdown (D-025): every socket gets
1001 "Server shutting down", dirty documents are saved (2 s cap), then the pool stops.

## 3. Protections (plan §3; Node v2 has none)

1. **Validation and ownership** (`scan.rs`, `validate.rs`): a whole-frame scan of the v1 layout (1008 "Update could
   not be read"), text-only content (1008 "Update changes something other than the file's text"), the reduce step
   (only what main does not have), and per-session client ownership (1008 "Update contains another tab's changes").
2. **Cost bounds** (`cost.rs`, from `yrs::inspect`, D-053): counts (new structs 150,000, new ranges 250,000), bytes
   moved (list and string terms, EST-1 and D-091), merge moves, covered blocks, integration steps. Values and their
   calibration: [ws-limits.md](ws-limits.md).
3. **The apply deadline** (D-048, D-082): 600 ms from the PHASE report in the apply process
   (`YJS_APPLY_DEADLINE_MS`). Since the split-offset patch, no frame the default limits admit comes near it on the M1
   (the slowest, wideDelete(1.5M), 109 ms); it is the backstop for what the estimate misses.
4. **Budgets** (`budget.rs`, AB:34-47 copied): session 2,000 ms / 200 ms/s, identity 6,000 / 600, process
   10,000 / 700 per core (D-070; `YJS_PROCESS_BUDGET_CORES`). v2 frames are charged their reduce + estimate + apply
   time (D-068.3, `YJS_V2_CHARGE=reduced`); the process bucket charges every frame's full time and sheds the identity
   that spent most in the last 10 s. Every frame is charged, at least 20 µs (D-083.4). Identities are per account,
   per share link (`links:<minter>:<linkId>`, with a parent `links:<minter>` of 4 buckets) and per reader
   (`read:user:<id>`, `read:link:<id>`) (D-086). Strikes (D-074): an identity's first costly frame in 5 minutes resets
   the document, its second closes only the sender and starts a 5-minute cooldown.
5. **Size and memory** (`ceilings.rs`): SOFT 600,663 structs (compaction at a quiet moment), HARD 1,001,105 (growth
   refused); the memory ledger sums every document's estimate plus in-flight and waiting frame bytes against
   `YJS_MEMORY_BUDGET_MB` (1536). Over it, relief unloads documents with no socket, then drops idle mirrors, then
   refuses growth of the largest document. Only document estimates can refuse growth (D-089).
6. **Back-pressure** (D-071, D-083): in-flight permits per socket (16 MiB), document (32 MiB) and process (256 MiB),
   at least 512 bytes per frame, at most 1,024 frames per socket. An honest tab waits; it is never closed for it.
   Env vars: D-090 (`YJS_SOCKET_INFLIGHT_BYTES`, `YJS_DOC_INFLIGHT_BYTES`, `YJS_PROCESS_INFLIGHT_BYTES`).
7. **Awareness** (D-056, D-078): frames over 64 KiB are dropped (not closed); relay is limited by a per-identity
   byte bucket (`YJS_AWARENESS_BURST_BYTES` 8 MiB, `YJS_AWARENESS_REFILL_BYTES` 65,536/s).
8. **Send rules**: a socket that has not read what it was sent is closed 1013 "Too much data waiting to be sent;
   reconnect" past `YJS_SYNC_BUFFER_BYTES` (8 MiB); a presence broadcast allows a member its own connect backlog on
   top (D-087).
9. **Revocation** (D-079, D-088): revoking a share link closes its sockets with 1013 "Access changed; reconnect", and
   no frame of a revoked socket is applied after `revoke_link` returns.

The numbered items above are the wave-B and round-2 protections. Rounds 3 and 4 added the following (the
numbers are constants in the named files unless ws-limits.md lists an environment variable; "Rust-only" means
Node has nothing like it).

10. **Own transport, per-permission limits** (D-101, `transport/`): readers (`read` permission, by user or link)
    get a 256 KiB message and frame limit (over it, 1009); writers keep 8 MiB. Both are known before the upgrade.
    A plain GET still answers a 4xx. The tungstenite read buffer is 16 KiB and `write_buffer_size` is 0 (D-102).
11. **Partial-frame accounting** (D-101, D-121.1/2, `partial.rs`): bytes read since the last delivered message
    are the socket's partial bytes. The first 64 KiB are free; above that the socket draws 64 KiB steps from a
    process budget (256 MiB) and a per-IP budget (16 MiB since D-121.2c; 64 MiB under D-101). A full budget pauses
    reading (TCP back-pressure: an honest upload waits, never fails). **Only Text and Binary messages mark bytes as
    delivered** (D-121.1): Ping, Pong and Close never reset the count, release draws or clear the stall window.
    Drawn bytes are counted in the memory ledger. **Stall rule:** while a frame is partial and the peer is being
    polled, at least 16 KiB per 30 s must arrive, or the connection is dropped with no close frame (the client sees
    1006). **Lifetime:** an unfinished message lives at most 120 s from its first byte, paused or not, and a draw
    that cannot be satisfied evicts a holder whose unfinished message is at least 2 s old (the IP budget first if
    it is the full one): holders progressing under 32 KiB/s over the last 2 s first, from the IP holding the most
    drawn bytes (D-130, D-134.1); among holders progressing at or above that floor, the slowest recent rate first
    (D-208); only if nobody is evictable does the requester wait, and
    waiting counts toward its own 120 s (D-121.2). Control-frame bytes count toward the stall rule (a pinging
    socket can keep a fragment alive only up to the 120 s lifetime).
12. **Fragmented zero-copy writes and the write-stall rule** (D-102, `sink.rs`): a message over 32 KiB goes out as
    Text plus Continue frames split on character boundaries, each a `Bytes` slice of the shared message (never a
    copy). A socket holds at most one fragment beyond the shared message. While output is pending, at least 16 KiB
    per 30 s must be written, or the connection is dropped. D-087's exempt connect backlog is bounded by this.
    Each socket is charged 48 KiB in the ledger.
13. **Shared sync payload** (D-121.4, replacing D-103; `Out::Sync { head, shared, tail }`): the connect sync is a
    per-socket head (the JSON fields before `data`), the document's cached `data` as one shared `Arc<str>`, and a
    static tail. The sink slices the shared part into fragments zero-copy; the shared part is counted once in the
    document's estimate, and per socket only the head, tail and one in-flight fragment are queued.
14. **Socket caps** (D-104, D-121.6, `caps.rs`, checked after `prepare`, held for the socket's life, refused
    1013): 256 per client IP, 64 per identity (shared link identities exempt), and 1,000 per project, which
    counts only link identities (`links:…`, `read:link:…`); owners and collaborators are exempt from the project
    cap (each is bounded by the 64 per identity).
15. **Document caps** (D-104, D-116, D-121.3): live documents are counted under the **shed key** (`user:<id>`;
    the parent `links:<minter>` for all of a minter's write links together; `read:link:<id>`; `read:user:<id>`):
    64 per key (256 for a minter's links and for each read link), never more than a fair share of
    `MAX_LIVE_DOCS / 8` (250 of 2,000). **Headroom:** once the process holds 90 % of `MAX_LIVE_DOCS`, a new
    document opens only for a key holding fewer than 8, so light users can open their files. Joining a live
    document is never refused for the process cap or headroom. Missing-path documents: 4 per reader key and 16
    per writer key. **Eviction (D-121.3):** a document is charged to the key that created it until it unloads;
    at a cap, clean documents with no attached socket are unloaded least-recently-used first (`DocCmd::Evict`)
    instead of refusing; an unedited missing-path document unloads as soon as its last socket leaves. Each live
    document is charged 64 KiB in the ledger.
16. **Presence** (D-105): the list is kept incrementally and the message rebuilt only when it changes. Up to 32
    members every join and leave is broadcast at once (as Node); above that the joiner gets its own list first and
    the rest a trailing broadcast at most every 250 ms. Broadcast time is charged to the process bucket.
17. **The budget index, parents and the reader gate** (D-106, D-115, D-118, D-119, D-094): spend is recorded and
    compared under one key, `shed_key()`; the heaviest-spender question is answered from an exact incremental
    index (a totals map, an ordered set and a lazily drained expiry deque; integer microseconds), not a scan of
    every identity. At most `kills_to_cooldown` kills per link count toward the parent, so cooling a parent takes
    four distinct links. When the process bucket is in debt, the shed identity is the heaviest among keys that sent
    an **expensive** frame in the spend window (predicted above `large_frame_ms`, or a gate-only frame over 25
    ms), and cheap-only senders are shed only when no expensive sender exists; the process bucket is floored at
    −capacity so deep debt clears inside the 10 s spend window (D-119.2). Only an apply's own time is charged
    (D-093.1); the process bucket's capacity is cores × 2,000 ms (D-093.3). **Reader gate:** readers are never
    locked out as a link class (D-094 replaced D-086's read-link cooldown). New reader connects pass a per-client-IP
    bucket (burst 120, 3/s) and are charged to a **reader pool** (25 % of the process bucket's capacity and refill,
    separate from it); they are refused 1013 **only** when the pool is empty or the IP bucket is (D-118.5: not
    because the writers' bucket is in debt). `read:user:` readers keep their identity's debt and cooldown gate.
18. **Frames in flight** (D-117): the decision is to charge a frame in flight 8 × its bytes to the ledger and to
    cap the process in-flight total at `min(configured, memory_budget / 8)`. **At this commit only its third
    item is in the code** (the scan builds its per-struct records once). The first two are not implemented:
    in-flight bytes are still counted at 1× (D-089). See §8.
19. **Allocator trimming** (D-123, `memtrim.rs`; amends D-114): the system allocator is kept (mimalloc raised the
    measured peak 78 % and returned nothing while idle). On Linux a background task checks the ledger every 10 s
    and calls `malloc_trim(0)` when the total has fallen at least 64 MiB below its peak since the last trim; there
    are no per-frame calls. The cut-over sets `MALLOC_ARENA_MAX=2`.
20. **Scan caps and history queue** (D-108.2/3, D-124): the scan aborts with `ScanError::TooLarge` (refused as
    TooCostly) once it holds more than `max(2 × hard_structs, 65,536)` structs or `max(2 × max_new_ranges, 65,536)`
    delete ranges (the floor keeps a tiny configured ceiling enforceable by the ceiling check). The history queue
    holds at most 64 jobs per document; a full queue merges a Save into the last queued Save (old text of the
    first, new text of the last); restores are never merged. D-209: the queued text bytes of ALL documents together are bounded by `YJS_HISTORY_PROCESS_MAX_BYTES`
    (default 128 MiB, counted in the memory ledger); over it a job merges as above or, with nothing to merge into, is dropped
    with a WARN (its text is still saved). Each record's time is charged to the process bucket.
    Frames refused Invalid or TooCostly are charged their full scan (D-108.1).
21. **Trusted proxies** (D-121.5): `X-Real-IP` is believed only when the TCP peer is in `TRUSTED_PROXIES` (IPs and
    CIDRs; default `127.0.0.1,::1`); otherwise the client IP is the peer address (D-118.1). Every caller passes the
    peer: HTTP rate limits, the reader bucket, socket caps and partial budgets.
22. **Atomic writes** (D-108.4, `storage.rs`): every live-file write goes through `DATA_DIR/.write-tmp/` (temp file
    on the same filesystem, mode copied, fsync, rename, directory fsync); `.write-tmp` is emptied at start-up.
    `shutdown_timeout` is 5 s.
23. **Share-link minting** (D-107, D-116; `routes/share.rs`): 60 an hour and 500 a day per account after the
    request validates (429 with Retry-After), and 100 active links per account.
24. **The fifth yrs patch and the estimator** (D-113): the vendored yrs gained the chained-run squash (X0) and the
    surrogate-cut fix (X4); the estimator drops its INTERIM(D-098) terms. X0 is charged `merge_moves` per absorbed
    block, at most 2 × the run's bytes; an in-pair surrogate cut costs what a boundary cut costs. The string term
    carries a walk weight for non-ASCII blocks and the list term includes a frame's own earlier splits (D-098,
    D-100). Calibration: [ws-estimator-r3.md](ws-estimator-r3.md).

25. **Protocol v3** (D-211, `ws/wire.rs`): binary frames with the layout above; the shared full sync is built once
    per document for v3 sockets (D-121.4 for binary: per socket only the head, the tail and one in-flight fragment
    are queued; the v2 JSON cache is separate and lazy, so a v2-only document is unchanged). **Diff sync**
    (Rust-only): a socket's first sync, with a matching lineage and a readable `sv` (at most 4,096 URL-safe base64
    characters, decoded by the scan's own reader, never by yrs), is answered with `full:false` and only the missing
    updates, if that diff is at most 32 KiB (`DIFF_SYNC_MAX_BYTES`, D-226); otherwise, and for every later sync of the
    socket, it is the shared full sync. A diff is private to the socket, never cached, and charged inside the
    connect-sync charge. The sync header is `lineage, full, diskHash?, savedSeq?, missing?, readOnly?, ackApplied?,
    recovery?`; a relay header is `{}` or `{"restore":true,"replaced":<bool>}` where D-204 sends its restore JSON.
    **Apply or close**: a v3 writer's frame with a bad layout, header, `seq` or `base`, or a text frame of type
    "update", closes the socket 1008 MALFORMED (v2 keeps its silent ignores); readers' frames are dropped on both.
    **Charge**: a v3 update frame charges session and identity its own full time (`V2Charge::Full`);
    `YJS_V2_CHARGE` governs v2 sockets only. Message limits are opcode-independent.

### 3.5 Refusals (D-051, D-066.2, D-074)

| Cause | Sender | Other sockets | Document |
|---|---|---|---|
| validation, ownership | 1008 with the reason | – | – |
| cost (count, estimate or kill), HARD, memory; the identity's first strike in 5 min, and no reset of this document in the last 10 s | 1013 "Document reset; reconnect" | the same | saved, dropped; the next open gets a new lineage |
| the same causes otherwise (a second strike, or within 10 s of the last reset) | 1013 "Update too costly to apply; reconnect" | – | – |
| budget (debt, cooldown, process shed) | 1013 "Too many costly changes; slow down" (1008 after 3 in 5 min) | – | – |
| an apply process busy past the job deadline | 1013 "Server busy; reconnect" | – | – |

## 4. Translation map (D-059, plan §8)

**Translated, function by function:**
- Protocol, persistence and close codes from Node `main`: `apps/server/src/ws/yjs-server.ts`, `yjs-route.ts`,
  `authorize.ts` → `ws/route.rs`, `ws/doc.rs`, `ws/frames.rs`, `ws/persist.rs`, `ws/presence.rs`,
  `ws/sessions.rs`, `ws/authorize.rs`, `ws/protocol.rs`.
- Protections from Phase C (`perf/phase-c` @ 5508129): `validate*.ts` → `scan.rs`/`validate.rs`; `apply-cost.ts` →
  `cost.rs` (terms translated where yrs exposes the inputs, K1); `apply-budget.ts` → `budget.rs`; the minter
  identity of `authorize.ts`; the log redaction → `http/logging.rs`; the history-diff bounds with jsdiff's 100 ms
  timeout → `history/diff.rs` (K7).
- `delete-drops-doc` from `fix/delete-drops-doc` @ 70f304b → `Collab::discard` (D-058.5).
- Their tests: `ws-cost.test.ts`, `ws-budget.test.ts`, `ws-reconnect.test.ts`, `apply-cost.test.ts` and the rest,
  as Rust unit tests and the parity files in §6.

**Redesigned (plan §8.2), and why:**
- R1 worker_threads mirrors → D-048's process mirror: Rust has no worker_threads; a process can be killed mid-apply
  without harming the server.
- R2 the integrate guard and pre-image → the kill deadline: main never holds part of an update, so no forced reset
  after a kill.
- R3 main-thread re-apply → main applies on its own actor thread after the mirror.
- R4 cost constants on Yjs internals → recalibrated on yrs (WS-13, EST-1, D-091); merge-back dropped (yrs has none).
- R5 wedge detection reads Yjs internals → a yrs panic ends the apply process (`Proof::Error`).
- R6 v3-only code, R7 in-process test seams (→ `YJS_TEST_LIMITS`, C8), R8 parts designed from the handover (size
  ceilings, the ledger, quarantine, LARGE placement, idle drops, sync-encode charging, live text).
- Review fixes that add mechanisms Phase C did not have (all Rust-only): the in-flight permits and frame floor
  (D-071, D-083), the frame floor charge (D-083.4), 100 ms spend slots (D-083.5), close timeout (D-075, as `ws`),
  canonical paths (D-073), cost strikes (D-074), per-link identities and the minter cap (D-086), the awareness bucket
  (D-078), revocation (D-079, D-088), the presence allowance (D-087), the ledger counting waiting frames (D-089), the
  bounded shutdown guard wait and recovery files (D-076 amended, D-084, D-085).

## 5. Intentional differences from Node v2

| Difference | Decision | Test |
|---|---|---|
| Every protection of §3 (Node v2 has none) | D-048..D-053, D-068, D-070, D-071, D-082, D-083, D-086, D-089 | validation, budget, apply-process, attack |
| v3 (binary, incremental) is accepted alongside v2; `?v=3` can resume with a diff sync of at most 32 KiB; v3 writers are closed 1008 for unreadable frames; v3 relays carry the restore flags in their header | D-211, D-226 | v3.test.ts (Rust only) |
| Live text: HTTP reads of an open, dirty document see its unsaved text | D-054, D-058.2 | live-text.test.ts |
| Deleting a file or project drops its live document (1008 "This file was deleted") | D-058.5 | live-text.test.ts |
| One document per canonical path: aliases (`a//b`, `./a`) merge | D-073 | live-text.test.ts, `rf02_socket.rs` |
| SIGTERM: sockets get 1001, dirty documents are saved (Node drops sockets, loses up to 5 s of edits) | D-025 | shutdown.test.ts |
| A save that cannot take the project guard within 1 s at shutdown writes a recovery file, never the live file | D-076 amended, D-084, D-085 | shutdown-recovery.test.ts, `rf2_recovery.rs` |
| Revoking a share link closes its sockets (1013 "Access changed; reconnect"); nothing applied after | D-079, D-088 | `rf05_access.rs`, `rf2_access.rs` |
| Awareness frames over 64 KiB are dropped; relay is byte-limited per identity | D-056, D-078 | protocol.test.ts, budget.test.ts |
| Presence broadcasts are checked against the send rule, past each member's own backlog (Node never checks) | D-087 (replaces D-081) | attack.test.ts, `rf2_presence.rs` |
| A frame with no update is charged at least 20 µs | D-083.4 | `rf2_actor.rs` |
| Own transport: readers' frames capped at 256 KiB, partial frames budgeted, stalled reads and writes dropped (no close frame), unfinished messages end at 120 s | D-101, D-102, D-121.1, D-121.2 | resources-transport, resources-partial, resources-sync |
| Socket caps (256 per IP, 64 per identity, 1,000 link sockets per project) and live-document caps by shed key with fair share, headroom and eviction | D-104, D-116, D-121.3, D-121.6 | resources-caps, resources-open |
| Reader connects are gated per client IP and by a reader pool; `read:link:` has no cooldown | D-094, D-115, D-118 | budget.test.ts |
| `X-Real-IP` is trusted only from `TRUSTED_PROXIES` | D-121.5 | Rust unit tests (`security`, `config`), resources-caps |
| Presence broadcasts coalesce above 32 members | D-105 | Rust unit tests (`presence`) |
| Share-link minting is rate-limited per account, and active links capped | D-107, D-116 | share-mint-limit.test.ts |
| Live-file writes are atomic (temp file, fsync, rename) | D-108.4 | Rust unit tests (`storage`, `persist`), save.test.ts |
| RSS is trimmed on Linux after large releases | D-123 | resources-rss.test.ts (Linux, final run), Rust unit test `memtrim` |
| A non-reading socket is dropped 30 s after our close frame (as Node's `ws` closeTimeout) | D-075 | `rf02_socket.rs` |

## 6. Test map

| File | Pins |
|---|---|
| `tests/parity/test/ws/connect.test.ts` | the handshake: `?v=2`, authorization, `sync`, 1008 reasons, file states (Node and Rust) |
| `protocol.test.ts` | v2 frames: restores and their history, full-sync limits, malformed and incomplete updates, awareness relay, the restore budget (Node and Rust) |
| `sessions.test.ts` | sessions, `saved`, `savedSeq`, `diskHash` (Node and Rust) |
| `save.test.ts` | the save timer, guest caps, write failures, GC, history on save (Node and Rust) |
| `reconnect.test.ts` | the real web client never doubles text across reconnects; Phase C's five random-typing seeds (Node and Rust) |
| `live-text.test.ts` | live text, delete-drops-doc, push flush order (Rust-only rows marked) |
| `shutdown.test.ts` | SIGTERM: 1001 and the flush (Rust; Node's row documents its loss) |
| `shutdown-recovery.test.ts` | a real SIGTERM while a GitHub pull holds the guard: the recovery file, the live file unchanged, the startup WARN (Rust only) |
| `validation.test.ts` | validation, ownership, cost refusals per term, D-064/D-082.2's delete-split rows (Rust only) |
| `budget.test.ts` | the budgets over sockets: shared buckets per account, process shed, cooldown, per-link and read identities (D-086); the reader gate: readers are never locked out as a link class (D-094 amended, D-115, D-118) (Rust only) |
| `apply-process.test.ts` | the kill and its closes, the other document through a kill, an honest restore after a reset, SOFT compaction (Rust only; the three kill rows are debug-only, D-091.3) |
| `attack.test.ts` | every attack shape of `shapes.ts` at the default limits (outcome and bound per shape), the honest tabs on the same and on another document, wideDelete(3M) at HARD, the empty-frame flood (D-083), link strikes (D-086/D-074), a join and a downloading member (D-087), memory relief in order and in-flight bytes that never refuse growth (D-089); on the release build, honest heavy rows at default limits (I12a) |
| `resources-transport.test.ts` | per-permission limits: a reader's 300 KiB frame closes 1009, a 70 KiB one does not, an owner's 8 MiB frame is accepted, a plain GET is a 4xx (Rust only) |
| `resources-partial.test.ts` | stalled partial frames are dropped within the window while an honest reader syncs; H1 (control frames between fragments) and H2 (both budgets over-subscribed, an honest writer on another IP still relays) (Rust only); two RSS rows in the final run (`PARITY_FINAL_RUN=1`) |
| `resources-sync.test.ts` | the write-stall rule: sockets that never read a 2 MB document are dropped, an honest reader or writer gets it all; two rows in the final run (RSS, HEAVY_EXCLUSIVE) (Rust only) |
| `resources-caps.test.ts` | socket caps: the 257th socket of one IP and the 65th of one account get 1013, link sockets from distinct IPs are admitted; 1,000 idle read-link sockets' RSS in the final run (Rust only) |
| `resources-open.test.ts` | document caps in the open path: four missing documents per reader (the fifth 1008), a minter's links share one key with 16 missing documents, a key releases a document when its sockets detach (Rust only) |
| `resources-rss.test.ts` | D-123: 20 documents opened and closed, RSS back within 40 MB of idle (Linux, release, final run only) |
| `../share/share-mint-limit.test.ts` | 60 mints from one account, the 61st is 429 (Rust only) |
| `latency.test.ts` | keystroke round trips on a V2_MAX document with and without an attacker; the sustained multi-identity attack at a VPS-like slowdown, budget cores 2 and 4, with an in-flight flood (N4) (release build, `PARITY_WS_LATENCY=1`) |

Rust unit tests: `ws/*/tests` and the `#[cfg(test)]` modules of each file; the review-fix rows are named
`rf0N_*` (round 1) and `rf2_*` (round 2): `route/tests/rf2_socket.rs` (frame floor, in-flight caps, waiting bytes),
`rf2_presence.rs` (D-087, D-088.1), `rf2_access.rs` (D-086, D-088), `rf2_pool.rs` (E1: a real pool),
`doc/tests/rf2_actor.rs` (D-083.4, D-088.3, N10), `rf2_budget.rs`, `rf2_recovery.rs` (D-084, D-085). Round 3-4 unit rows live beside their code: `ws/transport/*` (partial, caps, sink, stream), `ws/budget.rs`
(the index, parents, the reader gate), `ws/mod.rs` and `ws/doc/` (document caps, eviction), `ws/presence.rs`,
`ws/scan.rs` and `ws/validate.rs` (scan caps), `ws/cost.rs` (estimator, D-113), `storage.rs` (atomic writes),
`memtrim.rs` (a Linux-only RSS test, run by CI's Linux job) and `routes/share.rs` (mint limits). The six
history-diff timing tests (`history/diff/bounded_tests.rs`) run on the release build only (CI job `parity-release`).

## 7. Acceptance measurements (WS-14)

Machine: Apple M1 Pro (8 cores, 16 GB), macOS, 2026-12-18. Every number below is from the **release build**
(`PARITY_RUST_PROFILE=release`) under `HEAVY_EXCLUSIVE=1 bash .swarm/heavy.sh` (no other heavy job on the machine),
1-minute load average 1.35 at the start of the `test/ws` run, 2.59 after it, 5.18 after `latency.test.ts` (the load
the tests themselves make). Re-run: `cd tests/parity && PARITY_WS_REPORT=/tmp/ws.txt PARITY_TARGET=rust
PARITY_RUST_PROFILE=release pnpm exec vitest run test/ws/` and, for §7.4-7.5, `PARITY_WS_LATENCY=1` on
`test/ws/latency.test.ts`; the report file collects the lines quoted here.

### 7.1 The I12a release run (`test/ws`, default limits)

310 passed, 6 skipped, **1 failed** (the memory row's RSS bound, §7.3). Skipped: the three apply-process kill tests
(debug-only: their `YJS_TEST_APPLY_DELAY_MS` hook is compiled only with `debug_assertions`, D-091.3) and the three
`latency.test.ts` rows (run separately, §7.4-7.5). `shutdown-recovery.test.ts` passed. The debug build: 311 passed,
5 skipped (latency, and the two release-only I12a rows), the same memory row failed. The six history-diff timing tests,
ignored in debug builds, ran on the release build: `cargo test --release --lib history::diff::bounded_tests`, 12
passed, 0 ignored (CI's `parity-release` job runs the same).

Honest heavy work at the default limits (I12a), none refused:
- a replace-all of 9,739 "foo" (first to last, one transaction) on a 1 MB document fragmented by 10,000 edits: frame
  0.84 MB, sent to saved 261 ms (the save debounce is 200 ms here);
- 60 s of whole-state typing on a V2_MAX document (200,682 structs, frames of 7.82 MB of JSON, one keystroke at most
  every 100 ms): 290 keystrokes, round trip p50 58.7 ms, p99 126.5 ms, max 234.5 ms, never closed.

### 7.2 Attack shapes (`attack.test.ts`, default limits)

Time from the attack frame's send to the sender's close, or for "applied" to its `saved` (which includes the 200 ms
save debounce). Bound per row: 600 ms + 3 s.

| Shape | Outcome | By | ms |
|---|---|---|---:|
| zero-length delete range | malformed (1008) | validation | 4 |
| two-frame siblings N=2k | refused, reset | integration steps | 7 |
| accumulated siblings 100 × 200 | refused, reset | integration steps (a later frame of 100) | 1,528 |
| chain-in-gap N=5k | refused, reset | integration steps | 13 |
| rightOrigin null, early origins N=2k | refused, reset | integration steps | 273 |
| deleteSplits(500k) | refused, reset | range count | 121 |
| frontSplits(30k, 30k) | applied | under every limit | 310 |
| inFrameDeleteSplits(50k) | applied | under every limit (D-082.2) | 408 |
| inFrameDeleteSplits(150k) | too big (1009) | the 8 MiB message cap | 2,130 |
| twoFrameDeleteSplits(50k) | applied | under | 354 |
| deletedChain(150k) | applied | at the struct cap | 431 |
| mergePairs(150k) | applied | merge moves under the cap | 463 |
| mergePairs(150k + 2) | refused, reset | new structs | 81 |
| oneRangeMerges(75k, 150k) | refused, reset | merge moves | 166 |
| exactRangeMerges(100k, 400k) | refused, reset | merge moves | 261 |
| mergeBack(150k) | applied | under | 521 |
| descendingOriginSplits(50k) | applied | string term (D-091) | 345 |
| bisectingOriginSplits(50k) | applied | string term × log2 (D-091.2) | 349 |
| last-to-first replace-all 10,000, fresh 1 MB | applied | under (D-091) | 266 |
| wideDelete(300k) | applied | covered, under HARD | 280 |
| wideDelete(3M) seeding | stopped at HARD (here 200,000 via `YJS_TEST_LIMITS`, which shrinks time only) | HARD | – |

No row was killed: at the default limits nothing admitted comes near 600 ms on the M1. Every refusal reset the
document once, every socket of it got the reset, the honest tab on the same document reconnected with all it had sent
and its restore landed. The honest typist on another document typed through the whole file: 560 keystrokes, p50
0.6 ms, p99 32.8 ms, max 129.4 ms. Round-2 rows: the empty-frame flood (120,000 empty frames in 656 ms) was closed
1013 "slow down" with no RSS growth (825.4 → 825.5 MiB on that server); link A's first costly frame reset the
document, its second (another holder, another document) closed only the sender 1013 "Update too costly to apply" and
started the link's cooldown, and link B of the same minter kept editing; a member still downloading a 7.2 MB sync was
not closed by three joins.

### 7.3 Memory (`attack.test.ts`, the last describe)

- **Relief order: met.** Budget 45 MiB (`YJS_MEMORY_BUDGET_MB`), documents of 20k (A, no socket), 40k (B, open) and
  50k structs (C, open). C's install went over budget and relief unloaded A (its next open has a new lineage); C then
  grew 9 frames of 2,000 inserts, was refused (reset) on the 10th; B was never refused or reset.
- **RSS bound: not met.** The row bounds RSS (server plus apply processes) by the idle server's RSS + the budget ×
  1.6 (C5: RSS is 1.45-1.55 × the heap). Measured at the refusal: release 56.8 + 42.9 = **99.7 MiB against a limit of
  83.9** (idle 11.9 MiB; 1.95 × the budget over idle); debug 49.2 + 43.6 = 92.8 against 87.0 (a second debug run, with the
  baseline taken after both apply processes had spawned: 111.5 against 106.4). The apply processes alone hold 41-47 MiB for mirrors whose estimate is half the ledger's. So RSS runs about
  2 × the ledger's estimate at this scale: either `bytes_per_struct` (heap, from `crdt_bench`) under-counts what a
  document costs in the server and its mirror (allocator slack, the cached sync, parse buffers), or the margin is
  wrong. Not loosened: the planner decides (re-measure RSS per document in the server, or state a larger margin).
- **In-flight bytes never refuse growth (D-089): met.** Budget 40 MiB, `YJS_PROCESS_INFLIGHT_BYTES` 64 MiB, four
  sockets streamed 1,880 MiB of 8 MiB frames without an update (two ignored, two oversized awareness) for 15 s; the
  honest document grew 24 frames, none refused, same lineage; RSS peak 139.3 MiB against a limit of 204.1 (idle +
  budget × 1.6 + 2 × the in-flight cap).

### 7.4 Keystroke round trip on a V2_MAX document (`latency.test.ts`, 1×)

Bound (HO item 2): p99 ≤ 400 ms for an honest typist on another apply process than the attacker. 200,221 structs,
whole-state frames of 7.81 MB of JSON, one keystroke at most every 50 ms. Without an attacker: n 81, p50 59.5 ms, p99
108.0 ms. With one attacker sending mergePairs(150k) on fresh documents (6 applied, each 1.2-1.4 s from send to saved):
n 80, p50 61.6 ms, p99 103.0 ms. **Met.**

### 7.5 Sustained attack at a VPS-like slowdown (D-069.2, D-070, N4)

Method: the server runs under `taskpolicy -c background` (macOS), which its apply processes inherit; it clamps every
thread to the efficiency cores. Measured: one busy thread runs 3.65× slower than unclamped, four concurrent ones 4.81×
each; the clamped box's capacity is 1.61 CPU-s/s (8 clamped spinners). `YJS_APPLY_WORKERS=2` (what auto gives on 4
cores). Three honest typists on documents of 10k structs (whole-state frames of about 400 KB, one keystroke every
100 ms) on apply process 0, one more on process 1 with the attackers; 6 attacker identities sending mergePairs(150k)
on fresh documents continuously (see the header of `latency.test.ts`: since D-091 no admitted frame is
deadline-hitting at 1×; at this slowdown 1-2 were killed at 600 ms), and 3 identities streaming 8 MiB frames without
an update (N4). 60 s.

| | `YJS_PROCESS_BUDGET_CORES=2` | `=4` |
|---|---|---|
| Honest typists, before the attack | p50 18.1 ms, p99 53.1 ms | p50 17.4 ms, p99 61.2 ms |
| Honest typists, during (one account for all typists, as committed) | p50 37.1 ms, **p99 385.8 ms**, max 396.4; **all three closed 1013 "slow down"** (n 111) | p50 50.4 ms, **p99 400.6 ms**, max 409.5; **all three closed 1013 "slow down"** (n 240) |
| Honest typists, during (diagnostic re-run, one account per typist, not committed) | p50 45.9 ms, **p99 822.8 ms**, max 1,521.8; none closed (n 1,160) | p50 48.0 ms, **p99 515.6 ms**, max 1,335.8; none closed (n 1,208) |
| The typist sharing the attackers' apply process | p99 2,934.9 ms; closed "slow down" | p99 2,699.8 ms; closed "slow down" |
| Attack attempts | applied 22, frame refused 43, connect refused 85, killed 2 | applied 18, frame refused 52, connect refused 74, killed 1 |
| N4 flood | 8,328 MiB streamed; 78 closes "slow down" | 7,816 MiB; 43 closes |
| First budget refusal of an attack frame | 1.8 s | 1.7 s |
| Server CPU, % of the clamped box | ≥ 95 % from the 1st second, 95-136 % throughout | the same, peak 125 % |

**Not met.** (1) The box is saturated from the first second, before the first budget refusal (1.7-1.8 s), at both
values: the clamped box (1.6 CPU-s/s) is smaller than the process bucket's refill at 2 cores (1,400 ms/s of frame
time, which under CPU contention is mostly wall time waiting for a core), so shedding cannot start before saturation
here. (2) With all honest typists under one account (the committed test), that account is the heaviest spender in the
last 10 s and the process shed closes its tabs; with one account per typist (a diagnostic re-run) nobody honest is
closed, but p99 is 516-823 ms, over the 400 ms bound. (3) A typist on the attackers' apply process is charged the time
its frames wait behind their applies and is shed too. Cores 4 gave the better honest p99 in both runs; cores 2 sheds
more connects. The numbers do not justify either value on latency alone; D-070's addendum (2 on the shared VPS) rests
on the other services' share of the box. Whether the emulation (all threads on the E-cores) is a fair 4-core VPS, and
whether shedding should charge queue time, are the planner's questions.

## 8. Known gaps and follow-ups

| Gap | Risk |
|---|---|
| The ledger gaps of wave B (an actor's read failure joining presence briefly; an attach during an Unload relief closing 1001; relief reusing Shutdown/QuietTimer) | Fixed in review round 1 (M3: a refused open answers `Refused` and never joins presence; M2: the actor unloads only with no sockets, as a Gc ending, and relief posts QuietTimer). Listed so nobody looks for them. |
| M6 (the live-file write is not atomic) | **Fixed** in round 4 (D-108.4, §3.22). |
| M8 (no socket or live-document cap; a sync copy per socket; readers opening missing files) | **Fixed** in round 4 (D-104, D-116, D-121.3, D-121.4; §3.13-3.15). |
| D-208 residual: an attacker set whose every IP trickles faster than an honest upload's recent rate can still evict that upload (partial eviction) | It costs the attacker (number of IPs x the honest rate) of real bandwidth; the client reconnects and resends. |
| D-086: holders of the same share link share its cooldown | One misbehaving holder of a widely shared link cuts off its other holders for 5 minutes (the owner's accepted trade-off; per-session strikes would make resets unlimited). |
| N4: in-flight semaphores are FIFO, so a keystroke can wait behind 8 MiB acquires | Measured in §7 (latency.test.ts, sustained-attack rows): small at the defaults. |
| Non-ASCII string walks cost about 0.8 ns/B, 30× the bytes-moved k (ws-limits.md, split-offset section) | A 6 MB 2-byte block cut 150k times walks about 45 ms at 1×: well inside the deadline, but the string term under-predicts it. A walk weight is the planner's call. |
| D-068.4 follow-ups: a cheaper v2 frame parse, a yrs patch batching block-list inserts, warming KnownDeletes at load | v2's whole-state frames make every honest keystroke on a V2_MAX document cost about 50 ms of parse and scan. |
| In-app notice of a recovery file | Fixed (D-202): the owner and account collaborators see a notice in the editor, with download and discard; share links and readers do not. The startup log lines remain. |
| Link expiry and max uses are checked at connect only (as Node); there is no collaborator-removal route | An expired link's open sockets stay until they reconnect. |
| D-117 (frames in flight counted at 8 × in the ledger; the process in-flight cap `min(configured, memory_budget / 8)`) is decided but **not in the code at this commit** (only the scan's single record build, D-117.3, is) | Parse, scan, reduce and estimate hold about 7 × a frame's text, so a burst of large frames can exceed the budget while only 1 × is counted; the in-flight semaphore (256 MiB) is the only bound. |
| A single offline merge of tens of thousands of fragments can be refused (D-119, D-120) | The web client (W-1) stops after 3 consecutive refusals of a local send of at least 256 KiB and offers the tab's text for download; HTTP autosave stays off. A tab detached at the third refusal is not offered the text. Node without Phase C applies such a merge slowly. |
| A writer alternating edits and non-reading connects pins memory for up to one stall window (D-109) | Visible to the ledger through the shared sync message (D-121.4). |
| v3 sends incremental updates, so a keystroke is tens of bytes (the whole-state client is gone, D-212) | v2 stays accepted for one release: tabs opened before the deploy keep working until they reload. Removing v2 is the owner's call. |
| Counting the scan's vectors in the ledger (D-108.3, D-109) | Scan memory is bounded by the scan caps (D-124) but not counted. |
| The allocator trim has no environment variable yet (`memtrim.rs`: 64 MiB from peak, 10 s) | Tunable only by rebuilding. |

## 9. Decisions index, D-092 to D-124

One line each; the text is in `.swarm/DESIGN.md`.

- **D-092** the memory ledger counts a loaded mirror's estimate again (every live document exists twice).
- **D-093** charge only a frame's own apply time; place expensive frames (above `large_frame_ms`, 25 ms) on LARGE slots; process bucket capacity cores × 2,000 ms.
- **D-094** readers are never locked out as a link class: per-IP connect bucket (burst 120, 3/s, amended for NAT) and a reader pool of 25 %; replaces D-086's read-link cooldown.
- **D-095** `Flush` carries the caller's owned project guard, never a bare bool.
- **D-096** one pending `saved` ack per socket (coalesced); a socket queueing past `sync_buffer_bytes` is closed 1013; empty verdicts pay the 20 µs floor.
- **D-097** at most `kills_to_cooldown` kills per link count toward the parent; shedding compares parents.
- **D-098** string walk weight for non-ASCII blocks and the frame's own earlier splits; interim X0/X4 charges (removed by D-113).
- **D-099** the final save also writes the live file if the guard frees; recovery expiry by file-name timestamp, orphan sidecars reported, no recreated project directories, no symlink following.
- **D-100** R3-A's two changed assertions (replace-all headroom ×8, the walk weight in the helper) accepted; the `bytes_moved` refit waits for PERF-1.
- **D-101** own WebSocket transport: manual upgrade, per-permission limits, partial-frame budgets, stall rule.
- **D-102** 16 KiB read buffer, 32 KiB zero-copy fragmented writes, write-stall rule, 48 KiB per socket in the ledger.
- **D-103** one shared sync message per document state (replaced by D-121.4).
- **D-104** socket caps (256 per IP, 64 per identity, 1,000 per project) and document caps (4 missing per reader, 64/256 per identity, 2,000 per process, 64 KiB per document).
- **D-105** presence kept incrementally, coalesced above 32 members (250 ms).
- **D-106** an exact incremental index (totals, ordered set, expiry deque) for the heaviest identity.
- **D-107** share-link minting limited to 60 an hour and 500 a day per account (429).
- **D-108** minors: full scan charge for refused frames, history queue of 64, scan caps, atomic live-file writes (`.write-tmp`), 5 s shutdown timeout.
- **D-109** follow-ups and accepted residuals (read-only reconnect diff, glibc retention, a writer pinning memory for a stall window, the scan vectors).
- **D-110** speed mode: up to 4 agents, function-level ownership, no local full verification.
- **D-111** PR candidates are squash commits; PR #12 is squash-merged into main.
- **D-112** the fixed verification plan: per-leaf checks, CI for the full suite, one final release run.
- **D-113** the fifth yrs patch (X0, X4) merged; the interim charges removed.
- **D-114** global allocator mimalloc (reverted by D-123).
- **D-115** the shed key; the reader pool as a separate budget; `read:user:` readers keep the debt gate.
- **D-116** document caps keyed by the shed key with fair share (MAX_LIVE_DOCS / 8) and headroom (90 %, 8); 16 missing paths per writer; 100 active links per account.
- **D-117** frames in flight counted at 8 × in the ledger and a smaller process in-flight cap (not in the code at this commit).
- **D-118** client IP from the peer address; the reader gate depends on the pool and IP bucket only, not on process debt.
- **D-119** shed expensive senders first, floor the process bucket at −capacity, measure latency from a quiet client; the `baseFrames` install ratified.
- **D-120** the web client stops after 3 consecutive cost refusals of a local send of at least 256 KiB and offers the tab's text (W-1).
- **D-121** H1 only Text and Binary deliver partial bytes; H2 a 120 s lifetime, eviction, 16 MiB per IP; H3 creator charging and LRU eviction of clean documents; H4 shared sync payload; H5 `TRUSTED_PROXIES`; H6 the project cap counts link sockets only.
- **D-122** the shared-process kill row pins `large_frame_ms` (test setup, not a loosened bound).
- **D-123** keep the system allocator; `malloc_trim` on Linux after large releases; `MALLOC_ARENA_MAX=2`.
- **D-124** the scan caps have a floor of 65,536.

## 10. Round 3-4 measurements (final release run)

Every number below comes from the single final release run (D-110.5, D-112), one build, HEAVY_EXCLUSIVE, a quiet
machine, and is written here after it. Until then each is a placeholder; earlier numbers in §7 predate rounds 3
and 4 (and the allocator question) and are superseded by them.

Measured 2026-12-18 on the macOS M1 (8 cores), release build of the integration tip, each row once under
HEAVY_EXCLUSIVE, 1-minute load below 8 before each row (2.7-7.1). The latency rows ran under the `taskpolicy -c
background` emulation of a 4× slower VPS, measured at 3.64× (one thread) and 3.73× (four threads); every other row
ran at the machine's own speed. RSS figures are macOS's allocator; Linux RSS comes from the VPS rehearsal.

| Row | Bound | Result |
|---|---|---|
| Honest keystroke round trip with a sustained attack, budget cores 2 and 4, at 4× (`latency.test.ts`) | p99 ≤ 400 ms, no honest tab shed | **Known limit, accepted (D-128): the p99 bound is not met** (honest typists stay connected, no 1013; p50 37-45 ms, ~40 ms after the attack; production Node has no such protection; follow-ups: per-identity fair queueing in apply slots and the actor mailbox, earlier shedding at higher core counts, re-measure on the real 2-core VPS). Cores 2: p99 587.0 ms (p50 37.4, max 2202; before the attack p99 38.4), no honest tab shed, first budget refusal at 7.2 s, box first ≥ 95 % at 38 s; load 2.74 → 5.33. Cores 4: p99 976.5 ms (p50 45.3, max 2051), no honest tab shed, first refusal at 30.1 s, box never ≥ 95 % (peak 93 %); load 4.59 → 6.48. Slowdown measured 3.64× (one thread), 3.73× (four) |
| One honest heavy burst at 4× on an idle server (undo select-all 50k, 10k replace-all, large paste) | no process shedding, no 1013 | Met at cores 2 and 4 (passed; vitest hid the passing rows' timings). Same run and slowdown as above |
| D-092 memory row (RSS bound idle + budget × 1.6) | met | Met: budget 45 MiB, RSS (server + apply processes) idle 12.2 MiB, at the refusal 41.6 + 32.1 = 73.7 MiB ≤ limit 84.2 MiB; growth refused after 9 frames. Load 6.38, no emulated slowdown |
| Attack rows (`attack.test.ts`) at the default limits | per row in §7.2 | Met: 29/29 rows (load 6.38, no emulated slowdown). Slowest applied row mergeBack(150k) 516 ms to outcome; other-document typist p99 19.0 ms, max 400.4 ms; empty-frame flood closed 1013 after 110,000 frames in 650 ms; in-flight row peak RSS 101.3 MiB ≤ 204.1, no honest growth refused; I12a replace-all 272 ms, V2_MAX typing p99 82.7 ms |
| RSS after a spike (`resources-rss.test.ts`, Linux) | at most idle + 40 MB | Not run: Linux-only, skipped on the macOS final run; comes from the VPS rehearsal |
| 100 stalling 8 MiB frames (`resources-partial.test.ts`) | RSS growth ≤ 256 MiB + 20 MB | Met (passed; the row prints no number), load 7.10. **H1 (fragments + pings), D-128 bound 128 MB (measured, R7-PD): met.** Growth 80-100 MB at 100 sockets (earlier run 97,157,120 B); live heap +27-30 MiB within the budgets, the rest is macOS allocator retention after the eviction burst |
| Write-stall RSS and 1,000 idle read-link sockets (`resources-sync.test.ts`, `resources-caps.test.ts`) | per file | Met. 200 never-reading writers: 64,672 → 76,736 KiB (+11.8 MiB ≤ 60 MB); 50 never-reading readers: 104,976 → 91,184 KiB (no growth); load 5.91. 1,000 idle read-link sockets ≤ 64 MiB (passed; no number printed), load 6.74 |
| 32 frames of ~7 MB in flight (`resources-inflight.test.ts`, D-117) | RSS ≤ idle + budget × 1.6 (D-128, D-092's approved bound); every frame saved | Met: all 32 saved, peak 2,010 MB against 2,473 MB at the 1536 MiB budget. (The first run saved 1/32, peak 123.5 MB; fixed since, D-125/D-126.) Documents' real memory exceeds the ledger's per-struct estimate by ~25% on macOS: re-measure bytes_per_struct with allocator slack on Linux after cut-over |
| Rust release tests (`--ignored`) | per test | Met: D-106 admit at 50k identities < 20 µs (10,000 admits and setup in 0.03 s, so ≤ 3 µs each); R3-C1 X1 1M no-op frames RSS 12,704 → 24,032 kB (+11.1 MiB ≤ 30 MB); RF2 busy + empty flood: writer 8M frames in 213 ms, reader control 251 ms, LiveText answered, no closes. Load 3.45-3.72 |
