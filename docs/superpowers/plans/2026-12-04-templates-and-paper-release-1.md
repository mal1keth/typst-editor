# Public Templates + Paper (Release 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Logged-out visitors land on a gallery of 15 India-specific business templates, get a private guest copy to edit and download, and can sign in to keep it; every screen on that path uses the new "Paper" look in light and dark.

**Architecture:** Guests are real `users` rows (`auth_provider = 'guest'`) logged in with the existing JWT cookie, so existing permission, sync and history code applies. Templates are ordinary projects flagged `is_template`, seeded from `templates/` in the repo, read through new public routes and copied per visitor. The frontend gets CSS-variable tokens (light/dark), real routes via react-router, and restyled public-path screens.

**Tech Stack:** Hono + better-sqlite3 + drizzle (apps/server), Vitest, React 19 + Vite + Tailwind v4 + react-router 7 + CodeMirror 6 (apps/web), typst.ts 0.7.0-rc2 in a worker, Typst CLI for thumbnails and template checks.

**Spec:** `docs/superpowers/specs/2026-12-03-templates-and-paper-redesign-design.md` (read it first; this plan covers its "Release 1"). Release 2 gets its own plan.

## Global Constraints

- Base branch: `fix/phase-0-security`. Work in a new worktree `/Users/z/prog/typst-editor-templates` on branch `feat/templates-paper`. Never touch `/Users/z/prog/typst-editor-phase0` or the `main` checkout.
- Spec file/line references describe `main`; re-read the same code on the base branch before editing.
- Schema changes are additive and idempotent in `apps/server/src/db/init.ts`; the production DB has data that must survive.
- `rust-server/` is out of scope. Do not restructure `EditorLayout.tsx` logic (later audit phases rewrite it); add props and change class names only.
- No Typst registry packages in templates. Templates name only the fonts `Noto Sans` and the typst defaults.
- Copy rules: sentence case, no uppercase tracked labels, curly quotes, `…`; legal label text exactly: "Template only. Not reviewed by a lawyer and not legal advice. Have a lawyer check it before you sign." Accounting label exactly: "Check the GST fields with your accountant before issuing." Never the word "reviewed" as a claim; show "Last updated".
- Guest limits (exact): 20 projects per guest; 10 new guests per IP per hour; 5 MB per file and 20 MB per project for guests; guest cookie 30 days sliding; stale after 30 days idle.
- Colours, sizes and motion come only from the spec's token table. No violet, gradients, glow, blur or bounce. Accent is never a button fill.
- Server tests: `pnpm --filter @typst-editor/server test`. Type checks: `pnpm --filter @typst-editor/server type-check` and `pnpm --filter @typst-editor/web type-check`. Web build: `pnpm --filter @typst-editor/web build`.
- Commit after each task on `feat/templates-paper`. Never push, never deploy; Task 22 is run by the controller after the owner confirms.
- Downloads allowed by this plan, from official sources only: Noto Sans static TTFs (github.com/notofonts, OFL) and the Typst CLI release binary (github.com/typst/typst) inside the Dockerfile.

## Review Focus

1. A valid cookie for a real (non-guest) account is present when another account logs in: nothing is moved between accounts. Only guest users are ever claimed. (Task 6)
2. A guest cookie whose user row was deleted by cleanup: authenticated routes answer 401, and "Use this template" quietly creates a fresh guest instead of failing with a foreign-key error. (Tasks 2, 5)
3. The owner hides or deletes a template while a visitor has its page open: copy answers 404 with a readable message, the gallery list no longer shows it, and the client returns the visitor to the gallery. (Tasks 5, 15)
4. Money edge values: 0, 999, 1,00,000, 1,00,00,000, fractional paise that round, and negatives format correctly in digits and words. (Task 10)
5. The Typst CLI is missing or a template fails to compile: the server still starts, the thumbnail route answers 404, and the card shows a placeholder. (Tasks 8, 15)

---

## File map

**Server (apps/server/src)**
- `db/init.ts`, `db/schema.ts`: new columns.
- `lib/auth-cookie.ts` (new): cookie helpers shared by auth and template routes.
- `lib/guest.ts` (new): guest creation and limits.
- `lib/users.ts` (new): `deleteUserCascade`.
- `lib/claim.ts` (new): move a guest's projects to a signed-in user.
- `lib/templates.ts` (new): seeding, owner resolution, lookup, copy.
- `lib/cleanup.ts` (new): stale guest removal and its timer.
- `lib/thumbnails.ts` (new): CLI rendering, cache, debounce.
- `lib/html-meta.ts` (new): per-route `<title>` and description.
- `middleware/auth.ts`: user-exists check, `isGuest`, last-seen touch. `middleware/guest.ts` (new): `forbidGuest`.
- `routes/templates.ts` (new). `routes/auth.ts`, `routes/projects.ts`, `routes/share.ts`, `routes/github.ts`, `app.ts`, `index.ts`: wiring.

**Templates (repo root)**
- `templates/_shared/lib.typ`, `templates/_shared/test.typ`, `templates/sync-lib.sh`, `templates/check.sh`, `templates/<slug>/{template.json,main.typ,lib.typ}` × 15.

**Web (apps/web/src)**
- `styles/tokens.css` (new), `styles/globals.css`, `index.html`, `lib/theme.ts` (new).
- `components/ui/{Button,Field,Notice,ThemeSwitch,Wordmark}.tsx` (new).
- `App.tsx` (router), `pages/{GalleryPage,TemplatePage,EditorPage,SharePage}.tsx` (new).
- `lib/api.ts`, `stores/authStore.ts`, `stores/projectStore.ts`, `hooks/useTypstCompiler.ts`, `workers/typst-compiler.worker.ts`.
- `components/Editor/editorTheme.ts` (new), `components/Layout/GuestBar.tsx` (new), restyles of `Layout/*`, `Editor/*`, `Preview/*`, `FileTree/*`, `Auth/LoginPage.tsx`.
- `public/fonts/typst/NotoSans-{Regular,Bold,Italic,BoldItalic}.ttf` (new).

---

### Task 0: Worktree and baseline

**Files:** none changed except docs copied in.

- [ ] **Step 1:** Use superpowers:using-git-worktrees to create `/Users/z/prog/typst-editor-templates` on new branch `feat/templates-paper` from `fix/phase-0-security`.
- [ ] **Step 2:** Copy `docs/superpowers/specs/2026-12-03-templates-and-paper-redesign-design.md` and this plan from `/Users/z/prog/typst-editor/docs/superpowers/` into the worktree at the same paths. Append `.superpowers/` to `.gitignore`.
- [ ] **Step 3:** `pnpm install`. If native builds are blocked, add to `pnpm-workspace.yaml`: `allowBuilds: { better-sqlite3: true, esbuild: true }` (the phase-0 worktree has this uncommitted).
- [ ] **Step 4:** Run server tests, both type-checks and the web build. Expected: all pass. If the baseline fails, stop and report; do not fix base-branch bugs here.
- [ ] **Step 5:** Commit: `chore: add templates/Paper spec and plan`.

