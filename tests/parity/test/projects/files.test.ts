import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { createProject, createUser, openDb, projectDir, type Db } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

const PNG10 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
const PDF6 = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]);

interface FileEntry {
  path: string;
  isDirectory: boolean;
  sizeBytes: number;
}
interface FileRow {
  path: string;
  is_directory: number;
  size_bytes: number;
}
const byPath = (a: { path: string }, b: { path: string }) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

let server: TestServer;
let db: Db;
let O: string;
let cO: string;
let F: string;
let dir: string;
let base: string;

const fileRow = (p: string) =>
  db
    .prepare("SELECT path, is_directory, size_bytes FROM project_files WHERE project_id = ? AND path = ?")
    .get(F, p) as FileRow | undefined;

async function listFiles(): Promise<FileEntry[]> {
  const res = await request(server, "GET", base, { cookie: cO });
  expect(res.status).toBe(200);
  return res.json<{ files: FileEntry[] }>().files.sort(byPath);
}

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
  O = createUser(db, "Owner");
  cO = await authCookie(O);
  F = createProject(
    server,
    db,
    O,
    { "main.typ": "= Hi\n", "chapters/one.typ": "one\n", "img/logo.png": PNG10, "doc.PDF": PDF6 },
    { name: "Files" },
  );
  dir = projectDir(server, F);
  base = `/api/projects/${F}`;
});

afterAll(async () => {
  db.close();
  await stopAll();
});

