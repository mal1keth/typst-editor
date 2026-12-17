# Brief for leaf WS-01b: Contract amendments C1-C8 (translation map)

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
Your branch: swarm/R-WS-01b-a1 (see SETUP in your prompt)
Kind: build

## You own (may write; nothing else)
- rust-server/vendor/yrs/src/inspect.rs
- rust-server/vendor/yrs-inspect.patch
- rust-server/vendor/yrs/NOTICE.md, rust-server/vendor/README.md (only if facts change)
- rust-server/src/config.rs
- signatures/types only in rust-server/src/ws/{scan,cost,budget,pool,mirror,sessions,limits}.rs

## Read first (and nothing more than the task needs)
- rust-server/docs/ws-port-plan.md §5.1, §8.3 (C1-C8), §8.4 K6
- the WS-01 stubs in rust-server/src/ws/
- rust-server/vendor/yrs/src/inspect.rs

## Acceptance (from your worktree root; run with bash; must exit 0)
```
bash .swarm/cargo.sh both && bash .swarm/cargo.sh clippy --all-targets -- -D warnings && bash .swarm/heavy.sh env CARGO_TARGET_DIR=$PWD/rust-server/target/yrs-vendor cargo test --release --manifest-path rust-server/vendor/yrs/Cargo.toml --lib -- --skip compatibility_tests --skip edit_traces_tests && cd tests/parity && PARITY_TARGET=rust pnpm exec vitest run test/serving/static.test.ts test/security/smoke.test.ts
```

## Spec
This is a TRANSLATION leaf (D-059): port the named Node/Phase C source function by function (file:line cited in the plan's §8.1 row for this leaf), and translate its tests as §8.1 maps them; redesign nothing that §8.2 doesn't list. Where Rust's structure forces a difference, keep observable behaviour identical and say so in your report. Your spec is `rust-server/docs/ws-port-plan.md`: the WS-01b bullet in §5.2, the WS-01b row in §8.1, plus every §8.3/§8.4 item that names WS-01b; read other plan sections only where those point. Sources: Node v2 on your branch (apps/server/src/ws/); Phase C via `git -C /Users/z/prog/typst-editor show perf/phase-c:<path>` (5508129); delete-drops-doc via `git ... show 70f304b:<path>`. Note: yjs-server.ts line numbers >= 20 in plan §1-§4 are one lower than today (WS-02 added an import); §8 cites current numbers. 

Apply §8.3's C1-C8 exactly, character for character, to the merged WS-01 stubs: types and signatures, stub bodies only (neutral values, no todo!() on runtime paths), except C1 (a real implementation in the vendored yrs `inspect`, as a SECOND commit whose diff is appended to `rust-server/vendor/yrs-inspect.patch`, with crate tests for gc/origin/right_origin/right/root_start) and C7 (`session_tag`: real, first 12 hex digits of SHA-256, with a test vector) and C8 (`YJS_TEST_LIMITS` parsing in config.rs + `Limits::from_config` applying field=value pairs per D-022, with tests for good, unknown and bad values). Do not touch vendor/yrs/src/block.rs. No behaviour change elsewhere; /ws/* still 404.

## Binding decisions (do not reinterpret)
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


**D-053** D-047's vendored yrs patch is extended with read-only `yrs::inspect` and `clear_pending`,
  as a separate patch file `rust-server/vendor/yrs-inspect.patch`. NOTICE.md lists both patches.

## D-022: What does Config hold, and how are the D-004 hooks read? (P-config)
Decision: Config { port: u16 (PORT, 3000), is_production (NODE_ENV == "production"), jwt_secret (lib/jwt.ts:12-31 rules and messages; refuse to start in production), data_dir (D-023), base_url and cors_origin (default http://localhost:5173), github_client_id/secret (default ""), github_oauth_url (https://github.com) and github_api_url (https://api.github.com) with trailing '/' trimmed, web_dist ("../web/dist"), templates_dir ("../../templates"), typst_font_dir ("../web/public/fonts/typst") all resolved against the cwd at start with std::path::absolute like Node's path.resolve, template_owner_github_login (empty -> None), typst_bin ("typst"), and Durations guest_cleanup_first_run (300000 ms), guest_cleanup_interval (86400000), thumbnail_timeout (20000), thumbnail_debounce (30000, D-008), yjs_save_debounce (5000), yjs_gc (60000) }. Hooks parse exactly as K0-02's apps/server/src/lib/env.ts: envInt = the trimmed value if it is all ASCII digits, else the default (never a start-up error); envUrl = the value with trailing slashes removed, unset or empty → the default. THUMBNAIL_DEBOUNCE_MS per D-008. Read once at start; nothing else reads the environment. No .env loading.
Why: D-004 requires both servers to honour the hooks with production defaults. A from-scratch child env in the harness (D-003) only works if the server never reads a .env file (the current Rust code does, via dotenvy).
Applies to: Rust impl leaves R-01..R-19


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
