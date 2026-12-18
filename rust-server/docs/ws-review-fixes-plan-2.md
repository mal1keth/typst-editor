# WS review fixes, round 2: plan (subplanner draft; PROPOSED items wait for DESIGN.md)

Input: `ws-review-fixes-7736dc1.md` and `ws-review-repro-7736dc1.patch` (notes folder). Lines are at tip f26d9da (its `src/ws` is
byte-identical to 7736dc1). Proposals start at D-083 (D-082 is EST-1's deadline); the rest binds the leaves. `types.rs` and the shared
test constructors change only in RF2-00 (D-061). **EST-1 owns until it merges:** `ws/cost.rs`, the constants in `ws/limits.rs`, `docs/ws-limits.md`,
`examples/crdt_bench.rs`, `apps/server/scripts/crdt-bench/*`, `src/config.rs` (the deadline default), the D-064 row of
`validation.test.ts` and the kill-test attack of `apply-process.test.ts`. Only RF2-06 (config.rs, limits.rs) touches any of them, after
the merge; every new constant below lives outside `limits.rs`, and no leaf edits validation.test.ts or apply-process.test.ts.

## 1. Findings: root cause, design, first failing test (priority order)

**N0, Critical (with N9).** Root: `route.rs:218-221` takes `min(len, cap)` permits and skips `n == 0`: an empty text frame takes none,
a 1-byte frame one; nothing counts frames, so the unbounded mailbox (`mod.rs:380`) holds any number of 192 B `DocCmd::Frame`s; an
Ignore frame is charged its ~0.2 µs parse (`frames.rs:85`); `budget.rs:212-214` pushes one `(t, ms)` per charge, pruned only by the
60 s sweep. **PROPOSED D-083, every frame has a floor cost (amends D-071.1, D-071.4):**
1. Each byte semaphore gives `min(max(len, 512), cap)` permits (`FRAME_MIN_PERMITS`, above a queued empty frame's ~300 B real cost).
2. First, one of 1,024 frame permits per socket (`SOCKET_INFLIGHT_FRAMES`). Back-pressure only: an honest tab waits, never closes.
3. The mailbox is thereby bounded: ≤ `doc_inflight_bytes`/512 = 65,536 frames per document, ≤ 524,288 per process, their real memory
   under what the ledger counts. The channel type stays unbounded (D-071 rejected a bounded one: one writer's frames would block
   Attach, Detach and Flush); non-frame commands are bounded by sockets and callers.
4. A frame without an update (Ignore, Awareness, AwarenessTooBig, the C3/undecodable/mismatched-base paths) is charged ≥ 20 µs
   (`MIN_GATE_CHARGE`): 100k empty frames empty a session bucket. Rust-only (no parity row pins it). Rejected: close after K Ignores.
5. N9: spend records coalesce into 100 ms slots per identity (≤ 101 per 10 s window; AB:137-156's sums move ≤ 100 ms at the edge).
Test first: RF2-01 `rf2_empty_frames_take_permits` (today all 2,000 empty frames pass), `rf2_doc_cap_counts_empty_frames`; RF2-03
`rf2_ignored_frames_charged_at_least_20us`; RF2-02 `spends_coalesce_per_slot`. RSS: adopted `review_busy_flood_*` (writer ≤ control + 100 MB).

**N2.** Root: `doc.rs:405-410` acts on Shutdown only when Live; `save.rs:43-44` bounds the guard wait only for a save started in a
Shutdown ending, otherwise `pending()` (`save.rs:57`). A Gc, Reset or Compact final save, or a Live debounced save, waiting for the
guard at SIGTERM outlives `FLUSH_TIMEOUT` (`lib.rs:41,169`). **PROPOSED D-084, once shutdown starts every guarded save's wait is
bounded (amends "D-076 amended"):** a `LockMode::Acquire` save waits unbounded until the shutdown flag is triggered (in a Shutdown
ending: from the start), then at most `shutdown_guard_wait`, then writes D-076's recovery file. Live, Gc, Reset and Compact alike;
`recovered_version` already stops the final save rewriting the same version; Discard still saves nothing (the file was deleted).
Rejected: converting an Unloading phase to Shutdown on the command (it arrives only after the 5 s drain; the flag at SIGTERM).
Test first (RF2-04): `rf2_shutdown_during_gc_unload_writes_recovery` (adopts `review_shutdown_during_gc_unload_waits_for_the_guard`),
`rf2_shutdown_during_reset_writes_recovery`, `rf2_waiting_live_save_recovers_at_sigterm`; row 2 of `shutdown-recovery.test.ts`
(adopts the patch's "REVIEW N2").

**N7, N8.** Root: `save.rs:330-332` names `<encoded path>.<ms>.typ` (the temp name adds 22 B): encoded paths over ~215 B fail
ENAMETOOLONG; `save.rs:344-346` fsyncs only the leaf dir; the scan skips `.tmp` (`:362-367`); nothing deletes `recovery/`.
**PROPOSED D-085, recovery names and hygiene (amends D-076 amended items 1-2):**
1. An encoded path over 150 B is named `%h<first 32 hex of SHA-256(canonical path)>.<ms>.typ` (the encoder never emits a bare `%`,
   so no readable name collides), with a sidecar `%h<hash>.<ms>.path` holding the canonical path, written first, atomically.
2. After `create_dir_all`, `recovery/<id>`, `recovery/` and `DATA_DIR` are fsynced (best effort); the leaf again after each rename.
3. The startup scan logs a WARN per `.tmp` ("incomplete recovery file … may hold the only copy of unsaved edits"), reads sidecars,
   and deletes files older than 30 days (`.typ`/`.path` by the name's ms, `.tmp` by mtime), one WARN each, then empty project dirs.
4. Deleting a project deletes `recovery/<id>` (DELETE /api/projects/:id; guest cleanup and claim via `Storage::remove_project_dirs`).
   A GitHub pull (which also calls `delete_project_dir`) does not.
5. The operator restores a file by hand, then deletes it (the cut-over doc says how); there is no in-app acknowledgement.
Test first (RF2-04): `rf2_long_path_recovery_uses_a_hashed_name` (today ENAMETOOLONG), `rf2_scan_reports_tmp_and_expires_old_files`,
`rf2_project_delete_removes_recovery`.

**N3 + N6.** Root: `authorize.rs:150-154` gives every anonymous link socket `links:<created_by>`, read and write links alike;
`frames.rs:226-231`, `:253-257` call `note_kill` on it and `budget.rs:434-450` keys kills and cooldowns by it, so one holder cools
every anonymous holder of the minter (N3); `doc.rs:439-445` charges each attach's sync to that identity and `route.rs:183` never gates
Read (N6). **PROPOSED D-086, budget identities per link (replaces D-077; amends D-074 and D-078.1):**

| socket | identity | parent |
|---|---|---|
| a user, permission ≥ Write / anonymous, link ≥ Write | `user:<userId>` / `links:<minter>:<linkId>` | none / `links:<minter>` |
| permission Read: a user / anonymous | `read:user:<userId>` / `read:link:<linkId>` | none |

1. Kills (D-074's strikes), cooldowns and the identity bucket key on the identity: one link's holders reset a document at most once
   per 5 min, and only that link cools down.
2. The parent is charged everything its links are, with 4 × the identity capacity and refill, and records their kills with a
   threshold of 4 × `kills_to_cooldown`; its debt or cooldown refuses all the minter's links. One link alone cannot reach it (cut off
   after 2 strikes and ≤ 1 full charge), so one holder never locks out the minter's other links; minting links multiplies a
   minter's anonymous budget at most 4×.
3. Read sockets charge their syncs to their own `read:` identity (no writer shares it; no parent), and every connect, Read included,
   passes `admit_connect`. Phase C's K3 row (a user in cooldown still reads) holds: its `read:user:` identity is not in cooldown.
4. `overloaded_for` and spend records stay per identity (the shed falls on the heaviest link).
Option B, strikes per session for link identities: no same-link lockout, but each new session gets a fresh first strike, so resets
become unlimited (I3 again). Recommended: the table. **Owner:** holders of the *same* link still share its cooldown.
Test first: authorize (`wl` → `links:writer:l2`, `rl` → `read:link:l1`, reader → `read:user:reader`); budget
`minter_cap_cools_every_link`; route `rf2_read_link_in_debt_is_refused_at_connect` (today never gated); budget.test.ts's rewritten
row and new N6 row.

**N5.** Root: `presence.rs:153-161` checks every non-joining member with `send_checked`, but a member's own connect sync was queued
unchecked (O4) and may alone exceed `sync_buffer_bytes`; Node never checks presence (ys:638-705). **PROPOSED D-087, a member's connect
backlog is exempt (replaces D-081):** at join `allowance` = its `queued` before its own list; a broadcast closes a member only past
`sync_buffer_bytes + allowance`; the joiner's own list stays unchecked. Memory stays bounded (≤ limit + its own sync). Option A: no
presence check (exactly Node; a non-reading member's queue then grows with every join and leave). Recommended: D-087. Test first:
RF2-05 `rf2_join_does_not_close_a_member_still_downloading` (adopts `review_join_kicks_a_member_still_downloading`);
`rf02_presence_over_the_limit_closes_1013` stays green.

**N1.** Root: `route.rs:119-128` authorizes before the upgrade; the token joins presence only after `collab.open` (`route.rs:203-205`);
`presence.rs:95-104` cancels current members only; `read_loop`'s selects (`route.rs:359`, `:404`) are unbiased; frames already in the
mailbox are applied after the revoke (`frames.rs:71-76`). **PROPOSED D-088, no frame applied after a revoke (amends D-079):**
1. `Presence` remembers revoked (project, link) for 10 min (≤ 10,000, under the members' mutex); a join with a remembered link cancels
   its token and is not added. `revoke_share` updates the DB before `revoke_link`, so a socket authorized before the update is either
   a member at the revoke or finds the entry at its join.
2. The reader's selects are `biased` with the close branches first, and it re-checks the token before forwarding.
3. The actor drops frames of a socket whose token (`ConnInit.revoke`) is cancelled and marks it closed: after `revoke_link` returns,
   no frame of that socket is applied.
Rejected: a DB re-read per join or frame. Test first: RF2-05 `rf2_revoke_during_open_closes_the_socket` (adopts
`review_revoke_during_open_is_missed`), RF2-03 `rf2_revoked_socket_frames_are_dropped`.

**N10, E3.** Root: `frames.rs:94-97` closes a bad_bytes frame uncharged; `ceilings.rs:204-219` lets in-flight bytes make
`refuses_growth` true for the largest document, maybe another tenant's, which then resets with no strike (`frames.rs:237-243`);
`decode_state_vector` (`frames.rs:157`) is untimed; a frame waiting for document or process permits is in memory but not in the ledger
(E3, `route.rs:403-425`). **PROPOSED D-089, the ledger counts waiting frames; only documents refuse growth (amends D-071.2):** a frame
read and waiting for permits counts in `waiting_bytes`; in-flight and waiting bytes count in `total`, `over_budget` and `relief` (they
may unload idle documents and drop idle mirrors), but `refuses_growth` compares document estimates alone with the budget. Internal:
bad_bytes frames and the base decode are charged; `read_loop` is biased (D-088.2). Test first: ceilings
`inflight_bytes_never_refuse_growth`; RF2-01's `waiting_bytes` rows; RF2-03 `rf2_bad_bytes_frame_is_charged`.

**D-080, unimplemented.** Root: no env vars in `config.rs:141-150`, `limits.rs:256-260`. **PROPOSED D-090 (names):**
`YJS_SOCKET_INFLIGHT_BYTES` (16 MiB), `YJS_DOC_INFLIGHT_BYTES` (32 MiB), `YJS_PROCESS_INFLIGHT_BYTES` (256 MiB),
`YJS_AWARENESS_BURST_BYTES` (8 MiB), `YJS_AWARENESS_REFILL_BYTES` (65,536/s); integers by D-022's rules; 0 or invalid → the default;
`YJS_TEST_LIMITS` wins. Test first: RF2-06 `d090_env_feeds_limits`.

**N4 (Minor, observation):** FIFO semaphores can hold a keystroke behind 8 MiB acquires; small at the defaults. No change; WS-14 measures it.
**Evidence gaps.** E1 → RF2-03 (a real pool: the panic path's `pool.drop_doc`, M5's `measured.rebuild`, `flush_all`'s concurrent
`pool.shutdown`, each with a mutation check). E2 → RF2-04 adopts the real SIGTERM test (through `run_with`'s 5 s drain, 2 s flush,
8 s cap). E3 → RF2-01. The 'fresh sockets' flake (`budget.test.ts:327-340`) → RF2-02 (moved from WS-14). E4's rest: WS-14's inventory.

## 2. Leaves (file-disjoint waves, ≤ 3 at once)

`ACC` = `bash .swarm/cargo.sh build && bash .swarm/cargo.sh test --lib ws:: && bash .swarm/cargo.sh clippy --all-targets -- -D warnings`
(build first: mirror and real-pool tests need the binary). `PAR` = `(cd tests/parity && PARITY_TARGET=rust PARITY_MAX_WORKERS=2 pnpm
exec vitest run test/ws/)`: every leaf runs all of test/ws on Rust. Timing-sensitive runs (RSS, latency) set `HEAVY_EXCLUSIVE=1` on
`cargo.sh` (it calls heavy.sh); never wrap cargo.sh in heavy.sh (same lock: it waits forever). Helpers: route tests parent and
`rf_helpers` (`start`, `prepare`, `seed`, `jwt`, `Client.gate`, `real_with`, `open_as`, `next_json`, `ydoc`, `upd`); doc tests parent
and `rf_helpers` (`world`, `attach`, `send`, `frame`, `whole`, `client`, `disk`, `live_text`, `until`, `spawn_doc_with`, `siblings`).

### Wave 0
**RF2-00 seams** (std; deps none). Owns `ws/types.rs`, `ws/persist.rs` (struct + its test `deps`), `ws/mod.rs` (`dup`,
`spawn_doc_actor`), `ws/route.rs` (`connect` only), `ws/doc/tests.rs`, `ws/doc/tests/{rf_helpers,rf03_actor,rf04_refusals}.rs`,
`ws/route/tests.rs`, and the new empty files.
1. `ConnInit` gains `pub revoke: tokio_util::sync::CancellationToken` (doc: cancelled when the link that raised the permission is
   revoked, D-079/D-088); its `identity` comment lists D-086's forms. `PersistDeps` gains `pub shutdown: crate::state::Shutdown`.
2. `connect` creates `let revoke = CancellationToken::new();` before `ConnInit` and passes clones to `ConnInit` and `presence().join`
   (delete the later creation); `dup` clones it; `spawn_doc_actor` sets `shutdown: d.shutdown.clone()`; test `ConnInit`s
   (doc/tests.rs:98, :699; rf04_refusals.rs:164) get `revoke: Default::default()`; test `PersistDeps` (persist.rs:251; doc/tests.rs:75,
   :585; doc rf_helpers.rs:33; rf03_actor.rs:16) get `shutdown: <state>.shutdown.clone()`.
3. doc/tests.rs appends `mod rf2_actor; mod rf2_recovery; mod rf2_budget;`; route/tests.rs appends `mod rf2_socket; mod rf2_pool;
   mod rf2_access; mod rf2_presence;`; each new file holds only `//! RF2-0N: <title>`.
Out of scope: any behaviour. Acceptance: `ACC && PAR`.

### Wave 1: RF2-01, RF2-03, RF2-04
**RF2-01 frame floor and ledger** (opus; deps RF2-00; N0 route, N10 ceilings and biased, E3, D-088.2). Owns `ws/route.rs`,
`ws/ceilings.rs`, `ws/route/tests/rf02_socket.rs`, `ws/route/tests/rf2_socket.rs`.
1. route.rs: `const FRAME_MIN_PERMITS: u64 = 512; const SOCKET_INFLIGHT_FRAMES: usize = 1024;`; `Conn.frames: Arc<Semaphore>`
   (1,024, made in `connect`). `take_permits(conn: &Conn, len)` takes one `frames` permit first, then per `(sem, cap)`
   `n = (len as u64).max(FRAME_MIN_PERMITS).min(*cap).min(u32::MAX)`, skipping only `n == 0` (a 0 cap); all into `FramePermit`.
2. Before the permits: `let waiting = collab.ledger().note_waiting(text.len() as u64);`, dropped as soon as the permit select returns.
3. Both `read_loop` selects get `biased;` ordered shutdown, doc closed, revoke, close watch, deadline, then `stream.next()` /
   `take_permits` last. After the permits, `if conn.revoke.is_cancelled()`: close (1013, ACCESS_CHANGED), drop the frame.
4. ceilings.rs: `waiting: Arc<AtomicU64>`; `pub fn note_waiting(&self, bytes: u64) -> WaitingBytes` (guard, subtracts on drop);
   `pub fn waiting_bytes(&self) -> u64`; `total`, `over_budget`, `relief` add it; `refuses_growth(doc)` = Σ document estimates >
   budget && `largest() == Some(doc)`.
5. rf02_socket.rs: `frame300` → `frame600` (`repeat(600 - 19)`); `three_then_the_rest` with caps 2000: in flight 1800 (2000 for the
   process cap), after the first release `600 × (total − 3)`, and `waiting_bytes() == 600` while held; make `Mode`, `Seen`, `Fake`,
   `fake`, `holding_actor`, `frame600` `pub(super)`.
Tests (rf2_socket.rs): `rf2_empty_frames_take_permits` (`fake("", Hold)`; the owner sends 2,000 `""`; `wait_frames(1024)`, 150 ms;
`frames() == 1024`, `inflight_bytes() == 1024*512`; release; `wait_frames(2000)`; release; `inflight_bytes() == 0`);
`rf2_doc_cap_counts_empty_frames` (`doc_inflight_bytes=5120`, two sockets × 20 → 10 held); `#[ignore]` `rf2_busy_flood_writer` and
`rf2_busy_flood_reader_control` (the patch's `busy_then_empty_flood`; LiveText answers within 300 s). ceilings.rs:
`inflight_bytes_never_refuse_growth` (budget 1000, largest doc 900, 200 in-flight permits held → `over_budget`, not
`refuses_growth`; doc at 1100 → refuses), `waiting_bytes_count_in_the_ledger`. Out of scope: presence.rs, the read gate, mod.rs.
Acceptance: `ACC && PAR`. Measurement (report both peaks; reviewer rejects writer − control > 100 MB): `for t in rf2_busy_flood_writer
rf2_busy_flood_reader_control; do HEAVY_EXCLUSIVE=1 /usr/bin/time -l bash .swarm/cargo.sh test --lib ws::route::tests::rf2_socket::$t
-- --ignored --exact 2>&1 | grep -E "maximum resident|test result"; done`.

**RF2-03 actor frame path, real pool** (opus; deps RF2-00; D-083.4, D-088.3, N10 frames, E1). Owns `ws/frames.rs`, `ws/doc.rs`,
`ws/doc/tests/rf2_actor.rs`, `ws/route/tests/rf2_pool.rs`.
1. doc.rs `Conn.revoke: CancellationToken` from `conn.revoke` at attach; frames.rs `on_frame` after the closed/read-only check: token
   cancelled → `closed = true`, return.
2. `const MIN_GATE_CHARGE: Duration = Duration::from_micros(20);` `charge_gate` charges `took.max(MIN_GATE_CHARGE)`.
3. bad_bytes: close (1008, MALFORMED), then `self.charge_gate(i, parse_started.elapsed())`. 4. `decode_state_vector(&base)` is timed
   and its time added to both `charge_gate` calls of that branch.
5. Seam: `#[cfg(test)] pub(crate) static LAST_PARTS: Mutex<Vec<(u64, FrameParts, Duration)>>`, pushed `(gen, parts,
   measured.rebuild)` after `frame_parts` in `on_update`.
Tests (rf2_actor.rs, a local `attach_as(tx, id, identity, seq_key, revoke)` per the patch): `rf2_revoked_socket_frames_are_dropped`
(cancel A's token; A's edit → bystander gets no update in 300 ms, LiveText None); `rf2_ignored_frames_charged_at_least_20us`
(`session_capacity_ms=2,session_refill_ms=0`; 200 `""` → (1013, SLOW_DOWN)); `rf2_bad_bytes_frame_is_charged`
(`session_capacity_ms=1,session_refill_ms=0`; data of 1,000,000 elements plus a final `"x"` → (1008, MALFORMED); a second socket of
the same seq_key sends a valid edit → (1013, SLOW_DOWN)). Real pool (`PoolConfig` as mirror.rs tests' `config`, exe
`target/<profile>/typst-editor-server`, `small_slots` 1, `pool.shutdown()` at the end): `rf2_panic_drops_the_pool_mirror` (edit,
`PANIC_FRAME`, `until(tx.is_closed())`, `pool.apply(gen, None, delta)` is `Missing { charge_to: None }`); `rf2_rebuild_is_measured_apart`
(edit, `pool.drop_doc(gen)`, edit → the last `LAST_PARTS` entry of `gen` has rebuild > 0). rf2_pool.rs `rf2_flush_all_with_a_real_pool`
(`real_with`'s body with `pool: Some`, save 60 s; edit; `flush_all_report(1500 ms)` empty; disk has the edit; `pool.apply(999_999,
None, Arc::from(vec![0u8, 0]))` is `Busy { .. }`). Mutation check (report, then restore): each E1 test fails without doc.rs:158-160,
frames.rs:315 and mod.rs:481-484 respectively. Out of scope: save.rs, budget.rs. Acceptance: `ACC && PAR`.

**RF2-04 shutdown recovery** (opus; deps RF2-00; N2, N7, N8, E2). Owns `ws/doc/save.rs`, `src/storage.rs`, `src/routes/projects.rs`
(`delete_project` only), `ws/doc/tests/rf2_recovery.rs`, `tests/parity/test/ws/shutdown-recovery.test.ts` (new).
1. `start_persist`: `let ending_shutdown = matches!(self.phase, Phase::Unloading { why: Ending::Shutdown, .. });` the wait is
   `async move { if !ending_shutdown { shutdown.wait().await } tokio::time::sleep(guard_wait).await }` with `shutdown =
   self.env.persist.shutdown.clone()`, `guard_wait = limits.shutdown_guard_wait`; `TimedOut` writes the recovery file as today.
2. `write_recovery_file`: encoded path > 150 B (`RECOVERY_NAME_MAX`) → `%h{32 hex of sha2::Sha256}.{ms}.typ`, sidecar `….{ms}.path`
   (canonical path) written first (temp, fsync, rename); after `create_dir_all` fsync the dir, `recovery/` and `DATA_DIR`; the dir
   again after the renames; the dir name is storage.rs `RECOVERY_DIR`.
3. `scan_recovery` (same signature; returns the `.typ` count): `.path` skipped; `.tmp` → WARN; hashed names take the sidecar's path
   ("unknown path" if missing); older than `RECOVERY_KEEP_DAYS` = 30 → deleted with a WARN; empty project dirs removed.
4. storage.rs: `pub const RECOVERY_DIR: &str = "recovery";` `pub fn delete_recovery_dir(&self, id) -> Result<(), AppError>` (validates
   with `resolve_project_path(data_dir/RECOVERY_DIR, id, None)`, removes if present); `remove_project_dirs` calls it per id (WARN on
   error); `delete_project` calls it after `delete_project_dir` (WARN on error; never fails the request).
Tests (rf2_recovery.rs, limits `shutdown_guard_wait=200`; logs captured as in state.rs `startup_logs_recovery_files`):
`rf2_shutdown_during_gc_unload_writes_recovery` (edit "Z", 200 ms, take the guard, Detach (GC 100 ms), 400 ms, `w.st.shutdown.trigger()`,
Shutdown → answered < 3 s; one `.typ` = "ZHello"; disk "Hello"); `rf2_shutdown_during_reset_writes_recovery` (+
`soft_structs=0,hard_structs=0`; guard held; an edit is refused HARD → reset; trigger + Shutdown → answered < 3 s; one `.typ` = "Hello");
`rf2_waiting_live_save_recovers_at_sigterm` (save 100 ms; guard held; edit; 400 ms; trigger only → a `.typ` = "ZHello" within 2 s;
then Shutdown answered < 3 s, still one `.typ`); `rf2_long_path_recovery_uses_a_hashed_name` ("chapters/" + "章"×80 + "/main.typ":
name starts `%h`, ≤ 64 B; sidecar = the path; scan counts 1 and logs the path; encoded length 150 stays readable, 151 is hashed);
`rf2_scan_reports_tmp_and_expires_old_files` (`main.typ.1000.typ` deleted; a fresh file stays; a `.tmp` WARNed, not counted);
`rf2_project_delete_removes_recovery` (`delete_recovery_dir` and `remove_project_dirs`). Parity shutdown-recovery.test.ts: the patch's
file under `describe.skipIf(TARGET !== "rust")`, every `appendFileSync` removed; both rows assert `exit.code === 0`, the live file
unchanged, exactly one `*.typ` under `recovery/` = `"= Hello\nunsaved line"`; row 1 the next start's log matches /recovery file/,
row 2 the shutdown log does. Out of scope: doc.rs, frames.rs, lib.rs timings. Acceptance: `ACC && bash .swarm/cargo.sh test --lib
storage && bash .swarm/cargo.sh test --lib state && PAR && (cd tests/parity && PARITY_TARGET=rust pnpm exec vitest run test/projects/
&& for i in 1 2 3; do PARITY_TARGET=rust pnpm exec vitest run test/ws/shutdown-recovery.test.ts || exit 1; done)`.

### Wave 2: RF2-02, RF2-05, and RF2-06 once EST-1 has merged (otherwise RF2-06 runs alone in wave 3)
**RF2-02 identities, budgets, flake** (opus; deps RF2-01 for route.rs; N3, N6, N9). Owns `ws/budget.rs`, `ws/authorize.rs`,
`ws/route.rs` (the gate only), `ws/route/tests/{rf2_access,rf05_access}.rs`, `ws/doc/tests/rf2_budget.rs`,
`tests/parity/test/ws/budget.test.ts`.
1. authorize.rs builds D-086's identity from the final permission, the user and the matched link's `id`/`created_by` (kept apart
   from `link_id`, D-079's "raised the permission"); module doc updated.
2. N9: `spends: HashMap<String, VecDeque<(f64, f64)>>`; `note_spend` adds to the back slot when `now - slot.0 < 100.0`
   (`SPEND_SLOT_MS`), else pushes `(now, ms)`; `recent_spend` pops the front while `now - t >= window`; `#[cfg(test)] fn
   spend_entries(&self, id) -> usize`.
3. D-086: `fn parent(id) -> Option<String>` = `id.strip_prefix("links:")?.rsplit_once(':')` → `links:<minter>`; `MINTER_FACTOR =
   4.0`, `MINTER_KILLS_FACTOR = 4`. `charge_split`, `charge_rebuild`, `charge_full_capacity` also spend the parent (capacity and refill
   × 4; a full charge costs it the identity capacity); `in_debt` also refuses on the parent's debt or cooldown; `note_kill` records on
   both, starts the cooldown of each that reaches its threshold, returns Stop if either did.
4. route.rs `connect`: `admit_connect` for every permission (delete the `!= Permission::Read` condition).
Tests: authorize table (`rl` → `read:link:l1`; `wl` → `links:writer:l2`; bad JWT + `rl` → `read:link:l1`; stranger + `rl` →
`read:user:stranger`; reader → `read:user:reader`; reader + `wl` → `user:reader`; owner → `user:owner`). budget:
`spends_coalesce_per_slot` (10,000 charges in 1 s of the injected clock → ≤ 11 entries, same sum; 0 after 10 s);
`links_strikes_cool_one_link_only`; `minter_cap_cools_every_link` (2 kills on each of l1-l4 → l5 refused);
`minter_bucket_is_4x` (`identity_capacity_ms=10`, refill 0: 11 on l1 → l2 still admitted; 10 each on l2-l4 → l5 refused);
`read_identities_have_no_parent`. rf2_access.rs: `rf2_read_link_in_debt_is_refused_at_connect` (capacity 1, refill 0; charge
`read:link:l1` 10 → an `rl` socket gets (1013, SLOW_DOWN)); `rf2_read_socket_of_a_user_in_cooldown_connects` (2 kills on
`user:reader`; the reader still syncs). rf05_access.rs:11-20: `links:writer` → `links:writer:l2`, plus a holder of a second write link
of `writer` (insert `l9`) syncs. rf2_budget.rs: adopt `review_links_identity_cooldown_by_two_cheap_frames` with `links:owner:lA`/`lB`
(lB's connect and frame Ok; `user:owner` Ok). budget.test.ts: header updated; the :208 row becomes "each share link has its own
bucket; a minter's links share four" (`identity_capacity_ms=80,identity_refill_ms=0`, six write links of one minter: A, B, E connect;
A spends until SLOW_CLOSE; B types and is saved; C, D, F each open and, unless refused at connect, spend; each ends SLOW_CLOSE; E types
→ SLOW_CLOSE; the seeder stays open); the :228 row retitled D-086; a new N6 row (`identity_capacity_ms=20,identity_refill_ms=0`,
project `{main.typ: bigFile, "small.typ": "Hello"}`, a read link and a write link of one minter; the writer opens small.typ with
`connect`; the reader opens and closes main.typ until `closedBeforeSync` is SLOW_CLOSE (≤ 200 tries, required); then the writer
types and is saved); the flake at :316-340: before the spend a second account (`addCollaborator` write) opens `barrier`; after
`spender.closed` the barrier types "z", then `until(() => watcher.messages.some((m) => m.type === "update" &&
Y.decodeUpdate(Uint8Array.from(m.data as number[])).structs.some((s) => s.id.client === barrierTab.clientID)))`, and only then
sample `relayed`. Out of scope: presence.rs, frames.rs. Acceptance: `ACC && PAR && (cd tests/parity && for i in $(seq 20); do
PARITY_TARGET=rust pnpm exec vitest run test/ws/budget.test.ts -t "fresh sockets" || exit 1; done)`.

**RF2-05 presence: revocation and backlog** (opus; deps RF2-00; D-087, D-088.1). Owns `ws/presence.rs`, `ws/route/tests/rf2_presence.rs`.
1. One mutex holds `struct State { projects: HashMap<String, Vec<Member>>, revoked: HashMap<(String, String), Instant> }`;
   `REVOKED_KEEP` = 600 s, `REVOKED_MAX` = 10,000.
2. `revoke_link` prunes entries older than `REVOKED_KEEP`, inserts `(project, link)` (dropping the oldest past `REVOKED_MAX`), cancels
   matching members, returns how many.
3. `join`: a `link_id` found in `revoked` cancels `revoke` and returns (no member, no broadcast). Otherwise `Member.allowance =
   queued.load(SeqCst) as u64` read before the push; `broadcast` checks non-joiners with `limit.saturating_add(m.allowance)`.
Tests: presence.rs `a_join_with_a_revoked_link_is_cancelled`, `the_connect_backlog_is_exempt` (joined with queued 1000, limit 100:
not closed at 1050, closed at 1101); `a_member_over_the_limit_is_closed_1013` unchanged. rf2_presence.rs:
`rf2_revoke_during_open_closes_the_socket` (the patch's `slow_actor` and steps → client gets `Close(1013, ACCESS_CHANGED)`, no frame
logged after the revoke); `rf2_join_does_not_close_a_member_still_downloading` (`real_with(60_000,
"sync_buffer_bytes=1000,close_timeout=500")`, main.typ first rewritten as `"x".repeat(5000)`; the patch's steps → A drains sync and
presence lists, no Close). Out of scope: route.rs. Acceptance: `ACC && PAR`.

**RF2-06 D-080's env vars** (std; deps EST-1 merged; D-090). Owns `src/config.rs`, `ws/limits.rs` (`defaults()` and its tests).
1. Five `Config` fields `yjs_socket_inflight_bytes` … `yjs_awareness_refill_bytes` via `int(name, default)` (a parsed 0 → the default);
   `ENV_NAMES` 29 → 34; `Limits::defaults` reads them.
Tests: extend config's `yjs_hooks_defaults_and_parsing`; limits `d090_env_feeds_limits` (`YJS_DOC_INFLIGHT_BYTES=4096`; with
`YJS_TEST_LIMITS=doc_inflight_bytes=7` the override wins). Acceptance: `ACC && bash .swarm/cargo.sh test --lib config && PAR`.

Ownership: route.rs RF2-00 (connect) → RF2-01 → RF2-02 (gate); every other file has one round-2 owner; no wave shares a file.

## 3. What WS-14 still does afterwards (attempt 3, rebased on the round-2 tip)
- **docs/phase-r-cutover.md** (WS-14's; no round-2 leaf edits it): D-090's five variables and defaults beside D-069/D-070's
  (deadline per D-082, 1536, reduced, cores 2); `DATA_DIR/recovery/` (layout incl. `%h…typ` + `.path`; startup WARNs incl. `.tmp`;
  30-day expiry and deletion with the project; the operator's steps: read, paste or PUT back, delete; a GitHub pull or hung guard at
  SIGTERM is what writes them, D-084); D-086's link budgets and the open same-link lockout; D-087; D-088; M6; M8 (still no
  per-identity socket cap).
- **ws-port.md:** D-083 to D-090 as differences or redesigns; the test map (rf2_*, shutdown-recovery.test.ts). **Its brief:** drop
  `budget.test.ts` from its owns (the flake moved to RF2-02); add D-083 to D-090 to its binding decisions.
- **attack.test.ts:** an empty-frame flood row (≤ 1,024 frames held per socket; flooder closed SLOW_DOWN; an honest tab on another
  document keeps typing); a link-strike row (one link's cooldown leaves another link of the minter editing); a join never closes a
  downloading member.
- **latency.test.ts:** N4, a multi-identity in-flight flood inside D-069.2's 4× run (`HEAVY_EXCLUSIVE=1`).
- **Memory row (item 3):** the ledger includes in-flight and waiting bytes; in-flight alone never refuses growth. **I12a release
  run:** includes shutdown-recovery.test.ts.

## 4. Owner decisions
1. D-086: holders of one link share its cooldown (option B removes that, but resets become unlimited); the minter's cap is 4×.
2. D-085: keep recovery files 30 days and delete them with the project. 3. D-087 or option A (no presence check, exactly Node).
4. D-083.4: the 20 µs floor charge (Rust-only). 5. M8: a per-identity socket cap stays a follow-up.
