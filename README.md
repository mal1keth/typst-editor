<div align="center">

# typst-editor

**A collaborative Typst editor you run yourself.**

Open a document in two tabs, type in both, and watch both PDFs keep up.<br>
Your browser does the typesetting. The server just keeps everyone in sync.

</div>

<p align="center">
  <img src="docs/readme-editor.png" alt="The editor: file tree on the left, Typst source in the middle, the live PDF preview on the right" width="900">
</p>

[Typst](https://typst.app/) is a markup-based typesetting system: LaTeX's power, without the forty-line preamble. typst-editor is a web editor for it that lives on your own box. You get projects with many files, a PDF that redraws as you type, several people in one document at once, and a GitHub repo on the other end if you want one.

The Typst compiler runs in the browser as WebAssembly ([typst.ts](https://github.com/Myriad-Dreamin/typst.ts)), in a worker. The server is a single Rust binary with a SQLite database. It stores files, syncs edits and talks to GitHub. It never compiles your documents.[^cli]

## The tour

### Live preview

Out of the box the editor compiles when you ask, with <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Enter</kbd>. Flip the toolbar to Live and it recompiles as you type instead. Zoom in and out or fit the page, move the preview to its own window, or present it full screen. Read errors in the compiler panel, and press **Download PDF** when you're done. The More menu exports single pages, archive formats such as PDF/A, and pictures (PNG or SVG).

### Jump between source and PDF

Click anything in the preview and the editor jumps to the line that produced it. Going the other way, move your cursor in the source and a small marker shows where it landed in the PDF. Hover over preview text and it turns red, so you know what you're about to click. (That's the red line in the screenshot.)

### Writing together

Each file is a Yjs document. The browser and the server (which runs [yrs](https://github.com/y-crdt/y-crdt), the Rust port of Yjs) exchange binary, incremental updates over a WebSocket. Open the same project in two tabs, or two cities, and the edits merge. Avatars in the toolbar show who else is in the project, and in an open file you see where the others are: each one's cursor and selection in a colour of their own, with their name.

When something goes wrong, say a save fails or the page is out of date, a notice tells you what happened and what to do about it.

To let someone in, make a link that is read-only or read & write. People who join through a link become collaborators with that link's permission. The same dialog lists them and lets you remove them.

### GitHub, without the footguns

Sign in with GitHub, import a branch of a repository as a project, or link a project to one, and pull, push and switch branches from the editor. Sync is cautious in both directions:

- A manual pull downloads into a staging area first. It replaces your files only after the whole download succeeds and you've confirmed the exact list of unpushed files it would overwrite.
- Auto-pull merges against the last sync and applies nothing if anything diverged.
- Switching to another branch is a pull like any other: files that aren't on GitHub are listed before they are replaced.
- A push lists the new, changed and deleted files first, each with its difference.
- If the branch moved on GitHub since your last sync, the push goes to a new branch and the editor can open a pull request for you.

### And the rest

- Saves land in a per-project edit history. Browse the timeline and read what each group of edits changed in a file, or put a file back to an earlier version, a deleted one too. Edits made through a share link are in it as well.
- Projects are multi-file, with a file tree: new files and folders, upload (or drag and drop), rename, move, duplicate, download, and pick which file is the main one. Import a whole project from a `.zip`, export one back out. Bring a LaTeX document, as a `.tex` file or a `.zip`, and get a Typst project with the same files ([docs/latex-import.md](docs/latex-import.md)).
- The public gallery ships with 23 templates. Most are invoices, agreements and policies for Indian businesses (a GST tax invoice, an NDA under Indian law, a privacy policy set out around the DPDP Act). The rest are personal: a résumé, slides, a café menu, a birthday invitation. Copy one and start typing.
- Share just the PDF: a public link that opens the finished document and nothing else. It shows a stored copy until you press **Update PDF**.
- You don't need an account. Guests can create projects straight away, kept in that browser for 30 days, and signing in (email and password, or GitHub) moves them into your account.
- A formatting bar above the editor writes the Typst for you: text style, colour and font, bold, italic, underline, headings, lists, math, code, references and comments. <kbd>Mod</kbd>+<kbd>B</kbd>/<kbd>I</kbd>/<kbd>U</kbd> and <kbd>Mod</kbd>+<kbd>Alt</kbd>+<kbd>0</kbd> to <kbd>6</kbd> work too.
- Typst's functions, labels and file paths complete as you type. <kbd>Mod</kbd>+<kbd>F</kbd> finds and replaces in the open file; the side panel searches all of them and shows the document's outline.
- The More menu sets which panes show, the editor's text size, line wrap, the browser's spell check and Vim keys, and remembers them.
- Light and dark themes, in two palettes (Paper and Slate).
- `@preview` packages from Typst Universe load straight into the browser when a document imports them.

## Run your own

The code isn't open source (see [License](#license)), so running an instance needs written permission. With that, you need Docker with Compose and a domain with a reverse proxy in front of it.

```bash
git clone https://github.com/mal1keth/typst-editor.git
cd typst-editor
cp .env.example .env
```

Edit `.env`:

| Variable | What it does |
| --- | --- |
| `JWT_SECRET` | **Required.** Signs session cookies. Generate one with `openssl rand -hex 32`. In production the server refuses to start with an empty or placeholder value. |
| `BASE_URL` | The public URL of your instance, e.g. `https://typst.example.com`. Used for the GitHub OAuth redirect. |
| `CORS_ORIGIN` | Same as `BASE_URL` in production. |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | Optional. A GitHub OAuth App's credentials, for GitHub sign-in, import, pull and push. Set its callback URL to `<BASE_URL>/api/auth/github/callback`. |
| `TEMPLATE_OWNER_GITHUB_LOGIN` | Optional. The GitHub login that owns the templates and can hide or show each one in the gallery. |
| `HOST_PORT` | The localhost port Compose publishes (default `3000`). |
| `TRUSTED_PROXIES` | Peers whose `X-Real-IP` / `X-Forwarded-For` are believed for per-IP rate limits (default `127.0.0.1,::1`). |

Then build and start it:

```bash
docker compose up -d --build
```

Compose builds [`rust-server/Dockerfile`](rust-server/Dockerfile): the server binary, the web app, the templates and the Typst CLI (0.14.2, for thumbnails), with no Node at run time. It listens on `127.0.0.1:${HOST_PORT}` only, so put a proxy in front. The per-IP rate limits on sign-in, registration, new guests and PDF links key on `X-Real-IP` from a trusted proxy, so make the proxy overwrite it. With Caddy:

```
typst.example.com {
	reverse_proxy 127.0.0.1:3000 {
		header_up X-Real-IP {remote_host}
	}
}
```

Once it's up:

- `docker compose ps` shows the health check, which calls `/api/health`.
- Everything the server keeps lives in the `app-data` volume: the SQLite database, project files, PDFs shared by link and thumbnails. That's the thing to back up.
- On start the server turns each template folder in [`templates/`](templates/) that it hasn't seen before into a template project. It never overwrites one that already exists, so edits made in the app survive redeploys.
- The WebSocket server has tuning knobs (`YJS_MEMORY_BUDGET_MB` and friends). The defaults in `docker-compose.yml` are sensible; [`rust-server/docs/ws-limits.md`](rust-server/docs/ws-limits.md) explains each one.

## Hack on it

You'll need Node 22+, pnpm 12 (pinned in `package.json`; an older pnpm 12 fetches the right one), and Rust 1.99 (what the Dockerfile uses).

```bash
pnpm install
bash wasm/typst-ts-compiler/fetch.sh     # fetch and verify the pinned Typst compiler build
```

Run the server on port 3000:

```bash
cargo build --manifest-path rust-server/Cargo.toml
DATA_DIR=apps/server/data TEMPLATES_DIR=templates TYPST_FONT_DIR=apps/web/public/fonts/typst \
  WEB_DIST=apps/web/dist rust-server/target/debug/typst-editor-server
```

And the web app, whose Vite dev server proxies `/api`, `/pdf` and `/ws` to it:

```bash
pnpm --filter @typst-editor/web dev
```

Tests:

```bash
cargo test --manifest-path rust-server/Cargo.toml   # server unit tests
pnpm --filter @typst-editor/web test                # web app
pnpm --filter @typst-editor/parity test             # black-box suite against the built server
bash templates/check.sh                             # compile every template (needs the typst CLI)
```

## How it fits together

```
 browser                                          server: one Rust binary
┌──────────────────────────────────┐            ┌───────────────────────────────────┐
│ React 19 + CodeMirror 6          │   /api     │ axum + tokio                      │
│ Yjs doc per file ◀────────────────────────────▶ yrs (vendored, patched)           │
│ typst.ts compiler (Wasm, worker) │  /ws/yjs   │ SQLite (rusqlite) + project files │
│ canvas preview, jump + hover     │ binary v3  │ GitHub sync, history, shares      │
└──────────────────────────────────┘            └───────────────────────────────────┘
```

- `apps/web` is the React client: CodeMirror 6 for editing, Yjs for the shared text, typst.ts for compiling and rendering, Zustand for state, Tailwind for styles.
- `rust-server` is the axum server. It speaks collaboration protocol v3 (binary frames, incremental sends, state-vector sync) and puts a fence around every update: it estimates an update's cost before applying it, enforces size, memory and time budgets, and applies updates in a separate process it can kill. It carries patched copies of yrs and tungstenite under `rust-server/vendor/`.
- `templates` is the template gallery's source, one folder per template.
- `tests/parity` is the black-box suite that pins the server's HTTP and WebSocket behaviour.
- `wasm` holds the scripts that fetch (or build) the pinned, attested Typst compiler.

## Limits worth knowing

- It's one server with one SQLite file. It scales up, not out.
- You see other people's edits but not their cursors. Presence is the row of avatars in the toolbar.
- Big documents hit a ceiling. The collaboration server refuses updates past its size and cost limits, with a notice, so one document can't stall everyone else.
- Each account gets a disk quota: 1 GiB by default, with files, folders and edit history all counted, and up to 200 projects (templates don't count). A project's history is trimmed, oldest entries first, once it passes 64 MiB (5 MiB for guests). Writes that would grow an account stop while the disk has less than 256 MiB free. The knobs are `ACCOUNT_QUOTA_MB`, `ACCOUNT_MAX_PROJECTS`, `HISTORY_PROJECT_MAX_MB`, `HISTORY_GUEST_PROJECT_MAX_MB` and `MIN_FREE_DISK_MB`, and 0 switches each one off.
- Guests get 20 projects, 5 MiB per file and 20 MiB per project. A guest idle for 30 days is deleted along with their projects.
- Zip import takes up to 2,000 entries, 25 MiB per file and 100 MiB in total. Exports stop at 200 MiB.
- The compiler can't see your system fonts. It has the typst.ts defaults (Libertinus Serif, New Computer Modern, New CM Math, DejaVu Sans Mono), Noto Sans, and the TTF, OTF and TTC files in your project, up to 10 MiB each.
- There's no email, so there's no "forgot password" link either. The sign-in page tells people to ask the administrator.

## Contributing

Bug reports and ideas are welcome as issues. Since the code isn't open source, ask in an issue before you send a pull request.

You'll see `D-123`-style numbers in commit messages and code comments. They point into the decision logs in [`docs/`](docs/) (for example [`docs/phase-r-decisions.md`](docs/phase-r-decisions.md)) and [`rust-server/docs/`](rust-server/docs/), which record why things are the way they are.

## License

typst-editor is proprietary and all rights are reserved; see [`LICENSE`](LICENSE). The source is public so you can read it, but running, hosting, copying or building on it needs written permission. If you'd like to use it, open an issue. The vendored crates and the bundled font keep their own open-source licenses, listed in the same file.

## Thanks

Built on [Typst](https://github.com/typst/typst), [typst.ts](https://github.com/Myriad-Dreamin/typst.ts), [Yjs](https://github.com/yjs/yjs), [y-crdt (yrs)](https://github.com/y-crdt/y-crdt), [CodeMirror](https://codemirror.net/), [axum](https://github.com/tokio-rs/axum) and [tungstenite](https://github.com/snapview/tungstenite-rs). Written with the help of AI coding tools.

[^cli]: It does run the Typst CLI, but only to draw thumbnails for the template gallery.
