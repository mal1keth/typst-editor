# The collaboration WebSocket (`/ws/yjs`, protocols v2 and v3): how it works

The architecture, the protections, why it is built this way, the measured numbers and the open points. The limits and
their calibration are in [ws-limits.md](ws-limits.md). D-numbers are in
[`docs/phase-r-decisions.md`](../../docs/phase-r-decisions.md).

## 1. Protocol

v2 (D-058.1) has the `?v=2` gate, per-tab `?session=` ids, a lineage per document (kept over restarts, D-512),
`seq` on updates, `saved` acknowledgements and `savedSeq`, `missing`/`diskHash` in `sync`, based restores answered
by `restored`, history entries for restores, and the 1013/1008 limits. Updates are Yjs v1 updates as JSON number
arrays in text frames.

The server also speaks v3 (D-211): it accepts `?v=2` and `?v=3`; any other `v` is 1008 OUT_OF_DATE. v3 uses binary frames (a tag byte, then sections of a 4-byte
big-endian length and bytes; headers are small JSON objects): the server sends one sync (header, update, state
vector) and relays (header, update); a writer sends updates as (header with `seq`, update), or with a `base` for a
restore. A tab that already held the document may reconnect with `lineage` and `sv` and be sent only what it lacks;
the server may always answer with a full sync instead (`full:true`). `saved`, `applied`, `restored`, `presence`,
`awareness`, `peers` (D-502) and `recovery` are JSON text frames. The web client speaks v3 only (D-212): it sends only what changed
(a keystroke is tens of bytes), resumes from its state vector, and closes 4002 for a sync it cannot merge. v2 is kept for
tabs opened before v3 was deployed; removing it is the owner's call.

## 2. Architecture

| Part | File | What it does |
|---|---|---|
| Route and socket task | `ws/route.rs` | Authorizes before the upgrade (`ws/authorize.rs`), then one tokio task per socket: a reader that checks sizes before any parse, takes in-flight permits and forwards `DocCmd::Frame`, and a writer that drains the socket's queue and counts its `queued` bytes for the 1013 send rules. Close timeout 30 s (D-075). |
| Collab | `ws/mod.rs` | The registry of live documents (`"<projectId>:<canonical path>"`, D-073), presence, budgets, the apply pool, the memory ledger, the reset LRU and the limits. Every HTTP entry point that touches a live document goes through it. |
| Document actor | `ws/doc.rs`, `ws/frames.rs`, `ws/doc/save.rs` | One OS thread per live document owns the yrs `Doc`, the owners map, KnownDeletes, the version, the mirror handle and the cached sync. All yrs work runs here; timers, saves and history are tokio tasks that post back. |
| Apply processes | `ws/pool.rs`, `ws/mirror.rs`, `ws/worker.rs`, `ws/ipc.rs` | D-048's lockstep mirror: each document has a mirror in a separate process (`typst-editor-server --collab-worker`), which applies a frame first, within the apply deadline; main applies only what the mirror applied. A frame past the deadline kills the process, never the server. |
| Protections | `ws/scan.rs`, `ws/validate.rs`, `ws/cost.rs`, `ws/budget.rs`, `ws/ceilings.rs` | Section 3. |
| Own transport | `ws/transport/{mod,io,stream,sink,partial,caps}.rs` | The upgrade for `/ws/yjs` (D-101): axum's handshake checks (copied from axum 0.8.9, MIT) and a manual 101 answer, then tungstenite over a byte-counting IO. Per-permission message limits, partial-frame accounting and budgets (`partial.rs`), fragmented zero-copy writes and the write-stall rule (`sink.rs`, `stream.rs`), and socket caps (`caps.rs`). Items 10-12 below. |
| Allocator trimming | `memtrim.rs` | Linux: a task every 10 s calls `malloc_trim(0)` when the ledger total has fallen 64 MiB below its peak since the last trim (D-123, item 19). |
| Live state | `ws/journal.rs`, `ws/doc/reload.rs` | D-512: the document's state and its changes in `DATA_DIR/live/`, so that it goes on after a restart; settling at a start what a kill left. |
| Persistence | `ws/persist.rs`, `ws/doc/save.rs` | The first change arms one save timer, guest caps, history on save, thumbnails. The actor never waits for a project guard (D-043); the save task holds it. On shutdown, D-076 amended and D-084/D-085: recovery files. |

