// D-101/D-102 (R4-T1a): our own WebSocket transport for /ws/yjs. Rust-only (Node keeps
// `ws`'s single 8 MiB limit for every socket): a read-only socket's frames and messages are
// capped at 256 KiB (over it: 1009), writers keep 8 MiB, and a plain GET is still a 4xx.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { addCollaborator, createProject, createShareLink, createUser, openDb, type Db } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import { connect, type ConnectOptions, type WsConn } from "../../src/ws.js";

const FILE = "main.typ";
const KIB = 1024;
const WRITER_MAX = 8 * 1024 * KIB;
const OPEN = 1;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe.skipIf(TARGET === "node")("D-101/D-102: per-permission transport limits", () => {
  let server: TestServer;
  let db: Db;
  let ownerId: string;
  let ownerCookie: string;
  const sockets: WsConn[] = [];

  beforeAll(async () => {
    server = await startServer({ realBudgets: true /* D-224: this file tests budgets. */, env: { YJS_SAVE_DEBOUNCE_MS: "60000", YJS_GC_MS: "60000" } });
    db = openDb(server);
    ownerId = createUser(db, "Owner");
    ownerCookie = await authCookie(ownerId);
  });

  afterAll(async () => {
    for (const s of sockets) s.terminate();
    db?.close();
    await server?.stop();
    await stopAll();
  });

  function open(projectId: string, opts: ConnectOptions): WsConn {
    const c = connect(server, projectId, FILE, opts);
    sockets.push(c);
    return c;
  }

  async function readerSocket(): Promise<WsConn> {
    const projectId = createProject(server, db, ownerId, { [FILE]: "x" });
    const reader = createUser(db, "Reader");
    addCollaborator(db, projectId, reader, "read");
    const c = open(projectId, { cookie: await authCookie(reader) });
    expect((await c.next("sync")).readOnly).toBe(true);
    return c;
  }

  it("a reader's 300 KiB frame closes 1009", async () => {
    const c = await readerSocket();
    c.sendRaw("y".repeat(300 * KIB));
    expect((await c.closed).code).toBe(1009);
  });

  it("a read-link socket's 300 KiB binary frame closes 1009", async () => {
    const projectId = createProject(server, db, ownerId, { [FILE]: "x" });
    const link = createShareLink(db, projectId, ownerId, { permission: "read" });
    const c = open(projectId, { shareToken: link });
    expect((await c.next("sync")).readOnly).toBe(true);
    c.sendRaw(Buffer.alloc(300 * KIB, 0x79));
    expect((await c.closed).code).toBe(1009);
  });

  it("a reader's 70 KiB frame keeps the socket open", async () => {
    const c = await readerSocket();
    c.sendRaw("y".repeat(70 * KIB));
    await sleep(300);
    expect(c.ws.readyState).toBe(OPEN);
  });

  it("an owner's frame of exactly 8 MiB is accepted", async () => {
    const projectId = createProject(server, db, ownerId, { [FILE]: "x" });
    const c = open(projectId, { cookie: ownerCookie });
    await c.next("sync");
    c.sendRaw("x".repeat(WRITER_MAX));
    await sleep(500);
    expect(c.ws.readyState).toBe(OPEN);
  });

  it("a plain GET to /ws/yjs/* answers axum's 400 for a missing upgrade", async () => {
    const res = await request(server, "GET", "/ws/yjs/abc/main.typ?v=2");
    expect(res.status).toBe(400);
    expect(res.text).toBe("Connection header did not include 'upgrade'");
    const noKey = await request(server, "GET", "/ws/yjs/abc/main.typ?v=2", {
      headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13" },
    });
    expect(noKey.status).toBe(400);
    expect(noKey.text).toBe("`Sec-WebSocket-Key` header missing");
  });
});
