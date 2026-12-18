import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import {
  addCollaborator,
  createProject,
  createShareLink,
  createUser,
  openDb,
  projectDir,
  type Db,
} from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

const PROJECT_KEYS = [
  "copiedFromTemplate",
  "createdAt",
  "githubBranch",
  "githubLastSyncSha",
  "githubRepoFullName",
  "id",
  "isTemplate",
  "mainFile",
  "name",
  "ownerId",
  "templateCategory",
  "templateDescription",
  "templateOrder",
  "templateSlug",
  "templateUpdated",
  "updatedAt",
];
const SQLITE_TS = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const PNG10 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);

interface FileEntry {
  path: string;
  isDirectory: boolean;
  sizeBytes: number;
}
const byPath = (a: { path: string }, b: { path: string }) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let server: TestServer;
let db: Db;
let O: string, A: string, W: string, V: string, L: string, M: string, U: string;
let cO: string, cA: string, cL: string, cM: string, cU: string;

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
  O = createUser(db, "Owner");
  A = createUser(db, "Admin");
  W = createUser(db, "Writer");
  V = createUser(db, "Other owner");
  L = createUser(db, "Lister");
  M = createUser(db, "Copier");
  U = createUser(db, "Newcomer");
  cO = await authCookie(O);
  cA = await authCookie(A);
  cL = await authCookie(L);
  cM = await authCookie(M);
  cU = await authCookie(U);
  void W;
});

afterAll(async () => {
  db.close();
  await stopAll();
});

const count = (sql: string, ...args: unknown[]) =>
  (db.prepare(sql).get(...args) as { n: number }).n;

describe("POST /api/projects", () => {
  it("creates a project with a starter main file", async () => {
    const res = await request(server, "POST", "/api/projects", {
      cookie: cO,
      json: { name: "  My paper  " },
    });
    expect(res.status).toBe(201);
    const body = res.json<Record<string, unknown>>();
    expect(Object.keys(body).sort()).toEqual(PROJECT_KEYS);
    expect(body.id).toMatch(/^[A-Za-z0-9_-]{21}$/);
    expect(body.name).toBe("My paper");
    expect(body.ownerId).toBe(O);
    expect(body.mainFile).toBe("main.typ");
    expect(body.githubRepoFullName).toBeNull();
    expect(body.githubBranch).toBe("main");
    expect(body.githubLastSyncSha).toBeNull();
    expect(body.isTemplate).toBe(false);
    for (const k of [
      "templateSlug",
      "templateCategory",
      "templateDescription",
      "templateOrder",
      "templateUpdated",
      "copiedFromTemplate",
    ]) {
      expect(body[k]).toBeNull();
    }
    expect(body.createdAt).toMatch(SQLITE_TS);
    expect(body.updatedAt).toMatch(SQLITE_TS);
    const id = body.id as string;
    const mainPath = path.join(projectDir(server, id), "main.typ");
    expect(existsSync(mainPath)).toBe(true);
    expect(readFileSync(mainPath, "utf8")).toContain('text(size: 17.28pt, "My paper")');
    expect(
      db.prepare("SELECT path, is_directory FROM project_files WHERE project_id = ?").all(id),
    ).toEqual([{ path: "main.typ", is_directory: 0 }]);
  });

  it("honours mainFile", async () => {
    const res = await request(server, "POST", "/api/projects", {
      cookie: cO,
      json: { name: "Doc", mainFile: "doc.typ" },
    });
    expect(res.status).toBe(201);
    const body = res.json<{ id: string; mainFile: string }>();
    expect(body.mainFile).toBe("doc.typ");
    expect(existsSync(path.join(projectDir(server, body.id), "doc.typ"))).toBe(true);
    expect(existsSync(path.join(projectDir(server, body.id), "main.typ"))).toBe(false);
  });

  it("requires a name", async () => {
    const countSql = "SELECT COUNT(*) AS n FROM projects WHERE owner_id = ?";
    const before = count(countSql, O);
    for (const json of [{}, { name: "   " }]) {
      const res = await request(server, "POST", "/api/projects", { cookie: cO, json });
      expect(res.status).toBe(400);
      expect(res.json()).toEqual({ error: "Name is required" });
    }
    expect(count(countSql, O)).toBe(before);
  });
});

