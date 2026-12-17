# Brief for leaf F-N9b: WS save of a CRLF file: per-target expectation (D-065 x WS-06)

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
Your branch: swarm/R-F-N9b-a1 (see SETUP in your prompt)
Kind: check

## You own (may write; nothing else)
- tests/parity/test/ws/save.test.ts (row 'K2 ... l. a CRLF file reaches the client as \n and is saved without \r' only)

## Read first (and nothing more than the task needs)
- tests/parity/test/ws/save.test.ts
- D-065 (N9: the WS save writes back the style recorded at load)
- tests/parity/test/github/line-endings.test.ts (how N9_FIX_ONLY / target checks are written)

## Acceptance (from your worktree root; run with bash; must exit 0)
```
cd tests/parity && pnpm --filter @typst-editor/parity type-check && pnpm --filter @typst-editor/parity lint && PARITY_TARGET=node pnpm exec vitest run test/ws/save.test.ts && PARITY_TARGET=rust pnpm exec vitest run test/ws/save.test.ts
```

## Spec
After N9-1 merged, one Rust parity row fails: save.test.ts 'K2: the web client's text source > l. a CRLF file reaches the client as \n and is saved without \r'. It pins Node v2 (main, no N9 fix): a CRLF file is saved back as LF. D-065 makes Rust write back the style recorded when the document was built, so on Rust the file keeps CRLF on disk. Change ONLY this row so it asserts per target: both targets still check the client receives the text with \n (no \r in the Y.Text); on Node the saved file has no \r (unchanged); on Rust the saved file is exactly the edited text with CRLF line endings (D-065, cite it in a comment). Keep every other assertion. The whole save.test.ts must pass on both targets. Do not change any non-test code.

## Binding decisions (do not reinterpret)
## D-065: N9 line endings are translated into Rust only (wave C, leaf N9-1)
The Node reference is `fix/n9-line-endings` @ d9c8aed (`docs/line-endings-2026-12-17.md`; D-901 to D-909 in
`docs/swarm/line-endings/DESIGN.md` on that branch). It is not on main, and Node is frozen, so N9 is Rust-only
behaviour. The parity file comes from `n9/parity-line-endings` @ 6f293d1
(`tests/parity/test/github/line-endings.test.ts`, 10 tests). They pass on Node with the fix; on Node
without it, 7 fail. Here they run against Rust; on Node, the 7 rows that depend on the fix are skipped
(an intentional difference), and the other 3 run on both.
The behaviour:
- the disk keeps each file's own line-ending style;
- the editor, the Y.Text, the disk hash and History use `\n`;
- an HTTP PUT with a string body is converted to the style of the file it replaces;
- recordEdit normalises both sides, so an endings-only change records nothing;
- a push repairs CRLF by matching changed LF files to their remote blobs: at most 5 at a time,
  byte-exact as latin1, and if a blob can't be read it logs and pushes the file as it is;
- the WebSocket save writes back the style recorded when the document was built (D-903(b), through
  `ws/persist.rs`'s eol hook).


## D-005: Node is the reference; how the checks are proven
Decision: The Node server on the integration branch is the reference implementation (the oracle).
1. Every parity test must pass against Node (`pnpm --filter @typst-editor/parity test:node`)
   before it is frozen. A test that fails against Node is a wrong test, unless the inventory
   records a Node bug that Rust must not copy (then it is `it.skipIf(TARGET === "node")` with a
   comment naming the inventory row).
2. Each parity test file ports one Node test file (same `describe`/`it` names where the behaviour
   maps) or characterises routes that have no Node test yet (history, github, files-all,
   download, shared/*), written by reading the Node route code.
3. A Node test with no black-box form (pure function tests, races needing injected hooks, fake
   timers on in-memory state) gets a row in `tests/parity/UNIT_ONLY.md`: Node test file and name,
   why it cannot be black-box, and the Rust unit test that must replace it (module path and test
   name, written by the Rust impl leaf for that area).
4. `apps/server/test` stays green throughout (`pnpm --filter @typst-editor/server test`).
5. Once a check leaf is merged, its files are frozen: only `check` or `fix` leaves scheduled by
   the planner may change them.
Why: a differential oracle is the strongest check available; freezing stops workers weakening it.
Applies to: all leaves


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
- Check for leftover workers with `pgrep -f '[c]ollab-worker'` (the bracket keeps it from matching shells whose command text contains the word).
