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

let server: TestServer;
let db: Db;
let ownerB: string;
let projectA: string;
let projectB: string;
let adminA: string;
let writer: string;
let reader: string;
let cookieA: string;

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
  const ownerA = createUser(db, "OwnerA");
  ownerB = createUser(db, "OwnerB");
  projectA = createProject(server, db, ownerA, { "main.typ": "= Hello" }, { name: "A" });
  projectB = createProject(server, db, ownerB, { "main.typ": "= Hello" }, { name: "B" });
  adminA = createUser(db, "AdminA");
  addCollaborator(db, projectA, adminA, "admin");
  writer = createUser(db, "Writer");
  reader = createUser(db, "Reader");
  addCollaborator(db, projectA, writer, "write");
  addCollaborator(db, projectA, reader, "read");
  cookieA = await authCookie(adminA);
});

afterAll(async () => {
  db.close();
  await stopAll();
});

interface LinkRow {
  id: string;
  expires_at: string | null;
  permission: string;
  is_active: number;
}

function linkByToken(token: string): LinkRow {
  return db.prepare("SELECT * FROM share_links WHERE token = ?").get(token) as LinkRow;
}

function countA(): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM share_links WHERE project_id = ?")
    .get(projectA) as { n: number };
  return row.n;
}

function createLink(body?: string, cookie = cookieA) {
  return request(server, "POST", `/api/projects/${projectA}/shares`, {
    cookie,
    ...(body !== undefined ? { body, headers: { "content-type": "application/json" } } : {}),
  });
}

describe("revoking share links", () => {
  it("an admin of project A cannot revoke a link belonging to project B", async () => {
    const tokenB = createShareLink(db, projectB, ownerB);
    const linkB = linkByToken(tokenB);
    const res = await request(server, "DELETE", `/api/projects/${projectA}/shares/${linkB.id}`, {
      cookie: cookieA,
    });
    expect(res.status).toBe(404);
    expect(res.json()).toEqual({ error: "Share link not found" });
    expect(linkByToken(tokenB).is_active).toBe(1);
  });

  it("returns 404 for an unknown link ID", async () => {
    const res = await request(server, "DELETE", `/api/projects/${projectA}/shares/does-not-exist`, {
      cookie: cookieA,
    });
    expect(res.status).toBe(404);
    expect(res.json()).toEqual({ error: "Share link not found" });
  });

  it("revokes a link of the project in the URL", async () => {
    const tokenA = createShareLink(db, projectA, adminA);
    const linkA = linkByToken(tokenA);
    const res = await request(server, "DELETE", `/api/projects/${projectA}/shares/${linkA.id}`, {
      cookie: cookieA,
    });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(linkByToken(tokenA).is_active).toBe(0);
  });
});

describe("revoking a link and the people who joined through it", () => {
  it("Node keeps them as collaborators; Rust removes them (D-403)", async () => {
    const created = await createLink(JSON.stringify({ permission: "write" }));
    expect(created.status).toBe(201);
    const { id, token } = created.json<{ id: string; token: string }>();
    const joiner = createUser(db, "Joiner");
    const cookie = await authCookie(joiner);
    expect((await request(server, "POST", `/api/shares/${token}/join`, { cookie })).status).toBe(200);
    const del = await request(server, "DELETE", `/api/projects/${projectA}/shares/${id}`, { cookie: cookieA });
    expect(del.status).toBe(200);
    expect(del.json()).toEqual({ ok: true });
    const row = db
      .prepare("SELECT 1 FROM collaborators WHERE project_id = ? AND user_id = ?")
      .get(projectA, joiner);
    expect(row !== undefined).toBe(TARGET !== "rust");
  });
});