---

### Task 1: Schema additions

**Files:** Modify `apps/server/src/db/init.ts`, `apps/server/src/db/schema.ts`, `apps/server/test/helpers.ts`. Test: `apps/server/test/schema-templates.test.ts`.

**Interfaces — Produces:**
- `users.lastSeenAt` (`last_seen_at TEXT`).
- `projects.isTemplate` (`is_template INTEGER NOT NULL DEFAULT 0`, boolean mode), `templateSlug` (`template_slug TEXT`, unique index `projects_template_slug_idx`), `templateCategory`, `templateDescription`, `templateOrder` (INTEGER), `templateUpdated` (`template_updated TEXT`, e.g. `"2026-12"`), `copiedFromTemplate` (`copied_from_template TEXT`).
- `init.ts`: `function addColumnIfMissing(sqlite, table: string, column: string, ddl: string): void` using `PRAGMA table_info`; replace the existing try/catch `password_hash` migration with it.
- `test/helpers.ts`: `createUser(displayName?, opts?: { authProvider?: string; githubLogin?: string })`, `createGuest(): Promise<string>`, `createProject(ownerId, files?, opts?: Partial<{ name; isTemplate; templateSlug; templateCategory; templateDescription; templateOrder; templateUpdated }>)`.

- [ ] **Step 1: Failing tests**
```ts
it("initDb is idempotent", () => { initDb(); initDb(); });
it("adds template and guest columns", () => {
  const cols = (t: string) => sqlite.prepare(`PRAGMA table_info(${t})`).all().map((c: any) => c.name);
  expect(cols("users")).toContain("last_seen_at");
  expect(cols("projects")).toEqual(expect.arrayContaining([
    "is_template","template_slug","template_category","template_description",
    "template_order","template_updated","copied_from_template"]));
});
it("template_slug is unique", async () => {
  const u = await createUser();
  await createProject(u, undefined, { isTemplate: true, templateSlug: "x" });
  await expect(createProject(u, undefined, { isTemplate: true, templateSlug: "x" })).rejects.toThrow();
});
it("upgrades a pre-existing DB", () => { /* create old-shape users/projects tables in a fresh sqlite file, insert a row, run the same migration function, expect row kept and is_template = 0 */ });
```
- [ ] **Step 2:** Run; expect FAIL (columns missing).
- [ ] **Step 3:** Implement columns in `init.ts` (via `addColumnIfMissing`, index after columns) and `schema.ts`; extend helpers.
- [ ] **Step 4:** Full server test run passes. **Step 5:** Commit `feat(server): schema for guests and templates`.

---

### Task 2: Guest identity in auth

**Files:** Create `lib/auth-cookie.ts`, `lib/guest.ts`, `middleware/guest.ts`. Modify `lib/jwt.ts`, `middleware/auth.ts`, `routes/auth.ts`. Test: `test/guest-auth.test.ts`.

**Interfaces — Produces:**
- `lib/jwt.ts`: `signToken(payload: JWTPayload, opts?: { expiresIn?: string })` (default `"7d"`); `export const GUEST_TOKEN_TTL = "30d"`.
- `lib/auth-cookie.ts`: `setAuthCookie(c: Context, jwt: string, opts?: { guest?: boolean }): void` (maxAge 30 days when `guest`, else 7; other attributes as today, moved out of `routes/auth.ts`); `readAuthCookie(c): string | undefined`.
- `lib/guest.ts`: `createGuestUser(): Promise<string>` (`authProvider: "guest"`, `authProviderId: nanoid()`, `displayName: "Guest"`); constants `GUEST_PROJECT_LIMIT = 20`, `GUEST_MAX_FILE_BYTES = 5 * 1024 * 1024`, `GUEST_MAX_PROJECT_BYTES = 20 * 1024 * 1024`, `GUEST_MAX_IDLE_DAYS = 30`; `issueGuestSession(c, userId): Promise<void>` (signs with `GUEST_TOKEN_TTL`, sets cookie).
- `middleware/auth.ts`: `requireAuth` now also loads the user row; missing row → 401 `{ error: "Unauthorized" }` and the `token` cookie is cleared. Context `user` becomes `JWTPayload & { isGuest: boolean }`. Touches `last_seen_at` at most once per hour per user (in-memory map; export `_resetLastSeenThrottleForTests()`).
- `middleware/guest.ts`: `forbidGuest` → 403 `{ error: "Sign in to use this feature", code: "guest_forbidden" }`.
- `GET /api/auth/me`: adds `isGuest: boolean`; for a guest whose token `iat` is over 24 h old, re-issues the cookie.

- [ ] **Step 1: Failing tests** (HTTP via `app.request`, cookies from helpers)
```ts
it("me reports isGuest for a guest and false for a real user");
it("a token for a deleted user gets 401 and clears the cookie", async () => {
  const g = await createGuest(); const cookie = await authCookie(g);
  await db.delete(schema.users).where(eq(schema.users.id, g));
  const res = await app.request("/api/auth/me", { headers: { Cookie: cookie } });
  expect(res.status).toBe(401);
  expect(res.headers.get("set-cookie")).toMatch(/token=;/);
});
it("updates last_seen_at on an authenticated request, at most hourly");
it("re-issues a guest cookie older than a day with Max-Age=2592000; not for a fresh one; never for real users");
it("forbidGuest: 403 guest_forbidden for a guest, passes a real user"); // mount on a throwaway Hono app
```
- [ ] **Step 2:** Run; FAIL. **Step 3:** Implement. Keep every existing auth test green (they rely on `setAuthCookie` behaviour). **Step 4:** Tests pass. **Step 5:** Commit `feat(server): guest users and guest-aware auth`.

---

### Task 3: Guest restrictions on existing routes

**Files:** Modify `routes/share.ts`, `routes/github.ts`, `routes/auth.ts`, `routes/projects.ts`, `lib/storage.ts`. Test: `test/guest-limits.test.ts`.

**Interfaces — Consumes:** `forbidGuest`, guest constants (Task 2). **Produces:** `storage.projectDirSize(projectId: string): number` (bytes, recursive).

