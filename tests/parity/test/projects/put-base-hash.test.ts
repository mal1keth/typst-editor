// A conditional PUT (D-320 item 3, Rust-only per D-303): `baseHash` is the hash of the text the caller
// built on; a different disk text (after the flush) answers 409 {code: "stale"} and writes nothing.
// Absent or non-string baseHash is unconditional. Node ignores the field, so the rows skip there.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { authCookie } from "../../src/auth.js";
import { createProject, createUser, openDb, projectDir, type Db } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import { connect, docText, syncDoc, textHash, until, updateFrame, serverText, type WsConn } from "../../src/ws.js";

const RUST_ONLY = TARGET === "node";

let server: TestServer;
let db: Db;
let owner: string;
let cookie: string;
const conns: WsConn[] = [];

beforeAll(async () => {
  if (RUST_ONLY) return;
  server = await startServer({ env: { YJS_SAVE_DEBOUNCE_MS: "60000", YJS_GC_MS: "60000" } });
  db = openDb(server);
  owner = createUser(db, "Owner");
  cookie = await authCookie(owner);
}, 90_000);

afterAll(async () => {
  for (const c of conns) c.terminate();
  db?.close();
  await stopAll();
});

const disk = (p: string, file = "main.typ") => readFileSync(join(projectDir(server, p), file), "utf8");
const put = (p: string, json: Record<string, unknown>, file = "main.typ") =>
  request(server, "PUT", `/api/projects/${p}/files/${file}`, { cookie, json });

describe.skipIf(RUST_ONLY)("PUT honours baseHash (Rust only, D-320.3)", () => {
  it("a matching hash writes the file", async () => {
    const p = createProject(server, db, owner, { "main.typ": "base" });
    expect((await put(p, { content: "new", baseHash: textHash("base") })).status).toBe(200);
    expect(disk(p)).toBe("new");
  });

  it("a different hash answers 409 stale and leaves the disk alone", async () => {
    const p = createProject(server, db, owner, { "main.typ": "base" });
    const res = await put(p, { content: "new", baseHash: textHash("other") });
    expect(res.status).toBe(409);
    expect(JSON.parse(res.text)).toEqual({ error: "This file changed since this tab loaded it", code: "stale" });
    expect(disk(p)).toBe("base");
  });

  it("an absent baseHash is unconditional", async () => {
    const p = createProject(server, db, owner, { "main.typ": "base" });
    expect((await put(p, { content: "new" })).status).toBe(200);
    expect(disk(p)).toBe("new");
  });

  it("a non-string baseHash is unconditional", async () => {
    const p = createProject(server, db, owner, { "main.typ": "base" });
    expect((await put(p, { content: "new", baseHash: 5 })).status).toBe(200);
    expect(disk(p)).toBe("new");
  });

  it("a missing file with baseHash of the empty text is created", async () => {
    const p = createProject(server, db, owner, { "main.typ": "base" });
    expect((await put(p, { content: "hello", baseHash: textHash("") }, "fresh.typ")).status).toBe(200);
    expect(existsSync(join(projectDir(server, p), "fresh.typ"))).toBe(true);
    expect(disk(p, "fresh.typ")).toBe("hello");
  });

  it("a CRLF file is compared by its LF text", async () => {
    const p = createProject(server, db, owner, { "main.typ": "a\r\nb" });
    expect((await put(p, { content: "c", baseHash: textHash("a\nb") })).status).toBe(200);
    expect(disk(p)).toBe("c");
  });

  it("a dirty open document: the flushed live text is the base", async () => {
    const p = createProject(server, db, owner, { "main.typ": "base" });
    const conn = connect(server, p, "main.typ", { cookie });
    conns.push(conn);
    const sync = await conn.next("sync", { ms: 10_000 });
    const doc = syncDoc(sync);
    const before = Y.encodeStateVector(doc);
    doc.getText("content").insert(0, "LIVE ");
    conn.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before), { seq: 1 }));
    await until(async () => (await serverText(server, p, "main.typ", { cookie })) === "LIVE base", "server holds LIVE base");

    const stale = await put(p, { content: "put text", baseHash: textHash("base") });
    expect(stale.status).toBe(409);
    expect(await serverText(server, p, "main.typ", { cookie })).toBe("LIVE base");

    const ok = await put(p, { content: "put text", baseHash: textHash("LIVE base") });
    expect(ok.status).toBe(200);
    let seen = conn.messages.indexOf(sync) + 1;
    await until(() => {
      for (; seen < conn.messages.length; seen++) {
        const m = conn.messages[seen];
        if (m?.type === "update") Y.applyUpdate(doc, new Uint8Array(m.data ?? []));
      }
      return docText(doc) === "put text";
    }, "the socket's doc takes the PUT text");
    expect(disk(p)).toBe("put text");
  });
});