describe("creating share links: validation", () => {
  const future = () => new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const past = new Date(Date.now() - 60 * 1000).toISOString();
  const permMsg = (got: string) =>
    `Invalid share link: permission: Invalid enum value. Expected 'read' | 'write', received '${got}'`;

  const invalid: Array<[string, string, string]> = [
    ["permission admin", JSON.stringify({ permission: "admin" }), permMsg("admin")],
    ["permission owner", JSON.stringify({ permission: "owner" }), permMsg("owner")],
    [
      "permission number",
      JSON.stringify({ permission: 1 }),
      "Invalid share link: permission: Expected 'read' | 'write', received number",
    ],
    [
      "past expiresAt",
      JSON.stringify({ expiresAt: past }),
      "Invalid share link: expiresAt: must be in the future",
    ],
    [
      "garbage expiresAt",
      JSON.stringify({ expiresAt: "not a date" }),
      "Invalid share link: expiresAt: must be an ISO 8601 date-time",
    ],
    [
      "date-only expiresAt",
      JSON.stringify({ expiresAt: "2999-01-01" }),
      "Invalid share link: expiresAt: must be an ISO 8601 date-time",
    ],
    [
      "maxUses 0",
      JSON.stringify({ maxUses: 0 }),
      "Invalid share link: maxUses: Number must be greater than 0",
    ],
    [
      "maxUses -1",
      JSON.stringify({ maxUses: -1 }),
      "Invalid share link: maxUses: Number must be greater than 0",
    ],
    [
      "maxUses 1.5",
      JSON.stringify({ maxUses: 1.5 }),
      "Invalid share link: maxUses: Expected integer, received float",
    ],
    [
      'maxUses "3"',
      JSON.stringify({ maxUses: "3" }),
      "Invalid share link: maxUses: Expected number, received string",
    ],
    [
      "unknown key",
      JSON.stringify({ permission: "read", isActive: false }),
      "Invalid share link: Unrecognized key(s) in object: 'isActive'",
    ],
    ["array body", JSON.stringify([]), "Invalid share link: Expected object, received array"],
    ["malformed JSON", "{not json", "Malformed JSON body"],
  ];

  for (const [name, body, error] of invalid) {
    it(`rejects ${name} with 400 JSON and creates nothing`, async () => {
      const before = countA();
      const res = await createLink(body);
      expect(res.status).toBe(400);
      expect(res.headers["content-type"]).toMatch(/application\/json/);
      expect(res.json()).toEqual({ error });
      expect(countA()).toBe(before);
    });
  }

  it("accepts an absent body with read permission by default", async () => {
    const res = await createLink(undefined);
    expect(res.status).toBe(201);
    const json = res.json<Record<string, unknown>>();
    expect(json.permission).toBe("read");
    expect(json.expiresAt).toBeNull();
    expect(json.maxUses).toBeNull();
    expect(Object.keys(json).sort()).toEqual([
      "createdBy",
      "expiresAt",
      "id",
      "maxUses",
      "permission",
      "projectId",
      "token",
    ]);
    expect(json.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(json.createdBy).toBe(adminA);
    expect(json.projectId).toBe(projectA);
  });

  it("accepts an empty JSON object", async () => {
    const res = await createLink("{}");
    expect(res.status).toBe(201);
    expect(res.json<{ permission: string }>().permission).toBe("read");
  });

  it("accepts write permission with a future expiry and maxUses, normalising the date", async () => {
    const expires = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    const withOffset = expires.toISOString().replace("Z", "+00:00");
    const res = await createLink(
      JSON.stringify({ permission: "write", expiresAt: withOffset, maxUses: 5 }),
    );
    expect(res.status).toBe(201);
    const json = res.json<{ token: string; expiresAt: string; maxUses: number; permission: string }>();
    expect(json.permission).toBe("write");
    expect(json.maxUses).toBe(5);
    expect(json.expiresAt).toBe(expires.toISOString());
    const stored = linkByToken(json.token);
    expect(stored.expires_at).toBe(expires.toISOString());
    expect(stored.permission).toBe("write");
  });

  it("accepts read permission with only a future expiry", async () => {
    const res = await createLink(JSON.stringify({ permission: "read", expiresAt: future() }));
    expect(res.status).toBe(201);
  });

  it("accepts null expiresAt / maxUses as 'no limit'", async () => {
    const res = await createLink(JSON.stringify({ expiresAt: null, maxUses: null }));
    expect(res.status).toBe(201);
  });
});

describe("creating and listing share links: characterisation", () => {
  it("normalises offsets and missing milliseconds to UTC ISO", async () => {
    const a = await createLink('{"expiresAt":"2999-01-01T12:00:00+05:30"}');
    expect(a.status).toBe(201);
    expect(a.json<{ expiresAt: string }>().expiresAt).toBe("2999-01-01T06:30:00.000Z");
    const b = await createLink('{"expiresAt":"2999-01-01T00:00:00Z"}');
    expect(b.status).toBe(201);
    expect(b.json<{ expiresAt: string }>().expiresAt).toBe("2999-01-01T00:00:00.000Z");
  });

  it("rejects a date-time without offset, a null permission and a null body", async () => {
    const cases: Array<[string, string]> = [
      ['{"expiresAt":"2999-01-01T00:00:00"}', "Invalid share link: expiresAt: must be an ISO 8601 date-time"],
      ['{"permission":null}', "Invalid share link: permission: Expected 'read' | 'write', received null"],
      ["null", "Invalid share link: Expected object, received null"],
    ];
    for (const [body, error] of cases) {
      const res = await createLink(body);
      expect(res.status).toBe(400);
      expect(res.json()).toEqual({ error });
    }
  });

  it("a whitespace-only body counts as absent", async () => {
    const res = await createLink("  ");
    expect(res.status).toBe(201);
    expect(res.json<{ permission: string }>().permission).toBe("read");
  });

  it("lists every link of the project, revoked ones included", async () => {
    const created = await createLink('{"permission":"write","maxUses":2}');
    expect(created.status).toBe(201);
    const keptId = created.json<{ id: string }>().id;

    const revokedToken = createShareLink(db, projectA, adminA);
    const revokedId = linkByToken(revokedToken).id;
    const del = await request(server, "DELETE", `/api/projects/${projectA}/shares/${revokedId}`, {
      cookie: cookieA,
    });
    expect(del.status).toBe(200);

    const res = await request(server, "GET", `/api/projects/${projectA}/shares`, { cookie: cookieA });
    expect(res.status).toBe(200);
    const list = res.json<Array<Record<string, unknown>>>();
    expect(Array.isArray(list)).toBe(true);
    for (const el of list) {
      expect(Object.keys(el).sort()).toEqual([
        "createdAt",
        "createdBy",
        "expiresAt",
        "id",
        "isActive",
        "maxUses",
        "permission",
        "projectId",
        "token",
        "useCount",
      ]);
      expect(el.projectId).toBe(projectA);
      expect(typeof el.isActive).toBe("boolean");
      expect(el.createdAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    }
    expect(list.length).toBe(countA());
    expect(list.find((e) => e.id === keptId)).toMatchObject({
      permission: "write",
      maxUses: 2,
      useCount: 0,
      isActive: true,
      expiresAt: null,
      createdBy: adminA,
    });
    expect(list.find((e) => e.id === revokedId)?.isActive).toBe(false);
    expect(list.some((e) => e.projectId === projectB)).toBe(false);
  });

  it("write and read collaborators cannot manage links", async () => {
    for (const user of [writer, reader]) {
      const cookie = await authCookie(user);
      const post = await createLink(undefined, cookie);
      expect(post.status).toBe(403);
      expect(post.json()).toEqual({ error: "Insufficient permissions" });
      const get = await request(server, "GET", `/api/projects/${projectA}/shares`, { cookie });
      expect(get.status).toBe(403);
      expect(get.json()).toEqual({ error: "Insufficient permissions" });
    }
  });
});
