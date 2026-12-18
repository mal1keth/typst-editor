// D-104 (R4-T1b): socket caps. Rust-only (Node has no socket caps). At most 256 sockets per client IP
// (X-Real-IP), 64 per account (shared link identities exempt) and 1,000 per project, each refused with 1013
// and its reason; every socket is charged 48 KiB in the ledger (D-102). The project cap is unit-tested only.

import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { authCookie } from "../../src/auth.js";
import { createProject, createShareLink, createUser, openDb, type Db } from "../../src/db.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";

const FILE = "main.typ";
const MIB = 1024 * 1024;
const IP_REASON = "Too many connections from your network; try again later";
const IDENTITY_REASON = "Too many connections for this account; close some tabs";

interface Conn {
  ws: WebSocket;
  /** Resolves with the first `sync` message, or null if the socket closed first. */
  opened: Promise<boolean>;
  closed: Promise<{ code: number; reason: string }>;
}

/** A /ws/yjs socket from `ip` (X-Real-IP, D-022), by cookie or share link token. */
function open(server: TestServer, projectId: string, ip: string, auth: { cookie?: string; token?: string }): Conn {
  const share = auth.token ? `&shareToken=${encodeURIComponent(auth.token)}` : "";
  const ws = new WebSocket(`${server.wsBase}/ws/yjs/${projectId}/${FILE}?v=2${share}`, {
    headers: { "X-Real-IP": ip, ...(auth.cookie ? { Cookie: auth.cookie } : {}) },
  });
  ws.on("error", () => {});
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  const opened = new Promise<boolean>((resolve) => {
    ws.on("message", (data) => {
      if ((JSON.parse(String(data)) as { type?: string }).type === "sync") resolve(true);
    });
    ws.on("close", () => resolve(false));
  });
  return { ws, opened, closed };
}

describe.skipIf(TARGET === "node")("D-104: socket caps", () => {
  let server: TestServer;
  let db: Db;
  let ownerId: string;
  let cookie: string;
  const sockets: WebSocket[] = [];

  const track = (c: Conn): Conn => {
    sockets.push(c.ws);
    return c;
  };

  beforeAll(async () => {
    server = await startServer({ realBudgets: true /* D-224: this file tests budgets. */, env: { YJS_SAVE_DEBOUNCE_MS: "60000", YJS_GC_MS: "60000" } });
    db = openDb(server);
    ownerId = createUser(db, "Owner");
    cookie = await authCookie(ownerId);
  });

  afterAll(async () => {
    for (const s of sockets) s.terminate();
    db?.close();
    await server?.stop();
    await stopAll();
  });

  it("refuses the 257th socket from one IP with 1013, and admits a 257th from another IP", async () => {
    const projectId = createProject(server, db, ownerId, { [FILE]: "x" });
    const token = createShareLink(db, projectId, ownerId, { permission: "write" });
    const ip = "203.0.113.1";
    const first = Array.from({ length: 256 }, () => track(open(server, projectId, ip, { token })));
    expect(await Promise.all(first.map((c) => c.opened))).not.toContain(false);
    const refused = track(open(server, projectId, ip, { token }));
    expect(await refused.closed).toEqual({ code: 1013, reason: IP_REASON });
    const other = track(open(server, projectId, "203.0.113.2", { token }));
    expect(await other.opened).toBe(true);
  }, 120_000);

  it("refuses the 65th socket of one account with 1013", async () => {
    const projectId = createProject(server, db, ownerId, { [FILE]: "x" });
    const conns = Array.from({ length: 64 }, (_, i) => track(open(server, projectId, `198.51.100.${i + 1}`, { cookie })));
    expect(await Promise.all(conns.map((c) => c.opened))).not.toContain(false);
    const refused = track(open(server, projectId, "198.51.100.200", { cookie }));
    expect(await refused.closed).toEqual({ code: 1013, reason: IDENTITY_REASON });
  }, 120_000);

  it("admits 70 sockets of one read link from distinct IPs", async () => {
    const projectId = createProject(server, db, ownerId, { [FILE]: "x" });
    const token = createShareLink(db, projectId, ownerId, { permission: "read" });
    const conns = Array.from({ length: 70 }, (_, i) => track(open(server, projectId, `192.0.2.${i + 1}`, { token })));
    expect(await Promise.all(conns.map((c) => c.opened))).not.toContain(false);
  }, 120_000);
});

/** The server's resident set in bytes (`ps`; the listener's pid from `lsof`). */
function rssBytes(server: TestServer): number {
  const pid = execFileSync("lsof", ["-t", "-sTCP:LISTEN", `-iTCP:${server.port}`]).toString().trim().split("\n")[0];
  return Number(execFileSync("ps", ["-o", "rss=", "-p", pid]).toString().trim()) * 1024;
}

// FINAL RUN ONLY (D-110.5, D-112): a release-build HEAVY_EXCLUSIVE row, run once on the final tip, never by
// a leaf: `HEAVY_EXCLUSIVE=1 bash .swarm/heavy.sh` with
// RUST_SERVER_BIN=rust-server/target/release/typst-editor-server PARITY_FINAL_RUN=1.
describe.skipIf(TARGET === "node" || process.env.PARITY_FINAL_RUN !== "1")(
  "D-104 (final run, release): 1,000 idle sockets",
  () => {
    let server: TestServer;
    let db: Db;
    let ownerId: string;
    const sockets: WebSocket[] = [];

    beforeAll(async () => {
      server = await startServer({ realBudgets: true /* D-224: this file tests budgets. */, env: { YJS_SAVE_DEBOUNCE_MS: "60000", YJS_GC_MS: "60000" } });
      db = openDb(server);
      ownerId = createUser(db, "Owner");
    });

    afterAll(async () => {
      for (const s of sockets) s.terminate();
      db?.close();
      await server?.stop();
      await stopAll();
    });

    it("1,000 idle read-link sockets with distinct X-Real-IP grow RSS by at most 64 MB", async () => {
      const projectId = createProject(server, db, ownerId, { [FILE]: "x" });
      const token = createShareLink(db, projectId, ownerId, { permission: "read" });
      const warm = open(server, projectId, "10.9.0.1", { token });
      sockets.push(warm.ws);
      await warm.opened;
      const base = rssBytes(server);
      const conns = Array.from({ length: 999 }, (_, i) =>
        open(server, projectId, `10.${10 + (i >> 8)}.${i & 255}.1`, { token }),
      );
      for (const c of conns) sockets.push(c.ws);
      expect(await Promise.all(conns.map((c) => c.opened))).not.toContain(false);
      expect(rssBytes(server) - base).toBeLessThanOrEqual(64 * MIB);
    }, 300_000);
  },
);
