# Swarm design log: Phase R (Rust server parity)

Goal: make `rust-server/` a drop-in replacement for the Node server in `apps/server`, proven by a
black-box parity suite (`tests/parity/`) that passes against both servers. Requirements:
`/Users/z/prog/typst-editor/docs/phase-r-session-brief-2026-12-05.md` (outside the repo).

Only the root planner writes this file. Decisions are binding on every leaf that cites them.
A changed decision gets a new ID that says `Supersedes: D-xxx`.

## D-001: Integration branch and workflow
Decision: The integration branch is `test/feat-phase-r-rust-660236`, checked out in the planner's
worktree `/Users/z/prog/typst-editor/.claude/worktrees/feat-phase-r-rust-660236`. Leaf branches are
`swarm/R-<leaf>-a<attempt>` (the `R-` prefix keeps them apart from the perf swarm's `swarm/A-1-a1`
style branches), cut from the integration branch. Nothing is pushed. Workers never merge; the
merger does. Never read or write `apps/server/data` or any file of the main checkout
`/Users/z/prog/typst-editor` (other than through git). Fable is never used for implementation.
Why: owner's instructions for this run.
Applies to: all leaves

## D-002: Machine limits, cargo and heavy commands
Decision: The Mac has 16 GB RAM and ~19 GB free disk, and other sessions build on it too.
- Every cargo command runs through `bash .swarm/cargo.sh <cargo args…>` from the worktree root.
  The script takes the machine-wide lock `/tmp/typst-editor-heavy.lock` (shared with the perf
  swarm's `.swarm/heavy.sh`), sets `CARGO_TARGET_DIR=$HOME/.cache/typst-editor/rust-target`
  (one target dir for every worktree, so dependencies compile once) and `CARGO_BUILD_JOBS=4`,
  runs `cargo <args> --manifest-path rust-server/Cargo.toml`, and after a successful `build`
  copies the binary to `<worktree>/rust-server/target/debug/typst-editor-server`, which is where
  the parity harness looks for it. Never run `cargo` directly; never set another target dir.
- Web builds and other heavy commands go through `bash .swarm/heavy.sh <command…>` (same lock).
- Never start a build or a test run in the background, and never two at once.
- Parity suite runs are capped at 3 vitest workers (D-003).
Why: two parallel Rust builds or six per-worktree target dirs would swap the Mac or fill its disk.
Applies to: all leaves

## D-003: The parity harness (`tests/parity`, the oracle)
Decision: A new pnpm workspace package `@typst-editor/parity` in `tests/parity/` (add `"tests/*"`
to `pnpm-workspace.yaml` packages). Vitest, TypeScript strict, ESM. Layout:
```
tests/parity/
  package.json      scripts: "test" (vitest run), "test:node" (PARITY_TARGET=node vitest run),
                    "test:rust" (PARITY_TARGET=rust vitest run), "type-check" (tsc --noEmit),
                    "lint" (eslint .)
  tsconfig.json  eslint.config.js (same rules as apps/server/eslint.config.js)
  vitest.config.ts  include test/**/*.test.ts; pool "forks"; maxWorkers from PARITY_MAX_WORKERS
                    (default 3); testTimeout 30000; hookTimeout 60000
  src/target.ts     export type Target = "node" | "rust"; export const TARGET: Target
                    (PARITY_TARGET, default "node", anything else throws);
                    export const REPO_ROOT: string (absolute)
  src/server.ts     startServer() / TestServer (below)
  src/db.ts         direct SQLite access and seed helpers (below)
  src/auth.ts       JWTs in the Node server's exact format (below)
  src/http.ts       request() over node:http (below)
  src/fake-typst.ts writeFakeTypst() (below)
  src/github-mock.ts startGithubMock() (below)
  test/<area>/<name>.test.ts   areas: harness (the harness's own self-test), security, auth,
                    guests, projects, share, history, github, templates, thumbnails, serving, ws
  UNIT_ONLY.md      Node tests with no black-box form (D-005)
```
API (exact; other leaves code against it):
```ts
// server.ts
export interface StartOptions {
  env?: Record<string, string | undefined>; // merged over the defaults; undefined removes a key
  dataDir?: string;      // reuse an existing data dir (restart tests); default: fresh mkdtemp
  production?: boolean;  // NODE_ENV=production (default: NODE_ENV unset)
  waitForReady?: boolean; // default true: poll GET /api/health until 200, 30 s timeout
  port?: number;         // default: a free port (bind 127.0.0.1:0, close, reuse the number)
}
export interface ExitInfo { code: number | null; signal: NodeJS.Signals | null }
export interface TestServer {
  readonly target: Target; readonly port: number;
  readonly baseUrl: string;   // http://127.0.0.1:<port>
  readonly wsBase: string;    // ws://127.0.0.1:<port>
  readonly dataDir: string; readonly env: Readonly<Record<string, string>>;
  output(): string;           // stdout + stderr so far, interleaved as received
  readonly exited: Promise<ExitInfo>;
  stop(signal?: NodeJS.Signals): Promise<ExitInfo>; // default SIGTERM; SIGKILL after 10 s
}
export async function startServer(opts?: StartOptions): Promise<TestServer>;
export async function stopAll(): Promise<void>; // stops every server this process started
```
Node is spawned as `process.execPath --import tsx src/index.ts`, cwd `<repo>/apps/server`. Rust is
spawned as `RUST_SERVER_BIN ?? <repo>/rust-server/target/debug/typst-editor-server`, cwd
`<repo>/rust-server`. The child env is built from scratch: only `PATH` and `HOME` are inherited,
then the defaults below, then `opts.env`. Defaults: `PORT`, `DATA_DIR` (the data dir),
`JWT_SECRET` (= TEST_JWT_SECRET), `TEMPLATES_DIR` (a fresh empty temp dir), `TYPST_BIN` (a fake
typst that exits 1, from writeFakeTypst), `TYPST_FONT_DIR` (empty temp dir), `WEB_DIST` (empty
temp dir), `CORS_ORIGIN` and `BASE_URL` = `http://localhost:5173`, `GITHUB_CLIENT_ID` =
`parity-client-id`, `GITHUB_CLIENT_SECRET` = `parity-client-secret`, `GITHUB_OAUTH_URL` and
`GITHUB_API_URL` = `http://127.0.0.1:9` (nothing listens; no real GitHub call is ever made),
`RUST_LOG=info`. Every test file calls `stopAll()` in `afterAll`; data dirs are removed then.

```ts
// db.ts   (better-sqlite3 on <dataDir>/db.sqlite; busy_timeout 5000; foreign_keys ON)
export type Db = import("better-sqlite3").Database;
export function openDb(server: TestServer): Db;
export function createUser(db: Db, displayName?: string, opts?: { authProvider?: string;
  githubLogin?: string; githubId?: number; email?: string; passwordHash?: string;
  lastSeenAt?: string; avatarUrl?: string }): string;              // returns id (nanoid())
export function createGuest(db: Db, opts?: { lastSeenAt?: string; createdAt?: string }): string;
export function createProject(server: TestServer, db: Db, ownerId: string,
  files?: Record<string, string | Buffer>, opts?: { name?: string; isTemplate?: boolean;
  templateSlug?: string; templateCategory?: string; templateDescription?: string;
  templateOrder?: number; templateUpdated?: string; mainFile?: string;
  githubRepoFullName?: string; githubBranch?: string; githubLastSyncSha?: string }): string;
  // inserts the row, writes each file to <dataDir>/projects/<id>/<path> (mkdir -p)
export function addCollaborator(db: Db, projectId: string, userId: string,
  permission: "read" | "write" | "admin"): void;
export function createShareLink(db: Db, projectId: string, createdBy: string, opts?: {
  permission?: "read" | "write"; isActive?: boolean; expiresAt?: string | null;
  maxUses?: number | null; useCount?: number }): string;         // returns token (nanoid(32))
export function projectDir(server: TestServer, projectId: string): string;

// auth.ts   (jose, HS256; the Node server's token format, so it also checks JWT compatibility)
export const TEST_JWT_SECRET = "parity-test-secret-7f3c9a1e5b2d4c6a8e0f1a2b3c4d5e6f";
export async function tokenFor(userId: string, opts?: { expiresIn?: string | number;
  extra?: Record<string, unknown>; secret?: string }): Promise<string>;
  // payload { userId, ...extra }, header { alg: "HS256" }, iat now, exp now + expiresIn (default "7d")
export async function authCookie(userId: string): Promise<string>;   // "token=<jwt>"

// http.ts   (node:http, so any header can be sent: Origin, Host, Sec-Fetch-Site, X-Real-IP)
export interface Res { status: number; headers: Record<string, string>; setCookies: string[];
  body: Buffer; text: string; json<T = unknown>(): T }
export function request(server: TestServer, method: string, path: string, opts?: {
  headers?: Record<string, string>; cookie?: string; json?: unknown; body?: string | Buffer
}): Promise<Res>;   // header names lower-cased; `json` sets content-type: application/json

// fake-typst.ts
export type FakeTypstBehaviour = { kind: "png"; bytes?: number } | { kind: "fail"; stderr?: string }
  | { kind: "hang" } | { kind: "oversize"; bytes: number };
export function writeFakeTypst(dir: string, behaviour: FakeTypstBehaviour,
  opts?: { argvLog?: string }): string;  // writes an executable node script, returns its path.
  // The behaviour is baked into the file (servers pass the child a restricted env), and the
  // shebang is `#!<process.execPath>` (no PATH lookup). The output path is the last argv entry.
  // png: writes a valid PNG (padded to `bytes` if given) there, exit 0. fail: prints `stderr`
  // (default "error: parity fake failure") to stderr, exit 1. hang: ignores SIGTERM and never
  // exits. oversize: writes `bytes` bytes (PNG signature then zeros), exit 0.
  // argvLog: appends one JSON line {"argv": [...], "env": {...}, "cwd": "..."} per run.

// github-mock.ts   (a local HTTP server standing in for github.com and api.github.com)
export interface GithubMock { url: string; oauthUrl: string; apiUrl: string;
  requests: { method: string; path: string; headers: Record<string, string>; body: string }[];
  on(method: string, path: string | RegExp, handler: (req: { method: string; path: string;
    query: URLSearchParams; headers: Record<string, string>; body: string }) =>
    { status?: number; json?: unknown; body?: string; headers?: Record<string, string> }): void;
  close(): Promise<void> }
export async function startGithubMock(): Promise<GithubMock>;
  // oauthUrl = url + "/oauth"  → pass as GITHUB_OAUTH_URL; apiUrl = url + "/api" → GITHUB_API_URL
  // unmatched requests answer 404 {"message":"Not Found"} and are still logged
```
Why: one shared harness keeps the per-area test leaves independent and identical in shape; a
from-scratch child env makes both servers see exactly the same configuration.
Applies to: every check leaf, every Rust impl leaf (acceptance runs the suite)

## D-004: Test hooks (env vars both servers honour)
Decision: Behaviour that depends on wall-clock time or on external services is made reachable from
black-box tests only through these env vars, read once at start-up. Defaults equal today's
production behaviour, so an unset variable changes nothing.
| Variable | Default | Meaning |
|---|---|---|
| `GITHUB_OAUTH_URL` | `https://github.com` | base of `/login/oauth/authorize` and `/login/oauth/access_token` |
| `GITHUB_API_URL` | `https://api.github.com` | base of every GitHub REST call (Octokit `baseUrl`) |
| `WEB_DIST` | `../web/dist` (relative to the cwd) | the built web app served in production |
| `GUEST_CLEANUP_FIRST_RUN_MS` | `300000` | delay before the first idle-guest cleanup |
| `GUEST_CLEANUP_INTERVAL_MS` | `86400000` | interval between cleanups |
| `THUMBNAIL_TIMEOUT_MS` | `20000` | kill a thumbnail render after this long |
| `YJS_SAVE_DEBOUNCE_MS` | `5000` | websocket save debounce |
| `YJS_GC_MS` | `60000` | drop an in-memory doc this long after its last socket closed |
`YJS_SAVE_DEBOUNCE_MS` and `YJS_GC_MS` are added with the WebSocket wave (after the reconnect fix
lands on `main`), not in K0-02, so `yjs-server.ts` is changed once. More hooks only by a new
D-entry. A test must never need a hook to pass against production
defaults except by setting it explicitly.
Why: the black-box suite cannot use fake timers or module mocks.
Applies to: the Node hook leaf, every check leaf, every Rust impl leaf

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

## D-006: Who ports what (overlaps between areas)
Decision:
- `apps/server/test/routes-path.test.ts` → K1-07 only. K2-03/K2-06 add only cases it lacks.
- Auth parts of `templates-routes.test.ts`: K1 owns everything without a template copy (K1-15:
  same-origin on every /api/auth route incl. `auth/guest`, `register and login: cross-site safety`;
  K1-16: POST /api/auth/guest). K3-04 owns only what involves `POST /api/templates/:slug/copy`:
  the copy entries of the cross-site loop and the guest-create quota shared by copy and
  /api/auth/guest.
- The full DB schema snapshot (columns, types, defaults, NOT NULL, FKs, named indexes, WAL, fresh
  and upgraded DBs) → K3-08 only. K1-01 checks only that the 7 tables exist and a seeded user reads
  back.
- The WebSocket parts of every Node test file (incl. templates-routes' authorizeWsConnection
  cases and guest-limits' WS caps) → the WebSocket wave.
Why: one owner per assertion; two snapshots of the same thing drift apart.
Applies to: K1-01, K1-07, K1-15, K1-16, K2-03, K2-06, K3-04, K3-08

## D-007: Harness additions (leaf K0-03) and what checks may use
Decision:
1. `tests/parity/src/http.ts` adds
   `export function cookies(res: Res): Map<string, { value: string; attrs: Record<string, string | true> }>`:
   from `res.setCookies`, split each line on `;`; the first part is `name=value`, split at the first
   `=`, both trimmed; each further non-empty trimmed part `k=v` sets `attrs[k.toLowerCase()] =
   v.trim()`, a bare `k` sets `attrs[k.toLowerCase()] = true`; a later line with the same name
   replaces an earlier one. Check leaves use this export instead of a local copy.
2. `request()`: if `opts.headers` has `content-length` (any case), send it unchanged and add none.
3. GitHub mock paths: `on()` patterns and `requests[].path` see the raw request path as received,
   with the `/api` or `/oauth` prefix and percent-encoding kept (`heads%2Fmain`), query excluded
   (handlers get it as `query`).
4. Fake Typst log line (supersedes the argvLog line format of D-003): appended synchronously
   BEFORE the behaviour acts (so a hang is logged), one JSON object per run:
   `{"pid": number, "cwd": string, "args": string[] (process.argv.slice(2)), "env": {TYPST_PACKAGE_PATH,
   TYPST_PACKAGE_CACHE_PATH, HTTPS_PROXY, HTTP_PROXY, ALL_PROXY, NO_PROXY, https_proxy, http_proxy,
   all_proxy, no_proxy: string | null}, "packagePathEntries": string[] | null}` (readdir of
   TYPST_PACKAGE_PATH if it exists, else null).
5. Check files may: import `jose` directly (crafted tokens: backdated, expired, HS512, alg none,
   connect tokens); run raw SQL through the `Db` handle (seeding rows the helpers lack, assertions,
   aging timestamps); create SQLite triggers (`RAISE(ABORT, ...)`) to inject a DB failure, dropping
   them afterwards. Both servers must survive a schema change made by another connection.
6. Rate-limit and guest-create buckets are per process and cannot be reset: every check file uses
   one server per bucket-sensitive group, a fresh `x-real-ip` (from a per-file counter) for every
   bucket-charging request, and fresh emails.
Why: shared helpers keep strictness identical across files; the subplanners needed these.
Applies to: K0-03 and every check leaf

## D-008: THUMBNAIL_DEBOUNCE_MS (addition to D-004)
Decision: `THUMBNAIL_DEBOUNCE_MS` (default `30000`): the delay `notifyProjectChanged` /
`scheduleThumbnail` uses for edit-triggered re-renders; a new change for the same template restarts
it. Start-up renders and "made visible" renders keep delay 0. Node gets it in leaf K0-04
(`apps/server/src/lib/thumbnails.ts`, via `envInt`, read at call time); Rust reads it in Config.
Why: otherwise every re-render test waits over 30 s.
Applies to: K0-04, K3-11, the Rust thumbnails leaf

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

## D-010: Hook values used by checks
Decision: checks set D-004/D-008 hooks only to integers in [1, 2147483647]. Behaviour for 0 or
larger values is unspecified (Node's timers treat them specially) and is never asserted.
Why: wave-0 cold-read review; keeps the two servers comparable.
Applies to: every check leaf