describe("GET /api/projects/:id", () => {
  it("returns the row and the file tree", async () => {
    const p1 = createProject(
      server,
      db,
      O,
      { "main.typ": "= Hi\n", "chapters/one.typ": "one\n", "img/logo.png": PNG10 },
      { name: "Tree" },
    );
    const res = await request(server, "GET", `/api/projects/${p1}`, { cookie: cO });
    expect(res.status).toBe(200);
    const body = res.json<Record<string, unknown> & { files: FileEntry[] }>();
    expect(Object.keys(body).sort()).toEqual([...PROJECT_KEYS, "files"].sort());
    expect(body.name).toBe("Tree");
    expect([...body.files].sort(byPath)).toEqual([
      { path: "chapters", isDirectory: true, sizeBytes: 0 },
      { path: "chapters/one.typ", isDirectory: false, sizeBytes: 4 },
      { path: "img", isDirectory: true, sizeBytes: 0 },
      { path: "img/logo.png", isDirectory: false, sizeBytes: 10 },
      { path: "main.typ", isDirectory: false, sizeBytes: 5 },
    ]);
  });

  it("a project without files has an empty tree", async () => {
    const id = createProject(server, db, O, {}, { name: "Empty" });
    const res = await request(server, "GET", `/api/projects/${id}`, { cookie: cO });
    expect(res.status).toBe(200);
    expect(res.json<{ files: unknown[] }>().files).toEqual([]);
  });

  it("an unknown project is 404", async () => {
    const res = await request(server, "GET", "/api/projects/doesNotExist123", { cookie: cO });
    expect(res.status).toBe(404);
    expect(res.json()).toEqual({ error: "Project not found" });
  });
});

describe("PATCH /api/projects/:id", () => {
  let p2: string;

  it("renames and sets mainFile", async () => {
    p2 = createProject(server, db, O, { "main.typ": "x" }, { name: "Old" });
    const res = await request(server, "PATCH", `/api/projects/${p2}`, {
      cookie: cO,
      json: { name: "  Renamed  " },
    });
    expect(res.status).toBe(200);
    const body = res.json<Record<string, unknown>>();
    expect(Object.keys(body).sort()).toEqual(PROJECT_KEYS);
    expect(body.name).toBe("Renamed");
    expect(body.updatedAt).toMatch(ISO_TS);
    expect(db.prepare("SELECT name, updated_at FROM projects WHERE id = ?").get(p2)).toEqual({
      name: "Renamed",
      updated_at: body.updatedAt,
    });

    const res2 = await request(server, "PATCH", `/api/projects/${p2}`, {
      cookie: cO,
      json: { mainFile: "nope.typ" },
    });
    expect(res2.status).toBe(200);
    const body2 = res2.json<Record<string, unknown>>();
    expect(body2.mainFile).toBe("nope.typ");
    expect(body2.name).toBe("Renamed");
  });

  it("an empty or no-op body changes nothing", async () => {
    const p3 = createProject(server, db, O, { "main.typ": "x" }, { name: "Same" });
    const got = await request(server, "GET", `/api/projects/${p3}`, { cookie: cO });
    const { files: _files, ...before } = got.json<Record<string, unknown>>();
    void _files;
    for (const json of [{}, { name: "" }]) {
      const res = await request(server, "PATCH", `/api/projects/${p3}`, { cookie: cO, json });
      expect(res.status).toBe(200);
      const body = res.json<Record<string, unknown>>();
      expect(body).toEqual(before);
      expect(body.updatedAt).toMatch(SQLITE_TS);
    }
  });

  it("only the owner may update", async () => {
    addCollaborator(db, p2, A, "admin");
    const res = await request(server, "PATCH", `/api/projects/${p2}`, {
      cookie: cA,
      json: { name: "x" },
    });
    expect(res.status).toBe(403);
    expect(res.json()).toEqual({ error: "Owner access required" });
    expect(db.prepare("SELECT name FROM projects WHERE id = ?").get(p2)).toEqual({
      name: "Renamed",
    });
  });
});