Rules:
- `forbidGuest` on: share create/list/revoke, `POST /api/shares/:token/join`, every `/api/github/*` route, `GET /api/auth/connect-github`, `POST /api/auth/set-password`.
- `POST /api/projects`: a guest who already owns 20 projects → 403 `{ error: "Sign in to create more documents", code: "guest_limit" }`.
- File writes (`PUT`/`POST` under `/:projectId/files`) by a guest: body over 5 MB → 413 `{ error: "File too large. Sign in to upload larger files.", code: "guest_file_limit" }`; project would exceed 20 MB → 413 with `code: "guest_project_limit"`.

- [ ] **Step 1: Failing tests:** one `it` per guarded route asserting 403 + code for a guest and non-403 for a real user (table-driven); the 21st project → 403 `guest_limit`; a 5 MB + 1 byte write → 413; a write pushing the project past 20 MB → 413; real users unaffected at the same sizes (up to the existing 10 MB body cap).
- [ ] **Step 2–5:** Fail, implement, pass, commit `feat(server): restrict guests`.

---

### Task 4: Template seeding and ownership

**Files:** Create `lib/templates.ts`. Modify `lib/storage.ts`, `index.ts`, `routes/auth.ts` (owner hand-over on login). Test: `test/templates-seed.test.ts` with fixtures in `test/fixtures/templates/`.

**Interfaces — Produces:**
- `lib/storage.ts`: `copyProjectDir(fromId: string, toId: string): void` (recursive, byte-exact; target must not exist).
- `lib/templates.ts`:
  - `export const TEMPLATE_CATEGORIES = ["accounting", "legal", "internal"] as const; export type TemplateCategory = …`
  - `interface TemplateManifest { name: string; category: TemplateCategory; description: string; order: number; mainFile?: string; updated: string }` (zod-validated `template.json`).
  - `isValidTemplateSlug(s: string): boolean` — `/^[a-z0-9]+(-[a-z0-9]+)*$/`, at most 64 chars, and not a category name.
  - `resolveTemplateOwnerId(): Promise<string>` — user with `githubLogin === process.env.TEMPLATE_OWNER_GITHUB_LOGIN`, else the system user (`authProvider: "system"`, `authProviderId: "templates"`, `displayName: "Templates"`), created on demand.
  - `seedTemplates(dir?: string): Promise<{ created: string[]; skipped: string[]; invalid: string[] }>` — default dir `process.env.TEMPLATES_DIR ?? path.resolve(process.cwd(), "../../templates")`; ignores entries starting with `_` or `.`, and files; creates missing slugs as projects (`isTemplate: true`, files copied in, `project_files` rows); never modifies a project whose slug already exists; a missing dir or invalid manifest is logged and reported in `invalid`, never thrown.
  - `handOverTemplates(userId: string): Promise<number>` — moves templates owned by the system user to `userId`.
  - `listTemplates(): Promise<TemplateSummary[]>` ordered by `templateOrder`, only `isTemplate = 1`; `interface TemplateSummary { slug; name; category; description; order; updated; thumbnailUrl: string }` with `thumbnailUrl = "/api/templates/<slug>/thumbnail.png"`.
  - `findTemplate(slug: string)` → project row or `null` (null when `isTemplate` is 0).
- `index.ts`: `await seedTemplates()` after `initDb()`, wrapped so a failure only logs.
- GitHub login callback: when `githubLogin === TEMPLATE_OWNER_GITHUB_LOGIN`, call `handOverTemplates(userId)`.

- [ ] **Step 1: Failing tests**
```ts
it("seeds each valid directory once and is idempotent");            // second run: created = []
it("does not overwrite a template edited after seeding");            // change main.typ on disk, reseed, content kept
it("skips _shared, dotfiles and invalid slugs (e.g. 'legal', 'Bad_Slug'), reporting them");
it("reports an invalid manifest without throwing");
it("copies binary files byte-exact");                                // fixture with a small PNG
it("uses the system user until the configured owner exists, then handOverTemplates moves them");
it("listTemplates hides templates with isTemplate = 0 and sorts by order");
```
- [ ] **Step 2–5:** Fail, implement, pass, commit `feat(server): seed templates from the repo`.

---

### Task 5: Public template routes and copying

**Files:** Create `routes/templates.ts`. Modify `app.ts`, `middleware/rate-limit.ts`, `lib/templates.ts`. Test: `test/templates-routes.test.ts`.

**Interfaces — Consumes:** Tasks 2, 4. **Produces:**
- `rate-limit.ts`: `GUEST_CREATE_IP_LIMIT = 10`, `GUEST_CREATE_WINDOW_MS = 60 * 60 * 1000`, `hitGuestCreateLimit(c: Context): RateLimitResult`.
- `lib/templates.ts`: `copyTemplate(slug: string, ownerId: string): Promise<Project>` — new project named after the template, `copiedFromTemplate = slug`, `isTemplate = 0`, no template fields, same `mainFile`, files and `project_files` rows duplicated.
- Routes, mounted at `/api/templates`, no auth:
  - `GET /` → `{ templates: TemplateSummary[] }`.
  - `GET /:slug/project` → same shape as `GET /api/shared/:token/project` plus `template: TemplateSummary`.
  - `GET /:slug/files-all` and `GET /:slug/files/*` → same shapes as the `/api/shared/:token/…` routes.
  - `POST /:slug/copy` → 201 `{ projectId }`. Caller resolution: valid cookie with an existing user → that user; otherwise check `hitGuestCreateLimit` (429 `{ error: "Too many new documents from your network. Try again later or sign in." }` + `Retry-After`), then `createGuestUser` + `issueGuestSession`. A guest at 20 projects → 403 `guest_limit`. Unknown or hidden slug → 404 `{ error: "This template is no longer available" }`.
  - Deviation from the spec's single `GET /api/templates/:slug`: the three read routes mirror the existing share-link routes so the client reuses that code path.
- `POST /api/auth/guest` (in `routes/auth.ts`): with a valid session → 200 and the same body as `/me`; without one → `hitGuestCreateLimit`, then a new guest session, 201 with the `/me` body. Used for "Start with a blank document".
- Websocket: no change. Add tests proving isolation on the base branch's authoriser.

- [ ] **Step 1: Failing tests**
```ts
it("lists templates without a cookie");
it("serves a template's files without a cookie, and 404s a non-template project's slug or a hidden template");
it("copy without a cookie creates a guest, sets a 30-day cookie and returns a project the guest owns");
it("copy with a stale cookie (deleted user) creates a fresh guest instead of failing");   // Review Focus 2
it("copy as a real user creates the project in their account and no guest");
it("copy duplicates files byte-exact and leaves the template untouched after the copy is edited");
it("the 11th guest creation from one IP in an hour gets 429; existing guests can still copy");
it("a guest with 20 projects gets 403 guest_limit");
it("POST /api/auth/guest creates one guest session, reuses an existing session, and shares the per-IP limit with copy");
it("copy of a hidden or deleted template gets 404 with the readable message");            // Review Focus 3
it("guest A cannot GET, PUT or delete guest B's copy over HTTP (403/404)");
it("authorizeWsConnection denies guest A on guest B's copy, and denies everyone but the owner on a template project");
it("PUT to a template project's file by a non-owner is refused");
```
- [ ] **Step 2–5:** Fail, implement, pass, commit `feat(server): public template routes and per-visitor copies`.