Lifecycle: open (go on from the kept state, or load the text; build the mirror), live, then unload (GC 60 s after the last socket, or memory
relief with no sockets), reset (see Refusals) or discard (the file was deleted, D-058.5). Shutdown (D-025): every socket gets
1001 "Server shutting down", dirty documents are saved (2 s cap), then the pool stops.

## 3. Protections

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
   cores × 2,000 ms / 700 ms/s per core (D-070, D-093.3; `YJS_PROCESS_BUDGET_CORES`). v2 frames are charged their reduce + estimate + apply
   time (D-068.3, `YJS_V2_CHARGE=reduced`); the process bucket charges every frame's full time and sheds the identity
   that spent most in the last 10 s. Every frame is charged, at least 20 µs (D-083.4). The time a frame's writes to the document's file take is
   charged to nobody (D-512). Identities are per account,
   per share link (`links:<minter>:<linkId>`, with a parent `links:<minter>` of 4 buckets) and per reader
   (`read:user:<id>`, `read:link:<id>`) (D-086). Strikes (D-074): an identity's first costly frame in 5 minutes resets
   the document, its second closes only the sender and starts a 5-minute cooldown.
5. **Size and memory** (`ceilings.rs`): SOFT 600,663 structs (compaction at a quiet moment), HARD 1,001,105 (growth
   refused); the memory ledger sums every document's estimate plus in-flight and waiting frame bytes against
   `YJS_MEMORY_BUDGET_MB` (1536). Over it, relief unloads documents with no socket, then drops idle mirrors, then
   refuses growth of the largest document. Only document estimates can refuse growth (D-089).
6. **Back-pressure** (D-071, D-083): in-flight permits per socket (16 MiB), document (32 MiB) and process
   (min(256 MiB, budget / 16) = 96 MiB at the default budget, D-126, D-214), at least 512 bytes per frame, at most
   1,024 frames per socket. An honest tab waits; it is never closed for it. Frames of at most 64 KiB use their own
   lane of the document and process caps (D-219, item 28). Env vars: D-090 (`YJS_SOCKET_INFLIGHT_BYTES`,
   `YJS_DOC_INFLIGHT_BYTES`, `YJS_PROCESS_INFLIGHT_BYTES`).
7. **Awareness** (D-056, D-078): frames over 64 KiB are dropped (not closed); relay is limited by a per-identity
   byte bucket (`YJS_AWARENESS_BURST_BYTES` 8 MiB, `YJS_AWARENESS_REFILL_BYTES` 65,536/s). The relay says who sent it,
   and v3 sockets are told who else is in the file (`peers`, D-502). A socket whose cursor others see is
   pinged every 15 s and closed 1013 "Connection lost; reconnect" after three pings without an answer (D-551).
8. **Send rules**: a socket that has not read what it was sent is closed 1013 "Too much data waiting to be sent;
   reconnect" past `YJS_SYNC_BUFFER_BYTES` (8 MiB); a presence broadcast allows a member its own connect backlog on
   top (D-087).
9. **Revocation** (D-079, D-088): revoking a share link closes its sockets with 1013 "Access changed; reconnect", and
   no frame of a revoked socket is applied after `revoke_link` returns.

Numbers are constants in the named files unless ws-limits.md lists an environment variable.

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
    members every join and leave is broadcast at once; above that the joiner gets its own list first and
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
18. **Frames in flight** (D-117, D-214): a frame holding its in-flight permits is charged
    `YJS_INFLIGHT_LEDGER_WEIGHT` (8) × its length in the memory ledger (`MemoryLedger::charge_weighted`); the charge
    rides in the frame's permit and leaves when the actor has dispatched the frame. While it waits for permits its
    bytes count 1× (D-089). The process in-flight cap is min(`YJS_PROCESS_INFLIGHT_BYTES`, budget / (2 × weight)):
    96 MiB at 1536 MiB (D-126). The scan builds its per-struct records once (D-117.3). In-flight charges count toward
    the ledger's total, relief and the trim, never toward refusing growth (D-089). A v3 binary frame is charged
    `YJS_BINARY_FRAME_FACTOR` (4) times more (item 27). Tests: `route/tests/r5_inflight.rs`.
