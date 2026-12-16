import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { createProject, createUser, openDb, projectDir, type Db } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";

const BS = String.fromCharCode(92);
const INVALID = { error: "Invalid path" };

let server: TestServer;
let db: Db;
let owner: string;
let P: string;
let dir: string;
let base: string;

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
  owner = createUser(db, "Owner");
  P = createProject(server, db, owner, { "main.typ": "= P\n" }, { name: "Paths" });
  dir = projectDir(server, P);
  base = `/api/projects/${P}`;
});

afterAll(async () => {
  db.close();
  await stopAll();
});

async function cookie() {
  return { cookie: await authCookie(owner) };
}

describe("file path validation", () => {
  it("POST files rejects drive letters, backslashes and dot-dot", async () => {
    const bodies = [
      { path: "C:/x.typ", content: "x" },
      { path: "C:x.typ", content: "x" },
      { path: BS + "abs.typ", content: "x" },
      { path: "a" + BS + ".." + BS + ".." + BS + "x.typ", content: "x" },
      { path: "a/../../x.typ", content: "x" },
      { path: "..", isDirectory: true },
    ];
    for (const json of bodies) {
      const res = await request(server, "POST", `${base}/files`, { ...(await cookie()), json });
      expect(res.status, JSON.stringify(json)).toBe(400);
      expect(res.headers["content-type"]).toMatch(/application\/json/);
      expect(res.json()).toEqual(INVALID);
    }
    expect(existsSync(join(server.dataDir, "x.typ"))).toBe(false);
    expect(existsSync(join(server.dataDir, "projects", "x.typ"))).toBe(false);
    expect(existsSync(join(dir, "C:x.typ"))).toBe(false);
    expect(existsSync(join(dir, "C:"))).toBe(false);
  });

  it("encoded drive letters and backslashes are rejected on PUT, GET, DELETE and download", async () => {
    for (const enc of ["C%3A%2Fx.typ", "C%3Ax.typ", "%5Cabs.typ"]) {
      const calls: [string, string, unknown?][] = [
        ["PUT", `${base}/files/${enc}`, { content: "x" }],
        ["GET", `${base}/files/${enc}`],
        ["DELETE", `${base}/files/${enc}`],
        ["GET", `${base}/download/${enc}`],
      ];
      for (const [method, path, json] of calls) {
        const res = await request(server, method, path, { ...(await cookie()), ...(json ? { json } : {}) });
        expect(res.status, `${method} ${path}`).toBe(400);
        expect(res.json()).toEqual(INVALID);
      }
    }
  });

  it("POST /api/projects rejects an unsafe mainFile", async () => {
    for (const mainFile of ["../evil.typ", "/abs.typ"]) {
      const res = await request(server, "POST", "/api/projects", {
        ...(await cookie()),
        json: { name: "Evil", mainFile },
      });
      expect(res.status, mainFile).toBe(400);
      expect(res.json()).toEqual(INVALID);
    }
    expect(existsSync(join(server.dataDir, "projects", "evil.typ"))).toBe(false);
  });

  it("dots inside names are allowed", async () => {
    for (const name of ["..hidden.typ", "v1..2.typ", "x/.../y.typ"]) {
      const url = `${base}/files/` + name.split("/").map(encodeURIComponent).join("/");
      const put = await request(server, "PUT", url, { ...(await cookie()), json: { content: name } });
      expect(put.status, name).toBe(200);
      expect(put.json()).toEqual({ ok: true, path: name });
      const get = await request(server, "GET", url, await cookie());
      expect(get.status, name).toBe(200);
      expect(get.json()).toEqual({ path: name, content: name });
    }
  });

  it("file history takes any path without touching disk", async () => {
    const res = await request(server, "GET", `${base}/history/file/..%2F..%2Fsecret.txt`, await cookie());
    expect(res.status).toBe(200);
    expect(res.json()).toEqual([]);
  });

  // Node bug, not copied by Rust: decodeURIComponent throws URIError (projects.ts:340, 377, 503, 550, 709) and app.onError answers 500 text. Parity inventory row K2-BUG-1.
  it.skipIf(TARGET === "node")("malformed percent-encoding is 400 on owner file routes", async () => {
    for (const bad of ["%zz.typ", "50%.typ", "bad%E0%A4%A.typ"]) {
      const calls: [string, string, unknown?][] = [
        ["GET", `${base}/files/${bad}`],
        ["PUT", `${base}/files/${bad}`, { content: "x" }],
        ["DELETE", `${base}/files/${bad}`],
        ["GET", `${base}/download/${bad}`],
        ["GET", `${base}/history/file/${bad}`],
      ];
      for (const [method, path, json] of calls) {
        const res = await request(server, method, path, { ...(await cookie()), ...(json ? { json } : {}) });
        expect(res.status, `${method} ${path}`).toBe(400);
        expect(res.json()).toEqual(INVALID);
      }
    }
  });

  // Node bug, not copied by Rust: readProjectFile (projects.ts:512) throws EISDIR on a folder, so Node answers 500 and keeps it, although the web app deletes folders this way (apps/web/src/stores/projectStore.ts:167-176). Parity inventory row K2-BUG-2.
  it.skipIf(TARGET === "node")("deleting a folder removes it recursively", async () => {
    const mk = await request(server, "POST", `${base}/files`, {
      ...(await cookie()),
      json: { path: "olddir", isDirectory: true },
    });
    expect(mk.status).toBe(201);
    const put = await request(server, "PUT", `${base}/files/olddir/x.typ`, {
      ...(await cookie()),
      json: { content: "x" },
    });
    expect(put.status).toBe(200);
    const del = await request(server, "DELETE", `${base}/files/olddir`, await cookie());
    expect(del.status).toBe(200);
    expect(del.json()).toEqual({ ok: true });
    expect(existsSync(join(dir, "olddir"))).toBe(false);
    const list = await request(server, "GET", base, await cookie());
    const paths = list.json<{ files: { path: string }[] }>().files.map((f) => f.path);
    expect(paths.some((p) => p === "olddir" || p.startsWith("olddir/"))).toBe(false);
  });
});
