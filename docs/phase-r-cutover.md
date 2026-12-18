# Phase R cut-over checklist (Node → Rust)

Each step below is the owner's call, asked first. Production has run the Rust server since 2026-12-18, and step 7
is done: the Node server was retired (D-229). Steps 5 and 6 are kept as history; a rollback now goes to a previous
Rust image tag, never to Node.

## 0. Before any step: the gate

- [x] **WebSocket ported** (wave B, WS-14 acceptance). The Rust server speaks the current client
      protocol (v2) on `/ws/yjs/...`, with its own protections: cost bounds, budgets, size and memory
      ceilings, back-pressure, and a killable apply process. `tests/parity/test/ws/` passes against
      Node and Rust (the Rust-only files skip on Node). How it works, its intentional differences
      from Node, the test map, the acceptance numbers and the known gaps:
      [`rust-server/docs/ws-port.md`](../rust-server/docs/ws-port.md). The limits and their
      calibration: [`rust-server/docs/ws-limits.md`](../rust-server/docs/ws-limits.md). Decisions
      D-048 to D-124 (rounds 3 and 4, D-092 onward, added: own transport, socket and document caps,
      reader gate, atomic writes, trusted proxies; indexed in ws-port.md §9).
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
- **Before switching:** read RSS on the host after a spike (D-123): open and close a set of large
  documents, wait for them to unload and 15 s, and compare RSS with the idle reading. The row for it
  (`resources-rss.test.ts`) is Linux-only, so the final release run (macOS) skipped it: its result
  comes from the VPS rehearsal. See "Operator environment" below for `MALLOC_ARENA_MAX`.
