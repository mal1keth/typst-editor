# Phase R decision log (Rust server parity)

> Copied from the planner-worker swarm's `.swarm/DESIGN.md`, which stays on the swarm's integration
> branch. D-001, D-002, D-042 and D-044 record how the work was run on the development Mac (branches,
> build lock, per-worktree target dirs, disk hygiene); the rest are binding decisions about the Rust
> server and the parity suite. Decisions were appended in order; a later entry that says
> `Supersedes` replaces the earlier one.
>
> The Node server is gone (D-229). "The cut-over doc" is now [`operations.md`](operations.md). The parity inventory, the
> WebSocket plans and the raw Stage D run are in git history, for example
> `git show fe90ae6:docs/phase-r-parity-inventory.md`.

Goal: make `rust-server/` a drop-in replacement for the Node server in `apps/server`, proven by a
black-box parity suite (`tests/parity/`) that passes against both servers. Requirements:
the Phase R session brief of 2026-12-05 (kept outside the repo).

Only the root planner writes this file. Decisions are binding on every leaf that cites them.
A changed decision gets a new ID that says `Supersedes: D-xxx`.

## D-001: Integration branch and workflow
Decision: The integration branch is `test/feat-phase-r-rust-660236`, checked out in the planner's
worktree. Leaf branches are
`swarm/R-<leaf>-a<attempt>` (the `R-` prefix keeps them apart from the perf swarm's `swarm/A-1-a1`
style branches), cut from the integration branch. Nothing is pushed. Workers never merge; the
merger does. Never read or write `apps/server/data` or any file of the main checkout
the main checkout (other than through git). Fable is never used for implementation.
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


# Rust implementation decisions (from the R subplanner's draft, adopted by the root planner)

## D-011: Which crate versions does the Rust server move to? (P-crate-versions)
Decision: Cargo.toml: axum 0.8.9 (features ws, macros); tower 0.5.3; tower-http 0.6.11 (feature fs; 0.7.1 is current, but 0.6 is the line axum 0.8.9 is built and tested against); tokio 1.54 (rt-multi-thread, macros, net, fs, process, signal, time, sync, io-util); yrs 0.28.2; rusqlite 0.44.0 (bundled) with no pool, per D-017 (if a pool is chosen instead the pair is rusqlite 0.43.0 + r2d2_sqlite 0.38.0 + r2d2 0.8.10: r2d2_sqlite 0.38 requires rusqlite ^0.43); jsonwebtoken 12.0.0 (default-features = false, features = ["rust_crypto"]: HS256 only, no aws-lc, no PEM); bcrypt 0.19.3; rand 0.9.5 (nanoid 0.5 depends on rand ^0.9; 0.10.5 is current but would compile a second rand); nanoid 0.5.0; thiserror 2.0.21; reqwest 0.12.28 (default-features = false, features = ["json", "rustls-tls"]); serde 1; serde_json 1.0.157 (feature preserve_order); base64 0.23.1 (same as jsonwebtoken 12); sha1 0.11 (git blob SHAs, later the v2 diskHash); chrono 0.4.46 (default-features = false, features clock, std); percent-encoding 2.3.2; http-body-util 0.1.5; futures-util 0.3.34; regex 1.13; indexmap 2.15; tracing 0.1 + tracing-subscriber 0.3.24 (fmt, env-filter). Dev: tempfile 3.27. Removed: axum-extra, argon2, dotenvy, r2d2, r2d2_sqlite, tower 0.4. rust-version = "1.88" (jsonwebtoken 12 and bcrypt 0.19 use edition 2024); keep edition 2021. Cargo.lock committed; Docker and CI build with --locked.
Why: Checked with cargo search / the crates.io index on 2026-12-16. The brief asks to upgrade while nothing depends on the old APIs. reqwest 0.13.5 is current, but its rustls feature pulls aws-lc-rs (a C/CMake build in the Docker builder) and rustls-platform-verifier (needs the system CA store in the runtime image); 0.12.28's rustls-tls uses ring and bundled webpki roots, so the image needs neither OpenSSL nor a CA package. The same reasoning picks jsonwebtoken's rust_crypto provider. rand 0.9 avoids two rand versions.
Applies to: Rust impl leaves R-01..R-19

