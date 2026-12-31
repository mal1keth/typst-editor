import { beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { addCollaborator, createProject, createUser, openDb, type Db } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, type TestServer } from "../../src/server.js";
import { historyRows, keptText, waitForHistory, patch } from "../../src/history.js";

let server: TestServer;
let db: Db;
let U: string;
let W: string;

interface Group {
  groupId: string;
  userId: string | null;
  displayName: string;
  avatarUrl: string | null;
  source: string;
  summary: string | null;
  changedFiles: { path: string; diffType: string }[];
  createdAt: string;
  lastEditAt: string;
}

interface DbRow {
  id: string;
  group_id: string;
  created_at: string;
}

function shift(P: string, minutes: number): void {
  db.prepare(
    "UPDATE edit_history SET created_at = datetime(created_at, ?1), last_edit_at = datetime(last_edit_at, ?1) WHERE project_id = ?2",
  ).run({ 1: `-${minutes} minutes`, 2: P });
}

function rows(P: string): DbRow[] {
  return db
    .prepare(
      "SELECT id, group_id, created_at FROM edit_history WHERE project_id = ? ORDER BY created_at, rowid",
    )
    .all(P) as DbRow[];
}

async function put(P: string, path: string, content: string, user = U): Promise<void> {
  const res = await request(server, "PUT", `/api/projects/${P}/files/${path}`, {
    cookie: await authCookie(user),
    json: { content },
  });
  expect(res.status).toBe(200);
}

async function history(P: string, query = ""): Promise<Group[]> {
  const res = await request(server, "GET", `/api/projects/${P}/history${query}`, {
    cookie: await authCookie(U),
  });
  expect(res.status).toBe(200);
  return res.json<Group[]>();
}

async function getJson<T>(path: string): Promise<T> {
  const res = await request(server, "GET", path, { cookie: await authCookie(U) });
  expect(res.status).toBe(200);
  return res.json<T>();
}

function newProject(): string {
  return createProject(server, db, U, {});
}

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
  U = createUser(db, "Hist User", { avatarUrl: "https://example.test/u.png" });
  W = createUser(db, "Writer");
});

