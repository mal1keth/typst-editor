# The Rust WebSocket (`/ws/yjs`, protocol v2): how it works

Wave B ported the collaboration socket from the Node server to `rust-server` (plan:
[ws-port-plan.md](ws-port-plan.md); review fixes: [ws-review-fixes-plan.md](ws-review-fixes-plan.md) and
[ws-review-fixes-plan-2.md](ws-review-fixes-plan-2.md); limits: [ws-limits.md](ws-limits.md)). This page is the
summary for whoever maintains it: the architecture, the protections, where each part was translated from, what
was redesigned and why, every intentional difference from Node v2, which test pins what, the measured acceptance
numbers, and the known gaps. Decision numbers (D-0xx) are in `.swarm/DESIGN.md` on the integration branch.

## 1. Protocol

The Rust server speaks today's v2 (D-058.1), as `apps/server/src/ws/yjs-server.ts`, `yjs-route.ts` and
`authorize.ts` on `main` implement it: the `?v=2` gate, per-tab `?session=` ids, a lineage per in-memory document,
`seq` on updates, `saved` acknowledgements and `savedSeq`, `missing`/`diskHash` in `sync`, based restores answered
by `restored`, history entries for restores, and the 1013/1008 limits. Updates are Yjs v1 updates as JSON number
arrays in text frames. A later protocol (v3, binary incremental updates) is a separate decision.

## 2. Architecture (plan §2)

| Part | File | What it does |
|---|---|---|
| Route and socket task | `ws/route.rs` | Authorizes before the upgrade (`ws/authorize.rs`), then one tokio task per socket: a reader that checks sizes before any parse, takes in-flight permits and forwards `DocCmd::Frame`, and a writer that drains the socket's queue and counts its `queued` bytes for the 1013 send rules. Close timeout 30 s (D-075, as Node's `ws`). |
| Collab | `ws/mod.rs` | The registry of live documents (`"<projectId>:<canonical path>"`, D-073), presence, budgets, the apply pool, the memory ledger, the reset LRU and the limits. Every HTTP entry point that touches a live document goes through it. |
| Document actor | `ws/doc.rs`, `ws/frames.rs`, `ws/doc/save.rs` | One OS thread per live document owns the yrs `Doc`, the owners map, KnownDeletes, the version, the mirror handle and the cached sync. All yrs work runs here; timers, saves and history are tokio tasks that post back. |
| Apply processes | `ws/pool.rs`, `ws/mirror.rs`, `ws/worker.rs`, `ws/ipc.rs` | D-048's lockstep mirror: each document has a mirror in a separate process (`typst-editor-server --collab-worker`), which applies a frame first, within the apply deadline; main applies only what the mirror applied. A frame past the deadline kills the process, never the server. |
| Protections | `ws/scan.rs`, `ws/validate.rs`, `ws/cost.rs`, `ws/budget.rs`, `ws/ceilings.rs` | §3 below. |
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
| Live text: HTTP reads of an open, dirty document see its unsaved text | D-054, D-058.2 | live-text.test.ts |
| Deleting a file or project drops its live document (1008 "This file was deleted") | D-058.5 | live-text.test.ts |
| One document per canonical path: aliases (`a//b`, `./a`) merge | D-073 | live-text.test.ts, `rf02_socket.rs` |
| SIGTERM: sockets get 1001, dirty documents are saved (Node drops sockets, loses up to 5 s of edits) | D-025 | shutdown.test.ts |
| A save that cannot take the project guard within 1 s at shutdown writes a recovery file, never the live file | D-076 amended, D-084, D-085 | shutdown-recovery.test.ts, `rf2_recovery.rs` |
| Revoking a share link closes its sockets (1013 "Access changed; reconnect"); nothing applied after | D-079, D-088 | `rf05_access.rs`, `rf2_access.rs` |
| Awareness frames over 64 KiB are dropped; relay is byte-limited per identity | D-056, D-078 | protocol.test.ts, budget.test.ts |
| Presence broadcasts are checked against the send rule, past each member's own backlog (Node never checks) | D-087 (replaces D-081) | attack.test.ts, `rf2_presence.rs` |
| A frame with no update is charged at least 20 µs | D-083.4 | `rf2_actor.rs` |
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
| `budget.test.ts` | the budgets over sockets: shared buckets per account, process shed, cooldown, per-link and read identities (D-086) (Rust only) |
| `apply-process.test.ts` | the kill and its closes, the other document through a kill, an honest restore after a reset, SOFT compaction (Rust only; the three kill rows are debug-only, D-091.3) |
| `attack.test.ts` | every attack shape of `shapes.ts` at the default limits (outcome and bound per shape), the honest tabs on the same and on another document, wideDelete(3M) at HARD, the empty-frame flood (D-083), link strikes (D-086/D-074), a join and a downloading member (D-087), memory relief in order and in-flight bytes that never refuse growth (D-089); on the release build, honest heavy rows at default limits (I12a) |
| `latency.test.ts` | keystroke round trips on a V2_MAX document with and without an attacker; the sustained multi-identity attack at a VPS-like slowdown, budget cores 2 and 4, with an in-flight flood (N4) (release build, `PARITY_WS_LATENCY=1`) |

Rust unit tests: `ws/*/tests` and the `#[cfg(test)]` modules of each file; the review-fix rows are named
`rf0N_*` (round 1) and `rf2_*` (round 2): `route/tests/rf2_socket.rs` (frame floor, in-flight caps, waiting bytes),
`rf2_presence.rs` (D-087, D-088.1), `rf2_access.rs` (D-086, D-088), `rf2_pool.rs` (E1: a real pool),
`doc/tests/rf2_actor.rs` (D-083.4, D-088.3, N10), `rf2_budget.rs`, `rf2_recovery.rs` (D-084, D-085). The six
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
| M6: the live-file write is not atomic (as Node's `writeFileSync`) | A crash mid-write can truncate a file; the guardless shutdown path that made it likelier is gone (D-076 amended). Follow-up leaf in `storage.rs`. |
| M8: no per-identity socket or live-document cap; each socket holds its own sync copy; read-only sockets can open documents for missing files | One account can hold many documents in memory up to the memory budget, whose relief then unloads idle documents. Follow-up: a per-identity live-document cap. |
| D-086: holders of the same share link share its cooldown | One misbehaving holder of a widely shared link cuts off its other holders for 5 minutes (the owner's accepted trade-off; per-session strikes would make resets unlimited). |
| N4: in-flight semaphores are FIFO, so a keystroke can wait behind 8 MiB acquires | Measured in §7 (latency.test.ts, sustained-attack rows): small at the defaults. |
| Non-ASCII string walks cost about 0.8 ns/B, 30× the bytes-moved k (ws-limits.md, split-offset section) | A 6 MB 2-byte block cut 150k times walks about 45 ms at 1×: well inside the deadline, but the string term under-predicts it. A walk weight is the planner's call. |
| D-068.4 follow-ups: a cheaper v2 frame parse, a yrs patch batching block-list inserts, warming KnownDeletes at load | v2's whole-state frames make every honest keystroke on a V2_MAX document cost about 50 ms of parse and scan. |
| No in-app notice of a recovery file | The owner learns of one only from the startup log (docs/phase-r-cutover.md says how to find and restore it). |
| Link expiry and max uses are checked at connect only (as Node); there is no collaborator-removal route | An expired link's open sockets stay until they reconnect. |
