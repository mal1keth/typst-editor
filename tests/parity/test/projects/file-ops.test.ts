// Upload, move and duplicate routes, F1 and binary sockets (D-304 to D-309). Rust-only (D-303): Node has
// none of these routes, still overwrites on create (D-308) and opens any file as text (D-309), so every
// describe skips on Node.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { authCookie } from "../../src/auth.js";
import {
  addCollaborator,
  createGuest,
  createProject,
  createUser,
  openDb,
  projectDir,
  type Db,
} from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import { connect, docText, serverText, syncDoc, until, updateFrame, type WsConn } from "../../src/ws.js";

const SKIP = TARGET === "node";
const MiB = 1048576;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe]);
const EXISTS = { error: "A file or folder with that name already exists", code: "exists" };

let server: TestServer;
let db: Db;
let owner: string;
let cookie: string;
const conns: WsConn[] = [];

beforeAll(async () => {
  if (SKIP) return;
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

const proj = (files: Record<string, string | Buffer> = { "main.typ": "= Hi\n" }, mainFile?: string) =>
  createProject(server, db, owner, files, mainFile ? { mainFile } : {});
const disk = (p: string, f: string) => readFileSync(join(projectDir(server, p), f));
const onDisk = (p: string, f: string) => existsSync(join(projectDir(server, p), f));
const upload = (p: string, path: string, body: Buffer | string, c = cookie, query = "") =>
  request(server, "PUT", `/api/projects/${p}/upload/${path}${query}`, { cookie: c, body });
const post = (p: string, route: string, json: unknown, c = cookie) =>
  request(server, "POST", `/api/projects/${p}/${route}`, { cookie: c, json });
const historyOf = (p: string, file: string, type: string) =>
  (
    db
      .prepare(
        "SELECT count(*) AS n FROM edit_history h JOIN edit_history_files f ON f.history_id = h.id WHERE h.project_id = ? AND f.file_path = ? AND f.diff_type = ?",
      )
      .get(p, file, type) as { n: number }
  ).n;

interface Tab {
  conn: WsConn;
  doc: Y.Doc;
}
async function open(p: string, file: string, c = cookie): Promise<Tab> {
  const conn = connect(server, p, file, { cookie: c });
  conns.push(conn);
  return { conn, doc: syncDoc(await conn.next("sync", { ms: 10_000 })) };
}
function catchUp(t: Tab): string {
  for (const m of t.conn.messages) if (m.type === "update") Y.applyUpdate(t.doc, new Uint8Array(m.data ?? []));
  return docText(t.doc);
}

describe.skipIf(SKIP)("upload (D-305)", () => {
  it("a new binary file: 201, identical bytes, listed, served back raw", async () => {
    const p = proj();
    const res = await upload(p, "img/logo.png", PNG);
    expect(res.status).toBe(201);
    expect(res.json()).toEqual({ ok: true, path: "img/logo.png", size: PNG.length });
    expect(disk(p, "img/logo.png").equals(PNG)).toBe(true);
    const list = await request(server, "GET", `/api/projects/${p}`, { cookie });
    expect(list.json<{ files: { path: string; sizeBytes: number }[] }>().files).toContainEqual(
      expect.objectContaining({ path: "img/logo.png", sizeBytes: PNG.length }),
    );
    const raw = await request(server, "GET", `/api/projects/${p}/files/img/logo.png`, { cookie });
    expect(raw.status).toBe(200);
    expect(raw.body.equals(PNG)).toBe(true);
  });

  it("an existing file is 409 and unchanged; overwrite=1 replaces it (200); a folder is 409", async () => {
    const p = proj({ "main.typ": "old", "d/x.typ": "x" });
    const res = await upload(p, "main.typ", "new");
    expect(res.status).toBe(409);
    expect(res.json()).toEqual(EXISTS);
    expect(disk(p, "main.typ").toString()).toBe("old");
    const over = await upload(p, "main.typ", "new", cookie, "?overwrite=1");
    expect(over.status).toBe(200);
    expect(over.json()).toEqual({ ok: true, path: "main.typ", size: 3 });
    expect(disk(p, "main.typ").toString()).toBe("new");
    expect((await upload(p, "d", "x", cookie, "?overwrite=true")).status).toBe(409);
    expect((await upload(p, "main.typ/inner", "x")).status).toBe(409);
  });

  it("bad paths are 400", async () => {
    const p = proj();
    expect((await upload(p, "..%2Fx", "a")).status).toBe(400);
    expect((await upload(p, "%2Fetc%2Fx", "a")).status).toBe(400);
    expect((await upload(p, "", "a")).status).toBe(400);
  });

  it("a body over 10 MiB is 413; a guest over 5 MiB is 413 guest_file_limit", async () => {
    const p = proj();
    expect((await upload(p, "big.bin", Buffer.alloc(10 * MiB + 1))).status).toBe(413);
    expect(onDisk(p, "big.bin")).toBe(false);
    const guest = createGuest(db);
    const gp = createProject(server, db, guest, { "main.typ": "= G" });
    const res = await upload(gp, "big.bin", Buffer.alloc(5 * MiB + 1), await authCookie(guest));
    expect(res.status).toBe(413);
    expect(res.json<{ code: string }>().code).toBe("guest_file_limit");
  });

  it("a viewer and a stranger get the status PUT gives them", async () => {
    const p = proj();
    const viewer = createUser(db, "Viewer");
    addCollaborator(db, p, viewer, "read");
    const stranger = createUser(db, "Stranger");
    for (const who of [viewer, stranger]) {
      const c = await authCookie(who);
      const put = await request(server, "PUT", `/api/projects/${p}/files/v.typ`, { cookie: c, json: { content: "x" } });
      expect(put.status).toBeGreaterThanOrEqual(400);
      const res = await upload(p, "v.typ", "x", c);
      expect(res.status).toBe(put.status);
      expect(onDisk(p, "v.typ")).toBe(false);
    }
  });

  it("a text overwrite reaches a socket open on the file (D-300)", async () => {
    const p = proj({ "main.typ": "base" });
    const tab = await open(p, "main.typ");
    expect((await upload(p, "main.typ", "uploaded", cookie, "?overwrite=1")).status).toBe(200);
    await until(() => catchUp(tab) === "uploaded", "the tab holds the uploaded text");
    expect(await serverText(server, p, "main.typ", { cookie })).toBe("uploaded");
  });

  it("valid UTF-8 records a file_create entry, a binary body none", async () => {
    const p = proj();
    expect((await upload(p, "t.typ", "text")).status).toBe(201);
    expect((await upload(p, "b.dat", Buffer.from([0xff, 0xfe, 0x00]))).status).toBe(201);
    await until(() => historyOf(p, "t.typ", "create") === 1, "a create entry for the text file");
    expect(historyOf(p, "b.dat", "create")).toBe(0);
  });
});

describe.skipIf(SKIP)("move (D-306)", () => {
  it("renames a file: bytes kept, old path gone", async () => {
    const p = proj({ "main.typ": "m", "a.png": PNG });
    const res = await post(p, "move", { from: "a.png", to: "img/b.png" });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true, from: "a.png", to: "img/b.png", mainFile: "main.typ" });
    expect(disk(p, "img/b.png").equals(PNG)).toBe(true);
    expect((await request(server, "GET", `/api/projects/${p}/files/a.png`, { cookie })).status).toBe(404);
  });

  it("moves a folder with every child; the main file follows (file and folder)", async () => {
    const p = proj({ "src/main.typ": "m", "src/sub/c.typ": "c", "other.typ": "o" }, "src/main.typ");
    const res = await post(p, "move", { from: "src", to: "lib" });
    expect(res.status).toBe(200);
    expect(res.json<{ mainFile: string }>().mainFile).toBe("lib/main.typ");
    expect(disk(p, "lib/sub/c.typ").toString()).toBe("c");
    expect(onDisk(p, "src")).toBe(false);
    const one = await request(server, "GET", `/api/projects/${p}`, { cookie });
    expect(one.json<{ mainFile: string }>().mainFile).toBe("lib/main.typ");
    const f = proj({ "main.typ": "m" });
    const r2 = await post(f, "move", { from: "main.typ", to: "start.typ" });
    expect(r2.json<{ mainFile: string }>().mainFile).toBe("start.typ");
    const one2 = await request(server, "GET", `/api/projects/${f}`, { cookie });
    expect(one2.json<{ mainFile: string }>().mainFile).toBe("start.typ");
  });

  it("refusals: to exists 409, into itself 400, same path 400, missing from 404", async () => {
    const p = proj({ "main.typ": "m", "d/x.typ": "x", "o.typ": "o" });
    const exists = await post(p, "move", { from: "d", to: "o.typ" });
    expect(exists.status).toBe(409);
    expect(exists.json()).toEqual(EXISTS);
    expect(disk(p, "d/x.typ").toString()).toBe("x");
    expect((await post(p, "move", { from: "d", to: "d/sub" })).status).toBe(400);
    expect((await post(p, "move", { from: "d", to: "d/" })).status).toBe(400);
    expect((await post(p, "move", { from: "nope.typ", to: "z.typ" })).status).toBe(404);
  });

  it("closes a socket open on the old path; a new socket on the new path syncs the text", async () => {
    const p = proj({ "main.typ": "m", "a.typ": "moved text" });
    const tab = await open(p, "a.typ");
    expect((await post(p, "move", { from: "a.typ", to: "b.typ" })).status).toBe(200);
    expect(await tab.conn.closed).toEqual({ code: 1008, reason: "This file was deleted" });
    expect(await serverText(server, p, "b.typ", { cookie })).toBe("moved text");
  });
});

