import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import {
  createProject,
  createShareLink,
  createUser,
  openDb,
  projectDir,
  type Db,
} from "../../src/db.js";
import { request, type Res } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

let server: TestServer;
let db: Db | undefined;
let P: string;
let cookie: string;
let shareToken: string;

const INVALID = { error: "Invalid path" };

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
  const owner = createUser(db, "Owner", { authProvider: "local" });
  P = createProject(server, db, owner, { "main.typ": "= Hello" });
  cookie = await authCookie(owner);
  shareToken = createShareLink(db, P, owner, { permission: "read" });
  writeFileSync(join(server.dataDir, "secret.txt"), "TOP SECRET");
});

afterAll(async () => {
  db?.close();
  await stopAll();
});

function req(method: string, path: string, body?: unknown): Promise<Res> {
  return request(server, method, path, {
    cookie,
    ...(body !== undefined ? { json: body } : {}),
  });
}

function expect400(res: Res): void {
  expect(res.status).toBe(400);
  expect(res.headers["content-type"]).toMatch(/application\/json/);
  expect(res.json()).toEqual(INVALID);
  expect(res.text).not.toContain("TOP SECRET");
}

const traversals = [
  "..%2F..%2Fsecret.txt",
  "..%2F..%2Fdb.sqlite",
  "a%2F..%2F..%2F..%2Fsecret.txt",
  "..%5C..%5Csecret.txt",
  "%2Fetc%2Fpasswd",
  "a%00b.typ",
];

describe("file routes reject malformed percent-encoding with 400", () => {
  for (const bad of ["bad%E0%A4%A.typ", "%zz.typ", "50%.typ"]) {
    it(`GET shared/:token/files/${bad}`, async () => {
      const res = await request(server, "GET", `/api/shared/${shareToken}/files/${bad}`);
      expect(res.status).toBe(400);
      expect(res.json()).toEqual(INVALID);
    });
  }
});

describe("file routes reject traversal with 400", () => {
  for (const t of traversals) {
    it(`GET files/${t}`, async () => {
      expect400(await req("GET", `/api/projects/${P}/files/${t}`));
    });

    it(`GET download/${t}`, async () => {
      expect400(await req("GET", `/api/projects/${P}/download/${t}`));
    });

    it(`GET shared/:token/files/${t}`, async () => {
      expect400(await request(server, "GET", `/api/shared/${shareToken}/files/${t}`));
    });

    it(`PUT files/${t} does not write outside the project`, async () => {
      expect400(await req("PUT", `/api/projects/${P}/files/${t}`, { content: "pwned" }));
      expect(readFileSync(join(server.dataDir, "secret.txt"), "utf8")).toBe("TOP SECRET");
    });

    it(`DELETE files/${t} does not delete outside the project`, async () => {
      expect400(await req("DELETE", `/api/projects/${P}/files/${t}`));
      expect(existsSync(join(server.dataDir, "secret.txt"))).toBe(true);
    });
  }

  it("POST files with a traversal path (file) is 400 and writes nothing", async () => {
    expect400(await req("POST", `/api/projects/${P}/files`, { path: "../../created.typ", content: "x" }));
    expect(existsSync(join(server.dataDir, "created.typ"))).toBe(false);
  });

  it("POST files with a traversal path (directory) is 400 and creates nothing", async () => {
    expect400(
      await req("POST", `/api/projects/${P}/files`, { path: "../../createddir", isDirectory: true }),
    );
    expect(existsSync(join(server.dataDir, "createddir"))).toBe(false);
  });

  it("POST files with an absolute path is 400", async () => {
    expect400(await req("POST", `/api/projects/${P}/files`, { path: "/tmp/abs.typ", content: "x" }));
  });
});

describe("legitimate names keep working", () => {
  it("PUT then GET notes..old.typ round-trips with the name intact", async () => {
    const put = await req("PUT", `/api/projects/${P}/files/notes..old.typ`, { content: "hello dots" });
    expect(put.status).toBe(200);
    expect(put.json()).toEqual({ ok: true, path: "notes..old.typ" });

    const get = await req("GET", `/api/projects/${P}/files/notes..old.typ`);
    expect(get.status).toBe(200);
    expect(get.json()).toEqual({ path: "notes..old.typ", content: "hello dots" });

    const proj = await req("GET", `/api/projects/${P}`);
    const paths = proj.json<{ files: { path: string }[] }>().files.map((f) => f.path);
    expect(paths).toContain("notes..old.typ");
    expect(paths).not.toContain("notesold.typ");
  });

  it("POST creates a directory inside the project", async () => {
    const res = await req("POST", `/api/projects/${P}/files`, { path: "chapters", isDirectory: true });
    expect(res.status).toBe(201);
    expect(statSync(join(projectDir(server, P), "chapters")).isDirectory()).toBe(true);
  });
});
