import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import {
  addCollaborator,
  createProject,
  createShareLink,
  createUser,
  openDb,
  type Db,
} from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";

const PNG10 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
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
const INVALID = { error: "Invalid or expired share link" };

interface FileEntry {
  path: string;
  isDirectory: boolean;
  sizeBytes: number;
}
const byPath = (a: FileEntry, b: FileEntry) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

let server: TestServer;
let db: Db;
let O: string, U1: string, U2: string, U3: string, A: string, S: string;
let P: string;
let tRead: string, tWrite: string, tRevoked: string, tExpired: string, tFuture: string;
let tExhausted: string, tLastUse: string, tSingle: string;

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
  O = createUser(db, "Owner");
  U1 = createUser(db, "U1");
  U2 = createUser(db, "U2");
  U3 = createUser(db, "U3");
  A = createUser(db, "A");
  S = createUser(db, "S");
  P = createProject(
    server,
    db,
    O,
    { "main.typ": "= Shared\n", "chapters/one.typ": "one\n", "img/logo.png": PNG10, "a b.typ": "space\n" },
    { name: "Shared Paper" },
  );
  addCollaborator(db, P, A, "admin");
  tRead = createShareLink(db, P, O, {});
  tWrite = createShareLink(db, P, O, { permission: "write" });
  tRevoked = createShareLink(db, P, O, { isActive: false });
  tExpired = createShareLink(db, P, O, { expiresAt: "2000-01-01T00:00:00.000Z" });
  tFuture = createShareLink(db, P, O, { expiresAt: "2999-01-01T00:00:00.000Z" });
  tExhausted = createShareLink(db, P, O, { maxUses: 2, useCount: 2 });
  tLastUse = createShareLink(db, P, O, { maxUses: 3, useCount: 2 });
  tSingle = createShareLink(db, P, O, { permission: "write", maxUses: 1 });
});

afterAll(async () => {
  db.close();
  await stopAll();
});

interface LinkRow {
  id: string;
  use_count: number;
}
interface CollabRow {
  permission: string;
  added_via_share_link: string | null;
}
const link = (t: string) =>
  db.prepare(`SELECT * FROM share_links WHERE token = ?`).get(t) as LinkRow | undefined;
const collab = (u: string) =>
  db.prepare(`SELECT * FROM collaborators WHERE project_id = ? AND user_id = ?`).get(P, u) as
    | CollabRow
    | undefined;

describe("GET /api/shares/:token", () => {
  it("a valid link resolves without a session", async () => {
    const read = await request(server, "GET", `/api/shares/${tRead}`);
    expect(read.status).toBe(200);
    expect(read.json()).toEqual({ projectId: P, projectName: "Shared Paper", permission: "read" });
    const write = await request(server, "GET", `/api/shares/${tWrite}`);
    expect(write.status).toBe(200);
    expect(write.json()).toEqual({ projectId: P, projectName: "Shared Paper", permission: "write" });
    expect((await request(server, "GET", `/api/shares/${tFuture}`)).status).toBe(200);
    expect((await request(server, "GET", `/api/shares/${tLastUse}`)).status).toBe(200);
  });

  it("unknown, revoked, expired and used-up links are 404", async () => {
    for (const t of ["no-such-token", tRevoked, tExpired, tExhausted]) {
      const res = await request(server, "GET", `/api/shares/${t}`);
      expect(res.status).toBe(404);
      expect(res.json()).toEqual(INVALID);
    }
  });

  it("resolving is not a use", async () => {
    await request(server, "GET", `/api/shares/${tRead}`);
    await request(server, "GET", `/api/shares/${tRead}`);
    expect(link(tRead)?.use_count).toBe(0);
  });
});

