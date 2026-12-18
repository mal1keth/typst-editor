# Typst Editor

A collaborative web-based editor for [Typst](https://typst.app/) documents with real-time preview, multi-user editing, and GitHub integration.

## Features

- **Live Preview** — Typst documents compile in-browser using WASM, with instant preview as you type
- **Collaborative Editing** — Real-time multi-user editing powered by Yjs and WebSockets
- **GitHub Sync** — Import repositories and push/pull changes directly from the editor
- **Edit History** — Browse and diff previous versions of your documents
- **File Management** — Multi-file project support with a familiar file tree sidebar
- **Sharing** — Generate anonymous share links for quick collaboration

## Tech Stack

- **Frontend**: React, CodeMirror 6, Typst WASM compiler, Vite
- **Backend**: Rust (`rust-server/`: axum, tokio, SQLite via rusqlite, yrs for collaboration over WebSockets)
- **Deployment**: Docker, Railway

## Getting Started

### Prerequisites

- Node.js 22+ (web app, tests)
- Rust (the version in `rust-server/Dockerfile`'s `FROM rust:` line) for the server
- pnpm 12 (an older pnpm 12 downloads and runs the pinned version for you)

pnpm is pinned, with its sha512, by `packageManager` in the root `package.json`, and pnpm records the same version in `pnpm-lock.yaml`. The Docker image (through corepack) and CI (through `pnpm/action-setup`) read the version from `packageManager`, so nothing else names it. To move to another version, run `npx corepack@latest use pnpm@<version>`: it rewrites `packageManager` with the new version and digest and reinstalls, which updates the lockfile. Commit both files.

### Development

```bash
pnpm install
bash wasm/typst-ts-compiler/fetch.sh

# Backend: the Rust server on port 3000 (the Vite dev server proxies /api and /ws to it)
cargo build --manifest-path rust-server/Cargo.toml
DATA_DIR=apps/server/data TEMPLATES_DIR=templates TYPST_FONT_DIR=apps/web/public/fonts/typst \
  WEB_DIST=apps/web/dist rust-server/target/debug/typst-editor-server

# Frontend
pnpm --filter @typst-editor/web dev
```

The Node server was retired in cut-over step 7 (D-229); `tests/parity` is the Rust server's black-box regression suite (`pnpm --filter @typst-editor/parity test`, after the `cargo build` above).

### Docker

```bash
docker compose up --build
```

The app will be available at `http://localhost:3000`.

Compose builds `rust-server/Dockerfile` (the server binary, the web build, the templates and the Typst CLI; no Node at run time). The server runs as the image's unprivileged `app` user (uid/gid 1000). The container starts as root just long enough for `rust-server/docker-entrypoint.sh` to give uid 1000 whatever in the data volume it does not already own (files written by earlier images, which ran as root), so the first start after an upgrade may take a moment longer and later starts find nothing to change. It then drops root with `setpriv` and runs the server. `docker compose exec` still opens a root shell by default; add `--user app` to act as the server. The image's health check runs `typst-editor-server --healthcheck`, which calls `/api/health` (`docker compose ps` shows the status).

### Environment

Copy `.env.example` and fill it in. `JWT_SECRET` is required in production: the server refuses to start without a strong value. `TEMPLATE_OWNER_GITHUB_LOGIN` names the GitHub account that owns the templates (see below). `HOST_PORT` sets the localhost port Docker Compose publishes (default 3000). `TYPST_FONT_DIR` and `TEMPLATES_DIR` are set for you in the Docker image. `TYPST_BIN` defaults to `typst` on your `PATH`, and `DATA_DIR` is `apps/server/data` in the development command above (`/app/apps/server/data` in the image, where the Compose volume is mounted; the path is kept from the retired Node image so the existing volume is unchanged).

The image includes the Typst CLI (pinned to 0.14.2, the version inside the browser compiler) to render template thumbnails.

### Compiler

The web app links a pinned, attested Typst compiler build from `wasm/dist/`. After cloning, run `bash wasm/typst-ts-compiler/fetch.sh` once (it verifies and unpacks the pinned release); `bash wasm/typst-ts-compiler/build.sh` builds it from source instead. CI and the Docker image always fetch.

### Production-build browser check

`scripts/prod-browser-check.mjs` loads a template page and a guest project in headless Chrome and checks that the preview canvas appears, "Download PDF" is enabled and nothing is logged as an error (cold and warm). Build with `pnpm --filter @typst-editor/web build`, start the Rust server (`rust-server/target/release/typst-editor-server`) with `NODE_ENV=production`, a temporary `DATA_DIR`, a random `JWT_SECRET`, a `PORT`, `WEB_DIST=apps/web/dist`, `TYPST_FONT_DIR=apps/web/dist/fonts/typst` and `TEMPLATES_DIR=templates`, then run `node scripts/prod-browser-check.mjs main=http://localhost:<port>`. It needs Google Chrome or Chromium (`--chrome <path>` or `CHROME_PATH`); `--background` also reports the background-tab case.

### Behind a proxy

The per-IP rate limits (sign-in, registration, password changes, new guests) key on the `X-Real-IP` header when it is present, so the proxy in front of the server must overwrite it with the client's address. Otherwise a client can send its own `X-Real-IP` on every request and create unlimited guests. With Caddy:

```
reverse_proxy 127.0.0.1:3000 {
	header_up X-Real-IP {remote_host}
}
```

## Templates

Document templates (invoices, agreements, policies and so on) live in `templates/<slug>/`, each with a `template.json`, a `main.typ` and a `lib.typ`. `templates/_shared/lib.typ` is the source of the shared helpers; `templates/sync-lib.sh` copies it into every template. They are set in New Computer Modern, which is embedded in the Typst CLI (and loaded by the browser compiler), and use no packages. Noto Sans stays bundled for the browser compiler as a sans option for your own documents.

Check them all (needs the `typst` CLI on your PATH):

```bash
bash templates/check.sh
```

On startup the server reads `TEMPLATES_DIR` and creates a project for each template slug it has not seen before. It never overwrites a slug that already exists, so edits made in the app survive a redeploy; to ship a changed template, edit it in the app or use a new slug. New templates belong to the user whose GitHub login is `TEMPLATE_OWNER_GITHUB_LOGIN`; until that user signs in they belong to a "Templates" system user and are handed over on first sign-in. A thumbnail for each new template is rendered with the Typst CLI.

The owner can hide or show each template from their document list. A hidden template is removed from the public gallery without being deleted.

## Acknowledgements

This project was built with the help of AI-assisted coding tools.