describe("history grouping", () => {
  it("edits by one user within five minutes share a group", async () => {
    const P = newProject();
    await put(P, "a.typ", "one\ntwo\n");
    await put(P, "b.typ", "bee\n");
    const h = await history(P);
    expect(h).toHaveLength(1);
    const g = h[0]!;
    expect(Object.keys(g).sort()).toEqual([
      "avatarUrl",
      "changedFiles",
      "createdAt",
      "displayName",
      "groupId",
      "lastEditAt",
      "others",
      "source",
      "summary",
      "userId",
    ]);
    expect(g.source).toBe("edit");
    expect(g.summary).toBeNull();
    expect(g.userId).toBe(U);
    expect(g.displayName).toBe("Hist User");
    expect(g.avatarUrl).toBe("https://example.test/u.png");
    expect([...g.changedFiles].sort((x, y) => x.path.localeCompare(y.path))).toEqual([
      { path: "a.typ", diffType: "create" },
      { path: "b.typ", diffType: "create" },
    ]);
    for (const r of rows(P)) expect(r.group_id).toBe(g.groupId);
  });

  it("an edit six minutes later starts a new group", async () => {
    const P = newProject();
    await put(P, "a.typ", "one\ntwo\n");
    shift(P, 6);
    await put(P, "a.typ", "one\nTWO\n");
    const h = await history(P);
    const r = rows(P);
    expect(h).toHaveLength(2);
    expect(h[0]!.groupId).not.toBe(h[1]!.groupId);
    expect(h[0]!.changedFiles).toEqual([{ path: "a.typ", diffType: "modify" }]);
    expect(h[0]!.createdAt).toBe(r[1]!.created_at);
    expect(h[0]!.lastEditAt).toBe(r[1]!.created_at);
    expect(h[1]!.changedFiles).toEqual([{ path: "a.typ", diffType: "create" }]);
    expect(h[1]!.createdAt).toBe(r[0]!.created_at);
  });

  it("an edit four minutes later joins the group; five minutes after its first edit it is closed", async () => {
    const P = newProject();
    await put(P, "a.typ", "one\ntwo\n");
    shift(P, 4);
    await put(P, "a.typ", "one\nTWO\n");
    const h = await history(P);
    const r = rows(P);
    expect(h).toHaveLength(1);
    expect(r).toHaveLength(1);
    expect(h[0]!.createdAt).toBe(r[0]!.created_at);
    expect(Date.parse(`${h[0]!.lastEditAt}Z`) - Date.parse(`${h[0]!.createdAt}Z`)).toBeGreaterThanOrEqual(240_000);
    expect(h[0]!.changedFiles).toEqual([{ path: "a.typ", diffType: "create" }]);
    shift(P, 2);
    await put(P, "a.typ", "one\nTWO\nthree\n");
    expect(await history(P)).toHaveLength(2);
  });

  it("different users never share a group", async () => {
    const P = newProject();
    addCollaborator(db, P, W, "write");
    await put(P, "a.typ", "a\n", U);
    shift(P, 1);
    await put(P, "b.typ", "b\n", W);
    const h = await history(P);
    expect(h).toHaveLength(2);
    expect(h[0]).toMatchObject({
      userId: W,
      displayName: "Writer",
      avatarUrl: null,
      changedFiles: [{ path: "b.typ", diffType: "create" }],
    });
    expect(h[1]!.userId).toBe(U);
  });

  it("file creation and deletion get their own groups and edits skip over them", async () => {
    const P = newProject();
    await put(P, "a.typ", "one\ntwo\n");
    shift(P, 1);
    const created = await request(server, "POST", `/api/projects/${P}/files`, {
      cookie: await authCookie(U),
      json: { path: "c.typ", content: "see\n" },
    });
    expect(created.status).toBe(201);
    await waitForHistory(db, P, 2);
    shift(P, 1);
    await put(P, "a.typ", "one\nTWO\n");
    shift(P, 1);
    const deleted = await request(server, "DELETE", `/api/projects/${P}/files/c.typ`, {
      cookie: await authCookie(U),
    });
    expect(deleted.status).toBe(200);
    await waitForHistory(db, P, 3);
    const h = await history(P);
    expect(h).toHaveLength(3);
    expect(h[0]!.source).toBe("file_delete");
    expect(h[0]!.changedFiles).toEqual([{ path: "c.typ", diffType: "delete" }]);
    expect(h[1]!.source).toBe("edit");
    expect(h[1]!.changedFiles).toEqual([{ path: "a.typ", diffType: "create" }]);
    expect(h[2]!.source).toBe("file_create");
    expect(h[2]!.changedFiles).toEqual([{ path: "c.typ", diffType: "create" }]);
    expect(new Set(h.map((g) => g.groupId)).size).toBe(3);
  });

  it("an upload over a file is a group of its own, so the text it replaces stays", async () => {
    const P = newProject();
    await put(P, "a.typ", "one\n");
    const res = await request(server, "PUT", `/api/projects/${P}/upload/a.typ?overwrite=1`, {
      cookie: await authCookie(U),
      headers: { "Content-Type": "application/octet-stream" },
      body: "uploaded\n",
    });
    expect(res.status).toBe(200);
    expect(historyRows(db, P).map((r) => [r.before, r.after])).toEqual([[null, "one\n"], ["one\n", "uploaded\n"]]);
    expect(await history(P)).toHaveLength(2);
  });

  it("the list pages with limit and offset", async () => {
    const P = newProject();
    await put(P, "a.typ", "v1\n");
    shift(P, 10);
    await put(P, "a.typ", "v2\n");
    shift(P, 10);
    await put(P, "a.typ", "v3\n");
    const all = await history(P);
    expect(all).toHaveLength(3);
    const ids = all.map((g) => g.groupId);
    expect((await history(P, "?limit=2")).map((g) => g.groupId)).toEqual([ids[0], ids[1]]);
    expect((await history(P, "?limit=2&offset=2")).map((g) => g.groupId)).toEqual([ids[2]]);
    expect((await history(P, "?limit=1&offset=1")).map((g) => g.groupId)).toEqual([ids[1]]);
    expect(await history(P, "?offset=3")).toEqual([]);
  });
});