19. **Allocator trimming** (D-123, `memtrim.rs`; amends D-114): the system allocator is kept (mimalloc raised the
    measured peak 78 % and returned nothing while idle). On Linux a background task checks the ledger every 10 s
    and calls `malloc_trim(0)` when the total has fallen at least 64 MiB below its peak since the last trim; there
    are no per-frame calls. `docker-compose.yml` sets `MALLOC_ARENA_MAX=2`. Both numbers are settings
    (item 32).
20. **Scan caps and history queue** (D-108.2/3, D-124): the scan aborts with `ScanError::TooLarge` (refused as
    TooCostly) once it holds more than `max(2 × hard_structs, 65,536)` structs or `max(2 × max_new_ranges, 65,536)`
    delete ranges (the floor keeps a tiny configured ceiling enforceable by the ceiling check). The history queue
    holds at most 64 jobs per document; a full queue merges a Save into the last queued Save (old text of the
    first, new text of the last), and a Restore into the last queued Restore. The queued text is also bounded per
    document (`YJS_HISTORY_QUEUE_MAX_BYTES`, 64 MiB, D-135). D-209: the queued text bytes of ALL documents together are bounded by `YJS_HISTORY_PROCESS_MAX_BYTES`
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
    are queued; the v2 JSON cache is separate and lazy, so a v2-only document is unchanged). **Diff sync**: a socket's first sync, with a matching lineage and a readable `sv` (at most 4,096 URL-safe base64
    characters, decoded by the scan's own reader, never by yrs), is answered with `full:false` and only the missing
    updates, if that diff is at most 32 KiB (`DIFF_SYNC_MAX_BYTES`, D-226); otherwise, and for every later sync of the
    socket, it is the shared full sync. A diff is private to the socket, never cached, and charged inside the
    connect-sync charge. The sync header is `lineage, full, diskHash?, savedSeq?, missing?, readOnly?, ackApplied?,
    recovery?`; a relay header is `{}` or `{"restore":true,"replaced":<bool>}` where D-204 sends its restore JSON.
    **Apply or close**: a v3 writer's frame with a bad layout, header, `seq` or `base`, or a text frame of type
    "update", closes the socket 1008 MALFORMED (v2 keeps its silent ignores); readers' frames are dropped on both.
    **Charge**: a v3 update frame charges session and identity its own full time (`V2Charge::Full`);
    `YJS_V2_CHARGE` governs v2 sockets only. Message limits are opcode-independent. A resume whose `sv` lacks more
    clock units than `DIFF_SYNC_MAX_BYTES` gets the full sync without a diff encode (D-228).

26. **Scan and estimate memory in the ledger** (D-215, `scan.rs`, `cost.rs`): the walk's own vectors (struct records,
    spans, sections, the delete set, the ends map) report each capacity growth, and the estimate's memory is announced
    before it runs (800 bytes per new struct and per new delete range); the actor holds the total as a scan charge
    until admission returns. It counts toward the ledger's total, relief and the trim, never toward refusing growth (D-089).
27. **Binary frames' charge** (D-216, D-222): once it holds its permits, a v3 binary frame takes in-flight permits and
    ledger charge for its length × `YJS_BINARY_FRAME_FACTOR` (4) × the in-flight weight (8), so 32×: D2 measured an
    adversarial 8 MB binary frame of 4-byte structs at 28× during parse and admission, honest v2 frames at 5-6×. Text
    frames and the 1009 size check use the real length. About one adversarial 8 MB binary frame fits the 96 MiB process
    cap at a time. While a frame waits for its permits it is not decoded yet and counts 1× its length (D-089; D-222
    amendment: 48 waiting 8 MiB binary frames had counted 1.5 GiB and pushed the ledger into relief).
28. **Small-frame lane** (D-219, `route.rs`): frames of at most `small_frame_bytes` (64 KiB) take their document and
    process permits from a lane of 1/8 of each cap (process 84 + 12 MiB, document 28 + 4 MiB at the defaults), so a
    keystroke no longer waits behind queued 8 MiB acquires (N4). Socket permits and the 1,024-frame cap stay shared,
    so a socket's frames keep their order. Test hook `small_frame_bytes=0` turns it off.
