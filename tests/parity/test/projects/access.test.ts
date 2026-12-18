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

type Role = "S" | "ANON" | "R" | "W" | "A" | "O";
const ROLES: Role[] = ["S", "ANON", "R", "W", "A", "O"];

const ANON = { status: 401, body: { error: "Unauthorized" } };
const STRANGER = { status: 403, body: { error: "Access denied" } };
const BELOW = { status: 403, body: { error: "Insufficient permissions" } };
const NOT_OWNER = { status: 403, body: { error: "Owner access required" } };

interface Denial {
  status: number;
  body: unknown;
}
interface Allowed {
  status: number;
  body?: unknown;
  bodyFor?: (role: Role) => unknown;
}

let server: TestServer;
let db: Db;
let P: string;
let Q: string;
const cookies: Record<Role, string | undefined> = {
  S: undefined,
  ANON: undefined,
  R: undefined,
  W: undefined,
  A: undefined,
  O: undefined,
};
const shareIds: Record<string, string> = {};

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
  const O = createUser(db, "Owner");
  const A = createUser(db, "Admin");
  const W = createUser(db, "Writer");
  const R = createUser(db, "Reader");
  const S = createUser(db, "Stranger");
  P = createProject(server, db, O, { "main.typ": "= P\n" }, { name: "Matrix" });
  Q = createProject(server, db, O, {}, { name: "Doomed" });
  for (const proj of [P, Q]) {
    addCollaborator(db, proj, A, "admin");
    addCollaborator(db, proj, W, "write");
    addCollaborator(db, proj, R, "read");
  }
  cookies.O = await authCookie(O);
  cookies.A = await authCookie(A);
  cookies.W = await authCookie(W);
  cookies.R = await authCookie(R);
  cookies.S = await authCookie(S);
  for (const role of ROLES) {
    const token = createShareLink(db, P, O);
    const row = db.prepare("SELECT id FROM share_links WHERE token = ?").get(token) as {
      id: string;
    };
    shareIds[role] = row.id;
  }
});

afterAll(async () => {
  db?.close();
  await stopAll();
});

interface Call {
  method: string;
  path: (role: Role) => string;
  json?: (role: Role) => unknown;
}

async function runMatrix(
  call: Call,
  allowed: Allowed,
  outcomes: Partial<Record<Role, Denial>>,
): Promise<void> {
  for (const role of ROLES) {
    const expected: Denial | Allowed =
      role === "ANON" ? ANON : (outcomes[role] ?? allowed);
    const res = await request(server, call.method, call.path(role), {
      cookie: cookies[role],
      json: call.json?.(role),
    });
    const label = `${call.method} ${call.path(role)} as ${role}`;
    expect([label, res.status]).toEqual([label, expected.status]);
    const body =
      "bodyFor" in expected && expected.bodyFor ? expected.bodyFor(role) : expected.body;
    if (body !== undefined) {
      expect([label, res.json()]).toEqual([label, body]);
    }
  }
}

const READ_OUTCOMES: Partial<Record<Role, Denial>> = { S: STRANGER };
const WRITE_OUTCOMES: Partial<Record<Role, Denial>> = { S: STRANGER, R: BELOW };
const ADMIN_OUTCOMES: Partial<Record<Role, Denial>> = {
  S: STRANGER,
  R: BELOW,
  W: BELOW,
};
const OWNER_OUTCOMES: Partial<Record<Role, Denial>> = {
  S: NOT_OWNER,
  R: NOT_OWNER,
  W: NOT_OWNER,
  A: NOT_OWNER,
};

describe("project access matrix: read routes", () => {
  const reads: { name: string; path: () => string; allowed: Allowed }[] = [
    { name: "GET /api/projects/:projectId", path: () => `/api/projects/${P}`, allowed: { status: 200 } },
    { name: "GET /api/projects/:projectId/files-all", path: () => `/api/projects/${P}/files-all`, allowed: { status: 200 } },
    {
      name: "GET /api/projects/:projectId/files/*",
      path: () => `/api/projects/${P}/files/main.typ`,
      allowed: { status: 200, body: { path: "main.typ", content: "= P\n" } },
    },
    { name: "GET /api/projects/:projectId/download/*", path: () => `/api/projects/${P}/download/main.typ`, allowed: { status: 200 } },
    { name: "GET /api/projects/:projectId/history", path: () => `/api/projects/${P}/history`, allowed: { status: 200 } },
    {
      name: "GET /api/projects/:projectId/history/group/:groupId",
      path: () => `/api/projects/${P}/history/group/none`,
      allowed: { status: 200, body: { groupId: "none", entries: [] } },
    },
    { name: "GET /api/projects/:projectId/history/file/*", path: () => `/api/projects/${P}/history/file/main.typ`, allowed: { status: 200 } },
    {
      name: "GET /api/github/projects/:projectId/github/status",
      path: () => `/api/github/projects/${P}/github/status`,
      allowed: { status: 200, body: { linked: false } },
    },
  ];
  for (const row of reads) {
    it(row.name, async () => {
      await runMatrix({ method: "GET", path: row.path }, row.allowed, READ_OUTCOMES);
    });
  }
});

