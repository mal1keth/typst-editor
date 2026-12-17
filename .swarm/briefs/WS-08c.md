# Brief for leaf WS-08c: WS integration: wire socket layer to actor, mount /ws/yjs, parity green on Rust

## Worker rules and report format
You are a worker in a planner–worker swarm. A stronger planner has already made every design decision. Your job is to execute one leaf exactly as specified, cheaply and correctly. You don't plan, redesign, or widen scope.

How to work:
1. Run the SETUP command from the brief first.
2. Read the spec, the binding decisions, the field guide, and the READ FIRST files. Don't explore the codebase beyond what the task needs: every file you open costs tokens, and narrow context is the point of this design.
3. Implement inside the paths you own. Match the interface contract character for character, because other leaves are being written against it right now.
4. Run the acceptance command. Iterate until it passes.
5. Commit on your branch with the message `{leaf-id}: {title}`.

Rules, and why they exist:
- **Ambiguity means stop, not guess.** If the spec leaves a design question open, or contradicts a decision, return `blocked` with the precise question. A wrong guess costs more downstream than a round trip to the planner.
- **Stay inside the paths you own.** The one exception: if a real bug in code you don't own blocks you, make the smallest possible fix and mark it with the comment `SWARM-PATCH({leaf-id}): <why>`, then list it in your report. Never refactor code you don't own.
- **Never weaken the check.** Don't delete, skip or loosen tests, and don't stub out logic to make acceptance pass. Report `failed` instead. The evidence reviewer looks for exactly this.
- **Don't resolve merge conflicts or merge other branches.** The merger owns integration.
- Keep command output short. Use `| tail -n 40`, and grep logs rather than dumping them.

Return ONLY this JSON as your final message:
{"leaf": "L-..", "status": "done|failed|blocked", "branch": "swarm/L-..-aN", "commit": "<sha or null>",
 "summary": "<2-3 sentences>", "files_changed": ["..."], "acceptance_tail": "<last ~15 lines of acceptance output>",
 "question": "<only if blocked>", "swarm_patches": ["path:line why"],
 "surprises": ["<one-line lesson a future worker would want, if any>"]}

Integration branch: test/feat-phase-r-rust-660236
Your branch: swarm/R-WS-08c-a1 (see SETUP in your prompt)
Kind: build

