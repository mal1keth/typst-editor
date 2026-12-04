# Public templates for Indian businesses + "Paper" redesign

Date: 2026-12-03 · Status: draft, awaiting approval

## Intent

Make the editor useful to someone who has never heard of it. An Indian
business owner, accountant or HR person lands on the site, picks a ready-made
document (a GST invoice, an NDA, a leave policy), edits it and downloads the
PDF without creating an account. If they want to keep their work, they sign
in and their documents move into the account.

At the same time, give the whole app a deliberate look ("Paper") in light and
dark, replacing today's default Tailwind grey.

## Goals

- A public template gallery is the landing page for logged-out visitors.
- Opening a template gives that visitor their own private copy. Nobody can
  alter the template or anyone else's copy.
- No sign-in needed to edit or download. Signing in later keeps the copies.
- 15 templates at launch, written for Indian law, tax and practice.
- The owner (mal1keth) edits templates in the editor itself; changes go live
  without a redeploy.
- Every screen restyled to the Paper system, with light and dark modes that
  follow the OS setting and can be overridden.

## Non-goals

- Form-style "fill in the blanks" UI on top of Typst. Users edit Typst source.
- Payments, e-signatures, e-invoicing (IRN/QR) integration with the GST portal.
- Templates authored by other users; a public marketplace.
- Translations (Hindi etc.). English only for now.
- Mobile editing. The gallery must work on a phone; the editor need only not
  break.

## Anti-goals (would count as failure even if it "works")

- A visitor can change, delete or vandalise a public template or someone
  else's copy.
- Legal templates presented as legal advice or as guaranteed compliant.
- Guest accounts can be used to reach GitHub sync, share links or other
  users' projects, or to fill the disk without limit.
- Dark mode that feels like a different product from light mode.
- Losing a guest's work when they sign in.

## Constraints (from the current code)

- Monorepo: React 19 + Vite + Tailwind v4 frontend (`apps/web`), Hono + Node +
  SQLite (drizzle) backend (`apps/server`). Production runs `apps/server` in
  Docker on the VPS behind Caddy at https://typst-editor.duckdns.org. The
  `rust-server/` directory is not deployed and is out of scope.
- Tables are created with raw `CREATE TABLE IF NOT EXISTS` in
  `apps/server/src/index.ts`; new columns need idempotent `ALTER TABLE` steps
  there (the production DB already has data that must be kept).
- Auth: JWT (HS256, 7-day expiry) in an httpOnly `token` cookie;
  `requireAuth` + `requireProjectAccess(min)` guard routes; the Yjs websocket
  resolves permission from the same cookie or a share token.
- Project files live on disk under `apps/server/data/projects/<id>/`
  (`lib/storage.ts`); Yjs persists edits back to those files.
- Typst compiles in the browser (`typst.ts` 0.7.0-rc2 web worker), with the
  Typst package registry available. Fonts are typst.ts defaults.
- No automated tests exist on `main`. The unmerged branch
  `fix/phase-0-security` (worktree `/Users/z/prog/typst-editor-phase0`,
  from the audit in `docs/audit-2026-12-03.md`) adds a Vitest harness
  (`apps/server/test/`), deny-by-default websocket authorisation
  (`ws/authorize.ts`, `ws/yjs-route.ts`), a storage path helper, auth rate
  limiting and body-size caps, and moves the schema bootstrap out of
  `index.ts`.