describe("DELETE /api/projects/:id", () => {
  it("deletes the project, its folder and its rows", async () => {
    const created = await request(server, "POST", "/api/projects", {
      cookie: cO,
      json: { name: "Doomed" },
    });
    const p4 = created.json<{ id: string }>().id;
    addCollaborator(db, p4, W, "write");
    addCollaborator(db, p4, A, "admin");
    createShareLink(db, p4, O);
    const put = await request(server, "PUT", `/api/projects/${p4}/files/main.typ`, {
      cookie: cO,
      json: { content: "changed\n" },
    });
    expect(put.status).toBe(200);

    const histSql = "SELECT COUNT(*) AS n FROM edit_history WHERE project_id = ?";
    const deadline = Date.now() + 2000;
    while (count(histSql, p4) < 1 && Date.now() < deadline) await sleep(25);
    expect(count(histSql, p4)).toBeGreaterThanOrEqual(1);
    const historyIds = (
      db.prepare("SELECT id FROM edit_history WHERE project_id = ?").all(p4) as { id: string }[]
    ).map((r) => r.id);

    const denied = await request(server, "DELETE", `/api/projects/${p4}`, { cookie: cA });
    expect(denied.status).toBe(403);
    expect(denied.json()).toEqual({ error: "Owner access required" });

    const del = await request(server, "DELETE", `/api/projects/${p4}`, { cookie: cO });
    expect(del.status).toBe(200);
    expect(del.json()).toEqual({ ok: true });
    expect(existsSync(projectDir(server, p4))).toBe(false);

    const after = await request(server, "GET", `/api/projects/${p4}`, { cookie: cO });
    expect(after.status).toBe(404);
    expect(after.json()).toEqual({ error: "Project not found" });

    expect(count("SELECT COUNT(*) AS n FROM projects WHERE id = ?", p4)).toBe(0);
    for (const table of ["project_files", "collaborators", "share_links", "edit_history"]) {
      expect(count(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`, p4)).toBe(0);
    }
    for (const hid of historyIds) {
      expect(
        count("SELECT COUNT(*) AS n FROM edit_history_files WHERE history_id = ?", hid),
      ).toBe(0);
    }
  });
});

describe("GET /api/projects", () => {
  it("a new user has no projects", async () => {
    const res = await request(server, "GET", "/api/projects", { cookie: cU });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ owned: [], collaborated: [] });
  });

  it("lists owned and collaborated projects with roles", async () => {
    const l1 = createProject(server, db, L, {}, { name: "Mine" });
    const v1 = createProject(server, db, V, {}, { name: "V1" });
    const v2 = createProject(server, db, V, {}, { name: "V2" });
    const v3 = createProject(server, db, V, {}, { name: "V3" });
    addCollaborator(db, v1, L, "write");
    addCollaborator(db, v2, L, "read");
    addCollaborator(db, v3, L, "admin");
    const res = await request(server, "GET", "/api/projects", { cookie: cL });
    expect(res.status).toBe(200);
    const body = res.json<{
      owned: (Record<string, unknown> & { id: string; role: string })[];
      collaborated: (Record<string, unknown> & { id: string; role: string })[];
    }>();
    expect(body.owned).toHaveLength(1);
    expect(body.owned[0]!.id).toBe(l1);
    expect(body.owned[0]!.role).toBe("owner");
    const roles = new Map([
      [v1, "write"],
      [v2, "read"],
      [v3, "admin"],
    ]);
    const collab = [...body.collaborated].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    expect(collab.map((p) => p.id)).toEqual([v1, v2, v3].sort());
    for (const p of collab) expect(p.role).toBe(roles.get(p.id));
    const keys = [...PROJECT_KEYS, "copiedFromTemplateName", "role"].sort();
    for (const p of [...body.owned, ...body.collaborated]) {
      expect(Object.keys(p).sort()).toEqual(keys);
    }
  });

  it("names the template a project was copied from", async () => {
    createProject(
      server,
      db,
      V,
      {},
      { name: "Essay Template", isTemplate: false, templateSlug: "parity-essay" },
    );
    const m1 = createProject(server, db, M, {}, { name: "Plain" });
    const m2 = createProject(server, db, M, {}, { name: "Copy" });
    const m3 = createProject(server, db, M, {}, { name: "Orphan copy" });
    const upd = db.prepare("UPDATE projects SET copied_from_template = ? WHERE id = ?");
    upd.run("parity-essay", m2);
    upd.run("parity-gone", m3);
    const res = await request(server, "GET", "/api/projects", { cookie: cM });
    expect(res.status).toBe(200);
    const body = res.json<{
      owned: { id: string; copiedFromTemplate: string | null; copiedFromTemplateName: string | null }[];
      collaborated: unknown[];
    }>();
    expect(body.owned).toHaveLength(3);
    expect(body.collaborated).toEqual([]);
    const byId = new Map(body.owned.map((p) => [p.id, p]));
    expect(byId.get(m2)!.copiedFromTemplate).toBe("parity-essay");
    expect(byId.get(m2)!.copiedFromTemplateName).toBe("Essay Template");
    expect(byId.get(m3)!.copiedFromTemplateName).toBeNull();
    expect(byId.get(m1)!.copiedFromTemplate).toBeNull();
    expect(byId.get(m1)!.copiedFromTemplateName).toBeNull();
  });

  it("requires a session", async () => {
    const res = await request(server, "GET", "/api/projects");
    expect(res.status).toBe(401);
    expect(res.json()).toEqual({ error: "Unauthorized" });
  });
});
