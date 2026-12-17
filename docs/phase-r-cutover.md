# Phase R cut-over checklist (Node → Rust)

Each step below is the owner's call, asked first. Nothing here has been done yet.

## 0. Before any step: the gate

- [x] **WebSocket ported** (wave B, WS-14 acceptance). The Rust server speaks the current client
      protocol (v2) on `/ws/yjs/...`, with its own protections: cost bounds, budgets, size and memory
      ceilings, back-pressure, and a killable apply process. `tests/parity/test/ws/` passes against
      Node and Rust (the Rust-only files skip on Node). How it works, its intentional differences
      from Node, the test map, the acceptance numbers and the known gaps:
      [`rust-server/docs/ws-port.md`](../rust-server/docs/ws-port.md). The limits and their
      calibration: [`rust-server/docs/ws-limits.md`](../rust-server/docs/ws-limits.md). Decisions
      D-048 to D-091.
- [ ] CI's `parity-release` job (I12a) is green: `test/ws` against the **release** build at the
      default limits, with honest heavy rows (a replace-all, about 60 s of whole-state typing on a
      V2_MAX document) and the six timed history-diff tests. Run locally on the M1 by WS-14 (see
      ws-port.md §7); not yet run in CI.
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
- **Before switching:** re-measure the WebSocket limits on the VPS (`rust-server/docs/ws-limits.md`,
  "Re-measure on the Linux VPS before cut-over"), and check the memory budget against the VPS's RSS
  per document (the M1's relief row ran over budget × 1.6: ws-port.md §7).

## 4. Switch

- [ ] **Never two servers on one volume.** Step 2's Rust instance runs on a copy. At the switch,
      Node stops before Rust starts on the real volume, so no document is live in both (D-058.6).
- [ ] **Size the collaboration limits for the VPS** (section "Collaboration limits" below). On the
      shared 4-core VPS, set at least `YJS_PROCESS_BUDGET_CORES=2` and check `YJS_MEMORY_BUDGET_MB`
      against the host's free memory. Everything else can stay at its default.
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

## Collaboration limits (environment variables)

All are read at start-up with D-022's rules (trimmed ASCII digits; a bad or empty value means the
default, with a log warning where noted). They can be changed on the VPS without a rebuild: edit the
compose environment and restart the container.

