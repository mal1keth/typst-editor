# Phase R parity inventory: `apps/server` (Node) vs `rust-server` (Rust)

> The Node server was retired in cut-over step 7 (D-229, `docs/phase-r-decisions.md`): it is no longer the
> emergency rollback (a rollback is to a previous Rust image tag). `apps/server` paths below refer to the code
> before that commit (git history).

Written 2026-12-16 against the integration branch `test/feat-phase-r-rust-660236` at `a4bf284` (= `origin/main`). Node line numbers are those of `a4bf284`; leaf K0-02 (D-004 hooks, merged the same day) has since shifted a few lines in `routes/auth.ts`, `routes/github.ts`, `lib/thumbnails.ts`, `lib/cleanup.ts` and `index.ts` by one to five. The Rust code is unchanged since 2026-03-05. Decisions D-006 to D-009 in `docs/phase-r-decisions.md` say which Node bugs Rust does not copy (D-009); the rows below cite them.

Node paths are relative to `apps/server/src/`, Rust paths to `rust-server/src/`, unless a path starts with a top-level directory.

Status: **done** = Rust matches Node. **missing** = no Rust code for it. **different** = Rust code exists and behaves differently (the Notes say how). **n/a** = not a parity item (listed so nobody looks for it). Rust-only improvements are counted as **missing**: Rust must add them, Node does not have them.

Counts (rows with a status, all sections): **done** 61, **missing** 89, **different** 66, n/a 4, after WS-14 marked section 5 done and Stage E added 10 done rows, 7 by XE and 3 for D-444 (2026-12-18; on 2026-12-16: done 30, missing 101, different 75). Rows of other sections were not re-checked.

## 0. Facts that apply to every Rust row

1. **No parameterised route can match.** `Cargo.toml` pins axum 0.7 (matchit 0.7, which uses `:param` and `*rest`), but most routes are written in axum 0.8 syntax (`/{project_id}`, `routes/project_routes.rs:22`, `main.rs:70`). Under 0.7 the braces are literal text, so every project, share, GitHub and WebSocket route is unreachable. `routes/project_routes.rs:24` uses 0.7 syntax (`/*path`), which axum 0.8 rejects with a panic at start-up. A "done" handler below is done in its logic only.
2. **The binary aborts at start-up.** `main.rs:57-66` builds a tower-http `CorsLayer` with `allow_credentials(true)` and `Any` methods and headers; tower-http asserts against that combination when the layer is applied (`ensure_usable_cors_rules`), so building the router panics. The server has never run.
3. **It opens a different database.** `db/mod.rs:13-16` uses `<parent of DATA_DIR>/editor.db`, not `<DATA_DIR>/db.sqlite`.
4. No Rust tests exist. `cargo check --locked` passes with 14 warnings (audit, 2026-12-04).

## 1. Data compatibility

### 1a. Tables, columns, indexes, files

| Item | Node | Rust | Status | Notes |
|---|---|---|---|---|
| `users` base columns: id, auth_provider (default 'github'), auth_provider_id, email, github_id, github_login, display_name, avatar_url, github_access_token, password_hash, created_at, updated_at | `db/init.ts:33-46` | `db/schema.rs:8-21` | **done** | Identical DDL. |
| `users.last_seen_at` TEXT | `db/init.ts:124` | — | **missing** | Release 1 (guest idle time). |
| `users_provider_idx` UNIQUE(auth_provider, auth_provider_id) | `db/init.ts:48` | `db/schema.rs:23-24` | **done** | |
| `projects` base columns: id, name, owner_id, main_file (default 'main.typ'), github_repo_full_name, github_branch (default 'main'), github_last_sync_sha, created_at, updated_at | `db/init.ts:50-60` | `db/schema.rs:26-36` | **done** | |
| `projects.is_template` INTEGER NOT NULL DEFAULT 0 | `db/init.ts:126` | — | **missing** | |
| `projects.template_slug` TEXT | `db/init.ts:127` | — | **missing** | |
| `projects.template_category` TEXT | `db/init.ts:128` | — | **missing** | |
| `projects.template_description` TEXT | `db/init.ts:129` | — | **missing** | |
| `projects.template_order` INTEGER | `db/init.ts:130` | — | **missing** | |
| `projects.template_updated` TEXT | `db/init.ts:131` | — | **missing** | "YYYY-MM". |
| `projects.copied_from_template` TEXT | `db/init.ts:132` | — | **missing** | Slug of the template a copy came from. |
| `projects_owner_idx` (owner_id) | `db/init.ts:62` | `db/schema.rs:38` | **done** | |
| `projects_template_slug_idx` UNIQUE(template_slug) | `db/init.ts:135-137` | — | **missing** | Must be created after the column exists. |
| `project_files` (id, project_id FK ON DELETE CASCADE, path, is_directory default 0, size_bytes, last_modified) | `db/init.ts:64-71` | `db/schema.rs:40-47` | **done** | |
| `files_project_path_idx` UNIQUE(project_id, path) | `db/init.ts:73` | `db/schema.rs:49-50` | **done** | |
| `share_links` (id, project_id FK cascade, token UNIQUE, permission default 'read', created_by FK, expires_at, max_uses, use_count default 0, is_active default 1, created_at) | `db/init.ts:75-86` | `db/schema.rs:52-63` | **done** | |
| `collaborators` (id, project_id FK cascade, user_id FK, permission default 'read', added_via_share_link FK no cascade, created_at) | `db/init.ts:88-95` | `db/schema.rs:65-72` | **done** | |
| `collab_project_user_idx` UNIQUE(project_id, user_id) | `db/init.ts:97` | `db/schema.rs:74-75` | **done** | |
| `edit_history` (id, project_id FK cascade, user_id FK nullable, source default 'edit', summary, group_id NOT NULL, created_at) | `db/init.ts:99-107` | — | **missing** | source ∈ edit, github_pull, file_create, file_delete (`db/schema.ts:92-96`). |
| `edit_history_project_idx` (project_id, created_at) | `db/init.ts:109` | — | **missing** | |
| `edit_history_files` (id, history_id FK cascade, file_path, diff_type default 'modify', unified_diff) | `db/init.ts:111-117` | — | **missing** | diff_type ∈ create, modify, delete. |
| `edit_history_files_idx` (history_id) | `db/init.ts:119` | — | **missing** | |
| Migration: `CREATE … IF NOT EXISTS`, then `addColumnIfMissing` (checks `PRAGMA table_info`) for 9 columns, then the slug index; idempotent; upgrades a pre-Release-1 DB in place | `db/init.ts:16-25, 31-138` | `db/schema.rs` (`migrate`, `run`, `baseline`) | **done** | Same statements as migration 1 `baseline` (D-400). Rust-only improvement: numbered migrations recorded in `schema_version`, each in one `BEGIN IMMEDIATE` transaction, so concurrent starts serialise; Node ignores the table and still runs on a migrated database (D-401, `compat/cross-server.test.ts`). |
| PRAGMAs `journal_mode = WAL`, `foreign_keys = ON` | `db/index.ts:14-15` (one connection) | `db/mod.rs:27` | **different** | Rust sets them on one connection of a pool of 10. `foreign_keys` is per connection, so the other 9 run without cascades. Neither sets `busy_timeout`. |
| DB file `<DATA_DIR>/db.sqlite` | `db/index.ts:12` | `db/mod.rs:13-16` | **different** | Rust: `<parent of DATA_DIR>/editor.db`. |
| Project files `<DATA_DIR>/projects/<id>/<path>` | `lib/storage.ts:7-8, 63-79` | `storage/mod.rs:5-13` | **different** | Rust: `<DATA_DIR>/<id>/<path>`; its DATA_DIR means Node's `DATA_DIR/projects`. |
| Thumbnails `<DATA_DIR>/thumbnails/<slug>.png`, package dir `thumbnails/.typst-packages/`, temp files `.<slug>.<nanoid 8>.tmp.png` | `lib/thumbnails.ts:24-37, 157` | — | **missing** | |
| DATA_DIR default `apps/server/data`, anchored to the source file, not the cwd; `/app/apps/server/data` in Docker | `db/index.ts:9`, `lib/storage.ts:7`, retired Node `Dockerfile:77`, `docker-compose.yml:8` | `config.rs:30-31` | **different** | Rust: `data/projects` relative to the cwd. |
| DATA_DIR and `DATA_DIR/projects` created at start | `db/index.ts:10`, `lib/storage.ts:9` | `db/mod.rs:11` | **different** | Rust creates DATA_DIR only. |
| Timestamps the app writes: ISO-8601 UTC with ms (`toISOString()`) for users.updated_at, projects.updated_at, users.last_seen_at, project_files.last_modified (PUT), share_links.expires_at; created_at and first values come from SQLite `datetime('now')` ("YYYY-MM-DD HH:MM:SS") | `routes/auth.ts:60, 210, 397`; `routes/projects.ts:246, 424`; `middleware/auth.ts:59`; `routes/share.ts:23`; `lib/templates.ts:138`; `routes/github.ts:315, 336, 399, 585, 718` | `routes/auth_routes.rs:189, 307, 345`; `routes/project_routes.rs:179, 185, 279`; `routes/github_routes.rs:197, 214, 255, 366` | **different** | Rust writes `datetime('now')`. Both formats already coexist in live data; readers must accept both (history appends "Z", cleanup uses `julianday`). |
| JSON row shapes: Drizzle camelCase keys in schema order, `is_template`/`is_directory`/`is_active` as booleans | `db/schema.ts:4-143` | `db/models.rs:3-77` | **different** | `Project` lacks the 7 template columns, so every project body is short of them. Booleans are right where columns exist. |
| IDs: `nanoid()` (21 chars, `A-Za-z0-9_-`) | throughout | `nanoid::nanoid!()` | **done** | Same alphabet and length. |
| Share token: 32 random bytes, base64url without padding (43 chars) | `routes/share.ts:69` | `routes/share_routes.rs:42-46` | **done** | |

### 1b. Passwords (bcrypt)

| Item | Node | Rust | Status | Notes |
|---|---|---|---|---|
| Verify stored bcryptjs hashes (`$2a$` from bcryptjs 2, `$2b$` from 3.0.3; cost read from the hash) | `lib/password.ts:9-14` | `auth/password.rs:24-25` | **done** | `bcrypt::verify` accepts `$2a$`, `$2b$`, `$2y$`. Rust tries argon2 first; harmless. Both truncate at 72 bytes. |
| New hashes: bcryptjs cost 12, prefix `$2b$` | `lib/password.ts:3-7` | `auth/password.rs:6-11` | **different** | Rust writes argon2id. Node cannot verify those: after a rollback every user who registered or changed a password on Rust is locked out. Use `bcrypt::hash(pw, 12)`. |
| Strength: 8 to 128, counted in UTF-16 code units (JS `length`) | `lib/password.ts:16-20` | `auth/password.rs:28-36` | **different** | Rust counts bytes ("ééééééé" passes in Rust, fails in Node). |
| Email: `trim().toLowerCase()`, then `/^[^\s@]+@[^\s@]+\.[^\s@]+$/` on register | `routes/auth.ts:100-105, 152` | `routes/auth_routes.rs:56, 113` | **different** | No format check in Rust. |

### 1c. JWT and cookies