## D-012: How is the crate split so Rust unit tests can live next to the code? (P-lib-bin)
Decision: Library crate typst_editor_server (src/lib.rs) exposing pub fn build_app(state: AppState) -> axum::Router and pub async fn run(config: Config); Config::from_env() and Config::from_lookup(impl Fn(&str) -> Option<String>) in src/config.rs. src/main.rs stays under 60 lines: --healthcheck, tracing init, Config::from_env (print 'Error: <msg>' and exit 1 on failure), runtime, run(). Binary name stays typst-editor-server (what .swarm/cargo.sh copies and the harness runs).
Why: Unit tests (#[cfg(test)] next to each module) replace the UNIT_ONLY Node tests (D-005.3) and can build an AppState or a Router without a process. from_lookup tests every config rule without touching the process environment.
Applies to: Rust impl leaves R-01..R-19

## D-013: What module layout keeps files under ~600 lines and gives each leaf exclusive files? (P-module-layout)
Decision: src/: main.rs, lib.rs, config.rs, state.rs, error.rs, time.rs, storage.rs, guests.rs, claim.rs, cleanup.rs, html_meta.rs, serving.rs; http/{mod,logging,cors,json,cookies}.rs; db/{mod,schema,models,users}.rs; security/{mod,paths,rate_limit,same_origin,body_limit,content_disposition}.rs; auth/{mod,jwt,password,session,last_seen}.rs; history/{mod,diff}.rs; templates/{mod,seed}.rs; thumbnails/{mod,render}.rs; github/{mod,sync}.rs; ws/mod.rs; routes/{mod,health,auth,oauth,guest,projects,project_read,history,share,github,templates}.rs (one per Node route group; routes/auth.ts is split into auth.rs, oauth.rs and guest.rs; history routes get their own file). Every routes::<x>::router() declares FULL paths (e.g. /api/projects/{project_id}/shares) and routes::router() merges them; no Router::nest, so handlers see the same path Node's c.req.path does. R-01 creates every file (stubs) so later leaves own disjoint files.
Why: Mirrors apps/server/src (routes/, lib/, middleware/ -> security/ + auth/), keeps the biggest Node files (github.ts 864, projects.ts 748, auth.ts 534 lines) split below 600 lines in Rust, and gives the swarm checker disjoint owns sets.
Applies to: Rust impl leaves R-01..R-19

## D-014: How do leaves that run earlier call code that later leaves write (claim, history, thumbnails, template hand-over, cleanup, WebSocket flush)? (P-module-contracts)
Decision: R-01 writes stubs with these exact signatures; the owning leaf replaces the body only. history/mod.rs: enum EditSource {Edit, GithubPull, FileCreate, FileDelete} (as_str edit|github_pull|file_create|file_delete); enum DiffType {Create, Modify, Delete}; struct FileChange {path: String, diff_type: DiffType, old_content: Option<String>, new_content: Option<String>}; struct RecordEdit {project_id: String, user_id: Option<String>, source: EditSource, files: Vec<FileChange>, summary: Option<String>}; pub async fn record_edit(db: &Db, edit: RecordEdit) -> Result<(), AppError> (stub Ok). thumbnails/mod.rs: #[derive(Clone)] pub struct Thumbnails with new(config: Arc<Config>, db: Db, shutdown: Shutdown), async fn start(&self), fn notify_project_changed(&self, project_id: &str), fn register_template_project(&self, project_id: &str, slug: &str), fn unregister_template_project(&self, project_id: &str), fn schedule(&self, slug: &str, delay: Duration), fn thumbnail_file(&self, slug: &str) -> Result<PathBuf, AppError> (stub: no-ops; thumbnail_file returns <DATA_DIR>/thumbnails/<slug>.png). claim.rs: pub struct Claimed {pub moved: usize, pub set_cookie: Option<HeaderValue>}; pub async fn claim_from_request(state: &AppState, headers: &HeaderMap, user_id: &str) -> Claimed (stub 0/None). templates/mod.rs: pub async fn hand_over_templates_if_owner(state: &AppState, user_id: &str, github_login: &str) (stub no-op); templates/seed.rs: pub struct SeedReport {created, skipped, invalid: Vec<String>}; pub async fn seed_templates(state: &AppState) -> Result<SeedReport, AppError> (stub empty), re-exported from templates. cleanup.rs: pub fn start_cleanup_job(state: AppState) (stub no-op). ws/mod.rs: #[derive(Clone)] pub struct Collab with new(), async fn flush_all(&self); pub fn router() -> Router<AppState> (empty). serving.rs: pub fn apply(router: Router<AppState>, state: &AppState) -> Router<AppState>. security/body_limit.rs: pub async fn limit_api_bodies(req: Request, next: Next) -> Response; http/logging.rs: pub async fn log_requests(req: Request, next: Next) -> Response; http/cors.rs: pub async fn cors(State(state): State<AppState>, req: Request, next: Next) -> Response (stubs pass through). FixedWindowStore::new(), LastSeenThrottle::new(), Storage::new(data_dir: &Path) exist from R-01.
Why: Node wires these as direct calls (routes/projects.ts:394 notifyProjectChanged, :398 recordEdit, routes/auth.ts:139 claimFromRequest, :401 handOverTemplatesIfOwner); fixed signatures let the auth, projects and GitHub leaves finish and pass their areas before the callee leaves land.
Applies to: Rust impl leaves R-01..R-19

## D-015: How are Node's per-route middleware chains (same-origin, rate limit, auth, forbidGuest, project access) expressed in axum? (P-middleware-style)
Decision: As explicit calls at the top of each handler, in Node's order: security::same_origin::check_same_origin(&headers, &cfg)?; security::rate_limit::login_limit(..)?; let s = auth::session::require_auth(&state, &headers).await?; auth::session::forbid_guest(&s)?; auth::session::require_project_access(&state, &s, &id, Permission::Read).await?. Only the global layers (request log, CORS, /api body limit) are tower layers. Handlers take HeaderMap, ConnectInfo<SocketAddr>, OriginalUri, Path and the body extractor (JsonBody/RawBody) last.
Why: The order is observable (a cross-site request must not be charged to the rate limit; set-password is charged before auth; login's email key comes from the body before the handler parses it), and explicit calls make it reviewable line by line against the Node route. axum layer and extractor ordering is easy to get subtly wrong.
Applies to: Rust impl leaves R-01..R-19

## D-016: What is the shared application state? (P-shared-state)
Decision: #[derive(Clone)] pub struct AppState { config: Arc<Config>, db: Db, storage: Storage, http: reqwest::Client (user agent typst-editor, 30 s timeout), rate_limits: Arc<FixedWindowStore>, last_seen: Arc<LastSeenThrottle>, thumbnails: Thumbnails, collab: ws::Collab, shutdown: Shutdown } with AppState::new(config) -> Result<AppState, AppError> (opens and migrates the DB). Shutdown wraps tokio::sync::watch (trigger, is_triggered, async wait). All per-process state Node keeps in module globals (rate-limit store, last-seen map, thumbnail registry and timers, Yjs docs and presence) lives here, not in statics.
Why: One cheap-to-clone handle for handlers and background tasks; no global statics means unit tests can build independent states.
Applies to: Rust impl leaves R-01..R-19

## D-017: How does async code reach SQLite: a pool + spawn_blocking, or a single Mutex<Connection>? (P-db-access)
Decision: A single rusqlite::Connection behind std::sync::Mutex: #[derive(Clone)] pub struct Db(Arc<Mutex<Connection>>) with pub async fn call<R: Send + 'static>(&self, f: impl FnOnce(&mut Connection) -> Result<R, AppError> + Send + 'static) -> Result<R, AppError> running f in tokio::task::spawn_blocking, and call_blocking for code already on a blocking thread. A poisoned mutex is recovered (into_inner). PRAGMAs on open: journal_mode = WAL, foreign_keys = ON, busy_timeout = 5000. Read-modify-write sequences (claim, cleanup re-check + delete, template create/copy, share join) use transaction_with_behavior(Immediate) inside one call. Never hold the DB across network I/O (the closure is synchronous, so the compiler enforces it); GitHub imports write per file.
Why: Node uses exactly one synchronous better-sqlite3 connection (db/index.ts:13), so every statement is serialised; a pool would run statements in parallel, which Node never does (a read could land inside another request's write transaction), and reintroduces the per-connection PRAGMA bug the current Rust pool has (foreign_keys off on 9 of 10 connections). SQLite allows one writer anyway; this app's load (one VPS) gains nothing from parallel readers. busy_timeout covers the parity harness writing the same file through better-sqlite3. It also drops r2d2 and the rusqlite 0.43 pin.
Applies to: Rust impl leaves R-01..R-19

## D-018: What is the error type, and what do error bodies look like? (P-error-type)
Decision: thiserror 2: pub enum AppError { Json { status: StatusCode, body: serde_json::Value, headers: HeaderMap }, Internal(String) }, constructors json(status, msg) -> {"error": msg}, json_code(status, msg, code) -> {"error": msg, "code": code}, invalid_path() -> 400 {"error":"Invalid path"}, body_too_large() -> 413 {"error":"Request body too large"}, internal(impl Display), and with_header(name, value) (Retry-After, Set-Cookie on refusals). Internal is logged at ERROR with its message and answers 500 text/plain 'Internal Server Error' (Node app.onError, app.ts:54-71); internal text never reaches the client. From<rusqlite::Error>, From<std::io::Error> -> Internal.
Why: Every Node error body is {"error": "..."} (sometimes with code or extra fields such as localSha/remoteSha), and unexpected errors are a plain-text 500. The current Rust error leaks SQL error text in JSON 500s.
Applies to: Rust impl leaves R-01..R-19

## D-019: How are JSON request bodies parsed? (P-json-body)
Decision: Extractor JsonBody(serde_json::Value): reads the body whatever the Content-Type (as Hono's c.req.json(), D-009); empty or malformed → 400 {"error":"Malformed JSON body"} (Node answers 500; D-009 leaves it unpinned and says Rust answers 400); a length-limit overflow → 413. RawBody(Bytes) for routes that read text (share create). Field access through JS-semantics helpers in http/json.rs: field() (JSON null body → 500 like a TypeError; non-object → undefined), opt_str() (non-string where Node calls a string method → 500), truthy(), js_trim() (Unicode White_Space + U+FEFF), js_len() (UTF-16 units). No typed serde structs for request bodies.
Why: axum's Json<T> answers 415 without application/json and 400/422 plain text on wrong types, none of which Node does; Node's outcomes come from JS truthiness and optional chaining, which these helpers reproduce. 500 bodies are free (D-009), so only the status of the TypeError cases matters.
Applies to: Rust impl leaves R-01..R-19

## D-020: Which framework-level HTTP behaviours must the Rust server copy from Hono? (P-http-compat)
Decision: (1) Unknown route and wrong method -> 404, Content-Type text/plain; charset=UTF-8, body '404 Not Found' (Router::fallback + method_not_allowed_fallback). (2) Redirects 302 (http::redirect_302), never axum's 307. (3) Cookies serialised like hono: name=<encodeURIComponent(value)>; Max-Age=n; Path=/; HttpOnly; Secure; SameSite=Lax, deletion name=; Max-Age=0; Path=/, one Set-Cookie header per cookie. (4) CORS as a hand-written middleware matching hono cors({origin, credentials:true}) exactly (inventory section 7), not tower-http's CorsLayer. (5) DefaultBodyLimit disabled; our own 10 MiB /api limit applies. (6) Empty wildcard tails (/files/) get their own route so they answer 400 'File path required' like Hono.
Why: Each is a visible difference the parity suite can hit (status codes, headers, cookie attributes); tower-http's CorsLayer cannot express hono's always-on Allow-Credentials and panics on the current configuration.
Applies to: Rust impl leaves R-01..R-19

## D-021: What does the request log look like? (P-request-log)
Decision: Same lines as hono logger(): '<-- GET /path' when a request arrives and '--> GET /path 200 3ms' when it completes (elapsed 'Nms' under 1 s, else rounded 'Ns'), path WITHOUT the query string, nothing for exactly /api/health (WebSocket upgrades are logged like any GET). Emitted with tracing::info!(target: "http"); tracing-subscriber fmt without timestamps or ANSI colours (Docker/journald add the time), filter from RUST_LOG, default 'info'. Other log lines keep Node's texts (e.g. 'Server running at http://localhost:<port>', 'Templates: N created, ...', 'Thumbnails: ...', 'Cleanup: ...').
Why: Method and path are required; health checks every 30 s are excluded as in Node (app.ts:19-23). Node logs query strings, which puts ?token=<JWT>, ?shareToken= and OAuth ?code= in its log; Rust deliberately does not (D-031).
Applies to: Rust impl leaves R-01..R-19

## D-022: What does Config hold, and how are the D-004 hooks read? (P-config)
Decision: Config { port: u16 (PORT, 3000), is_production (NODE_ENV == "production"), jwt_secret (lib/jwt.ts:12-31 rules and messages; refuse to start in production), data_dir (D-023), base_url and cors_origin (default http://localhost:5173), github_client_id/secret (default ""), github_oauth_url (https://github.com) and github_api_url (https://api.github.com) with trailing '/' trimmed, web_dist ("../web/dist"), templates_dir ("../../templates"), typst_font_dir ("../web/public/fonts/typst") all resolved against the cwd at start with std::path::absolute like Node's path.resolve, template_owner_github_login (empty -> None), typst_bin ("typst"), and Durations guest_cleanup_first_run (300000 ms), guest_cleanup_interval (86400000), thumbnail_timeout (20000), thumbnail_debounce (30000, D-008), yjs_save_debounce (5000), yjs_gc (60000) }. Hooks parse exactly as K0-02's apps/server/src/lib/env.ts: envInt = the trimmed value if it is all ASCII digits, else the default (never a start-up error); envUrl = the value with trailing slashes removed, unset or empty → the default. THUMBNAIL_DEBOUNCE_MS per D-008. Read once at start; nothing else reads the environment. No .env loading.
Why: D-004 requires both servers to honour the hooks with production defaults. A from-scratch child env in the harness (D-003) only works if the server never reads a .env file (the current Rust code does, via dotenvy).
Applies to: Rust impl leaves R-01..R-19

## D-023: What are DATA_DIR's (and the other paths') defaults in Rust? (P-data-dir)
Decision: DATA_DIR unset -> <cwd>/data. The Rust image sets WORKDIR /app/apps/server and ENV DATA_DIR=/app/apps/server/data explicitly, so the live volume mount (docker-compose.yml:8) is used unchanged. Inside DATA_DIR the layout is Node's: db.sqlite, projects/<id>/, thumbnails/. The other cwd-relative defaults keep Node's literal strings.
Why: Node's default is anchored to its source file (apps/server/data); a Rust binary has no source tree, and baking a build path in would point at the builder's filesystem. With the image's WORKDIR the cwd-relative default equals Node's Docker default exactly; in dev the harness always sets DATA_DIR, and D-001 forbids touching apps/server/data anyway, so a different dev default is safer, not worse. The inventory row stays 'different (dev only)' and documents it.
Applies to: Rust impl leaves R-01..R-19

## D-024: How exactly does Rust stay token-compatible with jose? (P-jwt)
Decision: jsonwebtoken with Header { alg: HS256, typ: None } (the header serialises to {"alg":"HS256"} like jose), claims serialised in jose's order (userId, githubLogin if Some, iat, exp; connect token: userId, state, purpose, iat, exp). Validation::new(HS256) with leeway 0, required_spec_claims empty, validate_exp true, validate_nbf true, no audience; after decoding into serde_json::Map: reject if the key 'purpose' exists (even null) for sessions; userId must be a non-empty string. Lifetimes 7 d / 30 d (guest) / 10 min (connect).
Why: Existing cookies must keep working after cut-over and before it (both servers can verify each other's tokens during the parallel run); jose rejects connect tokens as sessions (lib/jwt.ts:64), which the current Rust code does not, and jose has no clock leeway.
Applies to: Rust impl leaves R-01..R-19

## D-025: How does Rust shut down? (P-graceful-shutdown)
Decision: On SIGTERM or SIGINT: Shutdown::trigger (background jobs stop, thumbnail renders are killed via kill_on_drop, open WebSockets are closed with 1001 once the WS milestone exists), axum's with_graceful_shutdown stops accepting and waits for in-flight requests up to 5 s, then collab.flush_all() writes every dirty doc (the same persist path as a timed save, 2 s cap), then exit 0. Hard cap 8 s from the signal (the harness SIGKILLs at 10 s, D-003). A second signal exits at once.
Why: Node has no shutdown handling: SIGTERM loses up to 5 s of Yjs edits, and as PID 1 in Docker it ignores SIGTERM until Docker's SIGKILL. The brief requires Rust to shut down cleanly; this is a Rust-only improvement, so parity tests must not compare exit codes or signals between targets.
Applies to: Rust impl leaves R-01..R-19

## D-026: How do thumbnails run the Typst CLI? (P-thumbnail-process)
Decision: tokio::process::Command::new(&config.typst_bin) with Node's argv (lib/thumbnails.ts:159-176), current_dir = project dir, stdin null, stdout/stderr piped, env = the server's environment plus TYPST_PACKAGE_PATH and TYPST_PACKAGE_CACHE_PATH = <DATA_DIR>/thumbnails/.typst-packages (removed and recreated before each render), HTTPS_PROXY/HTTP_PROXY/ALL_PROXY and lower-case variants = http://127.0.0.1:9, NO_PROXY/no_proxy = "", kill_on_drop(true). Read both pipes concurrently, each capped at 1 MiB (over the cap: start_kill(), failure, like execFile's maxBuffer). tokio::time::timeout(config.thumbnail_timeout): on expiry start_kill() (SIGKILL), wait, reason 'timed out after N s'. Spawn NotFound -> 'Typst CLI not found' warning once per process. One render at a time (a single worker task on an mpsc queue); per-slug debounce with a generation counter.
Why: Matches execFile's timeout + killSignal SIGKILL + maxBuffer (lib/thumbnails.ts:95-118) without a shell; kill_on_drop guarantees no orphaned typst process when the server stops or a task is cancelled.
Applies to: Rust impl leaves R-01..R-19

## D-027: How are percent-encoded file paths in URLs decoded? (P-path-decoding)
Decision: Handlers take the raw path (OriginalUri), strip the route prefix themselves, and decode the tail once with a strict decoder: '%' must be followed by two hex digits, the decoded bytes must be valid UTF-8, '+' stays '+'; any violation -> 400 {"error":"Invalid path"}. Then security::paths validation. Path segments that are ids (project id, token, slug, share id, group id) use axum's Path extraction.
Why: Hono decodes the path (decodeURI, %25 preserved) and the route then applies decodeURIComponent: the net effect is one strict decode. axum's own wildcard decoding rejects invalid UTF-8 with its own text and differs on malformed sequences; routes-path tests pin 400 {"error":"Invalid path"} for malformed input on /api/shared/... .
Applies to: Rust impl leaves R-01..R-19

## D-028: How are history diffs made identical to Node's? (P-unified-diff)
Decision: Port jsdiff 8.0.3 (node_modules/.pnpm/diff@8.0.3/.../libesm: diff/base.js, diff/line.js, patch/create.js; ~550 lines of JS) into history/diff.rs rather than using the similar crate, and prove it with known-answer vectors generated from the real package (rust-server/tests/fixtures/jsdiff-vectors.json + its generator script): byte-for-byte equal unified_diff text.
Why: unified_diff is stored in edit_history_files and shown by the web client; old rows (Node) and new rows (Rust) live side by side. A different Myers implementation produces different but valid hunks on ambiguous inputs (repeated lines) and different headers ('Index:', '====', '--- name\t'); a direct port plus vectors removes that risk.
Applies to: Rust impl leaves R-01..R-19

## D-029: How does the GitHub client mirror Octokit? (P-github-client)
Decision: One GithubClient over reqwest with base GITHUB_API_URL; the same method, path and query per call as Octokit (git/ref/{ref} with the ref percent-encoded: heads%2Fmain; recursive=true or 1 as each call passes it); headers authorization: token <t>, accept: application/vnd.github.v3+json, user-agent typst-editor, x-github-api-version 2022-11-28; every non-2xx is an error whose message follows @octokit/request toErrorMessage; no retries and no throttling. Parity tests must not make the GitHub mock answer 5xx or 429 (Octokit's retry plugin retries 5xx three times with 1/4/9 s waits; doNotRetry 400, 401, 403, 404, 410, 422, 451). D-007.3: the mock sees raw paths with percent-encoding kept, so the encoding is observable; D-009 leaves the auth scheme, User-Agent, recursive value, repo-list query, base64 and sha:null free.
Why: The current Rust client never checks HTTP status (a GitHub 404 JSON is treated as success) and builds different URLs. Retrying would only matter against the real GitHub; copying it is not worth the timing nondeterminism in tests.
Applies to: Rust impl leaves R-01..R-19

## D-030: How strictly does share-link validation copy zod? (P-share-validation)
Decision: Same accept/reject set and the same messages as the zod 3.25.76 schema (routes/share.ts:16-27), since D-009 pins the message texts. Body: raw text, blank → {}, JSON error → 'Malformed JSON body'. Issues are checked in zod's order: non-object body ('Expected object, received array|null|string|number|boolean'); then permission, expiresAt, maxUses in that order; then unknown keys ('Unrecognized key(s) in object: ' + keys as 'k1', 'k2'); the first issue wins. permission: absent → read; string not read/write → "Invalid enum value. Expected 'read' | 'write', received '<v>'"; other types incl. null → "Expected 'read' | 'write', received <type>". expiresAt: null/absent ok; non-string → 'Expected string, received <type>'; failing zod's datetime-with-offset regex → 'must be an ISO 8601 date-time'; not in the future → 'must be in the future'; stored as toISOString(). maxUses: null/absent ok; non-number → 'Expected number, received <type>'; fractional → 'Expected integer, received float'; ≤ 0 → 'Number must be greater than 0'. Text: 'Invalid share link: <field>: <message>', or 'Invalid share link: <message>' for body-level issues. Type names as zod's getParsedType (string, number, boolean, null, array, object).
Why: D-009 pins validation message texts, and the K2-07 check pins these exact strings (from Node test/share-links.test.ts plus characterisation).
Applies to: Rust impl leaves R-01..R-19

## D-031: Which Node behaviours does Rust not copy, beyond those D-009 already lists? (P-node-bugs-not-copied)
Decision: D-009 settles K2-BUG-1 (malformed percent-encoding on owner file/download/history routes → Rust 400 {"error":"Invalid path"}), K2-BUG-2 (DELETE of a folder → Rust removes it recursively, 200 {"ok":true}), K3-BUG-1 (production SPA fallback on /api*, /ws/* → Rust 404 for /api*, a 4xx for /ws/*) and malformed JSON (Rust 400). Proposed in addition, neither pinned by parity: (a) the request log omits query strings (Node logs ?token=<JWT>, ?shareToken= and OAuth ?code=; log wording is free under D-009); (b) POST /api/projects validates mainFile before inserting the row (both answer 400 "Invalid path"; Node leaves an orphan project row). Everything else Node does, Rust copies, including 500s for wrong-typed fields, a duplicate POST /files path answering 500 after the write, and Octokit-thrown errors as 500.
Why: (a) keeps credentials out of the logs at no parity cost; (b) avoids orphan rows with an identical response. Copying the rest keeps the drop-in promise.
Applies to: Rust impl leaves R-01..R-19

## D-032: What does each Rust leaf's acceptance run? (P-acceptance-areas)
Decision: Each leaf runs cargo build + cargo test + the parity files whose routes all exist once it lands: whole areas when complete, else named files (file names from the check drafts .swarm/drafts/K1-K3.json; re-sync when the check plan is final). Areas complete at: security R-10 (needs auth routes R-06, project files R-08, /shared R-10); auth R-09 (same-origin covers POST /api/auth/guest); guests R-13 (guest-limits covers 15 forbidden routes incl. share and GitHub); projects R-13 (access.test.ts covers share, history and GitHub routes); share R-10; history R-11; github R-13; templates R-16 (toggle.test.ts needs thumbnails); thumbnails R-16 (refresh.test.ts covers the GitHub-pull trigger); serving R-17; ws R-19. test/harness/ and security/smoke.test.ts run from R-01/R-02 on as regression.
Why: The caller's template is per area, but several areas exercise routes owned by several leaves (D-006 put cross-route checks in one file each); running an area before its routes exist would fail acceptance for reasons outside the leaf.
Applies to: Rust impl leaves R-01..R-19

## D-033: What does the Rust Docker image look like? (P-docker-image)
Decision: rust-server/Dockerfile built from the repo root (docker build -f rust-server/Dockerfile .) with rust-server/Dockerfile.dockerignore: stage 1 web build (as Dockerfile:8-20), stage 2 cargo build --locked --release in rust:1.99-slim-bookworm pinned by digest, stage 3 the Typst CLI stage copied from Dockerfile:41-59 (same ARGs and digests, so CI's grep keeps working), final debian:bookworm-slim (setpriv is in util-linux, which slim has) with user app uid/gid 1000, binary /usr/local/bin/typst-editor-server, /app/apps/web/dist, /app/templates, WORKDIR /app/apps/server, ENV NODE_ENV=production PORT=3000 DATA_DIR=/app/apps/server/data TYPST_FONT_DIR=/app/apps/web/dist/fonts/typst TEMPLATES_DIR=/app/templates WEB_DIST=/app/apps/web/dist, the data dir owned by 1000, entrypoint = docker-entrypoint.sh with uid/gid 1000 instead of the name node, HEALTHCHECK with the same timings running 'typst-editor-server --healthcheck' (a 2 s std::net::TcpStream GET of 127.0.0.1:$PORT/api/health; exit 0 iff 200). No curl, no Node, no OpenSSL.
Why: Same volume path, same uid, same entrypoint semantics as the Node image, so step 2 of the cut-over (second container on a copy of the volume) needs no data change; a built-in probe replaces node -e fetch.
Applies to: Rust impl leaves R-01..R-19

## D-034: When and how is the WebSocket ported? (P-ws-later)
Decision: One placeholder leaf (R-19) until the WebSocket milestone; then the root planner re-plans it from the protocol on main at that time (reconnect fix PR #4 at least; Phase C binary updates if merged). Fixed now: yrs Docs use OffsetKind::Utf16 (Options { offset_kind: OffsetKind::Utf16, .. }); doc key projectId:filePath; deny-by-default as close 1008 after the upgrade, never an HTTP error; max message 8 MiB via WebSocketUpgrade::max_message_size plus an explicit Close(1009) when the read fails with a capacity error (tungstenite does not send it); only io::ErrorKind::NotFound means 'missing' on open (Node 22 ENOTDIR note); saves keep Node's fixed-delay semantics (YJS_SAVE_DEBOUNCE_MS from the first change, not restarted).
Why: The protocol is in flux (inventory section 5); porting this branch's protocol now would be thrown away. The fixed points are protocol-independent and easy to get wrong.
Applies to: Rust impl leaves R-01..R-19

## D-035: Which 500 bodies are pinned (clarifies D-009)
Decision: D-009's "the body of a 500 is free" covers only unhandled errors (Node's app.onError
text `Internal Server Error`). A 500 whose JSON body the route itself builds (e.g. push's
`{"error": "Push failed: <message>"}`) is pinned like any other JSON body. GitHub error messages
follow `@octokit/request`: `<message> - <documentation_url>` when the API body has a
documentation_url, else `<message>` (D-029). The fake GitHub sends a documentation_url on every
error, as real GitHub does.
Why: check review of K2-11..K2-15; the UI shows these messages.
Applies to: K2 fix leaf, R-13 (GitHub routes)

## D-036: Outgoing GitHub calls: what is required (corrects D-009's wording)
Decision: D-009's "free" list wrongly named things the K2 checks deliberately REQUIRE. Required in
every outgoing GitHub call: an Authorization of `token <t>` or `Bearer <t>` (case-insensitive),
a non-empty User-Agent. Required per call: the `recursive` query parameter on tree reads;
`sort=updated` and `per_page=50` on the repo list; `"encoding": "base64"` on created blobs; a new
tree built with `base_tree` plus a `"sha": null` entry per deleted path. Free: the Accept header,
`recursive`'s value, call order, concurrency, `%2F`-encoding of the ref.
Supersedes: the outgoing-GitHub clause of D-009.
Why: wave review; the K2 subplanner's proposal said "require", and real GitHub semantics need them.
Applies to: K2-11..K2-15 and their fix leaf, R-12, R-13

## D-037: Rust debug builds optimise dependencies
Decision: `rust-server/Cargo.toml` gets `[profile.dev.package."*"] opt-level = 2` (the crate
itself stays unoptimised for fast rebuilds). The parity harness runs the debug binary; without
this, bcrypt cost 12 takes seconds per hash and the register-heavy checks time out.
Why: wave review finding on auth/same-origin.test.ts and rate-limit-other.test.ts.
Applies to: the first Rust leaf after R-01 that owns Cargo.toml (R-02 gets it as an extra owned file)

## D-038: The harness self-test gates Rust only from R-16
Decision: `tests/parity/test/harness/` exercises auth, projects and thumbnail routes (it was
written against Node). Rust leaves before R-16 drop `test/harness/` from their acceptance; R-16
and later run it. Every other parity file in an acceptance command stays.
Why: R-02..R-15 cannot pass it before those routes exist; it tests the harness, not the server.
Applies to: R-02..R-15

## D-039: What main's PR #4 (reconnect fix) changes for the Rust port
Decision: PR #4 is on main and merged into the integration branch. HTTP-visible effects:
- `recordEdit` gains `newGroup?: boolean` (start a group of its own even within 5 minutes; used by
  the WebSocket save path). Amends D-014: `RecordEdit` gains `pub new_group: bool`; R-11 adds the
  field and honours it (`source == Edit && user_id.is_some() && !new_group` reuses a recent group);
  every HTTP caller passes `false`.
- `POST /api/github/push` calls `flushProjectDocs(projectId)` after the link check and before the
  token check, so open WebSocket documents are saved before files are read. Rust R-13 calls
  `state.collab.flush_project(&project_id).await` at the same point (a stub that returns at once
  until the WebSocket wave; add it to `ws::Collab` as `pub async fn flush_project(&self, project_id:
  &str)` if R-01's stub lacks it).
- The WebSocket protocol itself (v2: lineage, sessions, seq/saved acks, based restores, `?v=2`) is
  ported in the WebSocket wave, after the perf plan's Phase C (protocol v3, binary incremental
  updates) and the editor-binding fix land on main (owner's instruction, 2026-12-16).
Why: keep the Rust port aligned with main's Node server.
Applies to: R-11, R-13, R-19

## D-040: JS date parsing assumes the server runs in UTC
Decision: where Node parses a date-time string with no offset (`new Date("2026-12-01T10:00:00")`,
local time in JS), Rust treats it as UTC. Production runs in a container whose TZ is UTC, so the two
agree there; parity tests run both servers with an inherited TZ and never pin offset-less inputs.
Why: R-03 worker question; chrono has no "local = server TZ" parity without a TZ database.
Applies to: R-03 (time.rs), R-10 (share expiry), R-11 (history)

## D-041: JSON field access keeps null apart from missing (amends D-019)
Decision: `http::json::field(&body, "name")` returns `Option<&serde_json::Value>`: `None` only
when the key is absent (JS `undefined`), `Some(&Value::Null)` for a JSON `null`. Handlers compare
exactly as the Node code does (`!== undefined`, `typeof x !== "boolean"`, zod's `received null`).
`opt_str`/`truthy` keep their JS semantics on top of it. `js_trim` is the single JS trim set
(Unicode White_Space minus U+0085, plus U+FEFF) used everywhere, config included.
Why: Rust review of R-02 (projects.ts isTemplate null → 400; zod's null message).
Applies to: F-R02 and every route leaf (R-05..R-17)

## D-042: One target dir per worktree (supersedes the shared target dir of D-002)
Decision: `.swarm/cargo.sh` builds each worktree into its own `rust-server/target`, seeded once by an
APFS copy-on-write clone (`cp -c`) of the warm shared dir `$HOME/.cache/typst-editor/rust-target`,
with this crate's own artifacts deleted from the clone. The machine-wide lock and
`CARGO_BUILD_JOBS=4` stay. A worker whose worktree predates this script runs the integration
worktree's copy: the integration worktree's `.swarm/cargo.sh both` from its own worktree root (the script builds the worktree it is run from).
Why: cargo hashes a path package by its path relative to the workspace, identical in every worktree,
so with one shared target dir a worktree could reuse another worktree's compiled crate as fresh. Every
cargo test / Rust parity result before this decision is re-verified on the integration branch.
Supersedes: D-002's shared CARGO_TARGET_DIR and binary copy.
Applies to: every Rust leaf and merge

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

## D-044: Disk hygiene for Rust builds
Decision: (1) After a leaf's branch is merged, the planner deletes that worker's
`rust-server/target`. (2) `rust-server/Cargo.toml` builds the crate itself with
`[profile.dev] debug = "line-tables-only"` and `incremental = false`, while
`[profile.dev.package."*"]` keeps `opt-level = 2` and `debug = true` for dependencies, so the
shared dependency cache stays valid (leaf F-R08). (3) At most three Rust builds exist at once.
Why: per-worktree targets (D-042) grew to ~3 GB of the crate's own debug artifacts each and filled the
Mac's disk (2026-12-17), stopping every session's tools.
Applies to: every Rust leaf and merge

## D-045: An oversized declared body is drained (bounded) before the 413
Context: the "rejects an oversized body before authentication" test failed once in CI against Rust (EPIPE, no
response after 5 s). Rust answered 413 without reading the body; hyper then closed the connection with unread bytes
in the receive buffer, and that close sends a TCP RST that can destroy the 413 before the client reads it. Node's
http server discards an unread body after responding, so its clients always read the 413.
Decision: fix the server, not the test. When the declared Content-Length is over the cap:
- with `Expect: 100-continue`, answer 413 at once without polling the body (hyper never sends 100, so the client
  never sends the body);
- otherwise read and discard the body until it ends, the declared length is consumed, 64 MiB has been read, or 10 s
  have passed, then answer the same 413. A client that exceeds the bound gets the 413 and a close.
The chunked over-cap path (no Content-Length) is unchanged.

## D-046: The Rust WebSocket port bounds the bytes an update will move, before applying it
Context: yrs's cost on split-heavy frames is driven by bytes moved, not ranges: (a) the string term, the sum over cuts
of the bytes a split copies (unpatched yrs 0.28.2: the containing block's bytes right of the cut; with the D-047
patch: min(left, right)); (b) the list term, 24 B times the blocks after each insertion index in that client's block
list. Measured k is about 28-80 ps/byte (80 is the worst fit). Ranges alone mispredict by orders of magnitude.
Decision (for the port):
1. Before applying a frame, estimate `bytes_moved = string_term + list_term` without mutating the doc: decode the
   delete set and struct headers, locate each cut by binary search on the current doc, count structs the same frame
   creates per client first, and multiply UTF-16 clocks by up to 3 for bytes.
2. Threshold: predicted CPU, `bytes_moved x 80 ps`, must fit the per-frame budget of the cost limits, i.e.
   `bytes_moved <= budget_ms x 1.25e7`. An over-bound frame is refused like an over-cost frame. Every threshold is
   re-measured against yrs, not copied.
3. The bound is a first line, not a substitute for the killable worker: apply still runs in a separate process with a
   deadline, because an estimator can be wrong in ways an attacker finds first.
4. A parity-style test feeds every attack shape of `measure-apply-cost.ts` and asserts each is applied within budget
   or refused, never applied over budget.

## D-047: Carry a yrs patch as a vendored crate under `[patch.crates-io]`
Decision: vendor yrs 0.28.2 exactly as published (= y-crdt commit 1c77e8b) into `rust-server/vendor/yrs/`, committed
pristine first, then the patch as its own commit, wired with `[patch.crates-io] yrs = { path = "vendor/yrs" }`. The
dependency line stays `yrs = "0.28.2"`. The patch (SplittableString gets a live-start offset; a split copies the
smaller side) is also kept as `rust-server/vendor/yrs-split-smaller-side.patch` for upstreaming. yrs's own tests must
pass with the patch (same pass set as pristine). When upstream ships the fix, drop the vendor dir and the patch entry.
Nothing is published without the owner's go-ahead.
The benchmark of yrs against Yjs, before and after each of the five patches: `git show fe90ae6:rust-server/docs/yrs-vs-yjs.md`.

## D-048 to D-057: WebSocket port (wave B)
- D-048: the authoritative document lives in the server's actor thread. A killable worker process
  (`--collab-worker`) holds a lockstep mirror and must apply each frame within the deadline before main does. A kill
  reloads the mirror lazily from main, with no journal. Why: an apply cannot be cancelled and a Rust thread cannot be
  killed, so only a process can be stopped half way. Main applies only what the mirror applied, and both are built from
  the same bytes, so a killed frame was applied nowhere and main can always rebuild the mirror. Each live document has
  its own OS thread, so a long apply never blocks the async workers or the database's thread pool. yrs is deterministic
  (fixed hasher, sorted clients), so main's apply costs what the mirror's did. Rejected: the document only in the apply
  process, with a byte journal in main. Phase C chose that for Node's single event loop; here every read would wait for
  a worker. The cost is two copies of each active document.
- D-049: each v2 frame is reduced to what the server lacks before validation, cost and apply.
- D-050: client-id ownership is enforced in v2 now: keyed by the raw sid, 8 claims per session, the oldest evicted.
  Rejected: waiting for v3. Once reduced (D-049), a v2 frame holds new structs only under the tab's own client id.
- D-051: the v2 refusal table: reset to a new lineage at most once per 10 s per document key, otherwise 1013 for the
  sender. Why it ends: the sender reconnects to a new, one-item document and sends one restore, which is cheap there.
  Without the reset a v2 tab would send the same refused state for ever.
- D-052: cost terms are counts, bytes moved (D-046.1) and covered blocks; the apply deadline bounds YATA scans and
  merges. This amends D-046.2: the whole earlier estimator is not ported.
- D-053: D-047's vendored yrs patch is extended with read-only `yrs::inspect` and `clear_pending`, as a separate
  patch file `rust-server/vendor/yrs-inspect.patch`. NOTICE.md lists both patches. Rejected: a hand-written
  shadow block store, which is error-prone.
- D-054: live text is the document's text while it is dirty, otherwise the disk copy. files-all, download and copy
  flush first. Delete drops the document. PUT, POST and pull keep Node's rule that the document wins.
- D-055: test hooks `YJS_RESTORE_WINDOW_MS` and `YJS_SYNC_BUFFER_BYTES` in both servers (amends D-004). They are test
  seams, not features, so the Node freeze allows them.
- D-056: accepted differences that no test pins: non-number elements in a byte array close 1008, awareness frames over
  64 KiB are dropped, and awareness and `seq` may be formatted differently.
- D-057: bounding the history diff's CPU is a separate fix leaf after wave B. D-028 stays for middles up to 256 KiB.

## D-058: Answers to the WebSocket plan's open questions
1. v2 now. v3 is not on main, so the port speaks today's v2. A later protocol is a separate decision by the owner.
   D-039 ("wait for v3") is superseded, and the cut-over doc is updated.
2. Live text ships now in Rust, as an intentional difference. Node is frozen.
3. HTTP writes to a live document keep "the document wins" (Node's rule). Routing them through the document could
   erase another tab's unsaved edits.
4. Sizing defaults: `YJS_APPLY_WORKERS` 0 = auto (min(2, cores - 1), at least 1) and `YJS_MEMORY_BUDGET_MB` 1024.
   Both are configurable; the cut-over doc sets them for the VPS.
5. Delete-drops-doc stays Rust-only, because Node is frozen. Its test runs against Rust only and is listed as an
   intentional difference.
6. Cut-over rule: two running servers never serve one volume's live documents. Step 2 runs Rust on a copy of the
   volume. At the switch, Node stops (and flushes) before Rust starts on the real volume.

## D-059: The WebSocket port is a translation, not a new design
Owner's direction: each wave-B leaf ports existing code function by function, and names its source by file and
function.
- Protocol and persistence come from the Node server on main (`apps/server/src/ws/yjs-server.ts`, `yjs-route.ts`,
  `authorize.ts` and what they call): handshake, lineage, based restores, save acks, 1013/1008 limits, persistence and
  debounce timings, close codes.
- Protections come from the Phase C code on the local branch `perf/phase-c` @ 5508129 (`validate*`, `apply-cost.ts`,
  `apply-budget.ts`, `authorize.ts` minter identity, log redaction, history-diff bounds), not only from its handover
  doc. `delete-drops-doc` comes from `fix/delete-drops-doc` @ 70f304b.
- Their tests are translated too, into Rust unit or parity tests (`ws-cost`, `ws-budget`, `ws-reconnect`,
  `apply-cost` and the rest), since they encode edge cases the attack passes already found.
- Redesigned, and only these: mechanisms that exist only in Node (worker_threads mirrors become D-048's process
  mirror; the integrate guard on Yjs internals; the main-thread re-apply) and cost numbers that depend on Yjs
  internals, which are recalibrated for yrs.
Where Rust's structure forces a difference, the observable behaviour stays identical and the leaf says so. This refines
D-052: Phase C's estimator terms are translated wherever yrs exposes the inputs (through D-053's `inspect`, extended if
needed). A term is dropped only when it measures a Yjs internal yrs doesn't have.

## D-060: The translation map is accepted
- Contract amendments C1-C8 are accepted. Leaf WS-01b applies them to the merged WS-01 stubs before WS-03 and WS-04
  start. C1 extends the yrs inspect patch (gc, origin, right_origin, right, root_start). C8 adds the Rust-only
  `YJS_TEST_LIMITS` hook, replacing Phase C's in-process seams; parity tests that set it run against Rust only.
- Corrections K1-K8 are accepted. K1 amends D-052 again: yrs runs the same YATA loop and cleanup merges as Yjs, so
  Phase C's integration-steps and merge-moves terms are translated; only the merge-back term drops. K2:
  `kills_to_cooldown` is 2. K3: budget numbers are copied from Phase C, not re-derived. K4: new leaf WS-15 ports Phase
  C's attack and honest builders into crdt-bench. K5: WS-12 also owns the log redaction. K7: the history-diff leaf
  includes jsdiff's 100 ms timeout. K8: the scan reports in Phase C's order.
- The v2 refusals stay as D-051 says. Phase C's sender-only close for over-count frames depends on v3's 4003 handling
  and is not translated. No forced reset after a kill: with the lockstep mirror, main never applies a killed frame.
- WS-07 translates Phase C's five random-typing seed tests into parity reconnect tests. If a seed fails on Node v2,
  the leaf reports blocked.

## D-061: WS-08 is split into three leaves around `types.rs`
- WS-08a, the socket layer: `ws/{route,authorize,presence,mod}.rs`. Upgrade, auth, presence and the `Collab` API.
  Unit-tested against a fake actor that receives `DocCmd`.
- WS-08b, the document actor: `ws/{doc,frames}.rs`. Lifecycle, the writer-frame path, restores and lineage, save acks
  and persistence calls. Unit-tested by driving `DocCmd` directly.
- WS-08c, integration: mounts `/ws/yjs/...` in the router (ending D-009's 404 for that path only), wires 08a to 08b,
  and makes the WS parity suite and `shutdown.test.ts` pass against Rust.
`types.rs` (`Out`, `ConnInit`, `DocCmd`, `WsUser`) is the binding seam. Neither 08a nor 08b changes it.

## D-062: WS-04's pool choices, where the plan was silent
1. A job deadline that expires before the phase (Busy) kills the process, accounted like Phase C's single timeout: the
   other mirrors are Missing and charged to the job's identity, and the killer's document is quarantined.
2. A worker that dies or breaks the protocol counts as killed.
3. Shutdown is final: apply returns Busy, load returns Failed, nothing respawns.
4. A LOAD that won't decode maps to Failed; an APPLY for a document the worker doesn't hold maps to Missing.
5. Only an APPLIED report over `large_structs` from a small slot moves the mirror to LARGE; on load, the load hint
   decides.
6. The idle-drop sweeper is a lazy tokio task. Dropping mirrors under memory pressure is the actor's job.
7. A small slot is chosen by fewest mirrors, instead of Phase C's lineage hash.
Note for the actor: count structs on main after the transaction commits, because yrs merges on commit.

## D-063: History diffs follow jsdiff up to 256 KiB; Phase C's single hunk applies above
Phase C's `filePatch` (trim the common prefix and suffix, then run jsdiff on the middle plus 3 context lines) is not
createPatch-identical on inputs with repeated lines: 2 of 151 vectors differ. Node on main runs plain jsdiff.
Decision:
- a middle (after trimming) over 256 KiB, counted in UTF-16 code units, gets Phase C's single whole-middle hunk;
- otherwise run the full jsdiff algorithm on the whole file, byte-identical to createPatch (D-028), with jsdiff's
  100 ms timeout translated as a CPU bound.
A timed-out diff, possible only on pathological inputs, may differ from Node, which has no timeout. That is an
unpinned intentional difference. Phase C's small-middle trim is not translated.

## D-064: With the patched yrs, deleteSplits is cheap (corrected by D-066)
The earlier brief said `deleteSplits(500k)` must exceed its limit through the string term. That was wrong: with
D-047's patch, ascending cuts copy only the 1-char left side, so the patched string term gives bytes_moved of about
1,000,000 for 500k ranges, linear and about 3,000x under `max_bytes_moved`, matching the measured 278 ms. Required
tests: `deleteSplits` stays under every cost limit with bytes_moved within a small constant of the cut count;
`inFrameDeleteSplits(50k)` stays over the limit through the list term (later superseded by D-082.2); an honest typing
frame is far under every limit. The unpatched formula is not used. D-066 corrects the acceptance claim for 500k.

## D-065: Line endings are translated into Rust only (wave C)
The Node reference is `fix/n9-line-endings` @ d9c8aed. It is not on main and Node is frozen, so this is Rust-only
behaviour. The parity file (10 tests, from `n9/parity-line-endings` @ 6f293d1) runs against Rust; on Node, the 7 rows
that depend on the fix are skipped (an intentional difference) and the other 3 run on both. The behaviour:
- the disk keeps each file's own line-ending style;
- the editor, the Y.Text, the disk hash and History use `\n`;
- an HTTP PUT with a string body is converted to the style of the file it replaces;
- recordEdit normalises both sides, so an endings-only change records nothing;
- a push repairs CRLF by matching changed LF files to their remote blobs: at most 5 at a time, byte-exact as latin1,
  and if a blob can't be read it logs and pushes the file as it is;
- the WebSocket save writes back the style recorded when the document was built.

## D-066: Correction to D-064, and the close order on a kill
1. The range-count cap stays: `max_new_ranges` is 250,000, copied from Phase C. The D-047 patch fixed yrs's cost on
   many ranges; it did not make attack-sized frames acceptable. `deleteSplits(500k)` is refused by count, cheaply and
   before any apply. D-064 must still show that the string term is linear (bytes_moved about 2x ranges) and that a
   deleteSplits frame under the count cap (for example 100k ranges) is accepted and applied within the deadline.
2. Close order on a kill: when the apply deadline kills a frame, every socket on that document, the sender included,
   is closed with "Document reset; reconnect" when the reset is allowed (D-051), otherwise 1013 "Update too costly to
   apply; reconnect" for the sender. The budget charge (D-062, K2) is applied after the closes, so it affects the
   sender's next connect or frames, not this close's reason.

## D-067: SQLite `synchronous=NORMAL`, matching Node
Rust's bundled SQLite runs WAL at `synchronous=FULL`, so every commit costs an fsync. Node's better-sqlite3 runs at
NORMAL, which is what production runs today. FULL made multi-commit windows milliseconds wide on Linux (a torn read in
CI) and adds an fsync to every production commit. Decision: add `PRAGMA synchronous = NORMAL` to D-017's PRAGMA list.
WAL with NORMAL survives an application crash and, like Node today, can lose the last commits on a power loss: parity,
not a reduction. The atomic history entry stays (one IMMEDIATE transaction per entry). Node's own non-atomic
recordEdit is left alone (frozen; its gap is under a millisecond).

## D-068: Never refuse honest work, even on a 4x slower machine
Calibration found that Phase C's rules can't all hold on yrs. Honest replace-alls apply in 112-205 ms on the M1 (up to
822 ms at 4x), but the 250 ms deadline and the matching limits refuse them, and under v2 a refusal resets the
document. In v2 each keystroke frame carries the whole document, which on a maximum-size document is about 47-56 ms of
JSON parse plus scan; the copied session budgets throttle that after about 26 s of typing at 1x. The owner's rule:
limits must not refuse honest work on a machine 2-4x slower. Decisions:
1. Apply deadline 2,000 ms (was 250). `max_bytes_moved` = 2.5e10 and `max_merge_moves` = 6e8. An attack frame can now burn
   up to 2 s of apply-process CPU before the kill; the main loop and other documents' actors are not blocked. The
   first kill costs the identity a full budget, and the second starts the 5-minute cooldown.
2. `YJS_MEMORY_BUDGET_MB` default 1536 (was 1024). It is configurable, and the cut-over sizes it to the VPS.
3. v2 budget charging: session and identity budgets are charged a frame's reduce + estimate + apply time, not the JSON
   parse and scan of v2's whole-state frame. A frame with no new content after reduction is charged its full time. The
   process-wide budget still charges every frame's full time and sheds load when the server is overloaded. Node v2 in
   production today has no budget at all.
4. Follow-ups, not in wave B: a cheaper v2 frame parse, a yrs patch that batches block-list inserts, and warming
   KnownDeletes at load.
Approved (D-069), and confirmed by the owner: "u choose for now, can improve later". The 2 s default stood at that
point (later tightened by D-082); the strict posture stays one env change away.

## D-069: D-068 is approved, with two conditions
1. Tunable in production: `YJS_APPLY_DEADLINE_MS`, `YJS_MEMORY_BUDGET_MB` (default 1536) and `YJS_V2_CHARGE`
   (`reduced` by default, or `full` for the strict Phase C charging) are real env vars. Defaults are documented in
   `docs/operations.md`, so the posture can be tightened on the VPS without a rebuild. The strict switch is
   `YJS_APPLY_DEADLINE_MS=250` plus `YJS_V2_CHARGE=full`.
2. The 2 s case is measured under a VPS-like 4x slowdown. During a sustained attack in which several identities hit the
   deadline, honest documents on other apply processes keep their keystroke round trip within the stated bound.
   Process-wide shedding must kick in before a 4-core VPS saturates.

## D-070: The process-wide budget scales with the cores the server has
Phase C's process bucket (capacity 10,000 ms, refill 700 ms/s) budgets Node's single event-loop thread. The Rust
server spreads frames over many threads, so a single-core figure sheds honest load far too early: a lone honest typist
on a maximum-size document at 4x used about 1,100 ms/s and was shed after about 25 s. Decision: the process bucket's
refill and capacity are Phase C's values times the number of cores the server may use
(`std::thread::available_parallelism`). On 4 cores that is 2,800 ms/s and 40,000 ms. `YJS_PROCESS_BUDGET_CORES`
overrides the multiplier (an integer >= 1). Shedding then starts at about 70% of the machine's CPU. The
`validate::admit_timed` addition is accepted.
Addendum: the VPS is shared with other services, so the cut-over doc recommends setting `YJS_PROCESS_BUDGET_CORES=2`
explicitly on the 4-core VPS. The sustained-attack test reports honest latency at budget cores 2 and 4.

## D-071 to D-080: The WS review fixes
The independent review (1 Critical, 12 Important, 8 Minor) was answered by these decisions:
- D-071 (C1): frame memory is bounded by back-pressure per socket, per document and per process (a FramePermit in
  DocCmd::Frame). Sizes are checked before any parse. Every frame is charged, awareness and ignored frames included,
  and the memory is counted in the ledger. Rejected: a bounded mailbox per document, because one writer's frames would
  block attaching, detaching and flushing.
- D-072 (I1): an actor's death (a panic) closes all of its document's sockets with 1011. Origin clocks of 2^31 or more
  are refused.
- D-073 (I2): one canonical path per file, applied in route `prepare` and in every Collab entry point, which also fixes
  the HTTP callers. Canonicalisation keeps `..` segments, so the safety checks still refuse them.
- D-074 (I3), option C: cost strikes per account. Only an account's first strike in 5 minutes resets the document; a
  second within 5 minutes closes only the sender (1013) and starts its cooldown. User-visible: a tab that sends two
  costly frames within 5 minutes is disconnected without resetting the others. Rejected: charging only (two resets per
  account per 5 minutes), and closing the sender first (an honest but costly tab would hit the cooldown before its cheap
  restore). Refusals for size or memory give no strike: honest typists reach them, and the reset is the relief.
- D-075 (I4): a close is enforced the way Node's `ws` closeTimeout does it: a socket not closed by the peer 30 s after
  our close frame is dropped.
- D-076 (I6): on shutdown, a final save waits at most 1 s for the project guard (amended below).
- D-077 (I8): anonymous link sockets are charged to their own identity (replaced by D-086).
- D-078 (I9, I10): syncs are charged. Awareness relay is limited by a per-account byte bucket (8 MiB burst); oversized
  awareness frames are dropped, not closed, which keeps the parity rows.
  The burst is that large because tests fill socket buffers with awareness frames. Rejected for that reason: dropping
  awareness altogether, which the web client did not send then.
- D-079 (I11): revoking a share link closes its open sockets with 1013.
- D-080: the new in-flight caps (per socket, document and process) and the awareness bucket are tunable through env
  vars; their defaults are in `ws-limits.md`.

## D-076 amended: shutdown never writes the live file without the guard
A GitHub pull holds the project guard while it wipes and rewrites the project folder, so an unguarded write can be lost
or interleaved. On shutdown, a final save waits at most 1 s for the project guard. If it gets the guard, it writes
normally. If not:
1. It writes the dirty document's text to `DATA_DIR/recovery/<projectId>/<encoded path>.<unix-ms timestamp>.typ`,
   outside the project tree and atomically (temp file in the same directory, fsync, rename), with one WARN log line
   naming the project, the file and the recovery path. The encoded path is the canonical path (D-073) with `/` escaped.
   The live file is not touched.
2. On the next start, the server scans `DATA_DIR/recovery/` and logs one WARN line per recovery file (project, file,
   path, age).
Tests: a dirty document while the guard is held by another task, then SIGTERM; the recovery file must exist with the
document's text and the live file must be byte-for-byte unchanged. A second test checks the startup scan. D-074, D-078
and D-080 are approved as recorded.

## D-081: The joining socket's own presence list is exempt from the send rule (replaced by D-087)
The joiner's initial sync is queued unchecked (as in Node), and on a large document that sync alone exceeds
`sync_buffer_bytes`. Applying `send_checked` to the joiner's own presence list closed honest sockets with 1013: 6
parity rows failed, all pinned on Node, which never applies the send rule to a joiner's initial messages. Decision: the
joiner's own presence list goes out unchecked, like its sync. Broadcasts to other members, and leave broadcasts, use
`send_checked`.

## D-082: Apply deadline 600 ms, and D-064's inFrameDeleteSplits requirement is superseded
Recalibration on the chunked block list: the largest must-accept honest apply is 35.5 ms at 1x and 142 ms at 4x (undo
select-all on a 50k-edit doc). Phase C's C7 rule (deadline >= 4x the largest honest apply at 4x) needs at least 569 ms.
The slowest attack the recalibrated limits admit is wideDelete(1.5M) at 109 ms (435 ms at 4x).
1. Default `YJS_APPLY_DEADLINE_MS` = 600 (was 2000). It meets C7 with a 4.2x margin at 4x and is 3.3x tighter than 2 s,
   as the owner asked. It stays env-tunable.
2. D-064's "inFrameDeleteSplits(50k) stays over the limit through the list term" is superseded: on the chunked list
   that shape is linear (36 ms; estimate 1.43e9, under max_bytes_moved 4.9e9), and no valid limit refuses it. Its tests
   assert it is under every limit and applied within the deadline. A list-term refusal test moves to
   inFrameDeleteSplits(150k) if its estimate is above the limit.
3. The kill tests use an attack the chunked list doesn't speed up (a last-to-first replace-all over a fresh 1 MB
   document), with cost limits lifted so the deadline is what stops it.
4. Other recalibrated values stand: max_bytes_moved 4.9e9, max_merge_moves 1.8e8, max_covered 1.7e6,
   max_integration_steps 1e6; bytes_per_struct 191; a new `bytes_scanned` term (SCAN_WEIGHT 64), later dropped (D-091).

## D-083 to D-090: WS review round 2
The re-verification (N0 Critical, N1-N10) was answered by these decisions, approved as recorded:
- D-083 (N0, N9): every frame has a floor cost: at least 512 permits; at most 1,024 frames in flight per socket; a
  20 us minimum charge (Rust-only). Spend records are bucketed in 100 ms slots, O(1) per identity. Amends D-071. Rejected: closing a socket after a number of ignored frames.
- D-084 (N2): once shutdown starts, every save waiting for a project guard has a bounded wait (Live, GC, Reset and
  Compact endings too). Amends D-076. The signal is the shutdown flag, set at SIGTERM; the Shutdown command comes only
  after the 5 s drain, too late to act on.
- D-085 (N7, N8): recovery file names are hashed when long, with a sidecar holding the full path. `.tmp` leftovers are
  reported, directories are fsynced, files expire after 30 days (logged), and a project's recovery files are deleted
  with the project (not by a GitHub pull).
- D-086 (N3, N6): budget identities are per link token, with a cap of 4x per minter across its links. Read-only links
  get separate `read:` identities, and their connects are gated. Replaces D-077. Holders of the same link share that
  link's cooldown. A minter's 4x cap means one link alone never locks out the others, and minting links multiplies the
  budget at most 4 times. Rejected: strikes per session, since every new session would get a fresh first strike and
  resets would become unlimited (I3 again).
- D-087 (N5): a presence broadcast closes a member only past `sync_buffer_bytes` plus what that member's own connect
  queued, so tabs still downloading are never closed by another tab's join. Replaces D-081. Memory stays bounded,
  unlike Node's no-check.
- D-088 (N1, N10): no frame is applied after a revoke: revoked links are remembered, the reader's `select!` is biased,
  and the actor drops queued frames from revoked sockets. Amends D-079. Rejected: reading the database again for every
  join or frame.
- D-089 (N10, E3): the ledger counts frames waiting for permits; only documents can refuse growth. Another tenant's
  in-flight bytes never tip refuses_growth for your document.
- D-090: the env var names for the in-flight caps and the awareness bucket (`YJS_*_INFLIGHT_BYTES`, `YJS_AWARENESS_*`).
Also amended: D-074 (strikes keyed per D-086), D-078.1 and D-071. A per-identity socket cap (M8) is a follow-up for the
cut-over doc. Added ask: the cut-over doc's operator section says exactly how to find and restore a recovery file (a
one-line command) and how the owner learns that one exists.

## D-091: The fourth yrs patch (split offset) and what it changes for the estimator
The `yrs/split-str-offset` @ 790cbed patch (`yrs-split-offset.patch`, applied after the other three): `Item::split_off`
and `trim` pass the UTF-16 length, so an ASCII cut is O(1) and a non-ASCII walk starts from the nearer end. A
last-to-first replace-all at 10k goes from 6.4 s to 10.3 ms; descendingOriginSplits(50k) from 3.3 s to 27 ms.
1. The `bytes_scanned` term is dropped. The string term (sum of min(left, right)) already bounds walk plus copy.
2. Each block's string term is scaled by ceil(log2(cuts + 1)), so bisecting cut orders stay bounded (checked against a
   fixture).
3. The kill tests use a test-only apply delay, `YJS_TEST_APPLY_DELAY_MS=<ms>[:<min_bytes>]`, read by the worker only
   under `cfg(debug_assertions)`, instead of a slow real shape.
4. D-082's 600 ms is re-checked on the merged result and may tighten, never loosen.

## D-082 re-checked and D-091 results
- The deadline stays 600 ms. With all four yrs patches, the largest must-accept honest apply is 36.6 ms at 1x (146 ms
  at 4x), so C7 needs at least 585 ms. The limits are unchanged within run-to-run spread. The slowest admitted attack is
  wideDelete(1.5M) at 109 ms.
- The log2 cut-order factor applies to origin cuts only (accepted): yrs makes origin cuts first, in any order, then
  delete-set cuts in ascending order, which the plain term already bounds. Scaling every cut broke D-066's linearity. A
  randomized test over 3,000 orders shows the estimate bounds the bytes yrs copies.
- Follow-up: the string term bounds a non-ASCII walk's bytes, but not its time (about 0.8 ns per byte against
  k = 25 ps). The worst case is about 45 ms at 1x, within the deadline.
- mergePairs at 150,002 structs is refused by count at default limits.

## D-092: The memory ledger counts mirror copies
With D-048's lockstep mirror, every live document exists twice: in the actor and in an apply process. The ledger counted
it once, so RSS ran about 2x the budget. Decision: a loaded mirror adds its document's estimate to the ledger again, and
dropping a mirror removes it. The budget then covers total memory, and relief (unload idle, then drop mirrors, then
refuse growth) works on the true total. The test bound stays idle + budget x 1.6; if it still fails, re-measure
`bytes_per_struct` with allocator slack rather than widening the margin. Approved.

## D-093: Under a sustained attack, honest frames are isolated from attack frames
Measured at a 4x slowdown: honest typists were shed with 1013, and p99 was 516-823 ms against the 400 ms bound.
1. Charge only a frame's own apply time. Time spent queued in an apply slot behind other jobs is not charged to the
   waiting identity, though it still counts toward the process bucket's view of load.
2. Place frames by cost, not only documents. A frame whose estimate is above `large_frame_ms` (default 25 ms of
   predicted apply at 1x, env-tunable) goes to the LARGE or quarantine slot, and its document moves there.
3. Shed before saturation: the process bucket's capacity becomes cores x 2,000 ms (was cores x 10,000). Refill stays
   cores x 700 ms/s. Shedding picks the heaviest identity, by its own apply time.
4. The latency bound stays p99 400 ms at 4x under a sustained attack. One honest account typing in 4 tabs is an honest
   pattern and must not be shed.
Approved. Added acceptance (PERF-1): one honest heavy burst (undo select-all 50k, a 10k replace-all, a large paste) at
4x, on an otherwise idle server, triggers no process shedding and no 1013 for anyone.

## D-094 to D-099: WS review round 3 (decided 2026-12-18)
All approved. The findings are in the round-3 review report.
- D-094 (X3; replaces D-086's read-link cooldown): readers are never locked out as a link class. Each reader connect
  is rate-limited per client IP (X-Real-IP): a token bucket. Reader connect and sync cost is charged to a
  process-level reader pool: 25% of the process bucket's capacity and refill, shed before writers. When the pool is
  empty, new reader connects get 1013; open readers and all writers are unaffected. `read:link:<id>` no longer has a
  cooldown. Amended for shared IPs (NAT): the per-IP bucket is a burst of 120 with a refill of 3/s (both env-tunable
  and documented in the cut-over doc). Acceptance: 200 viewers of one read link reloading are never refused; 60
  viewers behind one IP open the read link at once, then each reloads about once a minute, and none is refused; a
  single-IP connect loop cannot starve writers.
- D-095 (X6): `Flush{lock_held}` carries the caller's guard itself, an owned project guard (or a token that can only be
  minted while holding it), never a bare bool. If the caller is gone, the actor acquires the guard normally.
- D-096 (X1, Critical): at most one pending `saved` ack per socket: acks coalesce to the latest seq. A socket whose
  queued bytes pass `sync_buffer_bytes` is closed 1013. Frames with a `Verdict::Nothing` verdict get the 20 us floor
  charge (D-083).
- D-097 (X2, X5): at most `kills_to_cooldown` kills per link count toward the parent `links:<minter>`. Overload and
  process shedding compare parents, so spend spread over many links is aggregated.
- D-098 (X7, X8; interim charges for X0, X4): the string term adds a walk weight for non-ASCII blocks (calibrated at
  0.8 ns/B vs 25 ps). The list term includes the frame's own earlier splits. Interim charges until the yrs patch lands:
  X0, a run of N chained one-character inserts is charged about run_bytes x N / 2; X4, a cut at an odd UTF-16 offset
  inside a 4-byte-character run is charged the piece size. Each interim term is removed when its yrs fix merges.
- D-099 (R1 and the recovery minors): if the guard becomes free during the drain, the final save still writes the live
  file as well as the recovery file. Expiry uses the file name's timestamp, ignoring (and logging) files in the future.
  Orphan `.path` sidecars are reported. A recovery write never recreates a deleted project's directory. The scan
  doesn't follow symlinks.
The yrs fixes for X0 and X4 came from a separate branch, so the interim charges were the only guard until it merged
(D-113).

## D-100: R3-A's two changed assertions are accepted; the bytes_moved limit waits for PERF-1
Reviewed before merging R3-A (`e925681`).
1. Replace-all headroom x20 becomes x8 (`a_replace_all_over_one_long_block_is_under_in_either_order`). The assertion is
   honest-work headroom, not the refusal bound. The earlier x20 rested on the list term leaving out the frame's own
   earlier cuts; with X8 the estimate tracks the measured apply (6-12 ms predicted against 8-11 ms measured). The
   refusal assertion is unchanged. Not loosened.
2. The bisecting-order `string_term` test helper includes the walk weight, mirroring the estimator's new formula.
   `estimate >= actual` is unchanged and has more margin. Not loosened.
3. Open, decided after PERF-1 merges: a fit over all rows gives `max_bytes_moved` = 4.1e9 against the kept 4.9e9.
4. Known gaps, interim only: X4 detection can be evaded, and pure 2-byte text without spaces is charged as emoji. Both
   terms go when the X0/X4 yrs branch merges.
5. Follow-up: the estimator is 25-35% slower on large rows (245 ms to estimate the refused 650k-cut frame at 1x);
   confirm the estimate time is charged to the sender.

## D-101 to D-109: Review round 4 (decided 2026-12-18)
Mapped by a read-only subplanner. All of it is Rust-only: new parity rows are skipped on Node, and every existing
shared row stays green on both servers. Every number starts as a constant in the leaf that uses it; the last leaf (L0)
moves them into `Limits` with env vars and documents them in ws-limits.md.

## D-101: F1, our own WebSocket transport for /ws/yjs, with partial-frame accounting
- Manual upgrade (approved; the added direct crates `tokio-tungstenite`, `hyper`, `hyper-util`, `bytes` are already in
  Cargo.lock through axum). The handler makes axum's handshake checks and 4xx answers (copied from axum 0.8.9, MIT),
  answers 101, then wraps the raw socket in a `CountingIo`. Axum's `WebSocketUpgrade` is rejected: it has no IO hook,
  so a writer's partial frame (up to 8 MiB) stays uncounted.
- Per-permission config, known before the upgrade. Readers: max message and frame 256 KiB
  (`YJS_READER_MAX_MESSAGE_BYTES`; must stay above the shared 70 KiB reader frame row). Writers: 8 MiB, unchanged.
  Oversize still closes 1009.
- Partial bytes are the bytes read since the last message was delivered. Per socket the first 64 KiB are free
  (`YJS_PARTIAL_FREE_BYTES`); above that the socket draws from a process partial budget of 256 MiB
  (`YJS_PARTIAL_BUDGET_BYTES`) and a per-IP budget of 64 MiB (`YJS_PARTIAL_IP_BYTES`). A full budget makes `poll_read`
  return Pending (TCP backpressure): honest uploads wait, never fail. Drawn bytes are counted in the memory ledger.
- Stall rule (no fixed completion timeout: 8 MiB at 0.5 Mbit/s takes 134 s): while a frame is partial and we are
  polling the peer, at least 16 KiB per 30 s must arrive (`YJS_STALL_MIN_BYTES`, `YJS_STALL_MS`), or the connection is
  dropped. Time spent not polling does not count.
- A dropped stalled connection gets no close frame (the client sees 1006 and reconnects). Accepted.

## D-102: F2.1 and F4, small buffers and zero-copy fragmented writes
- tungstenite read buffer 16 KiB (`YJS_WS_READ_BUFFER_BYTES`), `write_buffer_size` 0.
- Messages over 32 KiB (`YJS_WS_FRAGMENT_BYTES`) go out as Text plus Continue frames split on char boundaries, each a
  `Bytes` slice of the shared message, never a copy. A socket holds at most one fragment beyond the shared message.
- Write-stall rule: while output is pending, at least 16 KiB per 30 s must be written, or the connection is dropped.
  This bounds the connect sync exempted by D-087 and every other queued write.
- Each socket is charged 48 KiB in the ledger (`YJS_SOCKET_OVERHEAD_BYTES`).

## D-103: F4, one shared sync message per document state (replaced by D-121.4)
The actor caches up to 4 whole sync messages, keyed by (version, lineage, disk_hash, savedSeq, missing, readOnly). All
readers share one `Arc`; writers share one when their savedSeq matches. Cached messages count once in the document's
`est_bytes`. Superseded messages are kept as `Weak` and stay counted while a socket still holds them. (Rejected: a
multipart `Out::Sync{shared, tail}`; D-121.4 later adopted it.)

## D-104: F2.2 and M8, socket and document caps
- Sockets, checked after `prepare`, held for the socket's life, refused 1013: per IP 256 (`YJS_MAX_SOCKETS_PER_IP`),
  per identity 64 (`YJS_MAX_SOCKETS_PER_IDENTITY`; shared link identities are exempt, bounded by IP and project), per
  project 1,000 (`YJS_MAX_SOCKETS_PER_PROJECT`), each with its own reason text.
- Documents: a read-only identity keeps at most 4 live documents opened for paths missing on disk
  (`YJS_READER_MISSING_DOCS`); the fifth gets 1008 with the existing file-not-found reason. (Refusing every missing
  path would break the shared reconnect row.) Distinct live documents per identity 64, or 256 for shared identities
  (`YJS_MAX_DOCS_PER_IDENTITY`, `YJS_MAX_DOCS_PER_SHARED_IDENTITY`): 1013 "Too many open documents; close some tabs".
  Process live documents 2,000 (`YJS_MAX_LIVE_DOCS`): 1013 with the existing server-busy reason. Each live document
  is charged 64 KiB in the ledger (`YJS_DOC_OVERHEAD_BYTES`).

## D-105: F2.3, presence lists kept incrementally and coalesced
The list is kept incrementally (user id to count, plus an anonymous count) and the message is rebuilt only when it
changes. Up to 32 members (`YJS_PRESENCE_COALESCE_ABOVE`) every join and leave is broadcast at once, exactly as Node
does. Above 32 the joiner still gets its own list first (D-087); everyone else gets a trailing broadcast at most every
250 ms (`YJS_PRESENCE_FLUSH_MS`). Broadcast time is charged to the process bucket.

## D-106: F3a, an exact incremental index for the heaviest identity
`overloaded_for` keeps its semantics (comparing parents): the process is in debt, and my spend is positive and at least
the heaviest. It is kept as `totals: HashMap<key, u64 us>` + `order: BTreeSet<(u64, key)>` + one time-ordered expiry
deque of spend slots drained lazily (O(log n) per slot). Integer microseconds (no float drift); `sweep` no longer
clones every key. (Rejected: recomputing every 100 ms, still 7 ms per 100 ms under the mutex at 50k identities.)

## D-107: F3b, share-link minting is rate-limited per account
60 per hour and 500 per day per account (`SHARE_LINK_MINT_PER_HOUR`, `SHARE_LINK_MINT_PER_DAY`), counted only after the
request validates. Over the limit: 429 with Retry-After and `{"error":"Too many share links created. Try again later."}`.
Rust only.

## D-108: The round-4 minors
1. Frames refused Invalid or TooCostly are charged their full scan (not only `rest_ms` under `reduced`).
2. History queue: at most 64 jobs per document; when full, a Save merges into the last queued Save (old text of the
   first, new text of the last); restores are never merged; each record's time is charged to the process bucket.
3. The scan aborts with `ScanError::TooLarge` once it holds more than 2 x `hard_structs` structs or 2 x
   `max_new_ranges` delete ranges, refused as `Verdict::TooCostly` (scan memory at most about 144 MB).
4. Live-file writes are atomic: a temp file in `<data_dir>/.write-tmp/` (same filesystem), the old file's mode copied,
   fsync, rename, fsync the directory; `.write-tmp` is cleared at start-up; error codes unchanged. Nothing in Rust or
   Node may treat `.write-tmp` as a project. `shutdown_timeout` 1 s becomes 5 s.

## D-109: Round-4 follow-ups, not leaves now
- apps/web sends its reconnect diff even when read-only; with D-101 a downgraded writer with over 256 KiB unsent gets
  1009 and the "too large" message. A small web fix later, noted in the cut-over doc.
- glibc kept 277 MB after F4's sockets closed. Cut-over note: try `MALLOC_ARENA_MAX=2` and measure RSS on Linux (see
  D-114 and D-123).
- Residual accepted: a writer of a large document alternating edits and non-reading connects pins memory for up to one
  stall window; D-103 makes it visible to the ledger.
- Counting the scan's vectors in the ledger (D-108.3) is deferred.

## D-110: Speed mode (the owner's goal: the Rust server in production by morning)
Quality rules unchanged: tests fail first, no bound loosened, decisions recorded. Process changes:
1. Up to 4 agents at once. Long poles start first; file overlaps are resolved by function-level ownership, and leaves
   may run beside PERF-1 on the same files if they keep their edits composable; a merger combines them.
2. R3-C is split: R3-C1 = X1 + D-108.1 (frames.rs); R3-C2 = X2, X5, X3 (budget.rs, authorize.rs, route.rs `connect`,
   reader fields). F3 (D-106) follows R3-C2.
3. No local 25-minute full verification: each leaf and merge runs the affected suites and clippy; Linux CI runs the full
   suite on every push.
4. After every merge the integration tip goes to the owner as a fast-forward of `feat/rust-server` (WIP marked as such).
5. Release-build and HEAVY_EXCLUSIVE acceptance runs (latency, attack, RSS rows) run once, on the final tip.

## D-111: PR candidates are squash commits (amended by the owner's decision)
Until now each PR head merged the integration branch with `--no-ff`, so feat/rust-server's public history carries 75
commits that touch `.swarm/` (159 files with machine paths; no secrets, tokens or e-mail addresses found). From now on
`.swarm/prhead.sh` builds each candidate as one squash commit on top of the PR head: still a fast-forward, with no
`.swarm/` and no integration history.
Amended (the owner's decision): feat/rust-server's history stays as it is (no force-push), and PR #12 is squash-merged
into main, so main never carries the `.swarm/` commits. Candidates stay one squash commit each.

## D-112: The verification plan is fixed: don't over-verify
- Per leaf: its own failing-first tests, `cargo test` for the touched modules, the parity files for the touched area,
  and clippy. Node parity runs only when a leaf changes parity test files or Node seams. No full `test/ws/` run after a
  merge, no repeated acceptance runs.
- Per candidate: Linux CI on push (full suite) and the cloud reviewer on the delta.
- Once, at the end: one release-build HEAVY_EXCLUSIVE run of the WS-14 rows. No other benchmark or timing runs.
- Don't redo expensive work: never delete a build cache mid-task, never share a cargo target dir between checkouts, and
  before any long run check that its result can mean something.
- A small fix (a few dozen lines) is one worker, no review lens. Review lenses only for the big leaves.
Amended: Rust leaves and merges run the whole `cargo test`. Twice a leaf's touched-module tests missed breakage in a
neighbour (R4-M3 broke rf04_refusals; R6-I broke r3_readers), and the whole unit suite takes about 20 s once built.
Parity stays limited to the touched area.

## D-113: The fifth yrs patch (X0 chained-run squash, X4 surrogate cuts) is merged; the interim charges go
Merged at `fdc31ad` from `yrs/squash-run-surrogate` @ 9778849 (only `rust-server/vendor/**`, `rust-server/docs/**` and 7
lines of the bench fixtures). Measurements: X0 at a 40k run 102 to 8.1 ms and RSS 1,050 to 12 MB, linear; X4 at 1,000
cuts 239 to 0.42 ms; yrs upstream tests pass with all 5 patches; the 80 bench fixtures are hash-identical. Estimator
changes (leaf R3-D):
- X0: drop the interim run_bytes x run_len / 2 term; charge `merge_moves` per absorbed block, at most 2 x run bytes.
  Residual, as in pristine yrs: a run extending a large earlier block of the same client may reallocate it once per
  frame.
- X4: drop the interim full-piece x2 charge; an in-pair cut now costs what a boundary cut costs, which the existing
  string term covers.

## D-114: The global allocator is mimalloc (reversed by D-123)
glibc kept 277 MB resident after F4's sockets closed, and the X0 spike stayed at 2.8 GB ten seconds later; on an 8 GB
shared VPS that makes spikes sticky. Decision: `#[global_allocator]` = mimalloc for the whole binary, apply processes
included. v2 purges freed pages after a short delay (env `MIMALLOC_PURGE_DELAY` tunes it). Rejected: jemalloc (build
complexity in the Docker builder) and `malloc_trim(0)` after large frames and closes (glibc-only, takes the arenas'
locks). RSS numbers measured before this are re-measured in the single final release run. Check: one RSS-after-spike
release row (leaf R4-A1). D-123 reversed this after measuring.

## D-115: R3-C2's readings of D-094/D-097, accepted
1. Spend is recorded and compared under one key, `shed_key()` (the parent `links:<minter>` for a write link), in
   `note_spend` and `overloaded_for`: a minter's spend across its links is summed and that minter is shed (X5). A
   link's kill counts toward the parent only while the link is below `kills_to_cooldown` and not cooling, so cooling
   the parent takes 4 distinct links (X2). D-106's index is keyed by `shed_key()`.
2. The reader pool is a separate budget of 25% of the process bucket's capacity and refill; the writers' process bucket
   is NOT reduced to 75%. Reader charges go only to the session, a `read:user:` identity's own bucket, and the pool;
   never to the process bucket or the spend records. New reader connects are refused 1013 while the pool is empty (the
   "or the process bucket is in debt" part was removed by D-118.G5), then pass a per-client-IP bucket (burst 120,
   refill 3/s). Env: YJS_READER_IP_BURST, YJS_READER_IP_REFILL_PER_S, YJS_READER_POOL_PCT (capped at 100).
3. `read:user:` readers keep their identity's debt and cooldown gate; only `read:link:` is ungated (D-094).
4. Two existing tests changed because D-094 replaced D-086.3, not because a bound was loosened: budget.rs
   `read_identities_have_no_parent` and `rf2_read_link_in_debt_is_refused_at_connect` (now asserts the viewer is charged
   and syncs). Stale titles are fixed in L0.

## D-116 to D-118: Cloud review of deltas 2-3 (963f3d3, 464a002)

## D-116: Document caps are keyed by the shed key, with a fair share and headroom (G1 Critical, G2)
- Key: a document cap counts under the socket's `shed_key()`: `user:<id>` for an account, the parent `links:<minter>`
  for all of a minter's write links together, `read:link:<id>` per read link, `read:user:<id>`.
- Counting (G2): a key holds a document only while at least one of its sockets is attached to it, dropped when the
  key's last socket on that document detaches (amended by D-121.3). Joining an already-live document counts toward the
  joiner's key but is never refused for the process cap or headroom (only new documents are).
- Caps per key: 64 for `user:`/`read:user:`, 256 for `links:<minter>` and for each `read:link:`; and never more than a
  fair share of MAX_LIVE_DOCS / 8 (250 at 2,000).
- Headroom: once the process holds 90% of MAX_LIVE_DOCS (1,800), a new document opens only for a key holding fewer than
  8 documents, so light users can always open their files.
- Missing paths: readers keep 4 per key (D-104); writers get 16 per key.
- Refusals keep D-104's codes and reasons.
- Active share links: at most 100 unexpired, unrevoked links per account; minting a 101st gets 429
  `{"error":"Too many active share links. Revoke some first."}`.
- Env: YJS_DOC_FAIR_SHARE_DIV (8), YJS_DOC_HEADROOM_PCT (90), YJS_DOC_LIGHT_USER_DOCS (8), YJS_WRITER_MISSING_DOCS (16),
  SHARE_LINK_MAX_ACTIVE (100).

## D-117: Frames in flight are counted at 8x their size in the ledger (G3)
Parse, scan, reduce and estimate hold about 7x a frame's text (51 MB per 7 MB frame; that is a whole state sent with
a keystroke, other frames hold more, which D-215 counts). Decision: (1) a frame in flight
holds a memory-ledger charge of 8x its bytes from receipt until its processing ends; (2) the default process in-flight
cap becomes `min(configured, memory_budget / 8)` (amended by D-126); (3) the scan builds its per-struct records once,
not twice. Env: YJS_INFLIGHT_LEDGER_WEIGHT (8).

## D-118: Client IP from the peer address; the reader gate is decoupled from process debt (G4, G5)
- G4: with no proxy header, the client IP is the TCP peer address, so readers without X-Real-IP are not all keyed
  "unknown".
- G5 (amends D-115.2): new reader connects are refused only when the reader pool is empty (or the per-IP bucket), never
  because the writers' process bucket is in debt: writers control that bucket, so the coupling let about 3 accounts lock
  every new viewer out.

## D-119: PERF-1's remaining failures: shed expensive senders first, floor the process bucket, measure from a quiet client
1. The honest-burst refusal was a harness artifact (the first test installed the 50k-edit base as one 700 KB frame).
   The `baseFrames` install (1,000 edits a frame, then the select-all delete) is ratified: the web client sends its
   whole state debounced 50 ms, so one 50k-fragment frame is an offline session, not a must-accept frame.
2. Process shedding sheds expensive senders first. When the process bucket is in debt, the identity shed is the
   heaviest (by shed key and own apply time) among keys that sent an expensive frame in the spend window (predicted
   above `large_frame_ms`, or a gate-only frame over 25 ms); keys that sent only cheap frames are shed only when no
   expensive sender exists. The process bucket is floored at -capacity, so deep debt clears within about capacity x 2 /
   refill (about 6 s at cores 2), inside the 10 s spend window. (Rejected: exempting spend under the identity's own
   refill.) D-093.4 holds.
3. The latency harness runs the attack and flood clients in a separate process, so the typists' round trip is not
   measured on a busy event loop. The bound stays p99 400 ms at 4x. Timing rows run once, in the final release run, on
   a quiet machine.
4. Kept: spend counts `session_ms` (rest only), and `yjs_frame=debug` / `yjs_budget=debug` diagnostics.
Approved as is. Known limit for the docs: a single offline-merge frame of tens of thousands of fragments can still be
refused and reset the document (see D-120).
D-119 note: the -capacity floor does not apply when process_capacity_ms is 0. Tests use 0 to mean "every charge sheds";
a floor of -0 would make debt impossible. The floor applies whenever the capacity is positive (always, in production).

## D-120: The web client stops after repeated cost refusals of a large local change and offers the tab's text (W-1)
Production at the time ran Node without Phase C, so it had no cost refusal at all: a huge offline merge was applied
there, slowly. On Rust, a refused offline merge looped (refuse, close 1013, backoff, reconnect, re-send) and the offline
text was lost on reload: a regression for that edge case. Decision (leaf W-1, apps/web only): a 1013 close while the
connection has an unacknowledged local send of at least 256 KiB counts as a cost refusal; after 3 consecutive ones the
client stops reconnecting and shows the existing "Download your version" notice with the tab's text and "This change
was too large to merge live. Download your version to keep it, then reload to see the shared document." Unlike 1009,
HTTP autosave does not resume (a whole-file save could overwrite collaborators' newer edits). Other 1013 closes keep
today's backoff. D-133 narrows which 1013 closes count.

## D-121: Cloud review of deltas 4-6 (release builds): four Critical, two Important
1. H1 (Critical): only Text and Binary messages mark a socket's partial bytes delivered; Ping/Pong/Close never do, so
   control frames between fragments cannot reset the count, release draws or clear the stall window.
2. H2 (Critical): (a) an unfinished message lives at most 120 s from its first byte, paused or not
   (YJS_PARTIAL_MAX_MS); (b) when a draw cannot be satisfied, the holder with the most drawn bytes in that budget whose
   unfinished message is at least 2 s old is evicted (connection dropped) and the draw retried; only if no holder is
   evictable does the requester wait, and its waiting counts toward its own 120 s; (c) the per-IP partial budget
   becomes 16 MiB (process / 16). An honest frame of 8 MiB then needs about 70 KB/s.
3. H3 (Critical, G1 by churn): a document is charged to the key that created it until it unloads (not only while
   attached); at a cap (key, fair share, headroom or process), clean documents with no attached socket are unloaded
   first, least recently used, instead of refusing; an unedited missing-path document unloads as soon as its last
   socket leaves. The writer missing-path count follows the same charging.
4. H4 (Critical, F4): replaces D-103. The connect sync goes out as a shared payload: a per-socket head (the JSON fields
   before `data`), the document's cached `data` as a shared `Arc<str>` sliced zero-copy into fragments by the sink, and
   a static tail: `Out::Sync { head, shared, tail }`. The shared part is counted once in the document's estimate; per
   socket only the head, tail and one in-flight fragment are queued.
5. H5 (Important): X-Real-IP is trusted only when the TCP peer is in `TRUSTED_PROXIES` (comma list of IPs or CIDRs;
   default `127.0.0.1,::1`); otherwise the client IP is the peer address. Every caller passes the peer (HTTP rate
   limits, reader bucket, socket caps, partial budgets).
6. H6 (Important): the per-project socket cap (1,000) counts only link identities (`links:...`, `read:link:...`);
   owners and collaborators are exempt (each bounded by the 64-per-identity cap).

## D-122: The shared-process kill row pins large_frame_ms
The apply-process test "a tab on another document keeps editing through the kill" tests the shared-process kill: with
`YJS_APPLY_WORKERS=1` both documents share one apply process, the attack frame's kill replaces it, and the other tab
keeps editing. Under D-093.2 the attack frame moves its document to a LARGE process, so the watched process is never
killed and the row times out. Decision: that row's server pins `large_frame_ms` far above the attack frame's prediction
(`YJS_TEST_LIMITS`), so it keeps testing the shared-process path. This is test setup, not a loosened bound. The
LARGE-process kill path gets its own row.

## D-123: Amends D-114: keep the system allocator; trim glibc on Linux after large releases
RSS-after-spike row (release, macOS; 20 documents of about 27k structs, sockets closed, 15 s): system allocator idle
12.0 / peak 173.7 / after 167.4 MB; mimalloc idle 13.1 / peak 309.5 / after 309.0 MB. On this workload mimalloc raised
the peak 78% and returned nothing while idle. Higher peaks are the bigger risk on an 8 GB VPS. Decision: revert
mimalloc. On Linux only, a background task checks the memory ledger every 10 s and calls `malloc_trim(0)` when the
ledger total has fallen at least 64 MiB below its peak since the last trim (rate-limited; no per-frame calls). The
cut-over environment sets `MALLOC_ARENA_MAX=2`. Checks: a Linux-only unit test (free about 200 MB of small blocks,
trim, RSS drops at least 100 MB); the RSS parity row waits until the documents have unloaded and runs on Linux only;
the VPS rehearsal measures RSS after a spike on the real host.

## D-124: The scan caps have a floor of 65,536
D-108.3's caps (2 x hard_structs, 2 x max_new_ranges) pre-empted the ceiling check when the configured ceiling is tiny
(a test with hard_structs=0 saw a TooCostly strike instead of D-074's reset without a strike). The scan cap only bounds
scan memory, so it is `max(2 x limit, 65,536)`: at most about 5 MB of scan records, and a small configured ceiling is
still enforced by the ceiling check. Production's default hard_structs (about 1M) is unaffected.

## D-125: The in-flight acceptance row models 32 independent clients
The final run's in-flight row (1 of 32 saved) was not a ledger refusal: (1) all 32 sockets came from one IP, so the
per-IP partial budget (16 MiB) let only about 2 of the roughly 7 MB frames arrive at once and the rest were evicted;
(2) the row's 165,000-struct frame exceeds max_new_structs (150,000) and is refused on its own. Decision: the row sends
each socket with its own X-Real-IP (loopback is a trusted proxy by default) and frames within max_new_structs (about
6.4 MB); it asserts that each frame's content was applied and that no `saved` ever carries a refused frame's seq. Its
bounds (all saved; peak RSS within the bound) are unchanged. Known limit (cut-over doc): behind one IP, concurrent
unfinished uploads share 16 MiB, so two or three users of one NAT sending multi-MB whole-state frames at once wait or
are evicted; `YJS_PARTIAL_IP_BYTES` tunes it.

## D-126: The process in-flight cap is budget / (2 x weight)
With the 32-client row (150k-struct frames of 6.2 MB, default 1536 MiB budget) all 32 frames were applied and saved with
no refusal, but RSS peaked at 1744 MB against the bound of 1548 MB: the cap of budget / 8 lets frames charged 8x fill
the whole budget by themselves, and in-flight charges never refuse growth (D-089). Decision: the default process
in-flight cap becomes min(configured, memory_budget / (2 x YJS_INFLIGHT_LEDGER_WEIGHT)), 96 MiB at the defaults, so
in-flight processing holds about half the budget and backpressure serializes the rest (honest frames wait; none is
refused). Amends D-117.2.

## D-127: Vendor tungstenite 0.29.0 with a read-buffer shrink after large frames
Measured (release, macOS): a writer socket that received one roughly 8 MiB frame keeps about 9-10 MiB of live memory
after the update is saved and the socket is idle (10 sockets: +89.9 MiB against a small-frame control; 40 sockets: +390
MiB). Cause: `FrameCodec::read_frame` reserves the frame length in `in_buffer`, then `split_to(len)`; once the message
is dropped, `in_buffer` holds the only reference and later reserves reuse the whole allocation, so it lives until the
socket closes, counted by no budget. Our code cannot reach the private buffer. Decision: vendor tungstenite 0.29.0
under `[patch.crates-io]` in `rust-server/vendor/tungstenite` (with its licences, as D-047 did for yrs). Patch: in
`read_frame`, after `split_to(len)`, when `in_buffer.capacity()` exceeds max(in_buf_max_read, 64 KiB), replace it with
a fresh `BytesMut::with_capacity(in_buf_max_read)` holding the leftover bytes (at most about 16 KiB copied), so the
large allocation is freed when the delivered message drops. Rejected: charging each socket its largest message in the
ledger, rebuilding the stream when idle, recycling sockets. Upstreaming the patch is the owner's call.
D-127 note: the check reads the buffer's capacity before `split_to` (after it, only the tail's room shows). The
vendored tungstenite is a non-default workspace member so `cargo test -p tungstenite` works through cargo.sh, and its
two deprecated `usize::max_value` uses became `usize::MAX` for clippy. Measured after the patch: idle live heap per
socket after one roughly 8 MB frame is 115 KB below the small-frame control (was +9.4 MB).

## D-128: The owner's decisions on the final run's three open bounds
1. Sustained-attack latency ships as a documented known limit. At a 4x emulated slowdown (macOS) under a sustained
   multi-identity attack, honest typists stay connected (no 1013) with p99 587 ms (cores 2) and 977 ms (cores 4), p50
   37-45 ms, back to about 40 ms after the attack; the 400 ms target is not met. Production Node has no such
   protection. Follow-ups after cut-over: per-identity fair queueing in apply slots and the actor mailbox, earlier
   shedding at higher core counts, and a re-measurement on the real 2-core VPS.
2. The in-flight row's RSS bound is D-092's approved bound, idle + budget x 1.6 (the documents' real memory exceeds the
   ledger's per-struct estimate by about 25% on macOS). Re-measure bytes_per_struct with allocator slack on Linux after
   cut-over.
3. The H1 partial-frame row's RSS bound is 128 MB, measured (live heap within the budgets at about 1.3x the partial
   sum; the rest is macOS allocator retention after the eviction burst).
4. The VPS checks are approved as recommended: TRUSTED_PROXIES set to the address the container sees from the reverse
   proxy, with the port unreachable from outside, and an RSS-after-spike reading.

## D-129: Apply processes trim too, and inherit MALLOC_ARENA_MAX
VPS rehearsal on 27c3ba6 (Linux, production defaults; 20 documents x 27k structs, sockets closed, past the 60 s GC): the
main process fell back to 19.6 MB (D-123's trim works), but each of the two `--collab-worker` processes kept 59.5 MB RSS
(RssAnon 54.7 MB), flat. Causes: `memtrim::spawn` runs only in the main process, and the pool's `env_clear()` drops
MALLOC_ARENA_MAX for workers. Decision: (1) first establish whether the workers' mirrors are actually freed after their
documents unload; a mirror still live after unload is a bug and is fixed first; (2) on Linux, a worker calls
`malloc_trim(0)` after dropping mirrors, rate-limited by the same rule (64 MiB released since the last trim, or at most
once per second); (3) the worker spawn passes MALLOC_ARENA_MAX (and only that) through `env_clear`.

## D-130: Cloud review of delta 7: eviction picks attacker IPs first; IPv6 keyed by /64; doc fixes
No Criticals; the tungstenite patch reviewed correct.
1. Eviction victims (Important): when a partial draw must evict (D-121.2b), the victim is chosen among holders at least
   2 s old: first the client IP holding the most drawn bytes in the full budget, then, within that IP, the holder with
   the lowest progress rate. A steadily progressing whole-state frame from an IP holding a small share is no longer the
   first victim.
2. IPv6 keys: every per-IP key (HTTP rate limits, the reader bucket, socket caps, partial budgets) uses an IPv6
   address's /64 prefix (partial budgets later use /56, D-134); IPv4 is unchanged. IPv4-mapped IPv6 is keyed as IPv4.
3. Docs: the cut-over doc's TRUSTED_PROXIES line was wrong: under the compose port publish the container sees the
   Docker bridge gateway (production: 172.18.0.1, measured), not loopback; set TRUSTED_PROXIES to it, keep the port
   published on 127.0.0.1 only, and optionally pin the compose network's subnet so the gateway stays stable. Same for
   ws-limits.md. The vendor README lists both changed files. The pre-fix eviction behaviour goes into the known limits
   for the release that ships before this fix.

## D-131: Timed rows are made reliable on shared CI runners, never widened
Three wall-clock rows failed once each on GitHub's shared runners and passed elsewhere: a history diff test (416 ms vs
300; 12 timed tests ran in parallel); attack.test.ts exactRangeMerges in debug (the seed was refused 1013 by the CPU
budget); budget.test.ts "an identity in debt is not served ... recovers as the bucket refills" (6 vs 5, a refill-edge
count). Decision: bounds stay; measurement gets robust.
1. Timed Rust tests in a group run under one process-wide mutex and assert the minimum of 3 runs.
2. Parity setup (seeding a document) is not what a row measures: the seed retries a 1013 slow-down with the
   refill-based backoff a real client uses. The measured attack frame's assertions are unchanged.
3. Counts that depend on bucket refill are compared with the value computed from the elapsed time the test itself
   measured, not a fixed constant.
D-131.3 amended: budget.test.ts's row has no fixed 5: it asserts `watcher.count("update") == relayed`, both measured; on
a slow runner the identity refills out of its shallow debt before an early socket's near-limit frame arrives, so it is
served. Instead of inferring per-frame costs, the row's own test limits lengthen the in-debt window
(identity_refill_ms 10, was 100), so a debt of tens of ms takes seconds to clear, far beyond runner jitter; the
recovery half polls until the identity is served again, within a timeout derived from the refill. The equality
assertion stays exact.

## D-132: IPv4-mapped IPv6 sharing the IPv4 bucket is an intentional Node/Rust difference
Production runs Rust since the cut-over on 27c3ba6. CI on the redeploy candidate (2b27965) failed one Rust parity row,
"IPv6 clients share a bucket per /64 > leaves IPv4, IPv4-mapped IPv6 and anything else unchanged" (429 vs 401): since
D-130.2 a mapped address (::ffff:a.b.c.d) is keyed as a.b.c.d. Decision: keep D-130.2 (a mapped address is the same
IPv4 client; separate buckets would let one client double its limits). It is an intentional difference from Node, which
keeps them apart. The row asserts Node's behaviour on Node and the shared bucket on Rust; the parity inventory records
the difference.

## D-133 to D-135: Cloud review of delta 8 (2b27965)
Three Importants and a minor, decided 2026-12-18. Production runs Rust 27c3ba6. No Criticals; D-129, D-131, presence,
the budget index, pool and mirrors reviewed fine.

## D-133: The client counts only refusals of its own frame (W-1 fix; priority)
W-1 counted any 1013 while a large local send was unacknowledged; on a large document every v2 keystroke frame is at
least 256 KiB, so other people's actions (a co-holder's "Too many costly changes; slow down", another writer's reset,
"Server busy") could stop an honest tab for good. Server: when a refused frame triggers a document reset, the sender is
closed 1013 with a distinct reason, `TOO_COSTLY_RESET` = "Update too costly to apply; document reset", and every other
socket keeps "Document reset; reconnect". Client (apps/web): W-1 counts a 1013 only when its reason is "Update too
costly to apply; reconnect" or the new sender-reset reason, with the unacknowledged large send as today. Intentional
Node/Rust difference (Node sends the sender the plain reset reason); parity rows that assert the attacker's close reason
accept the Rust reason on Rust.

## D-134: Eviction never takes a steadily progressing holder while a stalled one exists; partial budgets keyed by /56
D-130 still let a stalled attacker set evict an honest upload when each attacker IP held less than one honest upload
(64 IPs x 4 MiB - 1 stalled; an honest 8 MiB at 1 MiB/s dropped at 6 s). Decision: (1) a holder's recent progress rate
(bytes in the last 2 s window) at or above PROGRESS_FLOOR (32 KiB/s; env `YJS_PARTIAL_PROGRESS_FLOOR_BYTES_PER_S`) makes
it protected; victims come from unprotected holders first (by D-130's order), and only if none exists from protected
holders; (2) the partial budget's per-IP key uses an IPv6 /56 (one residential allocation) instead of /64; rate limits,
the reader bucket and socket caps stay at /64 (D-130.2).

## D-135: The history queue is bounded by bytes and restores coalesce; mint count and insert are atomic
(1) HistoryQueue: besides 64 jobs, the queued jobs' text bytes are bounded per document (`HISTORY_QUEUE_MAX_BYTES`,
default 64 MiB; env `YJS_HISTORY_QUEUE_MAX_BYTES`); when either bound is hit, a Save merges as today and a Restore
coalesces with the last queued Restore (keeping the earliest "before" and the latest "after"); anything merged away is
logged at WARN with the document and counts. (2) Share-link minting counts active links and inserts in one SQLite
transaction (BEGIN IMMEDIATE), so concurrent mints cannot exceed 100.

# Live collaboration after the cut-over (D-200 on)

## D-200: How the collaboration stages are delivered
The Rust live-collaboration stack (`rust-server/src/ws/**`, `apps/web/src/lib/collaboration/**` and the editor UI that
shows collaboration state) moves forward in four stages, each one squash commit on top of `feat/rust-server`: A
(notices in the client and the recovery-file notice), B (small WebSocket fixes), C (protocol v3: binary frames,
incremental sends, state-vector sync) and D (the remaining WebSocket items, re-measured on v3). The Node server stays
frozen; every intentional Node/Rust difference is target-aware in the parity suite and listed in
the parity inventory.

## D-201: The web client tells the user what happened to a collaboration
A module-level notice store in the web client (`collaboration/notices.ts`, re-exported by `yjs-setup.ts`) records what
the old code dropped silently: a tab released to the background whose offline restore replaced newer text; a tab
stopped by 1008 (with the server's reason, so the next protocol bump tells old tabs to reload), by 1009, or by the third
cost refusal (W-1's gap: a tab detached at that point is now offered its text); a writer whose share link became
read-only while it had unsaved edits (its reconnect diff is no longer sent, which is what a downgraded writer was
closed 1009 for); a failed save (1011, cleared by the next `saved`); a background tab still offline with unsaved edits;
and a recovery file the server kept for this file (D-202). An attached tab keeps its existing callbacks; the store adds
the rest. Notices of the open file show in the editor's notice bar, others in a stack naming the file. Notices holding
the tab's text offer "Download your version" and keep the unload prompt up until downloaded or dismissed. The unload
prompt is installed only while a collaboration lives or such a notice exists, flushes pending sends first and sets a
non-empty `returnValue`. A reopened file reconnects at once and replays the last presence list. Logout asks first when
anything is unsaved, and discards collaborations only after the logout request succeeds.

## D-202: An in-app notice of a server recovery file (Rust only)
The startup scan of `DATA_DIR/recovery/` builds an in-memory index (`ws/recovery.rs`). A sync to an account writer
(owner or collaborator by account, never a share link or a reader) carries `"recovery":[<unix ms>, ...]` (newest first,
at most 8) when the file has recovery copies; otherwise the sync is unchanged. The client frame
`{"type":"recovery","op":"get"|"discard","at":N}` (account writers only, one in flight per socket) is answered with
the copy's text (at most 4 MiB, else `"error":"tooLarge"`) or, for a discard, by deleting the copy and its sidecar
(`"gone":true`). File IO runs off the document's thread; replies go through the send-buffer rule. Deleting a project
drops its entries.

## D-203: Saves retry after a failure; no-op seqs are not kept; the `applied` acknowledgement
(1) A failed save (sockets closed 1011, the document stays dirty) arms a retry after `min(60 s, 2 s × 2^(n-1))`
(n consecutive failures, reset by a successful save), and a writer's frame that changes nothing on a dirty document
with no save armed arms one; before, a 1011 left the document dirty until the next edit or its GC. (2) A no-op update
on a clean document is acknowledged at once and adds no applied-seq entry, so fresh sessions no longer grow that
table. (3) A writer's sync carries `"ackApplied":true` (Rust only), and the server answers a writer's update frame
with a `seq` by `{"type":"applied","seq":n}` (coalesced like `saved`) unless `saved` went out at once. (4) The web
client keeps a released tab until the server's `saved` (it used to end it once the send left the browser's buffer,
which a half-open socket or a failed save made a loss), and with `ackApplied` its unload prompt counts edits the
server has not applied, instead of guessing from the socket's buffer.

## D-204: Restore relays are marked; one History group per session's restores
The relay of a restore is `{"type":"update","data":[..],"restore":true,"replaced":<bool>}` (Rust only), so a
co-writer's tab can say "Another writer's offline changes replaced this file's text" when `replaced` is true. A
session's replacing restores on one document within 5 minutes share one History group (the group ids live on the
server's collaboration registry, so a document reset does not split them); `history::record_edit_in_group` records
with a given group and leaves every other caller unchanged.

## D-205: Per-link anonymous session keys; separate refusal reasons
An anonymous socket's session key is scoped by the share link that gave it its permission, `anon:<linkId>:<sid>`
(Node: one `anon:<sid>` namespace). Client-id ownership (`owner_sid = sid:<sid>`, D-050) stays global across users and
links, so anyone who learns a tab's session id could claim its client ids or evict its claims; the per-link key only
scopes which saved seqs the id reads. The sid travels only in that tab's WS URL (low risk). Three new 1008
reasons replace reuses: "Update adds changes from too many clients" (the client cap, was "Update could not be read"),
"This tab used too many client ids; reload the page" (an update under a client id this session claimed and the claim
cap evicted, was "Update contains another tab's changes"), and "Update exceeds a structural limit" (scan limits such as
clock + length past 2^31, Skip structs, GC length caps, unordered or overlapping delete ranges, were "Update could not
be read"). Truly unreadable bytes keep "Update could not be read".

## D-206: Deleted files stay deleted
Deleting a file or folder records a tombstone for its canonical path (30 days, at most 10,000, persisted best-effort
in `DATA_DIR/.ws-deleted.jsonl`, compacted at start-up; deleting the project drops them). A socket that would open or
join a document whose file is not on disk at a tombstoned path (or under a tombstoned folder) is closed 1008 "This
file was deleted", so a tab that was offline at the delete no longer brings the file back with its restore; the web
client shows the reason and offers the tab's unsaved text (D-201). A file that exists on disk is never refused.
A deleted project stays deleted too: a save that finds no project row, once it holds the project lock, writes nothing and
closes the document with the same reason (2026-12-25). A socket authorized just before the delete can open it after.

## D-225: The tombstone file stays bounded whatever calls it
A (project, path) recorded again within `REFRESH_MS` (1 hour) is not appended again (its in-memory time is refreshed);
appends are counted in bytes and past `COMPACT_BYTES` (8 MiB) the file is rewritten from the in-memory map (temp file,
fsync, rename); `load` reads line by line, at most `LOAD_MAX_BYTES` (64 MiB, one WARN past it), then rewrites compacted.
At most `MAX_PER_PROJECT` (1,000) tombstones per project (that project's oldest dropped); at the global 10,000 the
evicted entry is the oldest of the project holding the most, so one project's moves or deletes cannot evict another
project's tombstones. Why: PR #28 review: the move route records on every call, and 301,969 moves of one long path grew
the file to 1.1 GiB and the restart to 1,112 MiB. `live-text.test.ts` (Rust only) moves a file back and forth for 60 s
and checks the file stays under `COMPACT_BYTES` and a restart stays within idle + 64 MiB. D-205.1's text above is
corrected: client-id ownership is global across users and links.

## D-400: Versioned schema migrations (Rust only)
Decision: `rust-server/src/db/schema.rs` keeps `pub fn migrate(conn: &Connection) -> rusqlite::Result<()>` as the
entry point (its callers do not change) and runs an ordered list of numbered migrations:
```rust
pub struct Migration { pub version: u32, pub name: &'static str, pub up: fn(&Connection) -> rusqlite::Result<()> }
pub const MIGRATIONS: &[Migration] = &[Migration { version: 1, name: "baseline", up: baseline }, /* 2, 3, ... */];
pub fn latest() -> u32;                                           // the last entry's version
pub fn current_version(conn: &Connection) -> rusqlite::Result<u32>; // 0 if the table is missing or empty
pub fn run(conn: &Connection, migrations: &[Migration]) -> rusqlite::Result<()>; // migrate() = run(conn, MIGRATIONS)
```
1. The table: `CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, name TEXT NOT NULL,
   applied_at TEXT NOT NULL DEFAULT (datetime('now')))`, one row per applied migration. The current version is
   `COALESCE(MAX(version), 0)`.
2. `run` applies each migration in its own `BEGIN IMMEDIATE` transaction: create `schema_version` if missing, read
   the current version inside the transaction, skip the migration if it is already applied, else run `up` and
   insert its row, then commit. On an error the transaction rolls back (nothing of that migration stays), the
   error is logged with the version and name (whichever step failed: the migration, its row, or the commit), and
   `run` returns it: the server does not start. Versions must be 1, 2, 3, ... in order (checked by a unit test, not
   at run time). A recorded version whose name differs from this binary's migration of the same version also stops
   start-up with an error naming both: two branches shipped different migrations under one number (review of
   PR #22).
3. Because the version is read under the write lock, two processes starting at once serialise (the second waits
   on `busy_timeout`, then finds the work done). This replaces Node's check-then-ALTER race (followups §2b).
4. A database whose version is above `latest()` (a newer Rust ran on it) is accepted with a WARN log: every
   migration is additive (D-401), so older code still works on a newer schema. This keeps rollback between Rust
   builds possible.
5. Migration 1, `baseline`, is the pre-D-400 body of `migrate` unchanged: the `CREATE ... IF NOT EXISTS` batch,
   the `add_column_if_missing` calls and the template-slug index. It must stay idempotent, because it is what runs
   on every database without a version row: fresh, created by Node at any release, or by Rust before D-400.
   Never edit a migration once it is on `feat/rust-server`; changes go in a new one.
Why: audit Phase 5 and followups §2b ask for one schema source with ordered, recorded migrations on the Rust
side; later stages (access control, GitHub sync state, quotas) add tables. A table rather than
`PRAGMA user_version` because it is visible and records when and what ran; Node ignores both.
Applies to: Stage A (leaf A1) and every later migration.

## D-401: Every migration keeps Node working (Node is the emergency rollback)
> Node was retired in cut-over step 7 (D-229): it is no longer the rollback; relaxing this rule is the owner's call.

Decision: Node runs its own idempotent init on whatever database it finds and knows nothing of `schema_version`.
So every migration from version 2 on:
1. only adds: `CREATE TABLE`, `CREATE INDEX` (on new tables or new columns only, and never UNIQUE on one of Node's
   tables: a new column with a constant default would make Node's second insert fail), `ALTER TABLE ... ADD COLUMN`.
   Never DROP, RENAME, change a type, or rebuild a table.
2. A column added to one of Node's seven tables is nullable or has a constant DEFAULT; never NOT NULL without a
   default, never a CHECK, REFERENCES or UNIQUE that a Node write could violate; no triggers. Prefer a new table
   to a new column on a Node table: `templates/schema.test.ts` pins Node's exact columns, and a new column makes
   that row target-aware.
2b. A new table that references one of Node's seven tables (`users`, `projects`, `project_files`, `share_links`,
   `collaborators`, `edit_history`, `edit_history_files`) declares `ON DELETE CASCADE`, or `ON DELETE SET NULL` on a
   nullable column. Node runs with `foreign_keys = ON` and deletes projects and accounts (guest claim and cleanup)
   without knowing the new table; any other reference would make those deletes fail after a rollback (review of
   PR #22).
3. Rust treats what Node may have written in between as valid: new columns may be NULL or default on rows Node
   inserted, and rows of new tables may be missing or stale for objects Node created or changed. Key such rows
   to a value Node keeps up to date (for GitHub state, `projects.github_last_sync_sha`) so staleness is
   detectable, and fall back to the Node-era behaviour when it is.
4. A backfill runs inside its migration and must be safe to have skipped (see 3).
5. Each migration gets unit tests (from a fresh database and from the previous version), and
   `tests/parity/test/compat/cross-server.test.ts` keeps running Node on the database Rust migrated, including Node
   deleting a project and an account (a guest claim) that Rust wrote rows for.
Why: the owner keeps Node as the rollback until they retire it; a migration that breaks Node's inserts or
start-up would turn a rollback into an outage.
Applies to: every migration after `baseline`.

# Fixes after the cut-over (delta-9 review, D-207 on)

## D-207: Size and memory refusals get their own reason
The HARD ceiling and the memory budget refused frames through the same path as cost refusals, so the sender got
"Update too costly to apply; reconnect" or "…; document reset", which the web client's W-1 counts. Under memory
pressure caused by other documents, an honest tab on the largest document stopped for good after three keystroke
frames. Now the sender of a HARD or memory refusal is closed 1013 "Document too large; reconnect" whether or not the
document is reset; every other socket of a reset still gets "Document reset; reconnect". W-1 does not count it, so the
tab keeps the normal backoff. Cost refusals keep their reasons (D-133).

## D-208: Among protected partial-frame holders, the slowest goes first
D-134 protected holders progressing at 32 KiB/s or more, but when every holder was protected D-130's order applied
again and the IP holding the most bytes went first: 64 attacker IPs trickling 40 KiB/s each evicted a steady 1 MiB/s
honest upload. Now unprotected holders go first in D-130's order, and among protected holders the lowest recent
progress rate (over D-134's 2 s window) goes first; ties fall back to D-130's order. Residual: attackers that each
trickle faster than an honest upload can still evict it, which costs them (IPs × the honest rate) of real bandwidth.

## D-209: A process-wide history byte budget, counted in the memory ledger
D-135 bounded each document's history queue (64 MiB) but not the process. `YJS_HISTORY_PROCESS_MAX_BYTES` (default
128 MiB) bounds the text queued in all history queues together through one shared counter, which the memory ledger
counts (seen by relief and the budget check, never by a document's growth refusal). A job that does not fit merges
like a D-135 overflow (a Save into the last queued Save, a Restore into the last queued Restore) or, with nothing to
merge into, is dropped with one WARN (the file is still saved; only that History entry is lost). A merge may still
grow the total by the merged job's growth (the bound is soft for merges); every byte leaves the counter when its job
is recorded, merged away, dropped, or its document's queue goes.

## D-210: Test determinism after the cut-over
`attack.test.ts` re-seeds exactRangeMerges in a fresh document and session when a seed is refused under load, instead
of resending into a document whose ownership or strike state refuses it. `rf2_links_identity_cooldown_is_per_link`
runs with budget capacities that measured frame time cannot exhaust, so only the strike and cooldown logic it pins
decides (on a loaded runner the link's budget refused first). The budget refill row of `budget.test.ts`: see its
entry below when present.

# File handling (D-300 on)

## D-211: Protocol v3 on the Rust server, with v2, for one release
The Rust server accepts `?v=2` (the JSON protocol, byte-identical for v2 sockets) and `?v=3` (the binary protocol of
PR #14, "Wire format v3" in `docs/reconnect-duplication-2026-12-04.md`) for one release; any other `v` is 1008
OUT_OF_DATE. The web client speaks v3 only; removing v2 later is the owner's call. The v3 sync header is
`lineage, full, diskHash?, savedSeq?, missing?, readOnly?, ackApplied?, recovery?` (the last two exactly as the v2 head
for the same socket); a relay header is `{}` or `{"restore":true,"replaced":<bool>}` where D-204 sends its restore
JSON. The server may answer a resume request with `full:true` for any reason, including a diff over
`DIFF_SYNC_MAX_BYTES` (32 KiB since D-226); diffs are private, uncached and charged inside the connect-sync charge. v3 update
frames are charged their own full time (`YJS_V2_CHARGE` governs v2 only). A v3 writer's frame is applied or the socket
is closed 1008 MALFORMED; v2 keeps its silent ignores.

## D-212: The web client's v3 half is PR #14's, rebased onto today's client
The web client's `wire`, `registry` and `text` modules and its `yjs-setup.ts` changes from PR #14 (binary frames,
incremental sends, the queue invariant around the sync handler, state-vector resume with close 4002) are ported onto
the current client, keeping what was added since: W-1 with D-133's reasons, the editor binding seams, the notice store
(D-201), recovery frames (D-202), drain-until-saved and `applied` (D-203), restore flags (D-204) and the files
session's ownership checks. `saved`, `applied`, `restored`, `presence`, `awareness` and `recovery` stay JSON text
frames, and the `restore`/`replaced` flags of a relay come from the v3 relay header.

## D-213: Tests that drive the web client run against Rust only
Once the shared web client speaks only v3 and the frozen Node server only v2 (it closes v3 with 1008 OUT_OF_DATE, which
is what a rollback does to open tabs), the client-driven rows cannot run against Node. The `tests/parity` files that
use the web client become Rust-only, and the web-client rows of Node's `ws-reconnect.test.ts` are skipped with this
decision as the reason (test seams only; Node's source is untouched). Node's v2 behaviour stays pinned by the
raw-protocol parity files (connect, protocol, sessions, save, live-text) on both targets, which keep their v2 clients.
Why: the Stage C plan's Q15, and PR #20 showed CI runs the Node suite against the shared client.

## D-226: A v3 resume diff is private only when it fits the per-socket charge (PR #30 review)
Amends D-211.3. `wire::DIFF_SYNC_MAX_BYTES` is 32 KiB (was 256 KiB): a first sync with a matching lineage and a readable
`sv` gets a private diff only when the diff is at most 32 KiB, which is inside the 48 KiB per-socket ledger charge
(D-102); otherwise the socket gets the shared cached full sync (`full:true`). A private diff goes out through the same
fragmented binary path as the shared sync, so the writer holds at most one 32 KiB fragment. Parity (Rust-only):
`v3.test.ts` pins `sv=AA` with the document's lineage on a document over 32 KiB as `full:true`; `resources-sync.test.ts`
holds 50 never-reading v3 sockets with `sv=AA` on a 250k-character document to the same RSS bound as the no-`sv` row.
Why: `?v=3&lineage=<from any sync header>&sv=AA` made the diff the whole document (up to 256 KiB) as a private copy per
socket, invisible to the ledger: 960 never-reading sockets on a 250k-character document grew RSS by 287 MiB against
57 MiB without `sv`.

## D-300 to D-303, D-315: Outside writes reach the live document (Stage A of the file-handling work)
Reconnect follow-up 3 and audit C7, decided 2026-12-18. Before this, put_file, create_file and the GitHub pull and
auto-pull wrote only the disk; an open document (held 60 s, or by any tab) kept the old text, and its next save wrote it
back.

## D-300: One entry point, `Collab::reload_locked`
`Collab::reload_locked(&guard, project_id, path)` (path = a file, a folder, or the whole project) sends the new
`DocCmd::Reload` to every open document there and waits for each answer. The caller holds the project guard and has
finished writing. The actor (ws/doc/reload.rs) re-reads its file:
- Missing: the document is discarded as a delete discards it (1008 "This file was deleted"), unless it was opened on a
  missing path and never edited.
- Present: the differing middle (common prefix and suffix in chars, offsets in UTF-16 units) is replaced in one
  transaction on main and sent to every socket as an incremental update. The lineage does not change, so open tabs
  apply it as a remote edit. The known deletes and the mirror follow, the line-ending style becomes the disk's, and the
  document is clean against the disk: a save still waiting for the guard is cancelled, the save timer is cleared, the
  disk hash, the previous content and the epoch are updated, and every socket gets `saved` as after a completed save.

## D-301: Flush, write, reload under one guard
put_file, create_file (files), the GitHub pull and auto-pull hold the project guard as an `Arc`. They call
`flush_locked` for the path first, so unsaved edits reach the disk and history through the normal save. Then they write,
then call `reload_locked`. put_file's history "old" is the disk copy read after the flush. The pulls reload even when the
import failed half-way, then return its error. A client edit that lands between the flush and the reload is replaced:
the outside write wins.

## D-302: The web client does not save over HTTP while a collaboration may write the file
`collaborationOwnsFile(state)` (yjs-setup.ts) is true from a collaboration's creation until it stops for good (1008 or
1009) or is destroyed. A tab stopped by cost refusals still owns its file. EditorLayout's three HTTP save sites (the
debounced autosave, flushSave and the push's pre-save) use it instead of `collaborationSaves`. With D-300, a pre-sync PUT
of text loaded before co-writers' edits would erase those edits live. Typing before the first sync is rebased onto the
server's text at the sync. A `beforeunload` guard warns when the active file's collaboration has not synced and the
editor's text differs from the text it opened with.

## D-303: Parity rows for Rust-only behaviour
New behaviour gets rows that run on Rust and skip on Node (`describe.skipIf(TARGET === "node")`). A changed Rust-only row
is edited in place with a title that states the new behaviour. Rows here: tests/parity/test/ws/outside-writes.test.ts.
The live-text PUT row now asserts that the open document takes the PUT text.

## D-315: Review fixes (cold read)
create_file also flushes the path before writing. A read error in the reload discards the document as a missing file
does, since keeping its text would let a later save write it back. Edits that no completed save recorded (the flush to
reload race, or a save cancelled by the reload) are recorded as one history entry before the reset, as a restore records
its unsaved part. So the outside write wins, and the replaced text stays in History. Known limit: the reload's
transaction does not meet the growth ceilings that client frames meet; a large replacement is compacted by the existing
quiet-moment path.

## D-319: A failed pull rewrites the open documents; only a successful one reloads
Supersedes D-301's rule that the pulls reload "even when the import failed half-way". It was a Critical from the cloud
review of the Stage A pull request. `full_import` deletes the project folder before it writes, so after a failed pull
the reload discarded open documents whose files had not been written back: the tab closed with 1008 "This file was
deleted", and a new tab saw "". On main, the live text survived and the next save wrote it back.

The pulls now reload only when the import succeeded. When it failed, the new `Collab::rewrite_locked(&guard, project,
path)` sends `DocCmd::Rewrite { held, reply }` to every open document. Unless the document was opened on a missing path
and never edited, it marks itself dirty and saves exactly as `Flush` does under the caller's guard, and it answers once
the text is on disk. The error then propagates as before.

So a failed pull never changes what open tabs show, and their files are on disk with that text, unsaved edits included.
Files no tab holds stay as the failed import left them, as on main. Importing into a temporary folder and swapping it
in on success, planned in the GitHub work, covers those.

## D-320: A tab that never syncs saves over HTTP again, conditionally
Amends D-302 (Important, same review). D-302's `owns()` was true from creation, so a tab whose socket never synced kept
its edits only in the browser. Examples: a per-IP cap behind a NAT, "Too many open documents", "Server busy".

1. A collaboration now owns its file before its first sync only for `PRESYNC_OWN_MS` (10 s) after it is set up. Once
   synced, it owns the file across transient drops, as before.
2. Every HTTP save of a text file sends `baseHash`, the hash of the text the tab's HTTP saves build on. That base is the
   text the file was opened with, then each text an HTTP save wrote. The hash is the server's `text_hash`: SHA-1 of the
   UTF-8 bytes, base64url without padding. apps/web/src/lib/textHash.ts uses `crypto.subtle` when it exists and a pure-JS
   SHA-1 otherwise. HTTP saves run one at a time, so each builds on the previous one.
3. put_file compares `baseHash` with the hash of the disk text after the flush, line endings normalised. A mismatch
   answers 409 `{"error":"This file changed since this tab loaded it","code":"stale"}` and writes nothing. An absent or
   non-string `baseHash` keeps the PUT unconditional (Node ignores the field).
4. On "stale", the tab stops HTTP-saving that file until it is opened again. It shows the "too large to merge live"
   notice, reworded, with its "Download your version" button.
5. A debounced save skipped because the collaboration owned the file but had not synced is re-armed, so edits made
   during the grace are saved once it ends.

No edit stays only in the browser for more than about 10 s, and an HTTP save never replaces text it did not start from.
Parity: tests/parity/test/projects/put-base-hash.test.ts. tests/parity/test/ws/outside-writes.test.ts covers the failed
pulls.

## D-321: The HTTP base follows the collaboration's saves; a stale refusal is a lasting notice
Amends D-320. The cloud re-check of the Stage A pull request found two gaps.
- **A false "stale" after a 1009 stop.** The base moved only on open and on an HTTP save. A tab whose collaboration saved
  edits and was then stopped (1009 after a large paste) sent the hash of the text it opened with, and got a 409.
  `collaborationDiskHash(state)` now gives the server's disk hash that the collaboration last learned, from its sync or a
  `saved` ack, and when. The HTTP save sends that hash when it is newer than the tab's own base text
  (`chooseBaseHash` in apps/web/src/lib/httpBase.ts).
- **A refusal of a switched-away file showed nothing.** Opening another file cleared the notice. A refusal now posts a
  collaboration notice of kind "httpStale" into D-201's store (`noteStale`). It names the file and holds the text, and
  later skipped saves of that file update the text. It stays until dismissed, shows whichever file is open, and keeps
  D-201's unload guard on until its text is downloaded.

## D-402: Collaborators can be listed and removed (Rust only)
Decision: two routes in `rust-server/src/routes/share.rs`, both `require_auth` + `forbid_guest`:
1. `GET /api/projects/{projectId}/collaborators` needs Admin or Owner on the project. It answers 200 with an array,
   oldest first (`created_at`, then `id`): `{ "userId", "displayName", "avatarUrl" (string|null), "githubLogin"
   (string|null), "permission", "addedViaShareLink" (link id|null), "createdAt" }`. No email (privacy); the owner
   is not in the list.
2. `DELETE /api/projects/{projectId}/collaborators/{userId}`: the owner may remove anyone; an admin may remove read
   and write collaborators; anyone may remove themselves (leave). Otherwise 403 `{"error":"Forbidden"}`. A user
   who is not a collaborator: 404 `{"error":"Collaborator not found"}`. Success: 200 `{"ok":true}`, after the row
   is deleted, and then `state.collab.revoke_user(projectId, userId)` closes that user's sockets on the project
   (1013 "Access changed; reconnect", D-405); their reconnect re-authorizes.
3. Web: the Share dialog lists "People with access" (name, avatar, permission, "joined through a link" when
   `addedViaShareLink` is set) with a Remove button and a confirm, for admins and the owner.
Why: audit S4 and followups P4: there was no way to take access back except by deleting the project.
Applies to: Stage B leaves B1-B4.

## D-403: Revoking a share link removes the people who joined through it
Decision: `DELETE /api/projects/{projectId}/shares/{shareId}` runs in one IMMEDIATE transaction: deactivate the link
(as today), then `DELETE FROM collaborators WHERE project_id = ?1 AND added_via_share_link = ?2 RETURNING user_id`.
After the commit: `collab.revoke_link` (as today, D-079) and `collab.revoke_user` for each removed user. The answer
stays `{"ok":true}`. A collaborator belongs to the link that granted their current permission: a join through a
second link that raises it also sets `added_via_share_link` to that link (amended by D-407; Node keeps the first
link), so revoking the link that raised someone removes them.
Why: S4: a revoked link left everyone who had joined through it with permanent access. Node keeps them: the
parity row is target-aware.
Applies to: B2, B3.

## D-404: A share link with a use limit is an invitation
Decision: a link whose `max_uses` is set and not 0 is used only by joining (`POST /api/shares/{token}/join`, which
counts the use, as today; guests still cannot join). Anonymous use of such a link is refused:
1. `GET /api/shared/{token}/project`, `/files-all` and `/files/*` answer 403
   `{"error":"This link is an invitation: sign in and join to open it","joinRequired":true}` when the link is
   otherwise valid; an invalid link keeps its 404.
2. The WebSocket authorize step ignores a capped link (`link_ok` returns false for it), so it never raises a
   socket's permission; a joined collaborator's own row still does.
3. `GET /api/shares/{token}` keeps answering while uses remain, and adds `"joinRequired": true` for capped links;
   for other links the key is absent, so their answer stays identical to Node's (amended after
   `compat/cross-server.test.ts` compared the two servers' answers). The web share page then asks the visitor to sign in (and returns them to `/s/<token>`)
   instead of opening the anonymous view.
Why: S4: uses were counted only on join, so anyone could use a capped link anonymously without limit. Counting
anonymous browsers needs an identity the server cannot verify, and counting page loads punishes reloads. The web
UI never sets `maxUses` (only the API does), so no link made in the app changes behaviour.
Applies to: B1 (the authorize rule), B2, B3, B4.

## D-405: Socket-closing hooks in `rust-server/src/ws` (kept narrow; the collaboration session owns ws)
Decision: every close reuses the D-079 revoke token, so the socket closes 1013 "Access changed; reconnect" and the
client re-authorizes on reconnect. Additions, and only these:
1. `auth/jwt.rs`: `SessionClaims` gains `pub exp: Option<i64>` (the token's `exp`), and
   `pub fn token_id(token: &str) -> String` = the first 32 hex characters of SHA-256 of the token string.
2. `ws/authorize.rs`: `WsAuth` gains `pub session: Option<(String, i64)>`: `(token_id(token), exp)` when the token
   verified, has an `exp` and named an existing user; else None. `link_ok` returns false for a capped link (D-404).
3. `ws/route.rs`: take `let authorized_at = std::time::Instant::now();` right before calling `authorize_ws`, and pass
   `a.auth.session` and `authorized_at` to `presence().join`.
4. `ws/presence.rs`: `Member` gains `session: Option<(String, i64)>` and `authorized_at: Instant`; `State` gains
   `revoked_sessions: HashMap<String, Instant>` and `revoked_users: HashMap<(String, String), Instant>`, both kept
   `REVOKED_KEEP` and capped at `REVOKED_MAX` like `revoked` links. `join` cancels the token (and does not add the
   member) when its session id is in `revoked_sessions`, when `revoked_users` holds (project, user) with an instant
   later than its `authorized_at`, or when its session's `exp` is not after now. New methods:
   `revoke_user(project_id, user_id) -> usize`, `revoke_session(token_id) -> usize` (every project),
   `revoke_expired_sessions(now_secs: i64) -> usize` (members whose `exp <= now_secs`) and
   `open_links() -> Vec<(String, String)>` (distinct (project, link id) of current members).
5. `ws/mod.rs`: `Collab` wrappers with the same names and signatures as 4, next to `revoke_link`.
Callers, outside ws: `POST /api/auth/logout` calls `revoke_session(token_id(cookie token))` when the cookie token
verifies (only that sign-in's sockets close: other devices have other tokens). A sweeper task (`src/access.rs`,
started in `lib.rs` with the other jobs) runs every `ACCESS_SWEEP_MS` (default 15000; env, in `config.rs`): it
calls `revoke_expired_sessions(now)` and, for `open_links()`, loads those links and calls `revoke_link` for each one
that no longer passes `ws::authorize::link_ok` (made `pub(crate)`) or no longer exists.
Known gap (accepted, review of Stage B): a socket whose open was in flight when a revoke landed may receive one sync
of the document before its 1013; refusing it earlier would mean more changes inside ws. `ACCESS_SWEEP_MS` is parsed
like the other positive-integer settings, and the sweeper never ticks faster than every 50 ms.
Why: P4 and S4: sockets outlived a logout, an expired JWT, an expired link and a removed collaborator. A sweep
bounds the delay to one interval without a timer per socket; the revoke memories close the race of a socket
authorized just before the change and joining just after it.
Applies to: B1, B2.

## D-406: Stage B parity
Decision: the collaborator routes, socket closes on logout, expiry and removal are Rust-only rows
(`describe.skipIf(TARGET !== "rust")`) in a new `tests/parity/test/share/access-control.test.ts`; the rows that
pin Node's revoke (collaborators stay) and anonymous use of capped links become target-aware; each difference
gets a row in the parity inventory citing D-402 to D-405. Tests set `ACCESS_SWEEP_MS=200`.
Applies to: B3.

## D-407: A removal sticks; joining never counts twice (review of Stage B)
Decision:
1. Migration 2 `collaborator_removals` (D-400, D-401): `CREATE TABLE IF NOT EXISTS collaborator_removals (project_id
   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, user_id TEXT NOT NULL, removed_at TEXT NOT NULL DEFAULT
   (datetime('now')), PRIMARY KEY (project_id, user_id))`. No foreign key on `user_id`, so Node's user deletes never
   fail; Node's project deletes cascade into it.
2. `DELETE /api/projects/{id}/collaborators/{userId}` by someone other than the target (not a self-removal) also
   records `(project, user)` with `removed_at = datetime('now')` (insert, or update the time), in the same
   transaction as the delete.
3. `POST /api/shares/{token}/join` refuses with 403 `{"error":"You were removed from this project. Ask for a new
   link."}`, writing and counting nothing, when a removal of (project, caller) exists and
   `julianday(link.created_at) <= julianday(removed_at)` (julianday reads both SQLite's and ISO date formats). A link
   made after the removal works, so re-inviting someone is making a new link.
4. Joining as the project's owner writes and counts nothing and answers as today. A join by an existing collaborator
   that does not raise their permission writes and counts nothing; one that raises it updates `permission` and
   `added_via_share_link` and counts one use (D-403 amended).
5. An uncapped link stays usable by anyone holding it, a removed person included (anonymously, or as a signed-in
   socket through `shareToken`), until it is revoked; a capped link cannot be used without joining (D-404), so for
   invitations the removal is complete. The Remove confirm says so when the person joined through a link that is
   still active.
6. Web: the share page shows "This invitation is no longer valid." (with a way home) when a join fails, instead of
   a silent redirect; the invitation's return path survives a GitHub sign-in (kept in `sessionStorage` and used
   once after sign-in); the page no longer probes `/api/shared/{token}/project` (a link's use limit cannot change
   after it is made, so `resolve` is enough).
Why: the cold read of Stage B: a removed person could rejoin at once through the same link, an owner opening their
own invitation used up a slot, a permission raised by a second link survived that link's revoke, and a failed join
sent the invitee home without a word. Node differences are target-aware parity rows.
Applies to: BF1, BF2.

## D-408: A removed person's own sign-in never re-opens the project through an old link (security review of PR #23)
Decision (amends D-402, D-405, D-407):
1. The WebSocket authorize step (`ws/authorize.rs`, the share-link branch): when the request carries a session that
   verified and names an existing user, and `collaborator_removals` holds (project, that user) with
   `julianday(link.created_at) <= julianday(removed_at)`, the link does not raise the socket's permission (the same
   test as `join_tx`, D-407.3). The user keeps only their own permission, which after a removal is none, so the
   socket is refused. A link made after the removal works as for anyone.
2. The HTTP shared routes (`GET /api/shared/{token}/project`, `/files-all`, `/files/*`): when the request carries a
   session cookie that verifies for such a removed user, answer 403 `{"error":"You were removed from this project.
   Ask for a new link."}`. Without a session they answer as before.
3. Removing a collaborator (not a self-removal) also deactivates, in the same transaction, every link of that
   project the removed user created (`created_by = target`), and closes their sockets (`revoke_link` for each, after
   the commit). Their minted links stop working for everyone, as a revoke would.
4. An uncapped link stays usable anonymously by anyone who holds it, the removed person included: that is what an
   uncapped link is, and a per-user removal cannot close it without cutting off everyone else on it. So the removal
   answer names the link the person joined through: `{"ok": true, "joinedViaLink": <id or null>, "linkStillActive":
   <bool>}`, and the Share dialog's Remove confirmation offers "Remove and revoke the link" next to "Remove" when that
   link is still active, saying why and how many other people who joined through it would lose access too (D-403).
Why: the security review reproduced a removed collaborator editing again through the link they had joined with
(their own cookie plus `shareToken`), and through links they had minted while they were an admin.
Applies to: BR1, BR2.

## D-410: G1: a manual pull stages its download and asks before discarding unpushed work
Decision: 1. `sync::full_import` downloads every blob into `DATA_DIR/.write-tmp/gh-<id>/` (cleared at start-up, D-108.4) before it changes the project. A failed tree read or download returns the error with every file and `project_files` row as they were. Then it applies: deletes the local files the remote lacks and the folders not in its tree, renames each staged file over its local copy (a file whose git sha already matches stays in place), and replaces `project_files` in one transaction. Per-file renames rather than a folder swap: a crash between two folder renames would leave no project folder, with the old copy in the start-up-cleared temp area. Its signature and answer are unchanged, so the pull and the import keep their callers and PR #21's calls around it (D-319: flush before, reload after success, rewrite on failure). History keeps D-009's shape (every text blob as create).
2. `GET /api/github/projects/{projectId}/github/pull/preview` (auth, noGuest, write; 400 'Project not linked to GitHub', 400 'GitHub not connected'): saves open documents, reads the head, and answers `{"remoteSha", "localSha": <github_last_sync_sha or null>, "unpushed": [{"path", "action": "update"|"delete"}]}`: the local files the pull would replace or remove that changed since the last sync (compared with the tree of `github_last_sync_sha` read from GitHub; never synced or unreadable → every such file). Errors: 500 `{"error": "Pull preview failed: <message>"}`.
3. `POST .../pull` accepts `{"expectRemoteSha"}`; when the head moved: 409 `{"error": "The repository changed since the preview", "remoteSha": <head>}` before anything else is read or written. A blank body keeps today's behaviour.
4. Web: the GitHub panel pulls at once when `unpushed` is empty, else lists those files and pulls only after 'Pull and replace' (with expectRemoteSha); a 409 shows the list again. On a server without the route (Node rollback) it asks a generic confirmation.
Why: Audit G1: the folder was deleted before the download (a failure part-way left it partly empty), and unpushed work was discarded without asking. Coordinates with the files session's D-319 calls in run_pull, which stay as they are.

## D-411: G2: auto-pull merges and never deletes or overwrites local work
Decision: auto-pull merges against the tree of `github_last_sync_sha` (read from GitHub, as today's incremental pull already does) and never deletes or overwrites local work.
1. Per path, with b = that tree's blob sha, r = the head's, l = the local file's git sha (a missing side counts as different): r = l → nothing; r = b → keep local; l = b → take the remote (write, or delete when it is gone); otherwise both changed → keep local and report the path. A remote file blocked by a local file or folder at its path is reported too. Files that exist only here are kept (the orphan sweep is gone).
2. Only the files to write are downloaded, into the staging folder of D-410, then moved in; a failed download changes nothing.
3. Answer: `{"pulled": true, "commitSha", "fileCount"}` plus `"conflicts": [paths]` when any. While conflicts remain, `github_last_sync_sha` is not advanced: the files stay counted as diverged, a plain push still answers 409, and the user reconciles with D-412 or a confirmed manual pull (D-410). Without conflicts it is set to the head as today.
4. A project never synced (`github_last_sync_sha` NULL) answers `{"pulled": false, "reason": "never-synced"}` with no GitHub call, instead of a full import that would replace everything; the user pulls from the panel (D-410).
5. PR #21's calls in auto_pull_inner (D-319) stay as they are; only the merge replaces the incremental import. The web status line names the kept files.
Why: Audit G2: auto-pull deleted every local file missing from the remote tree and overwrote files changed on both sides. Not advancing the sync sha keeps the divergence visible so a later plain push cannot silently replace GitHub's version. Node keeps the old behaviour (target-aware rows in auto-pull.test.ts).

## D-412: G3: push to a new branch, optionally with a pull request, when GitHub moved
Decision: `POST .../push` takes `newBranch` (string, trimmed, empty = absent) and `openPullRequest` (truthy).
1. Without newBranch nothing changes (409 `{"error": "Remote has new commits. Pull first.", "localSha", "remoteSha"}`, pinned by push.test.ts).
2. With newBranch: 400 `{"error": "Invalid branch name"}` unless 1-100 bytes of letters, digits and `._-/`, not starting with `/`, `-` or `.`, not ending with `/`, `.` or `.lock`, without `..`, `//` or `/.`, and not `HEAD` (checked after the message and link checks). An existing branch → 409 `{"error": "Branch already exists", "branch": <name>}` before anything is written. The commit's parent and base tree are the last sync commit (the head when never synced), so a pull request merges the user's changes onto whatever moved; `POST /repos/{o}/{r}/git/refs` creates `refs/heads/<name>`. The linked branch and `github_last_sync_sha` stay as they were.
3. openPullRequest: `POST /repos/{o}/{r}/pulls` with title = the message's first line (at most 256 characters), head = the new branch, base = the linked branch, body 'Pushed from Typst Editor.'; its failure does not fail the push.
4. Answer: the plain push body plus `"branch"`, and `"pullRequestUrl"` with `"pullRequestNumber"`, or `"pullRequestError"`.
5. Web: a 409 from a push opens a form with the branch name (default `typst-editor/YYYY-MM-DD-HHmm`), 'Open a pull request' (checked), 'Push to new branch', 'Pull first' (D-410's confirmed pull) and 'Cancel'.
Why: Audit G3: a moved remote left only 'Pull first', and the pull would replace unpushed work.

## D-413: Stage C parity rows
Decision: Rust-only rows in `tests/parity/test/github/sync-safety.test.ts` (`describe.skipIf(TARGET !== "rust")`): a failed manual pull leaves the project as it was, expectRemoteSha, unchanged files stay in place, the pull preview and its checks (including the guest refusal), auto-pull conflicts with the sync sha kept, and push to a new branch / pull request with its checks. Target-aware rows in auto-pull.test.ts: never-synced, and local-only files kept. The harness FakeGithub learns ref creation and pull requests. Each difference gets a row in a new inventory subsection '4e-1. GitHub data-loss fixes (Stage C)' citing its decision. Rows are written before the routes and first run against Rust in the wiring leaf's acceptance.
Why: Same pattern as D-406; touches the shared inventory.

## D-414: Deferred from the original Stage C (owner, 2026-12-18)
Decision: Deferred by the owner (2026-12-18), not planned now: truncated trees from the trees API; paging past 50 repositories; a branch picker when linking or importing; background import jobs; a diff shown before pushing; any disk-quota interaction. Also left for later: a per-file sync-state table (it would avoid the second tree read and the false conflicts after a CRLF-repaired push; it would be migration 3 or later, ON DELETE CASCADE per D-401 rule 2b), and recording the real old text in a manual pull's history (D-009's pinned shape is kept).
Why: The owner limited Stage C to the three data-loss fixes G1-G3.

## D-415: Stage C review fixes (cold read): what a confirmation covers, all-or-nothing auto-pull, never-synced push
Decision (amends D-410, D-411, D-412):
1. A confirmation covers exactly what the user saw. The pull preview also answers `"localToken"`: the lowercase hex
   SHA-256 of the JSON array `[[path, action, localSha], ...]` of its `unpushed` list (sorted by path). `POST .../pull`
   accepts `"expectLocal"`; after taking the project guard and PR #21's flush, the route re-reads the branch head (a
   head different from the one checked before the guard, or from `expectRemoteSha`, answers 409 "The repository
   changed since the preview" as before) and, when `expectLocal` was sent, recomputes the list against that head and
   answers 409 `{"error": "Your files changed since the preview", "remoteSha"}` when its token differs. Nothing is
   written before these checks. The web sends the token it was shown, also when the list was empty.
2. Auto-pull is all-or-nothing. When the merge plan has any conflict (changed on both sides, or a remote file blocked
   by a local file or a non-empty local folder at its path or an ancestor), nothing is downloaded or written and the
   answer is `{"pulled": false, "reason": "diverged", "conflicts": [paths]}`; the sync sha stays (no partial merge can
   leave a stale base). Without conflicts it applies everything and advances the sync sha, as D-411 says. Deleting a
   remote-deleted file also removes the local folders it leaves empty. Reading the old text skips paths that are not
   regular files.
3. A plain push from a project that was never synced (`github_last_sync_sha` NULL) while the linked branch exists
   answers 409 `{"error": "This project has not been pulled from GitHub yet. Pull first, or push to a new branch.",
   "localSha": null, "remoteSha"}` instead of replacing the branch; pushing to a new branch still works (parented on
   the head).
4. A recursive tree that GitHub reports `truncated: true` is refused by the pull, the auto-pull and the preview
   ("GitHub returned a partial file list for this repository; pulling it is not supported yet"); nothing is written.
   D-524 has the message and the reason.
5. full_import's "unchanged" check treats any error reading a local path (for example a local file where the remote
   has a folder) as changed, never as a failed pull.
6. Web: the panel saves pending editor text (`onBeforePush`) before asking for the preview; the editor is reset after
   an auto-pull only when files were written; a diverged auto-pull and an auto-pull error are shown in the status line.
7. Known gap, accepted: a crash or restart between apply_full's deletes and its last rename leaves the project partly
   replaced (the staging folder is cleared at start-up); the window is the time to rename the files, with no network.
Why: the cold read of Stage C: a confirmation could discard edits made after the preview, a partial auto-pull left a
stale base that later reported false conflicts or skipped remote reverts, a never-synced push rewrote the branch with
no warning, a file/folder clash failed pulls or left false conflicts, and a truncated tree would have deleted files.
Applies to: CF2, CF3, CF4.

## D-304 to D-311: Files (Stage B of the file-handling work)
Audit F1, F4 and idea 1, decided 2026-12-18. New routes are Rust-only. Each has parity rows that skip on Node
(tests/parity/test/projects/file-ops.test.ts).

## D-304: New file routes, common rules
The routes live in routes/file_ops.rs: `PUT /api/projects/{id}/upload/{*path}`, `POST /api/projects/{id}/move` and
`POST /api/projects/{id}/duplicate`. Each one:
- requires auth, then write access, as put_file does;
- validates paths with `resolve_project_path`; JSON paths are trimmed, and one trailing "/" is removed;
- holds one project guard across the flush, the disk change and the reload (D-301);
- keeps `project_files` in step and tells the thumbnails.
A path that is taken answers 409 `{"error":"A file or folder with that name already exists","code":"exists"}`. So does a
regular file standing where a parent folder is needed. Bodies stay under the /api/ cap of 10 MiB, and guests also meet
`guest_write_limit_error`.

## D-305: Upload
The body is the raw bytes. A file that already exists answers 409 unless the request has `?overwrite=1` (or `=true`); a
folder at the path always answers 409. The route flushes, writes, then reloads the path, so an open document takes
uploaded text. History records valid UTF-8 uploads only: a create, or an edit when an overwrite changes the text. It
answers 201 for a new file and 200 for an overwrite, with `{ok, path, size}`.

## D-306: Move and rename
`{from, to}`. The route answers 400 when both paths are the same or the move would put a folder inside itself, 404 when
`from` is missing, and 409 when `to` is taken. It flushes both paths, then calls `std::fs::rename`. The open documents of
the old path are discarded (1008 "This file was deleted"); documents open on the new path reload. `project_files` rows
take the new prefix, and the main file follows. No history entry is written, because the content does not change.

## D-307: Duplicate
`{from, to?}`. Files only: a folder answers 400 "Only files can be duplicated". Without `to`, the server picks the first
free name among "<stem> copy<.ext>", "<stem> copy 2<.ext>", ... up to 99. The source is flushed first, so the copy gets
the live text. Guests meet their limits, and the copy is recorded as a file_create when it is valid UTF-8.

## D-308: F1, creating never overwrites
`create_file` flushes the path, then answers 409 if anything exists there, before writing. This holds for folders too.
Node keeps its write-then-500 (it is frozen).

## D-309: Sockets never open a binary file
`is_binary_path` (routes/project_read.rs; the file routes' binary extensions, case-insensitive) is the first check in
`Collab::open_refusal`. Such a path is closed 1008 "This file is not a text file" (`NOT_A_TEXT_FILE`) and no document
is created. Uploads make images common, and a tab that opens one as text (audit F2) would otherwise save text over it.

## D-310: Web file operations
api.ts gains `files.upload`, `files.move` and `files.duplicate`. The project store gains `refreshFiles`, which re-reads
the file list and the main file without touching the active file (audit F5); createFile now uses it. It also gains
`uploadFiles` (asks "Replace <path>?" on a 409 and retries with overwrite), `moveFile` and `duplicateFile`. `moveFile`
discards the old path's collaborations, as delete does, and follows the active file to its new path. EditorLayout first
cancels a pending HTTP save timer and sends any queued collaboration change.
The file tree adds:
- an Upload button;
- Rename (an inline input), Duplicate and "Upload here" in the context menu;
- drag a row onto a folder, or onto the tree's empty area for the root, to move it;
- drop OS files onto the tree to upload them.
Errors show with `window.alert`. Only writable, non-share, non-template tabs get these controls.

## D-311: Binary files in the editor area; pasting images
apps/web/src/lib/fileKinds.ts mirrors the server's binary extensions. Opening a binary file fetches nothing as text. The
editor area shows BinaryFileView instead: an `<img>` of the raw file for images, otherwise the name and a Download
button. No collaboration, HTTP autosave or compile is started for it. Compile and PDF export pass no active path then.
In a writable owner tab, pasting or dropping images into the editor uploads them to
`<folder of the active file>/images/pasted-YYYYMMDD-HHMMSS[-n].<ext>` and inserts `#image("images/<name>")` at the
cursor with a normal editor change, so the collaboration carries it.

## D-317: Security review fixes for the file routes
From a security-focused cold read of D-304 to D-309:
- **Canonical paths.** Every path the new routes take is validated as before, then reduced to its canonical form, the
  same form the documents use (D-073): no "." or empty segments, no slashes at either end. Before this, a move of
  "./main.typ" renamed the file but left `main_file` and the `project_files` rows naming the old path.
- **Blocked parents.** A regular file standing where a parent folder is needed now answers 409 in create_file too.
- **Long names.** A path segment over 255 bytes answers 400 "Name too long" in upload, move and duplicate, and
  duplicate's name picker skips candidates that would pass 255 bytes.
- **Known limits.** These are recorded, not changed:
  - a failed SQLite write after a disk change leaves `project_files` stale (nothing reads the table, audit F7);
  - the guest quota counts bytes, not entries;
  - CSRF protection of the JSON and PUT routes rests on SameSite=Lax cookies and preflight, as for the existing routes.

## D-312 to D-314, D-316, D-318: Zip import and export (Stage C of the file-handling work)
Audit idea 6, decided 2026-12-18. The routes are Rust-only and live in routes/project_zip.rs. Parity rows are in
tests/parity/test/projects/zip.test.ts, built with a small dependency-free zip reader and writer in tests/parity/src/zip.ts.

## D-312: Zip export
`GET /api/projects/{id}/zip` needs read access and flushes the project first, so open documents' text is in the archive.
- One Deflate entry per file and one entry per folder, sorted by path, with the files' mtimes and no wrapper folder.
- A project over 200 MiB answers 413 "Project too large to export" before anything is compressed.
- The file name is the project name, with characters outside `[A-Za-z0-9 ._-]` replaced by "_".
- Crate: `zip` 9.10 with only `deflate-flate2-zlib-rs` (D-316).

## D-313: Zip import creates a new project
`POST /api/projects/import-zip` checks the request:
- `check_same_origin`, then auth.
- Guests meet the project-count limit in the same IMMEDIATE transaction as the insert.
- Content-Type must be `application/zip`, `application/x-zip-compressed` or `application/octet-stream`, else 415.
- The archive is the raw body, under the /api/ cap of 10 MiB.

It reads the archive before anything is written:
- At most 2,000 entries.
- Directory entries, symlink entries, `__MACOSX/` and `.DS_Store` are skipped; backslashes become "/".
- Every name passes the project path validation, with no empty or "." segments. A duplicate name, or a name that is also
  a folder prefix, is refused. The zip crate keeps one entry per name, so the central directory is scanned for this.
- Sizes are counted while inflating, never trusted from headers. The caps are 25 MiB a file and 100 MiB in all; guests
  get the guest limits and codes.
- Encrypted entries are refused.

It then shapes the project:
- A single top folder shared by every file is stripped and becomes the default name; `?name=` wins.
- The main file is root `main.typ`, else the shallowest `.typ`; an archive with none is refused.

Rows and files are written together, and a failure removes both. There is no history entry: the import is the baseline,
as the GitHub import is. The answer is the project, as create_project answers.

## D-314: Web zip import and export
An "Import .zip" button on the project list sends the file as the raw body. It uses the "New document" name field when
that is filled in, then opens the new project. A "Download .zip" control sits next to the PDF download in owner and
collaborator tabs.

## D-316: The export streams; two at a time
Review fix. The export writes the archive into an unlinked temp file in `<DATA_DIR>/.write-tmp/`, reading one file at a
time, and streams it with `Content-Length`. At most two exports build at once (a process-wide semaphore, released before
streaming). Before this, a 200 MiB project held both the files and the archive in memory, about 400 MB per request on a
small VPS.

## D-318: Zip import limits
Review fix. At most one import decompresses at a time (a semaphore with 1 permit). A path segment over 255 bytes in an
archive is "Invalid path in archive".

## D-322: A per-user byte budget for file writes; duplicates record no history; guests count history
From the security review of the Stage B pull request. A duplicate copied up to 10 MiB from a request of about 100
bytes and also stored the copy's full text in History, with no quota, no rate limit and no pruning. A guest could loop
duplicate and delete without ever passing the 20 MiB cap.
- New `security/write_budget.rs`: a token bucket of bytes per user. Every request is charged at least 64 KiB.
  - Signed-in users: 256 MiB capacity, refilled at 256 MiB an hour.
  - Guests: 20 MiB, refilled at 20 MiB an hour.
  - These are constants until the account-wide quota makes them tunable.
  - Over budget: 429 `{"code":"write_budget"}` with `Retry-After`; a refused request writes nothing.
- Upload charges the body and duplicate charges the source's size. Both charge after every 409 and 413 check, right
  before the write.
- A duplicate records no history entry: the copied text is already in the source's history, as with a move.
- For guests, upload and duplicate count the project's stored history (the diffs' lengths) against the 20 MiB project
  cap. put_file and create_file keep Node's check.

## D-324: Only upload, duplicate and import are charged
The write budget never charges put_file (HTTP autosaves), create_file or the WebSocket. At 64 KiB a request, a typist's
HTTP saves would drain it in minutes. A parity row spends a guest's budget, then makes 200 small PUTs and a create, all of
which succeed.

## D-440: A per-account disk quota and a free-disk guard (Rust only)
Decision: Rust only; no schema change (no migration; a per-account override table would be a later migration, version 3).
1. What counts: the bytes on disk of every project the account owns (projects.owner_id), measured with Storage::project_dir_size (the same walk as the file list). The disk is the source of truth, not project_files.size_bytes: WebSocket saves never update it and Node-era rows may be stale (D-401.3). Recovery files, the write temp dir and the database are not counted.
2. Limits: ACCOUNT_QUOTA_MB (default 1024; 0 = off) and MIN_FREE_DISK_MB (default 256; 0 = off), read in config.rs by D-022's integer rule. Guests are under the quota too; their per-project caps apply first.
3. Module rust-server/src/quota.rs. The Quota handle (limits plus an in-memory usage cache per owner) rides on Storage (Storage::with_quota, Storage::quota; AppState::new sets it), so every writer that holds a Storage reaches it without new plumbing. API: check_owner_write(db, storage, owner_id, added, removed), check_project_write(db, storage, project_id, added, removed) (owner looked up; a missing project passes), check_save(db, storage, project_id, file_path, new_bytes) (removed = the file's current size); each returns Result<Option<Refusal>, AppError>, Refusal::{Quota{limit_bytes}, DiskFull}, Refusal::into_error().
4. The check: a write that adds 'added' and removes 'removed' bytes in a project owned by O (a) always passes when added <= removed (the cached usage drops by the difference), even under the disk guard; (b) else is refused DiskFull when statvfs(DATA_DIR) available bytes < MIN_FREE + growth; (c) else uses O's cached usage if measured less than 60 s ago, otherwise walks; when usage + growth > limit and the figure is at least 2 s old it walks again; still over -> refused Quota; else passes and the cached usage grows by the growth. Unchecked changes (deletes, claims, template seeding, Node writes) are picked up by the next walk: the cache errs for at most 60 s, and a refusal always rests on a walk at most 2 s old, so freeing space unblocks writes within 2 s.
5. Which writes check: HTTP PUT and POST file writes (added = the new content's bytes, removed = the replaced file's size), POST /api/projects (the starter document), template copy (the template directory's size; the copier is the owner), WebSocket saves (D-441), GitHub import and pull (D-442). Not checked: template seeding, claims (a claim may take an account over its quota; its next growing write is refused), recovery files, deletes.
6. The client: HTTP Quota -> 413 {"error":"Storage limit reached: your documents can use up to <N> MB. Delete files or documents to free space.","code":"quota_exceeded"}; DiskFull -> 507 {"error":"The server is low on disk space, so nothing new can be saved right now. Try again later.","code":"disk_full"}; nothing is written. A WebSocket save over the quota is not written and every socket on the document closes 1009 with reason "Storage limit reached. Delete files or documents to free space."; DiskFull skips the save and keeps the document dirty. Web: no change: the editor already stops on a 1009 and shows its reason (EditorLayout's too-large notice); project creation and template copy show the server's message (ActionErrorNotice; a 507 shows the caller's fallback text); the GitHub panel and import dialog show the message. The file tree's create and the HTTP fallback save show no error for any failure today (pre-existing; for the file-tree session).
Why: Followups 2: registered accounts have no disk quota and sign-up is unverified. Measuring the disk is what actually protects it and stays right whatever wrote the bytes (Node, WebSocket saves, GitHub); the per-owner cache keeps the walk off the hot path while refusals are always re-measured. Riding on Storage keeps the WebSocket change to a few lines in another session's code. The free-disk guard is one statvfs call per growing write.

## D-441: The quota reaches WebSocket saves through two files in ws
Decision: Exactly two files in rust-server/src/ws: (1) ws/persist.rs: PersistResult gains OverQuota; in run(), after the guest-cap step and before the write, crate::quota::check_save(&deps.db, &deps.storage, project, file, written.len()): Quota -> WARN and OverQuota; DiskFull -> ERROR and CapCheckFailed (skip, stays dirty); Err -> ERROR and save anyway (fail open: the quota protects the disk, not the text). (2) ws/doc/save.rs persist_done: an OverQuota arm like OverGuestCap (dirty = version != f.version, disk_behind = true) that closes every socket 1009 with crate::quota::QUOTA_CLOSE_REASON. No change to PersistDeps, CollabDeps, ws/mod.rs, protocol.rs or the client: the quota reaches the ws through Storage (D-440.3).
Why: Routing the quota through the existing Storage handle avoids new plumbing through CollabDeps and the doc actor; reusing 1009 means the web client already stops and shows the notice.

## D-442: GitHub import and pull check the quota once, before writing
Decision: GitHub import and pull check the account quota (D-440) once, before writing anything: added = the sum of the git tree entries' 'size' for the blobs the operation will write (an entry without size counts 0), removed = the current on-disk size of the files it overwrites or deletes (a full import that replaces the directory: the project's current size, Storage::project_dir_size). Call crate::quota::check_project_write(&state.db, &state.storage, project_id, added, removed).await? (or check_owner_write with the importing user's id when the project row does not exist yet); on Some(r) write nothing and return Err(r.into_error()) (413 quota_exceeded or 507 disk_full; the GitHub panel and import dialog already show the message). An automatic pull that is refused logs WARN and skips that project until its next run. Stage C adds this call in rust-server/src/github/** and routes/github*.rs, after leaf E1 (quota.rs) is merged, and documents it in its own inventory rows.
Amended by the root planner: Stage C comes before Stage E, so the call is not Stage C's: Stage E adds it in a leaf of its own after Stage C has landed (it then owns the GitHub files for that edit only).
Why: Imports and pulls are the largest single writes; checking once up front with the tree sizes avoids half-written imports, and keeps the GitHub code in Stage C's hands.

## D-443: Stage E scope and defaults (coordinating session, 2026-12-18; amends D-440 to D-442)
Decision: Stage E comes before Stage D and is based on `main`. It covers, Rust only:
1. Usage counts history. An account's usage is the bytes on disk of every project it owns (D-440.1) plus the bytes
   of those projects' edit history: `SUM(length(CAST(COALESCE(unified_diff, '') AS BLOB)))` of `edit_history_files`
   and `SUM(length(CAST(COALESCE(summary, '') AS BLOB)))` of `edit_history`, measured together with the disk walk and
   cached with it (D-440.4).
2. A per-project history budget. `history::record_edit`, the one function every caller uses to record history,
   prunes inside its own transaction right after the insert: while the project's history bytes (as in 1) exceed
   its budget, the oldest entry (by `created_at`, then `id`) is deleted with its files, never an entry of the newest
   group. Budget: `HISTORY_PROJECT_MAX_MB` (default 64) for projects of registered accounts,
   `HISTORY_GUEST_PROJECT_MAX_MB` (default 5) for guest-owned projects; 0 = no pruning. The budgets are process
   settings set once at start-up, so no caller changes.
3. The guest per-project cap (20 MB, D-434) counts the project's history bytes too.
4. A project-count limit for registered accounts: `ACCOUNT_MAX_PROJECTS` (default 200, 0 = off), templates not
   counted. Creating, copying a template, or importing past it answers 403 `{"error": "You have reached the limit
   of <N> documents. Delete some to create more.", "code": "project_limit"}`. Guests keep their own cap of 20.
5. Every write path checks under the project guard: file PUT and POST, project creation, template copy, GitHub
   import and pull (D-442, in Stage E itself), and WebSocket saves (D-441). Upload, duplicate and zip import live in
   the files session's PRs (#24, #25): they call `quota::check_project_write` or `quota::check_owner_write` and
   `quota::check_project_count` under their guard once Stage E has landed.
6. Defaults, all environment variables, 0 = off: `ACCOUNT_QUOTA_MB` 1024, `MIN_FREE_DISK_MB` 256,
   `HISTORY_PROJECT_MAX_MB` 64, `HISTORY_GUEST_PROJECT_MAX_MB` 5, `ACCOUNT_MAX_PROJECTS` 200. They are listed in
   `rust-server/docs/ws-limits.md` and passed through by `docker-compose.yml` when set.
Why: the security reviews of PRs #24 and #25: history grew about twice the bytes written and was never pruned, and
zip import created large projects with no byte or count limit for registered users. The owner delegated these
defaults to the coordinating session.
Applies to: E1 to E5, XE.

## D-444: Stage E review fixes (cold read): history is bounded per entry, writes pay for their history, entries cost blocks
Decision (amends D-440, D-441, D-443):
1. Pruning protects the entry just recorded, not the newest group (frequent saves keep one group open for hours, so a
   protected group was unbounded): `record_edit` prunes the project's oldest entries, ordered by `created_at` then
   `rowid`, until its history is within budget or only the new entry is left.
2. A project's history byte count is cached in memory by the history module (computed once per project per process,
   then kept exact by `record_edit` and the prune); the quota sums it for an owner. No per-save scan of the history.
   A Rust restart (also after a Node rollback) recomputes it.
3. A delete recorded in history keeps the old text only when it is at most 256 KiB and holds no U+FFFD (lossy
   binary); otherwise the entry has no diff, so deleting a large or binary file frees its space.
4. A write's growth includes its history: the quota and guest checks count `added` twice for text writes (the file and
   the history entry that records it), so no text write passes unmeasured unless it shrinks the files by at least
   its own size. Imports and pulls count the tree's text blobs twice the same way.
5. Every file and directory counts at least 4 KiB in usage and in growth (one filesystem block), so empty files and
   folders cost space. Project file paths are limited to 32 segments and 1024 bytes (400 "Path too long"). The
   free-disk guard also refuses growth while free inodes are below 20,000.
6. The usage walk skips entries that vanish while it runs (never counts a project as 0 because of a concurrent
   delete). Checks for one account are serialised (one async mutex per account around measure, compare and grow), a
   walk keeps the growth recorded after it started, and long writes (GitHub import and pull) hold a reservation for
   their whole length: `quota::reserve(owner, bytes) -> Reservation` (released on drop); usage = measured +
   reservations.
7. WebSocket saves are not refused by the free-disk guard (the reserve exists so saves can land); they stay under the
   account quota and its 1009 close. No save is skipped silently.
8. A guest claim that would take the account past `ACCOUNT_MAX_PROJECTS` or its quota moves nothing: the guest
   account and its documents stay as they are (they expire like any guest's), and a WARN is logged.
9. The project-count check runs in the same IMMEDIATE transaction as the project's INSERT (create, template copy,
   GitHub import).
10. The quota message says what frees space: "Storage limit reached: your documents and their edit history can use up
   to <N> MB. Delete documents you no longer need to free space."
Why: the cold read of Stage E found that one account could still grow far past its quota (unbounded history in one
group, about 16 × the quota through unmeasured history, folders and inodes, racing checks, claims), that saves could
be dropped while the disk was low, and that deleting files did not free space.
Applies to: EF1 to EF5.

## D-445: One history row is bounded (cloud review: WebSocket saves turned tiny edits into 16 MiB rows)
Decision (amends D-444.3):
1. Any single file's unified diff longer than 256 KiB (262144 bytes) is not stored: the file row keeps `unified_diff`
   NULL, and the entry's summary ends with ` (large change, <N> KiB not kept)`. This covers the diff fallback that
   stores the whole middle of a file when `create_patch` times out (`history/diff.rs`), whole-file creates and
   deletes, and every caller of `history::record_edit` (HTTP writes, WebSocket saves, GitHub pulls, restores). The
   delete rule of D-444.3 (no diff past 256 KiB or with U+FFFD) is this rule plus the U+FFFD test.
2. WebSocket-save history is recorded through `record_edit` like every other caller, so the per-project budget
   (D-443.2, D-444.1) and the account quota (D-443.1, D-444.4) apply to it. Recording history never fails a save: a
   history error is logged and the entry is skipped.
3. Not in this stage: the write-budget map of D-322 refuses new writers for 60 s once it holds `RATE_LIMIT_MAX_KEYS`
   (10,000) keys; a shared overflow bucket would avoid that. Left to the files session.
Why: a scattered 1-character edit on an 8 MiB document made `create_patch` time out and store about 16 MiB per save,
every 5-7 s per open document; pruning bounds the total, but not one row.
Applies to: EF1b.

## D-446: Stage E second review (cold read): walks fail closed, moves are checked, the cache cannot miss landing writes
Decision (amends D-444, D-445):
1. A usage walk that fails on a project for any reason other than a vanished entry fails closed: growing writes of
   that account are refused (the quota refusal) and the error is logged at ERROR; nothing is cached.
2. `POST /api/projects/{id}/move` applies the path limit (32 segments, 1024 bytes) to the destination and, for a
   folder, to every moved descendant's new path, and checks the account quota for the folders it creates (BLOCK each,
   with the inode guard). A move is otherwise not growth.
3. Auto-pull reserves from its merge plan: the cost is `write_cost` of each blob it will write and the removed bytes
   are those of the local files it replaces or deletes; the reservation is taken inside `merge_pull` after the plan
   and held until it has applied. The manual pull keeps tree-minus-project (it replaces everything).
4. The cache never misses a landing write. Every passing short write is also recorded as a pending entry for 30 s
   (`LAND_WITHIN`), counted in usage until it expires. A cached figure is used only if its walk began at or after
   every expiry and every reservation release recorded since (`invalid_before`). Bytes released while a check's own
   walk runs are added to that walk's figure.
5. A text write's history estimate is `min(old_len + new_len, 262144)` (a diff holds at most both texts, and D-445
   drops one past 256 KiB): `write_cost(path, new_len, old_len, is_new_entry, new_dirs)`.
6. History bytes per entry are `256 + summary + Σ (file_path + unified_diff)` bytes (row overhead counted, so empty
   and dropped-diff entries are pruned too). The prune deletes oldest entries in batches of 64 until the project is
   under 90 % of its budget, never the entry just recorded, without reading the whole history. A cache fill that
   raced a `record_edit` is discarded (a per-project generation bumped by every insert and prune).
7. Guest claims into one account run one at a time under that account's quota lock, and the move transaction counts
   the account's projects again.
8. The free-disk guard judges a write by its file growth (new bytes minus replaced bytes, plus blocks for new entries),
   not by its history estimate; the account quota uses the full cost. A shrinking edit is not refused on a low disk
   because of the few hundred bytes of history it records (history rows are bounded per row and per project).
9. `LAND_WITHIN` is the setting `QUOTA_LAND_WITHIN_MS` (default 30000, minimum 100), so tests can shorten it; it is
   listed with the other quota settings.
Why: the second cold read found unbounded growth through a walk forced to fail (paths past PATH_MAX via moves),
unchecked moves creating folder chains, an auto-pull estimate hiding local-only files, a cache race losing a released
import, concurrent claims, refusals of normal saves near the limit, full history scans on every save, and history rows
counted as nothing.
Applies to: G1 to G6.

## D-323: An export holds its slot until the body is sent; imports are charged
From the security review of the Stage C pull request.
- **Export.** The export slot was released before streaming, so exports that were never read kept their unlinked temp
  files (up to 200 MiB each) for as long as the connection stayed open. Now a producer task feeds the body from the temp
  file in 64 KiB chunks through a channel of 4. It ends when the client has read nothing for 60 s or has gone, and its
  file, its export slot (2 in the process; acquiring one waits at most 30 s, then 503) and its per-user guard drop with
  it. Each user runs one export at a time; a second answers 429.
- **Import.** A small body could create a 100 MiB project. Imports now draw on the D-322 write budget: 64 KiB before
  decompressing, the rest of the decompressed total before anything is written. Over budget answers the 429
  `write_budget`. The import slot waits at most 30 s, then 503.
- **Name.** `?name=` is limited to 200 characters (400 "Name is too long"). Main has no project-name limit; a later
  project-name limit should align with this one.

## D-325: Export slots cover only the build; a 1 GiB budget bounds streaming exports; imports pay for what they inflate
Amends D-323. The cloud re-check of the Stage C pull request found one new problem and one note.
- **Slow downloads.** D-323 held the two export slots for the whole download, so two live slow downloads made exports
  unavailable to everyone. A 200 MiB export at 70 KiB/s holds a slot for about 50 minutes. The slots are again held
  only while the archive is built.
- **Pinned disk.** Disk held by exports still streaming is now bounded by a process-wide budget of 1 GiB
  (`EXPORT_STREAM_BUDGET_BYTES`). Before building, the project's total is checked against what is left. After building,
  the archive's size is reserved. Either failing answers 503 "Too many exports in progress". The reservation is
  released when its producer task ends.
- **What stays.** The 60 s stall timer and one export per user are unchanged.
- **Imports.** A refused archive was charged only 64 KiB, though it may have inflated up to 100 MiB. `read_archive` now
  reports the bytes it inflated. A refused import drains them from the write budget (`WriteBudget::drain`, which takes
  what is available and never refuses), and an accepted one is charged its total as before.

## D-326: Streaming exports: evict the slowest when full, a per-IP share, reserve before building
Amends D-325. In the cloud re-check of the Stage C pull request, six accounts reading 32 KiB/s held the 1 GiB stream
budget for about 1 h 46 min, so everyone else's exports got 503. A minimum read rate was rejected, because it would drop
honest users on slow links. Instead:
- **Reserve before building.** An export reserves an estimate (total file bytes + 1 KiB per entry + 64 KiB), then
  shrinks it to the archive's real size after the build. An export never builds and then gets 503 for the budget.
- **Per-IP share.** One client IP holds at most 256 MiB of the budget, keyed as the rate limiters key it (IPv6 by /64).
  Over it answers 503 "Too many exports from this address", with no eviction.
- **Evict the slowest when full.** If the newcomer still does not fit, the candidates are streams at least 60 s old
  whose recent read rate (bytes delivered in the last 10 s) is below 128 KiB/s. The slowest are evicted first, only as
  many as needed. If evicting every candidate would not make room, nothing is evicted and the answer is 503.
  - A stream at 128 KiB/s or faster is never evicted.
  - A stream younger than 60 s is never evicted.
  - An export still building is never evicted; its 60 s start when it begins streaming.
  - An evicted download ends early, and its client can retry.
- **What stays.** The 60 s stall timer, one export per user and the slots held only for the build.
- **Test hook.** Debug builds read `EXPORT_TEST_LIMITS` to shrink these numbers for the parity rows. Release builds
  compile it out, as with `YJS_TEST_APPLY_DELAY_MS`; it is not a Config field.

## D-327: Only moving streams are protected; large export builds are rate-limited
Amends D-326; this is the last round on export availability. Later findings of this kind are recorded as known limits.
In the cloud re-check, holders that never read and restarted every 50 s stayed inside the 60 s protection, so they were
never candidates: the victim got 0 successes and 37 refusals in about 4 minutes. They also rebuilt a 199 MiB archive
about five times a minute.
- **Only moving streams are protected.** A streaming export is also an eviction candidate once it is 10 s old if it has
  averaged under 32 KiB/s since it began streaming, even inside its first 60 s. D-326's rule still applies, and an
  export still building is still never a candidate.
- **Large builds are limited.** An export of a project over 50 MiB is charged, once its reservation succeeds and before
  it builds, against 4 builds an hour per user and 4 an hour per client IP. Both are charged together or not at all.
  Over either limit answers 429 `{"code":"export_rate"}` with `Retry-After`. A refused reservation costs nothing, and
  smaller exports are never charged.
- **Known limit.** A client that never reads still absorbs its socket buffers at once: several MiB on a fast local link,
  little on the internet, where its receive window bounds it. Its average therefore stays above the floor for about
  (absorbed bytes / 32 KiB/s) seconds. The parity rows use a 2 MiB/s floor for this reason (`EXPORT_TEST_LIMITS`, which
  gains `grace_ms`, `moving_floor` and `large_bytes`).

## D-447: Review of PR #34: checks never lower usage; a refused save never loses text
Decision (amends D-440.4, D-441, D-446):
1. A quota check never lowers the cached usage. A write with `added <= removed` passes without touching the cache;
   the shrink is seen by the next walk. (Lowering inside the check, before the write, let a write refused afterwards
   by the write budget, the guest cap or a failed save lower the figure again and again: a quota bypass.)
2. A WebSocket save refused by the quota (`OverQuota`) keeps the document dirty and is handled like a failed write
   (`WriteFailed`): the existing retry and backoff, and on unload or shutdown the existing recovery file. Its sockets
   still close 1009 with the quota reason. A refused final save after the last socket left is never dropped.
   Recovery files are not counted in usage (D-440.1); that is a known limit (one file per document, operator-visible).
3. Owner state (`invalid_before`, `released_total`, pendings) and the owner's cached usage are evicted together.
4. Upload and duplicate apply the path limit of D-444.5 (32 segments, 1024 bytes) to their destination.
5. The history byte cache forgets a project when the project is deleted (the delete route and guest cleanup).
6. A `statvfs` failure lets the free-disk and inode guard pass (fail open) with an ERROR log: refusing every write on
   a platform or mount that cannot report free space would be an outage; the account quota still applies.
7. Known limits, recorded: template copy prices the copy by raw file sizes, not blocks; one history entry larger
   than a project's budget (for example a pull touching hundreds of large text files) prunes all of that project's
   earlier history, by design (the entry just recorded is never pruned, D-446.6).
8. A final save that fails to write (`WriteFailed`) while the document unloads (GC or shutdown) writes a recovery
   file through the same path as 2 (pre-existing gap: only a guard timeout wrote one, so that text was lost).
   `write_recovery`'s WARN names the real cause: the guard timeout, a save refused by the quota, or a failed write.
Why: the cloud review of PR #34 (53247f9); 8 is the matching pre-existing gap found while fixing 2.
Applies to: QF1, QF2, WF1.

## D-448: Recovery files are bounded per owner (cloud re-check of PR #34)
Decision (amends D-447.2 and D-447.8):
1. Before a recovery file is written for a final save that the quota refused or that failed to write (the two unload
   paths of D-447), the server admits it: the owner's recovery bytes (every recovery file of every project the owner
   owns, under `DATA_DIR/recovery`) plus the new file must stay within `RECOVERY_OWNER_MAX_MB` (default 64, 0 =
   no cap), and the write must pass the free-disk and inode guard (on the file's size).
2. A new file larger than the cap on its own is skipped at once and nothing is deleted. When over the cap, that
   owner's oldest recovery files of the SAME project and path are deleted first (the new file
   holds that document's latest text). If still over, or the disk guard refuses, the file is not written and an
   ERROR names the project, the path and the reason. Recovery files of other paths are never evicted.
3. The guard-timeout recovery path (D-076) is unchanged: it is not a quota or write-failure path.
4. A failed `statvfs` (D-447.6) is logged at ERROR at most once a minute.
5. Known limits, recorded: a client that disconnects in the middle of an import can leave up to its write-budget's
   worth past the quota; empty-directory entries created as side effects are not priced individually.
Why: the cloud re-check of PR #34 showed that an account at its quota could make every unload of its large documents
write the whole text again as a new recovery file, outside the quota and the disk guard, until the disk filled.
Applies to: RQ1.
Amended (cloud final re-check of PR #34): recovery files written at runtime are not added to the RecoveryIndex
(`write_recovery` does not register them), so a newer recovery file of a path holds only its own session's edits on top
of the live text, never an older file's. Deleting the older file to make room (item 2) lost real unsaved edits: with
per-cycle markers, only the newest marker survived each cycle.
6. Replaces the eviction of item 2: the server never deletes an existing recovery file to make room. A new file that
   is larger than the cap on its own, that would take the owner past the cap, or that the disk guard refuses is not
   written; the existing files stay. The ERROR names the project, the path, the reason and the cause of the final
   save, and says that the edits since the last save are not kept on the server (a client closed with 1009 still has
   them in its tab).
7. Known limits, recorded: runtime recovery files are offered (D-202) only after the next start's scan, since they
   are not registered in the RecoveryIndex (registering them is out of scope); a collaborator's refused final save
   counts against the owner's cap (its file sits under the owner's project); an admission that fails to decide (a
   database or task error) writes the file without the cap; the admission lock is one per process and spans the
   write, so at shutdown the recovery fsyncs of all documents run one after another.
Applies to: RV1.

## D-229: The Node server is retired
The last cut-over step (7), done once production ran Rust and protocol v3 was merged. Removed:
`apps/server` (the Node server's code, tests and package), the root `Dockerfile` and `docker-entrypoint.sh` (the Node
image), CI's Node steps (server tests, server type-check, the Node image job and the Node half of the parity job, now
"Parity suite (Rust)"), `PARITY_TARGET=node`, and `tests/parity/test/compat/cross-server.test.ts`, which ran Node on a
database Rust had migrated. Moved: the CRDT bench to `tests/parity/crdt-bench/` (its Yjs idle-server row is no longer
measured; since removed, only the shapes the attack tests send are left, see `rust-server/docs/ws-limits.md`) and the
template test fixtures to `rust-server/tests/fixtures/templates/`. Compose builds `rust-server/Dockerfile`. The data path
(`/app/apps/server/data`, `WORKDIR /app/apps/server`) and the production volume are unchanged. A rollback is now to a
previous Rust image tag, no longer to Node. D-401's additive-only schema rule existed for the Node rollback; relaxing it
is now the owner's call (until then it still applies).
Later the harness lost the rest of the target choice of D-003 and D-005 (`PARITY_TARGET`, `TARGET` in the tests, the rows skipped on
Node, `UNIT_ONLY.md`, whose Rust unit tests all exist).

### Node bugs that Rust does not copy

- A malformed percent-encoded path on owner file routes: Node 500, Rust 400 `Invalid path`.
- `DELETE` of a folder: Node 500 and keeps it; Rust removes it recursively.
- Unknown `/api/*` and `/ws/*` paths in production: Node serves index.html; Rust answers 404.
- Malformed JSON bodies: Node 500; Rust 400.
- Static-file `Range` requests: a range that ends past the file is clamped (Node sends a 206 with a
  too-large Content-Length and a short body); an unsatisfiable range or a range on an empty file is
  416 with `Content-Range: bytes */<size>` (Node 500).
- Concurrency: Rust serialises writes per project (guest caps can't be raced) and runs GitHub
  syncs to completion if the client disconnects; Node got both for free from its single thread.
- A shared project (`GET /api/shared/{token}/project`) blanks `ownerId` and the three GitHub fields to null (D-430).
- `CORS_ORIGIN` is normalised once at start: a trailing slash, upper case or a default port no longer breaks the match (D-431).
- A file write with non-string content (`PUT` and `POST` file routes) answers 400 `Content must be a string`, not Node's 500 (D-432).
- Template seeding stats `TEMPLATES_DIR` (symlinks and bind mounts work), lets each entry fail alone and requires months 01-12 (D-433).
- Guest storage caps on HTTP file writes key on the project's owner being a guest, not on the requester (D-434).
- Re-linking a project to another repository or branch resets its sync sha, and GitHub push, pull and pull preview share a per-user limiter, 20 a minute and 300 an hour, answering 429 (D-437).

## D-430: The shared project route blanks the owner's id and GitHub fields (bug 6)
Decision: GET /api/shared/{token}/project answers the same body as before with ownerId, githubRepoFullName, githubBranch and githubLastSyncSha set to null, exactly as GET /api/templates/{slug}/project does (routes/templates.rs). The key set is unchanged and permission stays the link's. The owner and collaborators still see the real values on GET /api/projects/{id}; the web's shared view uses none of them (the toolbar hides GitHub for shared views). Node returns the owner's id and GitHub link to anyone holding the link (followups bug 6); the parity row in share/share-access.test.ts is target-aware.
Why: The link grants access to the document, not to the owner's account id or private repository name; the public template routes already blank the same four fields, so one rule covers both anonymous reads.

## D-431: CORS_ORIGIN is normalised once at start (bug 7)
Decision: config.rs normalises CORS_ORIGIN once at start (normalize_origin): trim whitespace, then trailing '/' characters; empty -> the default http://localhost:5173; '*' stays '*'; a value that parses as an http or https URL with no path beyond '/', no query, fragment or user info becomes the URL's ASCII origin (scheme and host lower-cased, default port dropped: 'https://App.Example:443/' -> 'https://app.example'); anything else is kept as trimmed and logged at WARN as not an origin. Both users of the value, the CORS middleware and the same-origin check, read the normalised value and do not change. Node compares the raw value, so 'https://app.example/' never matches; the parity rows in security/cors.test.ts are target-aware.
Why: Browsers send Origin as scheme://host[:port] with no slash, lower case and no default port; normalising at load fixes every comparison at once and keeps the hot path a string compare.

## D-432: A file write with non-string content is a 400 (bug 8)
Decision: PUT /api/projects/{id}/files/{path} answers 400 {"error":"Content must be a string"} for any content that is not a JSON string (absent, null, number, boolean, array, object) and writes nothing. POST /api/projects/{id}/files answers the same 400 for a truthy non-string content (non-zero number, true, array, object), checked before anything is created, directories included; falsy values (absent, null, 0, false, "") keep Node's meaning, an empty file. Same for every caller, guest or not. Node throws a TypeError (500); the rows in projects/write-checks.test.ts are target-aware. This amends D-031's 'Rust copies 500s for wrong-typed fields' for content on these two routes only. The edit in routes/projects.rs is limited to the three error sites (content_or_empty, the guest byte count, the PUT let-else) and their comments.
Why: A wrong-typed field is a client error; a 500 hides it in the logs as a server fault. Keeping falsy values as an empty file avoids changing any request that works today.

## D-433: Template seeding: stat the root, each entry fails alone, months 01-12
Decision: Rust's templates/seed.rs (1) checks TEMPLATES_DIR with stat (fs::metadata), so a symlinked or bind-mounted directory is used; entries inside stay lstat'ed (a symlinked template directory or file is still skipped); (2) lets each entry fail alone: an error on one entry (its lstat, the slug lookup, the manifest, the copy) is logged at WARN as 'Templates: skipping <slug>: <message>' and reported in invalid, and the rest are still seeded; an unreadable read_dir entry is logged and skipped; a root that cannot be listed is still an error the caller logs (the server starts without templates); (3) requires 'updated' to be YYYY-MM with a month 01-12. Node reports a symlinked root as not found, stops at the first entry error and accepts months 00-99; the rows in templates/seed.test.ts are target-aware. Bug 4 (deleted templates re-seeded) is left to the owner (since fixed: D-500).
Why: Followups 2b: production may bind-mount the templates, one broken template must not hide the others, and month 13 is not a date.

## D-434: Guest storage caps are keyed on the project's owner on every path
Decision: On the project's owner, on every write path. HTTP PUT and POST file writes apply the guest caps (5 MB per file, 20 MB per project) when the project's owner is a guest account (new guests::project_owner_is_guest), not when the requester is a guest. The WebSocket save already keys on the owner (ws/persist.rs over_guest_caps, owner re-checked on a cap hit) and does not change. The guest project-count cap (20) stays on the creating user, who is the new project's owner. Node keys HTTP on the requester; the rows in projects/write-checks.test.ts (a guest collaborator on a real user's project; a real collaborator on a guest's project) are target-aware. The edit in routes/projects.rs is two lines (put_file and create_file 'if s.is_guest {') plus the import.
Why: The caps limit what a guest account stores, and the bytes land in the owner's project. A WebSocket save is one snapshot of edits from every connected writer, so it has no single requester to key on; the owner is the only key both paths can share, and the account quota (D-440) uses it too. No normal flow changes: guests can neither join nor mint share links, so the two keys differ only through a collaborator row.

## D-435: Stage D and E parity: target-aware rows and inventory entries
Decision: Each Stage D fix keeps Node's behaviour in a target-aware row (if TARGET === "node" keeps Node's expectation exactly; the Rust branch has a comment citing the decision): share/share-access.test.ts (D-430), security/cors.test.ts (D-431), projects/write-checks.test.ts (D-432, D-434), templates/seed.test.ts (D-433). The quota rows are Rust only (describe.skipIf(TARGET !== "rust") with the servers started inside it): projects/quota.test.ts and ws/quota-save.test.ts. The parity inventory gets one row per difference (Status done; Notes 'Intentional difference' or 'Rust-only improvement' and the test file; the Counts line is not edited); the cut-over doc lists the five differences under 'Known differences on purpose' and the two variables under 'Operator environment'; rust-server/docs/ws-limits.md's variable table and docker-compose.yml get ACCOUNT_QUOTA_MB and MIN_FREE_DISK_MB (compose passes the names through only when set on the host).
Why: Same convention as D-406, so the parity suite stays green on both targets and every difference is findable.

## D-436: A newly seeded template's thumbnail renders once (from PR #28's CI)
Decision: `thumbnails/startup.test.ts` "seeding renders new templates' thumbnails" saw the Typst CLI run twice for one
newly seeded template on Rust. Leaf D5 finds which is true and does exactly one of: (a) the seed renders the thumbnail
and the project-changed notification it also sends renders it again (or two notifications within the debounce both
render): then seeding a template causes exactly one render (the seed's notification is the only trigger, or the
watcher coalesces a pending render for the same project); (b) the second render is legitimate (another template, or
a re-render after a later write the row itself makes): then the row counts renders per template id and asserts the
new template rendered once. The leaf's report states which, with the evidence.
Why: wasted CLI work at start-up, or a flaky row on CI.
Applies to: D5.

## D-437: Re-linking resets the sync point; the pull preview is rate-limited (review of PR #29)
Decision: (1) the GitHub link route (`routes/github.rs`), when it changes the repository or the branch of a project,
sets `github_last_sync_sha` to NULL in the same update, so the next auto-pull answers never-synced (D-411.4) instead of
merging against the old branch's tree; linking to the same repository and branch keeps it. (2) push, pull and `GET .../github/pull/preview` share a new per-user limiter, `github_sync_limit` in
`security/rate_limit.rs` (built like `share_mint_limit`): 20 a minute and 300 an hour per user
(`GITHUB_SYNC_PER_MINUTE`, `GITHUB_SYNC_PER_HOUR` constants), answering 429 `{"error":"Too many GitHub requests. Try
again shortly."}` with Retry-After. Auto-pull is not limited: it runs once per project open and answers early when there
is nothing to do. (Amended: no push/pull limiter existed to share. The owner chose to keep this limiter, 2026-12-18.)
Why: re-linking to another branch or fork that has the old sha made auto-pull follow the new branch for locally
unchanged files, deletions included; the preview hashes every local file and reads two trees per call.
Applies to: D6.
Amended (cloud review of PR #38): (3) the limiter is charged only once the caller's write access to the project is
established and the project is linked, right before the work that it guards. A request for a project that does not
exist (404), that the caller cannot write (403), or that is not linked (400) answers as before and spends nothing.
Before, any project id spent the caller's bucket, and since the preview is a GET and the session cookie is SameSite=Lax,
a hostile page could open it 300 times by top-level navigation and lock the caller out of push and pull for an hour.
Applies to: DL1.

## D-127 (amendment, D19): the read buffer shrinks only past twice a read and with little left
Review of the upstream PR (snapview/tungstenite-rs#588) found two costs in the first condition. A large pre-read part
holding many small frames replaced the buffer on every frame and copied the rest each time (4 MiB of 1 KiB frames: 794 ms
against 0.19 ms). And a saturated small-frame stream took the branch about once per ~132 KiB, because `bytes` doubles a
full buffer past 64 KiB. The buffer is now replaced only when its capacity before the split exceeds
max(2 x read size, 64 KiB) and the leftover is under one read. A large frame's leftover is under one read, so the
large-frame behaviour and the R7-TB memory numbers hold. A vendor test counts replacements for the many-small-frames case.

## D-214: Frames in flight are charged 8 x in the ledger, and the process in-flight cap follows the budget (D-117 status)
D-117's three items are all in the code (the earlier docs said otherwise). (1) A frame holding its in-flight permits is
charged `inflight_ledger_weight` (8, `YJS_INFLIGHT_LEDGER_WEIGHT`) x its length in the memory ledger
(`MemoryLedger::charge_weighted`); the charge rides in the frame's permit and leaves when the actor has dispatched the
frame. While a frame waits for permits its bytes count 1 x (D-089). (2) The process in-flight cap is
min(`YJS_PROCESS_INFLIGHT_BYTES` 256 MiB, memory budget / (2 x weight)): 96 MiB at the default 1536 MiB budget (D-126).
The socket cap stays 16 MiB and the document cap 32 MiB. (3) D-089 holds: only document estimates can refuse growth;
in-flight charges count toward the total, relief and the allocator trim. Tests: `ws/route/tests/r5_inflight.rs`.

## D-215: The scan's own vectors are counted in the ledger while a frame is scanned
The walk's vectors (the struct records, spans, sections, delete set and the ends map) report each capacity growth to a
callback; the actor adds it to a scan charge that is dropped when admission returns. It counts like in-flight bytes
(total, over-budget, relief, the trim) and never refuses growth (D-089). The in-flight weight stays 8: honest v2 frames
are then over-counted by about 2-4 x their text, which is conservative. Closes the D-108.3/D-109 gap.
The cost estimate's memory is announced to the same callback before the estimate runs: 800 bytes per new struct and per
new delete range (`cost::working_bytes`; the most measured is about 740). Without it a frame of 66,000 delete ranges, each
across two blocks of the document, held 6.7 x its charge (v3: 5.4 x), about 48 MB that nothing counted. Now
`tests/frame_memory.rs` holds the peak of every shape and size it sends below the charge. Not counted: the blocks one
conflict scan passes, which grow with the document and not with the frame; and the entries kept per client of the
document that a frame cuts, which matter only when a frame cuts the text of thousands of clients (estimated, not
measured: 1.5 x the charge, 16 MB at 57,400 clients, which take some 14,000 frames to build).

## D-216: A v3 binary frame is charged a multiple of its length
A v3 frame of 4-byte structs holds 2M structs in 8 MiB, under the scan cap, and expands to about 22 x the frame in
scan records, against the 8 x in-flight charge; v2 JSON needs at least 10 characters per such struct. So a binary frame
takes in-flight permits and ledger charge for its length x `YJS_BINARY_FRAME_FACTOR` (x the in-flight weight), which
bounds the structs in flight alike for both protocols. Text frames and the 1009 size check use the real length. Honest
v3 keystrokes are below the 512-byte permit floor (no change); multi-MB v3 restores wait longer under load and are never
refused (the charge is clamped to each cap). The factor's value is D-222.

## D-217: The document actor serves frames fairly across identities
Frames go to a FIFO per shed key (`budget::shed_key`, the key shedding and document caps use), served round robin, one
frame per turn; a socket's frames keep their order (a socket has one key). Control commands stop the pull and the
actor's own commands (timers, persist and recovery completions) run first. Barriers (Flush, LiveText, Discard,
Shutdown, Evict) first run every frame queued before them, so their meaning is unchanged; Detach first runs that
socket's queued frames; Attach runs at once. Ending the actor answers a pending control and drops queued frames. A key
with many tabs shares one turn. `fair_mailbox=0` (a test hook) gives FIFO for A/B rows. Gain: an honest keystroke waits
one frame per active key, not the whole queue.

## D-218: Apply slots are granted fairly across identities
Each apply slot was a FIFO mutex, so an identity with N documents on a slot got N turns per round. `FairLock`
(`ws/pool/fairlock.rs`) queues waiters per shed key, serves keys round robin and FIFO within a key, and is
cancellation-safe (a waiter dropped after its grant passes the lock on). Loads, drops, kills, shutdown and jobs with no
identity use the key "". `fair_slots=0` keeps FIFO for A/B rows.

## D-219: Small frames have their own in-flight lane
In-flight semaphores are FIFO, so a keystroke could wait behind queued 8 MiB acquires (N4). Frames of at most
`small_frame_bytes` (64 KiB) take their document and process permits from small-lane semaphores carved out of the caps
(small = cap / 8, main = cap - small, so the totals are unchanged: process 84 + 12 MiB, document 28 + 4 MiB at the
defaults). The socket semaphores and the 1,024-frame cap stay shared, so a socket's frames keep their order, and the
ledger charge is unchanged. Residual: many tiny frames can fill the small lane, and each still needs a frame permit and
pays at least 20 us of budget. `small_frame_bytes=0` disables the lane for A/B rows.

## D-220: Lag shedding, off by default
The process bucket refills cores x 700 ms/s of charged wall time; when the configured cores exceed what the process
really gets (cores 4 under the 1.6 CPU-s/s clamp, or a shared VPS), it does not go into debt before the box saturates
(D-128's first refusal at 30.1 s). A probe thread sleeps 20 ms in a loop and records how late it wakes; the median over
the last second goes to the budgets. When it stays at or above `YJS_SHED_LAG_MS` for 2 s, the process counts as
overloaded, but only for keys with expensive spend in the window (D-119.2's set); a cheap-only key is never shed for lag.
`YJS_SHED_LAG_MS` defaults to 0 (off); turning it on in production is the owner's call after the 2-core VPS
re-measurement (D-223). Failure modes: load from other services on a shared host sheds our heaviest expensive sender
(1013 "slow down", which the web client's W-1 does not count, D-133); Linux may show little lag, and then it never fires.

## D-221: The allocator trim is configurable, and the apply processes trim too
`YJS_TRIM_RELEASE_BYTES` (64 MiB) already set the main process's threshold. `YJS_TRIM_CHECK_MS` (10,000; an integer of
at least 1) sets the main process's check interval, and `YJS_TRIM_RELEASE_BYTES` is passed to the apply processes
(amends D-129.3's "MALLOC_ARENA_MAX only"), parsed there by the same rule. The 1 s minimum gap between trims stays a
constant. Linux only, as before.

## D-222: Binary frames are charged 4 x; the D-068.4 follow-ups are closed
Binary factor. D2 (`rust-server/tests/frame_memory.rs`) measured parse plus admission peaks with a counting allocator:
v2 keystroke 5.19 x, v2 install 6.09 x (D-117's 8 x holds for honest v2), v3 adversarial (8 MB of 4-byte structs)
28.07 x, v2 adversarial 16.38 x. So `YJS_BINARY_FRAME_FACTOR` defaults to 4: a binary frame is charged 4 x 8 = 32 x its
length (at least 28 x) in the in-flight permits, the waiting note and the ledger. With the 96 MiB process in-flight cap
about one adversarial 8 MB binary frame is admitted at a time, while honest keystrokes use the small-frame lane (D-219).
v2 adversarial frames' scan memory is covered by D-215.
D-068.4 follow-ups, all closed (docs only). (a) A cheaper v2 parse: no; v2 is a one-release legacy path, D-068.3's
reduced charge already shields v2 tabs, and v3 frames have no JSON. (b) Warming KnownDeletes at load: nothing to warm; a
document is loaded from its text on disk (no delete set) and the server never edits text after load, so KnownDeletes
always equals the deletes applied since load. (c) Batching yrs block-list inserts: no; the chunked block list made an
insert O(1,024) and v3 frames are incremental; only pastes and restores insert many blocks, and those are inside the
limits as measured.

## D-223: Stage D is re-measured with v3 typists
Honest typists in the latency rows are v3 (what the web client sends); one v2-typist run stays as the comparison with
D-128's 587 ms. Attackers and flooders stay v2 JSON (costlier per byte, so the stronger attack), and `attack.test.ts`
gains a pass of the same shapes with a v3 attacker. The parity suite's raw v3 client lives in `tests/parity/src/ws3.ts`.
The lag probe (D-220) is measured at cores 4 with `YJS_SHED_LAG_MS=25`. Unchanged, with reasons: `large_frame_ms` 25 (the
prediction does not depend on the wire; the PERF-1 rows recheck it), `YJS_V2_CHARGE` (v2 only, goes with v2),
`bytes_per_struct` (to be re-measured on Linux, D-128.2) and the in-flight weight 8 (D-222). Bounds are never widened:
if v3 still misses 400 ms, D-128 stays a known limit.

## D-227: Tombstones store path hashes; the rewrite runs off the runtime thread and outside the lock
Amends D-225. Tombstone entries are keyed by (project, SHA-256 of the canonical path), so a long path costs a fixed size
in the map and in each file line; `covers(project, path)` hashes the path and each of its ancestor folders. The file
format gains a version marker; an old file (path lines) still loads, hashing each path. The compaction rewrite takes a
snapshot of the map under the lock, releases it, and writes, fsyncs and renames on a blocking thread, with at most one
rewrite in flight; recording and checking never wait for the disk. Unit tests: a 3,000-character path costs what a short
one does, ancestors are covered by hash, an old file loads, a rewrite in progress does not block a check, and at most
one rewrite runs at a time.
Why: PR #28's re-review found that a rewrite of up to ~37 MB with long paths ran on the runtime thread while holding the
mutex every WebSocket open takes.

## D-228: A resume whose state vector is clearly behind skips the diff encode
Amends D-226. Before encoding a private diff, the server computes a lower bound on its size: the sum over the
document's clients of the clock units the state vector lacks (clients absent from it count from 0). Each missing unit
adds at least one byte to the diff, so when the bound exceeds `DIFF_SYNC_MAX_BYTES` the socket gets the shared full sync
at once, with no encode. Otherwise the diff is encoded and its size checked as D-226 says. Unit tests: `sv=AA` on a
document over 32 KiB never encodes a diff and gets `full:true`; a small gap still gets `full:false`.
Why: PR #30's final review found that `sv=AA` on a large document cost a full uncached encode on every connect.

## D-230: The attack rows test their claim whatever the runner's speed
Test only; `attack.test.ts` keeps real budgets (D-224). (1) "accumulated siblings 100 x 200": the claim is that the
attack is stopped and the other tabs keep their text. On a slow runner the costly-change budget can refuse before the
estimator does, so the sender's close may be 1013 with the document reset, "too costly" or "slow down"; the row accepts
any of those (and logs which) and keeps every check that other tabs keep their text. The estimator's integration-steps
refusal stays pinned by `validation.test.ts` and the `cost.rs` unit tests. (2) "the honest typist on another document":
the 2,200 ms bound is multiplied by a slowdown factor measured before the attack from a fixed CPU-bound workload in the
test process (the median of 5 runs against its value on the M1 release reference), clamped to [1, 4]. It is never
derived from the attack, and on the reference machine the bound is unchanged.

## D-231: On macOS the scan-expansion RSS row runs with MallocSpaceEfficient=1
The D-215 scan row of `resources-inflight.test.ts` (16 sockets, each sending one 2,000,000-struct frame) starts its
server with `MallocSpaceEfficient=1` on macOS only; the bound stays idle + budget x 1.6, and on Linux (CI, production)
the row runs with no allocator setting and must meet the same bound. No server change. Known limit: on macOS,
libmalloc's large-entry cache keeps freed large blocks resident. Measured: ps RSS peaks of 1.1-1.4 GB with at most one
frame scanning at a time (D-222 holds), live heap peaking at 323 MB, the ledger at 880 MB; afterwards vmmap showed 1.5 GB
of empty MALLOC_LARGE and 1.1 GB of empty MALLOC_REALLOC regions, and `malloc_zone_pressure_relief` did not release them.
With `MallocSpaceEfficient=1` or `MallocLargeCache=0` the peak is 160-245 MB. glibc returns allocations over its mmap
threshold with munmap, and the trim (D-123, D-221) handles the rest.

## D-128 (amendment, D14): Stage D's re-measurement; the latency limit stays
Stage D's release run (`rust-server/docs/ws-port.md`, "Measured") re-measured item 1
with v3 typists, the fair mailbox and apply slots and the small-frame lane (D-217 to D-219), under a harsher emulation
(2.76x one thread, 5.39x four threads). The cores 2 bound row is met: p99 144.0 ms. The cores 4 bound row is not:
p99 442.3 ms. The same-document flood bound row is not: p99 636.3 ms (1,721.8 ms with the fair mailbox and the small
lane off). No honest tab was closed in any row, and the first budget refusal came at 4.5-4.6 s at both core counts
(7.2 s and 30.1 s before). Item 1 therefore stays a known limit. Of its follow-ups, fair queueing in the apply slots and
the actor mailbox is done (D-217, D-218) and earlier shedding exists but is off by default (D-220); the re-measurement on
the real 2-core VPS remains, and it also decides lag shedding and `YJS_PROCESS_BUDGET_CORES`.
Watch item: in the same run, whole-state v2 typing on a V2_MAX document at 1x (I12a) had p99 426.6 ms against 82.7 ms
in round 4. The row has no p99 bound and the tab was never closed. It affects only v2 tabs, which go away when v2 is
removed (D-211).

## D-222 (amendment, PR #36 review): a frame waiting for its permits counts its real length
A frame read from the socket and waiting for its in-flight permits is not decoded yet, so it counts 1 x its length in
the ledger (D-089's waiting note), binary or text. The binary factor applies only once the frame holds its permits:
its permits and in-flight charge stay 4 x 8 x its length. Why: the review found that 48 waiting 8 MiB binary frames
counted as 1.5 GiB, which pushed the ledger over budget into relief churn while no memory had been spent. A route test
pins it (`r11_a_waiting_binary_frame_counts_its_length`).

## D-227 (amendment, PR #36 review): the rewrite cannot lose or strand a delete
The rewrite job folds the lines recorded meanwhile (`pending`) into its temp file outside the lock for at most 8
rounds. Then, holding the lock, it drains what is left into the temp file, renames, and clears the in-flight flag in
one critical section, so no record can land in `pending` after the last drain. On any failure (snapshot, append or
rename) every line taken for the temp file and anything still pending is appended to the live file. Why: the review
found three ways a delete could be lost on disk (D-206 after a restart): a record between the rename and clearing the
flag stayed in `pending` until the next rewrite; lines already in the temp file were dropped when the rename failed; and
a steady stream of deletes could keep the rename from ever happening, leaving them only in the `.tmp` file that
start-up never reads. Recording waits for the disk only during the final step, which writes at most what arrived
during the last fold round. A unit test checks that deletes recorded during a rewrite reach the file.

# Features (D-500 on)

## D-500: A deleted template stays deleted
Decision: `DELETE /api/projects/{id}` records the project's `template_slug`, if it has one, in the new table
`deleted_templates (slug)` (migration 3), in the transaction that deletes the row. Seeding treats a recorded slug as
present. Hiding a template (`is_template = 0`) records nothing: its row and slug stay, as before. Removing the row from
`deleted_templates` brings the template back at the next start; there is no route, setting or button for it.
A template deleted before this release comes back once at the next start and stays away once it is deleted again.
Why: seeding created every template whose slug no project had, so a deleted template returned at each restart. A
table only adds to the schema (D-401); an older server ignores it and seeds the template again. Closes bug 4, which
D-433 left open.

## D-501: A public link that shows only a project's PDF
Decision: `/pdf/{token}` answers with a stored PDF, shown in the browser (`inline`), with no page of ours around it.
1. The PDF is a copy that the web app compiles and uploads: `POST /api/projects/{id}/pdf-link` makes the link, `PUT`
   replaces the file behind it (404 when the link was removed, so a dialog left open can't bring it back). `GET` returns
   `{token, updatedAt}` or null, `DELETE` removes link and file. The compile loads every file from the server first: the
   worker's copies of files that aren't open may be old, and nobody would see that in what was published.
   Compiling for the visitor would hand out the sources; compiling on the server would run strangers' documents.
2. Its own table `pdf_links` (migration 4), one row per project. As a `share_links` row, an older server would take it
   for a normal link after a rollback and hand out the sources.
3. Who: the people who manage share links (`require_admin`), never guests. The link belongs to the project, not to the
   person who made it, so removing that person (D-408.3) leaves it: it gives no access to the project, and any
   remaining admin can remove it.
4. The file is `DATA_DIR/pdf/<project id>`, outside the project's directory, so it is in no file list, ZIP, push or
   history. The account's usage walk (D-440) adds it, one block at least, and an upload is charged to the uploader's
   write budget (D-322). Writes use the atomic rename and hold the project's lock until they end, even when the client
   leaves. Deleting the project or the account deletes the row (cascade) and then the file; a file whose removal
   fails, or whose project an older server deleted, stays on disk with no address that opens it.
5. Only a body starting with `%PDF-` is stored. The size limit is the 10 MiB every `/api/` request has: a larger one
   would need its own way past the body limit, which bounds memory for all requests.
6. The project's current name is the file name, and the only thing a visitor learns besides the PDF; the dialog says
   so. The answer is `application/pdf` with `nosniff`, `Cache-Control: no-store` (no copy outlives the link), `X-Robots-Tag:
   noindex` and `Referrer-Policy: no-referrer` (a link inside the PDF does not pass the address on). A removed and an
   unknown token get the same plain 404. The file is opened while the database is held, so an old token can't open
   the next link's file. The token is redacted in the request log like the others.
7. Reads are limited to 300 a minute per IP, before the token is looked up. The other anonymous share routes have no
   limit of their own; this one sends whole files. 300 leaves room for a class behind one address.

## D-502: The server says whose cursor it is, and who is there to see it
Decision:
1. A relayed `awareness` message carries `from` (the sender's socket number), `userId` (null without an account) and
   `name` (the account's display name, at most 64 characters; "Guest" without an account). The server writes all three
   over whatever the client sent. The other fields and the 64 KiB limit (D-056) are unchanged; the byte budget (D-078)
   counts the message as relayed.
2. The server keeps each socket's last relayed message of at most 3 KiB while someone else is in the file, and sends it to
   a socket that opens the file later. So nobody has to repeat a cursor for late joiners.
3. A new text message goes to v3 sockets only: `{"type":"peers","others":bool,"left"?:n}`. `others: true` goes to a socket
   that opens a file someone else has open, and to one that was alone until then; `others: false` to the one left
   alone. `left` names a `from` whose cursor is gone: its socket ended, or the same tab connected again before the
   server noticed that its old connection was lost. That old connection counts as nobody and its cursor messages are
   dropped.
4. v2 sockets get the relay only, with the sender on it, and can still send. A tab from before this change ignores both messages.
Known limit, until D-551: the server does not ping, so the cursor of a computer that vanished (sleep, lost network) and does not come
back stays until the proxy or the kernel gives up on the connection, as its avatar does.
Why: a client could show a cursor under someone else's name, and a client cannot tell from `presence`, which covers the
whole project and lists each person once, whether anybody else is in this file.

## D-503: Other people's cursors in the editor
Decision:
1. `cursors.ts` keeps the others' cursors of one collaboration and sends this tab's, as `{"type":"awareness","selection":
   {"anchor":p,"head":p}}`; `p` is the Yjs id `[client, clock]` of the character the cursor stands before, or null for
   the end of the text. `selection: null` means "no cursor here". This is our own small format: y-protocols, which
   y-codemirror.next would need for its cursors, is not installed, and the server already does what its clocks and
   timeouts are for (D-502).
2. A tab sends only while `peers` says that someone else is in the file, only when its cursor is not where it last said,
   and at most every 100 ms. Text still waiting to be sent goes first. A read-only tab sees cursors and shows none.
3. A message over 1,024 characters or with anything but two such positions is ignored, as is a position this text does not
   have. At most 30 cursors are kept; once one goes, the next person to move takes its place. Names are text, cut at 40
   characters.
4. Cursors are drawn in two CodeMirror layers, over and under the text, that take no clicks. They live in the bound
   extension, so a rebind or a file change starts with none; a closed socket forgets them all. Nothing here touches the
   Y.Text, the undo history or the unsaved state.
5. The name shows when a cursor moves after a second of rest, and fades after two. Reduced motion skips the fade.
   Colours come from a fixed list of eight, by person, taking the next free one; the eight work on light and dark.
Limits: a cursor outside the drawn part of the file is not hinted at, and a cursor's owner is not marked in the avatars.

## D-504: A history group keeps the texts before and after it
Decision (amends D-204, D-443.1, D-444.3, D-445, D-446.6; the grouping of D-014 and D-039; replaces D-322.4):
1. An entry is one group's change to one file (a pull: to several). Instead of a diff it points to the text before and
   the text after (`before_id`, `after_id`), which `history_texts` stores zlib-compressed and once per project, found by
   SHA-256. The diff is made when someone looks. A save that goes on from the text the group's last entry ended with
   only replaces that entry's "after".
2. When somebody else saved the file in between, the group gets a further entry, and its earlier one is turned into
   its diff: a group shows only its own person's changes, and people typing at once cost a diff per turn, not a text. An
   entry whose diff would be over 256 KiB keeps its texts.
3. A group closes five minutes after its first save (before: after its last), and a save that leaves the file less than
   half as long starts a new one, since only the texts at a group's ends can come back. So
   do an upload over a file, and a PUT that replaces typing no save had written yet.
4. A diff is stored as before (at most 256 KiB, D-445) for a text with U+FFFD, and for new texts that take more than a
   quarter of the project's budget. What was too large to keep, now or before, the panel says is missing.
5. Migration 5 only adds: the table, two columns of `edit_history_files`, `edit_history.last_edit_at` and indexes. Old
   entries keep their diffs; a group shows all of them. An older server still runs on the schema: it shows new entries
   without a diff, and the texts of entries it deletes go when a project's history is next counted.
6. The byte count of D-446.6 includes the compressed texts. The estimate of D-446.5 stays: a passed write counts for
   30 s, and charging the whole text would refuse saves of large files that change little.
7. The flush before an outside write, and a reload, answer once the document's queued history is written, or after 5 s, so that
   the write's entry comes after the typing it replaced.
8. A guest's upload or duplicate counts the project's history once, as every other write does (D-443.3), not twice.
9. At most two requests compute a group's diffs at a time, each for about a second; others wait up to 10 s, then get a 503.
A very large file keeps less history than before: 64 MB hold about 40 groups of a 5 MB one, a few hours of steady writing.
Compared with diffs plus a full text now and then, on 5 MB of paper text with 60 saves in five minutes: 5 KB a group
against about 50 KB for a 20 KB document, 1.5 MB against 50 KB plus the full texts for a 5 MB one; 0.1 ms and 50 ms a save.
Why: the panel could show only one save's diff of a group, and no old text could be put together again.

## D-505: A text of the history can be put back
Decision:
1. `POST /api/projects/<id>/history/revert {path, text}` writes a kept text of the project (named by its SHA-256, which
   the group's detail gives as `before` and `after`) into the file. It is called revert in the code because "restore"
   there means unsaved typing that comes back over the socket.
2. It is a save like any other (D-300, D-301): under the project lock, unsaved typing goes to the disk and the history first,
   the path, guest, quota and disk checks are those of a file save, and open tabs get the text. The file keeps the line
   endings it has now; a file that was gone comes back with "\n".
3. It gets an entry and a group of its own, source `revert`. So undoing it is putting back the version before it,
   or deleting a file that was gone. What the same person types next starts a new group. When the file already has the
   text, line endings aside, nothing is written or recorded.
4. Whoever may write to the project can do it, signed in or as its guest owner. Share-link visitors cannot: they do not
   see the history either.
5. The panel offers the version after a group and the one before it. If something else changed the file in the middle of
   a group, "before" is the text before the group's last part, and the panel says so.
6. A folder, or a file where one of the path's folders was, or a file that is no longer text, is a 409 that says what to do; a text pruned meanwhile is a 404.
Limits: entries from before D-504 and texts D-504.4 does not keep have a diff only. Deleting a folder records no
entries for its files, and a full GitHub pull none for the texts it replaces; what those files held comes back only as far as
earlier entries kept it (both until D-511).
Why: the history showed a lost text without giving it back.

## D-506: Files the browser compiler can't be given are named
1. `BINARY_EXTS` (routes/project_read.rs; the web app's copy in fileKinds.ts) also has `.wasm` and `.cbor`: Typst's `plugin()` and
   `cbor()` read them, and as text their bytes were changed on the way. By D-309 no socket opens them as text either.
2. `files-all` still leaves out binary files over 5 MB. It now lists them (`tooLarge`) with the limit (`maxBinaryBytes`). The
   compiler worker drops an older, smaller copy of them, and rewords Typst's "failed to load file (access denied)", for the
   preview and Download PDF. Typst doesn't say which file it means, nor whether it exists, so the message says that the file
   doesn't exist or is one of those left out, and names them.

## D-507: Edits through a share link are in the history
Decision:
1. What somebody types through a write link without an account is recorded like other edits, with no user; the panel calls
   the author "Someone with the share link". Before, a save with nobody else typing in it was not recorded.
2. All such edits of a project share one open group (D-504.3), whoever made them: telling the visitors apart would need
   something stored about them, or a new group with its own texts at every reconnect. No address, session, link or token goes into the history.
3. An entry has no user for no other reason: accounts are not deleted, and signing in moves a guest's entries to the
   account. Only a guest gone after 30 days leaves entries without a user in other people's projects, and got into those by a
   share link.
4. Visitors' entries count towards the project's history budget and the owner's storage like others. When the budget is
   passed, theirs are deleted first, so a visitor without an account cannot push out the owner's history. Somebody signed
   in, a guest account too, who uses the link counts as an account: their entries carry their name, and D-511.3 says whose go first.
Limits: when several people type between two saves, the entry names the first of them, visitors now included; so a
visitor's words can stand under an account's name, or the other way round.
(D-550 names them all; whose words are whose, the entry still doesn't say.)
Why: the owner could not see, or put back, what a link had let somebody change.

## D-508: A load that failed is tried again, and is not an error in the document
Decision:
1. `retryLater` (apps/web/src/lib/retryLater.ts) tries again after 2 s, then after longer pauses up to 30 s, and at once when the
   browser is online again or the page comes to the front. The preview and the editor both use it.
2. When the compiler, its fonts, the renderer or the project's files could not be loaded, the worker's reply says so (`notLoaded`).
   The preview then shows that it is still loading, and nothing under Errors. The next try gets a new worker, because Safari can
   remember a failed import. For the same reason the renderer's script is part of the page's own. The Noto Sans faces are still left
   out when the server doesn't have them, but not when the connection failed.
3. A file is the active one as soon as it is opened, and `activeFileContent` is null until its text is there. Until then there is no
   editor, collaboration or save for it. Before, a text that didn't load became "": the server refused to save over the file with it
   (D-320), but the editor showed it, what was typed into it was not saved, and it went into PDFs. A file the server says is gone (404) is
   closed and the file list read again.
4. When the page's own script took over 0.25 s to download, the compiler, fonts and renderer wait for the open file's text. Otherwise they
   start with the project's request, as before.
Limits: a try starts the files that didn't arrive whole from the beginning; those that did come from the browser's cache. A request
that hangs is tried again only when the browser gives up on it. The preview also keeps trying when the cause is not the connection; the
reason is in the browser's console. A project that can't be loaded at all still shows its page with Retry.
Why: on a phone with a weak signal, one cut left the preview empty and an error for good.

## D-510: PDFs of a project are shown in the editor pane
Decision: a PDF opened from the file list is fetched and shown in an `<iframe>`, by the browser's own viewer. The blob's type is always
`application/pdf`, so a file that is really HTML only gives the viewer's error. "Open" shows it in a new tab, and is the only way where a page can't
show a PDF: no `navigator.pdfViewerEnabled`, and iPhones and iPads, which claim it but show the first page only. No PDF library. A file
whose size changes in the file list is loaded again.
Limits: the `<iframe>` has no `sandbox`, because Chrome's viewer doesn't load in one. So in Chrome a link clicked in the PDF opens in the editor's own tab;
Back returns. A script in a PDF runs inside the viewer, without the page's rights, and can show a message box. The tab from "Open" shows a blob that
is gone once another file is opened, so it can't be reloaded then. A new version of exactly the same size is not noticed.

## D-509: The preview draws PDF and SVG figures from the image itself
Decision:
1. `patches/@myriaddreamin__typst-ts-renderer.patch` (`pnpm patch`) changes the renderer's JavaScript glue. The compiler turns a PDF
   figure into an SVG; the renderer copied every SVG into a bitmap of the SVG's own size, about 300 x 200 px, and drew that scaled up.
   Now the bitmap is 1 x 1 px and only stands in for the SVG, which the browser draws anew at each page's scale.
2. An SVG over 250 kB (some 600 shapes) is still copied, to 2 megapixels, or 1 when the device reports 4 GB of memory or less, or reports none
   and has a touch screen. Drawing one with 20,000 shapes takes about 0.1 s, which would come with every keystroke, and an SVG that is
   kept takes about 15 times its size in memory. A copy shown at less than half its size is halved in steps first: Firefox and Safari
   lose thin lines otherwise.
3. An SVG that Typst reads and the browser doesn't (compressed, `.svgz`) is left blank. Before, one stopped the preview until the page was reloaded.
Why not a larger bitmap for all: at 2 megapixels, forty figures take 320 MB. Forty ordinary plots (38 kB of SVG each) now take no more memory than before.
Limits: the renderer never frees an image, so forty SVGs that are over 250 kB do take those 320 MB, up to a third more when shown small, half on a
phone. Each new version of such a figure adds its 8 to 11 MB until the page is reloaded. A small SVG with heavy filters is drawn anew with every keystroke on its page. An SVG with neither a size
nor a `viewBox` was drawn too small and still is, now depending on the zoom; the PDF has it at the right size. With a new version of
the renderer the install fails until the patch is made again, unless it still fits; `svgFigures.test.ts` says whether it does its job.

## D-511: What a pull or a deleted folder removes stays in the history, and nobody pushes out the entries of others
Decision (amends D-009 on the manual pull, D-444.1, D-446.6, D-504, D-505, D-507.4):
1. Deleting a folder records each of its files as deleted, and a full GitHub pull records what it does: files replaced, removed and
   new, with their texts. Files it leaves as they are are not in the entry; before, every text file was, as created. Both are recorded before
   the files change, so a crash or a full disk halfway loses nothing. A failure to record is logged and stops neither: on a full disk, deleting must work.
2. One entry stays bounded: it reads at most 64 MiB of text, and adds at most a quarter of the budget in texts (D-504.4) and as much
   again in diffs. Files that lose something come before new ones, and small before large, so what doesn't fit is the largest. The
   panel says how much is missing, text that isn't UTF-8 included.
3. When the budget is passed, entries of visitors without an account go first, as before. Then it is the oldest entry of whoever
   holds more, the owner or everybody else with an account, until the history is back at 90 %. So somebody with a write link cannot push out the
   owner's history, and an owner who writes a lot doesn't erase the co-authors'; each side keeps nearly half. Before, accounts went by age alone.
   If the side that holds more has only the new entry left, the others give up nothing for it: the history is over its budget
   until entries of that side or of visitors can go. The same holds for a visitor's new entry. Every prune reads the sizes of the
   whole history once.
Limits: everybody but the owner joins through a link, so co-authors can't be told from visitors with an account: one of those can still push out
another's entries. A text and what replaced it are kept together or not at all; if only one of the two is UTF-8, that one is kept and the
panel shows no diff. What somebody types into a file of the folder in the moment between the record and the
delete is lost, as it was. A pull that merges (D-411) records as before; what it removes is in the repository.
Why: both removed text for good, and one link was enough to empty a project's history.

## D-513: Download PDF asks only for the figures it doesn't have
Decision (amends D-506):
1. `files-all` gives each binary file a `version` (inode, size and time of the last write). With `?binaries=listed` it leaves their contents out.
   For a PDF the worker takes that list, keeps the binary files it has in the same version and gets the others from the file
   route, one after the other, each with the 40 s that all of them had together. Texts still all come with the list, as they can be
   newer on the server. The preview loads everything at once, as before.
2. Files that are gone from the list are taken out of the compiler, for the preview too.
3. A file left with edits the server hasn't saved, because the live connection is down, is compiled as it was left.
4. A figure whose header says PDF 2.0 is given to the compiler as 1.7. Typst 0.14 refuses it by the header alone; what the figure
   holds is copied either way. A version in the file's catalog (`/Version/2.0`) is left as it is and still stops the download.
Limits: the compiler can't say which files a document uses before it has compiled, so the first load of a project still has all of them. A new
figure that takes the line over 40 s stops publishing, and a download then has the older files, with the note. A download may take five minutes in
all, and the preview waits meanwhile; figures that arrived are kept for the next try.
Why: tens of megabytes of figures made every download on a slow line time out, though the page had them.

## D-520: Lists from GitHub come in pages, and a refused sign-in or a used-up limit says so
Decision:
1. `GET /api/github/repos` takes `?page=` and asks GitHub for 100 repositories a page, the most it gives. The web loads a page more when the list is
   short or scrolled near its end (`PagedList`). A search looks through the loaded names and goes on loading while it leaves the list short, so it finds
   any repository. The import dialog and the GitHub panel use the same list. Amends D-414.
2. When GitHub answers 401, or 403 or 429 about its rate limit, every GitHub route gives a sentence that says what to do: as the error of a 502, or
   where that route puts GitHub's own message. Before, it was "Internal Server Error" or "Cannot access repository". The account settings have a
   "Reconnect" link, the way back for both kinds of account: an email account that signs in with GitHub instead gets a new, empty account.
3. Linking a project uses the repository's default branch, not always `main`.
Why not GitHub's search: it can't be limited to the repositories an account can reach (only to named owners), and has its own limit of 30 a minute.
Limits: the end is a page that brings nothing new, so every full read costs a call more. A repository updated while the pages are read can be
missed until the list is opened again. A search for a name that isn't there reads every page, 30 calls for 3,000 repositories, of the 5,000 an hour an account has.

## D-521: Switching a project to another branch is a pull of that branch
Decision:
1. `GET /api/github/repos/{owner}/{repo}/branches?page=` lists branch names, 100 a page. The import dialog, the form that links a project and the
   GitHub panel choose from it (`BranchField`). `GET .../check` takes `?branch=`.
2. `GET .../pull/preview?branch=` and `branch` in the body of `POST .../pull` pull another branch: the same staged download, the same question and the
   same checks under the lock as D-410 and D-415. The branch and the last sync are written in one UPDATE after the files. Until then the
   project stays on its branch, so a cancelled or failed switch changes nothing. Linking anew would forget the last sync first (D-437) and ask about every file.
3. Files that are as they were at the last sync are on GitHub and are replaced without a question. Not when the branch they were pushed to is gone from
   GitHub: then every file that would be lost is listed.
4. Push, pull and auto-pull read the link again once they hold the project's lock (`lock_linked`). When it is another repository or branch by
   then, they do nothing: 412 (an auto-pull reports it as its error), and the panel shows the new state. Before, a push that waited for a switch would have found the old branch
   unmoved and replaced its files with the new branch's. Linking takes the lock too. An auto-pull also stops when somebody else synced meanwhile.
5. A pull clears the last sync after its download and before it touches a file. If the server stops in between, or a file can't be written, the
   project counts as never pulled (D-411.4, D-415.3) until it is pulled again. This narrows the gap of D-415.7.
6. The web no longer has its answer for a server without the preview route (D-410.4); every version since has the route.
7. A pull saves the open documents and looks at the files a second time after its download, before it replaces any: 409 when one changed, and the
   panel asks again. An auto-pull does the same and counts a changed file as a conflict. What a switch replaces or removes is recorded like that of a pull (D-511). Before, text typed during the download was replaced (D-301),
   and lost when its file isn't on the other branch.
8. Only the owner switches the branch, as only the owner links. A push names the branch the panel shows, and is refused with 412 when the project is on another.
Limits: a branch that was force-pushed since the last sync is not noticed; its old files count as pushed, as in a plain pull.

## D-522: A push shows its changes first
Decision:
1. `GET .../github/push/preview` lists the files a push would send, as `{"files": [{"path", "diffType": "create"|"modify"|"delete", "unifiedDiff",
   "tooLarge"}], "skipped"}`. It compares with the last sync, which both kinds of push are based on (the branch's head when the project was never
   pulled), leaves out what differs only in its line endings (D-905), and has the limits and checks of a pull preview (D-437).
2. "Push…" in the panel opens a dialog (`PushDialog`) with the files, the history's diff view, the commit message and "Push".
3. The diffs come in the same answer: the first 100 files, up to 256 KiB each and 8 MiB together, in the history's slots and time (`text_diffs`). A diff needs the
   old text, which is a request to GitHub per changed or deleted file, and most of these the push itself makes for the line endings (D-905). A file that
   isn't text, is larger, comes later or couldn't be read from GitHub is listed without a diff, so that this never stands in the way of a push.
Limits: a push sends the files as they are when "Push" is clicked, so what somebody else typed, uploaded or deleted while the dialog was open goes
with it. The base can move as well when a project that was never pulled is pushed to a new branch: it is the head at that moment.

## D-523: Imports from GitHub run in the background
Decision:
1. `POST /api/github/import` checks what it did before (access, quota, project limit), then answers 202 with the project's id and fetches the files on
   a task of its own. A running import is a row of `github_imports` (migration 7). `GET /api/github/imports` lists the account's; the documents page
   shows them and asks every 1.5 s while one runs.
2. The project does not exist until it is whole: its row, its file rows, its last sync and the removal of the import's row are one transaction,
   after the files are in place. So no route needs to know about unfinished projects, and nobody can type in one. The storage reservation is held until then.
3. A failed import removes its files and keeps its row with the error, until it is dismissed or the same repository is imported again.
   What GitHub or a check said is shown; an error of the server itself is only logged, and the row says that something went wrong.
4. At start, an import that was running counts as failed. Its folder is removed only when no project has its id. The clean-up never deletes a project.
5. Running imports count towards the project limit, and an account runs at most three at a time.
6. The page opens the document of the import that was started on it, when it is still open by then.
Why not a mark on `projects`: every route and the live connection would have to refuse projects that have it.
Limits: a running import can't be cancelled, and one that failed starts from the beginning. Each file is a request to GitHub, of the 5,000 an hour
an account has. A tab that was opened before the update goes to the project at once and doesn't find it until the import is done.

## D-524: A file list that GitHub cuts short is refused everywhere
GitHub answers a recursive tree with at most 100,000 entries or 7 MB and marks a longer one `truncated: true`.
Decision: the client's `get_tree` is the one place that reads a file list, and there a cut list is an error: "GitHub lists only part of this
repository, because it has too many files. It can't be imported or synced." So the check in the import dialog, the import, the pull, the
auto-pull (either of its two lists), both previews and the push all stop before they write anything. Before, the check showed too small numbers and
the push worked with the part it got: it left out a deletion, and lost the line endings of a file it didn't find. Amends D-415.4 (its message).
Why the rest isn't read folder by folder: a list is cut only at tens of thousands of files, and an import asks GitHub for each file, of 5,000
requests an hour. Such an import could never end. A push or an auto-pull of a project that was linked while the repository was smaller would need
fewer requests, but is refused as well: one rule. A repository of more than about 5,000 files fails on the hourly limit for the same reason. Downloading
the repository as one archive would solve both, if anybody needs it.

## D-512: A document's Yjs state is kept over restarts
Decision:
1. The state is in `DATA_DIR/live/<projectId>/<path>`, from the moment a document is opened (`rust-server/src/ws/journal.rs`). The file
   starts with the lineage, who owns which client ids and the state; every change since is appended before anyone is told of it. So after
   a restart a tab meets the same document: it merges, and keeps its undo and its place. The web client needed no change. A file on disk
   per document instead of a table: no migration, and nothing to read when it is missing.
2. **Deleting the file is always safe.** The next open then builds the document from its text under a new lineage, as before. That is what
   happens to a file that can't be read or written, that has grown by 64 MB without a quiet save, or that was not closed when the machine itself went
   down (its last changes may never have reached the disk). A reset (1013) drops it too.
3. The text on disk stays the truth. `SAVING` and `SAVED` marks stand around each write of the text, so an open can tell a text the
   server wrote itself from one changed outside. The server's own: unsaved changes go on. Changed outside: everything is replayed, then
   the document is made equal to the disk's text, as `reload` does, and what was not saved goes to History (D-315.3).
4. A kill leaves unsaved changes in the file. The next start opens those documents, saves and closes them before it serves (`Collab::settle`), so nothing reads
   an old text. It gives them 20 s, then serves; requests for a project that is not done wait. A document is marked before it
   is tried. If the start dies on it, the next one moves its state to `DATA_DIR/live-aside/`, logs an error and uses the text.
5. With nobody connected, the state is dropped if nobody ever changed the document, or if it has over 100,000 pieces or 2,000 client ids.
6. A moved file takes its state along, a copy starts afresh, a deleted one loses it. That of a file a pull removes goes at the next start. The states count towards the account's storage.
7. The time these writes take is charged to nobody, the process budget included: a slow disk, or somebody else who writes a lot, is not the typist's
   doing, and a process in debt would close the honest person who spent most. How much gets written is bounded by the checks on the frame before it.
   A slow write does hold the document up, as nobody is told of a change before it is in the file.
Limits: the seqs of saves are still lost with a restart, so a tab sends again what it has; the server has it and changes nothing. A position in
the state (a comment's anchor) is good only as long as the state is, so whoever stores one needs the words as well. What two people type while the server is
down is merged, but only if their document was open or edited when it went.
An outside change is put into the document letter by letter where it differs, as `reload` does, so what somebody types in the same place meanwhile can land inside a word of it.
Cost (release build, on the VPS, v2 sockets): a first open takes up to 23 ms longer, for writing the file. Opening again takes as long as before for 100 kB without
edits, 94 ms instead of 54 for 1 MB, and 525 ms instead of 69 for 1 MB with 50,000 scattered insertions. Memory grows by the same 50 MiB for 30 open documents.

## D-530: A project's fonts are used
Decision:
1. The preview and Download PDF are both made by the browser's compiler, so both ignored a project's fonts. Whenever the worker mounts the
   project's files, it gives the compiler the project's `.ttf`, `.otf` and `.ttc` files, then the app's own fonts (`workers/projectFonts.ts`). As with
   Typst's `--font-path`, a project's font wins over the app's of the same name, and can stand in for letters the chosen font lacks.
   When the file list shows a font added, removed or with another size, the preview compiles again, in Manual mode too.
2. The font menu lists the families under the names the compiler reads from the files, which are the names `#set text(font: ...)` takes.
3. The compiler copies a font's bytes only when a document uses the font. This goes for the app's fonts too.
4. Fonts up to 10 MB are used; other binary files stay at 5 MB (D-506). 10 MB is what an upload may have. Up to 24 MB the compiler doesn't mind: a
   page is drawn 1.0 s after the reload without a font, and after 2.0 s with one of 10 MB. The line decides: 10 MB take 22 s at 5 Mbit/s,
   16 MB take 36 s.
5. A font that is too large or can't be read is named in a notice, for those who can edit. One whose tables go past the end of
   the file counts as unreadable: the compiler would pass over them and leave gaps for the letters. Typst doesn't read WOFF, so the notice comes for
   that too.
6. Of 2,400 fonts damaged at random, none stopped the preview. Some stop a PDF, a few by crashing the compiler. The message then
   names the project's fonts in use, and the preview gets a new worker, as after any crash. A collection that says it has over 256 fonts
   counts as unreadable: with one wrong byte the compiler went through billions, for 16 seconds.
Limits: a damaged font that draws wrong letters is not noticed. Replacing a font by one of the same size shows at the next compile. A font
that someone else uploads shows here once this tab loads the file list again, as with images. Each time a font in use is replaced, the
compiler keeps the old one's bytes until the page is reloaded. The pictures of templates in the gallery are made by the server, without the
template's own fonts; no template has any.

## D-531: The app's fonts load when a document uses them, and the compiler is packed smaller
Decision:
1. What the compiler reads from the app's 21 font files (names, styles, letters) is in the bundle (`infos.json`, 3 kB packed), so it can choose a font
   without having the file. It asks for the file in the middle of a compile, and the worker then loads it while the compile waits
   (`workers/appFonts.ts`). Libertinus Serif Regular and Bold, which nearly every document has, load along with the compiler. Once a page is
   drawn, the six more that `_emph_`, `` `raw` `` and `$math$` need follow, so that typing these doesn't wait and works offline.
2. When a font can't be loaded, the compiler takes another. That result is thrown away: the page shown stays, the preview says that it is
   still loading and tries again, and a PDF fails with the font's name. To ask for a font again, the compiler has to be given all fonts anew, and it
   never frees the ones it had, some 3 MB each time. So a retry first loads the missing font by itself. Without it, only a changed text is
   compiled, as it may no longer need the font, and at most fifty times.
3. The compiler is packed with brotli at its highest level: 7.2 MB instead of 8.1. That adds about a minute to a web build.
Measured in Chromium with an empty cache, with a proxy that lets through 700 kB/s and adds 60 ms, before and after:

| | before | after |
|---|---|---|
| first visit, all files | 14.2 MB, 5.2 of it fonts | 10.2 MB, 2.1 of it fonts |
| page drawn, plain text | 21.8 s | 13.6 s |
| page drawn, with math | 21.7 s | 15.1 s |
| page drawn, Noto Sans | 21.7 s | 13.7 s |
| page drawn, plain text, at 200 kB/s and 100 ms | 73 s | 44 s |
| page drawn, plain text, no limit | 1.6 s | 1.3 to 1.7 s |

The text to edit shows at the same time as before, and a later visit is no slower.
Limits: offline, a document that starts to use a font this browser hasn't loaded keeps its old page until the connection is back: New Computer
Modern as text, Noto Sans, math in bold text, and signs like ✓, which come from a math font.

## D-540: Comments on text, on the server
Decision:
1. One table, `comments`. A row without `thread_id` starts a thread and has its file, its place and its words; the others are replies.
   Rows go with the project. Ids are never used again.
2. The place is an anchor, `{lineage, start, end}`: the Yjs ids of the first and last character, in the document of that lineage (D-512). An
   anchor is good only as long as that document's state is, so the words are stored too, with up to 64 characters on each side. The browser sets
   both, and the server checks only their form: who can send a wrong anchor can also change the text. A tab that finds a passage elsewhere, or
   finds it changed, stores its new anchor and words (`PATCH` with both). How it finds one is the app's decision, D-541.
3. Who could open an editing socket may read and write comments, by the same function (`authorize_ws`): a write link is enough, a view link, an
   invitation and somebody removed get 403. Only the author changes a comment. The author deletes it, but a thread with replies of others only an
   owner or admin can delete. Visitors without an account can't be told apart, so theirs can only be deleted by an owner or admin.
4. The socket says only which thread changed, `{"type":"comments","thread":id|null}` (null: any), and only to sockets that may edit. The tab then
   reads it over HTTP, and reads all after each sync. So rights are checked at every read, and a tab that was away misses nothing.
5. A reply reopens its thread. Resolving names the last comment the person has seen; if there is a newer one the answer is 409 `new_reply`.
   So resolving never hides an unread reply, whichever comes first. Deleting doesn't ask: an owner or admin can delete a thread with a new reply.
6. Limits: 2,000 characters a comment, 2,000 for its words, 1,000 comments a project and 500 of one author, all guests and
   visitors without an account being one. Each write is charged to the write budget (D-322). The bytes count towards the owner's storage. They also count
   when a file is saved to a guest's project, though a project that is full still takes comments.
7. A moved file takes its comments along. Those of a deleted file stay, and are there when it is put back under the same name. A copied file or project, a project
   made from a template and the zip have none. A guest who signs in keeps theirs; a deleted account's stay without a name.
Limits: an older server ignores the table; a file moved while one runs leaves its comments under the old name. What replaces a deleted file
under the same name gets that file's comments in its list.

## D-541: Comments on text, in the app
Decision:
1. A passage is found by its anchor while the document has the anchor's lineage: from its first to its last character, or what is left between them.
   Text typed inside belongs to it, text typed at its edges doesn't. With nothing left there is no mark, and the thread stays in the list.
2. When its first character is gone, what somebody put in that place would count as inside. So then only the end of it that is also in the stored words
   is marked. With 2,000 characters more than its words it isn't taken from the anchor at all: an outside change can put a chapter between two characters.
3. Under another lineage, or with nothing left, it is found by its words: only where they stand together with the text that was around them, once in the
   file, and with at least 64 characters of such text (or if it is the whole file). Anything less certain gets no mark: none is better than one on the wrong text.
4. A tab stores a new anchor when the old one doesn't lead there for everybody. That is so for a new lineage, and after an undo of a deletion: Yjs
   gives the text new ids, and only the tab that undid it knows which. Only a tab that has edited the document does it. Until then the words lead there as
   well, and a document nobody changes has a new lineage each time it is opened, which would be a write for every comment.
5. A tab that opens a file and finds a whole passage that reads differently than its stored words stores the new ones. So they are as fresh as the last opening.
6. All threads are found in one walk over the document's pieces, half a second after typing stops. Until then the marks move with the text. The list is in the
   file pane, as GitHub is, with the open file's threads first and in the order of its text. Comments are shown as plain text.
Limits: a passage whose first word is replaced keeps its mark only from the next word on. If the text of a passage or near it was changed since the file was
last opened, and the document then gets a new lineage, the mark is lost for good. So it is when, right after a new lineage, the one who changes a passage
leaves the file within half a second. What is being written stays when the list is closed, but is lost with the page, and a reply when somebody deletes
its thread. A comment covers at most 2,000 characters of a longer selection. On Windows with a German keyboard Ctrl+Alt+M types µ; the button in the
format bar does the same as the shortcut.

## D-550: A history entry names everybody who typed in it
Decision (amends D-507's limits):
1. When several people type between two saves, the entry stays the first one's: grouping (D-504.3), whose entries are pruned first
   (D-507.4, D-511.3) and the byte count work as before. The others are in a table of their own, `edit_history_editors` (migration 8),
   and the history's lists give their names as `others`. The panel shows "Ann, Bo". A visitor is "Someone with the share link" once, however many there were.
2. Signing in moves a guest's name along (D-507.3). An account that is gone before its typing is recorded counts as a visitor; before,
   the whole entry was lost. So what a guest typed in the last seconds before signing in, or goes on typing in a tab opened before it, is a visitor's.
3. An older server ignores the table; the foreign keys empty it when that server deletes entries or accounts.
Limits: the entry doesn't say who typed which words. Entries from before name the first only. The rows, some 50 bytes per
further person and entry, are not in the byte count.
Why: words stood under the name of somebody who had not written them.

## D-551: The cursor of a lost connection goes within a minute
Decision (ends D-502's known limit):
1. A socket whose cursor others can see is pinged every 15 s. Browsers answer by themselves, unless the system has suspended the tab. Any message
   counts as an answer. After three pings without one the others are told that the cursor left, and the socket is closed 1013
   "Connection lost; reconnect". So a cursor goes 45 to 60 s after the last sign of life; the avatar once the closed connection is dropped, up to 30 s later.
2. A poor line that is silent for less than 45 s changes nothing, so cursors don't flicker. After a longer silence the tab reconnects, merges as after
   any drop, and its cursor is back.
3. Only sockets with a cursor are pinged: a tab that is alone, one that is still loading a large document and a reader cost nothing and are never cut.
   A socket that has a ping to answer is asked on without its cursor too: its tab may be back on a new connection, and the ping would keep the old one.
Before, nothing asked: with somebody else typing, the unsent data was tried again for about 15 minutes (Linux's `tcp_retries2`); in a quiet
file the proxy's TCP keepalive ended it after some 2.5 minutes. Both are the defaults of Linux and Go, not measured on the live site.
Limits: the avatar of a vanished tab without a cursor stays as long as before. A tab that needs more than 45 s for one message, up or down, is cut once.
Why closing and not only hiding the cursor: a ping nobody acknowledges is unsent data as well, and would keep a quiet connection for 15 minutes instead of 2.5.

## D-552: A log line that can't be written is dropped
The logger runs with `log_internal_errors(false)`. Its default is to report such a line on stderr, and that panics when stderr is closed
too: any task that logged then ended, the one that handles signals among them, so SIGTERM did nothing.

## D-554: A thumbnail that ran out of time is tried again twice
After one minute, then after ten, through the same debounce as a change; a change whose debounce is running takes the retry's place.
Before, a template whose first render hit `THUMBNAIL_TIMEOUT_MS` on a busy machine had no picture until its files changed or the server started again.
Only a timeout is retried, as any other error would come again. Two tries, as a template that is simply too slow holds up the queue for the whole timeout each time.
Not a setting. A restart forgets the pending retry; start-up schedules missing pictures itself, an outdated one waits for the next change.

## D-561: Export: some pages, or a PDF standard
Decision:
1. Download PDF stays one click for the whole document as PDF 1.7. More > "Export as PDF, PNG or SVG" is the dialog that was there for images, now with
   PDF first. Its script loads when it is opened.
2. Pages are written as before (`1-3, 5`, `4-`, `-2`; nothing means all) and count from the first page, whatever number is printed on it, as in Typst's
   `--pages`. For a PDF the worker checks them against the text it exports, not against the preview, which can be older in Manual mode. A page
   that doesn't exist is an error with the number of pages; nothing is left out without a word.
3. One standard at a time, all that Typst 0.14.2 has. PDF/A-2u is recommended: like 2b it keeps the look, and its text can be searched. Typst's
   manual advises it over 2b too. The "a" levels want a description for every image and formula, so few documents pass as they are.
4. A document that breaks the standard gives no file. The dialog stays open with Typst's reason, hint, file and line. Every PDF error has the
   file and line now, and says how many more there are after five.
5. When Typst stops with "internal error: parent group" (a table or figure that breaks near floating ones), the PDF is made again without tags. A PDF
   without them reads the same but is worse for screen readers; before, there was none at all. PDF/UA-1 and PDF/A-1a, -2a and -3a need tags, so
   there the error says that instead. They also need the whole document (D-560).
6. The PDF behind a public link (D-501) stays the whole document without a standard.
7. While the preview waits for a click after a crash (D-563), only Download PDF is there; the dialog comes with the preview.
First visit: 1.1 kB more of 7.6 MB of scripts and compiler (compiler +1.5, its worker +0.6, page script -1.0), packed.
Not checked: the files with a PDF/A or PDF/UA validator. That they conform rests on Typst's own checks.

## D-562: The Typst that draws thumbnails gets 1 GB of memory
Why: with `measure(body)` where `measure(it.body)` was meant, in a template's `show figure` rule, two figures are enough for Typst to grow without end.
It takes a gigabyte in about a second, and the 20 s timeout came far too late: a run like it stopped the whole machine.
1. `RLIMIT_AS` = 1 GB. The CLI is a static build that reserves little more than it uses. Smallest limit that still gave a picture: the templates
   63 to 79 MB, the same with 64 threads 199, a 48-megapixel photo 231, 210,000 words with 300 formulas and tables 613.
2. The log says "needed more than 1024 MB of memory". It is not tried again (D-554): it would come again.
3. No core file (`RLIMIT_CORE` = 0): Typst aborts at the limit, and the file would land in the project's folder.
4. Set with `prlimit` from the server once Typst runs, not between fork and exec, where little is allowed. Typst is far from the limit by then.
`templates/check.sh` compiles every template within the same limit, and the slip, so a new Typst that needs more or aborts with other words is noticed.
Limits: Linux only. Not a setting. The preview in the browser has no such limit.

## D-563: After a compile that ended the tab, the next one waits for a click
Why: a document can make Typst take memory without end (D-562 has an example). Where the tab has less than the compiler's own limit of 4 GB, the whole
tab dies. The first compile starts by itself, in Manual mode too, so it died again about a second after each opening, and nobody could mend the document.
1. `localStorage` has a mark for the document while the worker compiles, for a PDF too. Any answer takes it away, as do a timeout and leaving the page.
   It is set when the worker has the compiler and the project's files, so a tab closed while these load leaves none.
2. If the mark is there when the document is opened, nothing compiles by itself: not the first compile, not typing in Live mode, not a new font. Where the
   preview would be, it says why, with a Compile button. After a click on Compile, or Ctrl+Enter, everything is as before.
   That compile takes the editor's text over the server's, which may not have the last words yet and would end the tab again.
3. A project, a share link and a template each have a mark of their own. Without storage nothing changes.
4. A crash that the page survives says "The compiler crashed. It may have run out of memory. …" instead of "unreachable". The compiler's words are in the console.
Tried in Chromium held to 1.6 GB: the tab dies 1.7 s after the first opening, the next one stays, and the line can be mended.
Limits: a wrong mark, from a tab the system closed or a second tab in the middle of a compile, costs one click. Each browser finds out for itself, by one crash.
A mark that is lost, as when a second tab gets its answer meanwhile, costs one more crash.
The mark goes when the worker answers. A tab that dies after that, while the preview draws a very long document, leaves none and compiles again at the next opening.

## D-570: The preview's compiler forgets what it no longer needs
Why: typing filled its memory. Typst keeps every result (`comemo`), the compiler every version of a text, and typst.ts never frees the snapshot
a compile was made from. A document of 294 pages took 40 MB per letter; after 77 the 4 GB were full, the compiler died ("unreachable"), and there
was no preview for 9 s. At 491 pages with formulas and tables Download PDF failed after fewer than 20 compiles, in three runs of three.
After each compile, once its result or error is sent (`compilerMemory.ts`):
1. The snapshot is freed. Without this the next point frees only half.
2. Results that the last 30 compiles didn't use are dropped (`evict`, D-560), from 1 GB on those the last 2 didn't use.
   Compiles that end with an error don't count, up to ten in a row: Typst stops at a wrong word or an open bracket before it uses any result, so after a
   few letters of a half-typed formula all results would go, and the next good letter took 10 s at 491 pages. Not without an end, as an error found
   during layout (a missing label) leaves results as a good compile does.
   Nor does a compile of an unchanged text, like a PDF: it takes the stored document whole, and what it consists of would grow old unused.
3. After 120 million letters given to the compiler, about 550 MB (up to twice that in Chinese or Japanese), the old versions of all texts are dropped (`evict_sources`).
Measured in Chromium on the 4-core server, memory of the whole tab: 97 pages 0.64 GB opened, 1.15 after 80 letters; 294 pages 1.05 and 1.67 (before: 3.5 after 60, then the crash);
491 pages with formulas 2.1 and 2.87, level from letter 90 to 130. In plain text a letter takes as long as before (0.8 s at 294 pages). With formulas
and tables it takes 2.1 s instead of 1.7 at 491 pages, from the letter on at which old results are first dropped, and with every number tried in point 2.
Price: the first letter in a part that was left for longer lays that part out anew. A part is what stands between page breaks. In the test documents it is
the whole text after the contents: 1.5 s at 97 pages, 5 s at 294, 9 s at 491, once, instead of 0.3, 1 and 2.4. Every number does this, as typing always
is many compiles; a higher one only makes it rarer, hence 30 while there is room. Typst's own `watch` has 10; here 10 still filled the memory at 491 pages.
After point 3 one compile may take as long as the first. With everything in one file it didn't; with the text in an included file it did.
An older compiler has neither method, and the app works with it as before.