describe.skipIf(SKIP)("duplicate (D-307)", () => {
  it("default names, equal bytes", async () => {
    const p = proj({ "main.typ": "m", "x.typ": "same" });
    const a = await post(p, "duplicate", { from: "x.typ" });
    expect(a.status).toBe(201);
    expect(a.json()).toEqual({ ok: true, path: "x copy.typ" });
    expect((await post(p, "duplicate", { from: "x.typ" })).json()).toEqual({ ok: true, path: "x copy 2.typ" });
    expect(disk(p, "x copy 2.typ").equals(disk(p, "x.typ"))).toBe(true);
  });

  it("a dirty open document's live text is in the copy", async () => {
    const p = proj({ "main.typ": "base" });
    const tab = await open(p, "main.typ");
    const before = Y.encodeStateVector(tab.doc);
    tab.doc.getText("content").insert(0, "LIVE ");
    tab.conn.sendRaw(updateFrame(Y.encodeStateAsUpdate(tab.doc, before), { seq: 1 }));
    await until(async () => (await serverText(server, p, "main.typ", { cookie })) === "LIVE base", "server holds it");
    expect((await post(p, "duplicate", { from: "main.typ" })).status).toBe(201);
    expect(disk(p, "main copy.typ").toString()).toBe("LIVE base");
  });

  it("explicit to existing 409; a folder 400; missing 404", async () => {
    const p = proj({ "main.typ": "m", "o.typ": "o", "d/x.typ": "x" });
    const r = await post(p, "duplicate", { from: "main.typ", to: "o.typ" });
    expect(r.status).toBe(409);
    expect(r.json()).toEqual(EXISTS);
    expect((await post(p, "duplicate", { from: "d" })).status).toBe(400);
    expect((await post(p, "duplicate", { from: "nope.typ" })).status).toBe(404);
    expect((await post(p, "duplicate", { from: "main.typ", to: "new/copy.typ" })).status).toBe(201);
  });

  it("a guest copy past 20 MiB is 413 guest_project_limit", async () => {
    const guest = createGuest(db);
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 4; i++) files[`f${i}.bin`] = Buffer.alloc(5 * MiB, 1);
    const gp = createProject(server, db, guest, files);
    const res = await post(gp, "duplicate", { from: "f0.bin" }, await authCookie(guest));
    expect(res.status).toBe(413);
    expect(res.json<{ code: string }>().code).toBe("guest_project_limit");
  });
});