29. **Fair actor mailbox** (D-217, `doc/fair.rs`): an actor queues frames per shed key and serves keys round robin,
    one frame per turn; a socket's frames keep their order. Barriers (Flush, LiveText, Discard, Shutdown, Evict) first
    run every frame queued before them; Detach first runs that socket's frames. Test hook `fair_mailbox=0` gives FIFO.
30. **Fair apply slots** (D-218, `pool/fairlock.rs`): waiters for an apply slot queue per shed key, served round robin
    and FIFO within a key (loads, drops, kills and shutdown use key ""), so an identity with many documents on one slot
    gets one turn per round. Cancellation-safe. Test hook `fair_slots=0` gives FIFO.
31. **Lag shedding** (D-220, `lag.rs`; off by default): with `YJS_SHED_LAG_MS` above 0, a probe thread measures how
    late a 20 ms sleep wakes (median over 1 s); a median at or above the setting for 2 s makes the process count as
    overloaded for keys with expensive spend in the window only. Turning it on in production waits for the 2-core VPS
    run (D-128, D-223).
32. **Trim settings** (D-221): `YJS_TRIM_CHECK_MS` (10,000) is the main process's check interval and
    `YJS_TRIM_RELEASE_BYTES` (64 MiB) its threshold; the apply processes get `YJS_TRIM_RELEASE_BYTES` too. Linux only.
33. **Tombstones by path hash** (D-225, D-227, `tombstones.rs`): deleted files' tombstones are keyed by the SHA-256 of
    the canonical path (a long path costs a fixed size); the compaction rewrite runs on a blocking thread outside the
    lock, at most one at a time, so a WebSocket open never waits for the disk. Deletes recorded meanwhile are folded
    into the new file for at most 8 rounds; the last ones are drained, the file renamed and the rewrite marked done in
    one locked step, and if the rename fails they all go to the old file (D-227 amendment).