| Item | Node | Rust | Status | Notes |
|---|---|---|---|---|
| HS256, key = UTF-8 bytes of JWT_SECRET | `lib/jwt.ts:33, 53-57` | `auth/mod.rs:40-44` | **done** | |
| Header exactly `{"alg":"HS256"}` (jose) | `lib/jwt.ts:54` | `auth/mod.rs:41` | **different** | `Header::default()` adds `"typ":"JWT"`. Verification is unaffected; tokens are not byte-identical. |
| Session payload `{userId, githubLogin?}` + `iat` + `exp`; githubLogin omitted when absent | `lib/jwt.ts:35-40, 49-58`; `routes/auth.ts:140, 169-172, 404-407, 427, 461` | `auth/mod.rs:18-38` | **done** | Claim order differs (Rust: userId, githubLogin, exp, iat). |
| Session lifetime 7 days | `lib/jwt.ts:56` | `auth/mod.rs:30` | **done** | |
| Guest token lifetime 30 days (`GUEST_TOKEN_TTL`) | `lib/jwt.ts:43`, `lib/guest.ts:46-49` | — | **missing** | |
| Verify: HS256 only; `exp` with no clock leeway; any token with a `purpose` claim refused; `userId` must be a non-empty string | `lib/jwt.ts:61-70` | `auth/mod.rs:47-64` | **different** | Rust: 60 s leeway (jsonwebtoken default); `purpose` ignored, so a connect-GitHub token works as a session; empty userId accepted. |
| Connect-GitHub token `{userId, state, purpose:"connect-github"}`, 10 min, in cookie `connect_github`; verified with the state | `lib/jwt.ts:45-47, 77-97`; `routes/auth.ts:221, 269-285, 321-335` | `routes/auth_routes.rs:223-229` | **different** | Rust stores the raw user id in `connect_github_user_id` and trusts it in the callback: the account-takeover hole Phase 0 closed. |
| Session cookie `token=<jwt>; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax` (Secure only when NODE_ENV=production) | `lib/auth-cookie.ts:8-16` | `routes/auth_routes.rs:30-38` | **done** | Attribute order differs only. |
| Guest cookie `Max-Age=2592000`; it slides: `/me` and `POST /guest` reissue it when the token's `iat` is over 24 h old (or missing) | `lib/auth-cookie.ts:13`; `routes/auth.ts:468-475` | — | **missing** | |
| Deleting cookies: `name=; Max-Age=0; Path=/` (hono `deleteCookie`) for token, claimed, oauth_state, connect_github, connect_github_user_id | `routes/auth.ts:237-241, 252-253, 273, 442-443`; `middleware/auth.ts:111`; `lib/claim.ts:14-16` | `routes/auth_routes.rs:40-42` | **different** | Rust clears `token` only (with extra HttpOnly/SameSite, harmless). |
| `claimed=<n>` cookie: not HttpOnly, Max-Age=120, Path=/, SameSite=Lax, Secure in production | `lib/claim.ts:10-11, 73-81` | — | **missing** | |
| `oauth_state` cookie: nanoid, HttpOnly, SameSite=Lax, Max-Age=600, Secure in production; single use | `routes/auth.ts:219, 227-235, 255-256, 337-338` | `routes/auth_routes.rs:197, 204-207` | **different** | Set without Secure and never read. |
| Session token sources: cookie `token`, else the `Authorization` header with "Bearer " removed | `middleware/auth.ts:69-71` | `auth/middleware.rs:25-37` | **done** | |

## 2. Configuration and environment variables

| Variable | Node (file:line, default) | Rust (file:line, default) | Status | Notes |
|---|---|---|---|---|
| `PORT` | `index.ts:36`, 3000; binds 0.0.0.0 (`index.ts:43`) | `config.rs:26-29`, 3000; `main.rs:75` | **done** | |
| `NODE_ENV` | `production` turns on Secure cookies, static serving, the strict JWT secret check, and turns off `/dev-login` | `config.rs:32-34` | **different** | Rust reads it for cookies and dev-login only. |
| `JWT_SECRET` | `lib/jwt.ts:12-33`: in production missing, blank, `dev-secret-change-in-production` or `change-me-in-production` throws at import (the process exits non-zero before listening); outside production falls back to `dev-secret-change-in-production` | `config.rs:18-19` | **different** | Rust always falls back to the dev secret. |
| `DATA_DIR` | see 1a | `config.rs:30-31` | **different** | See 1a. |
| `BASE_URL` | `routes/auth.ts:30`, `http://localhost:5173` (OAuth `redirect_uri`) | `config.rs:22-23` | **done** | |
| `CORS_ORIGIN` | `middleware/same-origin.ts:4-6`, `http://localhost:5173` (CORS and the same-origin check) | `config.rs:24-25` | **done** | The value; its uses differ (section 7). |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | `routes/auth.ts:28-29`, "" | `config.rs:20-21` | **done** | |
| `TEMPLATES_DIR` | `lib/templates.ts:247`, `<cwd>/../../templates`; Docker `/app/templates` | — | **missing** | |
| `TEMPLATE_OWNER_GITHUB_LOGIN` | `lib/templates.ts:100-103, 110-117`, unset | — | **missing** | Case-insensitive match. |
| `TYPST_BIN` | `lib/thumbnails.ts:143`, `typst` | — | **missing** | |
| `TYPST_FONT_DIR` | `lib/thumbnails.ts:153`, `<cwd>/../web/public/fonts/typst`; Docker `/app/apps/web/dist/fonts/typst` | — | **missing** | |
| `.env` file | not read | `main.rs:34` (dotenvy) | **different** | Rust reads `.env` from the cwd, so a stray file changes its configuration. Node reads the environment only. |
| `RUST_LOG` | — | `main.rs:37-42`, `info` | n/a | Rust's log filter. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `HOST_PORT` | `docker-compose.yml:6, 15-16` only | — | n/a | Google OAuth is commented out (`routes/auth.ts:432-435`); HOST_PORT is Compose's. |
| D-004 `GITHUB_OAUTH_URL` (default `https://github.com`) | hard-coded at `routes/auth.ts:265, 284, 341` at a4bf284; read through `envUrl` (`lib/env.ts`, trailing slashes trimmed, empty = default) since K0-02 | hard-coded at `routes/auth_routes.rs:208, 231, 264` | **missing** | Missing in both at a4bf284; Node has it since K0-02. |
| D-004 `GITHUB_API_URL` (default `https://api.github.com`) | hard-coded at `routes/auth.ts:364`; Octokit default base URL (`routes/github.ts:45-47`); `envUrl` since K0-02 | hard-coded throughout `routes/github_routes.rs`, `routes/auth_routes.rs:286` | **missing** | Node has it since K0-02. |
| D-004 `WEB_DIST` (default `../web/dist` from the cwd) | parameter default only, `app.ts:106`; `index.ts` passes `process.env.WEB_DIST` since K0-02 | — | **missing** | Node has it since K0-02. |
| D-004 `GUEST_CLEANUP_FIRST_RUN_MS` (300000) | constant, `lib/cleanup.ts:7`; `envInt` since K0-02 (digits only after trim, else the default) | — | **missing** | Node has it since K0-02. |
| D-004 `GUEST_CLEANUP_INTERVAL_MS` (86400000) | constant, `lib/cleanup.ts:8`; `envInt` since K0-02 | — | **missing** | Node has it since K0-02. |
| D-004 `THUMBNAIL_TIMEOUT_MS` (20000) | constant, `lib/thumbnails.ts:17`; `envInt` since K0-02 (also in the "timed out after N s" reason) | — | **missing** | Node has it since K0-02. |
| D-004 `YJS_SAVE_DEBOUNCE_MS` (5000) | literal, `ws/yjs-server.ts:211` | literal, `ws/yrs_server.rs:147` | **missing** | Missing in both (not in K0-02). Node's is a fixed delay from the first change, not a debounce that restarts (section 5). |
| D-004 `YJS_GC_MS` (60000) | literal, `ws/yjs-server.ts:300` | literal, `ws/yrs_server.rs:219` | **missing** | Missing in both (not in K0-02). |
| D-008 `THUMBNAIL_DEBOUNCE_MS` (30000) | literal default of `scheduleThumbnail`, `lib/thumbnails.ts:207`; leaf K0-04 adds it | — | **missing** | Missing in both. |

## 3. The session brief's lists

### 3a. Phase 0 security

| Item | Node | Rust | Status | Notes |
|---|---|---|---|---|
| WebSocket deny-by-default, with a message size cap | `ws/yjs-route.ts:43-49, 74`; `ws/yjs-server.ts:428-431` | `main.rs:95-127` | **missing** | Rust gives anyone `read`, never refuses, has no cap beyond axum's defaults. |
| One path/ID validation helper | `lib/storage.ts:20-79` | `storage/mod.rs:9-13` | **different** | Rust strips `..` substrings (so `notes..old.typ` becomes `notesold.typ`) and never validates the project id or containment. |
| OAuth `state` checked; connect-GitHub cookie signed | `routes/auth.ts:301-338`; `lib/jwt.ts:77-97` | `routes/auth_routes.rs:213-234, 256-331` | **different** | State never checked; connect cookie is a bare user id. |
| No default `JWT_SECRET` in production | `lib/jwt.ts:12-31` | `config.rs:18-19` | **different** | |
| Rate limits on auth, keyed on X-Real-IP (IPv6 by /64) | `middleware/rate-limit.ts` | — | **missing** | |
| Request body cap (10 MiB on `/api/*`, 413 JSON) | `app.ts:34-42, 61-63` | axum default | **different** | axum's `Json` extractor caps at 2 MB with a plain-text 413; nothing caps other bodies. |
| Share revoke scoped to its project | `routes/share.ts:103-128` | `routes/share_routes.rs:110-124` | **different** | Rust revokes by share id alone, after checking rights on the URL's project. |
| Sanitised `Content-Disposition` | `lib/content-disposition.ts:9-25`; `routes/projects.ts:545-571` | — | **missing** | No download route. |

### 3b. Release 1 guests