describe.skipIf(SKIP)("F1: creating never overwrites (D-308)", () => {
  it("POST /files over an existing file or folder is 409, content unchanged", async () => {
    const p = proj({ "main.typ": "keep", "d/x.typ": "x" });
    const file = await post(p, "files", { path: "main.typ", content: "clobber" });
    expect(file.status).toBe(409);
    expect(file.json()).toEqual(EXISTS);
    expect(disk(p, "main.typ").toString()).toBe("keep");
    expect((await post(p, "files", { path: "d", content: "x" })).status).toBe(409);
    expect((await post(p, "files", { path: "d", isDirectory: true })).status).toBe(409);
    expect(disk(p, "d/x.typ").toString()).toBe("x");
  });
});

describe.skipIf(SKIP)("sockets never open a binary file (D-309)", () => {
  it("a .png and a .SVG close 1008 and nothing is written", async () => {
    const p = proj({ "main.typ": "m", "a.png": PNG, "b.SVG": "<svg/>" });
    for (const f of ["a.png", "b.SVG"]) {
      const conn = connect(server, p, f, { cookie });
      conns.push(conn);
      expect(await conn.closed).toEqual({ code: 1008, reason: "This file is not a text file" });
    }
    expect(disk(p, "a.png").equals(PNG)).toBe(true);
    expect(disk(p, "b.SVG").toString()).toBe("<svg/>");
  });
});

