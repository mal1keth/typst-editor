import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { addCollaborator, createProject, createUser, openDb, type Db } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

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

afterAll(async () => {
  db.close();
  await stopAll();
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHistory(projectId: string, n: number): Promise<void> {
  const deadline = Date.now() + 2000;
  for (;;) {
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM edit_history WHERE project_id = ?")
      .get(projectId) as { n: number };
    if (row.n >= n) return;
    if (Date.now() > deadline) throw new Error(`history for ${projectId} never reached ${n} rows`);
    await sleep(25);
  }
}

function patch(p: string, hunks: string): string {
  return "Index: " + p + "\n" + "=".repeat(67) + "\n--- " + p + "\t\n+++ " + p + "\t\n" + hunks;
}

interface HistoryRow {
  id: string;
  user_id: string;
  source: string;
  summary: string | null;
  group_id: string;
  created_at: string;
}

interface FileRow {
  history_id: string;
  file_path: string;
  diff_type: string;
  unified_diff: string | null;
}

function historyRows(P: string): HistoryRow[] {
  return db
    .prepare(
      "SELECT id, user_id, source, summary, group_id, created_at FROM edit_history WHERE project_id = ? ORDER BY created_at, rowid",
    )
    .all(P) as HistoryRow[];
}

function fileRows(P: string): FileRow[] {
  return db
    .prepare(
      "SELECT f.history_id, f.file_path, f.diff_type, f.unified_diff FROM edit_history_files f JOIN edit_history h ON f.history_id = h.id WHERE h.project_id = ? ORDER BY h.created_at, h.rowid",
    )
    .all(P) as FileRow[];
}

async function asU(method: string, path: string, json?: unknown) {
  return request(server, method, path, { cookie: await authCookie(U), json });
}

describe("edit history recording", () => {
  it("saving a new file records a create diff", async () => {
    const P = createProject(server, db, U, {}, { name: "rec-create" });
    const res = await asU("PUT", `/api/projects/${P}/files/a.typ`, { content: "one\ntwo\n" });
    expect(res.status).toBe(200);
    await waitForHistory(P, 1);
    const rows = historyRows(P);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.user_id).toBe(U);
    expect(row.source).toBe("edit");
    expect(row.summary).toBeNull();
    expect(row.created_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    const diff = patch("a.typ", "@@ -0,0 +1,2 @@\n+one\n+two\n");
    expect(fileRows(P)).toEqual([
      { history_id: row.id, file_path: "a.typ", diff_type: "create", unified_diff: diff },
    ]);
    const g = row.group_id;
    const c = row.created_at;

    const list = await asU("GET", `/api/projects/${P}/history`);
    expect(list.status).toBe(200);
    expect(list.json()).toEqual([
      {
        groupId: g,
        userId: U,
        displayName: "Hist User",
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
    expect(group.json()).toEqual({
      groupId: g,
      entries: [{ filePath: "a.typ", diffType: "create", unifiedDiff: diff }],
    });
    const file = await asU("GET", `/api/projects/${P}/history/file/a.typ`);
    expect(file.status).toBe(200);
    expect(file.json()).toEqual([
      {
        groupId: g,
        userId: U,
        displayName: "Hist User",
        avatarUrl: "https://example.test/u.png",
        source: "edit",
        diffType: "create",
        unifiedDiff: diff,
        createdAt: c,
      },
    ]);
  });

  it("saving changed content records a modify diff", async () => {
    const P = createProject(server, db, U, { "main.typ": "= Hello" }, { name: "rec-modify" });
    const res = await asU("PUT", `/api/projects/${P}/files/main.typ`, { content: "= Hello world" });
    expect(res.status).toBe(200);
    await waitForHistory(P, 1);
    expect(historyRows(P)).toHaveLength(1);
    const files = fileRows(P);
    expect(files).toHaveLength(1);
    expect(files[0].diff_type).toBe("modify");
    expect(files[0].unified_diff).toBe(
      patch(
        "main.typ",
        "@@ -1,1 +1,1 @@\n-= Hello\n\\ No newline at end of file\n+= Hello world\n\\ No newline at end of file\n",
      ),
    );
  });

  it("saving identical content records nothing", async () => {
    const P = createProject(server, db, U, { "same.typ": "x\n" }, { name: "rec-same" });
    const res = await asU("PUT", `/api/projects/${P}/files/same.typ`, { content: "x\n" });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true, path: "same.typ" });
    await sleep(2500);
    expect(historyRows(P)).toEqual([]);
  });

  it("creating a file records file_create in its own group", async () => {
    const P = createProject(server, db, U, {}, { name: "rec-file-create" });
    const r1 = await asU("POST", `/api/projects/${P}/files`, { path: "c.typ", content: "see\n" });
    expect(r1.status).toBe(201);
    await waitForHistory(P, 1);
    const r2 = await asU("POST", `/api/projects/${P}/files`, { path: "e.typ" });
    expect(r2.status).toBe(201);
    await waitForHistory(P, 2);
    const rows = historyRows(P);
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.source).toBe("file_create");
      expect(r.summary).toBeNull();
      expect(r.user_id).toBe(U);
    }
    expect(rows[0].group_id).not.toBe(rows[1].group_id);
    const byPath = new Map(fileRows(P).map((f) => [f.file_path, f]));
    expect(byPath.size).toBe(2);
    expect(byPath.get("c.typ")).toMatchObject({
      diff_type: "create",
      unified_diff: patch("c.typ", "@@ -0,0 +1,1 @@\n+see\n"),
    });
    expect(byPath.get("e.typ")).toMatchObject({
      diff_type: "create",
      unified_diff: patch("e.typ", ""),
    });
  });

  it("creating a folder records nothing", async () => {
    const P = createProject(server, db, U, {}, { name: "rec-folder" });
    const res = await asU("POST", `/api/projects/${P}/files`, { path: "dir", isDirectory: true });
    expect(res.status).toBe(201);
    await sleep(2500);
    expect(historyRows(P)).toEqual([]);
  });

  it("deleting a file records file_delete with the old content", async () => {
    const P = createProject(server, db, U, { "a.typ": "one\nTWO\n" }, { name: "rec-delete" });
    const res = await asU("DELETE", `/api/projects/${P}/files/a.typ`);
    expect(res.status).toBe(200);
    await waitForHistory(P, 1);
    const rows = historyRows(P);
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toBe("file_delete");
    const files = fileRows(P);
    expect(files).toHaveLength(1);
    expect(files[0].diff_type).toBe("delete");
    expect(files[0].unified_diff).toBe(patch("a.typ", "@@ -1,2 +0,0 @@\n-one\n-TWO\n"));
  });

  it("deleting a missing file still records a delete without a diff", async () => {
    const P = createProject(server, db, U, {}, { name: "rec-ghost" });
    const res = await asU("DELETE", `/api/projects/${P}/files/ghost.typ`);
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    await waitForHistory(P, 1);
    const rows = historyRows(P);
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toBe("file_delete");
    expect(fileRows(P)).toEqual([
      { history_id: rows[0].id, file_path: "ghost.typ", diff_type: "delete", unified_diff: null },
    ]);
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
    expect(historyRows(P)).toEqual([]);
  });

  it("a collaborator save is recorded under their name", async () => {
    const P = createProject(server, db, U, { "main.typ": "= A\n" }, { name: "rec-collab" });
    addCollaborator(db, P, W, "write");
    const res = await request(server, "PUT", `/api/projects/${P}/files/main.typ`, {
      cookie: await authCookie(W),
      json: { content: "= B\n" },
    });
    expect(res.status).toBe(200);
    await waitForHistory(P, 1);
    const rows = historyRows(P);
    expect(rows).toHaveLength(1);
    expect(rows[0].user_id).toBe(W);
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
    await waitForHistory(P, 1);
    const files = fileRows(P);
    expect(files).toHaveLength(1);
    expect(files[0].file_path).toBe("notes/a b.typ");
    expect(files[0].unified_diff).toBe(patch("notes/a b.typ", "@@ -0,0 +1,1 @@\n+x\n"));
  });
});