---

### Task 6: Claim on sign-in

**Files:** Create `lib/claim.ts`, `lib/users.ts`. Modify `routes/auth.ts`. Test: `test/claim.test.ts`.

**Interfaces — Produces:**
- `lib/users.ts`: `deleteUserCascade(userId: string): Promise<void>` — in one transaction: delete the user's projects (rows; then directories via `deleteProjectDir`), delete `collaborators` rows for the user, delete `share_links` they created on other projects, set `edit_history.user_id = NULL` where it points at them, delete the user.
- `lib/claim.ts`: `claimGuestProjects(guestId: string, userId: string): Promise<number>` — no-op returning 0 unless `guestId` is an existing user with `authProvider === "guest"` and `guestId !== userId`; otherwise, in one transaction, set `projects.owner_id` and `edit_history.user_id` to `userId`, then `deleteUserCascade(guestId)`; returns the number of projects moved. `claimFromRequest(c: Context, userId: string): Promise<number>` — reads and verifies the current `token` cookie, calls the above, and when the result is > 0 sets a non-httpOnly cookie `claimed=<n>` (`Max-Age=120`, `SameSite=Lax`, `Path=/`).
- Called in `routes/auth.ts` on register, login and the GitHub callback (both the sign-in and connect branches), after the user id is known and before `setAuthCookie`.

- [ ] **Step 1: Failing tests**
```ts
it("login with a guest cookie moves the guest's projects, history and deletes the guest; sets claimed=<n>");
it("register with a guest cookie does the same");
it("GitHub callback with a guest cookie does the same");               // reuse the oauth test's fetch stubs
it("a real user's cookie is never claimed when another account logs in", async () => {   // Review Focus 1
  // A owns 2 projects; log in as B while sending A's cookie → A still owns both, A still exists, no claimed cookie
});
it("a guest at the 20-project limit is claimed into a user who already has projects");
it("claiming twice, or with a stale/invalid cookie, returns 0 and changes nothing");
it("deleteUserCascade removes project rows and directories and leaves other users' data");
```
- [ ] **Step 2–5:** Fail, implement, pass, commit `feat(server): keep guest documents on sign-in`.

---

### Task 7: Stale guest cleanup

**Files:** Create `lib/cleanup.ts`. Modify `index.ts`. Test: `test/cleanup.test.ts`.

**Interfaces — Produces:** `deleteStaleGuests(now?: Date): Promise<number>` — guests whose `COALESCE(last_seen_at, created_at)` is more than `GUEST_MAX_IDLE_DAYS` before `now`, removed with `deleteUserCascade`; `startCleanupJob(): NodeJS.Timeout` — first run after 5 minutes, then every 24 h, `unref()`ed, errors logged not thrown.

- [ ] **Step 1: Failing tests:** deletes a guest idle 31 days with projects and directories; keeps a guest idle 29 days; keeps a real user idle a year; uses `created_at` when `last_seen_at` is null; returns the count.
- [ ] **Step 2–5:** Fail, implement, pass, commit `feat(server): remove guests idle for 30 days`.

---

### Task 8: Thumbnails

**Files:** Create `lib/thumbnails.ts`. Modify `routes/templates.ts`, `routes/projects.ts`, `ws/yjs-server.ts`, `lib/templates.ts`, `index.ts`. Test: `test/thumbnails.test.ts`.

**Interfaces — Produces:**
- `thumbnailFile(slug: string): string` → `<DATA_DIR>/thumbnails/<slug>.png`.
- `renderThumbnail(slug: string): Promise<boolean>` — runs `execFile(process.env.TYPST_BIN ?? "typst", ["compile", "--root", dir, "--font-path", fontDir, "--ignore-system-fonts", "--format", "png", "--pages", "1", "--ppi", "50", mainFile, tmpOut])` with a 20 s timeout, then renames into place; `fontDir = process.env.TYPST_FONT_DIR ?? path.resolve(process.cwd(), "../web/public/fonts/typst")`. Returns false (and logs once) on any failure, including a missing binary; never throws.
- `scheduleThumbnail(slug: string, delayMs = 30_000): void` (debounced per slug); `notifyProjectChanged(projectId: string): void` — schedules when the project is a template (looked up through an in-memory `Map<projectId, slug>` kept by `registerTemplateProject(projectId, slug)` / `unregisterTemplateProject(projectId)`, filled at seed and on template toggle).
- `GET /api/templates/:slug/thumbnail.png` → the PNG with `Cache-Control: public, max-age=300`, or 404 when absent.
- Seeding renders each new template's thumbnail without blocking server start; `notifyProjectChanged` is called after file writes in `routes/projects.ts` and in the Yjs persist function.

- [ ] **Step 1: Failing tests** (the CLI is replaced by a fake: a tiny script written to the temp dir and pointed at by `TYPST_BIN`)
```ts
it("renders with the expected arguments and caches the PNG");
it("returns false and leaves no file when the binary is missing");        // Review Focus 5
it("returns false when the compiler exits non-zero, keeping the previous PNG");
it("thumbnail route: 200 image/png when cached, 404 otherwise");
it("scheduleThumbnail coalesces repeated calls into one render");         // fake timers
it("notifyProjectChanged ignores non-template projects");
```
- [ ] **Step 2–5:** Fail, implement, pass, commit `feat(server): template thumbnails via the Typst CLI`.

---

### Task 9: Template toggle and page metadata

**Files:** Modify `routes/projects.ts`, `app.ts`. Create `lib/html-meta.ts`. Test: `test/template-toggle.test.ts`, `test/html-meta.test.ts`.

**Interfaces — Produces:**
- `PATCH /api/projects/:projectId` accepts `isTemplate?: boolean`; allowed only for the owner of a project whose `templateSlug` is set (else 400 `{ error: "Not a template" }`); updates the thumbnail registry.
- `lib/html-meta.ts`: `metaForPath(pathname: string): Promise<{ title: string; description: string } | null>` — `/` and `/templates` → title `"Business document templates for India · Typst Editor"`, description `"GST invoices, NDAs, offer letters and policies for Indian businesses. Edit in your browser and download the PDF. No account needed."`; `/templates/<category>` → `"<Category> templates · Typst Editor"`; `/templates/<slug>` → `"<name> template · Typst Editor"` with the template's description; anything else → null. `injectMeta(html: string, meta): string` replaces `<title>…</title>` and adds/replaces `<meta name="description">`, HTML-escaping values.
- `setupStaticServing` serves `/`, `/templates` and `/templates/*` through `injectMeta` (index.html read once and cached), ahead of the generic SPA fallback.

