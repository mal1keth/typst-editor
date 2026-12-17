# WS review fixes: plan (subplanner draft; PROPOSED items wait for DESIGN.md)

Input: `ws-review-001b6c6.md` (C1, I1-I12, M1-M8; re-checked at 8af9836) and `ws-review-repro.patch` (7 `review_*` tests that
report and assert little). Lines below are at **8af9836**. `PY`/`ys`/`cl` as in ws-port-plan.md. Everything not marked
PROPOSED is internal to the WS subtree and binds the leaves. Seam rule (D-061): `types.rs` changes only in RF-00.

## 1. Findings: root cause, design, first failing test

**C1, unbounded memory.** Root: `route.rs:245-260` copies each frame and `send`s it on an unbounded mailbox (`mod.rs:357`),
never waiting for the actor; `protocol.rs:106-113` builds a full `Value` of any awareness frame before `frames.rs:76`'s
64 KiB drop; `protocol.rs:81-82` does the same for any frame with a lone-surrogate escape; `frames.rs:73-79` charges no
Ignore or Awareness frame. Translation: Node needs no queue bound because `JSON.parse` runs on the event loop, so `ws` stops
reading while the server is busy; Phase C also closed text frames over 64 KiB before parsing (PY:750-756).
**PROPOSED D-071 (frame memory is bounded, counted and charged):**
1. *Back-pressure* (restores Node's implicit one): before forwarding a frame the reader takes `len` permits from three
   semaphores in a fixed order: its socket's (`socket_inflight_bytes`, 16 MiB = 2 max frames), its document's
   (`doc_inflight_bytes`, 32 MiB), the process's (`process_inflight_bytes`, 256 MiB). It does not read the socket while it
   waits. The permits ride in `DocCmd::Frame.permit` and are released when the actor drops the command (handled, refused,
   dropped unparsed, or answered Gone). `n = min(len, cap)`, so a cap below one frame cannot deadlock.
2. *Ledger:* `MemoryLedger` owns the process semaphore; in-flight bytes count in `total`, `over_budget` and relief.
3. *Size before parse:* an awareness frame over `max_awareness_bytes` is dropped after the top-level `Top` parse (which
   skips unknown values with `IgnoredAny`), before any `Value` (`ClientFrame::AwarenessTooBig`). Not closed: Node keeps it
   open (connect.test.ts:575 pins a 1 MiB awareness frame). The lone-surrogate fallback parses `fix_lone_surrogates(text)`
   straight into `Top`.
4. *Charge:* every writer frame's parse (and relay) time is charged to session, identity and process with
   `Budgets::charge` (in full, not D-068.3's reduced share): Ignore, Awareness and AwarenessTooBig included. No
   close-after-N-ignored (Node ignores them; not pinned, so not added).
Rejected: a bounded `mpsc` per document (one writer's frames would block Attach, Detach and Flush). Test first: RF-01
`rf01_charges_awareness_and_ignored_frames`, `rf01_oversize_awareness_skips_value_parse`; RF-02
`rf02_reader_waits_for_inflight_permits`.

**I1, zombie sockets; origin-clock panic.** Root: after a panic (`doc.rs:139-148`) the socket keeps `out` (`route.rs:272`,
presence clone `:182`), `route.rs:260` ignores a failed send, nobody watches the actor; the pool mirror of that generation
stays loaded. Trigger: `scan.rs:112-113` accepts origin clocks up to u32::MAX and `cost.rs:615` (`o.1 + 1`) and `:849`
overflow. **PROPOSED D-072 (actor death closes its sockets; redesign, Node has no actor):** the reader selects on
`conn.doc.closed()` and on a failed `send`, queues 1011 `SERVER_ERROR` "Server error; reconnect" (v2 reconnects, cl:857)
and stops forwarding. Normal endings queue their own close before the mailbox closes, so their 1011 is never written (the
writer ends at the first close). The panic path also drops the pool mirror. The scan treats an origin or right-origin
clock ≥ `MAX_CLOCK` as a clock past 2³¹ (1008 Malformed): no struct ends there, so it could never integrate (Node v2 holds
it pending, then 1008 INCOMPLETE: same code, reason unpinned as K8). `cost.rs:615,849` use `checked_add`.
Test first: RF-02 `rf02_actor_death_closes_1011` (fake actor drops its mailbox); RF-03 `rf03_origin_clock_overflow_is_refused`
(adopts `review_origin_overflow_panics_and_leaves_a_zombie`); RF-05 `rf05_panic_closes_every_socket` (end to end).

**I2, path aliases.** Root: `route.rs:104` keeps the decoded tail; `mod.rs:115` keys by it while `security/paths.rs:46-57`
resolves `.`/empty segments away; `at_or_under` (`mod.rs:120`) compares strings, so `discard`, `flush_locked` and
`live_text` miss aliases. HTTP routes pass raw decoded paths too (`projects.rs:470,587,601`, `project_read.rs:95`).
**PROPOSED D-073 (one canonical path per file):** `canonical_path(p)` = the `/`-separated segments of `p` minus empty and
`.` ones, joined with `/` (`..` is kept, so the safety checks still refuse it). Applied in `prepare` after `authorize_ws`,
and inside every Collab entry point (`open`, `live_text`, `flush_locked`, `discard`), which fixes the HTTP callers without
touching them. Rust-only (Node keys raw paths); D-054's delete-drops-doc needs it. Test first: RF-02
`rf02_dot_segment_alias_is_the_same_document` (adopts `review_dot_segment_alias_forks_the_file`).

**I3, cheap resets.** Root: `validate.rs:135,154` → `frames.rs:196` → `refuse_costly` (`:358-370`) resets whenever
`claim_reset` allows; only elapsed time is charged (`:161`); `note_kill` runs only for kills (`:220`). Phase C refused
ordinary updates sender-only (PY:714-726, `refuseForCost`); D-060 kept D-051's reset because v2 has no 4003.
**PROPOSED D-074 (cost strikes; amends D-051, D-060, D-066.2).** (A) charge only (estimate refusals call `note_kill`;
≤ 2 resets per account per 5 min). (B) sender-first (1st refusal sender-only, 2nd resets: an honest-but-costly tab hits
the cooldown before its compact restore; 7 parity rows change). **(C, recommended)** estimate refusals call `note_kill`
as kills do; a refusal resets the document only on the account's **first** strike in `kill_window` (and when the 10 s
window allows); a later strike closes only the sender (1013 TOO_COSTLY) and, as the 2nd, starts the 5-minute cooldown.
Kills follow the same rule (D-066.2's close order holds). HARD and memory refusals keep D-051 with no strike (honest
typists reach them; the reset is the relief). Result: ≤ 1 reset per account per 5 min; an honest-but-costly tab still
converges through one compact restore; only step 3 of validation.test.ts "the first costly frame resets…" changes.
Test first: RF-04 `rf04_second_strike_closes_only_the_sender` (adopts `review_cheap_frame_resets_everyone`).

**I4, closes not enforced.** Root: `read_loop`'s `closing` (`route.rs:226`) is set only by its own closes;
`write_loop` (`:188-208`) has no deadline, so a Close queued behind a blocked `sink.send` is never written; presence pushes
unchecked (`presence.rs:113-117`). Translation of ws's `closeTimeout` (ws@8.23.1 websocket.js:660, :1386: destroy 30 s
after `close()`). **PROPOSED D-075:** the writer drains its queue into a local backlog while a send is pending; when it
first sees an `Out::Close` it sets `deadline = now + close_timeout` (30 s) and publishes it on a `watch`. The reader then
stops forwarding and returns at the deadline unless the peer closed first; the writer gives up at the same deadline. No
write timeout without a close (Node has none; a slow honest download is never cut). Presence broadcasts use the 1013
`send_checked` rule (Rust-only; Node has no presence limit). Test first: RF-02 `rf02_server_close_is_enforced` (adopts
`review_server_close_is_not_enforced`, `close_timeout=500`) and `rf02_blocked_writer_is_dropped_after_close`.

**I5, stuck timers.** Root: `arm` (`doc.rs:586-595`) sleeps `after` from the task's first poll, while
`schedule_save`/`detach`/`arm_quiet` (`:612-613`, `:422-423`, `:580-581`) take `at` after `spawn` returns; `due()`
(`:597-605`) rejects an early fire and keeps the slot. Fix (no decision): `at` is computed once and the task sleeps
`sleep_until(at)`. Test first: RF-03 `rf03_save_and_gc_timers_fire_after_a_slow_arm` (test hook `ARM_DELAY` delays the
actor right after `spawn`, as a preempted actor would).

**I6, SIGTERM loses edits.** Root: the final save takes the project guard unbounded (`save.rs:44-61`); GitHub pull/push
hold it across network calls (`github_sync_routes.rs:44,162`); a save already waiting keeps waiting; `flush_all` stops the
pool only after every actor answered (`mod.rs:427-432`) while `lib.rs:169` cuts it at 2 s. Node takes no lock (D-043 is
Rust-only). **PROPOSED D-076:** at a Shutdown ending, a save waits at most `shutdown_guard_wait` (1 s) for the guard, then
writes without it and logs one WARN; `begin_unload(Shutdown)` cancels a save still waiting for its guard (the final save
replaces it). `flush_all` stops the pool concurrently (in-flight proofs return Busy, loads Failed) and logs every document
that has not answered after 1.5 s. Recovery files rejected (new feature). Test first: RF-03
`rf03_shutdown_save_does_not_wait_for_a_held_guard`.

**I7, lost History row.** Root: `save.rs:155` removes every snapshot editor, including one who typed after the snapshot;
`frames.rs:319-323` re-adds only absent ones. Translation of Node's clear-at-write (ys:513): `InFlight.edited_after` lists
users whose frames land during the save; after a write `recent_editors` keeps exactly them, in that order. Test first:
RF-04 `rf04_edit_during_inflight_save_gets_history` (adopts `review_edit_during_inflight_save_loses_history`: 2 rows).

**I8, link holder locks out the minter.** Root: `authorize.rs:140-143` gives anonymous link sockets `user:<created_by>`.
**PROPOSED D-077:** their identity is `links:<created_by>`: all of a minter's links share one bucket (minting links still
does not multiply budgets, Phase C's goal, PA:110-113), separate from the minter's own. Options rejected: `link:<id>`
(multiplies budgets); exempting the minter (two-level accounting). Test first: RF-05 `rf05_link_spend_never_slows_the_minter`.

**I9, syncs uncharged.** Root: `send_sync` (`doc.rs:470-476`) charges nothing; `frames.rs:134` returns before any charge,
as do the C3 close and the undecodable base. Phase C's code charged no sync either (PY:806-812 precede `started`), but the
handover and plan §3.3 require it. **PROPOSED D-078.1:** a connect sync is charged to identity and process
(`charge_rebuild(Some(identity), ms)`: never refuses the new socket); a mismatched-base sync, the C3 close and an
undecodable base charge the frame's parse plus the sync in full to session, identity and process. Test first: RF-03
`rf03_connect_sync_is_charged`, RF-01 `rf01_mismatched_base_sync_is_charged`.

**I10, awareness flood.** Root: `frames.rs:75-79` relays any awareness frame ≤ 64 KiB, uncharged. **PROPOSED D-078.2:**
per-account byte bucket (`Budgets::admit_awareness`; burst `awareness_burst_bytes` 8 MiB, refill `awareness_refill_bytes`
64 KiB/s): over it, the frame is dropped (still charged). The burst keeps the parity tests that fill buffers with
120 × 41 KB awareness frames (protocol.test.ts:726, reconnect.test.ts:1069) passing. Option: drop awareness entirely
(the web client never sends it) → those tests need another filler. Test first: RF-01 `rf01_awareness_relay_is_limited`.

**I11, revocation.** Root: permission fixed at connect (`route.rs:257`, `doc.rs:402`); `revoke_share` (`share.rs:275-296`)
only updates the DB. There is no collaborator-removal route (only `delete_user_rows` for guests). **PROPOSED D-079:**
`WsAuth.link_id` is the link that raised the permission (above the user's own); presence keeps it with a
`CancellationToken`; `Collab::revoke_link(project, link_id)` cancels matching sockets, whose readers queue 1013
`ACCESS_CHANGED` "Access changed; reconnect" and stop forwarding at once; the reconnect re-authorizes. Rust-only. Test
first: RF-05 `rf05_revoking_a_link_closes_its_sockets`.

**I12, evidence.** a → WS-14 (§4); b, d → RF-06; c → RF-03 (relief unload), RF-04 (HARD and memory growth refusal).

## 2. Waves (file-disjoint; ≤ 3 at once; every leaf also runs clippy)

`ACC_LIB` = `bash .swarm/cargo.sh test --lib ws:: && bash .swarm/cargo.sh clippy --all-targets -- -D warnings`.
`PAR(files)` = `bash .swarm/cargo.sh build && cd tests/parity && PARITY_TARGET=rust PARITY_MAX_WORKERS=2 pnpm exec vitest run <files>`.
After each wave the merger runs WS-14's suite line minus attack/latency. New regression tests live in per-leaf files
(`doc/tests/rfNN_*.rs`, `route/tests/rfNN_*.rs`) created empty by RF-00, so no two leaves share a test file.

### Wave 0
**RF-00 seams and scaffolding** (std; deps none; adopts none). Owns `ws/types.rs`, `ws/limits.rs`, `ws/protocol.rs`
(constants only), `ws/doc/tests.rs`, `ws/route/tests.rs`, new `ws/doc/tests/{rf_helpers,rf01_frames,rf03_actor,rf04_refusals}.rs`,
new `ws/route/tests/{rf_helpers,rf02_socket,rf05_access}.rs`; one-line edits `route.rs:260`, `doc.rs:363`.
1. `types.rs`: `#[derive(Debug, Default)] pub struct FramePermit(pub Vec<tokio::sync::OwnedSemaphorePermit>);`
   `DocCmd::Frame { conn_id: u64, text: String, permit: FramePermit }`; `AttachReply::Refused` (doc: "the file could not be
   read; refuse 1008 CANNOT_OPEN, no presence"). Call sites: `route.rs:260` `permit: FramePermit::default()`;
   `doc.rs:363` and `route/tests.rs:154` patterns `{ conn_id, text, .. }`; `doc/tests.rs:177` `permit: Default::default()`.
2. `limits.rs` fields (override name = field name; add each to `defaults_are_the_sources_numbers`):
   `socket_inflight_bytes: u64 = 16 MiB`, `doc_inflight_bytes: u64 = 32 MiB`, `process_inflight_bytes: u64 = 256 MiB`,
   `awareness_burst_bytes: u64 = 8 MiB`, `awareness_refill_bytes: u64 = 64 KiB` (per second),
   `close_timeout: Duration = 30 s`, `shutdown_guard_wait: Duration = 1 s`.
3. `protocol.rs`: `pub const SERVER_ERROR: &str = "Server error; reconnect";` `pub const ACCESS_CHANGED: &str = "Access
   changed; reconnect";` in "Close reasons only Rust sends".
4. `doc/tests.rs` appends `mod rf_helpers; mod rf01_frames; mod rf03_actor; mod rf04_refusals;`; `route/tests.rs` appends
   `mod rf_helpers; mod rf02_socket; mod rf05_access;`. Per-leaf files hold only `//! RF-0N: <title>`. Helper files start
   `#![allow(dead_code)]` and `use super::*;`, items `pub(super)`. Doc helpers: `world_with_reset_window(Duration) -> World`;
   `spawn_doc_with(w, gen, save_ms, gc_ms, limits: &str, budgets: Option<Budgets>, ledger: Option<MemoryLedger>) ->
   (UnboundedSender<DocCmd>, Budgets)` (as `spawn_doc`, file p:main.typ); the patch's `awareness_frame`, `vu`, `siblings`,
   `history_rows`, `big_numbers`. Route helpers: the patch's `Real`, `real(save_ms)`, `next_json`, `ydoc`, `upd`, `vu`, plus
   `real_with(save_ms, test_limits: &str)` (sets `YJS_TEST_LIMITS`) and `Real::open_as(raw_file, query, user: Option<&str>)`.
Out of scope: any behaviour. Acceptance: `ACC_LIB`.

### Wave 1 (RF-01, RF-02, RF-03 in parallel)
**RF-01 frame gate** (std; deps RF-00; adopts `review_awareness_8mib_parsed_uncharged`, `review_mem_*`). Owns `ws/frames.rs`,
`ws/protocol.rs`, `ws/budget.rs`, `http/json.rs`, `ws/doc/tests/rf01_frames.rs`. C1.3-4, I9 (frames part), I10, M5.
1. `http/json.rs`: `fix_lone_surrogates` becomes `pub`. Nothing else.
2. `parse_client_frame(text: &str, max_awareness: usize) -> ClientFrame`; new `ClientFrame::AwarenessTooBig { len: usize }`
   returned when type is "awareness" and `text.len() > max_awareness`, before `parse_js_json`. On a `Top` error with `\u` in
   the text: `serde_json::from_str::<Top>(&fix_lone_surrogates(text))`, Err → Ignore. Existing tests pass `usize::MAX`.
3. `Budgets::admit_awareness(&self, identity: &str, bytes: u64) -> bool`: per-identity token bucket (capacity
   `awareness_burst_bytes`, refill `awareness_refill_bytes`/s, starts full); spends and returns true iff level ≥ bytes;
   swept with identities. `Params` gains both fields (Default 8_388_608.0 / 65_536.0).
4. `on_frame`: Awareness → relay iff `admit_awareness(identity, len)`; Ignore, AwarenessTooBig, Awareness → charge
   `parse + relay` ms with `budgets.charge(seq_key, identity, ms)`; Err → `budget_close`.
5. `on_update`: the C3 close, an undecodable base and a mismatched base (after `send_sync`) charge `parse_ms` plus the
   sync's ms with `budgets.charge`; Err → `budget_close` (no-op if already closed).
6. M5: `Measured.rebuild` gets `prove`'s reload time; `pub(super) fn frame_parts(parse_ms, total_ms, &Measured) ->
   FrameParts` sets `rest_ms = max(0, total − scan − rebuild)`.
Tests: `rf01_charges_awareness_and_ignored_frames` (limits `session_capacity_ms=1,session_refill_ms=0`; one 8 MiB
awareness, then separately one 8 MiB Ignore → sender (1013, SLOW_DOWN), bystander gets nothing);
`rf01_awareness_relay_is_limited` (`awareness_burst_bytes=1000,awareness_refill_bytes=0`, three 400 B frames → bystander
gets 2); `rf01_mismatched_base_sync_is_charged` (`session_capacity_ms=0,session_refill_ms=0` → sync then (1013, SLOW_DOWN));
`rf01_frame_parts_excludes_rebuild`; in `protocol.rs`: AwarenessTooBig boundaries, lone-surrogate update equals the old
result (`ref` = "\u{FFFD}"), `rf01_oversize_awareness_skips_value_parse` (8 MiB awareness with max 64 KiB ≤ 2 × an 8 MiB
Ignore frame + 50 ms, min of 3) and the same for an 8 MiB lone-surrogate update vs a plain one (≤ 4× + 50 ms); budget.rs
bucket burst/refill/sweep. Out of scope: route.rs, doc.rs, refuse_costly. Acceptance: `ACC_LIB && bash .swarm/cargo.sh test
--lib http::json && PAR(test/ws/protocol.test.ts test/ws/connect.test.ts test/ws/budget.test.ts)`.

**RF-02 socket layer** (opus; deps RF-00; adopts `review_dot_segment_alias_forks_the_file`, `review_server_close_is_not_enforced`).
Owns `ws/route.rs`, `ws/mod.rs`, `ws/presence.rs`, `ws/ceilings.rs`, `ws/route/tests/rf02_socket.rs`. C1.1-2, I1 (route),
I2, I4, M3 (mapping).
1. `ceilings.rs`: `MemoryLedger::with_inflight(budget_bytes: u64, inflight_bytes: u64)`; `new(b)` = `with_inflight(b,
   Semaphore::MAX_PERMITS as u64)`; `inflight(&self) -> (Arc<Semaphore>, u64)`; `inflight_bytes()` = cap − available;
   `total`/`over_budget` add it; `relief` plans against `budget − inflight_bytes`. Unit tests.
2. `mod.rs`: `pub(crate) fn canonical_path(p: &str) -> String` (D-073) used by `open`, `live_text`, `flush_locked`,
   `discard`; `DocEntry.inflight: Arc<Semaphore>` (`doc_inflight_bytes`); `pub(crate) struct DocHandle { pub tx:
   UnboundedSender<DocCmd>, pub inflight: Arc<Semaphore>, pub inflight_cap: u64 }`; `open -> Result<DocHandle, (u16,
   &'static str)>`; an `AttachReply::Refused` answer → `Err((CLOSE_POLICY, CANNOT_OPEN))` with no retry;
   `Collab::ledger(&self) -> &MemoryLedger`; ledger built `with_inflight(memory_budget_bytes, process_inflight_bytes)`;
   `Presence::with_limit(limits.sync_buffer_bytes)`.
3. `presence.rs`: `limit: u64` (manual `Default`/`new()` = u64::MAX); `broadcast` uses `route::send_checked`.
4. `route.rs` per D-071.1, D-072, D-073, D-075: `prepare` canonicalises after `authorize_ws`; `Conn` holds the three
   `(semaphore, cap)` pairs; `write_loop(sink, rx, queued, close_timeout, watch::Sender<Option<tokio::time::Instant>>)`
   as D-075; `read_loop` selects on stream, shutdown, `doc.closed()`, the close watch and the deadline, and acquires the
   permits (socket, doc, process) inside a select with the same close branches; after `read_loop`, the writer is awaited
   at most `close_timeout`, then aborted.
Tests: `rf02_server_close_is_enforced`, `rf02_blocked_writer_is_dropped_after_close` (gate closed + shutdown trigger →
task done < 2 s with `close_timeout=500`), `rf02_actor_death_closes_1011`, `rf02_reader_waits_for_inflight_permits`
(holding fake actor: 300 B frames, socket cap 1000 → 3 held, `ledger().inflight_bytes() == 900`, the rest after release;
same for doc cap with 2 sockets and process cap with 2 files), `rf02_dot_segment_alias_is_the_same_document` (same
lineage, relay, discard closes both, file stays deleted; `prepare` maps `%2E/main.typ`, `main.typ/`, `a//b.typ`; `a/../b`
still refused), `rf02_refused_attach_never_joins_presence`, presence over-limit → (1013, SEND_BUFFER_FULL).
Out of scope: authorize, revocation, relief, flush_all. Acceptance: `ACC_LIB && PAR(test/ws/connect.test.ts
test/ws/protocol.test.ts test/ws/live-text.test.ts test/ws/shutdown.test.ts test/ws/sessions.test.ts)`.

**RF-03 actor lifecycle** (opus; deps RF-00; adopts `review_origin_overflow_panics_and_leaves_a_zombie`). Owns `ws/doc.rs`,
`ws/doc/save.rs`, `ws/scan.rs`, `ws/cost.rs`, `ws/doc/tests/rf03_actor.rs`. I1 (actor), I5, I6 (save), I9 (connect), M1,
M2 (actor), I12c (relief).
1. I5: `fn arm(&self, at: Instant, cmd)` sleeps `tokio::time::sleep_until(at.into())`; the three callers compute `at`
   once. `#[cfg(test)] pub(crate) static ARM_DELAY: Mutex<Option<(u64 /*gen*/, Duration)>>`, slept right after `spawn`.
2. I1: `run` keeps `pool`/`handle` clones; on panic also `pool.drop_doc(gen)`; comment says the sockets close themselves.
   `#[cfg(test)] pub(crate) const PANIC_FRAME: &str = "{\"type\":\"__rf_panic__\"}"`: `dispatch` panics on that frame.
3. M1: `scan.rs` sets `over_clock` for origin or right-origin clock ≥ `MAX_CLOCK`; `cost.rs:615,849` `checked_add`.
4. I9: `attach` times `send_sync` and calls `budgets.charge_rebuild(Some(identity), ms)`.
5. M2: `drop_idle_mirror` → `relieve_self`: over budget, plan contains `Unload(gen)`, no conns, Live → `begin_unload(Gc)`;
   else `DropMirror(gen)` → drop the mirror.
6. I6: `start_persist` with `Phase::Unloading { why: Shutdown, .. }` races the guard against `shutdown_guard_wait`, then
   runs without it (one WARN naming file and project); `begin_unload(Shutdown)` cancels an `Acquire` save still waiting.
Tests: `rf03_save_and_gc_timers_fire_after_a_slow_arm` (ARM_DELAY 30 ms on gen 9001; `saved` < 3 s; GC release < 3 s),
`rf03_origin_clock_overflow_is_refused` (→ (1008, MALFORMED); `live_text` = "ZHello"; next attach same lineage),
`rf03_panic_releases_and_closes_the_mailbox`, `rf03_connect_sync_is_charged` (`process_capacity_ms=0,process_refill_ms=0`
→ `overloaded_for("user:u")`), `rf03_relief_unloads_a_socketless_document` (ledger budget 10 MB; edit; detach; then
`ledger.set(999, 20 MB)` + `set_sockets(999, 1)`; `QuietTimer` → released, disk written; growth is never refused because
the edit precedes the pressure) and its twin with a socket attached (not unloaded), `rf03_shutdown_save_does_not_wait_for_a_held_guard`
(guard held; `shutdown_guard_wait=200`; Shutdown answered < 3 s, disk written; also with a save already waiting); scan
unit tests at MAX_CLOCK − 1 / MAX_CLOCK. Out of scope: frames.rs, mod.rs. Acceptance: `ACC_LIB && PAR(test/ws/save.test.ts
test/ws/shutdown.test.ts test/ws/validation.test.ts)`.

### Wave 2 (RF-04, RF-05, RF-06 in parallel)
**RF-04 refusals and history** (opus; deps RF-01, RF-02, RF-03; adopts `review_cheap_frame_resets_everyone`,
`review_edit_during_inflight_save_loses_history`). Owns `ws/frames.rs`, `ws/doc.rs`, `ws/doc/save.rs`,
`ws/doc/tests/rf04_refusals.rs`, `tests/parity/test/ws/validation.test.ts`. I3, I7, M3 (actor), I12c (ceilings).
1. D-074 (C): `refuse_costly(i, what, strike: Option<BudgetRefusal>)`; TooCostly passes `Some(note_kill(..))`, Killed its
   existing `note_kill` result, HARD/memory `None`; reset iff `strike != Some(Stop)` and `claim_reset`, else sender 1013.
2. I7: `InFlight.edited_after: Vec<String>` (pushed in `finish_update`'s editor branch while a save is in flight);
   `written` keeps `recent_editors` whose id is in `edited_after`, ordered as `edited_after`.
3. M3: `refuse_all` answers `AttachReply::Refused` and queues no close.
4. validation.test.ts: step 3 of "the first costly frame resets…" uses a second account; new Rust-only row: one account's
   second costly frame past the reset window closes only its sender and its next connect gets (1013, SLOW_DOWN).
Tests: `rf04_second_strike_closes_only_the_sender` (two actors sharing `Budgets`; 2nd world with reset window 0),
`rf04_first_strike_still_resets`, `rf04_edit_during_inflight_save_gets_history` (2 rows, disk "21Hello"),
`rf04_unread_editor_dropped_after_write`, `rf04_unreadable_file_is_refused` (directory as file → `Refused`, no close),
`rf04_hard_ceiling_resets` (`soft_structs=0,hard_structs=0`), `rf04_memory_growth_refused` (ledger budget 1).
Acceptance: `ACC_LIB && PAR(test/ws/validation.test.ts test/ws/apply-process.test.ts test/ws/budget.test.ts)`.

**RF-05 access and shutdown** (std; deps RF-02, RF-03; adopts none). Owns `ws/authorize.rs`, `ws/presence.rs`,
`ws/route.rs`, `ws/mod.rs`, `routes/share.rs`, `ws/route/tests.rs`, `ws/route/tests/rf05_access.rs`,
`tests/parity/test/ws/budget.test.ts`. I8, I11, M2 (relieve), I6 (flush_all), I1 (end to end), M7 (budget tighten).
1. D-077: identity `links:<created_by>` for anonymous link sockets (doc comments; tests `authorize.rs:247-251`,
   `route/tests.rs:395`).
2. D-079: `WsAuth.link_id: Option<String>`; `Presence::join(.., link_id: Option<String>, revoke: CancellationToken)`;
   `Presence::revoke_link(&self, project_id, link_id) -> usize`; `Collab::revoke_link(&self, project_id, link_id) ->
   usize`; reader branch on `revoke.cancelled()` → (1013, ACCESS_CHANGED), stop forwarding; `revoke_share` calls it.
3. `ActorRegistry::relieve` posts `QuietTimer` for `Unload` too (never `Shutdown`).
4. `flush_all` = `flush_all_report(Duration::from_millis(1500))`; `pub(crate) async fn flush_all_report(&self, log_after:
   Duration) -> Vec<String>`: stops the pool concurrently; returns and logs (ERROR) the keys unanswered at `log_after`,
   then keeps waiting.
5. budget.test.ts: the kill close accepts only RESET or TOO_COSTLY (D-066.2, :263); new Rust-only row: a write-link
   holder cut off with SLOW_CLOSE leaves the minter's own socket editing (D-077).
Tests: `rf05_link_spend_never_slows_the_minter`, `rf05_revoking_a_link_closes_its_sockets` (anonymous `wl` socket closed,
no frame forwarded after; an owner socket with `wl` stays), share.rs DELETE cancels a registered member's token,
`rf05_relief_posts_quiet_timer`, `rf05_flush_reports_unanswered_documents`, `rf05_panic_closes_every_socket`
(`real()` + `PANIC_FRAME` → (1011, SERVER_ERROR); a new socket syncs). Acceptance: `ACC_LIB && bash .swarm/cargo.sh test
--lib routes::share && PAR(test/ws/connect.test.ts test/ws/budget.test.ts test/ws/shutdown.test.ts)`.

**RF-06 parity evidence and cleanup guard** (std; deps RF-01, RF-02, RF-03; adopts none). Owns
`tests/parity/test/ws/{live-text,apply-process,protocol}.test.ts`, `rust-server/src/cleanup.rs`,
`rust-server/src/claim.rs`. I12b, I12d, M4, M7 (awareness row).
1. live-text: the delete-drops-doc describe gets its own server (`YJS_SAVE_DEBOUNCE_MS=300`, `YJS_GC_MS=600`, 70f304b's
   values) and waits 1,500 ms before each "absent" check; new rows: a socketless dirty document waiting for GC, and an
   alias tab (`%2E/other.typ`) closed FILE_DELETED with the file still absent.
2. apply-process: "another document keeps editing through the kill" runs on a server with `YJS_APPLY_WORKERS=1`; asserts
   every `saved` seq up to the last and 20 more frames after the kill with no close (M5).
3. protocol: Rust-only rows: a 100 KiB awareness frame is not relayed and its sender stays open; past
   `awareness_burst_bytes` frames are not relayed.
4. M4: `cleanup.rs` and `claim.rs` take the project guard per project around dir removal + `discard`.
Tests: the rows above; cleanup/claim unit test (held guard delays the removal). Acceptance: `bash .swarm/cargo.sh test
--lib cleanup && bash .swarm/cargo.sh test --lib claim && bash .swarm/cargo.sh clippy --all-targets -- -D warnings &&
PAR(test/ws/live-text.test.ts test/ws/apply-process.test.ts test/ws/protocol.test.ts) && PARITY_TARGET=node pnpm exec
vitest run test/ws/live-text.test.ts test/ws/protocol.test.ts`.

Ownership check: types.rs, limits.rs (RF-00); protocol.rs (RF-00 → RF-01); frames.rs (RF-01 → RF-04); doc.rs, save.rs
(RF-00 line → RF-03 → RF-04); route.rs (RF-00 line → RF-02 → RF-05); mod.rs, presence.rs (RF-02 → RF-05); route/tests.rs
(RF-00 → RF-05); validation.test.ts (RF-04), budget.test.ts (RF-05). Within each wave no file has two owners.

## 3. Minors
| # | Verdict | Leaf / reason |
|---|---|---|
| M1 | fix | RF-03 (scan refuses origin ≥ 2³¹; cost.rs checked). |
| M2 | fix | RF-03 (actor unloads only with no sockets, Gc ending) + RF-05 (relief posts QuietTimer). |
| M3 | fix | RF-02 (Refused → 1008, no presence) + RF-04 (refuse_all answers Refused). |
| M4 | fix | RF-06 (guard around removal + discard, as `delete_project`). |
| M5 | fix | RF-01 (reload time out of the frame's charge); evidence RF-06. |
| M6 | record | Node's `writeFileSync` is non-atomic too; the fix (temp + fsync + rename) is in `storage.rs`, shared with every HTTP write: a follow-up leaf, not this wave. D-076's guardless shutdown write makes it slightly likelier. |
| M7 | split | awareness > 64 KiB: RF-01 + RF-06; budget.test.ts tighten: RF-05; diff-bound timing tests: WS-14's release job; LARGE placement at socket level and the log-redaction black-box check: record (WS-14 inventory). |
| M8 | record | Node has no caps either; the cut-over doc lists per-socket sync copies, no per-identity socket or document cap, and read-only sockets that open documents for missing files (I2's "consider"); recommend a per-identity live-document cap as a follow-up. |
Also for the cut-over doc: link expiry and max uses are checked at connect only (as Node); no collaborator-removal route exists.

## 4. WS-14 interplay
- WS-14 restarts from 93615fc after wave 2 merges, rebased on the new tip.
- **I12a belongs to WS-14:** a release-build parity job on `test/ws` with no `YJS_TEST_LIMITS`, which also runs the six
  debug-ignored diff timing tests; and honest heavy rows at default limits (a replace-all; about 60 s of whole-state typing
  on a V2_MAX document). WS-14's brief must add `.github/workflows/ci.yml` and `tests/parity/src/server.ts`
  (`PARITY_RUST_PROFILE=release` selects `target/release`) to its owns.
- I12b, I12d: RF-06; M7's budget tighten: RF-05; I12c: RF-03, RF-04 (unit). WS-14 item 3 keeps its socket-level memory
  row, now expecting a quiet Gc unload (no 1001) and in-flight bytes in the ledger.
- attack.test.ts updates: D-074 (one reset per account; its 2nd costly frame closes only the sender and starts the
  cooldown); D-078.2 (awareness flood relayed up to burst + 64 KiB/s, charged); D-071 (a memory row: several sockets
  streaming 8 MiB awareness and ignored frames keep RSS under budget + margin); D-075 (a non-reading socket is gone 30 s
  after its close). latency.test.ts reports p99 with the in-flight caps at their defaults.
- ws-port.md drops the gaps fixed here (M2, M3) and lists §3's records; the cut-over doc adds D-076 and the in-flight caps.

## 5. Owner decisions
1. D-074: option C (recommended), B or A. 2. D-076: write without the project guard at shutdown after 1 s. 3. D-078.2:
bucket (recommended) or drop awareness. 4. D-073: aliases merge into one document (Rust-only difference). 5. Whether the
in-flight caps (16/32/256 MiB) and a per-identity document cap (M8) must be production env vars before the cut-over.
