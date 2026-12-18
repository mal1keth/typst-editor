// D-101 (R4-T2, round 4's F1): partial frames are budgeted and timed. Rust-only (Node buffers
// a partial frame up to `ws`'s 8 MiB with no budget or timeout). A socket's first 64 KiB of
// partial bytes are free; above that it draws 64 KiB steps from a 256 MiB process budget and a
// 64 MiB per-IP budget (paused, not refused, when they're full), and a partial frame that
// gets less than 16 KiB in 30 s is dropped without a close frame (1006 at the client).

import { execFileSync } from "node:child_process";
import type { Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { authCookie } from "../../src/auth.js";
import { createProject, createShareLink, createUser, openDb, type Db } from "../../src/db.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import { connect, syncDoc, updateFrame } from "../../src/ws.js";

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
    server = await startServer({ realBudgets: true /* D-224: this file tests budgets. */, env: { YJS_SAVE_DEBOUNCE_MS: "60000", YJS_GC_MS: "60000" } });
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

/** A masked client frame (a zero mask: the payload goes as is); `first` is FIN + opcode. */
function rawFrame(first: number, payload: Buffer): Buffer {
  const n = payload.length;
  const header =
    n < 126
      ? Buffer.from([first, 0x80 | n])
      : n < 65536
        ? Buffer.from([first, 0x80 | 126, n >> 8, n & 0xff])
        : (() => {
            const h = Buffer.alloc(10);
            h[0] = first;
            h[1] = 0x80 | 127;
            h.writeBigUInt64BE(BigInt(n), 2);
            return h;
          })();
  return Buffer.concat([header, Buffer.alloc(4), payload]);
}

function rawSocket(ws: WebSocket): Socket {
  return (ws as unknown as { _socket: Socket })._socket;
}

/** Writes `n` non-final fragments of `size` bytes, each followed by a ping (the H1 repro's shape). */
async function sendFragmentsWithPings(ws: WebSocket, n: number, size: number): Promise<void> {
  const socket = rawSocket(ws);
  const payload = Buffer.alloc(size, 0x79);
  const ping = rawFrame(0x89, Buffer.from("ping"));
  for (let i = 0; i < n; i++) {
    const fragment = rawFrame(i === 0 ? 0x02 : 0x00, payload); // non-final binary, then continuations
    await new Promise<void>((resolve) => socket.write(Buffer.concat([fragment, ping]), () => resolve()));
  }
}

/** Like `sendAllButOneByte`, but the payload buffer is shared between sockets (many 8 MiB frames). */
function sendAllButOneByteShared(ws: WebSocket, size: number, payload: Buffer): void {
  const header = Buffer.alloc(14);
  header[0] = 0x82;
  header[1] = 0x80 | 127;
  header.writeBigUInt64BE(BigInt(size), 2);
  header.writeUInt32BE(0, 10);
  const socket = rawSocket(ws);
  socket.write(header);
  socket.write(payload.subarray(0, size - 1));
}

/** Resolves with the close, or with `{ code: -1 }` if the socket is still open after `ms`. */
function closedWithin(c: RawConn, ms: number): Promise<{ code: number; at: number }> {
  return Promise.race([
    c.closed,
    new Promise<{ code: number; at: number }>((r) => setTimeout(() => r({ code: -1, at: Infinity }), ms)),
  ]);
}

// D-121 (R6-P): control frames never count as delivery (H1); an unfinished message lives at most
// 120 s, and a draw that can't be satisfied evicts the largest holder at least 2 s old (H2).
describe.skipIf(TARGET === "node")("D-121.1/D-121.2: partial frames under ping and budget attacks", () => {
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

  it("H1: write-link sockets sending fragments with a ping after each, then silent, are all dropped within 35 s", async () => {
    const projectId = createProject(server, db, ownerId, { [FILE]: "x" });
    const token = createShareLink(db, projectId, ownerId, { permission: "write" });
    const IP = "203.0.113.51";
    const conns = Array.from({ length: 20 }, () => rawConnect(server, projectId, token, IP));
    for (const c of conns) sockets.push(c.ws);
    await Promise.all(conns.map((c) => c.sync));
    await Promise.all(conns.map((c) => sendFragmentsWithPings(c.ws, 8, 60 * KIB)));
    const sent = Date.now();
    const closes = await Promise.all(conns.map((c) => closedWithin(c, STALL_MS + SLACK_MS + 2_000)));
    for (const { code, at } of closes) {
      expect(code).toBe(1006); // dropped, no close frame
      expect(at - sent).toBeLessThanOrEqual(STALL_MS + SLACK_MS);
    }
  }, 60_000);

  it("H2: with both budgets over-subscribed by stalled frames, an honest writer on another IP gets two 1.2 MB updates relayed within 10 s", async () => {
    const projectId = createProject(server, db, ownerId, { [FILE]: "x" });
    const token = createShareLink(db, projectId, ownerId, { permission: "write" });
    // 17 IPs x 3 sockets x (8 MiB - 1): more than the 256 MiB process budget and each IP's 16 MiB.
    const payload = Buffer.alloc(8 * MIB, 0x79);
    const attackers = Array.from({ length: 17 * 3 }, (_, i) =>
      rawConnect(server, projectId, token, `203.0.113.${100 + Math.floor(i / 3)}`),
    );
    for (const c of attackers) sockets.push(c.ws);
    await Promise.all(attackers.map((c) => c.sync));

    const cookie = await authCookie(ownerId);
    const writer = connect(server, projectId, FILE, { cookie, realIp: "198.51.100.7" });
    const reader = connect(server, projectId, FILE, { cookie, realIp: "198.51.100.8" });
    sockets.push(writer.ws, reader.ws);
    const doc = syncDoc(await writer.next("sync", { ms: 10_000 }));
    await reader.next("sync", { ms: 10_000 });

    for (const c of attackers) sendAllButOneByteShared(c.ws, 8 * MIB, payload);
    // Let the stalled frames fill the budgets.
    await new Promise((r) => setTimeout(r, 1_000));

    const after = reader.messages.length;
    const start = Date.now();
    for (let seq = 1; seq <= 2; seq++) {
      const before = Y.encodeStateVector(doc);
      doc.getText("content").insert(0, "y".repeat(330_000));
      writer.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before), { seq }));
    }
    const first = await reader.next("update", { after, ms: 10_000 });
    await reader.next("update", { after: reader.messages.indexOf(first) + 1, ms: Math.max(1, 10_000 - (Date.now() - start)) });
    expect(Date.now() - start).toBeLessThanOrEqual(10_000);
  }, 90_000);
});