## You own (may write; nothing else)
- rust-server/src/ws/{mod,route,authorize,presence,doc,frames}.rs and their private submodules (doc/*, route/*)
- rust-server/src/lib.rs (the router line that mounts the WS route; nothing else)
- tests/parity/test/ws/shutdown.test.ts (new)
- tests/parity/UNIT_ONLY.md (flip 'pending WS-08' rows to the Rust tests that now cover them)

## Read first (and nothing more than the task needs)
- rust-server/docs/ws-port-plan.md §1, §2.1-2.4, §2.7, §5.2 WS-08, §8.1 WS-08
- D-061, D-062 and the WS-08a/WS-08b ledger notes (.swarm/ledger.jsonl)
- rust-server/src/ws/ (both halves)
- tests/parity/test/ws/*.test.ts (226 tests, the yardstick)
- apps/server/src/ws/yjs-server.ts (to resolve any parity failure by reading what Node does)

## Acceptance (from your worktree root; run with bash; must exit 0)
```
bash .swarm/cargo.sh both && bash .swarm/cargo.sh clippy --all-targets -- -D warnings && cd tests/parity && PARITY_TARGET=rust PARITY_MAX_WORKERS=2 pnpm exec vitest run test/ws/ && PARITY_TARGET=node pnpm exec vitest run test/ws/shutdown.test.ts && PARITY_TARGET=rust PARITY_MAX_WORKERS=2 pnpm exec vitest run
```

## Spec
Integration leaf (D-061). WS-08a (socket layer, merged) and WS-08b (document actor, merged) were written in parallel against types.rs. Now:
1. Wire them: point `Collab::new`'s spawner (08a's `ActorSpawn`/`SpawnActor` seam; today an `unwired` spawner answers 1013) at 08b's actor entry point; connect the actor's GC unload to `remove_entry(key, gen)`; route every actor send through 08a's `route::push_text` / `send_checked` so the per-connection `queued` byte count stays exact; check the O4 order (sync queued before AttachReply::Attached), Detach drops the connection's out, Flush{lock_held}, Discard and Shutdown semantics agree on both sides.
2. Mount `/ws/yjs/{project}/{*file}` (exactly Node's path shape) in the router; D-009's 404 stays for every other /ws/* path.
3. Make the WS parity suite pass against Rust: `PARITY_TARGET=rust pnpm exec vitest run test/ws/` (226 tests written against Node v2 by WS-06/07). For each failure decide from Node's code (translation, D-059) which side is wrong; fix Rust. A test may change only if it pins something Node does by accident that the plan lists as an intentional difference (D-054/D-056/D-058) — then mark it Rust-only/Node-only the way existing files do and say so in the report. Never weaken an assertion.
4. Write tests/parity/test/ws/shutdown.test.ts (plan §2.7 / §4): open docs are flushed on SIGTERM, sockets close 1001, a new upgrade during shutdown is refused; it must pass on Node where Node has the behaviour (Node has no SIGTERM flush: mark those rows Rust-only, D-025).
5. Flip UNIT_ONLY.md rows marked 'pending WS-08' to the Rust unit tests that now cover them.
6. The whole parity suite against Rust must stay green (HTTP + WS), and no collab-worker process may be left after the run (`pgrep -f collab-worker`).
Validation/cost/budget/mirror/ceilings are still stubs (WS-09..11 fill them): tests that need them are not in test/ws/ yet.

## From WS-08b's report (binding facts for the wiring)
- Entry point: `doc::start(key, project_id, file_path, gen, rx: UnboundedReceiver<DocCmd>, deps: DocDeps, registry: Arc<dyn DocRegistry>) -> io::Result<()>`. `DocDeps` is Clone and holds limits, save_debounce, gc_delay, persist (PersistDeps), budgets, saved_seqs (Arc<Mutex<SavedSeqs>>), ledger, pool and handle. `trait DocRegistry { fn release(&self, key, gen); fn claim_reset(&self, key) -> bool }`. Map `release` to `Collab::remove_entry`. Map `claim_reset` to 08a's resets LRU with reset_window: check, and record now if the reset is allowed.
- Outbound bytes: 08b routes every send through `Actor::send` (which adds to `queued`), every close through `Actor::close`, and the buffer check through `Actor::over_buffer`. Swap these for 08a's `route::push_text` / `send_checked`; don't wrap them, or bytes are counted twice.
- An Attach that arrives while the document is unloading is answered `Gone` after the final save and the release. Collab must rebuild the ConnInit for its retry, because the first one was consumed.
- The actor has an internal channel for its timers and PersistDone, and runs on its own thread with Handle::block_on.
- D-043: Flush{lock_held: true} cancels a pending Acquire save and writes under the caller's guard (tested).
- frames.rs is a child of doc (`#[path]`). WS-08b added `pub mod doc;` to mod.rs (SWARM-PATCH comment); keep it.
- WS-11 hooks: QuietTimer is armed but compaction is a no-op; memory-pressure unload is not triggered.

## Binding decisions (do not reinterpret)
## D-061: WS-08 is split into three leaves around `types.rs`
WS-08 (about 2,000 lines) is split along the plan's own seam (§5.2 WS-08: "if split"):
- **WS-08a**, the socket layer: `ws/{route,authorize,presence,mod}.rs`. Upgrade, auth, presence and the
  `Collab` API, including §2.6's HTTP-facing calls. Unit-tested against a fake actor that receives `DocCmd`.
- **WS-08b**, the document actor: `ws/{doc,frames}.rs`. Lifecycle, the §2.3 writer-frame path, restores and
  lineage, save acks and persistence calls. Unit-tested by driving `DocCmd` directly.
- **WS-08c**, integration: mounts `/ws/yjs/...` in the router (ending D-009's 404 for that path only), wires
  08a to 08b, and makes the WS parity suite pass against Rust (`PR test/ws/`) plus `shutdown.test.ts`. It
  owns all six files above and the router line, and fixes mismatches in either half.

`types.rs` (`Out`, `ConnInit`, `DocCmd`, `WsUser`) is the binding seam. Neither 08a nor 08b changes it; a
leaf that needs a change returns blocked.


## D-062: WS-04's pool choices, where the plan was silent (accepted)
1. A job deadline that expires before PHASE (Busy) kills the process. It is accounted like Phase C's single
   timeout: the other mirrors are Missing and charged to the job's identity, and the killer's document is
   quarantined.
2. A worker that dies or breaks the protocol counts as killed (Phase C's `lost` path).
3. Shutdown is final: apply returns Busy, load returns Failed, and nothing respawns.
4. A LOAD that won't decode maps to Failed; an APPLY for a document the worker doesn't hold maps to Missing.
5. Only an APPLIED report over `large_structs` from a small slot moves the mirror to LARGE; on load, the load
   hint decides.
6. The idle-drop sweeper is a lazy tokio task. Dropping mirrors under memory pressure is the actor's job
   (WS-11).
7. A small slot is chosen by fewest mirrors, instead of Phase C's lineage hash.

Note for the actor: count structs on main after the transaction commits, because yrs merges on commit.


## D-059: The WebSocket port is a translation, not a new design (owner's direction, 2026-12-17)
Each wave-B leaf **ports existing code, function by function**, and names its source by file and function:
- **Protocol and persistence (plan §1-2)** come from the Node server on main: `apps/server/src/ws/yjs-server.ts`,
  `yjs-route.ts`, `authorize.ts` and the functions they call. That covers the handshake, lineage, based restores,
  save acks, 1013/1008 limits, persistence and debounce timings, and close codes.
- **Protections (plan §3)** come from the Phase C code on the local branch `perf/phase-c` @ 5508129 (worktree
  `.claude/worktrees/perf-phase-c`), not only from its handover doc: `apps/server/src/ws/validate*`,
  `apply-cost.ts`, `apply-budget.ts`, `authorize.ts` (minter identity), the log redaction and the
  history-diff bounds. `delete-drops-doc` comes from `fix/delete-drops-doc` @ 70f304b.
- **Their tests are translated too**, into Rust unit tests or parity tests: `ws-cost.test.ts`,
  `ws-budget.test.ts`, `ws-reconnect.test.ts`, `apply-cost.test.ts` and the rest. They encode edge cases
  that the attack passes already found.
- **Redesigned, and only these:**
  - mechanisms that exist only in Node: worker_threads mirrors (replaced by D-048's process mirror), the
    integrate guard on Yjs internals, and the main-thread re-apply;
  - cost numbers that depend on Yjs internals, which are recalibrated for yrs.

  Where Rust's structure (actor threads) forces a difference, the observable behaviour stays identical,
  and the leaf says so. The plan's §8 lists every source to translate and every redesigned part.
This refines D-052. Phase C's estimator terms are translated wherever yrs exposes the inputs, through
D-053's `inspect` (extended if needed). A term is dropped only when it measures a Yjs internal that yrs
doesn't have, and the leaf says so.


## D-060: The translation map (plan §8) is accepted (2026-12-17)
- **Contract amendments C1-C8 (§8.3) are accepted.** Leaf **WS-01b** applies them to the merged WS-01 stubs
  before WS-03 and WS-04 start. C1 extends the yrs inspect patch with gc, origin, right_origin, right and
  root_start, in a second commit on `yrs-inspect.patch`. C8 adds the Rust-only `YJS_TEST_LIMITS` hook, which
  replaces Phase C's in-process seams; parity tests that set it run against Rust only.
- **Corrections K1-K8 (§8.4) are accepted.**
  - K1 amends D-052 again: yrs runs the same YATA loop and cleanup merges as Yjs, so Phase C's integration-steps
    and merge-moves terms are translated and estimated. Only the merge-back term drops (yrs has no merge-back).
  - K2: `kills_to_cooldown` is 2, as in Phase C.
  - K3: budget numbers are copied from Phase C, not re-derived; WS-13 checks that honest workloads fit them.
  - K4: new leaf **WS-15** ports Phase C's attack and honest builders into crdt-bench/shapes.ts, in wave B1.
  - K5: WS-12 also owns `rust-server/src/http/logging.rs` (the redaction).
  - K7: D-057's history-diff leaf includes jsdiff's 100 ms timeout.
  - K8: the scan reports in Phase C's order; a frame that breaks two rules is unpinned.
- **The v2 refusals stay as D-051 says.** Phase C's sender-only close for over-count frames depends on v3's
  4003 handling, so it is not translated. **No forced reset after a kill (R2):** with the lockstep mirror, main
  never applies a killed frame.
- WS-07 translates Phase C's five random-typing seed tests into parity reconnect tests. If a seed fails on Node
  v2, the leaf reports blocked.


## D-048..D-057: WebSocket port (wave B), decided by the planner on 2026-12-17
The plan is `rust-server/docs/ws-port-plan.md` (subplanner draft, accepted with the answers in D-058).
Each "PROPOSED D-0xx" in §6 of the plan is **accepted as recommended**:
- **D-048** The authoritative document lives in the server's actor thread. A killable worker process
  (`--collab-worker`) holds a lockstep mirror and must apply each frame within the deadline before main
  does. A kill reloads the mirror lazily from main, with no journal.
- **D-049** Each v2 frame is reduced to what the server lacks before validation, cost and apply.
- **D-050** Client-id ownership is enforced in v2 now: keyed by the raw sid, 8 claims per session, the
  oldest evicted.
- **D-051** The v2 refusal table of §3.5: reset to a new lineage at most once per 10 s per document key,
  otherwise 1013 for the sender. The reason texts are as written.
- **D-052** Cost terms are counts, bytes moved (D-046.1) and covered blocks; the apply deadline bounds
  YATA scans and merges. This amends D-046.2: #14's whole estimator is not ported.
- **D-053** D-047's vendored yrs patch is extended with read-only `yrs::inspect` and `clear_pending`,
  as a separate patch file `rust-server/vendor/yrs-inspect.patch`. NOTICE.md lists both patches.
- **D-054** Live text and HTTP writes as §2.6 describes. Live text is the document's text while it is
  dirty, otherwise the disk copy. files-all, download and copy flush first. Delete drops the document.
  PUT, POST and pull keep Node's rule that the document wins.
- **D-055** Test hooks `YJS_RESTORE_WINDOW_MS` and `YJS_SYNC_BUFFER_BYTES` in both servers (amends
  D-004). These are test seams, not features, so the Node freeze allows them.
- **D-056** The unpinned differences of §6 are accepted.
- **D-057** Bounding the history diff's CPU is a separate fix leaf after wave B. D-028 stays for middles
  up to 256 KiB.


## D-058: Answers to the WebSocket plan's open questions (§7)
1. **v2 now.** v3 is not on main, and Phase C stopped in Node (C-D051), so the port speaks today's v2. A
   later protocol is a separate decision, made by the owner when it comes up. D-039 ("wait for v3") is
   superseded, and the cut-over doc is updated.
2. **Live text ships now** in Rust, as an intentional difference. Node is frozen, so PR #17 is not awaited.
3. **HTTP writes to a live document keep "the document wins"** (Node's rule). Routing them through the
   document could erase another tab's unsaved edits.
4. **Sizing defaults:** `YJS_APPLY_WORKERS` 0 = auto (min(2, cores - 1), at least 1) and
   `YJS_MEMORY_BUDGET_MB` 1024. Both are configurable. The cut-over doc gets a step to set them for the
   VPS, using its cores and memory as measured there.
5. **delete-drops-doc stays Rust-only**, because Node is frozen. Its test runs against Rust only and is
   listed as an intentional difference.
6. **Cut-over rule:** two running servers never serve one volume's live documents. Step 2 runs Rust on
   a copy of the volume. At the switch, Node stops (and flushes) before Rust starts on the real volume.


## D-009: What parity pins, and what it leaves free
Decision:
- **Pinned exactly:** status codes and JSON bodies (incl. validation message texts such as the zod
  wording of share-link errors), Set-Cookie attribute sets (session `{Max-Age 604800 | 2592000 for
  guests, Path=/, HttpOnly, SameSite=Lax}` + `Secure` in production; `oauth_state`/
  `connect_github` Max-Age 600 with the same flags; `claimed` Max-Age 120, Path=/, SameSite=Lax, not
  HttpOnly; a cleared cookie is exactly `name=; Max-Age=0; Path=/` with no Expires), the JWT format
  (HS256; session payload `{userId, githubLogin?, iat, exp}`, exp − iat = 604800 users / 2592000
  guests; connect payload `{userId, state, purpose: "connect-github", iat, exp}`, 600 s), bcrypt
  (verify `$2a$`/`$2b$` of any cost; new hashes as Node writes them), id formats (nanoid 21; share
  tokens 43-char base64url of 32 random bytes), timestamp formats (SQLite `datetime('now')` defaults
  `YYYY-MM-DD HH:MM:SS`; ISO `…T…sssZ` where Node writes `new Date().toISOString()`), stored unified
  diffs in jsdiff 8 `createPatch(path, old, new, "", "", { context: 3 })` format (headers, always-counted
  hunk headers, `\ No newline at end of file`), the manual-pull history oddity (a full import records
  every blob as `create`).
- **Free:** log wording, format and levels (checks assert only that a request path does or does not
  appear in `output()`); the body of a 500 (status only); list order where Node has no ORDER BY
  (checks sort); outgoing GitHub calls beyond what GitHub needs (auth scheme `token`/`Bearer`,
  non-empty User-Agent, `recursive` on tree reads, `sort=updated&per_page=50` on the repo list,
  base64 blobs, `"sha": null` for deletions); when history rows are written, as long as they are
  committed within 2 s of the response.
- **Node bugs Rust does not copy** (tests are `it.skipIf(TARGET === "node")`, inventory rows):
  K2-BUG-1 malformed percent-encoding on owner file/download/history routes → Rust 400
  `{"error":"Invalid path"}`; K2-BUG-2 DELETE of a folder → Rust removes it recursively, 200
  `{"ok":true}`; K3-BUG-1 the production SPA fallback answers unknown `/api/*`, `/api` and `/ws/*`
  (no upgrade) with index.html → Rust 404 for `/api*`, a 4xx for `/ws/*`. Malformed JSON bodies
  (Node 500) are not pinned; Rust answers 400.
- Rust parses JSON request bodies whatever their Content-Type, as Node's `c.req.json()` does.
- cwd-relative defaults (`TYPST_FONT_DIR` `../web/public/fonts/typst`, `TEMPLATES_DIR`, `WEB_DIST`)
  resolve against the process cwd exactly as Node's `path.resolve(process.cwd(), …)`.
Why: drop-in on the same database and browser sessions in both directions, without copying bugs.
Applies to: every check leaf and every Rust impl leaf


## D-043: Per-project write lock (Rust only; restores Node's check-then-write atomicity)
Decision: new module `rust-server/src/locks.rs`:
```rust
#[derive(Clone, Default)]
pub struct ProjectLocks(Arc<std::sync::Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>>);
impl ProjectLocks {
    /// Exclusive per-project guard; entries are dropped once no guard is alive.
    pub async fn lock(&self, project_id: &str) -> tokio::sync::OwnedMutexGuard<()>;
}
```
`AppState` gains `pub project_locks: ProjectLocks`. Every HTTP route that writes or deletes files of a
project holds the project's guard across its whole check → read old content → write → history
sequence: file PUT/POST/DELETE, project DELETE, GitHub import/pull/auto-pull/push, history-free
writes included. Project creation for guests checks the count and inserts the row in ONE
`IMMEDIATE` transaction (then writes the starter files; on a file error the row is deleted). The
WebSocket wave uses the same lock for saves. Never hold a project guard while waiting for another
project's guard; never hold the DB mutex while acquiring a project guard.
Why: data-safety review of R-08/R-13 — Node's single-threaded check-then-write had no await in
between; Rust's spawn_blocking split made the guest caps bypassable by parallel requests.
Applies to: F-R05, F-R06, the WebSocket wave


## Field guide
# Field guide (lessons for workers; planner-maintained, < 60 lines)

## Setup in your worktree
- After SETUP run `bash wasm/typst-ts-compiler/fetch.sh` (main's D-027: apps/web links the pinned
  compiler in wasm/dist), then `pnpm install --frozen-lockfile --prefer-offline` (the store is warm). Node is 23.8
  locally (production runs 22); pnpm is 12.26.0 — never another version, never npm or yarn.
- The shell cwd persists between Bash calls: use absolute paths.

## Limits (D-002)
- Never run `cargo` directly: `bash .swarm/cargo.sh build|test|check …` from the worktree root.
  It may print "waiting for lock": another session is building or benchmarking. Wait; never kill it,
  never delete the lock, never start a second build in the background.
- Never touch apps/server/data or the main checkout /Users/z/prog/typst-editor. Never push.
- `.swarm/` is planner-owned: never edit it.

## Running things
- Parity tests: `cd <worktree>/tests/parity && PARITY_TARGET=node pnpm exec vitest run test/<area>/x.test.ts`
  (`PARITY_TARGET=rust` needs `bash .swarm/cargo.sh build` first).
- Node server suite: `pnpm --filter @typst-editor/server test` (~90 s; run it once at the end).

## Lessons so far
- macOS BSD sed: `sed -i ''` (or use python/perl) — plain `sed -i` fails.
- Under load a Node server takes up to ~30 s to start through tsx: start one per file in beforeAll.
- `apps/server/test/ws-guest-limit.test.ts` times out (fixed 5 s sync waits) when the machine is busy;
  if it is the ONLY failure in a full server run, rerun it alone and report both runs.
- Rate-limit buckets live per server process: use a fresh `x-real-ip` per bucket-charging request
  and fresh emails (D-007 item 6), or you get spurious 429s.
- `GET /api/projects` answers `{ owned: [...], collaborated: [...] }`, not an array.

## Rust (from R-01)
- Prefer `bash .swarm/cargo.sh both` (build + test in ONE lock hold) over `build && test`.
- The cargo lock queue can be 35+ minutes (other sessions' builds and benches). Never wrap
  `.swarm/cargo.sh` in `timeout`; run it in the foreground and wait. Use `cargo.sh check` while iterating.
- Piped output (`| tail`) stays empty until cargo finishes; that is normal.
- Unit tests needing state: copy the pattern in `rust-server/src/state.rs` tests (Config::from_lookup
  with DATA_DIR set to a tempfile dir, then AppState::new). HTTP tests: tower::ServiceExt::oneshot.
- AppState, Config and Db fields are pub; Db has `from_connection` for tests.
- Each worktree builds into its own rust-server/target (D-042); the first build in a new worktree
  cleans this crate from a cloned cache, so it compiles the crate once (deps stay cached).
- Parity against Rust: `bash .swarm/cargo.sh both` (or `build`) first, then `cd tests/parity && PARITY_TARGET=rust pnpm exec vitest run <files>`.
- Disk is tight (D-044): when your leaf is done, `rm -rf rust-server/target/debug/incremental` in your
  worktree; never copy target dirs; the planner deletes your target dir after the merge.
- A worker spawned to resume another's work cannot reach that worktree (isolation): commit the WIP
  there first and have the new worker branch from it.
- `cargo.sh both` is build + test only, NOT clippy. CI runs `clippy --all-targets -- -D warnings`:
  run `bash .swarm/cargo.sh clippy --all-targets -- -D warnings` too before reporting done.
- `apps/server` WS tests (test-hooks, ws-review, ws-reconnect) take ~160 s: run them in the background or with a long timeout.
- Parity WS client: `tests/parity/src/ws.ts` (connect/next/count/syncDoc/updateFrame...) and `web-client.ts` (real web client under Node; restart keeps port + data dir). connect() returns synchronously; a refused upgrade resolves `closed` as {code: 1006, reason: "HTTP <status>"}.
- `WsConn.next({after})` indexes the whole messages array (not per type): pass `after: conn.messages.length`. Presence is project-wide: build a fresh project per test.
- tests/parity/test/ws/reconnect.test.ts takes ~3 min on Node; run WS parity files in the background.
- cargo.sh output is buffered and long: redirect to a log file and grep it; run in the background if it may exceed ~2 min.
- ws/persist.rs `run()` already calls thumbnails.notify_project_changed after a write: callers (the doc actor) must not notify again.
- yrs gotchas: get_or_insert_text() while a read txn is open on the same doc deadlocks (take the TextRef first); Update::state_vector() only covers clients starting at clock 0 (use state_vector_lower() for starts).