- [ ] **Step 1: Failing tests:** owner hides a template → gone from `GET /api/templates`, copy 404s; non-owner and non-template PATCH refused; `metaForPath` for each case incl. unknown slug → null; `injectMeta` escapes `<` and `"` in a name.
- [ ] **Step 2–5:** Fail, implement, pass, commit `feat(server): template visibility toggle and page titles`.

---

### Task 10: Template helpers, fonts and the GST invoice

**Files:** Create `templates/_shared/lib.typ`, `templates/_shared/test.typ`, `templates/sync-lib.sh`, `templates/check.sh`, `templates/gst-tax-invoice/{template.json,main.typ,lib.typ}`, `apps/web/public/fonts/typst/NotoSans-{Regular,Bold,Italic,BoldItalic}.ttf`, `apps/web/public/fonts/typst/OFL.txt`.

**Interfaces — Produces** (`lib.typ`, used by every template via `#import "lib.typ": *`):
- `inr(amount, decimals: 2) -> str`, `inr-words(amount) -> str`
- `doc-setup(title: str, footer-note: none, body)` — A4, 2 cm margins, `font: "Noto Sans"`, 10.5 pt, `number-type: "lining"`, tabular figures in tables, page numbers "Page x of y", optional footer note in 8 pt.
- `legal-note = "Template only. Not reviewed by a lawyer and not legal advice. Have a lawyer check it before you sign."`, `accounting-note = "Check the GST fields with your accountant before issuing."`
- `party(p) -> content` (name, address lines, optional GSTIN/CIN/PAN), `sign-block(..parties)`, `kv-table(pairs)`, `state-code(name) -> str` (GST state codes, e.g. `"Maharashtra"` → `"27"`).
- `check.sh`: runs `sync-lib.sh --check` (every `<slug>/lib.typ` identical to `_shared/lib.typ`), compiles `_shared/test.typ`, then every `<slug>/main.typ` with `typst compile --root <dir> --font-path apps/web/public/fonts/typst --ignore-system-fonts`, validates each `template.json` (name, category in the three, description ≤ 90 chars, order, updated `YYYY-MM`), and fails on any warning about a missing font or glyph. Exit code non-zero on any failure.

- [ ] **Step 1:** Fetch the four static Noto Sans TTFs from the notofonts GitHub release, subset each with `pyftsubset` (via `uvx --from fonttools pyftsubset`) to `U+0020-007E,U+00A0-00FF,U+0100-017F,U+2010-2027,U+2030-203A,U+20A8,U+20B9,U+2122,U+2190-2193,U+2212,U+2713` keeping layout features, and add `OFL.txt`. Each file should end up under 120 KB.
- [ ] **Step 2: Failing test** — `templates/_shared/test.typ`:
```typ
#import "lib.typ": *
#assert.eq(inr(0), "₹0.00")
#assert.eq(inr(999), "₹999.00")
#assert.eq(inr(1000), "₹1,000.00")
#assert.eq(inr(100000), "₹1,00,000.00")
#assert.eq(inr(10000000), "₹1,00,00,000.00")
#assert.eq(inr(1234.5), "₹1,234.50")
#assert.eq(inr(0.125), "₹0.13")
#assert.eq(inr(-1500), "−₹1,500.00")
#assert.eq(inr(47200, decimals: 0), "₹47,200")
#assert.eq(inr-words(0), "Rupees Zero Only")
#assert.eq(inr-words(47200), "Rupees Forty-Seven Thousand Two Hundred Only")
#assert.eq(inr-words(10000000), "Rupees One Crore Only")
#assert.eq(inr-words(1234.5), "Rupees One Thousand Two Hundred Thirty-Four and Fifty Paise Only")
#assert.eq(state-code("Maharashtra"), "27")
#assert.eq(state-code("Karnataka"), "29")
```
Run `bash templates/check.sh`; expect FAIL.
- [ ] **Step 3:** Implement `lib.typ`, `sync-lib.sh`, `check.sh`. Rounding: half away from zero on paise, computed on integers (multiply by 100, round, then split) to avoid float drift.
- [ ] **Step 4:** Write `gst-tax-invoice` (category accounting, order 1). Top block: `seller` (name, address, state, GSTIN, PAN, email, phone, bank details), `buyer` (name, address, state, GSTIN optional), `invoice` (number ≤ 16 chars, date, due date, place of supply, reverse charge yes/no), `items` (description, HSN/SAC, qty, unit, rate, GST %). Body computes per-line taxable value; if seller state code equals place-of-supply code, split tax into CGST and SGST at half the rate each, else IGST at the full rate; shows a tax summary grouped by HSN and rate, grand total, total in words, bank details, "Computer-generated invoice" line, signatory block, and `accounting-note` as footer note. Title "Tax invoice". All figures through `inr`.
- [ ] **Step 5:** `bash templates/check.sh` passes; open the PDF and check totals by hand for the sample data (state the numbers in the commit body). Commit `feat(templates): shared helpers, fonts and GST tax invoice`.

---

### Task 11: Remaining accounting templates

**Files:** `templates/{quotation,payment-receipt,expense-claim,profit-and-loss}/…` (orders 2–5).

Each follows Task 10's conventions (one data block at the top, `doc-setup`, `inr`, `accounting-note` footer where GST appears).
- `quotation`: quote number, date, valid-until, items with HSN/SAC and GST %, totals with GST shown separately, terms (payment, delivery, validity), acceptance signature line.
- `payment-receipt`: receipt number, date, received from, amount in digits and words, mode (UPI / NEFT / cheque / cash) with reference, against invoice number, balance due, signatory.
- `expense-claim`: employee, department, period, lines (date, category, description, bill number, amount), total, advance taken, net payable, declaration, employee and approver signature blocks.
- `profit-and-loss`: company, period, data arrays for revenue, cost of goods sold, operating expenses, other income, depreciation, finance costs, tax; computed gross profit, EBITDA, profit before tax, profit after tax, with margins as percentages; previous-period column optional.

- [ ] **Step 1:** Write all four with fictional sample data. **Step 2:** `bash templates/check.sh` passes; hand-check each PDF's arithmetic. **Step 3:** Commit `feat(templates): accounting set`.

---

### Task 12: Legal templates

