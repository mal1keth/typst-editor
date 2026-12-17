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
worktree's copy: `bash /Users/z/prog/typst-editor/.claude/worktrees/feat-phase-r-rust-660236/.swarm/cargo.sh
both` from its own worktree root (the script builds the worktree it is run from).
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

## D-045: An oversized declared body is drained (bounded) before the 413 (CI flake at 818f13e)
**Context:** `security/body-limit.test.ts` "rejects an oversized body before authentication" failed once in CI
against Rust (EPIPE, no response after 5 s); Node passed. Rust answered 413 from `limit_api_bodies`
without reading the body; hyper then closed the connection with unread bytes in the receive buffer,
and that close sends a TCP RST that can destroy the 413 before the client reads it. Node's http
server dumps (reads and discards) an unread request body after the response, so its clients always
read the 413. Browsers and proxies that send the body before reading the response hit the same race.
**Decision:** fix the server, not the test. When the declared Content-Length is over the cap:
- with `Expect: 100-continue`, answer 413 at once without polling the body (hyper then never sends 100,
  so the client never sends the body);
- otherwise read and discard the body until it ends, the declared length is consumed, 64 MiB has
  been read, or 10 s have passed (whichever comes first), then answer the same 413. A client that
  exceeds the bound gets the 413 and a close, the same as today.
The chunked over-cap path (no Content-Length, cut off by `Limited`) is unchanged; its test already
retries resets, and browsers send Content-Length.

## D-046: The Rust WebSocket port bounds the bytes an update will move, before applying it
**Context:** `rust-server/docs/yrs-deletesplits.md` (YP-1). yrs's cost on split-heavy frames is driven by
**bytes moved**, not ranges: (a) the string term, Σ over cuts of the bytes the split copies (unpatched
yrs 0.28.2: the containing block's bytes right of the cut; with the D-047 patch: min(left, right));
(b) the list term, Σ over block insertions of 24 B × the blocks after the insertion index in that
client's block list (shared with Yjs; the inFrameDeleteSplits shape). Measured k ≈ 28-80 ps/byte on
the M1 Pro (80 is the worst fit). Ranges alone mispredict by orders of magnitude.
**Decision (for the port; nothing is built now):**
1. Before applying a frame, the port estimates `bytes_moved = string_term + list_term` without
   mutating the doc: decode the delete set and the struct headers (O(ranges + structs)), locate each
   cut with the block list's binary search on the current doc (O(ranges · log blocks)), count structs
   the same frame creates per client first (deletes may hit them), multiply UTF-16 clocks by up to 3
   for bytes. The string term uses the formula for the yrs actually linked (patched or not).
2. Threshold: the frame's predicted CPU, `bytes_moved × 80 ps`, must fit the same per-frame budget as
   #14's cost limits (whatever #14 merges with), i.e. `bytes_moved ≤ budget_ms × 1.25·10⁷`. A frame
   over the bound is refused exactly as #14 refuses an over-cost frame. #14's other Yjs-calibrated
   terms are ported too, and every threshold is re-measured against yrs, not copied.
3. The bound is a first line, not a substitute for the killable worker: apply still runs in a
   separate process with a deadline (yrs's `apply_update` cannot be cancelled and a thread cannot be
   killed), because an estimator can be wrong in ways an attacker finds first.
4. A parity-style test for the port feeds every attack shape of `measure-apply-cost.ts` and asserts
   each is either applied within budget or refused, never applied over budget.

## D-047: Carry a yrs patch as a vendored crate under `[patch.crates-io]`
**Decision:** vendor yrs 0.28.2 exactly as published on crates.io (= y-crdt commit 1c77e8b, path `yrs`)
into `rust-server/vendor/yrs/`, committed pristine first, then the patch as its own commit, wired with
`[patch.crates-io] yrs = { path = "vendor/yrs" }`. The dependency line stays `yrs = "0.28.2"`. The
patch (YP-1 §4: SplittableString gets a live-start offset; a split copies the smaller side) is also kept
as `rust-server/vendor/yrs-split-smaller-side.patch` for upstreaming. yrs's own tests must pass with the
patch (same pass set as pristine). When upstream ships the fix, drop the vendor dir and the patch entry.
Nothing is published without Adi's go-ahead.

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

## D-063: History diffs follow jsdiff up to 256 KiB; Phase C's single hunk applies above (HD-1)
HD-1 found that Phase C's `filePatch` (trim the common prefix and suffix, then run jsdiff on the middle plus
3 context lines) is **not** createPatch-identical on inputs with repeated lines: 2 of 151 vectors differ
("fuzz long 3" and "fuzz long 4"). Node on main, the parity reference, runs plain jsdiff, and Phase C is not
on main. **Decision (option b):**
- a middle (after trimming the common prefix and suffix) over 256 KiB, counted in UTF-16 code units, gets
  Phase C's single whole-middle hunk, byte-identical to Phase C;
- otherwise run the full jsdiff algorithm on the whole file, byte-identical to createPatch (D-028), with
  jsdiff's 100 ms timeout translated as a CPU bound.

A timed-out diff, possible only on pathological inputs, may differ from Node, which has no timeout. That is
an unpinned intentional difference. Phase C's small-middle trim is not translated.

## D-064: With the patched yrs, deleteSplits is cheap and must be ACCEPTED (corrects WS-09's brief)
WS-09's brief said `deleteSplits(500k)` must exceed its limit through the string term. That was wrong. With
D-047's patch, ascending cuts copy only the 1-char left side, so D-046.1's patched string term gives
bytes_moved ≈ 1,000,000 for 500k ranges. That is linear and about 3,000× under `max_bytes_moved`, matching
the measured 278 ms. The required tests:
- `deleteSplits(500k)` is under every limit, with bytes_moved within a small constant of the cut count;
  over a socket, it is accepted and applied within the deadline;
- `inFrameDeleteSplits(50k)` stays over the limit through the list term;
- an honest typing frame is far under every limit.

The D-046 "deleteSplits bound" is met by the patch and the patched string formula. The unpatched formula
(Σ (B − c)) is not used.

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

## D-066: Correction to D-064, and the close order on a kill (from WS-SOCK's findings)
1. **The range-count cap stays.** `max_new_ranges` is 250,000, copied from Phase C (K3). The D-047 patch fixed
   yrs's *cost* on many ranges; it did not make attack-sized frames acceptable. `deleteSplits(500k)` has
   500,000 new ranges, so `validate::admit` refuses it by count, cheaply and before any apply, exactly as
   Phase C does. D-064's "must be ACCEPTED" was wrong for that size. What D-064 must still show:
   - the string term is linear (bytes_moved ≈ 2 × ranges, far under `max_bytes_moved`);
   - a deleteSplits frame **under** the count cap (for example 100k ranges) is accepted and applied
     within the deadline. Tests on the debug parity build raise the apply deadline with YJS_TEST_LIMITS;
     the release-build timing is WS-13's job.
2. **The close order on a kill.** When the apply deadline kills a frame, every socket on that document,
   the sender included, is closed with §3.5's reason: "Document reset; reconnect" when the reset is allowed
   (D-051), otherwise 1013 "Update too costly to apply; reconnect" for the sender. The budget charge
   (D-062, K2) is applied **after** the closes, so it affects the sender's next connect or frames, not
   this close's reason. Today the charge runs first and the sender sees "slow down"; WS-11b fixes it in
   frames.rs and tightens the apply-process test.

## D-067: SQLite `synchronous=NORMAL`, matching Node (from CI-2)
Rust's bundled SQLite runs WAL at `synchronous=FULL`, so every commit costs an fsync. Node's better-sqlite3 is
built with `SQLITE_DEFAULT_WAL_SYNCHRONOUS=1` and runs at NORMAL, which is what production runs today. FULL
made multi-commit windows milliseconds wide on Linux (the CI-2 torn read) and adds an fsync to every
production commit. **Decision:** add `PRAGMA synchronous = NORMAL` to D-017's PRAGMA list. WAL with NORMAL
survives an application crash, and like Node today it can lose the last commits on a power loss. That is the
same durability as current production, so this is parity, not a reduction. CI-2's atomic history entry stays
regardless (one IMMEDIATE transaction per entry). Node's own non-atomic recordEdit is left alone (frozen;
its gap is under a millisecond).

## D-068: Resolving WS-13's calibration conflicts: never refuse honest work, even on a 4× slower machine
WS-13 found that Phase C's rules can't all hold on yrs. Honest replace-alls apply in 112-205 ms on the M1
(4× = up to 822 ms), but the 250 ms deadline and the bytes-moved and merge limits that fit it refuse them,
and under v2 a refusal resets the document. In v2 each keystroke frame carries the whole document: on a
V2_MAX document that is about 47-56 ms of JSON parse plus scan, which the copied session budgets throttle
after about 26 s of typing at 1×, or 2 s at 4×. The owner's rule (coordinating session): limits must not
refuse honest work on a machine 2-4× slower. **Decisions:**
1. **Apply deadline 2,000 ms** (was 250). Honest work fits at more than 4× slowdown. The C2 rules then hold:
   `max_bytes_moved` = 2.5 × 10¹⁰ (≥ 2 × honest 2.35 × 10¹⁰; 2 s ÷ 30.3 ps/B = 6.6 × 10¹⁰) and
   `max_merge_moves` = 6 × 10⁸ (≥ 2 × honest 5.5 × 10⁸; 2 s ÷ 0.405 ns = 4.9 × 10⁹). Other limits keep
   WS-13's values. An attack frame can now burn up to 2 s of **apply-process** CPU before the kill
   (D-048: the server's main loop and other documents' actors are not blocked). The first kill costs the
   identity a full budget, and the second starts the 5-minute cooldown (D-062, K2).
2. **`YJS_MEMORY_BUDGET_MB` default 1536** (was 1024; C5 needs 1,524 MiB for 2 at HARD plus 8 at V2_MAX). It
   is configurable, and the cut-over sizes it to the VPS. Relief (unload idle, drop mirrors, refuse growth)
   handles pressure.
3. **v2 budget charging.** The session and identity budgets are charged a frame's reduce + estimate + apply
   time, not the JSON parse and scan of v2's whole-state frame, which the protocol makes every honest
   client pay. A frame that carries **no new content** after reduction (a repeated state) is charged its
   full time, parse and scan included. The process-wide budget (AB:42-43) still charges every frame's full
   time and sheds load when the server as a whole is overloaded. Node v2 in production today has no budget
   at all.
4. **Follow-ups, not in wave B:** a cheaper v2 frame parse (27 ms per 7.8 MB of JSON today); a yrs patch
   that batches block-list inserts (honest replace-all is list-term-bound), with D-047 as precedent; and
   warming KnownDeletes at load (the first frame re-sends every delete range).

## D-069: D-068 is approved, with two conditions (coordinating session, 2026-12-17)
1. **Tunable in production:** `YJS_APPLY_DEADLINE_MS` (default 2000), `YJS_MEMORY_BUDGET_MB` (default 1536) and
   `YJS_V2_CHARGE` (`reduced` by default, or `full` for the strict Phase C charging) are real env vars (WS-13b).
   Their defaults are documented in `docs/phase-r-cutover.md` (WS-14), so the posture can be tightened on the
   VPS without a rebuild. If Adi prefers the strict posture, the switch is `YJS_APPLY_DEADLINE_MS=250` plus
   `YJS_V2_CHARGE=full`.
2. **WS-14 measures the 2 s case under a VPS-like 4× slowdown.** During a sustained attack in which several
   identities hit the deadline and keep the apply processes busy, honest documents on other apply processes
   keep their keystroke round trip within the stated bound. Process-wide shedding must kick in before a
   4-core VPS saturates.

## D-070: The process-wide budget scales with the cores the server has (from WS-13b)
Phase C's process bucket (AB:42-43: capacity 10,000 ms, refill 700 ms/s) budgets Node's **single** event-loop
thread: 700 ms/s is 70% of one core. The Rust server spreads frames over many threads (per-document actors and
apply processes), so a single-core figure sheds honest load far too early. WS-13b measured a lone honest
typist on a V2_MAX document at 4× slowdown using about 1,100 ms/s of whole-frame time, which is shed after
about 25 s. **Decision:** the process bucket's refill and capacity are Phase C's values × the number of cores
the server may use (`std::thread::available_parallelism`, the same source as `YJS_APPLY_WORKERS` auto). On a
4-core VPS that is 2,800 ms/s and 40,000 ms. `YJS_PROCESS_BUDGET_CORES` overrides the multiplier (an integer
≥ 1, D-022 rules) so the VPS can tighten it. Shedding then starts at about 70% of the machine's CPU, which is
what Phase C intended for its one thread. WS-14 checks that shedding begins before saturation (D-069.2).
WS-13b's `validate::admit_timed` addition (timing the scan inside admit) is accepted.
**D-070 addendum (coordinating session):** the VPS is shared with other services (a Signal bot, the MCP connector,
agent tmux jobs). So the cut-over doc recommends setting `YJS_PROCESS_BUDGET_CORES=2` explicitly on the 4-core
VPS, rather than relying on detection. WS-14's sustained-attack test reports honest latency at budget cores 2
and 4, so the value can be picked from numbers.

## D-071 to D-080: The WS review fixes (plan `rust-server/docs/ws-review-fixes-plan.md`), decided 2026-12-17
The independent review of 001b6c6 (1 Critical, 12 Important, 8 Minor) is answered by the plan's proposals,
**accepted as recommended**:
- **D-071 (C1)** Frame memory is bounded by back-pressure per socket, per document and per process (FramePermit
  in DocCmd::Frame). Sizes are checked before any parse. Every frame is charged, awareness and ignored frames
  included, and the memory is counted in the ledger.
- **D-072 (I1)** An actor's death (a panic) closes all of its document's sockets with 1011. Origin clocks of
  2³¹ or more are refused (the cost.rs:613 panic).
- **D-073 (I2)** One canonical path per file, applied in route `prepare` and in every Collab entry point, which
  also fixes the HTTP callers. Canonicalisation keeps `..` segments, so the safety checks still refuse them.
- **D-074 (I3), option C** Cost strikes per account: only an account's first strike in 5 minutes resets the
  document; a second within 5 minutes closes only the sender (1013) and starts its cooldown. *User-visible:*
  a tab that sends two costly frames within 5 minutes is disconnected without resetting the others.
- **D-075 (I4)** A close is enforced the way Node's `ws` closeTimeout does it: a socket not closed by the peer
  30 s after our close frame is dropped. There is no other write timeout.
- **D-076 (I6)** On shutdown, a final save waits at most 1 s for the project guard, then writes without it, so
  edits beat a stuck GitHub sync. The pool is shut down after the saves. *Risk:* a concurrent sync write could
  interleave; it is logged.
- **D-077 (I8)** Anonymous link sockets are charged to their own identity `links:<minter>`, so link holders
  can never cool the owner down.
- **D-078 (I9, I10)** Syncs are charged (R8, the handover). Awareness relay is limited by a per-account byte
  bucket (8 MiB burst); oversized awareness frames are dropped, not closed, which keeps the parity rows.
- **D-079 (I11)** Revoking a share link closes its open sockets with 1013. No route removes a collaborator,
  so there is nothing else to revoke.
- **D-080** The new in-flight caps (per socket, document and process) and the awareness bucket are tunable
  through env vars, like D-069. Their defaults go in the cut-over doc.

Minors: M1-M5 are fixed in the leaves the plan names. M6 and M8 go to the cut-over doc, and M7 is split as
the plan says. WS-14 restarts after wave 2, with the I12 items the plan gives it. Its brief gains
`.github/workflows/ci.yml` and `tests/parity/src/server.ts` for the release-build run.

## D-076 amended (coordinating session): shutdown never writes the live file without the guard
A GitHub pull holds the project guard while it wipes and rewrites the project folder, so an unguarded write can
be lost or interleaved. **Replacement for D-076:** on shutdown, a final save waits at most 1 s for the project
guard. If it gets the guard, it writes normally. If not:
1. It writes the dirty document's text to `DATA_DIR/recovery/<projectId>/<encoded path>.<unix-ms timestamp>.typ`,
   outside the project tree and atomically (a temp file in the same directory, fsync, then rename), with one WARN
   log line naming the project, the file and the recovery path. The encoded path is the canonical path
   (D-073) with `/` escaped so it's a single filename. The live file is not touched.
2. On the next start, the server scans `DATA_DIR/recovery/` and logs one WARN line per recovery file (project,
   file, path, age). Recording a History entry or notice is a later improvement, not needed now.

The test: a dirty document while the project guard is held by another task, then SIGTERM (or Collab::flush_all
with shutdown). The recovery file must exist with the document's text, and the live file must be byte-for-byte
unchanged. A second test checks that the startup scan logs it. D-074, D-078 and D-080 are approved as recorded.

## D-081: The joining socket's own presence list is exempt from the send rule (from RF-02)
The joiner's initial sync is queued unchecked (O4, as in Node), and on a large document that sync alone exceeds
`sync_buffer_bytes`. Applying `send_checked` to the joiner's own presence list therefore closed honest sockets with
1013 SEND_BUFFER_FULL: 6 parity rows failed, all pinned on Node, which never applies the send rule to a joiner's
initial messages. **Decision:** the joiner's own presence list goes out unchecked, like its sync. Broadcasts to
other members, and leave broadcasts, use `send_checked`. This is a translation of Node's behaviour.

**D-068 confirmed (coordinating session, relaying Adi: "u choose for now, can improve later"):** the 2 s default stands; the strict posture stays one env change away. Re-tightening after the yrs-replace-all patch is a separate decision here.

## D-082: Apply deadline 600 ms, and D-064's inFrameDeleteSplits requirement is superseded (from EST-1)
EST-1 recalibrated on the chunked block list (two exclusive runs). The largest must-accept honest apply is
35.5 ms at 1× and 142 ms at 4× (undo select-all, 50k-edit doc). Phase C's C7 rule (deadline ≥ 4 × the largest
honest apply at 4×) needs at least 569 ms. The slowest attack the recalibrated limits admit is wideDelete(1.5M)
at 109 ms (435 ms at 4×). **Decisions:**
1. **Default `YJS_APPLY_DEADLINE_MS` = 600** (was 2000, D-068.1). It meets C7 with a 4.2× margin at 4× (the first
   honest kill would come at about 16× slowdown), and it is 3.3× tighter than 2 s, as the coordinating session
   asked. It stays env-tunable (D-069).
2. **D-064's "inFrameDeleteSplits(50k) stays over the limit through the list term" is superseded.** On the
   chunked list that shape is linear (36 ms; estimate 1.43e9, under max_bytes_moved 4.9e9), and C2 needs
   max_bytes_moved ≥ 1.57e9, so no valid limit refuses it. Its tests now assert: under every limit, and applied
   within the deadline. A list-term refusal test moves to a shape that really is over: inFrameDeleteSplits(150k),
   if its measured estimate is above the limit; otherwise the test is dropped with a note.
3. **The kill tests** in apply-process.test.ts use an attack that the chunked list doesn't speed up: a last-to-first
   replace-all over a fresh 1 MB document (6.6 s), with cost limits lifted in those tests so the deadline is what
   stops it. descendingOriginSplits(50k) (3.3 s) is the fallback.
4. EST-1's other recalibrated values stand:
   - max_bytes_moved 4.9e9, max_merge_moves 1.8e8, max_covered 1.7e6, max_integration_steps 1e6;
   - bytes_per_struct 191;
   - the new `bytes_scanned` term (SCAN_WEIGHT 64), which refuses the last-to-first replace-all and
     descendingOriginSplits.

## D-083 to D-090: WS review round 2 (plan `rust-server/docs/ws-review-fixes-plan-2.md`), decided 2026-12-17
The re-verification of 7736dc1 (N0 Critical, N1-N10) is answered by the plan's proposals, **accepted as
recommended**:
- **D-083 (N0, N9)** Every frame has a floor cost: at least 512 permits; at most 1,024 frames in flight per
  socket; a 20 µs minimum charge (Rust-only). Spend records are bucketed in 100 ms slots, O(1) per identity.
  This amends D-071.1/.2/.4.
- **D-084 (N2)** Once shutdown starts, every save waiting for a project guard has a bounded wait (Live, GC,
  Reset and Compact endings too), through `PersistDeps.shutdown`. It amends "D-076 amended".
- **D-085 (N7, N8)** Recovery file names are hashed when long, with a sidecar holding the full path. `.tmp`
  leftovers are reported, directories are fsynced, files expire after 30 days (logged), and a project's
  recovery files are deleted with the project.
- **D-086 (N3, N6)** Budget identities are per link token, with a cap of 4× per minter across its links.
  Read-only links get separate `read:` identities, and their connects are gated. **Replaces D-077.**
  Holders of the same link share that link's cooldown: the link is the unit of trust.
- **D-087 (N5)** A presence broadcast closes a member only past `sync_buffer_bytes` plus what that member's own
  connect queued, so tabs still downloading are never closed by another tab's join. **Replaces D-081.** Memory
  stays bounded, unlike Node's no-check.
- **D-088 (N1, N10)** No frame is applied after a revoke: revoked links are remembered, the reader's `select!`
  is biased, and the actor drops queued frames from revoked sockets. Amends D-079.
- **D-089 (N10, E3)** The ledger counts frames waiting for permits; only documents can refuse growth. Another
  tenant's in-flight bytes never tip refuses_growth for your document.
- **D-090 (D-080)** The env var names for the in-flight caps and the awareness bucket, as the plan lists them.
  RF2-06 runs after EST-1 merges.

Also amended as the plan states: D-074 (strikes keyed per D-086), D-078.1 and D-071.*.
**Follow-up, not now:** a per-identity socket cap (M8) goes in the cut-over doc.

**D-083..D-090 approved as recorded (coordinating session), judgement calls included.** Added ask: the cut-over doc's operator section says exactly how to find and restore a recovery file (a one-line command) and how the owner learns that one exists (WS-14 attempt 3).

## D-091: The fourth yrs patch (split offset) and what it changes for EST-1
The `yrs/split-str-offset` @ 790cbed patch (`yrs-split-offset.patch`, applied after the other three): `Item::split_off`
and `trim` pass the UTF-16 length, so an ASCII cut is O(1) and a non-ASCII walk starts from the nearer end.
A last-to-first replace-all at 10k goes from 6.4 s to 10.3 ms; descendingOriginSplits(50k) from 3.3 s to 27 ms.
**Decisions (EST-1 attempt 2):**
1. EST-1's `bytes_scanned` term is dropped. The string term Σ min(left, right) already bounds walk plus copy
   (within about 2×).
2. Each block's string term is scaled by ceil(log2(cuts + 1)), so bisecting cut orders stay bounded. This is
   checked against a fixture.
3. The kill tests use a test-only apply delay, `YJS_TEST_APPLY_DELAY_MS`, read by the worker only under
   `cfg(debug_assertions)`, instead of a slow real shape. The kill machinery stays covered deterministically.
4. D-082's 600 ms is re-checked on the merged result and may tighten, never loosen. The result is recorded.

## D-082 re-checked and D-091 results (EST-1 attempt 2, merged)
- **The deadline stays 600 ms.** With all four yrs patches, the largest must-accept honest apply is 36.6 ms at 1×
  (146 ms at 4×), so C7 needs at least 585 ms. The limits are unchanged within run-to-run spread (max_bytes_moved
  4.9e9, merge 1.8e8, covered 1.7e6, steps 1.0e6, bytes_per_struct 191). The slowest admitted attack is
  wideDelete(1.5M) at 109 ms.
- **The log2 cut-order factor applies to origin cuts only** (accepted). yrs makes origin cuts first, in any
  order, then delete-set cuts in ascending order, which the plain term already bounds. Scaling every cut broke
  D-066's linearity. A randomized test over 3,000 orders shows the estimate bounds the bytes yrs copies.
- **Follow-up:** the string term bounds a non-ASCII walk's bytes, but not its time (about 0.8 ns per byte
  against k = 25 ps). The worst case is about 45 ms at 1×, within the deadline. A walk weight for non-ASCII
  blocks is a later improvement.
- **Kill tests:** `YJS_TEST_APPLY_DELAY_MS=<ms>[:<min_bytes>]` is debug-only, and the pool passes it to the worker
  in debug builds only (SWARM-PATCH pool.rs:310). mergePairs at 150,002 structs is refused by count at default
  limits.
