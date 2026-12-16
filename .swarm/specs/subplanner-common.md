# Common brief for Phase R subplanners

GOAL (whole run): make `rust-server/` (axum 0.7, rusqlite, yrs 0.18, ~2,700 lines, never run, no
tests) a drop-in replacement for the Node server in `apps/server`. The gate is a black-box HTTP +
WebSocket parity suite in `tests/parity/` that runs against either server (D-003) and must pass
against Node (the reference, D-005) and then against Rust.

Repo: `/Users/z/prog/typst-editor/.claude/worktrees/feat-phase-r-rust-660236` (read only for you).
Read first, in this order:
1. `.swarm/DESIGN.md` — binding decisions D-001..D-005 (harness API, test hooks, workflow).
2. `/Users/z/.claude/skills/planner-worker-swarm/references/spec-format.md` — the leaf format.
3. The Node code and tests your subtree names.

This run happens in two phases:
- **Checks first** (leaf kind `check`): write the parity tests. Their `reads` list the Node server
  code and the Node tests (the reference), never `rust-server/`. Acceptance for a check leaf:
  `cd tests/parity && PARITY_TARGET=node pnpm exec vitest run test/<area>/<file>.test.ts`, plus
  `pnpm --filter @typst-editor/parity type-check` and `pnpm --filter @typst-editor/parity lint`.
  Every check leaf depends on `K0-01` (harness scaffold: `tests/parity/src/*`, package, config,
  one smoke test) and on `K0-02` (Node test hooks of D-004 in `apps/server/src`). Do not re-plan
  those two; the root planner owns them.
- **Rust implementation second** (leaf kind `impl`), planned by another subplanner.

Rules for your leaves:
- One leaf ≈ one parity test file (≤ ~400 lines of test code). Split big Node test files.
- Each check leaf owns exactly its `tests/parity/test/<area>/<name>.test.ts` file(s). It may add
  rows to `tests/parity/UNIT_ONLY.md` ONLY through its spec telling the worker the exact rows — so
  instead, put the UNIT_ONLY rows in your JSON (`unit_only` below) and the root will write that file.
- A spec must say, per Node test (by its `it` name), how it becomes black-box: which route(s),
  which seeded rows (db.ts helpers), which env (D-004 hooks, `production: true`, a fake typst, the
  GitHub mock), and what is asserted (status codes, JSON bodies, headers, files on disk, DB rows).
  The worker must make no judgment calls. Quote exact expected strings/values from the Node code.
- Where a route has no Node test (characterisation), list the behaviours to pin, read from the
  Node route code (cite file:line).
- Use only the harness API in D-003. If you need something it lacks (a helper, a hook, a header),
  propose it in `proposed_decisions` — do not invent it in a spec.
- Never require the real Typst CLI, real GitHub, or network access.
- WebSocket tests are out of scope for this round (the protocol is changing in an open PR).

Return ONLY this JSON (keep spec text tight; no prose outside the JSON):
{"leaves": [ ...leaf objects per spec-format.md, ids "<prefix>-NN", kind "check",
              depends_on ["K0-01","K0-02"] plus any of yours ... ],
 "unit_only": [{"node_file": "...", "test": "<it name>", "why": "...",
                "rust_unit_test": "<module path>::<test name> (what it must check)"}],
 "proposed_decisions": [{"question": "...", "proposal": "...", "why": "...",
                         "affects_other_subtrees": true|false}],
 "risks": ["..."]}