describe.skipIf(SKIP)("security review fixes (D-317)", () => {
  it("move answers canonical paths and the main file follows", async () => {
    const p = proj({ "main.typ": "m", "d/x.typ": "x" });
    const res = await post(p, "move", { from: "./main.typ", to: "x.typ" });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true, from: "main.typ", to: "x.typ", mainFile: "x.typ" });
    const got = await request(server, "GET", `/api/projects/${p}`, { cookie });
    expect(got.json<{ mainFile: string }>().mainFile).toBe("x.typ");
    const dir = await post(p, "move", { from: "d/", to: "e//" });
    expect(dir.status).toBe(200);
    expect(dir.json<{ to: string }>().to).toBe("e");
  });

  it("upload canonicalises the URL tail, so a later plain upload conflicts", async () => {
    const p = proj();
    const res = await upload(p, "a//b.typ", "one");
    expect(res.status).toBe(201);
    expect(res.json<{ path: string }>().path).toBe("a/b.typ");
    const again = await upload(p, "a/b.typ", "two");
    expect(again.status).toBe(409);
    expect(disk(p, "a/b.typ").toString()).toBe("one");
  });

  it("POST /files under a regular file is 409 and leaves it unchanged", async () => {
    const p = proj({ "main.typ": "keep" });
    const res = await post(p, "files", { path: "main.typ/x.typ", content: "y" });
    expect(res.status).toBe(409);
    expect(res.json()).toEqual(EXISTS);
    expect(disk(p, "main.typ").toString()).toBe("keep");
  });

  it("a segment over 255 bytes is 400 Name too long in upload, move and duplicate", async () => {
    const p = proj({ "main.typ": "m" });
    const long = "a".repeat(256);
    const tooLong = { error: "Name too long" };
    const up = await upload(p, `d/${long}`, "x");
    expect(up.status).toBe(400);
    expect(up.json()).toEqual(tooLong);
    const mv = await post(p, "move", { from: "main.typ", to: long });
    expect(mv.status).toBe(400);
    expect(mv.json()).toEqual(tooLong);
    const dup = await post(p, "duplicate", { from: "main.typ", to: long });
    expect(dup.status).toBe(400);
    expect(dup.json()).toEqual(tooLong);
    expect(onDisk(p, "main.typ")).toBe(true);
    const ok = await upload(p, "b".repeat(255), "x");
    expect(ok.status).toBe(201);
  });

  it("duplicate with no copy name that fits is 409", async () => {
    const name = `${"n".repeat(247)}.typ`;
    expect(Buffer.byteLength(name)).toBe(251);
    const p = proj({ "main.typ": "m", [name]: "x" });
    const res = await post(p, "duplicate", { from: name });
    expect(res.status).toBe(409);
    expect(res.json()).toEqual(EXISTS);
  });
});

