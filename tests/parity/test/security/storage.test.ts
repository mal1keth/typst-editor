import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { createProject, createUser, openDb, projectDir, type Db } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

let server: TestServer;
let db: Db | undefined;
let owner: string;
let P: string;
let cookie: string;

const INVALID = { error: "Invalid path" };

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
  owner = createUser(theDb(), "Owner", { authProvider: "local" });
  P = createProject(server, theDb(), owner, { "main.typ": "= Hello" });
  cookie = await authCookie(owner);
});

afterAll(async () => {
  db?.close();
  await stopAll();
});

function theDb(): Db {
  if (!db) throw new Error("db not opened");
  return db;
}

function post(id: string, body: unknown) {
  return request(server, "POST", `/api/projects/${id}/files`, { cookie, json: body });
}

function put(id: string, path: string, content: string) {
  return request(server, "PUT", `/api/projects/${id}/files/${path}`, {
    cookie,
    json: { content },
  });
}

function get(id: string, path: string) {
  return request(server, "GET", `/api/projects/${id}/files/${path}`, { cookie });
}

function enc(p: string): string {
  return p.split("/").map(encodeURIComponent).join("/");
}

function listRecursive(root: string): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      out.push(relative(root, full));
      if (statSync(full).isDirectory()) walk(full);
    }
  };
  walk(root);
  return out.sort();
}

function snapshot(): string {
  return JSON.stringify([
    readdirSync(server.dataDir)
      .filter((n) => !n.startsWith("db.sqlite"))
      .sort(),
    listRecursive(join(server.dataDir, "projects")),
  ]);
}

describe("resolveProjectPath: file paths", () => {
  const bad = [
    "../x",
    "a/../../x",
    "a/../b",
    "/etc/passwd",
    "\\etc\\passwd",
    "C:\\Windows\\win.ini",
    "c:/x",
    "a\u0000b",
    "..\\x",
    "a\\..\\..\\x",
    "..",
    ".",
  ];
  for (const p of bad) {
    it(`rejects file path ${JSON.stringify(p)}`, async () => {
      const s = snapshot();
      const r1 = await post(P, { path: p, content: "x" });
      expect(r1.status).toBe(400);
      expect(r1.json()).toEqual(INVALID);
      const r2 = await post(P, { path: p, isDirectory: true });
      expect(r2.status).toBe(400);
      expect(r2.json()).toEqual(INVALID);
      expect(snapshot()).toBe(s);
    });
  }

  it("rejects an empty file path", async () => {
    const r = await post(P, { path: "", content: "x" });
    expect(r.status).toBe(400);
    expect(r.json()).toEqual({ error: "Path is required" });
  });

  for (const p of ["notes..old.typ", "dir/file.typ", "a/b..c/d.typ", "...typ", "main2.typ"]) {
    it(`accepts file path ${JSON.stringify(p)} unchanged`, async () => {
      const r = await post(P, { path: p, content: `c:${p}` });
      expect(r.status).toBe(201);
      expect(r.json()).toEqual({ ok: true, path: p });
      expect(readFileSync(join(projectDir(server, P), p), "utf8")).toBe(`c:${p}`);
      const g = await get(P, enc(p));
      expect(g.status).toBe(200);
      expect(g.json()).toEqual({ path: p, content: `c:${p}` });
    });
  }
});

describe("storage functions use the helper", () => {
  it("round-trips notes..old.typ with its name intact", async () => {
    const Q = createProject(server, theDb(), owner, {});
    const r = await put(Q, "notes..old.typ", "dots inside a name");
    expect(r.status).toBe(200);
    const g = await get(Q, "notes..old.typ");
    expect(g.json<{ content: string }>().content).toBe("dots inside a name");
    expect(existsSync(join(projectDir(server, Q), "notes..old.typ"))).toBe(true);
    expect(existsSync(join(projectDir(server, Q), "notesold.typ"))).toBe(false);
    const proj = await request(server, "GET", `/api/projects/${Q}`, { cookie });
    const files = proj.json<{ files: { path: string }[] }>().files.map((f) => f.path);
    expect(files).toContain("notes..old.typ");
  });

  it("round-trips a/b..c/d.typ", async () => {
    const Q2 = createProject(server, theDb(), owner, {});
    const r = await put(Q2, "a/b..c/d.typ", "nested");
    expect(r.status).toBe(200);
    const g = await get(Q2, "a/b..c/d.typ");
    expect(g.json<{ content: string }>().content).toBe("nested");
    expect(readdirSync(join(projectDir(server, Q2), "a"))).toEqual(["b..c"]);
  });

  it("refuses to write or read outside the project dir", async () => {
    const r = await put(P, "..%2F..%2Fescaped.txt", "x");
    expect(r.status).toBe(400);
    expect(r.json()).toEqual(INVALID);
    expect(existsSync(join(server.dataDir, "escaped.txt"))).toBe(false);
    const g = await request(server, "GET", `/api/projects/${P}/files/..%2F..%2Fdb.sqlite`, {
      cookie,
    });
    expect(g.status).toBe(400);
    expect(g.json()).toEqual(INVALID);
  });

  it("createProjectDirectory creates a directory via the helper", async () => {
    const r = await post(P, { path: "chapters/one", isDirectory: true });
    expect(r.status).toBe(201);
    expect(r.json()).toEqual({ ok: true, path: "chapters/one" });
    expect(statSync(join(projectDir(server, P), "chapters/one")).isDirectory()).toBe(true);
    const bad = await post(P, { path: "../../evil", isDirectory: true });
    expect(bad.status).toBe(400);
    expect(bad.json()).toEqual(INVALID);
    expect(existsSync(join(server.dataDir, "evil"))).toBe(false);
  });
});

describe("resolveProjectPath: project IDs", () => {
  function renamed(newId: string): string {
    const R = createProject(server, theDb(), owner, {});
    theDb().prepare("UPDATE projects SET id = ? WHERE id = ?").run(newId, R);
    return newId;
  }

  it("accepts nanoid alphabet characters _ and -", async () => {
    const id = renamed("a_b-C9");
    const r = await put(id, "main.typ", "x");
    expect(r.status).toBe(200);
    expect(readFileSync(join(server.dataDir, "projects", "a_b-C9", "main.typ"), "utf8")).toBe("x");
  });

  it("accepts a 64-character project id", async () => {
    const id = renamed("x".repeat(64));
    const r = await put(id, "main.typ", "x");
    expect(r.status).toBe(200);
    expect(readFileSync(join(server.dataDir, "projects", id, "main.typ"), "utf8")).toBe("x");
  });

  it("rejects a 65-character project id", async () => {
    const id = renamed("y".repeat(65));
    const r = await put(id, "main.typ", "x");
    expect(r.status).toBe(400);
    expect(r.json()).toEqual(INVALID);
    const g = await request(server, "GET", `/api/projects/${id}`, { cookie });
    expect(g.status).toBe(400);
    expect(g.json()).toEqual(INVALID);
    expect(existsSync(join(server.dataDir, "projects", id))).toBe(false);
  });
});