- **Before switching:** re-measure the WebSocket limits on the VPS (`rust-server/docs/ws-limits.md`,
  "Re-measure on the Linux VPS before cut-over"), and check the memory budget against the VPS's RSS
  per document (the M1's relief row ran over budget × 1.6: ws-port.md §7).

## 4. Switch

- [ ] **Never two servers on one volume.** Step 2's Rust instance runs on a copy. At the switch,
      Node stops before Rust starts on the real volume, so no document is live in both (D-058.6).
- [ ] **Size the collaboration limits for the VPS** (section "Collaboration limits" below). On the
      shared 4-core VPS, set at least `YJS_PROCESS_BUDGET_CORES=2` and check `YJS_MEMORY_BUDGET_MB`
      against the host's free memory. Everything else can stay at its default, except what "Operator
      environment" below lists (`TRUSTED_PROXIES`, `MALLOC_ARENA_MAX=2`).
- [ ] Stop the Node container (Node has no SIGTERM flush: up to 5 s of socket edits are not on disk,
      and open tabs restore them on reconnect), run the Rust container
      on the real volume (the same mount path, `/app/apps/server/data`), and point Caddy at it.
- [ ] Recheck the health endpoint, templates, thumbnails, the socket and rate limits.
- [ ] Post-cut-over checks (the same day; nothing here is automatic):
  - a browser check of the live site (sign in, open a project, edit, save, reload, compile);
  - **two-tab live edit**: open one file in two tabs (two accounts, or a share link in a private
    window), type in each, and see the text arrive in the other and the "saved" state settle;
  - **rate limits per client**: from two different networks, check that one client's 429 does not
    block the other (this fails if `TRUSTED_PROXIES` is wrong, see below);
  - **RSS after a spike** (D-123): note the container's RSS at idle, open and close a few large
    documents, and read it again 30 s after the last tab closes (`docker stats`, or `ps` on the
    host). It should fall back toward the idle value; if it stays high, `MALLOC_ARENA_MAX=2` is
    probably not set (check `docker compose exec app env`);
  - `docker compose logs app | grep -E 'recovery file'` is empty (or its entries are understood).

## 5. Keep Node for one release (history: ended by step 7)

- [ ] Leave the Node image and its compose entry in place (stopped) as the way back. The data is
      compatible both ways: the cross-server parity test proves that Node reads what Rust writes and
      the reverse (users, hashes, sessions, projects, files, share links, history).

## 6. Rollback (history: superseded by step 7)

Since step 7 a rollback means redeploying a previous Rust image tag on the same volume (the data path
`/app/apps/server/data` is unchanged). The Node steps below no longer apply.

- [ ] Stop the Rust container, start the Node container on the same volume, and point Caddy back. No
      data conversion is needed: the schema is unchanged (checked in the VPS rehearsal), and the
      cross-server parity test covers the rest. Two Rust-only directories sit in the data directory
      and are harmless to Node: `.write-tmp/` (not a project: Node lists projects from the database,
      and neither server treats a dot directory as one) and `recovery/` (Node ignores it; step 6's
      next bullet says what to do with what is in it).
- [ ] **Before rolling back, read the recovery folder** (below): a recovery file holds edits that
      Node will never see. Restore them first (or copy the folder aside), then switch. Node also has
      no cost refusals, so see "Known limits" for the one edge case whose behaviour changes.

## 7. After one release: retire Node (done, D-229)

- [x] Delete `apps/server` and the Node image (the root `Dockerfile` and `docker-entrypoint.sh`); Compose builds
      `rust-server/Dockerfile`. CI's Node steps, the Node image job and the Node half of the parity job are gone; the
      parity suite stays as Rust's regression tests (`PARITY_TARGET=node` now fails with "the Node server was
      retired"). The data path and volume are unchanged. Rollback is to a previous image tag, no longer to Node.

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

## Operator environment (rounds 3 and 4)

Set or check these on the VPS. The full table of every variable, its default and its trade-off is
[`rust-server/docs/ws-limits.md`](../rust-server/docs/ws-limits.md); it is the reference, and this
section lists only what the cut-over must decide. Note that `docker-compose.yml` passes only the
variables it names: add each one below to the compose `environment:` list or the container will not
see it.

| Variable | Set it to | Why |
|---|---|---|
| `TRUSTED_PROXIES` | the Docker bridge gateway, e.g. `172.18.0.1` (default `127.0.0.1,::1`; a comma list of IPs and CIDRs; a bad entry stops the server at start-up) | The server believes `X-Real-IP` only when the TCP peer is in this list (D-121.5); otherwise the client IP is the peer address. The compose file publishes the port on `127.0.0.1`, so Caddy's connection reaches the container through Docker's proxy and the container sees the **Docker bridge gateway** (production measured `172.18.0.1`), not loopback; the default therefore does not fit. **Set `TRUSTED_PROXIES` to that gateway address.** Find it with `docker network inspect <network> --format '{{(index .IPAM.Config 0).Gateway}}'`. **Keep the port published on `127.0.0.1` only**: trusting the gateway means anyone who can reach the published port could forge `X-Real-IP`. Optionally pin the compose network's subnet so the gateway stays stable (an operator choice; it recreates the network; `docker-compose.yml` is not changed here). If the gateway is wrong or unset, every client shares Caddy's IP: one visitor's rate limit, reader connect bucket and socket cap (256 per IP) then apply to everyone. Check it after the switch (the "rate limits per client" step above) |
| `YJS_PROCESS_BUDGET_CORES` | `2` on the shared 4-core VPS (D-070) | see the table above |
| `YJS_MEMORY_BUDGET_MB` | measure first | The ledger counts each live document's estimate twice (document and mirror, D-092), plus sockets (48 KiB each), documents (64 KiB each), partial frames and cached sync. Read RSS on Linux with a large document loaded and leave headroom: the M1's numbers (ws-port.md §7) were taken on macOS and with the earlier allocator, and the final release run (macOS, system allocator, 2026-12-18) measured the D-092 memory row at RSS 73.7 MiB at the refusal for a 45 MiB budget (limit 84.2 MiB) and 32 in-flight ~7 MB frames at a 123.5 MB peak from 12.3 MB idle; the Linux figure still comes from the VPS rehearsal. Do not raise it past what the host's free memory allows |
| `YJS_APPLY_WORKERS` | leave at auto (min(2, cores − 1), so 2 on 4 cores) unless RSS says otherwise | each apply process costs idle RSS plus the mirrors it holds; a LARGE and a quarantine process come on demand on top of the count |
| `MALLOC_ARENA_MAX` | `2` (D-123) | glibc keeps freed memory per thread arena and keeps it after a spike. Limiting arenas to 2 reduces that; the server also calls `malloc_trim(0)` on Linux every 10 s when the memory ledger has fallen at least 64 MiB below its peak since the last trim (no per-frame calls). The allocator is the system one: mimalloc was tried and reverted (D-123). Verify with the RSS-after-spike check above |
| `YJS_LARGE_FRAME_MS` | default 25 | the predicted apply time (ms at 1×) above which a frame and its document move to a LARGE apply process, so cheap frames on other documents never queue behind it (D-093.2). Lower it only if honest tabs wait behind big edits |
| `YJS_READER_IP_BURST`, `YJS_READER_IP_REFILL_PER_S`, `YJS_READER_POOL_PCT` | defaults 120, 3, 25 | the reader gate (D-094, D-115, D-118): each client IP may open 120 reader connections in a burst and 3 a second after that; reader connects and syncs are charged to a pool of 25 % of the process bucket, and new reader connects are refused (1013) only when that pool is empty or the IP's bucket is. Writers are never refused by the reader gate, and open readers are not closed by it. Raise the IP values if a large group sits behind one NAT |
| `ACCOUNT_QUOTA_MB` | default 1024 (0 = off) | disk one account may use, history included (D-440, D-443.1). Lower it on a small disk; raise it for heavy users. |
| `MIN_FREE_DISK_MB` | default 256 (0 = off) | free space on the `DATA_DIR` filesystem that growing writes must leave (D-440). Set it above what the VPS needs for the database and logs. The same guard refuses growth while fewer than 20,000 inodes are free (a constant; off when this is 0). WebSocket saves are not refused by it (D-444.7). |
| `HISTORY_PROJECT_MAX_MB` | default 64 (0 = no pruning) | edit-history budget per project; the oldest entries are pruned when it is exceeded (D-443.2). |
| `HISTORY_GUEST_PROJECT_MAX_MB` | default 5 (0 = no pruning) | the same for guest-owned projects (D-443.2). |
| `ACCOUNT_MAX_PROJECTS` | default 200 (0 = off) | projects a registered account may own, templates not counted (D-443.4). |
| `QUOTA_LAND_WITHIN_MS` | default 30000 (min 100) | ms a passed growing write counts as pending in the account quota (D-446.9). |
| `RECOVERY_OWNER_MAX_MB` | default 64 (0 = no cap) | MiB of recovery files (`DATA_DIR/recovery`) one account may keep; a final save refused by the quota or failed to write is admitted against it and the free-disk guard first (D-448). |

What users see when a write is refused: an HTTP write over the account quota answers 413 `quota_exceeded` with the message "Storage limit reached: your documents and their edit history can use up to <N> MB. Delete documents you no longer need to free space." (D-444.10); a
write refused by the free-disk guard answers 507 `disk_full`; creating, copying or importing past the project
limit answers 403 `project_limit`; a WebSocket save over the quota closes the document's sockets 1009 with
"Storage limit reached. Delete files or documents to free space.". File PUT and POST, project creation,
template copy, GitHub import and pull and WebSocket saves check; upload, duplicate and zip import (the files
session's PRs) call the same checks once Stage E has landed (D-443.5).

Other round-3 and round-4 numbers (partial-frame budgets, the 120 s unfinished-message lifetime, the
socket and document caps, the presence interval, the share-link mint limits) are listed in
ws-limits.md and ws-port.md §3. At this commit most of them are fixed constants, not environment
variables; ws-limits.md says which ones are tunable.

## Known limits and residuals (read before switching)

- **Partial-budget eviction can still hit an honest whole-state frame (D-208 residual).** When the process partial budget is full (about 16 attacking IPs or IPv6 addresses), a new draw evicts a holder at least 2 s old: stalled ones first (by IP share, then lowest progress rate, D-130; IPv6 keyed by /56, D-134), then among steadily progressing holders (at least 32 KiB/s over 2 s) the slowest recent rate first (D-208). An honest upload is evicted only if every attacking IP trickles faster than it does, which costs the attacker (IPs x the honest rate) of bandwidth; the client reconnects and resends.
- **A single offline merge of tens of thousands of fragments can be refused.** The web client sends
  its whole document state per change (see (c) below). A tab that was offline for a long time and
  comes back with a very large local change can send one frame the cost bounds refuse, which resets
  the document (1013 "Document reset; reconnect"). The web client (W-1, D-120) handles this: when a
  1013 close arrives while the connection has an unacknowledged local send of at least 256 KiB, it
  counts as a cost refusal, and after **3 consecutive** ones the client stops reconnecting and shows
  the "Download your version" notice with the tab's text and "This change was too large to merge
  live. Download your version to keep it, then reload to see the shared document." HTTP autosave
  stays **off** in that state (a whole-file save could overwrite collaborators' newer edits). Other
  1013 closes keep the usual backoff. **Gap:** a tab that is detached (offline, not connected) at the
  third refusal is not offered the text. **Behaviour change:** production today runs Node without
  Phase C, which has no cost refusal: such a merge is applied there, slowly. On Rust it is refused,
  so this edge case changes. Tell users to download and reload.
- **Behind one IP, concurrent unfinished uploads share `YJS_PARTIAL_IP_BYTES` (16 MiB)** (D-121.2c,
  D-125): two or three users of one NAT sending multi-MB whole-state frames at the same moment wait
  or are evicted (they reconnect). Raise `YJS_PARTIAL_IP_BYTES` for large NATs.
- **A writer that alternates edits and non-reading connects can pin memory for up to one stall
  window** (30 s of no 16 KiB progress, D-109, D-102): the shared sync message stays held while its
  socket is pending. The ledger counts it, so relief and growth refusal see it.
- **The web client now sends incremental updates (protocol v3, D-211, D-212)**: a keystroke is tens of bytes, not
  the whole document. v2 stays accepted for one release, so tabs opened before the deploy keep working until they
  reload; removing v2 is the owner's call. A rollback to Node closed v3 with 1008 OUT_OF_DATE
  (D-213); Node was retired in step 7 (D-229), so a rollback is now to a previous Rust image tag.
- **Control frames count toward the stall rule** (D-121.2): a socket that sends a ping every few
  seconds while a message is unfinished can keep that fragment alive, but never past the **120 s**
  lifetime of an unfinished message, after which the connection is dropped. When partial-frame
  budgets are full, the holder with the most bytes (whose unfinished message is at least 2 s old) is
  evicted first.
- **A downgraded writer** (a share link changed from write to read) with more than 256 KiB unsent
  can be closed 1009 when its client sends its reconnect diff (D-109). A small web fix is
  later.
- **Share links:** an expired or used-up link is checked at connect only; there is still no
  collaborator-removal route. Minting is limited to 60 an hour and 500 a day per account (429), and
  100 active links per account (D-107, D-116).
- Measured numbers for round 4 (latency with and without attack, attack-row timings, RSS after a
  spike, partial-frame RSS) come from the single final release run (macOS M1, release build, 2026-12-18;
  rust-server/docs/ws-port.md §10 has every row). Latency rows ran under the 4× VPS emulation, measured at
  3.64× (one thread) and 3.73× (four threads); other rows at the machine's own speed; RSS is macOS's allocator.
  - **Known limit, accepted (D-128): sustained-attack latency.** At a 4× emulated slowdown (macOS) under a
    sustained multi-identity attack, honest typists stay connected (no 1013, D-119). Round 4 (v2 typists) had
    p99 587 ms (cores 2) and 977 ms (cores 4). Stage D (protocol v3 typists, fair actor mailbox and apply slots, a
    small-frame lane, D-217 to D-219; ws-port.md §11) re-measured both bound rows in one release run, under a
    harsher emulation (5.39× at four threads): **cores 2 met, p99 144.0 ms; cores 4 not met, p99 442.3 ms**, p50
    28-30 ms, the first budget refusal at 4.5-4.6 s at both, and no honest tab closed. The same-document flood
    bound row (a flooder on the typist's own document) also missed: p99 636.3 ms (1,722 ms without D-217/D-219).
    So the 400 ms target is still not met and the limit stays (D-128 amendment). Left after Stage D: lag shedding
    (D-220, off by default; at 25 ms it moved the first refusal to 1.3 s and gave p99 434 ms at cores 4), and a
    re-measurement on the real 2-core VPS before turning it on or choosing `YJS_PROCESS_BUDGET_CORES`.
  - **Watch item (Stage D run):** whole-state v2 typing on a V2_MAX document at 1× (I12a) had p99 426.6 ms
    against 82.7 ms in round 4 (no p99 bound; the tab was never closed). Only v2 tabs send whole-state frames, and
    they go away when v2 is removed.
  - Met under D-128's bounds: H1 partial frames (fragments + pings) RSS growth 80-100 MB against the 128 MB
    bound (live heap +27-30 MiB within the budgets; the rest is macOS allocator retention after the eviction
    burst).
  - Met under D-128's bounds: 32 ~7 MB frames in flight, all 32 saved, peak RSS 2,010 MB against idle +
    budget × 1.6 = 2,473 MB (D-092's approved bound). Re-measure bytes_per_struct with allocator slack on
    Linux after cut-over.
  - Met: all 29 attack rows, the D-092 memory row (73.7 MiB at the refusal, limit 84.2), the in-flight
    memory row (peak 101.3 MiB), the honest heavy bursts at 4×, 100 stalling 8 MiB frames, the write-stall
    and 1,000-idle-socket RSS rows, and the Rust release tests (1M no-op frames +11.1 MiB, admit at 50k
    identities ≤ 3 µs).
  - RSS after a spike is Linux-only: from the VPS rehearsal.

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

### Follow-ups recorded in wave B, and where they ended

- **M6 (live-file write not atomic): fixed in round 4 (D-108.4).** Every live-file write (the
  collaboration save and every HTTP write) goes to a temp file in `DATA_DIR/.write-tmp/` on the same
  filesystem, copies the old file's mode, is fsynced, renamed over the file, and the directory is
  fsynced. A crash leaves the old file or the new one, never half of one.
- **M8 (no per-identity cap): fixed in round 4 (D-104, D-116, D-121).** There are now caps on sockets
  per IP, account and (for link identities) project, and on live documents per key, with a fair share
  and headroom. See ws-port.md §3 and ws-limits.md for the numbers.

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

**`.write-tmp/` is not a recovery folder.** `DATA_DIR/.write-tmp/` holds the temp files of in-flight
atomic writes (D-108.4). The server empties it at every start-up, and neither Rust nor Node treats it as
a project. Do not look in it for edits, and do not back it up; if it holds files after a crash they
are the half-written copies, and the live files are intact.

**How the owner learns one exists.** The editor shows the project's owner and its account collaborators
a notice for a recovery file of the open file, with a download button and a discard button (discard
deletes the file and its sidecar). Share links and read-only viewers see nothing. The operator can
also read the server log. The shutdown writes one WARN
line per file ("Yjs: shutdown could not take the guard of project … unsaved edits of "…" written to
recovery file …"), and every start logs one WARN line per recovery file still there ("Yjs: recovery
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

- A shared project (`GET /api/shared/{token}/project`) blanks `ownerId` and the three GitHub fields to null (D-430).
- `CORS_ORIGIN` is normalised once at start: a trailing slash, upper case or a default port no longer breaks the match (D-431).
- A file write with non-string content (`PUT` and `POST` file routes) answers 400 `Content must be a string`, not Node's 500 (D-432).
- Template seeding stats `TEMPLATES_DIR` (symlinks and bind mounts work), lets each entry fail alone and requires months 01-12 (D-433).
- Guest storage caps on HTTP file writes key on the project's owner being a guest, not on the requester (D-434).
- Re-linking a project to another repository or branch resets its sync sha, and GitHub push, pull and pull preview share a per-user limiter, 20 a minute and 300 an hour, answering 429 (D-437).

- The WebSocket's intentional differences from Node v2 (protections, live text, delete-drops-doc,
  one document per canonical path, the SIGTERM flush and recovery files, link revocation, presence
  checks): `rust-server/docs/ws-port.md` §5.

Performance of the collaboration core, yrs against Yjs (speed, memory and attack frames, with how to re-run it): `rust-server/docs/yrs-vs-yjs.md`.