describe.skipIf(SKIP)("write budget and history (D-322)", () => {
  const BUDGET = { error: "Too much data written recently. Try again later.", code: "write_budget" };
  const del = (p: string, path: string, c: string) =>
    request(server, "DELETE", `/api/projects/${p}/files/${path}`, { cookie: c });
  const historyRows = (p: string) =>
    (db.prepare("SELECT count(*) AS n FROM edit_history WHERE project_id = ?").get(p) as { n: number }).n;
  // DELETE records the removed text in history, which guests now count (D-322.4); the budget loops
  // below clear it each round so the 429 is what they reach.
  const clearHistory = (p: string) => db.prepare("DELETE FROM edit_history WHERE project_id = ?").run(p);
  const seedHistory = (p: string, bytes: number) => {
    const h = `h-${p}`;
    db.prepare("INSERT INTO edit_history (id, project_id, source, group_id) VALUES (?, ?, 'edit', ?)").run(h, p, h);
    db.prepare(
      "INSERT INTO edit_history_files (id, history_id, file_path, diff_type, unified_diff) VALUES (?, ?, 'main.typ', 'modify', ?)",
    ).run(`f-${p}`, h, "x".repeat(bytes));
  };

  it("a guest looping 4.9 MiB upload + DELETE is refused 429 write_budget, writing nothing", async () => {
    const guest = createGuest(db);
    const gp = createProject(server, db, guest, { "main.typ": "= G" });
    const c = await authCookie(guest);
    let refused = -1;
    for (let round = 0; round < 5; round++) {
      const body = Buffer.alloc(Math.floor(4.9 * MiB), 0xff);
      const res = await upload(gp, "loop.bin", body, c);
      if (res.status === 429) {
        refused = round;
        expect(res.json()).toEqual(BUDGET);
        expect(Number(res.headers["retry-after"])).toBeGreaterThanOrEqual(1);
        expect(onDisk(gp, "loop.bin")).toBe(false);
        break;
      }
      expect(res.status).toBe(201);
      expect((await del(gp, "loop.bin", c)).status).toBe(200);
      clearHistory(gp);
    }
    expect(refused).toBeGreaterThan(0);
  });

  it("a guest looping duplicate + DELETE of a 4.9 MiB file is refused the same way", async () => {
    const guest = createGuest(db);
    const gp = createProject(server, db, guest, {
      "main.typ": "= G",
      "src.bin": Buffer.alloc(Math.floor(4.9 * MiB), 0xff),
    });
    const c = await authCookie(guest);
    let refused = -1;
    for (let round = 0; round < 5; round++) {
      const res = await post(gp, "duplicate", { from: "src.bin", to: "copy.bin" }, c);
      if (res.status === 429) {
        refused = round;
        expect(res.json()).toEqual(BUDGET);
        expect(Number(res.headers["retry-after"])).toBeGreaterThanOrEqual(1);
        expect(onDisk(gp, "copy.bin")).toBe(false);
        break;
      }
      expect(res.status).toBe(201);
      expect((await del(gp, "copy.bin", c)).status).toBe(200);
      clearHistory(gp);
    }
    expect(refused).toBeGreaterThan(0);
  });

  it("a duplicate adds no edit_history row", async () => {
    const p = proj({ "main.typ": "= Hi\n", "a.typ": "text" });
    const before = historyRows(p);
    const res = await post(p, "duplicate", { from: "a.typ" });
    expect(res.status).toBe(201);
    expect(historyRows(p)).toBe(before);
    expect(historyOf(p, "a copy.typ", "create")).toBe(0);
  });

  it("a guest project with 19 MiB of history refuses a 2 MiB upload and duplicate with 413", async () => {
    const guest = createGuest(db);
    const gp = createProject(server, db, guest, { "main.typ": "= G", "two.bin": Buffer.alloc(2 * MiB, 0xff) });
    seedHistory(gp, 19 * MiB);
    const c = await authCookie(guest);
    const up = await upload(gp, "new.bin", Buffer.alloc(2 * MiB, 0xff), c);
    expect(up.status).toBe(413);
    expect(up.json<{ code: string }>().code).toBe("guest_project_limit");
    expect(onDisk(gp, "new.bin")).toBe(false);
    const dup = await post(gp, "duplicate", { from: "two.bin", to: "two2.bin" }, c);
    expect(dup.status).toBe(413);
    expect(dup.json<{ code: string }>().code).toBe("guest_project_limit");
    expect(onDisk(gp, "two2.bin")).toBe(false);
  });

  it("a signed-in 1 MiB upload still succeeds", async () => {
    const p = proj();
    const res = await upload(p, "one.bin", Buffer.alloc(MiB, 3));
    expect(res.status).toBe(201);
  });

  it("PUT and create are never charged: 200 small PUTs after the budget is spent all succeed (D-324)", async () => {
    const guest = createGuest(db);
    const gp = createProject(server, db, guest, { "main.typ": "= G" });
    const c = await authCookie(guest);
    // Spend the guest's write budget with upload + delete until it refuses.
    let spent = false;
    for (let round = 0; round < 8 && !spent; round++) {
      const res = await upload(gp, "big.bin", Buffer.alloc(4.9 * MiB, 0xff), c);
      if (res.status === 429) {
        expect(res.json<{ code: string }>().code).toBe("write_budget");
        spent = true;
        break;
      }
      expect(res.status).toBe(201);
      expect((await del(gp, "big.bin", c)).status).toBe(200);
      clearHistory(gp);
    }
    expect(spent).toBe(true);
    // A typist's HTTP saves: 200 small PUTs in a row, none refused.
    for (let i = 0; i < 200; i++) {
      const res = await request(server, "PUT", `/api/projects/${gp}/files/main.typ`, {
        cookie: c,
        json: { content: `= G ${i}` },
      });
      expect(res.status, `PUT ${i}`).toBe(200);
    }
    expect(disk(gp, "main.typ").toString()).toBe("= G 199");
    const created = await post(gp, "files", { path: "new.typ", content: "x" }, c);
    expect(created.status).toBe(201);
  }, 120_000);
});