describe("project access matrix: write routes", () => {
  it("PUT /api/projects/:projectId/files/*", async () => {
    await runMatrix(
      {
        method: "PUT",
        path: (r) => `/api/projects/${P}/files/put-${r}.typ`,
        json: () => ({ content: "x" }),
      },
      { status: 200, bodyFor: (r) => ({ ok: true, path: `put-${r}.typ` }) },
      WRITE_OUTCOMES,
    );
  });
  it("POST /api/projects/:projectId/files", async () => {
    await runMatrix(
      {
        method: "POST",
        path: () => `/api/projects/${P}/files`,
        json: (r) => ({ path: `post-${r}.typ`, content: "x" }),
      },
      { status: 201, bodyFor: (r) => ({ ok: true, path: `post-${r}.typ` }) },
      WRITE_OUTCOMES,
    );
  });
  it("DELETE /api/projects/:projectId/files/*", async () => {
    await runMatrix(
      { method: "DELETE", path: (r) => `/api/projects/${P}/files/put-${r}.typ` },
      { status: 200, body: { ok: true } },
      WRITE_OUTCOMES,
    );
  });
  it("POST /api/github/projects/:projectId/github/pull", async () => {
    await runMatrix(
      { method: "POST", path: () => `/api/github/projects/${P}/github/pull` },
      { status: 400, body: { error: "Project not linked to GitHub" } },
      WRITE_OUTCOMES,
    );
  });
  it("POST /api/github/projects/:projectId/github/push", async () => {
    await runMatrix(
      {
        method: "POST",
        path: () => `/api/github/projects/${P}/github/push`,
        json: () => ({ commitMessage: "m" }),
      },
      { status: 400, body: { error: "Project not linked to GitHub" } },
      WRITE_OUTCOMES,
    );
  });
  it("POST /api/github/projects/:projectId/github/auto-pull", async () => {
    await runMatrix(
      { method: "POST", path: () => `/api/github/projects/${P}/github/auto-pull` },
      { status: 200, body: { pulled: false, reason: "not-linked" } },
      WRITE_OUTCOMES,
    );
  });
});

describe("project access matrix: admin routes", () => {
  it("POST /api/projects/:projectId/shares", async () => {
    await runMatrix(
      { method: "POST", path: () => `/api/projects/${P}/shares` },
      { status: 201 },
      ADMIN_OUTCOMES,
    );
  });
  it("GET /api/projects/:projectId/shares", async () => {
    await runMatrix(
      { method: "GET", path: () => `/api/projects/${P}/shares` },
      { status: 200 },
      ADMIN_OUTCOMES,
    );
  });
  it("DELETE /api/projects/:projectId/shares/:shareId", async () => {
    await runMatrix(
      { method: "DELETE", path: (r) => `/api/projects/${P}/shares/${shareIds[r]}` },
      { status: 200, body: { ok: true } },
      ADMIN_OUTCOMES,
    );
  });
});

describe("project access matrix: owner routes", () => {
  it("PATCH /api/projects/:projectId", async () => {
    await runMatrix(
      { method: "PATCH", path: () => `/api/projects/${P}`, json: () => ({}) },
      { status: 200 },
      OWNER_OUTCOMES,
    );
  });
  it("POST /api/github/projects/:projectId/github/link", async () => {
    await runMatrix(
      {
        method: "POST",
        path: () => `/api/github/projects/${P}/github/link`,
        json: () => ({ repoFullName: "octo/paper" }),
      },
      { status: 400, body: { error: "GitHub not connected" } },
      OWNER_OUTCOMES,
    );
  });
  it("POST /api/github/projects/:projectId/github/unlink", async () => {
    await runMatrix(
      { method: "POST", path: () => `/api/github/projects/${P}/github/unlink` },
      { status: 200, body: { ok: true } },
      OWNER_OUTCOMES,
    );
  });
  it("DELETE /api/projects/:projectId", async () => {
    await runMatrix(
      { method: "DELETE", path: () => `/api/projects/${Q}` },
      { status: 200, body: { ok: true } },
      OWNER_OUTCOMES,
    );
    const after = await request(server, "GET", `/api/projects/${Q}`, { cookie: cookies.O });
    expect(after.status).toBe(404);
    expect(after.json()).toEqual({ error: "Project not found" });
  });
});

describe("project access matrix: unknown projects", () => {
  it("unknown projects are 404 before any access check", async () => {
    const calls: { method: string; path: string; json?: unknown }[] = [
      { method: "GET", path: "/api/projects/nope404" },
      { method: "PATCH", path: "/api/projects/nope404", json: {} },
      { method: "DELETE", path: "/api/projects/nope404" },
      { method: "GET", path: "/api/projects/nope404/files-all" },
      { method: "POST", path: "/api/projects/nope404/shares" },
      { method: "GET", path: "/api/github/projects/nope404/github/status" },
    ];
    for (const c of calls) {
      const res = await request(server, c.method, c.path, { cookie: cookies.W, json: c.json });
      const label = `${c.method} ${c.path}`;
      expect([label, res.status]).toEqual([label, 404]);
      expect(res.json()).toEqual({ error: "Project not found" });
    }
  });
});
