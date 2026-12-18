// Self-test of the WebSocket helpers (src/ws.ts, src/web-client.ts).
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { authCookie } from "../../src/auth.js";
import { createProject, createUser, openDb, type Db } from "../../src/db.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import { closeClients, loadWebClient, openClient, restart, shim, type, type Client } from "../../src/web-client.js";
import { connect, docText, serverText, settle, syncDoc, textHash, until, updateFrame } from "../../src/ws.js";

let server: TestServer;
let db: Db;
let cookie: string;
let projectId: string;

beforeAll(async () => {
  server = await startServer({ env: { YJS_SAVE_DEBOUNCE_MS: "200", YJS_GC_MS: "200" } });
  db = openDb(server);
  const owner = createUser(db, "WS owner");
  cookie = await authCookie(owner);
  projectId = createProject(server, db, owner, { "main.typ": "Hello world" });
  await loadWebClient();
});

afterEach(() => {
  closeClients();
  shim.reset();
});

afterAll(async () => {
  db?.close();
  await stopAll();
});

describe("ws.ts", () => {
  it("receives a sync and a presence message", async () => {
    const conn = connect(server, projectId, "main.typ", { cookie, session: "selftest-sync-1" });
    const sync = await conn.next("sync");
    expect(typeof sync.lineage).toBe("string");
    expect(sync.diskHash).toBe(textHash("Hello world"));
    expect(docText(syncDoc(sync))).toBe("Hello world");
    await conn.next("presence");
    expect(conn.count("sync")).toBe(1);
    conn.terminate();
    expect((await conn.closed).code).toBe(1006);
  });

  it("closes an unauthenticated socket with 1008", async () => {
    const conn = connect(server, projectId, "main.typ");
    expect(await conn.closed).toEqual({ code: 1008, reason: "Unauthorized" });
    expect(conn.count()).toBe(0);
    await expect(conn.next("sync", { ms: 100 })).rejects.toThrow(/closed with 1008/);
  });

  it("round-trips text through an update and a save", async () => {
    const conn = connect(server, projectId, "main.typ", { cookie, session: "selftest-sync-2" });
    const doc = syncDoc(await conn.next("sync"));
    const before = Y.encodeStateVector(doc);
    doc.getText("content").insert(11, "!");
    conn.send(JSON.parse(updateFrame(Y.encodeStateAsUpdate(doc, before), { seq: 1 })));
    const saved = await conn.next("saved", { ms: 5000 });
    expect(saved.diskHash).toBe(textHash("Hello world!"));
    expect(await serverText(server, projectId, "main.typ", { cookie })).toBe("Hello world!");
    await until(() => conn.count("saved") >= 1, "saved");
    await settle(() => false, 50);
    conn.terminate();
  });

  it("refuses a bad version", async () => {
    const conn = connect(server, projectId, "main.typ", { cookie, v: "1" });
    expect((await conn.closed).code).toBe(1008);
  });
});

// D-213: the web client speaks v3; the frozen Node server speaks only v2.
describe.skipIf(TARGET !== "rust")("web-client.ts", () => {
  it("opens a client that types and the server sees the text", async () => {
    const owner = createUser(db, "Web owner");
    const ownerCookie = await authCookie(owner);
    const pid = createProject(server, db, owner, { "main.typ": "Hello" });
    const c: Client = openClient(server, pid, { cookie: ownerCookie });
    // Wait for the first sync, not just the open socket: the text arrives with the sync (race under load).
    await until(() => c.collab.ytext.toString() === "Hello", "first sync");
    type(c.collab, 5, " there");
    await until(async () => (await serverText(server, pid, "main.typ", { cookie: ownerCookie })) === "Hello there", "text on server");
  });

  it("gets a new lineage after a restart", async () => {
    const owner = createUser(db, "Restart owner");
    const ownerCookie = await authCookie(owner);
    const pid = createProject(server, db, owner, { "main.typ": "Persistent" });
    const first = connect(server, pid, "main.typ", { cookie: ownerCookie });
    const lineage = (await first.next("sync")).lineage;
    first.terminate();
    server = await restart(server);
    const second = connect(server, pid, "main.typ", { cookie: ownerCookie });
    const sync = await second.next("sync", { ms: 5000 });
    expect(typeof sync.lineage).toBe("string");
    expect(sync.lineage).not.toBe(lineage);
    expect(docText(syncDoc(sync))).toBe("Persistent");
    second.terminate();
  });
});
