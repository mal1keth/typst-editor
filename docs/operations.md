# Running the server

For whoever runs the production server. The limits an operator can set, with their defaults and what raising or lowering them
does, are in [`rust-server/docs/ws-limits.md`](../rust-server/docs/ws-limits.md#every-operator-facing-environment-variable-l0).
**`docker-compose.yml` passes on only the variables it names.** Add any other to its `environment:` list first, or the
container won't see it. How the collaboration server protects itself is in
[`rust-server/docs/ws-port.md`](../rust-server/docs/ws-port.md). D-numbers are in
[`phase-r-decisions.md`](phase-r-decisions.md).

## Rules

- **Never run two servers on one data volume** (D-058.6): both would hold the same documents and overwrite each other.
- **Before a deploy, tag the running image** (`docker tag <image> <name>:previous`). Compose builds without a tag, and a
  rollback is that image on the same volume. That only works while the older version can read the newer database: a
  migration it can't read must be named in its pull request, so check that first. The data path stays `/app/apps/server/data`.
- **For a consistent backup** of `db.sqlite`, run `sqlite3 db.sqlite ".backup ..."` on the live file. Copy `projects/`,
  `thumbnails/`, `pdf/` (the PDFs behind public links), `recovery/` and `.env` (its `JWT_SECRET` keeps people signed in) with it; leave out `.write-tmp/`, `live/` and `live-aside/`.

## Settings to choose for the machine

- **`TRUSTED_PROXIES`: the Docker bridge gateway** (production: `172.18.0.1`), not loopback, because Caddy's connection
  arrives through Docker's proxy. If it is wrong, every visitor shares one IP, and so one rate limit. To check it: from
  two networks, one client's 429 must not block the other. Find the address with
  `docker network inspect <network> --format '{{(index .IPAM.Config 0).Gateway}}'`; it can change when the network is
  made again. Keep the port published on `127.0.0.1` only, or anyone who
  reaches it can forge `X-Real-IP` (D-121.5).
- **`YJS_PROCESS_BUDGET_CORES=2`** on the shared 4-core VPS (D-070): the machine runs other services, and a lower value
  sheds attackers sooner.
- **`YJS_MEMORY_BUDGET_MB`**: the default 1536 holds two documents at the hard limit plus eight at the largest size a v2
  tab can send. Real memory runs above the estimate, so leave room.
- **`MALLOC_ARENA_MAX=2`** (D-123, the compose default). To check it: memory should fall back towards idle about 30 s
  after a few large documents are closed.
- **The strict posture** (D-069), for use under attack: `YJS_APPLY_DEADLINE_MS=250` and `YJS_V2_CHARGE=full`. The largest
  honest change is then killed on a machine about 7 times slower than an M1, and long typing sessions in very large
  documents are throttled for v2 tabs.
- **`YJS_READER_IP_BURST`, `YJS_READER_IP_REFILL_PER_S`, `YJS_PARTIAL_IP_BYTES`**: raise them if a large group sits behind
  one address.

## What users see when a write is refused

| Refusal | Answer |
|---|---|
| Account quota, HTTP | 413 `quota_exceeded`, "Storage limit reached: your documents and their edit history can use up to N MB. …" (D-444.10) |
| Account quota, live save | the document's sockets close 1009, "Storage limit reached. Delete documents to free space." |
| Too little free disk | 507 `disk_full`; live saves are not refused by it (D-444.7) |
| Too many projects | 403 `project_limit` |

## Known limits

- **A large change made offline can be refused.** The cost bounds refuse one merge of tens of thousands of fragments.
  After 3 refusals in a row the web client stops and offers the tab's text for download; autosave stays off, because a
  whole-file save could overwrite others' newer text (D-120).
- **Holders of one share link share its cooldown** (D-086, the owner's choice): one misbehaving holder locks the others
  out for 5 minutes. Counting per session instead would allow unlimited resets.
- **A socket on an expired link or sign-in closes within 15 s** (`ACCESS_SWEEP_MS`, D-405), not at once. Revoking a link
  closes its sockets at once (D-079, D-088).
- **Uploads behind one IP share 16 MiB of unfinished frames** (D-121.2c); more wait or are evicted, then reconnect. An
  attacker whose every IP trickles faster than an honest upload can still evict that upload (D-208), and pays for it in
  bandwidth.
- **A writer that alternates edits and sockets it never reads** can hold memory for one stall window, 30 s (D-109). The
  ledger counts it.
- **Latency under a sustained attack** passes its target at `YJS_PROCESS_BUDGET_CORES=2` and misses it by a little at 4,
  on a slowed-down laptop (D-128, `ws-port.md` §5). It has not been measured on the VPS. That run comes before turning on
  `YJS_SHED_LAG_MS`.

## The documents' live states

`DATA_DIR/live/<projectId>/<path>` keeps what open tabs need to go on after a restart (D-512). It can stay when an older text or an
older image is put back: a text that is not the state's own wins. With the server stopped, any of it can be deleted; open tabs then restore
their text as they did before D-512. The error "Yjs: the server died while settling" at a start names a project and a file whose state killed the
start before. It is now in `live-aside/`, with the changes of its last seconds, for 30 days; the text on disk is in use.

## Recovery files (operator)

**What writes them.** At shutdown (SIGTERM, for example `docker compose stop`), each dirty document
is saved under its project's guard. If the guard is held, by a GitHub pull that is rewriting the
project folder or by a hung sync, the save waits at most 1 s (D-076 amended, D-084: also for saves that
were already waiting when the shutdown began, and for GC, reset and compaction saves). Then, instead of
writing the live file, it writes the unsaved text to a recovery file outside the project tree,
atomically (temp file, fsync, rename; the directories are fsynced too). The live file is not touched.
The same happens when a document's last save, at shutdown or when it unloads, is refused by the quota or fails
(D-447). Those files are limited to `RECOVERY_OWNER_MAX_MB` (64) per account; past that, or with too little free disk,
the log has an ERROR "no recovery file written" and the edits since the last save are lost (D-448).

**Where.** `DATA_DIR/recovery/<projectId>/`, which in the image is
`/app/apps/server/data/recovery/<projectId>/` (the `app-data` volume):
- `<encoded path>.<unix ms>.typ`: the text. The encoded path is the file's canonical path with `%`
  written as `%25` and `/` as `%2F` (so `chapters/intro.typ` → `chapters%2Fintro.typ`).
- When the encoded path is over 150 bytes: `%h<32 hex digits>.<unix ms>.typ`, with the full path in
  the sidecar `%h<same hex>.<same ms>.path` (D-085).
- A `.tmp` file is a recovery file whose write was cut off; it may still hold the only copy of the
  edits.

**`.write-tmp/` is not a recovery folder.** `DATA_DIR/.write-tmp/` holds the temp files of in-flight
atomic writes (D-108.4). The server empties it at every start-up, and never treats it as
a project. Do not look in it for edits, and do not back it up; if it holds files after a crash they
are the half-written copies, and the live files are intact.

**How the owner learns one exists.** The editor shows the project's owner and its account collaborators
a notice for a recovery file of the open file, with a download button and a discard button (discard
deletes the file and its sidecar). Share links and read-only viewers see nothing. The operator can
also read the server log. Writing one logs a WARN
("Yjs: final save …: wrote the text of "…" in project … to a recovery file at …"), and every start logs one WARN line per recovery file still there ("Yjs: recovery
file for "…" in project … at … (… s old): unsaved edits from a shutdown") and per `.tmp` leftover
("Yjs: incomplete recovery file … may hold the only copy of unsaved edits"). After every restart, check the
log:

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

**A recovery file is kept even when the live file was written too.** If the project's guard frees
while the shutdown drains, the final save writes the live file as well (D-099), and the recovery file
stays, with a WARN ("the guard of project … freed during the shutdown; … was written to the live file
too (its recovery file stays)"). **Warning: restoring a stale recovery file can overwrite newer text.**
The file may be older than the live file (the live file had those edits, then more edits came after the
restart). Always read the recovery file and the live file side by side, and check the file's age against
the project's History, before restoring.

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

  (or `PUT /api/projects/<projectId>/files/<path>` with the text as `{"content": …}`, which also works while
  the file is open, D-300). A direct copy makes no History entry.

**Then delete it**, or the startup log repeats it until it expires:

```sh
docker compose exec app sh -c 'rm -f /app/apps/server/data/recovery/<projectId>/<name>.<ms>.typ /app/apps/server/data/recovery/<projectId>/<name>.<ms>.path'
```

Recovery files older than 30 days are deleted by the startup scan (one WARN line each), and a
project's recovery folder is deleted with the project (DELETE, guest cleanup, claim; not by a GitHub
pull) (D-085).