describe("file read, save, create and delete", () => {
  it("GET returns text files as JSON", async () => {
    const res = await request(server, "GET", `${base}/files/main.typ`, { cookie: cO });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.json()).toEqual({ path: "main.typ", content: "= Hi\n" });

    for (const url of [`${base}/files/chapters/one.typ`, `${base}/files/chapters%2Fone.typ`]) {
      const r = await request(server, "GET", url, { cookie: cO });
      expect(r.status).toBe(200);
      expect(r.json()).toEqual({ path: "chapters/one.typ", content: "one\n" });
    }
  });

  it("GET returns binary extensions as raw bytes", async () => {
    const png = await request(server, "GET", `${base}/files/img/logo.png`, { cookie: cO });
    expect(png.status).toBe(200);
    expect(png.headers["content-type"]).toBe("application/octet-stream");
    expect(png.body.equals(PNG10)).toBe(true);

    const pdf = await request(server, "GET", `${base}/files/doc.PDF`, { cookie: cO });
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/octet-stream");
    expect(pdf.body.equals(PDF6)).toBe(true);
  });

  it("GET of a missing file is 404", async () => {
    for (const name of ["nope.typ", "nope.png"]) {
      const res = await request(server, "GET", `${base}/files/${name}`, { cookie: cO });
      expect(res.status).toBe(404);
      expect(res.json()).toEqual({ error: "File not found" });
    }
  });

  it("an empty file path is 400", async () => {
    const url = `${base}/files/`;
    const get = await request(server, "GET", url, { cookie: cO });
    const put = await request(server, "PUT", url, { cookie: cO, json: { content: "x" } });
    const del = await request(server, "DELETE", url, { cookie: cO });
    const dl = await request(server, "GET", `${base}/download/`, { cookie: cO });
    for (const res of [get, put, del, dl]) {
      expect(res.status).toBe(400);
      expect(res.json()).toEqual({ error: "File path required" });
    }
  });

  it("PUT writes a file and creates parent folders", async () => {
    const res = await request(server, "PUT", `${base}/files/deep/er/new.typ`, {
      cookie: cO,
      json: { content: "new\n" },
    });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true, path: "deep/er/new.typ" });
    expect(readFileSync(join(dir, "deep/er/new.typ"), "utf8")).toBe("new\n");

    const files = await listFiles();
    expect(files).toContainEqual({ path: "deep", isDirectory: true, sizeBytes: 0 });
    expect(files).toContainEqual({ path: "deep/er", isDirectory: true, sizeBytes: 0 });
    expect(fileRow("deep/er/new.typ")).toEqual({
      path: "deep/er/new.typ",
      is_directory: 0,
      size_bytes: 4,
    });
  });

  it("PUT overwrites and keeps one metadata row", async () => {
    const res = await request(server, "PUT", `${base}/files/deep/er/new.typ`, {
      cookie: cO,
      json: { content: "newer\n" },
    });
    expect(res.status).toBe(200);
    expect(readFileSync(join(dir, "deep/er/new.typ"), "utf8")).toBe("newer\n");
    const count = db
      .prepare("SELECT COUNT(*) AS n FROM project_files WHERE project_id = ? AND path = ?")
      .get(F, "deep/er/new.typ") as { n: number };
    expect(count.n).toBe(1);
    expect(fileRow("deep/er/new.typ")?.size_bytes).toBe(6);

    const euro = await request(server, "PUT", `${base}/files/euro.typ`, {
      cookie: cO,
      json: { content: "€" },
    });
    expect(euro.status).toBe(200);
    expect(fileRow("euro.typ")?.size_bytes).toBe(3);

    const emptied = await request(server, "PUT", `${base}/files/emptied.typ`, {
      cookie: cO,
      json: { content: "" },
    });
    expect(emptied.status).toBe(200);
    expect(readFileSync(join(dir, "emptied.typ"), "utf8")).toBe("");
  });

  it("encoded names are decoded exactly once", async () => {
    const cases: [string, string][] = [
      ["a%20b.typ", "a b.typ"],
      ["a%23b.typ", "a#b.typ"],
      ["a+b.typ", "a+b.typ"],
      ["%E2%82%AC.typ", "€.typ"],
      ["%2541.typ", "%41.typ"],
    ];
    for (const [enc, name] of cases) {
      const put = await request(server, "PUT", `${base}/files/${enc}`, {
        cookie: cO,
        json: { content: name },
      });
      expect(put.status).toBe(200);
      expect(put.json()).toEqual({ ok: true, path: name });
      expect(readFileSync(join(dir, name), "utf8")).toBe(name);
      const get = await request(server, "GET", `${base}/files/${enc}`, { cookie: cO });
      expect(get.status).toBe(200);
      expect(get.json()).toEqual({ path: name, content: name });
    }
  });

  it("POST creates a file at the trimmed path", async () => {
    const res = await request(server, "POST", `${base}/files`, {
      cookie: cO,
      json: { path: "  posted.typ  ", content: "p\n" },
    });
    expect(res.status).toBe(201);
    expect(res.json()).toEqual({ ok: true, path: "posted.typ" });
    expect(readFileSync(join(dir, "posted.typ"), "utf8")).toBe("p\n");
    expect(fileRow("posted.typ")?.is_directory).toBe(0);

    const blank = await request(server, "POST", `${base}/files`, {
      cookie: cO,
      json: { path: "blank.typ" },
    });
    expect(blank.status).toBe(201);
    expect(blank.json()).toEqual({ ok: true, path: "blank.typ" });
    expect(readFileSync(join(dir, "blank.typ"), "utf8")).toBe("");
  });

  it("POST creates folders recursively", async () => {
    const res = await request(server, "POST", `${base}/files`, {
      cookie: cO,
      json: { path: "a/b/c", isDirectory: true },
    });
    expect(res.status).toBe(201);
    expect(res.json()).toEqual({ ok: true, path: "a/b/c" });
    expect(statSync(join(dir, "a/b/c")).isDirectory()).toBe(true);
    expect(await listFiles()).toContainEqual({ path: "a/b/c", isDirectory: true, sizeBytes: 0 });
    expect(fileRow("a/b/c")?.is_directory).toBe(1);
  });

  it("POST without a path is 400", async () => {
    for (const json of [{}, { path: "   " }, { path: "", isDirectory: true }]) {
      const res = await request(server, "POST", `${base}/files`, { cookie: cO, json });
      expect(res.status).toBe(400);
      expect(res.json()).toEqual({ error: "Path is required" });
    }
  });

  it("DELETE removes a file but not its folder", async () => {
    const put = await request(server, "PUT", `${base}/files/gone.typ`, {
      cookie: cO,
      json: { content: "g" },
    });
    expect(put.status).toBe(200);
    const del = await request(server, "DELETE", `${base}/files/gone.typ`, { cookie: cO });
    expect(del.status).toBe(200);
    expect(del.json()).toEqual({ ok: true });
    expect(existsSync(join(dir, "gone.typ"))).toBe(false);
    expect(fileRow("gone.typ")).toBeUndefined();
    const get = await request(server, "GET", `${base}/files/gone.typ`, { cookie: cO });
    expect(get.status).toBe(404);

    const one = await request(server, "DELETE", `${base}/files/chapters/one.typ`, { cookie: cO });
    expect(one.status).toBe(200);
    expect(statSync(join(dir, "chapters")).isDirectory()).toBe(true);
  });

  it("DELETE of a missing file is still 200", async () => {
    const res = await request(server, "DELETE", `${base}/files/ghost.typ`, { cookie: cO });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });
});