| Variable | Default | What it sets | Trade-off |
|---|---|---|---|
| `YJS_APPLY_WORKERS` | 0 = auto: min(2, cores − 1), at least 1 | small apply processes (each document's mirror runs in one; a LARGE and a quarantine process come on demand) | more processes isolate documents better; each costs its own idle RSS plus the mirrors it holds |
| `YJS_APPLY_DEADLINE_MS` | **600** (D-082; was 2000 under D-068.1) | how long one frame may run in an apply process before the process is killed and the document reset | 600 ms meets C7 with a 4.2× margin at a 4× slowdown: the largest honest apply (undo select-all on a 50k-edit document, 37 ms on the M1) is first killed at about 16× slowdown. Lower kills sooner but risks honest work on a slow box; higher lets a frame the estimate missed burn more apply-process CPU (never the server's main loop) |
| `YJS_MEMORY_BUDGET_MB` | **1536** (D-068.2) | the memory ledger's budget (documents' estimates plus in-flight frames) | over it, relief unloads documents with no socket, then drops idle mirrors, then refuses growth of the largest document (a reset). 1536 fits 2 documents at HARD plus 8 at V2_MAX (1,366 MiB). RSS runs above the estimate (ws-port.md §7): leave headroom on the host |
| `YJS_V2_CHARGE` | **`reduced`** (D-068.3) | what the session and identity budgets charge a v2 frame: its reduce + estimate + apply time (`reduced`) or its whole time, parse and scan included (`full`) | `reduced` lets an honest typist on a V2_MAX document type indefinitely (each whole-state frame costs about 50 ms of parse and scan that every client pays); `full` is Phase C's strict charging and throttles that typist after about 26 s at 1× |
| `YJS_PROCESS_BUDGET_CORES` | the machine's cores (D-070) | the process-wide bucket: 10,000 ms capacity and 700 ms/s refill per core; below zero it sheds the identity that spent most in the last 10 s | **recommended: `2` on the shared 4-core VPS** (D-070 addendum: it also runs the Signal bot, the MCP connector and agent jobs), so shedding starts at about 1.4 cores of frame time. Measured: see below |
| `YJS_SOCKET_INFLIGHT_BYTES` | 16 MiB (16777216) | frame bytes read but not yet handled, per socket (D-071, D-090) | back-pressure only: a socket over it waits; it is never closed for it |
| `YJS_DOC_INFLIGHT_BYTES` | 32 MiB (33554432) | the same, per document | |
| `YJS_PROCESS_INFLIGHT_BYTES` | 256 MiB (268435456) | the same, for the whole server; counted in the memory ledger (D-089) | the in-flight total never refuses a document's growth by itself (D-089) |
| `YJS_AWARENESS_BURST_BYTES` | 8 MiB (8388608) | per-identity awareness (cursor) relay bucket (D-078) | over it, awareness frames are dropped, not relayed; the socket stays open |
| `YJS_AWARENESS_REFILL_BYTES` | 65536 per second | its refill | |
| `YJS_SYNC_BUFFER_BYTES` | 8 MiB (8388608) | how much may wait unsent on one socket before it is closed 1013 (Node's rule; a presence broadcast allows a member its own connect backlog on top, D-087) | |

Every frame also has a floor (D-083, not configurable): at least 512 bytes of in-flight permits, at
most 1,024 frames in flight per socket, and a frame without an update is charged at least 20 µs.

**The strict posture** (D-069): `YJS_APPLY_DEADLINE_MS=250` and `YJS_V2_CHARGE=full`. At 250 ms the
largest honest apply is killed from about 7× slowdown (1.76× margin at 4×), and the slowest attack the
limits admit (wideDelete(1.5M), 109 ms on the M1) from 2.3×; `full` throttles long typing sessions on
very large documents. Switch to it if attacks are seen and honest documents are small.

**`YJS_PROCESS_BUDGET_CORES=2` against 4, measured** (WS-14, release build on the M1 Pro under
`taskpolicy -c background`, `YJS_APPLY_WORKERS=2`, sustained multi-identity attack plus an in-flight
flood; method and full numbers in ws-port.md §7):

| | `YJS_PROCESS_BUDGET_CORES=2` | `=4` |
|---|---|---|
| Honest keystroke round trip before the attack | p50 18 ms, p99 53 ms | p50 17 ms, p99 61 ms |
| During, all honest typists under one account | p50 37 ms, p99 386 ms; their tabs were shed (1013 "slow down") | p50 50 ms, p99 401 ms; shed too |
| During, one account per typist (diagnostic re-run) | p50 46 ms, p99 823 ms; none closed | p50 48 ms, p99 516 ms; none closed |
| First budget refusal of an attack frame | 1.8 s | 1.7 s |
| Server CPU on the slowed box | saturated (≥ 95 %) from the 1st second | the same |

Neither value met D-069.2's goals in this emulation (p99 ≤ 400 ms for honest typists on another apply
process, and shedding before saturation): the slowed box was saturated before the first refusal at
both values. Cores 4 gave the better honest p99. **The recommendation stays `2`** (D-070 addendum),
because the VPS's other services need their share of its 4 cores and a lower value sheds attackers
sooner; re-measure on the VPS itself before relying on either, and revisit if honest tabs are shed.

### Budgets per share link (D-086)

Budget identities are per account for signed-in writers, per share link for anonymous writers
(`links:<minter>:<linkId>`, under a parent `links:<minter>` with 4 × the capacity), and separate
`read:` identities for read-only sockets, whose connects are budgeted too. One link's misbehaviour
(two costly frames within 5 minutes: the first resets the document, the second starts a 5-minute
cooldown) cools only that link; the minter's other links and own account keep editing. **Open
trade-off (owner's choice, D-086):** every holder of the same link shares its cooldown, so one bad
holder of a widely shared link locks its other holders out for 5 minutes. Revoking a link closes
its open sockets (1013 "Access changed; reconnect") and no frame of theirs is applied afterwards
(D-079, D-088). Link expiry and max uses are checked at connect only, as in Node; there is no
collaborator-removal route.

### Presence and slow readers (D-087)

A tab that has not read what it was sent is closed past `YJS_SYNC_BUFFER_BYTES`, as in Node. A
presence broadcast (another tab joining or leaving the project) closes a member only past that limit
plus what the member's own connect queued, so a tab still downloading a large document is never
closed by someone else's join. Node never checks presence at all.

### Follow-ups recorded for the cut-over (not fixed in wave B)

- **M6:** the live-file write is not atomic (truncate and write, as Node's `writeFileSync`); a crash
  mid-write can truncate a file. The fix (temp file, fsync, rename in `storage.rs`, shared with every
  HTTP write) is a follow-up leaf. Recovery files (below) are already written atomically.
- **M8:** there is no per-identity cap on sockets or live documents (Node has none either); every
  socket holds its own copy of its sync while it is sent; read-only sockets can open documents for
  files that do not exist yet. One account can therefore fill the memory budget, whose relief then
  unloads idle documents. Recommended follow-up: a per-identity live-document cap.

## Recovery files (operator)

**What writes them.** At shutdown (SIGTERM, for example `docker compose stop`), each dirty document
is saved under its project's guard. If the guard is held, by a GitHub pull that is rewriting the
project folder or by a hung sync, the save waits at most 1 s (D-076 amended, D-084: also for saves that
were already waiting when the shutdown began, and for GC, reset and compaction saves). Then, instead of
writing the live file, it writes the unsaved text to a recovery file outside the project tree,
atomically (temp file, fsync, rename; the directories are fsynced too). The live file is not touched.

**Where.** `DATA_DIR/recovery/<projectId>/`, which in the image is
`/app/apps/server/data/recovery/<projectId>/` (the `app-data` volume):
- `<encoded path>.<unix ms>.typ`: the text. The encoded path is the file's canonical path with `%`
  written as `%25` and `/` as `%2F` (so `chapters/intro.typ` → `chapters%2Fintro.typ`).
- When the encoded path is over 150 bytes: `%h<32 hex digits>.<unix ms>.typ`, with the full path in
  the sidecar `%h<same hex>.<same ms>.path` (D-085).
- A `.tmp` file is a recovery file whose write was cut off; it may still hold the only copy of the
  edits.

**How the owner learns one exists.** Only from the server log, today. The shutdown writes one WARN
line per file ("Yjs: shutdown could not take the guard of project … unsaved edits of "…" written to
recovery file …"), and every start logs one WARN line per recovery file still there ("Yjs: recovery
file for "…" in project … at … (… s old): unsaved edits from a shutdown") and per `.tmp` leftover
("Yjs: incomplete recovery file … may hold the only copy of unsaved edits"). **There is no in-app
notice yet**: nobody sees a recovery file unless the operator reads the log. After every restart,
check it:

```sh
docker compose logs app | grep -E 'recovery file'
```

**List them** (project, file, age, recovery path), one line:

```sh
docker compose exec app sh -c 'cd /app/apps/server/data/recovery 2>/dev/null && for f in */*.typ; do [ -e "$f" ] || continue; p=${f%%/*}; s=${f#*/}; s=${s%.typ}; ms=${s##*.}; st=${s%.*}; case $st in %h*) path=$(cat "$p/$st.$ms.path");; *) path=$(printf %s "$st" | sed "s|%2F|/|g; s|%25|%|g");; esac; echo "$p	$path	$(( ($(date +%s) - ms / 1000) / 3600 )) h old	recovery/$f"; done'
```

(`docker compose exec app` assumes the Rust container is the compose service `app`; use its name. The
project's name and owner's email, with `sqlite3` on the host against a copy of the volume's `db.sqlite`:
`sqlite3 db.sqlite "select p.name, u.email from projects p join users u on u.id = p.owner_id where p.id = '<projectId>'"`;
the project opens at `<BASE_URL>/p/<projectId>`.)

**Restore one.** First compare it with the live file (the edits it holds are newer than the last
save, but a later edit in the app may have superseded them): open the project and the file, and read
the recovery file with `docker compose exec app cat '/app/apps/server/data/recovery/<projectId>/<name>.typ'`.
Then either:
- **paste** its text into the open file in the editor (an ordinary edit: saved, in History, safe while
  others edit), or
- **copy it over the live file**, when nobody has the file open (an open document's next save wins over
  a direct write, D-058.3), in one line, with the path from the list above (for a hashed name, the
  path is in its `.path` sidecar):

```sh
docker compose exec app sh -c 'd=/app/apps/server/data; cp "$d/recovery/<projectId>/<name>.<ms>.typ" "$d/projects/<projectId>/<path>"'
```

  (or `PUT /api/projects/<projectId>/files/<path>` with the text as `{"content": …}`, again with the
  file closed). A direct copy makes no History entry.

**Then delete it**, or the startup log repeats it until it expires:

```sh
docker compose exec app sh -c 'rm -f /app/apps/server/data/recovery/<projectId>/<name>.<ms>.typ /app/apps/server/data/recovery/<projectId>/<name>.<ms>.path'
```

Recovery files older than 30 days are deleted by the startup scan (one WARN line each), and a
project's recovery folder is deleted with the project (DELETE, guest cleanup, claim; not by a GitHub
pull) (D-085).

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

- The WebSocket's intentional differences from Node v2 (protections, live text, delete-drops-doc,
  one document per canonical path, the SIGTERM flush and recovery files, link revocation, presence
  checks): `rust-server/docs/ws-port.md` §5.

Performance of the collaboration core, yrs against Yjs (speed, memory and attack frames, with how to re-run it): `rust-server/docs/yrs-vs-yjs.md`.