describe("history group details", () => {
  let groupProject: string;
  let groupId: string;

  it("group details give one diff of each file over all its saves, sorted by path", async () => {
    const P = newProject();
    groupProject = P;
    await put(P, "b.typ", "bee\n");
    await put(P, "a.typ", "one\ntwo\n");
    shift(P, 1);
    await put(P, "a.typ", "one\nTWO\n");
    const h = await history(P);
    expect(h).toHaveLength(1);
    const g = h[0]!.groupId;
    groupId = g;
    const body = await getJson(`/api/projects/${P}/history/group/${g}`);
    expect(body).toEqual({
      groupId: g,
      entries: [
        {
          filePath: "a.typ",
          diffType: "create",
          unifiedDiff: patch("a.typ", "@@ -0,0 +1,2 @@\n+one\n+TWO\n"),
          tooLarge: false,
          before: null,
          after: keptText("one\nTWO\n"),
          interrupted: false,
        },
        {
          filePath: "b.typ",
          diffType: "create",
          unifiedDiff: patch("b.typ", "@@ -0,0 +1,1 @@\n+bee\n"),
          tooLarge: false,
          before: null,
          after: keptText("bee\n"),
          interrupted: false,
        },
      ],
    });
    const one = await getJson<{ entries: { filePath: string }[] }>(`/api/projects/${P}/history/group/${g}?path=b.typ`);
    expect(one.entries.map((e) => e.filePath)).toEqual(["b.typ"]);
  });

  it("unknown or foreign group ids have no entries", async () => {
    const P = newProject();
    expect(await getJson(`/api/projects/${P}/history/group/nope`)).toEqual({
      groupId: "nope",
      entries: [],
    });
    expect(groupId).toBeTruthy();
    const other = newProject();
    expect(groupProject).not.toBe(other);
    expect(await getJson(`/api/projects/${other}/history/group/${groupId}`)).toEqual({
      groupId,
      entries: [],
    });
  });
});

describe("file history", () => {
  it("file history lists one entry per group, newest first", async () => {
    const P = newProject();
    await put(P, "a.typ", "one\ntwo\n");
    shift(P, 10);
    await put(P, "a.typ", "one\nTWO\n");
    shift(P, 1);
    await put(P, "a.typ", "one\nTWO\nthree\n");
    await put(P, "b.typ", "bee\n");
    await put(P, "notes/a%20b.typ", "x\n");
    const r = rows(P);
    const G1 = r[0]!.group_id;
    const G2 = r[1]!.group_id;
    expect(G1).not.toBe(G2);
    const [g2] = await history(P);
    expect(g2!.groupId).toBe(G2);

    const entry = (groupId: string, diffType: string, createdAt: string): object => ({
      groupId,
      userId: U,
      displayName: "Hist User",
      others: [],
      avatarUrl: "https://example.test/u.png",
      source: "edit",
      diffType,
      createdAt,
    });
    const last = db.prepare("SELECT last_edit_at FROM edit_history WHERE id = ?").pluck().get(r[1]!.id) as string;
    const g2Entry = entry(G2, "modify", last);
    expect(await getJson(`/api/projects/${P}/history/file/a.typ`)).toEqual([
      g2Entry,
      entry(G1, "create", r[0]!.created_at),
    ]);
    expect(await getJson(`/api/projects/${P}/history/file/a.typ?limit=1`)).toEqual([g2Entry]);

    const b = await getJson<{ groupId: string; diffType: string }[]>(
      `/api/projects/${P}/history/file/b.typ`,
    );
    expect(b).toHaveLength(1);
    expect(b[0]).toMatchObject({ groupId: G2, diffType: "create" });

    const notes = await getJson<{ diffType: string }[]>(
      `/api/projects/${P}/history/file/notes/a%20b.typ`,
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]!.diffType).toBe("create");

    expect(await getJson(`/api/projects/${P}/history/file/zzz.typ`)).toEqual([]);
  });

  it("rows without a user came through a share link", async () => {
    const P = newProject();
    db.prepare(
      "INSERT INTO edit_history (id, project_id, user_id, source, summary, group_id) VALUES ('h-null-1', ?, NULL, 'edit', NULL, 'g-null')",
    ).run(P);
    db.prepare(
      "INSERT INTO edit_history_files (id, history_id, file_path, diff_type, unified_diff) VALUES ('f-null-1', 'h-null-1', 'z.typ', 'modify', NULL)",
    ).run();
    const c = (
      db.prepare("SELECT created_at FROM edit_history WHERE id = 'h-null-1'").get() as {
        created_at: string;
      }
    ).created_at;
    expect(await history(P)).toEqual([
      {
        groupId: "g-null",
        userId: null,
        displayName: "Someone with the share link",
        others: [],
        avatarUrl: null,
        source: "edit",
        summary: null,
        changedFiles: [{ path: "z.typ", diffType: "modify" }],
        createdAt: c,
        lastEditAt: c,
      },
    ]);
    expect(await getJson(`/api/projects/${P}/history/file/z.typ`)).toEqual([
      {
        groupId: "g-null",
        userId: null,
        displayName: "Someone with the share link",
        others: [],
        avatarUrl: null,
        source: "edit",
        diffType: "modify",
        createdAt: c,
      },
    ]);
  });
});
