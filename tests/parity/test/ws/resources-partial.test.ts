// D-101 (R4-T2, round 4's F1): partial frames are budgeted and timed. Rust-only (Node buffers
// a partial frame up to `ws`'s 8 MiB with no budget or timeout). A socket's first 64 KiB of
// partial bytes are free; above that it draws 64 KiB steps from a 256 MiB process budget and a
// 64 MiB per-IP budget (paused, not refused, when they're full), and a partial frame that
// gets less than 16 KiB in 30 s is dropped without a close frame (1006 at the client).

import { execFileSync } from "node:child_process";
import type { Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { authCookie } from "../../src/auth.js";
import { createProject, createShareLink, createUser, openDb, type Db } from "../../src/db.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";

const FILE = "main.typ";
const KIB = 1024;
const MIB = 1024 * KIB;
/** D-101's stall window and the slack the row allows. */
const STALL_MS = 30_000;
const SLACK_MS = 5_000;

interface RawConn {
  ws: WebSocket;
  /** Resolves with the first `sync` message (rejects if the socket closes first). */
  sync: Promise<unknown>;
  /** Resolves when the socket closes: its code and when. */
  closed: Promise<{ code: number; at: number }>;
}

/** A /ws/yjs socket from `ip` (X-Real-IP, D-022) with a share link token. */
function rawConnect(server: TestServer, projectId: string, token: string, ip: string): RawConn {
  const url = `${server.wsBase}/ws/yjs/${projectId}/${FILE}?v=2&shareToken=${encodeURIComponent(token)}`;
  const ws = new WebSocket(url, { headers: { "X-Real-IP": ip } });
  ws.on("error", () => {});
  const closed = new Promise<{ code: number; at: number }>((resolve) => {
    ws.on("close", (code) => resolve({ code, at: Date.now() }));
  });
  const sync = new Promise<unknown>((resolve, reject) => {
    ws.on("message", (data) => {
      const msg = JSON.parse(String(data)) as { type?: string };
      if (msg.type === "sync") resolve(msg);
    });
    ws.on("close", (code) => reject(new Error(`closed ${code} before sync`)));
  });
  sync.catch(() => {});
  return { ws, sync, closed };
}

/** All but the last byte of a masked binary frame of `size` bytes, written raw to the socket. */
function sendAllButOneByte(ws: WebSocket, size: number): Promise<void> {
  const header = Buffer.alloc(14);
  header[0] = 0x82; // FIN, binary
  header[1] = 0x80 | 127; // masked, 64-bit length
  header.writeBigUInt64BE(BigInt(size), 2);
  header.writeUInt32BE(0, 10); // a zero mask: the payload goes as is
  const payload = Buffer.alloc(size - 1, 0x79);
  const socket = (ws as unknown as { _socket: Socket })._socket;
  return new Promise((resolve) => {
    socket.write(Buffer.concat([header, payload]), () => resolve());
  });
}

describe.skipIf(TARGET === "node")("D-101: stalled partial frames are dropped", () => {
  let server: TestServer;
  let db: Db;
  let ownerId: string;
  const sockets: WebSocket[] = [];

  beforeAll(async () => {
    server = await startServer({ env: { YJS_SAVE_DEBOUNCE_MS: "60000", YJS_GC_MS: "60000" } });
    db = openDb(server);
    ownerId = createUser(db, "Owner");
    await authCookie(ownerId);
  });

  afterAll(async () => {
    for (const s of sockets) s.terminate();
    db?.close();
    await server?.stop();
    await stopAll();
  });

  it("100 read-link sockets from one IP stalling 250 KiB frames are all dropped within 35 s; an honest reader still syncs", async () => {
    const projectId = createProject(server, db, ownerId, { [FILE]: "x" });
    const token = createShareLink(db, projectId, ownerId, { permission: "read" });
    const IP = "203.0.113.41";
    const conns = Array.from({ length: 100 }, () => rawConnect(server, projectId, token, IP));
    for (const c of conns) sockets.push(c.ws);
    await Promise.all(conns.map((c) => c.sync));
    await Promise.all(conns.map((c) => sendAllButOneByte(c.ws, 250 * KIB)));
    const sent = Date.now();

    // Meanwhile a fresh reader from the same IP connects and syncs.
    const honest = rawConnect(server, projectId, token, IP);
    sockets.push(honest.ws);
    await honest.sync;
    expect(Date.now() - sent).toBeLessThan(STALL_MS);

    const closes = await Promise.all(conns.map((c) => c.closed));
    for (const { code, at } of closes) {
      expect(code).toBe(1006); // dropped, no close frame
      expect(at - sent).toBeLessThanOrEqual(STALL_MS + SLACK_MS);
    }
    expect(honest.ws.readyState).toBe(WebSocket.OPEN);
  }, 60_000);
});

/** The server's resident set in bytes (`ps`; the listener's pid from `lsof`). */
function rssBytes(server: TestServer): number {
  const pid = execFileSync("lsof", ["-t", "-sTCP:LISTEN", `-iTCP:${server.port}`]).toString().trim().split("\n")[0];
  return Number(execFileSync("ps", ["-o", "rss=", "-p", pid]).toString().trim()) * KIB;
}

// FINAL RUN ONLY (D-110.5, D-112): a release-build HEAVY_EXCLUSIVE row, run once on the final
// tip, never by a leaf: `HEAVY_EXCLUSIVE=1 bash .swarm/heavy.sh` with
// RUST_SERVER_BIN=rust-server/target/release/typst-editor-server PARITY_FINAL_RUN=1.
describe.skipIf(TARGET === "node" || process.env.PARITY_FINAL_RUN !== "1")(
  "D-101 (final run, release): stalled 8 MiB writer frames stay within the partial budgets",
  () => {
    let server: TestServer;
    let db: Db;
    let ownerId: string;
    const sockets: WebSocket[] = [];

    beforeAll(async () => {
      server = await startServer({
        env: { YJS_SAVE_DEBOUNCE_MS: "60000", YJS_GC_MS: "60000", YJS_MEMORY_BUDGET_MB: "64" },
      });
      db = openDb(server);
      ownerId = createUser(db, "Owner");
    });

    afterAll(async () => {
      for (const s of sockets) s.terminate();
      db?.close();
      await server?.stop();
      await stopAll();
    });

    it("100 write-link sockets stalling 8 MiB frames grow RSS by at most 256 MiB + 20 MB", async () => {
      const projectId = createProject(server, db, ownerId, { [FILE]: "x" });
      const token = createShareLink(db, projectId, ownerId, { permission: "write" });
      const IP = "203.0.113.42";
      const conns = Array.from({ length: 100 }, () => rawConnect(server, projectId, token, IP));
      for (const c of conns) sockets.push(c.ws);
      await Promise.all(conns.map((c) => c.sync));
      const base = rssBytes(server);
      // The writes back up behind the budgets (TCP backpressure): don't wait for them.
      for (const c of conns) void sendAllButOneByte(c.ws, 8 * MIB);
      const sent = Date.now();

      let peak = base;
      const honest = rawConnect(server, projectId, token, IP);
      sockets.push(honest.ws);
      while (Date.now() - sent < STALL_MS + SLACK_MS) {
        peak = Math.max(peak, rssBytes(server));
        await new Promise((r) => setTimeout(r, 250));
      }
      await honest.sync;
      expect(peak - base).toBeLessThanOrEqual(256 * MIB + 20_000_000);
    }, 120_000);
  },
);