**Files:** `templates/{mutual-nda,consultancy-agreement,offer-letter,privacy-policy,website-terms}/…` (orders 6–10).

Every one: `legal-note` as a comment block at the top of `main.typ` and as the PDF footer note; bracketed fictional placeholders set in the top data block; governing law India, courts at a `city` variable; numbered clauses. Drafting notes for the editor go in source comments, not the PDF.
- `mutual-nda`: parties, purpose, definition and exclusions of confidential information, obligations, permitted disclosures (including by law), term and survival, return or destruction, no licence, remedies including injunctive relief, dispute resolution (arbitration under the Arbitration and Conciliation Act, 1996, seat = `city`), governing law (Indian Contract Act, 1872). Comments: stamp duty varies by state; no post-term non-compete (section 27 of the Contract Act).
- `consultancy-agreement`: services schedule, term, fees and invoicing, GST extra as applicable, TDS deducted as required by the Income-tax Act, expenses, IP assignment, confidentiality, independent-contractor status, termination and notice, liability cap, dispute resolution.
- `offer-letter`: position, start date, location, reporting to, CTC table (basic, HRA, special allowance, employer PF contribution, gratuity, total; monthly and annual, via `inr`), probation, notice period, working hours, leave as per policy, confidentiality and IP, background verification, acceptance block.
- `privacy-policy`: who we are (Data Fiduciary), data collected, purposes, consent and how to withdraw it, sharing and processors, retention, security, rights of the Data Principal (access, correction, erasure, grievance redressal, nomination), children's data (verifiable parental consent under 18), cross-border transfer, grievance officer contact, complaint to the Data Protection Board of India, changes, effective date. References the Digital Personal Data Protection Act, 2023.
- `website-terms`: acceptance, accounts, acceptable use, IP, user content, third-party links, disclaimers, limitation of liability, indemnity, termination, grievance officer (Information Technology Act, 2000 and rules), governing law, contact.

- [ ] **Step 1:** Write all five. **Step 2:** `bash templates/check.sh` passes; `grep -L "Not reviewed by a lawyer" templates/{mutual-nda,consultancy-agreement,offer-letter,privacy-policy,website-terms}/main.typ` prints nothing; `grep -ril "reviewed by" templates | xargs grep -il "last reviewed"` prints nothing. **Step 3:** Commit `feat(templates): legal set`.

---

### Task 13: Internal templates

**Files:** `templates/{employee-handbook,onboarding-checklist,meeting-minutes,sop,leave-policy}/…` (orders 11–15).

- `employee-handbook`: welcome, about, working hours, attendance, code of conduct, anti-harassment with an Internal Committee (POSH Act, 2013), leave (points to leave policy), expenses, IT and data use, exit; table of contents; marked "sample: adapt to your state's Shops and Establishments Act".
- `onboarding-checklist`: employee details; checkbox tables for before day one, day one, first week, first 30 days; owner per item; documents to collect (PAN, Aadhaar, bank details, previous relieving letter, UAN).
- `meeting-minutes`: title, date/time, attendees, absentees, agenda, discussion per item, decisions, action items table (owner, due date), next meeting.
- `sop`: SOP number, version, owner, effective date, purpose, scope, responsibilities, numbered procedure, records, revision history table.
- `leave-policy`: types (earned, casual, sick, public holidays, maternity per the Maternity Benefit Act, 1961, paternity, bereavement), accrual and carry-forward table driven by the data block, how to apply, approval, encashment, unpaid leave; note that state law sets minimums.

- [ ] **Step 1:** Write all five. **Step 2:** `bash templates/check.sh` passes for all 15. **Step 3:** Commit `feat(templates): internal set`.

---

### Task 14: Paper tokens, fonts, theme switch and primitives

**Files:** Create `apps/web/src/styles/tokens.css`, `lib/theme.ts`, `components/ui/{Button,Field,Notice,ThemeSwitch,Wordmark}.tsx`. Modify `styles/globals.css`, `index.html`, `main.tsx`, `apps/web/package.json` (add `@fontsource-variable/source-serif-4`).

**Interfaces — Produces:**
- CSS variables under `:root` (light) and `[data-theme="dark"]`, exactly the spec table: `--ground --surface --raised --well --ink --on-ink --muted --subtle --hairline --control --accent --danger --success --warning --selection --diff-add --diff-remove --syntax-keyword --syntax-string --syntax-comment --syntax-fn`, plus `--radius-control: 6px; --radius-card: 8px; --ease-ui: cubic-bezier(.2,.8,.2,1)`.
- Tailwind v4 `@theme inline` colour names: `ground surface raised well ink on-ink muted subtle hairline control accent danger success warning selection diff-add diff-remove`; fonts `--font-serif: "Source Serif 4 Variable", Georgia, serif; --font-sans: system-ui, …; --font-mono: ui-monospace, "Cascadia Mono", Menlo, Consolas, monospace`. Usage examples: `bg-ground text-ink border-hairline font-serif`.
- Base layer: body `bg-ground text-ink font-sans`; `:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px }`; `::selection` uses `--selection`; `@media (prefers-reduced-motion: reduce)` zeroes transitions; `font-variant-numeric: tabular-nums` utility `.nums`.
- `lib/theme.ts`: `type ThemeChoice = "light" | "dark" | "system"`; `getThemeChoice(): ThemeChoice` (localStorage key `theme`, default `"system"`); `setThemeChoice(c): void`; `applyTheme(c): void` sets `data-theme` and `color-scheme` on `<html>` and the `theme-color` meta (`#f6f3ee` / `#1b1814`), and follows OS changes while on `"system"`. `index.html` gets a tiny inline script doing the same before first paint, `<meta name="theme-color">`, and loses its `bg-gray-950 text-gray-100` body classes.
- `ui/Button`: `props { variant?: "primary" | "secondary" | "ghost" | "danger"; size?: "sm" | "lg"; loading?: boolean } & ButtonHTMLAttributes`; `sm` = 32 px (44 px under `pointer: coarse`), `lg` = 44 px; primary = ink fill; secondary = `border-control`; loading keeps its label and adds a spinner; press = `translateY(1px) scale(.985)` at 90 ms. Also `ButtonLink` with the same look for `<a>`/router links.
- `ui/Field`: `props { label: string; error?: string; hint?: string } & InputHTMLAttributes` — visible label, 48 px (`size="sm"` → 40 px), 16 px text on mobile, error text under the field wired with `aria-describedby`.
- `ui/Notice`: `props { tone?: "info" | "success" | "warning" | "danger"; children }` with `role="status" aria-live="polite"`.
- `ui/ThemeSwitch`: three-option radio group (Light / Dark / System) built on native radios. `ui/Wordmark`: serif "Typst Editor" link to `/`.