- **This work branches from `fix/phase-0-security`** (owner's decision) and
  reuses its test harness, rate limiter and websocket authorisation rather
  than adding parallel ones. It can only be deployed together with, or
  after, that branch. It is built in its own git worktree so the other
  session's worktree is never touched. File and line references in this
  document describe `main`; the builder must re-read the same code on the
  base branch first.
- Later audit phases will rewrite the collaboration layer and split
  `EditorLayout`. The redesign restyles `EditorLayout` but should not
  restructure its logic, to keep that later work mergeable.

## Approaches considered

**What "editable without signing in" means** (user chose B)
- A. Everyone edits one shared copy via a write share link. Free to build,
  but the first visitor to delete the text wipes it for everyone.
- **B. Each visitor gets their own copy.** Needs anonymous ownership and
  cleanup, but nobody can damage the template. Chosen.
- C. Each visitor's copy lives only in their browser. Cheaper, but no sync,
  and work is lost if storage is cleared.

**How anonymous copies are owned** (user chose guest accounts)
- **Guest accounts.** A real `users` row with `auth_provider = 'guest'`,
  logged in through the existing cookie. All existing permission, sync and
  history code works unchanged; claiming on sign-in is an ownership update.
  Chosen.
- Secret-link copies owned by a system account, links kept in localStorage.
  Fewer server changes, but copies vanish if storage is cleared, claiming is
  a sync against browser storage, and share-link bugs become template bugs.

**Visual direction** (user chose A, with B's idea of a dark mode)
- **A. Paper:** warm off-white, serif headings, black primary buttons.
  Chosen, plus a warm dark variant built from the same tokens.
- B. Graphite: cool dark with a blue accent. Rejected as the main look;
  as a dark mode it would feel like a different product.
- C. Ledger: white, sharp corners, green accent.

## Design: templates and guests

### Data model (additive)

`users`
- `auth_provider` gains the value `'guest'`. Guests get
  `display_name = 'Guest'`, `auth_provider_id = <nanoid>`.
- New column `last_seen_at TEXT` (all users), updated at most once an hour
  per user when they hit an authenticated route or open a websocket.

`projects`
- `is_template INTEGER NOT NULL DEFAULT 0`
- `template_slug TEXT UNIQUE` (stable id, e.g. `gst-tax-invoice`; used in
  URLs and for seeding)
- `template_category TEXT` (`accounting` | `legal` | `internal`)
- `template_description TEXT` (one line, shown on the card)
- `template_order INTEGER`
- `copied_from_template TEXT` (slug, on copies; for "Your documents" labels
  and analytics)

### Seeding

- Repo directory `templates/<slug>/` holds `template.json`
  (`name`, `category`, `description`, `order`, `mainFile`) and the files.
- On server start, each slug not already in the DB is created as a project
  owned by the template owner and marked `is_template = 1`. Existing template
  projects are never overwritten (the owner may have edited them in the app).
- Template owner: the user whose `github_login` equals env
  `TEMPLATE_OWNER_GITHUB_LOGIN` (production: `mal1keth`). If that user does
  not exist yet, a system user `Templates` owns them; they are reassigned to
  the configured owner the first time that owner logs in.
- The Dockerfile copies `templates/` into the image.

### Flows

1. **Gallery.** `/` for logged-out visitors and `/templates` for everyone,
   with real URLs per category (`/templates/legal`) rendered as real links.
   Each card: rendered first-page thumbnail (fixed A4-ratio box), name,
   one-line description. Logged-in users reach `/` as their project list,
   with a link to the gallery.
2. **Template page.** A card links to `/templates/<slug>` (a plain GET, so
   crawlers and link prefetch never create anything). It opens the template
   read-only in the editor layout, preview-dominant, with one primary
   button, "Use this template", and "Download PDF" as a secondary action.
3. **Use a template.** The button calls `POST /api/templates/:slug/copy`.
   - No valid cookie → server creates a guest user, sets the cookie, then
     copies. Logged-in user (guest or real) → copies into their account.
   - Copy = new project (name = template name, `copied_from_template` set)
     with the template's files duplicated on disk. Responds with the new
     project id; the client opens the editor on it.
4. **Edit and download.** The normal editor, with a "template session"
   layout for copies of templates: file tree collapsed, preview about 60%
   of the width, `main.typ` open at the "your details" block. Below 768 px
   the editor shows a Code / Preview switch instead of side-by-side panes.
   Guests see a persistent one-line bar (not a toast): "Saved in this
   browser for 30 days. Sign in to keep it." with a Sign in button.
5. **Sign in (claim).** On every successful login path (password register,
   password login, GitHub callback; Google sign-in is commented out today and
   is not a claim path), before the new cookie is set: if the request carries
   a valid guest cookie, move all that guest's projects to the signed-in user
   (`owner_id` update), re-point their `edit_history.user_id`, then delete
   the guest user. One transaction. Claiming is automatic, with no prompt
   (author's call: anyone at that browser could already open those
   documents). After it, the project list shows a one-line notice: "3
   documents from this browser were added to your account."
   `projects.owner_id` and the other user references have no
   `ON DELETE CASCADE`, so the claim must move or delete every row that
   points at the guest before deleting the guest row.
6. **Your documents.** Guests get the normal project list (titled "Your
   documents") with a link back to the gallery.

### Guest limits

A `forbidGuest` middleware returns 403 for guests on: share-link create/list/
delete and join, all `/api/github/*` routes, collaborator management, account
settings that set a password or connect GitHub (those *are* sign-in, so
they claim instead). Guests may create blank projects too. How the server
recognises a guest (a claim in the JWT or a lookup) is the builder's call.

Guests never become collaborators. When a guest opens a share link
(`/s/:token`), the client treats them as logged out: they view or edit
through the link anonymously, exactly as today, and no `collaborators` row
is created. (`App.tsx` currently auto-joins any logged-in user; that must
exclude guests.) After signing in they can open the link again to join.

- At most 20 projects per guest (403 with a sign-in prompt beyond that).
- At most 10 new guest accounts per IP per hour (in-memory counter). The
  client IP is the last hop Caddy appends to `X-Forwarded-For`, never the
  first value. On the VPS the container port must be published on
  `127.0.0.1` only (it is `0.0.0.0:3500` today), so the header cannot be
  forged by connecting to the app directly. Over the limit: 429, "Too many new
  documents from your network; try again later or sign in."
- Upload size limit for guests: 5 MB per file, 20 MB per project.

### Cookie lifetime

Guest JWTs last 30 days and are re-issued (sliding) when more than a day old,
on `/api/auth/me`. Real users keep the current 7-day expiry.

### Cleanup

A daily job (setInterval in the server process, first run 5 minutes after
start) deletes guest users whose `last_seen_at` (or `created_at`) is older
than 30 days, with their projects. User deletion does not cascade, so the
job deletes in order: each project (its files, history and share-link rows
cascade from the project; directory removed with `deleteProjectDir`), any
remaining rows that reference the guest, then the guest. Copies a guest created but never edited
are not special-cased.

### Public template routes (no auth)

- `GET /api/templates` → list (slug, name, category, description, order,
  updated date, thumbnail URL).
- `GET /api/templates/:slug` → template metadata plus all its files in the
  same shape the editor already loads (`files-all`), so the read-only
  template page can compile and offer "Download PDF". The existing
  project file routes stay login-only.
- `GET /api/templates/:slug/thumbnail.png` → first page as PNG.
- `POST /api/templates/:slug/copy` → as above.

The read-only template page does not open a websocket; it loads files once
over HTTP.

### Access rule for the websocket

A connection gets access only as owner, collaborator, or holder of a valid
share token for that project; anything else is refused. (Today's code on
`main` falls back to read access for everyone, including logged-out
connections; the `fix/phase-0-security` branch already changes this to
deny by default.) Template projects get no special websocket access: only
their owner connects to them. Guest-copy isolation depends on this rule
and is covered by tests.

### Thumbnails

Rendered on the server with the Typst CLI (added to the production image,
version matched to the typst.ts compiler as closely as possible): first page
to PNG at about 400 px wide, cached on disk, regenerated (debounced 30 s)
when a template project's files change, and generated at seed time. If the
CLI fails, the card shows a neutral placeholder with the template name.

### Template owner's view

In the owner's project list, templates appear in their own "Public
templates" section with a badge. In the editor, a template shows a banner:
"Public template. Edits go live for everyone who opens it from now on."
The owner can toggle a template off (hidden from the gallery) without
deleting it; an `is_template` toggle in project settings is enough.

## Design: template content

Fifteen templates, each a self-contained Typst project:

- **Accounting:** GST tax invoice (intra-state CGST+SGST and inter-state
  IGST switch, HSN/SAC, place of supply, reverse-charge flag, amount in
  words in the Indian numbering system), quotation/estimate, payment
  receipt, expense reimbursement claim, monthly profit and loss statement.
- **Legal:** mutual NDA (Indian Contract Act, 1872), consultancy/freelance
  agreement, offer and appointment letter, privacy policy (Digital Personal
  Data Protection Act, 2023), website terms of use.
- **Internal:** employee handbook, onboarding checklist, meeting minutes,
  standard operating procedure, leave policy.

Conventions for every template:
- All details to fill in sit in one block at the top of `main.typ`
  (`#let company = (...)`, `#let doc = (...)`), with comments. The body only
  reads from it.
- Money uses the Indian digit grouping (₹1,23,456.00) via a small helper,
  and figures use tabular numerals.
- No Typst packages from the registry, so templates compile offline and
  never break when a package changes. Shared helpers are copied into each
  template.
- No lawyer or CA reviews the templates before launch (owner's decision),
  so they are labelled honestly. Legal templates carry a visible note at the
  top of the source and a short footer line in the PDF: "Template only. Not
  reviewed by a lawyer and not legal advice. Have a lawyer check it before
  you sign." The gallery card and template page for legal templates say the
  same and show a "Last updated" date (from `template.json`,
  `updated: "2026-12"`). Never "reviewed". The GST invoice and other
  accounting templates carry: "Check the GST fields with your accountant
  before issuing."
- Placeholder data is plainly fictional (e.g. "Acme Traders Pvt Ltd",
  GSTIN in the valid format but not a real registration).
- The ₹ sign must render in the browser preview. The in-browser compiler
  registers no project fonts, so a font file inside a template would not be
  used. Instead the app loads one fixed font set when the compiler starts
  (typst.ts defaults plus, if they lack ₹, one open-licence font such as a
  Noto Sans subset, self-hosted). Templates name only fonts from that set.
  The Typst CLI that renders thumbnails is pointed at the same font files
  (`--font-path`, system fonts ignored), so thumbnails match the preview.

## Design: the Paper visual system

Sources: taste-skill (system, colour, motion and accessibility rules only;
its marketing-page layout rules do not apply) and Vercel's Web Interface
Guidelines. Numbers below come from a design review with computed WCAG
contrast ratios; every text pair listed passes AA.

### Tokens and modes

All colours are CSS variables defined once in `apps/web/src/styles/` and
exposed to Tailwind v4 via `@theme`. Mode is `data-theme="light|dark"` on
`<html>`, defaulting to `prefers-color-scheme`, with a Light / Dark / System
switch in the account menu (stored in localStorage; also available to
guests). `<html>` carries `color-scheme` and `<meta name="theme-color">`
matches the ground. The two modes share every size, radius, font and layout
token; only colour tokens differ.

| Token | Light | Dark |
|---|---|---|
| ground (app background) | `#f6f3ee` | `#1b1814` |
| surface (cards, code pane) | `#fffdf9` | `#221e19` |
| raised (menus, dialogs, toasts) | `#fffdf9` + shadow | `#2a2520` + hairline |
| preview well (behind the PDF page) | `#ece7df` | `#2b2621` |
| ink (text, primary button fill) | `#1f1b16` | `#ede7dd` |
| on-ink (primary button text) | `#f6f3ee` | `#1b1814` |
| muted text | `#5c544a` | `#b0a698` |
| subtle text (meta, captions) | `#6b6257` | `#9a9083` |
| hairline (dividers) | ink 12% | ink 14% |
| control border (inputs, secondary buttons) | `#8a8782` | `#6f6b64` |
| accent (focus, links, selection, active drag) | `#1d5fa8` | `#8ab8ee` |
| danger | `#a8202b` | `#f28d8d` |
| success / diff add | `#2f6b3a` | `#9fcf9a` |
| warning / read-only badge | `#8a5a00` | `#e2b45a` |
| selection | `#d6e1ea` | `#3d4650` |
| diff add row / remove row | `#eaeee6` / `#f6e7e4` | `#2e3026` / `#372925` |

- The accent is never a button fill. The one filled button per view is ink
  (black in light, cream in dark).
- Focus: 2 px accent ring with a 2 px ground-coloured offset, on
  `:focus-visible` only, no animation.
- The PDF page stays white in both modes, with a 1 px hairline border (dark
  mode loses shadows).
- No violet anywhere (taste-skill rule); this also removes `oneDark`.

### Code editor theme

Replace `oneDark` in `EditorPanel.tsx` with one CodeMirror theme and
highlight style that read CSS variables, so switching mode is pure CSS.
Syntax colours: keyword rust (`#8a3b12` / `#e8a172`), string = success
green, comment = subtle text, function/label teal (`#0f6a6a` / `#6fc7c0`),
numbers and markup = ink. Selection and matching-bracket use the tokens
above.

### Type

- Serif (one self-hosted variable font, Source Serif 4, subset to Latin + ₹,
  `font-display: swap`, size-adjusted Georgia fallback): wordmark, gallery
  and login headings, empty-state headings, and the document title in the
  editor toolbar. Never for buttons, tabs, labels, the file tree, figures or
  amounts.
- UI: `system-ui` stack. Code: `ui-monospace, "Cascadia Mono", Menlo,
  Consolas, monospace`.
- Sentence case everywhere; no uppercase tracked labels; curly quotes and
  `…`; `tabular-nums` and en-IN formatting (₹1,23,456) for figures.

### Two density tiers (same tokens)

- **Public pages** (gallery, template page, login, account): taste-skill as
  written. Body 16 px / 1.6, labels 13 px weight 500, buttons 44 px, fields
  48 px with visible labels, nav 56–64 px, spacing scale 4/8/12/16/24/32/48/64.
- **Editor chrome**: toolbar 48 px, buttons 32 px (44 px under
  `pointer: coarse`), UI text 13 px / 20 px, file tree rows 28 px, code
  13–14 px / 1.6, dialog fields 40 px (16 px text on mobile). 12 px is the
  floor, only for line numbers, timestamps and count badges.
- Radius: 6 px controls, 8 px cards and dialogs. One button shape, one card
  recipe.

### Behaviour rules applied across screens

- One primary per view. Editor: Download PDF. Compile and Share become
  secondary. Gallery: the template cards are the action; "Start blank" is a
  text link. The selected filter tab is ink at 8%, not a filled button.
- Replace every native `confirm()` / `alert()` (FileTree, ProjectList,
  GitHubPanel, LoginPage, EditorLayout) with in-app dialogs; destructive
  actions confirm or offer Undo.
- Remove the 13 `text-[10px]` uses, uppercase tracked headers
  (ShareDialog, HistoryTimeline) and `backdrop-blur` (HistoryTimeline).
- Resize handles: 1 px line, 12 px hit area, arrow-key resizing.
- Every icon-only button has an accessible name; toasts and status use
  polite `aria-live`; navigation uses real links; app state that matters
  (open project, gallery category) lives in the URL. The current
  `#project=` hash becomes `/p/<id>`, keeping the hash form as a redirect.
- Motion: hover 150 ms, press 90 ms, menus 200 ms,
  `cubic-bezier(.2,.8,.2,1)`; transform and opacity only; nothing animates
  under `prefers-reduced-motion`. No gradients, glow, blur, bounce or
  scroll-reveal.
- Designed empty, loading (skeletons shaped like the content) and error
  states for the project list, gallery and preview.

### Screens covered

Gallery (new), template page (new), login, project list / Your documents,
editor (toolbar, file tree, code, preview, compiler output), share dialog,
history timeline and diff, GitHub panel and import dialog, account
settings, guest bar (new), theme switch (new).

Out of scope: live collaborator cursors (`y-codemirror.next` is installed
but unused); prerendering the gallery for search engines beyond setting a
real `<title>` and meta description per route from the server.

## Order of work

Two releases (author's call), so templates do not wait for every dialog to
be restyled, and the public path never mixes old and new looks.

**Release 1: templates, in Paper**
1. Server: schema additions, guest accounts, claim-on-login, limits,
   cleanup, template routes, seeding. With tests.
2. Templates: the 15 projects under `templates/`, each compiling cleanly.
3. Frontend foundation: tokens, fonts, light/dark switch, CodeMirror theme,
   real routes.
4. Frontend screens a visitor passes through, built or restyled in Paper:
   gallery, template page, guest bar, login, project list / Your documents,
   editor shell (toolbar, file tree, code, preview, compiler output).
5. Local end-to-end check in the browser, then deploy to the VPS (rebuild
   the image; schema changes apply on start; bind the port to 127.0.0.1)
   and check production.

**Release 2: the rest of the redesign**
6. Share dialog, history timeline and diff, GitHub panel and import dialog,
   account settings; in-app dialogs replacing `confirm()`/`alert()`; resize
   handles; empty, loading and error states. Then deploy and check.

Until release 2, the signed-in-only dialogs keep working with the new
colour tokens applied globally, but are not yet reworked.

## Testing

- Use the Vitest harness from the base branch in `apps/server/test/`. Cover: guest creation and cookie, copy
  isolation (guest A cannot read/write guest B's copy over HTTP or the
  websocket), template projects are read-only to everyone but the owner,
  claim-on-login moves projects and deletes the guest, `forbidGuest` on each
  guarded route, per-guest and per-IP limits, cleanup deletes only stale
  guests.
- Each template compiles with the Typst CLI in CI-style script
  (`templates/check.sh`).
- Manual browser pass on the local dev server in light and dark, desktop and
  phone widths, before deploy.

## Left to the builder

- Exact component structure, file names, and how the theme toggle is stored
  (localStorage is fine).
- Copy text beyond the strings above, following the Paper copy rules.
- How the thumbnail cache is laid out on disk.
- Whether the in-memory rate limiter is a tiny helper or a small dependency.