34. **Read-buffer shrink** (D-127 amendment, vendored tungstenite): the read buffer is replaced only when its capacity
    exceeds max(2 × read size, 64 KiB) and less than one read is left, so a stream of small frames no longer copies
    the buffer per frame (upstream snapview/tungstenite-rs#588).

### Refusals (D-051, D-066.2, D-074)

| Cause | Sender | Other sockets | Document |
|---|---|---|---|
| validation, ownership | 1008 with the reason | – | – |
| cost (count, estimate or kill); the identity's first strike in 5 min, and no reset of this document in the last 10 s | 1013 "Update too costly to apply; document reset" (D-133) | 1013 "Document reset; reconnect" | saved, dropped; the next open gets a new lineage |
| cost otherwise (a second strike, or within 10 s of the last reset) | 1013 "Update too costly to apply; reconnect" | – | – |
| HARD, memory (no strike) | 1013 "Document too large; reconnect" (D-207) | 1013 "Document reset; reconnect", if none in the last 10 s | as for cost |
| budget (debt, cooldown, process shed) | 1013 "Too many costly changes; slow down" (1008 after 3 in 5 min) | – | – |
| an apply process busy past the job deadline | 1013 "Server busy; reconnect" | – | – |

## 4. Why it is built this way

- **A separate process applies each change first** (D-048). An apply cannot be cancelled and a Rust thread cannot be
  killed, so only a process can be stopped half way. The main server then applies only what the process has already
  applied, so it never holds part of an update, and a kill needs no forced reset.
- **A change is checked by what it adds** (D-049), because a v2 tab sends its whole document with every keystroke.
- **The cost limits are measured on yrs** (ws-limits.md), not taken from Yjs, whose slow cases differ.
- **A refused change resets the document** (D-051): the sender reconnects to a new, simple document and sends one restore,
  which is cheap. Without the reset a v2 tab would send the same refused state for ever.

## 5. Measured

One release build, under HEAVY_EXCLUSIVE, on the macOS M1 Pro (8 cores, 16 GB),
2026-12-18. The 1-minute load was 3-8 before each file. The latency rows ran under the `taskpolicy -c background`
emulation. It measured **2.76× (one thread) and 5.39× (four concurrent threads)** slower than unclamped, with a box
capacity of 1.38 ps-CPU-s/s. Every other row ran at the machine's own speed. Honest typists are v3 unless a row says v2 (D-223).
Attackers and flooders are v2 JSON, as before. `YJS_APPLY_WORKERS=2`, 60 s of attack, 6 attacker identities, and 3
N4 flood identities streaming 8 MiB frames with no update.

### 5.1 Sustained attack at the emulated slowdown (`latency.test.ts`)

The test is no longer in the tree; the last commit that has it is `7fd0a94`. There, with the release server built and
the machine idle, run `PARITY_WS_LATENCY=1 PARITY_RUST_PROFILE=release npx vitest run test/ws/latency.test.ts` in
`tests/parity`. The slowdown rows need macOS (`taskpolicy`); on Linux only the V2_MAX row runs.

Bound rows: honest typists on apply process 0 keep p99 ≤ 400 ms and are never closed, and the budgets refuse attack
frames before the box saturates. The other rows are diagnostics: they assert only that no honest tab closed.

| Row | Typists before (p50 / p99) | Typists during (n, p50 / p99 / max) | Typist on the attackers' process (p99) | First budget refusal | Box first ≥ 95 % | Result |
|---|---|---|---|---:|---:|---|
| v3, cores 2 (bound) | 3.2 / 73.2 ms | 1,377, 30.0 / **144.0** / 911.8 ms | 82.8 ms | 4.6 s | 23 s | **Met**, none closed |
| v3, cores 4 (bound) | 3.9 / 32.3 ms | 1,375, 27.7 / **442.3** / 526.9 ms | 366.8 ms | 4.5 s | 18 s | **Not met** (p99 over 400), none closed |
| v3, cores 2, fair queues off (`fair_mailbox=0,fair_slots=0,small_frame_bytes=0`) | 4.5 / 58.3 ms | 1,369, 30.4 / 412.8 / 518.0 ms | 182.4 ms | 4.6 s | 12 s | Diagnostic, none closed |
| v2 typists, cores 2 | 14.2 / 45.4 ms | 1,019, 56.8 / 1,053.9 / 4,554.5 ms | 1,061.0 ms | 4.6 s | 17 s | Diagnostic, none closed |
| v3, cores 4, `YJS_SHED_LAG_MS=25` | 3.1 / 30.7 ms | 1,351, 32.6 / 434.2 / 624.8 ms | 424.2 ms | 1.3 s | 24 s | Diagnostic, none closed |

Attack attempts per row: 29-37 applied (13 with v2 typists), 7-12 frames refused, 277-484 connects refused, 7-12
killed at the 600 ms deadline. The N4 flood streamed 5,472-7,664 MiB per row and was closed 111-144 times 1013 "slow down".
The load stayed between 4.8 and 10.3 (the v2-typist row ended at 10.3).

What this shows:
- **v3 and the fair queues together meet the cores 2 bound.** In the same run at cores 2, v2 typists (every
  keystroke a whole-state frame) are at p99 1,053.9 ms; v3 typists with D-217/D-218/D-219 off at 412.8 ms; with them on
  at 144.0 ms. The v3 client's incremental frames give most of the gain, and the fairness work cuts the remaining tail
  to about a third.
- **Shedding starts earlier.** The first refusal came at 4.5-4.6 s at both core counts, and always before the box first reached 95 % (12-24 s).
- **The cores 4 bound row misses by 42 ms.** The process bucket refills 2,800 ms/s against a box of 1.38 CPU-s/s, so
  more attack frames get through (37 applied against 29 at cores 2). Lag shedding at
  25 ms (D-220) moved the first refusal to 1.3 s but left p99 at 434.2 ms. It stays off by default (D-220).
- The typist on the attackers' apply process was never closed. Its p99 is 82.8 ms at cores 2 and 366.8 ms at
  cores 4 (reported, not bounded).

### 5.2 Other latency rows

| Row | Result |
|---|---|
| Same-document flood (D-217, D-219): a v3 typist and 4 flood sockets of another user on the same document, cores 2, 30 s | **Bound row not met**: p99 636.3 ms (p50 6.3, max 645.1; before the flood p99 14.9), never closed. With `fair_mailbox=0,small_frame_bytes=0`: p99 1,721.8 ms (p50 3.1). The flooder streamed 1.6 GB and was closed 1013 "slow down" twice. |
| Honest heavy burst at 4× (undo select-all 50k, 10k replace-all, 2 MB paste), cores 2 and 4 (PERF-1) | Met: no shedding, no 1013. Send to saved 2.6-2.9 s, 1.4 s and 1.4 s. **Lowest process-bucket level 2,645 of 4,000 ms (cores 2) and 6,611 of 8,000 ms (cores 4)**, never below 0. The typist on another document had p99 64.0 and 89.1 ms. |
| V2_MAX document (200,221 structs), 1×: a v2 typist sending 7.81 MB whole-state frames | No attacker: p99 109.7 ms (p50 55.0). With an attacker on another process: p99 233.5 ms (p50 56.8). **Met** (≤ 400). |
| The same document, a v3 typist, 1×, no attacker | p99 9.3 ms (p50 8.1, n 80). |

### 5.3 Attack shapes and memory (`attack.test.ts`, `resources-inflight.test.ts`, default limits)

- **Attack rows: met, 49/49 tests,** for the v2 attacker and for the v3 attacker (D-223), at a runner slowdown factor of
  1.00 (D-230). The slowest applied row was mergeBack(150k): 558 ms (v2) and 464 ms (v3). The v3 outcomes match
  v2 row for row, except inFrameDeleteSplits(150k): as binary it fits under 8 MiB, so the cost bounds refuse it (reset)
  in 183 ms instead of the 1009 size cap. v3 refusals are as fast or faster (no JSON to parse). The typist on another document had p99 8.0 ms (max 63.1, 578
  keystrokes). The empty-frame flood was closed after 110,000 frames in 655 ms, with no RSS growth. The I12a
  replace-all reached saved in 294 ms. In the I12a V2_MAX whole-state typing, the 265 keystrokes had p99 426.6 ms (max
  511.2) and the tab was never closed (no p99 bound; see section 6).
- **Memory row (D-092): met.** Budget 45 MiB. At the refusal RSS was 36.8 + 28.9 = 65.7 MiB, against a limit of 84.3
  (idle 12.3).
- **In-flight rows: met.** 4 v2 streamers against a 40 MiB budget: peak 85.9 MiB of 204.4, no honest growth refused.
  32 v2 frames of ~7 MB: all saved, within idle + budget × 1.6 (the row prints no number). **32 v3 binary frames
  (D-216, D-222): peak 1,237.8 MB** at the 1536 MiB budget, against 2,467.4 MB, all 32 saved.
- **Scan expansion (D-215; run with `MallocSpaceEfficient=1` on macOS, D-231): met.** 16 sockets each sent one
  8.00 MB frame of 2,000,000 structs, with a 512 MiB budget. Peak RSS was 106.5 MB against 831.5 MB, and all 16 were
  closed 1013.

### 5.4 Rust release tests

- **Frame memory (D2, an earlier `tests/frame_memory.rs`)**, the parse and admission peak as (frame + peak) / frame: v2
  keystroke 5.19, v2 install 6.09, v3 keystroke 69.81 (a 37-byte frame, 2.5 KB of fixed cost), v3 diff of 10k structs
  33.09, v3 adversarial 28.07 (8.0 MB frame, 216.5 MB peak), v2 adversarial 16.38. These are the numbers behind D-222's
  factor of 4. The test now compares each peak with the whole charge (item 26).
- **D-106 admit timing at 50,000 identities: met** (`--ignored`, 0.05 s in total).

## 6. Open points

The limits a user or operator can meet are in [`docs/operations.md`](../../docs/operations.md#known-limits). Besides those:

- Many tiny frames can fill the small-frame lane (D-219); each needs a permit and pays the 20 µs floor.
- The string term under-predicts a walk over non-ASCII text (about 0.8 ns per byte): a 6 MB block of 2-byte characters
  cut 150,000 times takes about 45 ms, well inside the deadline.
- Whole-state v2 typing on the largest document had p99 426.6 ms in the last run and 82.7 ms in the one before. The tab
  was never closed, and only v2 tabs send whole-state frames.
- macOS keeps freed large blocks, so the memory row for scans runs there with `MallocSpaceEfficient=1` (D-231).