- [ ] **Step 1:** Implement. **Step 2:** `type-check` and `build` pass. **Step 3:** Add a temporary route-less check: run the dev server and confirm in the browser that `document.documentElement.dataset.theme` flips with the switch and that `getComputedStyle(document.body).backgroundColor` is `rgb(246, 243, 238)` / `rgb(27, 24, 20)`. **Step 4:** Commit `feat(web): Paper tokens, fonts and theme switch`.

---

### Task 15: Routes, API client, gallery and template page

**Files:** Modify `App.tsx`, `lib/api.ts`, `stores/authStore.ts`, `stores/projectStore.ts`, `hooks/useTypstCompiler.ts`, `workers/typst-compiler.worker.ts`, `components/Layout/EditorLayout.tsx` (props only). Create `pages/{GalleryPage,TemplatePage,EditorPage,SharePage}.tsx`, `components/Templates/{TemplateCard,CategoryTabs}.tsx`.

**Interfaces — Consumes:** Task 5 routes, Task 14 primitives. **Produces:**
- `api.ts`: `User.isGuest: boolean`; `Project` gains `isTemplate`, `templateSlug`, `copiedFromTemplate`; `interface TemplateSummary { slug; name; category: "accounting" | "legal" | "internal"; description; order; updated; thumbnailUrl }`; `api.templates = { list(), project(slug), filesAll(slug), fileGet(slug, path), copy(slug): Promise<{ projectId: string }> }`; `api.auth.guest(): Promise<User>`; `request` errors carry `status` and `code`.
- Routes (react-router `BrowserRouter`): `/` → gallery when logged out, project list when logged in (guest or real); `/templates` and `/templates/:key` → gallery filtered when `key` is a category, else `TemplatePage`; `/p/:projectId` → editor; `/s/:token` → share flow (moved from `App.tsx` unchanged, except guests are treated as logged out: resolve anonymously, never `join`); `/login` → login. A `#project=<id>` hash on load redirects to `/p/<id>`.
- `projectStore.loadProject(id: string, shareToken?: string, templateSlug?: string)`; the worker's mount and `useTypstCompiler` accept `templateSlug` and read `/api/templates/<slug>/files-all`. In template mode the store is `readOnly` and no websocket opens.
- `EditorLayout` props add `templateSlug?: string` and `layout?: "default" | "template"`.
- `GalleryPage`: 56–64 px opaque nav (Wordmark, "Your documents" link when the visitor has a session, "Sign in" link, ThemeSwitch in a menu); serif h1 "Business documents, ready to edit"; lead "Invoices, agreements and policies for Indian businesses. Open one, make it yours, download the PDF. No account needed."; `CategoryTabs` as real links (selected = ink at 8 %, `aria-current="page"`); grid of `TemplateCard` links (thumbnail in a fixed 210:297 box on `bg-well`, placeholder with the name when the image errors, name, description, and for legal a subtle "Not reviewed by a lawyer"); "Start with a blank document" as a text button (calls `api.auth.guest()`, then creates a project named "Untitled document" and opens it); skeleton cards while loading; an error state with a Retry button.
- `TemplatePage`: read-only `EditorLayout` (`layout="template"`) with a header strip: serif template name, "Last updated <Month YYYY>", the legal or accounting label when relevant, primary button "Use this template", secondary "Download PDF". The primary button disables while the request runs, then navigates to `/p/<projectId>` and refreshes the auth store. Errors: 404 → Notice "This template is no longer available" plus a link back to the gallery; 429 and `guest_limit` → the server's message plus a "Sign in" button.

- [ ] **Step 1:** Implement. **Step 2:** `type-check` and `build` pass. **Step 3:** With both dev servers running against a seeded DB, verify in the browser: gallery lists 15 cards with thumbnails; each category URL filters and survives reload; a card opens the template preview with no cookie set and no project created (`SELECT count(*) FROM projects` unchanged); "Use this template" lands in `/p/<id>` with a `token` cookie; old `#project=` links redirect. **Step 4:** Commit `feat(web): routes, template gallery and template page`.

---

### Task 16: Compiler fonts and the code editor theme

**Files:** Modify `workers/typst-compiler.worker.ts`, `components/Editor/EditorPanel.tsx`. Create `components/Editor/editorTheme.ts`. Remove `@codemirror/theme-one-dark` from `apps/web/package.json`.

**Interfaces — Produces:**
- Worker: at compiler init, load the typst.ts default text fonts plus `/fonts/typst/NotoSans-{Regular,Bold,Italic,BoldItalic}.ttf` (use the font-loading init option exported by `@myriaddreamin/typst.ts`; confirm its exact name in `node_modules`). A font fetch failure must not prevent compiling with defaults.
- `editorTheme.ts`: `export const paperTheme: Extension` (`EditorView.theme` with `var(--surface)`, `var(--ink)`, gutter `var(--subtle)`, selection `var(--selection)`, caret `var(--ink)`, active line ink at 4 %) and `export const paperHighlight: Extension` (`HighlightStyle` using `var(--syntax-*)`: keyword, string, comment, function/label; numbers and markup in ink; headings bold).

- [ ] **Step 1:** Implement. **Step 2:** `type-check` and `build` pass; `grep -r "oneDark\|one-dark" apps/web/src apps/web/package.json` prints nothing. **Step 3:** In the browser open the GST invoice copy: the preview shows "₹" (not a box) and Noto Sans; toggling the theme recolours the code pane without a reload; the compiler output panel shows no font warnings. **Step 4:** Commit `feat(web): compiler fonts and Paper code theme`.

---

### Task 17: Editor shell in Paper, template layout and guest bar

**Files:** Modify `components/Layout/{EditorLayout,Toolbar}.tsx`, `components/FileTree/FileTree.tsx`, `components/Editor/{EditorPanel,CompilerOutputPanel}.tsx`, `components/Preview/PreviewPanel.tsx`. Create `components/Layout/GuestBar.tsx`, `pages/EditorPage.tsx` wiring.

