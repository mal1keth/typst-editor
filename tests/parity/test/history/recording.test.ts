import { beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { addCollaborator, createProject, createUser, openDb, type Db } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, type TestServer } from "../../src/server.js";
import { sleep } from "../../src/util.js";
import { historyRows, waitForHistory, patch } from "../../src/history.js";

let server: TestServer;
let db: Db;
let U: string;
let W: string;

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
  U = createUser(db, "Hist User", { avatarUrl: "https://example.test/u.png" });
  W = createUser(db, "Writer");
});

async function asU(method: string, path: string, json?: unknown) {
  return request(server, method, path, { cookie: await authCookie(U), json });
}

describe("edit history recording", () => {
  it("saving a new file records a create diff", async () => {
    const P = createProject(server, db, U, {}, { name: "rec-create" });
    const res = await asU("PUT", `/api/projects/${P}/files/a.typ`, { content: "one\ntwo\n" });
    expect(res.status).toBe(200);
    await waitForHistory(db, P, 1);
    const rows = historyRows(db, P);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row).toMatchObject({ userId: U, source: "edit", summary: null });
    expect(row).toMatchObject({ path: "a.typ", diffType: "create", before: null, after: "one\ntwo\n" });
    const c = db.prepare("SELECT created_at FROM edit_history WHERE id = ?").pluck().get(row.id) as string;
    expect(c).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    const diff = patch("a.typ", "@@ -0,0 +1,2 @@\n+one\n+two\n");
    const g = row.groupId;

    const list = await asU("GET", `/api/projects/${P}/history`);
    expect(list.status).toBe(200);
    expect(list.json()).toEqual([
      {
        groupId: g,
        userId: U,
        displayName: "Hist User",
        others: [],
        avatarUrl: "https://example.test/u.png",
        source: "edit",
        summary: null,
        changedFiles: [{ path: "a.typ", diffType: "create" }],
        createdAt: c,
        lastEditAt: c,
      },
    ]);
    const group = await asU("GET", `/api/projects/${P}/history/group/${g}`);
    expect(group.status).toBe(200);
    expect(group.json()).toMatchObject({
      groupId: g,
      entries: [{ filePath: "a.typ", diffType: "create", unifiedDiff: diff, tooLarge: false }],
    });
    const file = await asU("GET", `/api/projects/${P}/history/file/a.typ`);
    expect(file.status).toBe(200);
    expect(file.json()).toEqual([
      {
        groupId: g,
        userId: U,
        displayName: "Hist User",
        others: [],
        avatarUrl: "https://example.test/u.png",
        source: "edit",
        diffType: "create",
        createdAt: c,
      },
    ]);
  });

  it("saving changed content records a modify diff", async () => {
    const P = createProject(server, db, U, { "main.typ": "= Hello" }, { name: "rec-modify" });
    const res = await asU("PUT", `/api/projects/${P}/files/main.typ`, { content: "= Hello world" });
    expect(res.status).toBe(200);
    await waitForHistory(db, P, 1);
    const rows = historyRows(db, P);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ diffType: "modify", before: "= Hello", after: "= Hello world" });
    const group = await asU("GET", `/api/projects/${P}/history/group/${rows[0].groupId}?path=main.typ`);
    expect(group.json<{ entries: { unifiedDiff: string }[] }>().entries.map((e) => e.unifiedDiff)).toEqual([
      patch(
        "main.typ",
        "@@ -1,1 +1,1 @@\n-= Hello\n\\ No newline at end of file\n+= Hello world\n\\ No newline at end of file\n",
      ),
    ]);
  });

  it("saving identical content records nothing", async () => {
    const P = createProject(server, db, U, { "same.typ": "x\n" }, { name: "rec-same" });
    const res = await asU("PUT", `/api/projects/${P}/files/same.typ`, { content: "x\n" });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true, path: "same.typ" });
    await sleep(2500);
    expect(historyRows(db, P)).toEqual([]);
  });

  it("creating a file records file_create in its own group", async () => {
    const P = createProject(server, db, U, {}, { name: "rec-file-create" });
    const r1 = await asU("POST", `/api/projects/${P}/files`, { path: "c.typ", content: "see\n" });
    expect(r1.status).toBe(201);
    await waitForHistory(db, P, 1);
    const r2 = await asU("POST", `/api/projects/${P}/files`, { path: "e.typ" });
    expect(r2.status).toBe(201);
    await waitForHistory(db, P, 2);
    const rows = historyRows(db, P);
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.source).toBe("file_create");
      expect(r.summary).toBeNull();
      expect(r.userId).toBe(U);
    }
    expect(rows[0].groupId).not.toBe(rows[1].groupId);
    expect(rows).toMatchObject([
      { path: "c.typ", diffType: "create", before: null, after: "see\n" },
      { path: "e.typ", diffType: "create", before: null, after: "" },
    ]);
  });

  it("creating a folder records nothing", async () => {
    const P = createProject(server, db, U, {}, { name: "rec-folder" });
    const res = await asU("POST", `/api/projects/${P}/files`, { path: "dir", isDirectory: true });
    expect(res.status).toBe(201);
    await sleep(2500);
    expect(historyRows(db, P)).toEqual([]);
  });

  it("deleting a file records file_delete with the old content", async () => {
    const P = createProject(server, db, U, { "a.typ": "one\nTWO\n" }, { name: "rec-delete" });
    const res = await asU("DELETE", `/api/projects/${P}/files/a.typ`);
    expect(res.status).toBe(200);
    await waitForHistory(db, P, 1);
    const rows = historyRows(db, P);
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toBe("file_delete");
    expect(rows[0]).toMatchObject({ path: "a.typ", diffType: "delete", before: "one\nTWO\n", after: null });
  });

  it("deleting a missing file still records a delete without a diff", async () => {
    const P = createProject(server, db, U, {}, { name: "rec-ghost" });
    const res = await asU("DELETE", `/api/projects/${P}/files/ghost.typ`);
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    await waitForHistory(db, P, 1);
    const rows = historyRows(db, P);
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toBe("file_delete");
    expect(rows[0]).toMatchObject({ path: "ghost.typ", diffType: "delete", before: null, after: null });
  });

  it("reads record nothing", async () => {
    const P = createProject(server, db, U, { "main.typ": "= R\n" }, { name: "rec-reads" });
    for (const path of [
      `/api/projects/${P}`,
      `/api/projects/${P}/files/main.typ`,
      `/api/projects/${P}/files-all`,
      `/api/projects/${P}/download/main.typ`,
      `/api/projects/${P}/history`,
    ]) {
      const res = await asU("GET", path);
      expect(res.status, path).toBe(200);
    }
    await sleep(2500);
    expect(historyRows(db, P)).toEqual([]);
  });

  it("a collaborator save is recorded under their name", async () => {
    const P = createProject(server, db, U, { "main.typ": "= A\n" }, { name: "rec-collab" });
    addCollaborator(db, P, W, "write");
    const res = await request(server, "PUT", `/api/projects/${P}/files/main.typ`, {
      cookie: await authCookie(W),
      json: { content: "= B\n" },
    });
    expect(res.status).toBe(200);
    await waitForHistory(db, P, 1);
    const rows = historyRows(db, P);
    expect(rows).toHaveLength(1);
    expect(rows[0].userId).toBe(W);
    const list = await asU("GET", `/api/projects/${P}/history`);
    expect(list.status).toBe(200);
    const body = list.json<unknown[]>();
    expect(body[0]).toMatchObject({
      userId: W,
      displayName: "Writer",
      avatarUrl: null,
      source: "edit",
      summary: null,
      changedFiles: [{ path: "main.typ", diffType: "modify" }],
    });
  });

  it("nested and encoded paths are stored decoded", async () => {
    const P = createProject(server, db, U, {}, { name: "rec-nested" });
    const res = await asU("PUT", `/api/projects/${P}/files/notes/a%20b.typ`, { content: "x\n" });
    expect(res.status).toBe(200);
    await waitForHistory(db, P, 1);
    expect(historyRows(db, P)).toMatchObject([{ path: "notes/a b.typ", after: "x\n" }]);
  });
});