describe("POST /api/shares/:token/join", () => {
  it("requires a session", async () => {
    const res = await request(server, "POST", `/api/shares/${tRead}/join`);
    expect(res.status).toBe(401);
    expect(res.json()).toEqual({ error: "Unauthorized" });
  });

  it("invalid links are 404", async () => {
    const cookie = await authCookie(U1);
    for (const t of ["no-such-token", tRevoked, tExpired]) {
      const res = await request(server, "POST", `/api/shares/${t}/join`, { cookie });
      expect(res.status).toBe(404);
      expect(res.json()).toEqual(INVALID);
    }
    expect(collab(U1)).toBeUndefined();
  });

  it("a new user becomes a collaborator with the link permission", async () => {
    const cookie = await authCookie(U1);
    const res = await request(server, "POST", `/api/shares/${tRead}/join`, { cookie });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ projectId: P, permission: "read" });
    const row = collab(U1);
    expect(row?.permission).toBe("read");
    expect(row?.added_via_share_link).toBe(link(tRead)?.id);
    expect(link(tRead)?.use_count).toBe(1);
    expect((await request(server, "GET", `/api/projects/${P}`, { cookie })).status).toBe(200);
    const list = await request(server, "GET", "/api/projects", { cookie });
    const body = list.json<{ collaborated: { id: string; role: string }[] }>();
    expect(body.collaborated).toHaveLength(1);
    expect(body.collaborated[0].id).toBe(P);
    expect(body.collaborated[0].role).toBe("read");
  });

  it("a stronger link upgrades", async () => {
    const res = await request(server, "POST", `/api/shares/${tWrite}/join`, {
      cookie: await authCookie(U1),
    });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ projectId: P, permission: "write" });
    const row = collab(U1);
    expect(row?.permission).toBe("write");
    // D-407.4: on Rust the raising link becomes the collaborator's link; Node keeps the first.
    expect(row?.added_via_share_link).toBe(link(TARGET === "rust" ? tWrite : tRead)?.id);
    expect(link(tWrite)?.use_count).toBe(1);
  });

  it("a weaker link never downgrades but still counts", async () => {
    const res = await request(server, "POST", `/api/shares/${tRead}/join`, {
      cookie: await authCookie(U1),
    });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ projectId: P, permission: "read" });
    expect(collab(U1)?.permission).toBe("write");
    // D-407.4: a join that does not raise the permission counts nothing on Rust; Node counts it.
    expect(link(tRead)?.use_count).toBe(TARGET === "rust" ? 1 : 2);

    const adminRes = await request(server, "POST", `/api/shares/${tWrite}/join`, {
      cookie: await authCookie(A),
    });
    expect(adminRes.status).toBe(200);
    expect(adminRes.json()).toEqual({ projectId: P, permission: "write" });
    const row = collab(A);
    expect(row?.permission).toBe("admin");
    expect(row?.added_via_share_link).toBeNull();
  });

  it("a link stops working at maxUses", async () => {
    const first = await request(server, "POST", `/api/shares/${tSingle}/join`, {
      cookie: await authCookie(U2),
    });
    expect(first.status).toBe(200);
    expect(first.json()).toEqual({ projectId: P, permission: "write" });
    expect(link(tSingle)?.use_count).toBe(1);
    const second = await request(server, "POST", `/api/shares/${tSingle}/join`, {
      cookie: await authCookie(U3),
    });
    expect(second.status).toBe(404);
    expect(second.json()).toEqual(INVALID);
    expect(collab(U3)).toBeUndefined();
    expect((await request(server, "GET", `/api/shares/${tSingle}`)).status).toBe(404);
  });
});

