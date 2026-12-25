import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { createGuest, createUser, openDb, projectDir, type Db } from "../../src/db.js";
import { request, type Res } from "../../src/http.js";
import { startServer, type TestServer } from "../../src/server.js";
import { makeTemplate, copyAsNewGuest } from "../../src/templates.js";

const MAIN = '#import "lib.typ": *\n= Invoice';

let server: TestServer;
let db: Db;
let owner: string;

function row(id: string): Record<string, unknown> | undefined {
  return db.prepare("SELECT * FROM projects WHERE id=?").get(id) as Record<string, unknown> | undefined;
}

function readFile(projectId: string, path: string): string | null {
  const p = join(projectDir(server, projectId), path);
  return existsSync(p) ? readFileSync(p, "utf8") : null;
}

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
  owner = createUser(db, "Template owner");
});

describe("isolation between visitors", () => {
  it("guest A cannot GET, PUT or delete guest B's copy over HTTP (403/404)", async () => {
    const t = makeTemplate(server, db, owner);
    const a = await copyAsNewGuest(server, db, t.slug);
    const b = await copyAsNewGuest(server, db, t.slug);
    expect(a.userId).not.toBe(b.userId);

    const base = "/api/projects/" + b.projectId;
    const asA = (method: string, path: string, json?: unknown): Promise<Res> =>
      request(server, method, path, { cookie: a.cookie, json });
    const attempts: Array<[string, () => Promise<Res>]> = [
      ["GET project", () => asA("GET", base)],
      ["GET files-all", () => asA("GET", base + "/files-all")],
      ["GET file", () => asA("GET", base + "/files/main.typ")],
      ["GET download", () => asA("GET", base + "/download/main.typ")],
      ["GET history", () => asA("GET", base + "/history")],
      ["PUT file", () => asA("PUT", base + "/files/main.typ", { content: "= Taken over" })],
      ["POST file", () => asA("POST", base + "/files", { path: "evil.typ", content: "x" })],
      ["PATCH project", () => asA("PATCH", base, { name: "Mine" })],
      ["DELETE file", () => asA("DELETE", base + "/files/main.typ")],
      ["DELETE project", () => asA("DELETE", base)],
    ];
    for (const [name, send] of attempts) {
      const res = await send();
      expect([403, 404], name).toContain(res.status);
    }

    expect(readFile(b.projectId, "main.typ")).toBe(MAIN);
    expect(readFile(b.projectId, "evil.typ")).toBeNull();
    expect(row(b.projectId)).toMatchObject({ owner_id: b.userId, name: t.name });

    const listRes = await request(server, "GET", "/api/projects", { cookie: a.cookie });
    const list = listRes.json<{ owned: Array<{ id: string }>; collaborated: unknown[] }>();
    expect(list.owned.map((p) => p.id)).toEqual([a.projectId]);
    expect(list.collaborated).toEqual([]);
  });

  it("PUT to a template project's file by a non-owner is refused", async () => {
    const t = makeTemplate(server, db, owner);
    const guest = createGuest(db);
    const user = createUser(db, "Real");
    const url = "/api/projects/" + t.id + "/files/main.typ";

    for (const cookie of [await authCookie(guest), await authCookie(user)]) {
      const res = await request(server, "PUT", url, { cookie, json: { content: "= Defaced" } });
      expect(res.status).toBe(403);
    }
    const anon = await request(server, "PUT", url, { json: { content: "= Defaced" } });
    expect(anon.status).toBe(401);

    expect(readFile(t.id, "main.typ")).toBe(MAIN);
    const size = db
      .prepare("SELECT size_bytes FROM project_files WHERE project_id=? AND path='main.typ'")
      .get(t.id) as { size_bytes: number };
    expect(size.size_bytes).toBe(Buffer.byteLength(MAIN));
  });
});