Requirements (class and markup changes; no logic restructuring):
- Toolbar 48 px, opaque `bg-ground`, hairline below. Left: back link (real `<a>` to `/`), document name in serif. Right: status and secondary buttons (Compile, mode, Errors with count, History, GitHub, Share) as 32 px secondary/ghost buttons; exactly one primary: "Download PDF". Read-only badge uses `--warning` text with the word "Read-only". Every icon-only control has an `aria-label`.
- File tree rows 28 px, selected row ink at 8 %, 13 px text. Preview on `bg-well`; the page keeps a white background with a 1 px hairline. Compiler output: errors in `--danger` with the word "Error", not colour alone.
- Resize handles: 1 px hairline with a 12 px hit area and `:focus-visible` ring (react-resizable-panels handles are already keyboard-operable).
- No `text-[10px]` remains in these files; minimum 12 px and only for counts and timestamps.
- `layout="template"` (used for the template page and for copies where `copiedFromTemplate` is set, until the user resizes): sidebar collapsed, code 40 %, preview 60 %. Use a different `autoSaveId` (`"editor-layout-template"`) so it does not overwrite the default layout's saved sizes.
- Below 768 px: a two-button segmented control "Code / Preview" replaces side-by-side panes; state in the URL (`?view=code|preview`).
- When the open project has `isTemplate` set (the owner editing a template), a one-line banner under the toolbar: "Public template. Edits go live for everyone who opens it from now on."
- `GuestBar` (shown in the editor and project list when `user.isGuest`): one line, `role="status"`, text "Saved in this browser for 30 days. Sign in to keep it." and a secondary "Sign in" link to `/login`. Persistent, not dismissible.

- [ ] **Step 1:** Implement. **Step 2:** `type-check` and `build` pass; `grep -n "gray-\|blue-\|green-\|text-\[10px\]" ` over the files listed above prints nothing. **Step 3:** Browser check in light and dark at 1440 px and 390 px: a template copy opens preview-dominant; guest bar visible for a guest and absent for a signed-in user; tab order runs toolbar → tree → code → preview; focus ring visible on every control. **Step 4:** Commit `feat(web): editor shell in Paper`.

---

### Task 18: Login and "Your documents" in Paper

**Files:** Modify `components/Auth/LoginPage.tsx`, `components/Layout/ProjectList.tsx`, `App.tsx`.

Requirements:
- Login: Wordmark, serif h1 "Sign in", when a guest session exists a Notice "Your documents in this browser will be added to your account."; GitHub button (secondary, full width) and the email/password form using `Field` (labels, `autocomplete`, `type="email"`, `spellCheck={false}`), errors under fields, one primary button; link back to the gallery. Register and login modes keep their current behaviour. Replace its `alert()` with an inline `Notice`.
- Project list: title "Your documents" for guests, "Projects" otherwise; link "Browse templates"; rows as real links to `/p/<id>` showing name, "From template: <name>" when `copiedFromTemplate` is set, and last-updated in the user's locale; create form with a labelled `Field`; "Import from GitHub", Settings and Share-related entries hidden for guests; `GuestBar` for guests. Owner view: a "Public templates" section listing projects with `templateSlug`, each with a badge "Public template" and a switch "Shown in gallery" bound to `PATCH … { isTemplate }`.
- After sign-in, if a `claimed=<n>` cookie exists, show Notice "<n> document(s) from this browser were added to your account." once and clear the cookie.
- Empty state (no documents): serif heading "Nothing here yet", a "Browse templates" primary link. Loading: skeleton rows.

- [ ] **Step 1:** Implement. **Step 2:** `type-check` and `build` pass; no `gray-`/`blue-` classes left in the two components. **Step 3:** Browser check: guest with two copies signs in with email → sees both documents and the notice once; the owner toggles a template off and it leaves the gallery. **Step 4:** Commit `feat(web): login and document list in Paper`.

---

### Task 19: Token sweep of the remaining screens

**Files:** Modify `components/Share/ShareDialog.tsx`, `components/History/*`, `components/GitHub/*`, `components/Auth/AccountSettings.tsx`.

Mechanical colour mapping only, so these Release 2 screens are legible in both modes: `bg-gray-950/900` → `bg-ground`/`bg-surface`, `bg-gray-800` → `bg-raised`, `border-gray-*` → `border-hairline`, `text-gray-100/200` → `text-ink`, `text-gray-400/500` → `text-muted`/`text-subtle`, blue fills → primary ink button classes, `text-red-*` → `text-danger`, `text-green-*` → `text-success`, remove `backdrop-blur`. No layout or behaviour changes. Add `ThemeSwitch` to Account settings.

- [ ] **Step 1:** Implement. **Step 2:** `type-check`, `build`; `grep -rn "gray-\|blue-[0-9]\|backdrop-blur" apps/web/src` prints nothing. **Step 3:** Open each dialog in light and dark and confirm text is readable. **Step 4:** Commit `style(web): apply Paper tokens to remaining screens`.

---

### Task 20: Image and deployment files

**Files:** Modify `Dockerfile`, `docker-compose.yml`, `apps/server/.env.example` or root `.env.example`, `README.md`.

- Dockerfile production stage: install the Typst CLI (pinned release matching the typst.ts compiler's Typst version; record the version in a comment), `COPY templates/ templates/`, set `ENV TYPST_FONT_DIR=/app/apps/web/dist/fonts/typst` and `ENV TEMPLATES_DIR=/app/templates`.
- `docker-compose.yml`: publish as `127.0.0.1:3000:3000`; pass `TEMPLATE_OWNER_GITHUB_LOGIN`.
- README: a short "Templates" section (where they live, `bash templates/check.sh`, how seeding and the gallery toggle work) and the new env vars.

- [ ] **Step 1:** Implement. **Step 2:** `docker build -t typst-editor:templates .` succeeds locally and `docker run --rm typst-editor:templates typst --version` prints the pinned version. **Step 3:** Commit `build: Typst CLI and templates in the image`.

---

### Task 21: Whole-branch verification (controller)

- [ ] Full server tests, both type-checks, web build, `bash templates/check.sh`.
- [ ] Local end-to-end in the browser against a fresh `DATA_DIR`: gallery → each of the 15 templates opens and compiles in the in-browser compiler with zero errors (the CLI check does not prove this; the web compiler is a different Typst version) → use one → edit → Download PDF → second private window cannot open the first one's `/p/<id>` → sign in → documents kept → guest row gone.
- [ ] Light and dark, 1440 px and 390 px screenshots of gallery, template page, editor, login, document list.
- [ ] Dispatch a fresh reviewer over the whole branch diff with the spec and the Review Focus list.

### Task 22: Deploy (controller, only after the owner says go)

- [ ] Confirm with the owner that `fix/phase-0-security` may go live with this branch.
- [ ] On the VPS: back up `/root/typst-editor` data volume and `.env`; confirm `JWT_SECRET` is set (the base branch refuses to start without it); add `TEMPLATE_OWNER_GITHUB_LOGIN=mal1keth`; change the override to publish `127.0.0.1:3500:3000`; in the Caddyfile's reverse proxy add `header_up X-Real-IP {remote_host}` so the client cannot spoof it; build and start; reload Caddy.
- [ ] Check production: gallery loads logged out, thumbnails render, a guest copy works, existing projects still open, GitHub login still works and the templates now belong to mal1keth.