// D-130.1 (R9-E), Rust only, reduced scale (budgets 3 MiB / 1 MiB, evictable from 500 ms): with
// the process budget full of 1-step stalled frames from attacker IPs (15 sockets each), new
// attacker draws evict from the IP holding the most, not the honest writer's larger, steadily
// arriving frame from an IP with a small share.
describe.skipIf(TARGET === "node")("D-130.1: eviction picks the IP holding the most, then its slowest holder", () => {
  let server: TestServer;
  let db: Db;
  let ownerId: string;
  const sockets: WebSocket[] = [];

  beforeAll(async () => {
    server = await startServer({
 realBudgets: true, // D-224: this file tests budgets.
      env: {
        YJS_SAVE_DEBOUNCE_MS: "60000",
        YJS_GC_MS: "60000",
        YJS_PARTIAL_BUDGET_BYTES: String(3 * MIB),
        YJS_PARTIAL_IP_BYTES: String(MIB),
        YJS_PARTIAL_EVICT_AGE_MS: "500",
      },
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

  it("an honest frame arriving steadily from a small-share IP survives attacker draws that must evict", async () => {
    const projectId = createProject(server, db, ownerId, { [FILE]: "x" });
    const token = createShareLink(db, projectId, ownerId, { permission: "write" });
    // 3 IPs x 15 sockets x 1 step (100 KiB of a 1 MiB frame): 45 of the budget's 48 steps.
    const attackers = Array.from({ length: 45 }, (_, i) =>
      rawConnect(server, projectId, token, `203.0.113.${10 + Math.floor(i / 15)}`),
    );
    // A 4th attacker IP whose draws come once the honest frame is the largest holder.
    const late = Array.from({ length: 4 }, () => rawConnect(server, projectId, token, "203.0.113.20"));
    for (const c of [...attackers, ...late]) sockets.push(c.ws);
    await Promise.all([...attackers, ...late].map((c) => c.sync));

    const cookie = await authCookie(ownerId);
    const writer = connect(server, projectId, FILE, { cookie, realIp: "198.51.100.17" });
    const reader = connect(server, projectId, FILE, { cookie, realIp: "198.51.100.18" });
    sockets.push(writer.ws, reader.ws);
    const doc = syncDoc(await writer.next("sync", { ms: 10_000 }));
    await reader.next("sync", { ms: 10_000 });

    const stall = (c: RawConn) => {
      const header = Buffer.alloc(14);
      header[0] = 0x82;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(MIB), 2);
      rawSocket(c.ws).write(Buffer.concat([header, Buffer.alloc(100 * KIB, 0x79)]));
    };
    for (const c of attackers) stall(c);
    // The stalled frames turn evictable.
    await new Promise((r) => setTimeout(r, 1_000));

    // The honest update (~600 KiB of JSON), written as one text frame at 32 KiB per 100 ms.
    const before = Y.encodeStateVector(doc);
    doc.getText("content").insert(0, "y".repeat(150_000));
    const frame = rawFrame(0x81, Buffer.from(updateFrame(Y.encodeStateAsUpdate(doc, before), { seq: 1 })));
    const after = reader.messages.length;
    const socket = rawSocket(writer.ws);
    const start = Date.now();
    let lateSent = false;
    for (let off = 0; off < frame.length; off += 32 * KIB) {
      socket.write(frame.subarray(off, off + 32 * KIB));
      await new Promise((r) => setTimeout(r, 100));
      if (!lateSent && Date.now() - start >= 1_000) {
        // The honest frame is evictable and the largest single holder: these draws must evict.
        for (const c of late) stall(c);
        lateSent = true;
      }
    }
    expect(lateSent).toBe(true);
    await reader.next("update", { after, ms: 10_000 });
    expect(writer.ws.readyState).toBe(WebSocket.OPEN);
    const evicted = await Promise.all(attackers.map((c) => closedWithin(c, 1_000)));
    expect(evicted.filter((c) => c.code === 1006).length).toBeGreaterThanOrEqual(late.length);
  }, 60_000);
});

// D-134.1 (R11-E), Rust only, reduced scale (budgets 3 MiB / 2 MiB per IP, evictable from
// 500 ms): 10 attacker IPs each hold one stalled frame (256 KiB drawn, less than the honest
// upload draws); the honest ~1.2 MiB frame arrives steadily (~320 KiB/s) and so its IP holds the
// most. Newcomer IPs' draws then evict stalled holders, never the honest frame (D-130 alone
// would pick the honest IP).
describe.skipIf(TARGET === "node")("D-134.1: a steadily progressing upload is never evicted while a stalled holder exists", () => {
  let server: TestServer;
  let db: Db;
  let ownerId: string;
  const sockets: WebSocket[] = [];

  beforeAll(async () => {
    server = await startServer({
 realBudgets: true, // D-224: this file tests budgets.
      env: {
        YJS_SAVE_DEBOUNCE_MS: "60000",
        YJS_GC_MS: "60000",
        YJS_PARTIAL_BUDGET_BYTES: String(3 * MIB),
        YJS_PARTIAL_IP_BYTES: String(2 * MIB),
        YJS_PARTIAL_EVICT_AGE_MS: "500",
      },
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

  it("many small stalled holders from many IPs are evicted before an honest steady upload holding more", async () => {
    const projectId = createProject(server, db, ownerId, { [FILE]: "x" });
    const token = createShareLink(db, projectId, ownerId, { permission: "write" });
    const attackers = Array.from({ length: 10 }, (_, i) => rawConnect(server, projectId, token, `203.0.113.${30 + i}`));
    const late = Array.from({ length: 4 }, (_, i) => rawConnect(server, projectId, token, `203.0.113.${60 + i}`));
    for (const c of [...attackers, ...late]) sockets.push(c.ws);
    await Promise.all([...attackers, ...late].map((c) => c.sync));

    const cookie = await authCookie(ownerId);
    const writer = connect(server, projectId, FILE, { cookie, realIp: "198.51.100.27" });
    const reader = connect(server, projectId, FILE, { cookie, realIp: "198.51.100.28" });
    sockets.push(writer.ws, reader.ws);
    const doc = syncDoc(await writer.next("sync", { ms: 10_000 }));
    await reader.next("sync", { ms: 10_000 });

    // 320 KiB of a 1 MiB frame: 4 steps (256 KiB) drawn, then nothing more.
    const stall = (c: RawConn) => {
      const header = Buffer.alloc(14);
      header[0] = 0x82;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(MIB), 2);
      rawSocket(c.ws).write(Buffer.concat([header, Buffer.alloc(320 * KIB, 0x79)]));
    };
    for (const c of attackers) stall(c);
    // The stalled frames turn evictable.
    await new Promise((r) => setTimeout(r, 1_000));

    // The honest update (~1.2 MiB of JSON), written as one text frame at 32 KiB per 100 ms.
    const before = Y.encodeStateVector(doc);
    doc.getText("content").insert(0, "y".repeat(300_000));
    const frame = rawFrame(0x81, Buffer.from(updateFrame(Y.encodeStateAsUpdate(doc, before), { seq: 1 })));
    expect(frame.length).toBeGreaterThan(MIB);
    const after = reader.messages.length;
    const socket = rawSocket(writer.ws);
    const start = Date.now();
    let lateSent = false;
    for (let off = 0; off < frame.length; off += 32 * KIB) {
      socket.write(frame.subarray(off, off + 32 * KIB));
      await new Promise((r) => setTimeout(r, 100));
      if (!lateSent && Date.now() - start >= 2_000) {
        // The honest IP now holds more than any attacker IP: these draws must evict.
        for (const c of late) stall(c);
        lateSent = true;
      }
    }
    expect(lateSent).toBe(true);
    await reader.next("update", { after, ms: 10_000 });
    expect(writer.ws.readyState).toBe(WebSocket.OPEN);
    const evicted = await Promise.all(attackers.map((c) => closedWithin(c, 1_000)));
    expect(evicted.filter((c) => c.code === 1006).length).toBeGreaterThanOrEqual(late.length);
  }, 60_000);
});

// D-208 (delta-9 Important 2), Rust only, reduced scale (budgets 3 MiB / 2 MiB per IP, evictable
// from 500 ms): 24 attacker IPs each send 256 KiB of an 8 MiB frame, then trickle 40 KiB/s (above
// the 32 KiB/s floor, so protected) and fill the process budget; one honest client uploads a
// ~2 MiB frame at ~1 MiB/s from its own IP. Among protected holders the slowest goes first, so the
// honest upload (which holds the most) is not evicted: its frame is delivered.
describe.skipIf(TARGET === "node")("D-208: among protected holders the slowest is evicted first", () => {
  let server: TestServer;
  let db: Db;
  let ownerId: string;
  const sockets: WebSocket[] = [];

  beforeAll(async () => {
    server = await startServer({
 realBudgets: true, // D-224: this file tests budgets.
      env: {
        YJS_SAVE_DEBOUNCE_MS: "60000",
        YJS_GC_MS: "60000",
        YJS_PARTIAL_BUDGET_BYTES: String(3 * MIB),
        YJS_PARTIAL_IP_BYTES: String(2 * MIB),
        YJS_PARTIAL_EVICT_AGE_MS: "500",
      },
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

  it("trickling attackers above the floor do not evict a faster honest upload", async () => {
    const projectId = createProject(server, db, ownerId, { [FILE]: "x" });
    const token = createShareLink(db, projectId, ownerId, { permission: "write" });
    const attackers = Array.from({ length: 24 }, (_, i) => rawConnect(server, projectId, token, `203.0.113.${100 + i}`));
    for (const c of attackers) sockets.push(c.ws);
    await Promise.all(attackers.map((c) => c.sync));

    const cookie = await authCookie(ownerId);
    const writer = connect(server, projectId, FILE, { cookie, realIp: "198.51.100.37" });
    const reader = connect(server, projectId, FILE, { cookie, realIp: "198.51.100.38" });
    sockets.push(writer.ws, reader.ws);
    const doc = syncDoc(await writer.next("sync", { ms: 10_000 }));
    await reader.next("sync", { ms: 10_000 });

    // 256 KiB of an 8 MiB frame, then 4 KiB per 100 ms (40 KiB/s) until the honest upload is done.
    let done = false;
    const trickle = (c: RawConn) => {
      const header = Buffer.alloc(14);
      header[0] = 0x82;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(8 * MIB), 2);
      const socket = rawSocket(c.ws);
      socket.write(Buffer.concat([header, Buffer.alloc(256 * KIB, 0x79)]));
      const timer = setInterval(() => {
        if (done || c.ws.readyState !== WebSocket.OPEN) return clearInterval(timer);
        socket.write(Buffer.alloc(4 * KIB, 0x79));
      }, 100);
      timer.unref();
    };
    for (const c of attackers) trickle(c);
    await new Promise((r) => setTimeout(r, 1_000));

    // The honest update (~2 MiB of JSON), written as one text frame at 100 KiB per 100 ms.
    const before = Y.encodeStateVector(doc);
    doc.getText("content").insert(0, "y".repeat(450_000));
    const frame = rawFrame(0x81, Buffer.from(updateFrame(Y.encodeStateAsUpdate(doc, before), { seq: 1 })));
    expect(frame.length).toBeGreaterThan(MIB);
    const after = reader.messages.length;
    const socket = rawSocket(writer.ws);
    try {
      for (let off = 0; off < frame.length; off += 100 * KIB) {
        socket.write(frame.subarray(off, off + 100 * KIB));
        await new Promise((r) => setTimeout(r, 100));
      }
      await reader.next("update", { after, ms: 15_000 });
      expect(writer.ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      done = true;
    }
  }, 60_000);
});

/** The server's resident set in bytes (`ps`; the listener's pid from `lsof`). */
function rssBytes(server: TestServer): number {
  const pid = execFileSync("lsof", ["-t", "-sTCP:LISTEN", `-iTCP:${server.port}`]).toString().trim().split("\n")[0];
  return Number(execFileSync("ps", ["-o", "rss=", "-p", pid]).toString().trim()) * KIB;
}

/**
 * R7-PD diagnostics, printed on pass too: the RSS numbers, and from the server's debug log
 * (partial.rs) the highest Σ partial bytes with the bytes drawn and the ledger's total then,
 * and the evictions made.
 */
function printPartialNumbers(row: string, server: TestServer, base: number, peak: number, bound: number): void {
  const lines = server.output().split("\n");
  const field = (line: string | undefined, name: string) => line?.match(new RegExp(`${name}=(\\d+)`))?.[1] ?? "?";
  const top = lines.filter((l) => l.includes("partial peak")).at(-1);
  const evictions = lines.filter((l) => l.includes("partial evict")).length;
  console.log(
    `${row}: rss base ${base} peak ${peak} growth ${peak - base} bound ${bound}; ` +
      `at the highest partial sum: partial ${field(top, "partial_bytes")} drawn ${field(top, "drawn_bytes")} ` +
      `ledger ${field(top, "ledger_bytes")} holding ${field(top, "holding")}; evictions ${evictions}`,
  );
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
 realBudgets: true, // D-224: this file tests budgets.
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

// FINAL RUN ONLY (D-112): the full H1 repro (D-121.1) on a release build, gated like the row above.
describe.skipIf(TARGET === "node" || process.env.PARITY_FINAL_RUN !== "1")(
  "D-121.1 (final run, release): fragments with pings between them stay within the partial budgets",
  () => {
    let server: TestServer;
    let db: Db;
    let ownerId: string;
    const sockets: WebSocket[] = [];

    beforeAll(async () => {
      server = await startServer({
 realBudgets: true, // D-224: this file tests budgets.
        env: {
          YJS_SAVE_DEBOUNCE_MS: "60000",
          YJS_GC_MS: "60000",
          // R7-PD diagnostics: partial.rs logs its peaks and evictions at debug.
          RUST_LOG: "info,typst_editor_server::ws::transport::partial=debug",
        },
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

    it("100 write-link sockets sending ~7.9 MiB as 60 KiB fragments + pings, then silent: RSS bounded, all dropped", async () => {
      const projectId = createProject(server, db, ownerId, { [FILE]: "x" });
      const token = createShareLink(db, projectId, ownerId, { permission: "write" });
      const IP = "203.0.113.61";
      const conns = Array.from({ length: 100 }, () => rawConnect(server, projectId, token, IP));
      for (const c of conns) sockets.push(c.ws);
      await Promise.all(conns.map((c) => c.sync));
      const base = rssBytes(server);
      // The writes back up behind the budgets (TCP backpressure): don't wait for them.
      for (const c of conns) void sendFragmentsWithPings(c.ws, 134, 60 * KIB);
      const sent = Date.now();
      let peak = base;
      while (Date.now() - sent < STALL_MS + SLACK_MS) {
        peak = Math.max(peak, rssBytes(server));
        await new Promise((r) => setTimeout(r, 250));
      }
      const closes = await Promise.all(conns.map((c) => closedWithin(c, 125_000)));
      // D-128: the bound is 128 MB, measured (R7-PD): growth 80-100 MB at 100 sockets; live heap +27-30 MiB, within the
      // budgets; the rest is macOS allocator retention after the eviction burst.
      const bound = 128 * 1024 * 1024;
      printPartialNumbers("H1 partial row", server, base, peak, bound);
      for (const { code } of closes) expect(code).toBe(1006);
      expect(peak - base).toBeLessThanOrEqual(bound);
    }, 240_000);
  },
);

/**
 * The server's live heap in bytes: on macOS the ALLOCATED column of `vmmap -summary`'s malloc zone
 * table, summed over the zones (RSS understates: macOS compresses idle pages); on Linux the
 * anonymous memory (+ swap) from /proc/<pid>/smaps_rollup.
 */
function liveHeapBytes(server: TestServer): number {
  const pid = execFileSync("lsof", ["-t", "-sTCP:LISTEN", `-iTCP:${server.port}`]).toString().trim().split("\n")[0];
  const size = (s: string) => {
    const m = /^([\d.]+)([KMG]?)$/.exec(s);
    if (!m) throw new Error(`unparsed size ${s}`);
    return Math.round(Number(m[1]) * { "": 1, K: KIB, M: MIB, G: 1024 * MIB }[m[2] as "" | "K" | "M" | "G"]);
  };
  if (process.platform === "linux") {
    const text = execFileSync("cat", [`/proc/${pid}/smaps_rollup`]).toString();
    const kb = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(text)?.[1] ?? "0");
    return (kb("Anonymous") + kb("Swap")) * KIB;
  }
  const lines = execFileSync("vmmap", ["-summary", pid], { maxBuffer: 64 * MIB }).toString().split("\n");
  const header = lines.findIndex((l) => /^MALLOC ZONE\s/.test(l));
  if (header < 0) throw new Error("vmmap: no MALLOC ZONE table");
  let total = 0;
  for (const line of lines.slice(header + 2)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 7 || cols[0] === "TOTAL" || cols[0].startsWith("=")) {
      if (line.trim() === "" || cols[0] === "TOTAL") break;
      continue;
    }
    // zone, virtual, resident, dirty, swapped, count, ALLOCATED, frag, % frag, regions
    total += size(cols[6]);
  }
  return total;
}

// FINAL RUN ONLY (D-127, D-112), gated like the rows above. R7-TB's comparison: 10 write-link
// sockets (one IP each) each send one honest ~8 MB update, then stay idle 30 s; the control sends
// the same text as 128 small updates. Before the vendored tungstenite patch each LARGE socket kept
// its ~8 MiB read buffer until it closed (+89.9 MiB for 10 sockets).
describe.skipIf(TARGET === "node" || process.env.PARITY_FINAL_RUN !== "1")(
  "D-127 (final run, release): an idle writer socket does not keep its largest frame's buffer",
  () => {
    const N = 10;
    const CHARS = 2_000_000;
    const PARTS = 128;

    afterAll(async () => {
      await stopAll();
    });

    async function savedSeq(c: ReturnType<typeof connect>, seq: number): Promise<void> {
      let after = 0;
      for (;;) {
        const msg = await c.next("saved", { after, ms: 120_000 });
        after = c.messages.indexOf(msg) + 1;
        if ((msg as { seq?: number }).seq === seq) return;
      }
    }

    /** Live heap growth from before the updates to 30 s after they were all saved. */
    async function idleGrowth(mode: "large" | "small", ipBase: number): Promise<number> {
      const server = await startServer({ realBudgets: true /* D-224: this file tests budgets. */, env: { YJS_SAVE_DEBOUNCE_MS: "200", YJS_GC_MS: "600000" } });
      const db = openDb(server);
      const conns: Array<{ c: ReturnType<typeof connect>; doc: Y.Doc }> = [];
      try {
        const ownerId = createUser(db, "Owner");
        for (let i = 0; i < N; i++) {
          const projectId = createProject(server, db, ownerId, { [FILE]: "x" });
          const token = createShareLink(db, projectId, ownerId, { permission: "write" });
          const c = connect(server, projectId, FILE, { shareToken: token, realIp: `198.18.${ipBase}.${i + 1}` });
          conns.push({ c, doc: syncDoc(await c.next("sync", { ms: 30_000 })) });
        }
        await new Promise((r) => setTimeout(r, 2000));
        const before = liveHeapBytes(server);
        let maxFrame = 0;
        // Batches of 5 so the partial budgets never evict.
        for (let b = 0; b < N; b += 5) {
          await Promise.all(
            conns.slice(b, b + 5).map(async ({ c, doc }) => {
              const text = doc.getText("content");
              const parts = mode === "large" ? 1 : PARTS;
              for (let seq = 1; seq <= parts; seq++) {
                const sv = Y.encodeStateVector(doc);
                text.insert(0, "y".repeat(CHARS / parts));
                const frame = updateFrame(Y.encodeStateAsUpdate(doc, sv), { seq });
                maxFrame = Math.max(maxFrame, frame.length);
                c.sendRaw(frame);
              }
              await savedSeq(c, parts);
            }),
          );
        }
        await new Promise((r) => setTimeout(r, 30_000));
        const after = liveHeapBytes(server);
        for (const { c } of conns) expect(c.ws.readyState).toBe(WebSocket.OPEN);
        console.log(
          `D-127 row ${mode}: N ${N} max frame ${maxFrame} live heap before ${before} after idle ${after} ` +
            `growth ${after - before} per socket ${Math.round((after - before) / N)}`,
        );
        return after - before;
      } finally {
        for (const { c } of conns) c.terminate();
        db.close();
        await server.stop();
      }
    }

    it("10 sockets after one ~8 MB update each: idle live heap per socket within 1 MiB of a small-frame control", async () => {
      const large = await idleGrowth("large", 1);
      const small = await idleGrowth("small", 2);
      const perSocket = (large - small) / N;
      console.log(`D-127 row: large - small per socket ${Math.round(perSocket)} (bound ${MIB})`);
      expect(perSocket).toBeLessThan(MIB);
    }, 600_000);
  },
);
