# Phase R cut-over checklist (Node → Rust)

Each step below is the owner's call, asked first. Nothing here has been done yet.

## 0. Before any step: the gate

- [ ] **WebSocket ported.** The Rust server speaks the current client protocol (v2) on
      `/ws/yjs/...`, with its own protections: cost bounds, budgets, size and memory ceilings, and
      a killable apply process. The WebSocket parity tests pass against Node and Rust. This is
      wave B, `rust-server/docs/ws-port-plan.md`, decisions D-048 to D-058; it is in progress.
      Until it lands, the Rust server cannot replace Node: two tabs overwrite each other, and
      share-link writers' edits are not saved.
- [ ] The branch is merged with current `main`, and CI is green on it. That covers the existing
      jobs plus three new ones: `rust` (build, test, clippy), `parity` (suite against Node, then
      Rust) and `docker-rust` (image build and volume takeover checks). The Rust image has never been
      built: Docker is not installed on the dev Mac, so CI's `docker-rust` job is its first build.
- [ ] Parity suite green against both servers in CI (locally on 2026-12-17: Node 564 passed and 6
      skipped; Rust 570/570, before the WebSocket tests).

## 1. Back up (VPS)

- [ ] Stop nothing yet. Back up the `app-data` volume (`db.sqlite` with `-wal`/`-shm`, `projects/`,
      `thumbnails/`) and `.env`. For a consistent copy, run `sqlite3 db.sqlite ".backup ..."` against
      the live file, or briefly stop the Node container.
- [ ] Tag the running Node image as the rollback image (for example `typst-editor:node-rollback`).
- [ ] Write the rollback steps next to the backup (step 6).

## 2. Rust beside Node, on a copy

- [ ] Build `rust-server/Dockerfile` on the VPS (`docker build -f rust-server/Dockerfile .`). CI builds
      the same image to test it but does not publish it.
- [ ] Copy the backup into a new volume and run the Rust image as a second container on a spare
      port, with the same `JWT_SECRET`, `GITHUB_*`, `BASE_URL`, `CORS_ORIGIN` and
      `TEMPLATE_OWNER_GITHUB_LOGIN`. `DATA_DIR` is set in the image.
- [ ] Check: the health endpoint; logging in with an existing account (bcrypt hashes are shared); an
      existing session cookie (JWTs are shared); opening projects, files and history; templates and
      thumbnails; share links; GitHub link status; `X-Real-IP` rate limits behind Caddy.

## 3. Parity and a manual pass against the copy

- [ ] Rely on CI's `parity` job for the same commit (the suite spawns the server itself; it has no
      mode that attaches to a running container), and do the manual pass below against the copy.
- [ ] Manual pass in a browser: edit, save, reload, compile, share link, guest copy of a template,
      GitHub pull/push on a test repo, WebSocket editing in two tabs.

- **Before switching:** measure the Rust server's RSS on Linux/glibc (the VPS image) with a large document loaded. The yrs patch (D-047) adds 8 bytes per item: about 4% more heap, and 11-16% more RSS on macOS from malloc's size classes. glibc is expected to show only the heap growth. Record the number here.

## 4. Switch

- [ ] **Never two servers on one volume.** Step 2's Rust instance runs on a copy. At the switch,
      Node stops before Rust starts on the real volume, so no document is live in both (D-058.6).
- [ ] **Size the collaboration limits for the VPS:** `YJS_APPLY_WORKERS` (default auto, min(2,
      cores - 1)) and `YJS_MEMORY_BUDGET_MB` (default 1024). Use the host's cores and free memory as
      measured there.
- [ ] Stop the Node container (Node has no SIGTERM flush: up to 5 s of socket edits are not on disk,
      and open tabs restore them on reconnect), run the Rust container
      on the real volume (the same mount path, `/app/apps/server/data`), and point Caddy at it.
- [ ] Recheck the health endpoint, templates, thumbnails, the socket and rate limits.

## 5. Keep Node for one release

- [ ] Leave the Node image and its compose entry in place (stopped) as the way back. The data is
      compatible both ways: the cross-server parity test proves that Node reads what Rust writes and
      the reverse (users, hashes, sessions, projects, files, share links, history).

## 6. Rollback (if needed)

- [ ] Stop the Rust container, start the Node container on the same volume, and point Caddy back. No
      data conversion is needed. If the volume itself is suspect, restore the step-1 backup first.

## 7. After one release

- [ ] Delete `apps/server` and the Node image's server stages. Retarget CI's server jobs to Rust and
      drop the Node half of the parity job, keeping the suite as Rust's regression tests.

## Known differences on purpose (Rust does not copy these Node bugs)

- A malformed percent-encoded path on owner file routes: Node 500, Rust 400 `Invalid path`.
- `DELETE` of a folder: Node 500 and keeps it; Rust removes it recursively.
- Unknown `/api/*` and `/ws/*` paths in production: Node serves index.html; Rust answers 404.
- Malformed JSON bodies: Node 500; Rust 400.
- Static-file `Range` requests: a range that ends past the file is clamped (Node sends a 206 with a
  too-large Content-Length and a short body); an unsatisfiable range or a range on an empty file is
  416 with `Content-Range: bytes */<size>` (Node 500).
- Concurrency: Rust serialises writes per project (guest caps can't be raced) and runs GitHub
  syncs to completion if the client disconnects; Node got both for free from its single thread.

Performance of the collaboration core, yrs against Yjs (speed, memory and attack frames, with how to re-run it): `rust-server/docs/yrs-vs-yjs.md`.