describe("GET /api/shared/:token/*", () => {
  const filesExpected: FileEntry[] = [
    { path: "a b.typ", isDirectory: false, sizeBytes: 6 },
    { path: "chapters", isDirectory: true, sizeBytes: 0 },
    { path: "chapters/one.typ", isDirectory: false, sizeBytes: 4 },
    { path: "img", isDirectory: true, sizeBytes: 0 },
    { path: "img/logo.png", isDirectory: false, sizeBytes: 10 },
    { path: "main.typ", isDirectory: false, sizeBytes: 9 },
  ];

  it("project returns the row, the file tree and the permission", async () => {
    const res = await request(server, "GET", `/api/shared/${tRead}/project`);
    expect(res.status).toBe(200);
    const body = res.json<Record<string, unknown> & { files: FileEntry[] }>();
    expect(Object.keys(body).sort()).toEqual([...PROJECT_KEYS, "files", "permission"].sort());
    expect(body.id).toBe(P);
    expect(body.name).toBe("Shared Paper");
    expect(body.permission).toBe("read");
    expect([...body.files].sort(byPath)).toEqual(filesExpected);

    const w = await request(server, "GET", `/api/shared/${tWrite}/project`);
    expect(w.json<{ permission: string }>().permission).toBe("write");

    const withCookie = await request(server, "GET", `/api/shared/${tRead}/project`, {
      cookie: await authCookie(S),
    });
    expect(withCookie.status).toBe(200);
    expect(withCookie.json<{ permission: string }>().permission).toBe("read");
  });

  // Followups bug 6: Node returns the owner's id and GitHub link to anyone holding the link; Rust blanks
  // them as the public template routes do (D-430).
  it("project hides the owner's id and GitHub fields from link holders", async () => {
    const sha = "a".repeat(40);
    const Q = createProject(server, db, O, { "main.typ": "= Linked\n" }, {
      name: "Linked",
      githubRepoFullName: "octo/private",
      githubBranch: "dev",
      githubLastSyncSha: sha,
    });
    const t = createShareLink(db, Q, O, {});
    const res = await request(server, "GET", `/api/shared/${t}/project`);
    expect(res.status).toBe(200);
    const body = res.json<Record<string, unknown>>();
    expect(Object.keys(body).sort()).toEqual([...PROJECT_KEYS, "files", "permission"].sort());
    expect(body.permission).toBe("read");
    if (TARGET === "node") {
      expect(body.ownerId).toBe(O);
      expect(body.githubRepoFullName).toBe("octo/private");
      expect(body.githubBranch).toBe("dev");
      expect(body.githubLastSyncSha).toBe(sha);
    } else {
      expect(body.ownerId).toBeNull();
      expect(body.githubRepoFullName).toBeNull();
      expect(body.githubBranch).toBeNull();
      expect(body.githubLastSyncSha).toBeNull();
    }
    // The owner still sees them.
    const own = await request(server, "GET", `/api/projects/${Q}`, { cookie: await authCookie(O) });
    expect(own.status).toBe(200);
    expect(own.json<Record<string, unknown>>()).toMatchObject({ ownerId: O, githubRepoFullName: "octo/private" });
  });

  it("files-all equals the owner view", async () => {
    const shared = await request(server, "GET", `/api/shared/${tRead}/files-all`);
    expect(shared.status).toBe(200);
    const sharedBody = shared.json<{ files: FileEntry[] }>();
    expect(Object.keys(sharedBody)).toEqual(["files"]);
    const owner = await request(server, "GET", `/api/projects/${P}/files-all`, {
      cookie: await authCookie(O),
    });
    expect(owner.status).toBe(200);
    expect([...sharedBody.files].sort(byPath)).toEqual(
      [...owner.json<{ files: FileEntry[] }>().files].sort(byPath),
    );
  });

  it("files serves text, binary, encoded names and errors", async () => {
    const cases: [string, string][] = [
      ["main.typ", "= Shared\n"],
      ["chapters/one.typ", "one\n"],
      ["a%20b.typ", "space\n"],
    ];
    for (const [p, content] of cases) {
      const res = await request(server, "GET", `/api/shared/${tRead}/files/${p}`);
      expect(res.status).toBe(200);
      expect(res.json()).toEqual({ path: decodeURIComponent(p), content });
    }
    const bin = await request(server, "GET", `/api/shared/${tRead}/files/img/logo.png`);
    expect(bin.status).toBe(200);
    expect(bin.headers["content-type"]).toBe("application/octet-stream");
    expect(bin.body.equals(PNG10)).toBe(true);

    const missing = await request(server, "GET", `/api/shared/${tRead}/files/nope.typ`);
    expect(missing.status).toBe(404);
    expect(missing.json()).toEqual({ error: "File not found" });

    const empty = await request(server, "GET", `/api/shared/${tRead}/files/`);
    expect(empty.status).toBe(400);
    expect(empty.json()).toEqual({ error: "File path required" });
  });

  it("invalid links are 404 on every shared route", async () => {
    for (const t of ["no-such-token", tRevoked, tExpired, tExhausted]) {
      for (const suffix of ["project", "files-all", "files/main.typ"]) {
        const res = await request(server, "GET", `/api/shared/${t}/${suffix}`);
        expect(res.status).toBe(404);
        expect(res.json()).toEqual({ error: "Invalid share link" });
      }
    }
  });

  it("shared reads are not uses", async () => {
    for (const suffix of ["project", "files-all", "files/main.typ"]) {
      const res = await request(server, "GET", `/api/shared/${tLastUse}/${suffix}`);
      // D-404: on Rust a capped link is an invitation, so anonymous reads are refused.
      if (TARGET === "rust") {
        expect(res.status).toBe(403);
        expect(res.json()).toEqual({
          error: "This link is an invitation: sign in and join to open it",
          joinRequired: true,
        });
      } else expect(res.status).toBe(200);
    }
    expect(link(tLastUse)?.use_count).toBe(2);
    expect((await request(server, "GET", `/api/shares/${tLastUse}`)).status).toBe(200);
  });
});