| Item | Node | Rust | Status | Notes |
|---|---|---|---|---|
| `auth_provider='guest'` users, JWT cookie sliding for 30 days | `lib/guest.ts:34-49`; `routes/auth.ts:468-475, 516-532` | — | **missing** | |
| Caps: 20 projects, 5 MB per file, 20 MB per project, over HTTP and the WebSocket | `lib/guest.ts:8-31`; `routes/projects.ts:92-102, 157-159, 387-390, 463-466`; `ws/yjs-server.ts:61-133, 219-241` | — | **missing** | |
| At most 10 new guests per IP per hour (shared by `POST /guest` and template copy) | `middleware/rate-limit.ts:14-15, 209-231` | — | **missing** | |
| Guest documents claimed on register, login and GitHub sign-in (both callback flows); `claimed=<n>` cookie | `lib/claim.ts:24-87`; `routes/auth.ts:139, 168, 402, 425` | — | **missing** | |
| Guests idle 30 days cleaned up, re-checked inside the delete | `lib/cleanup.ts:21-83`; `lib/users.ts:16-64` | — | **missing** | |
| `requireSameOrigin` (Sec-Fetch-Site, then Origin) on register, login, logout, guest, template copy | `middleware/same-origin.ts:29-43`; `routes/auth.ts:86, 145, 441, 516`; `routes/templates.ts:95` | — | **missing** | |
| Account disk quota on HTTP writes (file PUT and POST, project creation, template copy): bytes on disk of the owner's projects plus history; 413 `quota_exceeded`, 507 `disk_full` from the free-disk guard `MIN_FREE_DISK_MB` | — | `quota.rs`; `routes/projects.rs`, `routes/file_ops.rs`, `routes/project_zip.rs`, `templates/mod.rs` | **done** | D-440, D-443: `projects/quota.test.ts`, `projects/file-ops-quota.test.ts` (upload and duplicate, D-443.5), `projects/zip-import-quota.test.ts` (zip import, D-443.5). Rust-only improvement; `ACCOUNT_QUOTA_MB` 1024, 0 = off. |
| Account quota on WebSocket saves: a save over it is not written and the document's sockets close 1009 "Storage limit reached. Delete files or documents to free space."; a disk-full save stays dirty | — | `ws/persist.rs`, `ws/doc/save.rs` | **done** | D-441: `ws/quota-save.test.ts`. Rust-only improvement. |
| Account quota on GitHub import and pull: checked once before writing, from the git tree sizes; a refused automatic pull logs WARN and skips the project | — | `routes/github.rs`, `routes/github_sync_routes.rs` | **done** | D-442, D-443.5: `github/quota.test.ts`. Rust-only improvement. |
| Free-disk guard: a growing write that would leave under `MIN_FREE_DISK_MB` free on the data disk is refused; writes that do not grow always pass | — | `quota.rs` | **done** | D-440, D-443.6: `projects/quota.test.ts`. Rust-only improvement. |
| Per-project history budget: `record_edit` prunes the oldest entries (never the entry just recorded, D-444.1) past `HISTORY_PROJECT_MAX_MB` (64) or `HISTORY_GUEST_PROJECT_MAX_MB` (5) | — | `history/mod.rs` | **done** | D-443.2, D-444.1: unit tests `prune_*` in `history/mod.rs`. Rust-only improvement. |
| History bytes count in an account's usage and in the guest 20 MB per-project cap | — | `quota.rs`, `guests.rs`, `ws/persist.rs` | **done** | D-443.1, D-443.3: `projects/quota.test.ts`, `ws/quota-save.test.ts`; unit test `history_bytes_count_toward_the_project_cap` in `guests.rs`. Rust-only improvement. |
| Project-count limit for registered accounts: `ACCOUNT_MAX_PROJECTS` (200), templates not counted; 403 `project_limit` on create, template copy or import past it | — | `quota.rs` (`check_project_count`); `routes/projects.rs`, `templates/mod.rs` | **done** | D-443.4: `projects/quota.test.ts`. Rust-only improvement; guests keep their cap of 20. |
| Path limit: project file paths of at most 32 segments and 1024 bytes; 400 "Path too long" | — | `routes/projects.rs` | **done** | D-444.5: `projects/quota.test.ts` (Node accepts a 33-segment path in a target-aware row). Rust-only difference. |
| Block cost: every file and folder counts at least 4 KiB in usage and growth; text writes count their history entry too (growth x2); the free-disk guard also refuses growth below 20,000 free inodes; a delete of a file over 256 KiB or with U+FFFD keeps no diff | — | `quota.rs`, `history/mod.rs` | **done** | D-444.3, D-444.4, D-444.5: `projects/quota.test.ts`; `guests/guest-limits.test.ts` (target-aware). Rust-only improvement. |
| Claim limits: a guest claim that would take the account past `ACCOUNT_MAX_PROJECTS` or its quota moves nothing and sign-in still succeeds (WARN logged) | `lib/users.ts:16-64` | `claim.rs` | **done** | D-444.8: `guests/claim.test.ts`. Rust-only difference. |
| Last-seen throttle (one write per user per hour) | `middleware/auth.ts:15-65` | — | **missing** | |

### 3c. Release 1 templates

| Item | Node | Rust | Status | Notes |
|---|---|---|---|---|
| Seeded from `TEMPLATES_DIR`, never overwriting an existing slug | `lib/templates.ts:246-301`; `index.ts:14-21` | — | **missing** | |
| Owner set by `TEMPLATE_OWNER_GITHUB_LOGIN`, case-insensitive; system user until then; hand-over on GitHub sign-in | `lib/templates.ts:96-142`; `routes/auth.ts:291-299, 401, 424` | — | **missing** | |
| Visibility toggle; public template routes blank the owner fields | `routes/projects.ts:220-270`; `routes/templates.ts:46-59` | — | **missing** | |
| Per-visitor copy endpoint | `routes/templates.ts:95-129`; `lib/templates.ts:341-383` | — | **missing** | |
| Thumbnails by the Typst CLI: packages blocked, size cap, SIGKILL on timeout; refresh after a GitHub pull or a main-file change | `lib/thumbnails.ts` | — | **missing** | Details in section 6. |

## 4. HTTP routes

Every `/api/*` request passes, in order: request logger (not for `/api/health`), CORS, the 10 MiB body limit (section 7, `app.ts:20-42`). Abbreviations: `auth` = `requireAuth` (`middleware/auth.ts:98-117`), `noGuest` = `forbidGuest` (`middleware/guest.ts:4-9`), `perm(x)` = `requireProjectAccess(x)` (`middleware/permissions.ts:13-67`), `SO` = `requireSameOrigin`, `RL(...)` = rate-limit rule. Error bodies are `{"error": "..."}` unless shown otherwise. "500 text" = `Internal Server Error` as text/plain from `app.onError` (`app.ts:54-71`).

### 4a. Cross-cutting behaviour

| Item | Node | Rust | Status | Notes |
|---|---|---|---|---|
| Mounts: `/api/auth`, `/api/projects`, `/api` (share), `/api/github`, `/api/templates`, `/api/health`; the projects router's `requireAuth` also runs first on `/api/projects/:id/shares…` | `app.ts:44-50`; `routes/projects.ts:85` | `routes/mod.rs:10-17` | **different** | No `/api/templates`. Route syntax: fact 1. |
| `requireAuth`: no token → 401 "Unauthorized"; bad token → 401 "Invalid token"; user row gone → deletes the `token` cookie, 401 "Unauthorized"; touches last_seen_at; sets `isGuest` | `middleware/auth.ts:73-117` | `auth/middleware.rs:16-47` | **different** | Rust: always "Unauthorized", no user lookup, no last-seen, no guest flag. |
| `forbidGuest` → 403 `{"error":"Sign in to use this feature","code":"guest_forbidden"}` | `middleware/guest.ts:4-9` | — | **missing** | Mounted on set-password, connect-github, all `/api/github/*`, share create/list/revoke/join. |
| `requireProjectAccess`: 404 "Project not found"; owner passes; min `owner` → 403 "Owner access required"; no collaborator row → 403 "Access denied"; too low → 403 "Insufficient permissions" | `middleware/permissions.ts:13-67` | `middleware/permissions.rs:18-64` | **done** | Same order and messages. |
| `requireSameOrigin`: `Sec-Fetch-Site` present → only `same-origin`; else `Origin` present → equals CORS_ORIGIN or its host equals `Host`; neither → allowed; refused → 403 "Cross-site request refused"; runs before any rate-limit charge | `middleware/same-origin.ts:29-43` | — | **missing** | |
| Rate-limit rules: login 10/15 min per IP and 10/15 min per normalised body email; register 10/h per IP; set-password 10/15 min per IP (charged before auth); guest creation 10/h per IP. Refusal: 429, `Retry-After` (seconds, ≥ 1), "Too many requests. Please try again later." (guest creation: "Too many new documents from your network. Try again later or sign in."). A request is charged only if every rule allows it | `middleware/rate-limit.ts:7-15, 65-90, 209-277` | — | **missing** | In-memory, per process. |
| Client IP: trimmed `X-Real-IP`, else right-most `X-Forwarded-For` entry, else socket address, else "unknown"; IPv6 bucketed by /64 (`2001:db8:1:2::/64`), IPv4 and IPv4-mapped IPv6 unchanged | `middleware/rate-limit.ts:129-188` | — | **missing** | Needs `ConnectInfo` in Rust. |
| Body limit: `Content-Length` over 10 MiB or a streamed body crossing it → 413 `{"error":"Request body too large"}` | `app.ts:34-42, 61-63` | — | **different** | See 3a. |
| Error handler: `InvalidPathError` → 400 `{"error":"Invalid path"}`; body limit → 413; anything else logged and 500 text | `app.ts:54-71` | `error.rs:30-46` | **different** | Rust answers 500 as JSON carrying the internal error text (SQL errors leak). |
| JSON bodies: `c.req.json()` parses whatever the Content-Type; malformed or empty → 500 text; wrong field types reach the handler (a non-string where `.trim()` is called → 500 text) | every handler | axum `Json<T>` | **different** | axum: 415 without `application/json`, 400/422 plain text on bad JSON or shape. D-009: Rust parses whatever the Content-Type and answers 400 for malformed JSON (not pinned). |
| Unknown route → 404 text `404 Not Found`; a known path with another method is also 404 (Hono has no 405) | Hono default | axum default | **different** | axum: 404 with an empty body; 405 for a wrong method. |
| Redirects are 302 (`c.redirect`) | `routes/auth.ts:265, 284, 386, 409, 429, 463` | `Redirect::temporary` | **different** | Rust sends 307. |
| Wildcard file paths: the raw path after `files/` (or `download/`, `history/file/`) is decoded once (Hono `decodeURI` with `%25` kept, then `decodeURIComponent`). Malformed encoding: 400 "Invalid path" on `/api/shared/…` and `/api/templates/…` (`routes/project-read.ts:37-42`), 500 text on `/api/projects/…` (uncaught `URIError`) | `routes/projects.ts:340-342, 377-379, 503-505, 550-552, 709-711` | axum `Path<(String, String)>` | **different** | axum decodes for you and rejects invalid UTF-8 with its own 400 text. D-009 K2-BUG-1: Rust answers 400 "Invalid path" on the `/api/projects/…` routes too. |
| Path safety: project id `^[A-Za-z0-9_-]{1,64}$`; file path non-empty, no NUL, not absolute (`/`, `\`, `C:`), no `..` segment (split on `/` and `\`), resolved path strictly inside the project dir; never rewritten; violation → 400 "Invalid path" | `lib/storage.ts:20-79` | `storage/mod.rs:9-13` | **different** | See 3a. |

### 4b. `/api/auth`

| Method, path | Middleware | Responses | Node | Rust | Status | Difference |
|---|---|---|---|---|---|---|
| POST `/register` | SO → RL register | 400 "Email, password, and display name are required" / "Invalid email format" / password rule; 409 "An account with this email already exists"; 201 `{ok:true, userId}` + token cookie (+ `claimed`) | `routes/auth.ts:86-143` | `routes/auth_routes.rs:52-101` | **different** | No SO, RL, email check or claim; argon2 hash; axum JSON rejections. |
| POST `/login` | SO → RL login | 400 "Email and password are required"; 401 "Invalid email or password"; 200 `{ok:true}` + cookie (githubLogin in the token when set) (+ `claimed`) | `routes/auth.ts:145-175` | `routes/auth_routes.rs:109-149` | **different** | 401 body is "Unauthorized"; no SO, RL or claim. |
| POST `/set-password` | RL set-password → auth → noGuest | 404 "User not found"; 400 "Current password required"; 401 "Current password is incorrect"; 400 password rule; 200 `{ok:true}` | `routes/auth.ts:177-215` | `routes/auth_routes.rs:158-194` | **different** | Rust checks strength before the current password; 401 body "Unauthorized"; no RL or noGuest. |
| GET `/github` | — | 302 to `https://github.com/login/oauth/authorize?client_id=…&redirect_uri=…&scope=repo+user%3Aemail&state=<nanoid>`, redirect_uri = `<BASE_URL>/api/auth/github/callback`, all values in URLSearchParams encoding (`http%3A%2F%2F…`); sets `oauth_state`; deletes `connect_github`, `connect_github_user_id` | `routes/auth.ts:250-266` | `routes/auth_routes.rs:196-211` | **different** | 307; query not URL-encoded; stale connect cookies kept. |
| GET `/connect-github` | auth → noGuest | 302 as above; sets `connect_github` (signed token) and `oauth_state`; deletes `connect_github_user_id` | `routes/auth.ts:269-285` | `routes/auth_routes.rs:213-234` | **different** | Bare user id cookie, no state, 307. |
| GET `/github/callback` | — | 400 "Missing code or state" / "Invalid OAuth state" / "Invalid connect request" (each clears the three OAuth cookies; checked before GitHub is called); then token exchange (POST `/login/oauth/access_token`, JSON) → 400 "Failed to get access token"; GET `/user`. Connect flow: GitHub id linked to another user → 302 `/?error=github_already_linked`, else update user, hand over templates, claim, cookie, 302 `/?github_connected=true`. Login flow: upsert `github` user, hand over templates, claim, cookie, 302 `/` | `routes/auth.ts:301-430` | `routes/auth_routes.rs:256-389` | **different** | No state check; trusts the raw connect cookie; no already-linked check; no hand-over or claim; 307; network errors → 500 JSON. |
| POST `/logout` | SO | 200 `{ok:true}`; deletes `token` and `claimed` | `routes/auth.ts:441-445` | `routes/auth_routes.rs:391-397` | **different** | No SO; `claimed` kept. |
| GET `/dev-login` | — | production: 404 "Not available"; else upsert user (dev/1, "Dev User", github_login dev-user, github_id 1), token with githubLogin "dev-user", 302 `/` | `routes/auth.ts:448-464` | `routes/auth_routes.rs:399-434` | **different** | 307; an existing row is not updated. |
| GET `/me` | auth | 200 `{id, authProvider, email, githubLogin, githubId, displayName, avatarUrl, createdAt, hasPassword, hasGithub, isGuest}`; 404 "User not found"; slides a guest cookie | `routes/auth.ts:478-512` | `routes/auth_routes.rs:451-482` | **different** | No `isGuest`, no slide; a deleted user gets 404 instead of 401. |
| POST `/guest` | SO | signed in (any kind) → 200 me body (+ slide); else RL guest creation (429) → new guest → 201 me body + 30-day cookie | `routes/auth.ts:516-532` | — | **missing** | |

### 4c. `/api/projects` (router-level `auth`)

| Method, path | Middleware | Responses | Node | Rust | Status | Difference |
|---|---|---|---|---|---|---|
| GET `/` | auth | 200 `{owned:[{...row, copiedFromTemplateName, role:"owner"}], collaborated:[{...row, copiedFromTemplateName, role}]}`; `copiedFromTemplateName` = name of the project holding that slug (hidden or not), else null | `routes/projects.ts:105-152` | `routes/project_routes.rs:41-81` | **different** | No template columns, no `copiedFromTemplateName`. |
| POST `/` | auth | guest owning 20 → 403 `{"error":"Sign in to create more documents","code":"guest_limit"}`; 400 "Name is required"; inserts row, writes `starterDocument(name)` (Typst-escaped title, `routes/projects.ts:37-81`) to `mainFile` (default `main.typ`), adds a `project_files` row with size 0; 201 row | `routes/projects.ts:155-199` | `routes/project_routes.rs:90-133` | **different** | Different starter text (name unescaped, so markup injection); no guest limit; short row. Node inserts the row before validating `mainFile` (a bad one leaves the row and answers 400). |
| GET `/:projectId` | perm(read) | 200 `{...row, files:[{path, isDirectory, sizeBytes}]}` (recursive walk, `lib/storage.ts:169-194`) | `routes/projects.ts:202-216` | `routes/project_routes.rs:135-158` | **different** | Short row. |
| PATCH `/:projectId` | perm(owner) | `isTemplate` not boolean → 400 "isTemplate must be true or false"; project has no slug → 400 "Not a template"; falsy `name`/`mainFile` ignored; updated_at ISO; mainFile change → thumbnail refresh; isTemplate true → register + render now, false → unregister; 200 row | `routes/projects.ts:220-270` | `routes/project_routes.rs:167-199` | **different** | No `isTemplate`; `""` name is written. |
| DELETE `/:projectId` | perm(owner) | 200 `{ok:true}`; row deleted (cascades), directory removed | `routes/projects.ts:273-284` | `routes/project_routes.rs:201-213` | **done** | |
| GET `/:projectId/files-all` | perm(read) | 200 `{files:[{path, content, binary}]}`: directories and `.pdf` skipped; `.png .jpg .jpeg .gif .svg .ttf .otf .woff .woff2` as base64 if ≤ 5 MiB (else skipped); everything else UTF-8 text | `routes/projects.ts:286-330` | — | **missing** | |
| GET `/:projectId/files/*` | perm(read) | 400 "File path required"; 400 "Invalid path"; binary extensions (as above plus `.pdf`) → 200 `application/octet-stream`; else 200 `{path, content}`; 404 "File not found" | `routes/projects.ts:335-369` | `routes/project_routes.rs:217-244` | **different** | `.svg` served as JSON text; no validation; decoding. |
| PUT `/:projectId/files/*` | perm(write) | body `{content}`; guest: file > 5 MiB → 413 `{"error":"File too large. Sign in to upload larger files.","code":"guest_file_limit"}`, project (minus the replaced file, plus new) > 20 MiB → 413 `{"error":"Document too large. Sign in to store larger documents.","code":"guest_project_limit"}`; write; thumbnail refresh; history (`edit`, create or modify) when the text changed; upsert `project_files` (size = UTF-8 bytes, last_modified ISO); 200 `{ok:true, path}` | `routes/projects.ts:372-439` | `routes/project_routes.rs:251-291` | **different** | No caps, history, refresh or validation. |
| POST `/:projectId/files` | perm(write) | body `{path, content?, isDirectory?}`, path trimmed; 400 "Path is required"; directory → mkdir -p; file → guest caps (413), write `content \|\| ""`, refresh, history `file_create`; insert `project_files` (a duplicate path → 500 text after the write); 201 `{ok:true, path}` | `routes/projects.ts:442-495` | `routes/project_routes.rs:301-336` | **different** | No caps, history, refresh or validation. |
| DELETE `/:projectId/files/*` | perm(write) | 400 "File path required"; removes the file; refresh; history `file_delete`; deletes the `project_files` row; 200 `{ok:true}` even when nothing existed. A folder → 500 text: the old-content read (`readFileSync`) throws EISDIR before the delete (D-009 K2-BUG-2: Rust removes the folder recursively and answers 200) | `routes/projects.ts:498-542` | `routes/project_routes.rs:338-358` | **different** | No history, refresh or validation. |
| GET `/:projectId/download/*` | perm(read) | 400; 404 "File not found"; 200 `application/octet-stream` + `Content-Disposition: attachment; filename="<ASCII>"; filename*=UTF-8''<RFC 5987>` for the last path segment | `routes/projects.ts:545-571`; `lib/content-disposition.ts:9-25` | — | **missing** | |
| GET `/:projectId/history?limit=50&offset=0` (limit ≤ 200) | perm(read) | 200 `[{groupId, userId, displayName ("Unknown" when no user), avatarUrl, source, summary, changedFiles:[{path, diffType}], createdAt (first), lastEditAt}]`, newest group first | `routes/projects.ts:608-664` | — | **missing** | |
| GET `/:projectId/history/group/:groupId` | perm(read) | 200 `{groupId, entries:[{filePath, diffType, unifiedDiff}]}`, latest entry per file, by path | `routes/projects.ts:667-701` | — | **missing** | |
| GET `/:projectId/history/file/*?limit=20` (limit ≤ 100) | perm(read) | 200 `[{groupId, userId, displayName, avatarUrl, source, diffType, unifiedDiff, createdAt}]` per group, newest first | `routes/projects.ts:704-746` | — | **missing** | |

### 4d. Share links (`/api`)

| Method, path | Middleware | Responses | Node | Rust | Status | Difference |
|---|---|---|---|---|---|---|
| POST `/projects/:projectId/shares` | auth → noGuest → perm(admin) | body optional; strict schema: `permission` read\|write (default read), `expiresAt` ISO date-time with offset, in the future, stored as `toISOString()`, `maxUses` positive integer, `null` allowed for both, unknown keys refused; 400 "Malformed JSON body" / "Invalid share link: <field>: <zod message>"; 201 `{id, projectId, token, permission, createdBy, expiresAt, maxUses}` | `routes/share.ts:16-27, 43-85` | `routes/share_routes.rs:34-73` | **different** | No validation (any permission string or date stored); body required; no noGuest. |
| GET `/projects/:projectId/shares` | auth → noGuest → perm(admin) | 200 array of full rows (`isActive` boolean) | `routes/share.ts:88-100` | `routes/share_routes.rs:75-108` | **different** | No noGuest. |
| DELETE `/projects/:projectId/shares/:shareId` | auth → noGuest → perm(admin) | sets `is_active = 0` where id and project both match; 404 "Share link not found"; 200 `{ok:true}` | `routes/share.ts:103-128` | `routes/share_routes.rs:110-124` | **different** | Not scoped; never 404; no noGuest. |
| GET `/shares/:token` | — | valid = row exists, active, `expiresAt` (parsed as a date) not past, `useCount < maxUses` when maxUses is set and non-zero; 404 "Invalid or expired share link"; 200 `{projectId, projectName, permission}` | `routes/share.ts:30-40, 131-149` | `routes/share_routes.rs:126-182` | **different** | Expired or used up → 410 "Share link expired" / "Share link usage limit reached"; expiry compared as strings against an RFC 3339 "+00:00" form. |
| POST `/shares/:token/join` | auth → noGuest | 404 as above; adds a collaborator (`added_via_share_link`) or raises an existing one (read → write); `use_count + 1`; 200 `{projectId, permission}` | `routes/share.ts:152-197` | `routes/share_routes.rs:184-252` | **different** | 410s; no upgrade; no noGuest. |
| GET `/shared/:token/project` | — | 404 "Invalid share link" / "Project not found"; 200 `{...row, files, permission}` | `routes/share.ts:202-212` | — | **missing** | |
| GET `/shared/:token/files-all` | — | 404 "Invalid share link"; 200 `{files}` as files-all | `routes/share.ts:215-220` | — | **missing** | |
| GET `/shared/:token/files/*` | — | 404 "Invalid share link"; 400 "Invalid path" (malformed encoding or unsafe path); 400 "File path required"; then as GET files | `routes/share.ts:223-228`; `routes/project-read.ts:36-57` | — | **missing** | |
| GET `/projects/:projectId/collaborators`, DELETE `/projects/:projectId/collaborators/:userId` | auth → noGuest; list needs admin; remove: owner anyone, admin read and write, anyone themselves | list: 200 array oldest first, no email, no owner; remove: 403 "Forbidden", 404 "Collaborator not found", 200 `{ok:true}`, then the user's sockets close | — | `routes/share.rs` (D-402) | **done** | Rust-only improvement; Node has no such routes. `share/access-control.test.ts` (Rust only). |
| DELETE `/projects/:projectId/shares/:shareId` also removes the collaborators who joined through the link | as above | Node keeps them with permanent access; Rust deletes their rows in the revoke transaction and closes their sockets | `routes/share.ts:103-128` | `routes/share.rs` (D-403) | **done** | Intentional difference. `share/access-control.test.ts` (Rust) and `share/share-links.test.ts` (target-aware). |
| A link with `maxUses` set is an invitation: anonymous `/shared/:token/*` answers 403 `joinRequired`, `GET /shares/:token` adds `joinRequired` (present only on capped links), the socket ignores the link | — | Node lets anyone use a capped link anonymously without limit | `routes/share.ts:30-40, 202-228` | `routes/share.rs`, `ws/authorize.rs` (D-404) | **done** | Intentional difference. `share/access-control.test.ts`, target-aware rows in `share/share-access.test.ts` and `ws/connect.test.ts`. |
| A removal sticks and joining never counts twice: removing someone else records the removal and an older link refuses them with 403; the owner or an existing collaborator joining counts nothing; a join that raises the permission moves the collaborator to the raising link | — | Node lets a removed user rejoin through the same link, counts every join, and keeps the first link on an upgrade | `routes/share.ts` (join) | `routes/share.rs`, `routes/collaborators.rs` (D-407) | **done** | Intentional difference. `share/access-control.test.ts` (Rust) and target-aware rows in `share/share-access.test.ts`. |
| A removed person's own sign-in never re-opens the project through an old link: their cookie plus the old `shareToken` (socket) or on the shared HTTP routes is refused (403 on HTTP); the links they minted are deactivated and their sockets closed; the removal answer names `joinedViaLink` and `linkStillActive` | — | Node has no collaborator routes and no removal record | `routes/share.ts`, `ws/authorize.rs` | `ws/authorize.rs`, `routes/shared.rs`, `routes/collaborators.rs` (D-408) | **done** | Rust-only. `share/access-control.test.ts` (Rust). An uncapped link stays usable anonymously (D-408.4). |
| Sockets close (1013 "Access changed; reconnect") on logout, JWT expiry, link expiry and collaborator removal | — | Node leaves them open until the client leaves | — | `ws/presence.rs`, `access.rs` sweeper (D-405) | **done** | Rust-only improvement. `share/access-control.test.ts` (Rust only, `ACCESS_SWEEP_MS=200`). |

### 4e. `/api/github` (router-level `auth` → `noGuest`)

Node calls GitHub through Octokit (`octokit` 4.1.4, which retries 5xx answers and throttles on rate limits); a GitHub error not caught below becomes 500 text. Rust's `github_api_get`/`github_api_post` never check the HTTP status, so a 404 or 401 JSON answer from GitHub is treated as success (`routes/github.rs`).

| Method, path | Middleware | Responses | Node | Rust | Status | Difference |
|---|---|---|---|---|---|---|
| GET `/repos` | auth → noGuest | 400 "GitHub not connected"; 200 `[{fullName, name, owner, private, defaultBranch}]` from `GET /user/repos?sort=updated&per_page=50` | `routes/github.ts:262-282` | `routes/github.rs` | **different** | No noGuest; GitHub errors → 500 JSON or silently empty list. |
| POST `/projects/:projectId/github/link` | perm(owner) | body `{repoFullName, branch?}`; 400 not connected; 403 "Cannot access repository" when `GET /repos/{o}/{r}` fails; updates repo, branch (default main), updated_at; 200 `{ok:true, repoFullName, branch}` | `routes/github.ts:285-321` | `routes/github.rs` | **different** | Extra 400 "Invalid repo name"; a GitHub 404 counts as access. |
| POST `/projects/:projectId/github/unlink` | perm(owner) | nulls repo, branch, sync sha; 200 `{ok:true}` | `routes/github.ts:324-342` | `routes/github.rs` | **different** | No noGuest (a guest owner can unlink); timestamp format. |
| POST `/projects/:projectId/github/pull` | perm(write) | 400 "Project not linked to GitHub" (before the token check); 400 not connected; full import (wipe the directory and `project_files`, download blobs 5 at a time, rows for blobs and trees); history `github_pull` "Pulled N changed files from GitHub" for text files (`TEXT_EXTS`, `routes/github.ts:57`); the old text is read after the wipe, so every text blob is recorded as `create` (D-009 pins this); thumbnail refresh; sync sha; 200 `{ok:true, commitSha, fileCount}` | `routes/github.ts:60-120, 345-409` | `routes/github.rs, routes/github_sync_routes.rs` | **different** | Directory not wiped (old files stay); no history or refresh; token checked first. |
| POST `/projects/:projectId/github/push` | perm(write) | 400 "Commit message required"; 400 not linked; 400 not connected; 409 `{"error":"Remote has new commits. Pull first.", localSha, remoteSha}`; compares git blob SHA-1s with the remote tree; files over 50 MiB skipped; nothing changed → 400 "Nothing to push — all files match remote."; deletions as `sha: null`; blob, tree (base_tree), commit, ref update; 200 `{ok:true, commitSha, changedFiles, deletedFiles, skippedFiles?}`; any GitHub error → 500 `{"error":"Push failed: <message>"}` | `routes/github.ts:412-603` | `routes/github.rs` | **different** | Uploads every file; never deletes; no skip; 409 without the SHAs; no counts; errors not wrapped. |
| GET `/projects/:projectId/github/status` | perm(read) | 200 `{linked:false}`; 400 not connected; 200 `{linked:true, repoFullName, branch, localSha, remoteSha, inSync}`; GitHub error → 200 `{linked:true, repoFullName, branch, error:"Cannot reach repository"}` | `routes/github.ts:606-655` | `routes/github.rs` | **different** | No noGuest; a GitHub error status is not detected. |
| POST `/projects/:projectId/github/auto-pull` | perm(write) | 200 `{pulled:false, reason:"not-linked"}` / `"no-github-token"` / `"in-sync"`; incremental pull when a sync sha exists (download changed and new blobs by sha, delete files removed remotely, remove disk files not in the remote tree, keep local edits to files unchanged remotely), else full import; history "Auto-pulled N changed files from GitHub"; refresh; 200 `{pulled:true, commitSha, fileCount}`; errors → 200 `{pulled:false, reason:"error", error}` | `routes/github.ts:125-259, 660-728` | — | **missing** | |
| GET `/repos/:owner/:repo/check` | auth → noGuest | 400 not connected; 403 "Cannot access repository" on any GitHub failure; 200 `{hasTypFiles, typFiles, defaultBranch, totalFiles}` | `routes/github.ts:731-768` | `routes/github.rs` | **different** | Only the first call maps to 403; error statuses undetected; no noGuest. |
| POST `/import` | auth → noGuest | body `{repoFullName, branch?, projectName?}`; 400 "Repository full name is required"; 400 not connected; 403 "Cannot access repository"; branch = body or default branch or main; mainFile = `main.typ` if present, else the first `.typ`, else `main.typ`; full import, no history; 201 `{ok:true, projectId, projectName, fileCount, typFileCount, mainFile}` | `routes/github.ts:771-862` | `routes/github.rs` | **different** | Extra "Invalid repo name" 400; error statuses undetected; no noGuest. |

### 4e-1. GitHub data-loss fixes (Stage C)

Rust-only behaviour from D-410 to D-412 and D-415, pinned by `tests/parity/test/github/sync-safety.test.ts` (skipped on Node) and the target-aware rows of `tests/parity/test/github/auto-pull.test.ts` (D-413). Node keeps the behaviour in the 4e table.

| Method, path | Middleware | Responses | Node | Rust | Status | Difference |
|---|---|---|---|---|---|---|
| POST `/projects/:projectId/github/pull` | perm(write) | the download goes to `DATA_DIR/.write-tmp/gh-<id>/` first; a failed tree read or download changes nothing; then files are deleted, renamed over their copies (a file with the same git sha stays in place) and `project_files` replaced in one transaction; body `{expectRemoteSha}`: a moved head → 409 `{"error":"The repository changed since the preview", remoteSha}` before anything else is read or written; `expectLocal` (D-415.1): after the guard and flush the head is re-read and the local list recomputed; a different token → 409 `{"error":"Your files changed since the preview", remoteSha}`, nothing written first; a truncated tree is refused ("partial file list", D-415.4); a blank body behaves as before | `routes/github.ts:345-409` | `sync::full_import` | **different** | D-410.1, D-410.3, D-415.1, D-415.4; rows A1-A7, E1 in `sync-safety.test.ts`. Node wipes the directory before it downloads. |
| GET `/projects/:projectId/github/pull/preview` | auth → noGuest → perm(write) | 400 "Project not linked to GitHub"; 400 "GitHub not connected"; 200 `{remoteSha, localSha, unpushed:[{path, action:"update"\|"delete"}], localToken}`: `localToken` is the lowercase hex SHA-256 of the JSON `[[path, action, localSha], ...]` of the list (sorted by path); local files the pull would replace or remove that changed since the last sync (never synced or unreadable: every such file); nothing written | — | `routes/github.rs` | **done** (Rust-only) | D-410.2, D-415.1, D-415.4; rows B1-B3, E1 in `sync-safety.test.ts`. No Node route. |
| POST `/projects/:projectId/github/auto-pull` | perm(write) | merges against the tree of the last sync sha: keeps local-only files and files changed on both sides, takes remote-only changes, downloads only the files it writes; 200 `{pulled:true, commitSha, fileCount}` without conflicts; any conflict (changed on both sides, or a remote file blocked by a local file or non-empty folder) applies nothing: 200 `{pulled:false, reason:"diverged", conflicts:[paths]}`, no blob download, sync sha unchanged; a truncated tree writes nothing; never synced → 200 `{pulled:false, reason:"never-synced"}` with no GitHub call | `routes/github.ts:125-259, 660-728` | `sync::auto_pull_inner` | **different** | D-411, D-415.2, D-415.4, D-415.5; rows C1-C3, E1 in `sync-safety.test.ts`, the target-aware rows in `auto-pull.test.ts`. Node deletes local files missing from the remote, overwrites both-sided edits and fully imports a never-synced project. |
| POST `/projects/:projectId/github/push` | perm(write) | body `{newBranch?, openPullRequest?}`; without `newBranch` the 409 stays; a never-synced project whose branch exists → 409 `{"error":"This project has not been pulled from GitHub yet. Pull first, or push to a new branch.", localSha:null, remoteSha}` (D-415.3); with it: 400 "Invalid branch name", 409 `{"error":"Branch already exists", branch}`, commit on the last sync commit, `POST git/refs`, linked branch and sync sha untouched; `openPullRequest` creates a pull request (its failure does not fail the push); 200 plain body plus `branch`, `pullRequestUrl`, `pullRequestNumber` or `pullRequestError` | `routes/github.ts:412-603` | `routes/github.rs` | **done** (Rust-only) | D-412, D-415.3; rows D1-D5 in `sync-safety.test.ts`, the never-synced row in `push.test.ts` is target-aware. Node ignores both fields and pushes a never-synced project on the head. |

### 4f. `/api/templates` (no auth) and health

`GONE` = 404 `{"error":"This template is no longer available"}`: invalid slug, unknown slug, or `is_template = 0`.

| Method, path | Middleware | Responses | Node | Rust | Status | Difference |
|---|---|---|---|---|---|---|
| GET `/api/templates` | — | 200 `{templates:[{slug, name, category, description, order, updated, thumbnailUrl:"/api/templates/<slug>/thumbnail.png"}]}`, visible only, by order then slug | `routes/templates.ts:42-44`; `lib/templates.ts:304-324` | — | **missing** | |
| GET `/api/templates/:slug/project` | — | GONE; 200 `{...row, files, ownerId:null, githubRepoFullName:null, githubBranch:null, githubLastSyncSha:null, permission:"read", template:<summary>}` | `routes/templates.ts:46-59` | — | **missing** | |
| GET `/api/templates/:slug/files-all` | — | GONE; 200 `{files}` | `routes/templates.ts:61-65` | — | **missing** | |
| GET `/api/templates/:slug/files/*` | — | GONE; then as `/shared/:token/files/*` | `routes/templates.ts:67-71` | — | **missing** | |
| GET `/api/templates/:slug/thumbnail.png` | — | GONE (even with a PNG on disk); 404 "Thumbnail not found"; 200 `image/png`, `Cache-Control: public, max-age=300` | `routes/templates.ts:74-87` | — | **missing** | |
| POST `/api/templates/:slug/copy` | SO | GONE; signed in: guest owning 20 → 403 guest_limit, else 201 `{projectId}`; no usable session (none, invalid, deleted user): RL guest creation (429) → new guest → copy → 30-day cookie only after the copy exists → 201 `{projectId}`; a failed copy deletes the new guest | `routes/templates.ts:95-129`; `lib/templates.ts:341-383` | — | **missing** | Copy: same name and main file, `copied_from_template = slug`, directory copied byte for byte, `project_files` rows duplicated. |
| GET `/api/health` | not logged | 200 `{ok:true}` | `app.ts:50` | `routes/health.rs:5-11` | **done** | |

## 5. WebSocket (`/ws/yjs/...`) as Node has it on this branch

**Update (WS-14, 2026-12-18):** wave B ported protocol v2 from `main` (D-058.1); every row below is now **done**, with
the parity file that pins it (`tests/parity/test/ws/`, passing against Node and Rust; Rust-only files skip on Node).
The Rust column points at `rust-server/src/ws/`; `rust-server/docs/ws-port.md` maps each part to its Node or Phase C
source, lists the intentional differences (§5) and the full test map (§6). The paragraph below is the original
2026-12-16 text.

The protocol will change before Rust ports it. The reconnect fix (open PR #4, branch `origin/fix/reconnect-duplication`, design in `docs/reconnect-duplication-2026-12-04.md` on that branch) adds: a `?v=2` gate (no `v=2` → 1008 before authorization), per-tab `?session=` ids, a lineage id per in-memory doc, `seq` on updates, `saved` acknowledgements and `savedSeq`, `missing`/`diskHash` in `sync`, based restores answered by `restored`, history entries for restores, and 1013 limits. Later, the perf plan's Phase C replaces the JSON number arrays with binary incremental Yjs updates. **Rust ports whatever is on `main` when the WebSocket milestone starts**; the rows below describe this branch and are the floor, not the target.

| Item | Node | Rust | Status | Notes |
|---|---|---|---|---|
| Route `/ws/yjs/:projectId/:filePath{.+}` (file path may contain `/`) | `ws/yjs-route.ts:25-27` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `connect.test.ts` (nested paths; D-073 canonical paths: `live-text.test.ts`). |
| The upgrade always succeeds; a refused socket is closed with 1008 "Unauthorized" before anything is sent; no doc is created, no file read | `ws/yjs-route.ts:35-49` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `connect.test.ts` (every authorization case as a socket). |
| Credentials: cookie `token`, else `?token=` | `ws/yjs-route.ts:32` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `connect.test.ts`. |
| `?shareToken=` | `ws/yjs-route.ts:33` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `connect.test.ts`, `budget.test.ts` (D-086 per-link budgets). |
| Authorization: project id valid, file path safe (no filesystem access), project exists; a JWT whose user exists → owner, or the collaborator's permission; a share link for this same project that is active, unexpired and under maxUses → the link's permission; both → the higher; neither → refuse | `ws/authorize.ts:39-112` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `connect.test.ts`. |
| `userInfo {userId, displayName, avatarUrl}` loaded for presence and history | `ws/authorize.ts:71-80` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `connect.test.ts`, `protocol.test.ts` (presence), `save.test.ts` (history author). |
| Message cap 8 MiB: `ws` maxPayload closes with 1009; a handler guard closes with 1009 "Message too big" | `ws/yjs-route.ts:68-77`; `ws/yjs-server.ts:29-31, 51-59, 428-431` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `connect.test.ts`, `attack.test.ts` (deleteSplits(500k) and inFrameDeleteSplits(150k) over the cap: 1009). |
| Opening a path: `stat`; only ENOENT counts as missing; any other stat error → 1008 "File cannot be opened" (logged); on disk but not a regular file → 1008 "Not a file", even when its doc is still in memory; missing and the owner is a guest (or the owner lookup failed) → 1008 "File not found"; missing and a real owner → empty doc, the first save creates the file. On Node 22, `statSync(…, {throwIfNoEntry:false})` hides ENOTDIR, which is why Node calls plain `statSync`; Rust must treat only `io::ErrorKind::NotFound` as missing | `ws/yjs-server.ts:94-112, 303-317` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `save.test.ts` ("File cannot be opened", "Not a file", guest-owned missing files). |
| Initial message `{"type":"sync","data":[…]}`: the whole doc as a v1 update, bytes as a JSON number array | `ws/yjs-server.ts:411-418` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `connect.test.ts`. |
| Doc built once per `projectId:filePath` from disk into Y.Text `content` | `ws/yjs-server.ts:157-204` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `connect.test.ts`, `sessions.test.ts`. |
| `update`: ignored for `read`; applied; relayed as `{"type":"update","data":[…]}` to the file's other open sockets | `ws/yjs-server.ts:435-457` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `protocol.test.ts`. |
| `awareness`: relayed to the file's other open sockets | `ws/yjs-server.ts:458-464` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `protocol.test.ts` (awareness > 64 KiB dropped, D-056; the D-078 bucket in `budget.test.ts`). |
| Malformed messages ignored; binary frames parsed as UTF-8 JSON too | `ws/yjs-server.ts:432-468` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `protocol.test.ts`, `connect.test.ts`. |
| Save timing: the first change arms one 5 s timer (later changes do not restart it); saves only when dirty | `ws/yjs-server.ts:189-192, 206-212` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `save.test.ts`. |
| A failed write closes every socket of the doc with 1011 "Could not save the file" and keeps it dirty | `ws/yjs-server.ts:243-255` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `save.test.ts`. |
| A save never crashes the process | `ws/yjs-server.ts:220-231, 281-301` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `save.test.ts`. |
| History on save: text changed and someone edited since the last save → `edit`/modify entry by the first editor | `ws/yjs-server.ts:257-273` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `save.test.ts`. |
| Thumbnail refresh on save | `ws/yjs-server.ts:278` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | Rust: `ws/persist.rs` notifies thumbnails after each write; `thumbnails::tests` (UNIT_ONLY.md: the render itself is not a socket-visible event). |
| GC: 60 s after the last socket closes, a final save, then the doc is destroyed and dropped even if that save failed; a new socket cancels the timer | `ws/yjs-server.ts:197-201, 281-301, 471-479` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `save.test.ts`. |
| Guest caps on saves: owner's guest status cached at open; a save over 5 MB (file) or 20 MB (project, the old file counted out) is not written, all sockets close with 1009 "Document too large. Sign in to store larger documents.", dirty cleared; on a cap hit the owner is looked up again (a claimed project saves); a failed check skips the save and keeps it dirty | `ws/yjs-server.ts:61-133, 219-241` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `save.test.ts`, `reconnect.test.ts`. |
| Presence: project-wide `{"type":"presence","users":[{userId, displayName, avatarUrl}…]}`, unique by user, anonymous sockets as one `{userId:"__anonymous__", displayName:"Anonymous" or "<n> anonymous", avatarUrl:null, anonymous:true}`; sent to every socket of the project after each join and leave | `ws/yjs-server.ts:319-388, 420-423, 480-486` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `connect.test.ts`, `protocol.test.ts`; D-087's send rule on broadcasts: `attack.test.ts`. |
| Log lines quote the path (`JSON.stringify`), so a newline cannot forge a line | `ws/yjs-server.ts:251, 290, 313` | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | Rust unit test `ws::doc::tests::open_error_log_line_escapes_newlines` (log lines are not part of parity). |
| Text offsets: Yjs counts UTF-16 code units | yjs 13.6.29 | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | Rust builds its documents with UTF-16 offsets (D-048); `reconnect.test.ts` (non-BMP text), `protocol.test.ts` (restores). |
| Flush dirty docs on SIGTERM | none | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `shutdown.test.ts` (1001 and the flush), `shutdown-recovery.test.ts` (recovery files, D-076 amended). Rust-only improvement. |
| Reconnect protocol v2 (see above) | PR #4, not on this branch | `ws/` (wave B; `rust-server/docs/ws-port.md`) | **done** | `sessions.test.ts`, `reconnect.test.ts` (the real web client), `protocol.test.ts`. |
| Phase C binary incremental updates | not started | `ws/wire.rs`, `ws/route.rs`, `ws/frames.rs` | done (Rust-only) | Ported in Stage C as protocol v3 (D-211); Node stays v2 only. See §5b. |

### 5a. Rust-only protections of rounds 3 and 4 (added WS-14d, 2026-12-18)

These rows have no Node counterpart: Node has none of the protection, so each file is
`describe.skipIf(TARGET === "node")` (some rows only in the final release run, `PARITY_FINAL_RUN=1`). They are not
parity items; they are listed so nobody looks for the Node side. Decisions: ws-port.md §9.

| Item | Node | Rust | Status | Notes |
|---|---|---|---|---|
| Per-permission transport limits: readers' messages and frames capped at 256 KiB (1009), writers 8 MiB, own upgrade (D-101, D-102) | one `ws` `maxPayload` of 8 MiB for every socket | `ws/transport/` | **done** | `resources-transport.test.ts`. Rust-only: Node buffers any frame up to 8 MiB for readers too. |
| Partial-frame budgets, the 16 KiB per 30 s stall rule, the 120 s unfinished-message lifetime and eviction; control frames never count as delivery (D-101, D-121.1, D-121.2) | none: `ws` holds a partial frame up to 8 MiB with no timer | `ws/transport/partial.rs` | **done** | `resources-partial.test.ts` (stalled readers, H1 pings, H2 oversubscribed budgets; two RSS rows in the final run). A stalled socket is dropped with no close frame. |
| Partial eviction among protected holders: the slowest recent rate goes first (D-208) | none | `ws/transport/partial.rs` | **done** | `resources-partial.test.ts` (D-208 row, Rust only) and partial.rs unit tests. Residual: attackers each faster than the honest upload can still evict it. |
| The write-stall rule and zero-copy fragmented writes; the shared sync payload (D-102, D-121.4) | none: `ws` queues a whole sync per socket | `ws/transport/sink.rs`, `ws/route.rs` | **done** | `resources-sync.test.ts` (sockets that never read are dropped, an honest reader still syncs; RSS rows in the final run). |
| Socket caps: 256 per IP, 64 per identity (link identities exempt), 1,000 link sockets per project; 48 KiB per socket in the ledger (D-104, D-121.6); `X-Real-IP` trusted only from `TRUSTED_PROXIES` (D-121.5) | none | `ws/transport/caps.rs`, `security/rate_limit.rs` | **done** | `resources-caps.test.ts` (1013 at the 257th socket of an IP and the 65th of an account; RSS of 1,000 idle sockets in the final run). The project cap is unit-tested only. |
| Document caps by shed key with fair share, headroom and eviction; 4 missing documents per reader, 16 per writer (D-104, D-116, D-121.3) | none (a reader on a deleted file stays allowed) | `ws/mod.rs`, `ws/doc/` | **done** | `resources-open.test.ts`. The shared row `reconnect.test.ts` (reader on a deleted file) stays green on both. |
| The reader gate: per-IP connect bucket (120, 3/s) and a reader pool (25 %); readers are never locked out as a link class (D-094 amended, D-115, D-118) | none: no reader gating | `ws/budget.rs`, `ws/authorize.rs`, `ws/route.rs` | **done** | `budget.test.ts`, the "readers are never locked out as a link class" describe (Rust only). Replaces D-086's read-link cooldown. |
| Share-link minting rate limit (60 an hour, 500 a day per account) and 100 active links per account (D-107, D-116) | none | `routes/share.rs`, `security/rate_limit.rs` | **done** | `share/share-mint-limit.test.ts` (Rust only; the active-link cap is unit-tested in `routes::share`). |
| RSS returns toward idle after a spike: `malloc_trim` on Linux (D-123) | none | `memtrim.rs` | **done** | `resources-rss.test.ts` (Linux, release, `PARITY_FINAL_RUN=1`; a Linux-only unit test runs in CI). |
| Atomic live-file writes through `DATA_DIR/.write-tmp/` (D-108.4) | `writeFileSync` in place | `storage.rs` | **done** | Rust unit tests (`storage`, `persist`); `save.test.ts` stays green on both. `.write-tmp` is not a project for either server (it matters for a rollback). |
| Scan caps, history queue limit, presence coalescing, in-flight and estimator changes (D-105, D-108, D-113, D-124) | none | `ws/scan.rs`, `ws/doc/`, `ws/presence.rs`, `ws/cost.rs` | **done** | Rust unit tests; not socket-visible rows. |
| IPv4-mapped IPv6 clients (`::ffff:a.b.c.d`) share the IPv4 address's rate-limit buckets (D-130.2, D-132) | keyed apart from the IPv4 address | `ratelimit` client key | **different** | Intentional: one client must not double its limits. `rate-limit-other.test.ts` asserts the shared bucket on Rust and separate buckets on Node. |
| The sender of a refused frame that resets the document is closed 1013 "Update too costly to apply; document reset"; every other socket gets "Document reset; reconnect"; the web client counts only that reason and "Update too costly to apply; reconnect" as refusals of its own frame (D-133) | the sender gets "Document reset; reconnect" like every socket | `ws/frames.rs` refuse_costly, `apps/web` yjs-setup.ts | **different** | Intentional: the web client must not stop on another writer's reset. `attack.test.ts`, `validation.test.ts`, `apply-process.test.ts`, `budget.test.ts` expect the sender's reason per target; bystanders unchanged. |
| The sender of a frame refused by the HARD ceiling or the memory budget is closed 1013 "Document too large; reconnect", whether or not the document is reset; the web client never counts it (D-207) | no such refusal | `ws/frames.rs` refuse_costly, `ws/protocol.rs` SIZE_LIMIT | **different** | Intentional: an honest tab on the largest document must back off, not stop for good. `attack.test.ts` expects it on Rust only. |

### 5b. Live-collaboration stages after the cut-over (D-200 on)

Rust-only behaviour added after the cut-over. Rows with a Node counterpart are target-aware (each target's behaviour
asserted); the rest are Rust-only rows. Decisions: `docs/phase-r-decisions.md` from D-200.

| Item | Node | Rust | Status | Notes |
|---|---|---|---|---|
| A sync to an account writer lists the file's server recovery copies (`"recovery":[ms,...]`); `{"type":"recovery","op":"get"\|"discard","at":N}` returns or deletes one (D-202) | none: recovery files are Rust-only (D-085) | `ws/recovery.rs`, `ws/frames.rs`, `ws/protocol.rs` | **different** | `shutdown-recovery.test.ts` (Rust only). With no recovery copy the sync is byte-identical to Node's. |
| Anonymous session keys are per share link: `anon:<linkId>:<sid>` (accounts keep `<userId>:<sid>`, no link keeps `anon:<sid>`) (D-205.1) | one `anon:<sid>` namespace for every anonymous socket | `ws/sessions.rs`, `ws/route.rs` | **different** | Intentional: the per-link key scopes which saved seqs a session id reads; client-id ownership (`sid:<sid>`, D-050) stays global, so anyone who learns a tab's session id could claim its client ids (the sid travels only in that tab's WS URL). Rust unit tests (`sessions`); `sessions.test.ts` rows use one link and stay green on both. |
| Separate 1008 reasons: "Update adds changes from too many clients" (client cap), "This tab used too many client ids; reload the page" (claim evicted), "Update exceeds a structural limit" (scan limits); unreadable bytes stay "Update could not be read" (D-205.2) | one MALFORMED / OTHER_TAB reason for each | `ws/validate.rs`, `ws/scan.rs`, `ws/protocol.rs` | **different** | Rust only; `validation.test.ts` asserts the reasons, Rust unit tests cover each (`validate`, `scan`). |
| Deleted files stay deleted: a path deleted over HTTP is tombstoned (30 days, 10,000 at most and 1,000 per project, `DATA_DIR/.ws-deleted.jsonl`, bounded at 8 MiB of appends; D-225); a socket opening a missing file under a tombstone is closed 1008 "This file was deleted" (D-206) | the reconnecting tab restores the file | `ws/tombstones.rs`, `ws/mod.rs`, `state.rs` | **different** | Intentional: D-058.5 covered only connected tabs. `live-text.test.ts` (Rust only) and Rust unit tests (`tombstones`, `ws::route`). Node ignores the file. |
| A writer's sync carries `"ackApplied":true` and its update frames with a `seq` are answered by `{"type":"applied","seq":n}` when no `saved` is sent at once; one waits at most in the writer, the latest wins (D-203) | none | `ws/protocol.rs`, `ws/frames.rs`, `ws/route.rs` | **different** | Intentional: the client counts edits up to `max(appliedSeq, confirmedSeq)` as the server's to save. `sessions.test.ts` asserts it on Rust and its absence on Node. |
| A failed save is retried after `min(60 s, 2 s x 2^(n-1))` (n = consecutive failures, reset by a save); a no-op writer frame on a dirty document with no save armed arms one; a no-op seq on a clean document is not kept (D-203) | the document stays dirty until the next change or the GC | `ws/doc/save.rs`, `ws/frames.rs` | **different** | Intentional. `save.test.ts` (Rust only) and Rust unit tests `ws::doc::tests::r6_saves`. |
| What a restore integrated is relayed to the other sockets as `{"type":"update","data":[..],"restore":true,"replaced":<bool>}` (D-204); every other relay is unchanged | the plain `{"type":"update","data":[..]}` | `ws/protocol.rs`, `ws/frames.rs` | **different** | Intentional. `protocol.test.ts` (target-aware) and Rust unit tests `ws::protocol`, `ws::doc::tests::r7_restores`. |
| Restores that replaced text from one session (`seq_key`) on one document within 5 minutes of that session's previous such restore share one History group; the ids live on `Collab` (10,000 at most, the oldest dropped) and survive a document reset (D-204) | each such restore is its own History group | `history/mod.rs`, `ws/mod.rs`, `ws/frames.rs`, `ws/persist.rs` | **different** | Intentional. `protocol.test.ts` (Rust only) and Rust unit tests `history::tests`, `ws::tests`, `ws::doc::tests::r7_restores`. |
| `?v=2` and `?v=3` are both accepted for one release; any other `v` is 1008 OUT_OF_DATE; v2 sockets are byte-identical (D-211) | none (v2 only; PR #14 not on main) | `ws/route.rs`, `ws/wire.rs` | **different** | Intentional. `v3.test.ts` (Rust only); `connect.test.ts` is target-aware for `v=3`. |
| A v3 resume (`lineage` + `sv`) of a socket's first sync is answered with a diff (`full:false`) when the lineage matches, `sv` is readable and the diff is at most 32 KiB (`DIFF_SYNC_MAX_BYTES`, D-226); otherwise, and for every later sync, `full:true` (D-211) | none (v2 only; PR #14 not on main) | `ws/wire.rs`, `ws/doc.rs` | **different** | Intentional, Rust-only. `v3.test.ts`. |
| A v3 relay header is `{}` or `{"restore":true,"replaced":<bool>}` exactly where D-204 sends its restore JSON; the v3 sync header carries `ackApplied` and `recovery` as the v2 head does (D-211, D-202, D-203) | none (v2 only; PR #14 not on main) | `ws/wire.rs`, `ws/frames.rs` | **different** | Intentional. `v3.test.ts` compares the header text exactly. |
| A v3 writer's undecodable `base`, bad layout, header or `seq`, or a text frame of type "update", closes the socket 1008 MALFORMED; v2 ignores them (D-211) | none (v2 only; PR #14 not on main) | `ws/frames.rs`, `ws/wire.rs` | **different** | Intentional: undecodable base closes on v3 only. `v3.test.ts`. |
| Tests that drive the web client (`tests/parity` reconnect, reconnect-node-rows, editor-binding, text-source) run against Rust only; Node's copies are skipped (D-213) | the web client speaks v3 only; Node closes v3 with 1008 | `tests/parity`, `apps/server/test/ws-reconnect.test.ts` | **different** | Intentional. Node's v2 behaviour stays pinned by connect, protocol, sessions, save and live-text on both targets. |

## 6. Background jobs

| Item | Node | Rust | Status | Notes |
|---|---|---|---|---|
| Template seeding, awaited before listening: each `<TEMPLATES_DIR>/<slug>/` in sorted order, skipping `_*`, `.*` and non-directories; slug `^[a-z0-9]+(-[a-z0-9]+)*$`, ≤ 64, not a category name; an existing slug is never touched; `template.json` validated (name non-empty, category accounting\|legal\|internal, description, integer order, optional safe `mainFile`, `updated` YYYY-MM); regular files and directories copied (dotfiles, symlinks and the root `template.json` skipped); main file must exist; rows in one transaction; files removed on failure; problems logged, never thrown; log `Templates: N created, N already present, N invalid` | `index.ts:14-21`; `lib/templates.ts:51-85, 144-301` | — | **missing** | |
| Template owner: the user whose github_login matches `TEMPLATE_OWNER_GITHUB_LOGIN` (any case), else the system user (`system`/`templates`, "Templates"), created on first use; `handOverTemplates` moves system-owned templates on that user's GitHub sign-in | `lib/templates.ts:87-142`; `routes/auth.ts:291-299` | — | **missing** | |
| Thumbnail registry and start-up: remove stale `.*.tmp.png`; register every visible template; schedule a render (delay 0) for each missing PNG; in the background | `index.ts:25`; `lib/thumbnails.ts:39-40, 218-260` | — | **missing** | |
| Scheduling: per-slug debounce of 30 s (0 for seeding, visibility on and start-up); renders run one at a time | `lib/thumbnails.ts:41-44, 203-216` | — | **missing** | No D-004 hook for the 30 s yet. |
| Refresh triggers: PUT/POST/DELETE file, WebSocket save, GitHub pull and auto-pull, PATCH mainFile, PATCH isTemplate true (immediate) | `routes/projects.ts:254-262, 394, 469, 515`; `ws/yjs-server.ts:278`; `routes/github.ts:383, 702` | — | **missing** | |
| Render command: `typst compile --root <dir> --font-path <font dir> --ignore-system-fonts --format png --pages 1 --ppi 50 <mainFile> <tmp>`, cwd = project dir; env = the server's env plus `TYPST_PACKAGE_PATH` = `TYPST_PACKAGE_CACHE_PATH` = `<thumbs>/.typst-packages` (emptied before each render) and every proxy variable = `http://127.0.0.1:9`, `NO_PROXY`/`no_proxy` = "" | `lib/thumbnails.ts:25-31, 79-118, 153-178` | — | **missing** | |
| Package pre-scan: any `.typ` ≤ 1 MiB under the project (symlinks not followed) matching `"@[A-Za-z0-9_-]+/` fails the render without running Typst | `lib/thumbnails.ts:32-35, 61-76, 152` | — | **missing** | |
| Limits: 20 s timeout with SIGKILL; 1 MiB output buffer; PNG over 2 MiB = failure; rendered to a temp file and renamed only on success (a failure keeps the previous PNG) | `lib/thumbnails.ts:17-22, 95-118, 179-186, 198-200` | — | **missing** | |
| Failure logging: missing binary logged once per process ("Thumbnails: Typst CLI not found (<bin>); …"); else "Thumbnails: rendering <slug> failed: <reason>", reason "timed out after 20 s" or the first 3 non-empty stderr lines joined by " / ", cut at 300 chars + "…" | `lib/thumbnails.ts:120-131, 187-197` | — | **missing** | |
| Idle-guest cleanup: first run 5 min after start, then every 24 h, timers never hold the process; guests with `julianday(coalesce(last_seen_at, created_at)) < julianday(now − 30 d)`; each re-checked inside the transaction that deletes it (`deleteUserRows`: unlink share links, delete projects with cascades, collaborator rows, created share links, null their history user, the user); directories removed after commit; a failing guest is logged and skipped; log "Cleanup: removed N idle guests" | `index.ts:28`; `lib/cleanup.ts:6-83`; `lib/users.ts:16-64` | — | **missing** | |
| Rate-limit sweeping: lazy, during a hit at most every 60 s; at most 10,000 keys, oldest windows evicted | `middleware/rate-limit.ts:17-19, 41-118` | — | **missing** | |
| Last-seen throttle: at most one `last_seen_at` write per user per hour (ISO time); at most 10,000 users remembered; a failed write is forgotten so the next request retries | `middleware/auth.ts:15-65` | — | **missing** | |

## 7. Serving, process, Docker, CI

| Item | Node | Rust | Status | Notes |
|---|---|---|---|---|
| Static files from `../web/dist` (cwd-relative), production only, registered after the WebSocket route | `app.ts:106-118`; `index.ts:33-34` | — | **missing** | tower-http `fs` is a dependency but unused. |
| SPA fallback: any unmatched GET → `index.html` | `app.ts:115-116` | — | **missing** | Node also answers unknown GET `/api/*`, `/api` and plain GET `/ws/*` with index.html; D-009 K3-BUG-1: Rust answers 404 for `/api*` and a 4xx for `/ws/*`. |
| Page metadata: GET `/`, `/templates`, `/templates/*` → `index.html` with `<title>` and `<meta name="description">` for the gallery, a category, or a visible template (HTML-escaped; index.html read once and cached); falls through when there is no metadata, the lookup fails, or index.html is unreadable | `app.ts:81-101, 108-113`; `lib/html-meta.ts:50-97` | — | **missing** | |
| Request log: hono `logger()` prints `<-- GET /path?query` and `--> GET /path?query 200 3ms` to stdout for every request except exactly `/api/health` (WebSocket upgrades included) | `app.ts:19-23` | `main.rs:72` | **different** | Rust: `TraceLayer` spans at DEBUG, nothing at `info`, no exclusion. Node logs query strings, so `?token=`, `?shareToken=` and OAuth `?code=` reach its log. |
| CORS (hono `cors`): `Access-Control-Allow-Origin: <CORS_ORIGIN>` only when the request's Origin equals it; `Access-Control-Allow-Credentials: true` on every response; `Vary: Origin`; any OPTIONS → 204 with Allow-Methods `GET,HEAD,PUT,POST,DELETE,PATCH` and Allow-Headers echoing the request | `app.ts:24-30` | `main.rs:57-66` | **different** | Rust's layer panics at start-up (fact 2). |
| Bind `0.0.0.0:PORT`; log line `Server running at http://localhost:<port>` (the CI docker job greps "Server running") | `index.ts:36-48` | `main.rs:75-79` | **done** | Rust's line has a tracing prefix. |
| Start-up order: schema → template seeding (awaited) → thumbnails (background) → cleanup timer → WebSocket route → static routes → listen | `index.ts:10-46` | `main.rs:44-81` | **different** | Rust: pool and tables, then listen. |
| Graceful shutdown | none: SIGTERM kills the process and unsaved Yjs edits (up to 5 s) are lost; as PID 1 in Docker with no handler, SIGTERM is ignored until Docker's SIGKILL 10 s later | `main.rs:81` (no `with_graceful_shutdown`) | **missing** | Rust-only improvement: on SIGTERM/SIGINT stop accepting, close sockets, flush dirty docs, exit 0. |
| Docker image: multi-stage (pnpm base, web build, production server deps, Typst CLI stage, final `node:22-slim`) | retired Node `Dockerfile:8-89` | none | **missing** | |
| Typst CLI 0.14.2 pinned by sha256 (musl, amd64 and arm64); CI reads the same ARG lines | retired Node `Dockerfile:41-59`; `.github/workflows/ci.yml` (templates job) | none | **missing** | |
| Runtime env and layout: `NODE_ENV=production`, `PORT=3000`, `TYPST_FONT_DIR=/app/apps/web/dist/fonts/typst`, `TEMPLATES_DIR=/app/templates`; `WORKDIR /app/apps/server`; `/app` root-owned and read-only; data dir owned by uid 1000 | retired Node `Dockerfile:66-80` | none | **missing** | |
| Non-root: the entrypoint, started as root, chowns entries under the data dir not owned by node:node (symlinks not followed), then `setpriv` to node (uid/gid 1000) and execs the server as PID 1 | retired Node `docker-entrypoint.sh:14-28` | none | **missing** | |
| `HEALTHCHECK` every 30 s (start period 60 s) with `node -e fetch(…/api/health)` | retired Node `Dockerfile:85-86` | none | **missing** | A Rust image has no node: needs another probe. |
| Compose service: volume `app-data:/app/apps/server/data`, env list, `127.0.0.1:${HOST_PORT}:3000` | `docker-compose.yml` | none | **missing** | |
| CI `checks` job: server tests, type-checks, lint, web build | `.github/workflows/ci.yml` | none | **missing** | No cargo build, test or clippy; no parity job. |
| CI `templates` job (Typst check of every template) | `.github/workflows/ci.yml` | — | n/a | Independent of the server. |
| CI `docker` job: builds the image; root-owned volume takeover; PID 1 is `node` as uid 1000 with no capabilities; `db.sqlite` exists; templates listed; guest creation 201; every thumbnail rendered; stale temp file removed; restart changes owners only once | `.github/workflows/ci.yml` | none | **missing** | Its checks assume PID 1 is `node`. |

## 8. Node tests → parity area

Each Node test file maps to `tests/parity/test/<area>/`, following the check plan (waves K1 to K3) and D-006. A test that cannot be black-box (pure functions, fake timers, injected failures) gets a `UNIT_ONLY.md` row and a Rust unit test (D-005).

| Node test file | Area(s) | Black-box form, and what stays unit-only |
|---|---|---|
| `test/body-limit.test.ts` | `security/` | Oversized PUT with Content-Length and streamed POST → 413; 1 MiB save OK. "is 10 MiB" is a constant: covered by the boundary tests. |
| `test/claim.test.ts` | `guests/` | Login, register, GitHub callback and connect with a guest cookie (GitHub mock); logout clears `claimed`. `deleteUserCascade` → unit (Rust `db::users`) plus a guests/ test through cleanup. "Claiming fails" needs an injected failure → unit. |
| `test/cleanup.test.ts` | `guests/` | `GUEST_CLEANUP_FIRST_RUN_MS`/`INTERVAL_MS` hooks and seeded `last_seen_at`/`created_at`. The two race tests and the timer test → unit. |
| `test/content-disposition.test.ts` | `security/` | GET download with hostile names. The `contentDisposition()` cases → unit. |
| `test/guest-auth.test.ts` | `guests/` | `/me` isGuest, deleted user → 401 + cookie cleared, last_seen_at written at most once, guest cookie re-issue (needs a token with an old `iat`), forbidGuest. Throttle eviction (10,000 entries), hour expiry, failed write → unit. |
| `test/guest-limits.test.ts` | `guests/` | All 15 guest-forbidden routes (auth, share, GitHub), the project limit and the size caps over HTTP; the WebSocket caps go to `ws/` (D-006). `projectDirSize` → unit. |
| `test/health-log.test.ts` | `security/` (in `smoke.test.ts`) | Server output contains `/api/does-not-exist`, not `/api/health`. |
| `test/html-meta.test.ts` | `serving/` | `production: true` with `WEB_DIST` holding an index.html. `metaForPath`/`injectMeta` cases through served pages where possible; cache and read-failure cases → unit. |
| `test/jwt-secret.test.ts` | `security/` | Start with `production: true` and missing, blank or placeholder secrets → non-zero exit naming JWT_SECRET; dev fallback via a token signed with the dev secret. |
| `test/oauth.test.ts` | `auth/` | GitHub mock + `GITHUB_OAUTH_URL`/`GITHUB_API_URL`; state, connect cookie, token purposes. `verifyConnectToken` direct cases → through `/me` and the callback. |
| `test/project-starter.test.ts` | `projects/` | POST project, read `main.typ` back. |
| `test/rate-limit.test.ts` | `security/` | Login/register/set-password limits with `X-Real-IP`/`X-Forwarded-For`. `FixedWindowStore` and `ipBucket` cases, and "restores access once the window has passed" (needs time) → unit. |
| `test/routes-path.test.ts` | `security/` | As is (needs the share and project file routes). |
| `test/schema-templates.test.ts` | `templates/` (`schema.test.ts`, D-006) | Full schema snapshot on a fresh and on an upgraded pre-Release-1 `db.sqlite`, through `openDb`; `security/smoke.test.ts` only checks that the 7 tables exist. |
| `test/share-links.test.ts` | `share/` | As is. |
| `test/smoke.test.ts` | `security/` (`smoke.test.ts`) | Plus the harness's own test in `harness/` (K0-01). |
| `test/storage.test.ts` | `security/` (+ `templates/` for copies) | Round-trips through the file routes. `resolveProjectPath` and `copyProjectDir` direct cases → unit. |
| `test/template-toggle.test.ts` | `templates/` (+ `thumbnails/` for the render assertions) | PATCH isTemplate/mainFile, list names. Registry assertions become "a PNG appears" with a fake Typst. |
| `test/templates-routes.test.ts` | `templates/` (+ `auth/` for the parts without a template copy, D-006; `ws/` for the socket isolation test) | Fixtures dir as `TEMPLATES_DIR`; `X-Real-IP` for the per-IP quota. "Copy fails after the guest is created" needs an injected failure → unit. |
| `test/templates-seed.test.ts` | `templates/` | Seeding observed through `/api/templates`, the DB and the project dirs; restarts with `dataDir` reuse. `isValidTemplateSlug` cases → unit or through seeding. |
| `test/thumbnails.test.ts` | `thumbnails/` | Fake Typst with argv log (D-007); `THUMBNAIL_TIMEOUT_MS`; debounce and coalescing with `THUMBNAIL_DEBOUNCE_MS` (D-008). |
| `test/ws-authorize.test.ts` | `ws/` | Each case as a real socket: sync received or 1008. |
| `test/ws-guest-limit.test.ts` | `ws/` | `YJS_SAVE_DEBOUNCE_MS`/`YJS_GC_MS` hooks. The two owner-lookup-failure tests → unit. |
| `test/ws-integration.test.ts` | `ws/` | As is. |
| `test/helpers.ts`, `test/setup.ts` | harness | Replaced by `tests/parity/src/db.ts`, `auth.ts`, `server.ts` (D-003). |
| `test/fixtures/templates/` | `templates/` | Copied to a temp dir and passed as `TEMPLATES_DIR`. |
| (no Node test) | `history/`, `github/`, `projects/`, `share/`, `auth/` | Characterisation from the route code: the 3 history routes, all 9 GitHub routes, files-all, download, project CRUD, `/shares/:token`, join, `/shared/*`, register/login/me/dev-login/set-password basics. |
