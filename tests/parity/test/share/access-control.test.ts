// Parity (Rust only): Stage B access control, D-402 to D-405. Node keeps collaborators after a revoke, has no
// collaborator routes, and never closes a socket on logout or expiry, so every block skips there.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie, tokenFor } from "../../src/auth.js";
import {
  addCollaborator,
  createProject,
  createShareLink,
  createUser,
  openDb,
  type Db,
} from "../../src/db.js";
import { cookies, request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import { connect, type CloseInfo, type WsConn } from "../../src/ws.js";

let server: TestServer;
let db: Db;
const conns: WsConn[] = [];

beforeAll(async () => {
  server = await startServer({ env: { ACCESS_SWEEP_MS: "200" } });
  db = openDb(server);
});

afterAll(async () => {
  for (const c of conns) c.terminate();
  db.close();
  await stopAll();
});

let ipSeq = 0;
const ip = () => `10.77.${Math.floor(ipSeq / 250) % 250}.${(ipSeq++ % 250) + 1}`;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function open(projectId: string, opts: { cookie?: string; shareToken?: string } = {}): WsConn {
  const c = connect(server, projectId, "main.typ", opts);
  conns.push(c);
  return c;
}

/** The close of `c` within `ms`, or null. */
async function closeWithin(c: WsConn, ms: number): Promise<CloseInfo | null> {
  return Promise.race([c.closed, sleep(ms).then(() => null)]);
}

async function expectRevokeClose(c: WsConn, ms = 3000): Promise<void> {
  const info = await closeWithin(c, ms);
  expect(info, "socket closed in time").not.toBeNull();
  expect(info).toEqual({ code: 1013, reason: "Access changed; reconnect" });
}

/** A new socket that never receives a sync: it is closed or refused. */
async function expectNoSync(c: WsConn): Promise<void> {
  const info = await closeWithin(c, 5000);
  expect(info, "socket closed or refused").not.toBeNull();
  expect(c.count("sync")).toBe(0);
}

interface Setup {
  ownerId: string;
  projectId: string;
  ownerCookie: string;
}
async function setup(): Promise<Setup> {
  const ownerId = createUser(db, "Owner");
  const projectId = createProject(server, db, ownerId, { "main.typ": "= Hello" });
  return { ownerId, projectId, ownerCookie: await authCookie(ownerId) };
}

async function member(projectId: string, permission: "read" | "write" | "admin", name: string = permission) {
  const userId = createUser(db, `U-${name}`);
  addCollaborator(db, projectId, userId, permission);
  return { userId, cookie: await authCookie(userId) };
}

const hasRow = (projectId: string, userId: string) =>
  db.prepare("SELECT 1 FROM collaborators WHERE project_id = ? AND user_id = ?").get(projectId, userId) !== undefined;

const collabsUrl = (p: string) => `/api/projects/${p}/collaborators`;
const SAME_ORIGIN = { "sec-fetch-site": "same-origin" };

describe.skipIf(TARGET !== "rust")("GET collaborators (D-402.1)", () => {
  it("lists collaborators oldest first for the owner and an admin, without email or the owner", async () => {
    const s = await setup();
    const a = await member(s.projectId, "admin");
    const w = await member(s.projectId, "write");
    const r = await member(s.projectId, "read");
    const stamps: [string, string][] = [
      [w.userId, "2024-01-01 00:00:01"],
      [r.userId, "2024-01-01 00:00:02"],
      [a.userId, "2024-01-01 00:00:03"],
    ];
    for (const [u, t] of stamps) {
      db.prepare("UPDATE collaborators SET created_at = ? WHERE project_id = ? AND user_id = ?").run(t, s.projectId, u);
    }
    for (const cookie of [s.ownerCookie, a.cookie]) {
      const res = await request(server, "GET", collabsUrl(s.projectId), { cookie });
      expect(res.status).toBe(200);
      const list = res.json<Array<Record<string, unknown>>>();
      expect(list.map((e) => e.userId)).toEqual([w.userId, r.userId, a.userId]);
      for (const e of list) {
        expect(Object.keys(e).sort()).toEqual(
          ["addedViaShareLink", "avatarUrl", "createdAt", "displayName", "githubLogin", "permission", "userId"].sort(),
        );
        expect(e).not.toHaveProperty("email");
        expect(e.userId).not.toBe(s.ownerId);
      }
      expect(list.map((e) => e.permission)).toEqual(["write", "read", "admin"]);
      expect(list[0].displayName).toBe("U-write");
      expect(list[0].addedViaShareLink).toBeNull();
    }
  });

  it("is refused for a write collaborator and a stranger", async () => {
    const s = await setup();
    const w = await member(s.projectId, "write");
    const stranger = createUser(db, "Stranger");
    for (const cookie of [w.cookie, await authCookie(stranger)]) {
      const res = await request(server, "GET", collabsUrl(s.projectId), { cookie });
      expect(res.status).not.toBe(200);
    }
  });
});

describe.skipIf(TARGET !== "rust")("DELETE collaborator (D-402.2)", () => {
  const del = (p: string, u: string, cookie: string) =>
    request(server, "DELETE", `${collabsUrl(p)}/${u}`, { cookie });

  it("the owner removes a write collaborator", async () => {
    const s = await setup();
    const w = await member(s.projectId, "write");
    const res = await del(s.projectId, w.userId, s.ownerCookie);
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true, joinedViaLink: null, linkStillActive: false }); // D-408.4
    expect(hasRow(s.projectId, w.userId)).toBe(false);
  });

  it("an admin removes a read collaborator but not another admin", async () => {
    const s = await setup();
    const a = await member(s.projectId, "admin");
    const a2 = await member(s.projectId, "admin", "admin2");
    const r = await member(s.projectId, "read");
    expect((await del(s.projectId, r.userId, a.cookie)).status).toBe(200);
    expect(hasRow(s.projectId, r.userId)).toBe(false);
    const res = await del(s.projectId, a2.userId, a.cookie);
    expect(res.status).toBe(403);
    expect(res.json()).toEqual({ error: "Forbidden" });
    expect(hasRow(s.projectId, a2.userId)).toBe(true);
  });

  it("a write collaborator cannot remove another collaborator", async () => {
    const s = await setup();
    const w = await member(s.projectId, "write");
    const r = await member(s.projectId, "read");
    const res = await del(s.projectId, r.userId, w.cookie);
    expect(res.status).not.toBe(200);
    expect(hasRow(s.projectId, r.userId)).toBe(true);
  });

  it("a read collaborator removes themselves", async () => {
    const s = await setup();
    const r = await member(s.projectId, "read");
    const res = await del(s.projectId, r.userId, r.cookie);
    expect(res.status).toBe(200);
    expect(hasRow(s.projectId, r.userId)).toBe(false);
  });

  it("removing a non-collaborator is 404", async () => {
    const s = await setup();
    const stranger = createUser(db, "Stranger");
    const res = await del(s.projectId, stranger, s.ownerCookie);
    expect(res.status).toBe(404);
    expect(res.json()).toEqual({ error: "Collaborator not found" });
  });
});

describe.skipIf(TARGET !== "rust")("sockets close on access changes (D-402.2, D-403, D-405)", () => {
  it("removing a collaborator closes their socket and a reconnect gets no sync", async () => {
    const s = await setup();
    const w = await member(s.projectId, "write");
    const c = open(s.projectId, { cookie: w.cookie });
    await c.next("sync", { ms: 5000 });
    const res = await request(server, "DELETE", `${collabsUrl(s.projectId)}/${w.userId}`, { cookie: s.ownerCookie });
    expect(res.status).toBe(200);
    await expectRevokeClose(c);
    await expectNoSync(open(s.projectId, { cookie: w.cookie }));
  });

  it("revoking a link removes the people who joined through it, not the others", async () => {
    const s = await setup();
    const create = await request(server, "POST", `/api/projects/${s.projectId}/shares`, {
      cookie: s.ownerCookie,
      json: { permission: "write" },
    });
    expect(create.status).toBe(201);
    const { id, token } = create.json<{ id: string; token: string }>();
    const x = createUser(db, "X");
    const xCookie = await authCookie(x);
    const join = await request(server, "POST", `/api/shares/${token}/join`, { cookie: xCookie });
    expect(join.status).toBe(200);
    const y = await member(s.projectId, "write", "Y");
    expect(hasRow(s.projectId, x)).toBe(true);
    const c = open(s.projectId, { cookie: xCookie });
    await c.next("sync", { ms: 5000 });
    const res = await request(server, "DELETE", `/api/projects/${s.projectId}/shares/${id}`, { cookie: s.ownerCookie });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(hasRow(s.projectId, x)).toBe(false);
    expect(hasRow(s.projectId, y.userId)).toBe(true);
    await expectRevokeClose(c);
    expect((await request(server, "GET", `/api/projects/${s.projectId}`, { cookie: xCookie })).status).not.toBe(200);
    expect((await request(server, "GET", `/api/projects/${s.projectId}`, { cookie: y.cookie })).status).toBe(200);
  });

  it("an expiring link closes its anonymous socket", async () => {
    const s = await setup();
    const t = createShareLink(db, s.projectId, s.ownerId, {
      permission: "read",
      expiresAt: new Date(Date.now() + 3000).toISOString(),
    });
    const started = Date.now();
    const c = open(s.projectId, { shareToken: t });
    await c.next("sync", { ms: 2500 });
    await expectRevokeClose(c, Math.max(1000, 3000 - (Date.now() - started)) + 3000);
  });

  it("logout closes that sign-in's sockets", async () => {
    const email = `acl-${randomUUID().slice(0, 8)}@example.com`;
    const reg = await request(server, "POST", "/api/auth/register", {
      json: { email, password: "Str0ng-passw0rd!", displayName: "Reg" },
      headers: { "x-real-ip": ip(), ...SAME_ORIGIN },
    });
    expect(reg.status).toBe(201);
    const cookie = `token=${cookies(reg).get("token")?.value ?? ""}`;
    const proj = await request(server, "POST", "/api/projects", { cookie, json: { name: "Mine" } });
    expect(proj.status).toBeLessThan(300);
    const projectId = proj.json<{ id: string }>().id;
    const c = open(projectId, { cookie });
    await c.next("sync", { ms: 5000 });
    const out = await request(server, "POST", "/api/auth/logout", {
      cookie,
      json: {},
      headers: { "x-real-ip": ip(), ...SAME_ORIGIN },
    });
    expect(out.status).toBe(200);
    await expectRevokeClose(c);
  });

  it("an expiring JWT closes its socket", async () => {
    const s = await setup();
    const cookie = `token=${await tokenFor(s.ownerId, { expiresIn: "3s" })}`;
    const c = open(s.projectId, { cookie });
    await c.next("sync", { ms: 2500 });
    await expectRevokeClose(c, 6500);
  });
});

describe.skipIf(TARGET !== "rust")("capped links are invitations (D-404)", () => {
  const INVITATION = {
    error: "This link is an invitation: sign in and join to open it",
    joinRequired: true,
  };

  it("anonymous reads of a capped link are refused", async () => {
    const s = await setup();
    const t = createShareLink(db, s.projectId, s.ownerId, { maxUses: 5, useCount: 1 });
    for (const suffix of ["project", "files-all", "files/main.typ"]) {
      const res = await request(server, "GET", `/api/shared/${t}/${suffix}`);
      expect(res.status, suffix).toBe(403);
      expect(res.json()).toEqual(INVITATION);
    }
    const bad = await request(server, "GET", "/api/shared/no-such-token/project");
    expect(bad.status).toBe(404);
  });

  it("resolve says joinRequired for capped links only (the key is absent otherwise, D-404.3)", async () => {
    const s = await setup();
    const capped = createShareLink(db, s.projectId, s.ownerId, { maxUses: 5, useCount: 1 });
    const open_ = createShareLink(db, s.projectId, s.ownerId, {});
    const a = await request(server, "GET", `/api/shares/${capped}`);
    expect(a.status).toBe(200);
    expect(a.json<{ joinRequired: boolean }>().joinRequired).toBe(true);
    const b = await request(server, "GET", `/api/shares/${open_}`);
    expect(b.status).toBe(200);
    expect(b.json()).not.toHaveProperty("joinRequired");
  });

  it("an anonymous socket on a capped link gets no sync, and joining opens the project", async () => {
    const s = await setup();
    const t = createShareLink(db, s.projectId, s.ownerId, { maxUses: 5, useCount: 1 });
    await expectNoSync(open(s.projectId, { shareToken: t }));
    const u = createUser(db, "Joiner");
    const cookie = await authCookie(u);
    const join = await request(server, "POST", `/api/shares/${t}/join`, { cookie });
    expect(join.status).toBe(200);
    expect((await request(server, "GET", `/api/projects/${s.projectId}`, { cookie })).status).toBe(200);
    const c = open(s.projectId, { cookie });
    await c.next("sync", { ms: 5000 });
  });
});

describe.skipIf(TARGET !== "rust")("removals stick and joins never count twice (D-407)", () => {
  const MOVED = { error: "You were removed from this project. Ask for a new link." };
  const makeLink = async (s: Setup, permission: "read" | "write") => {
    const res = await request(server, "POST", `/api/projects/${s.projectId}/shares`, {
      cookie: s.ownerCookie,
      json: { permission },
    });
    expect(res.status).toBe(201);
    return res.json<{ id: string; token: string }>();
  };
  const join = (token: string, cookie: string) => request(server, "POST", `/api/shares/${token}/join`, { cookie });
  const useCount = (token: string) =>
    (db.prepare("SELECT use_count FROM share_links WHERE token = ?").get(token) as { use_count: number }).use_count;

  it("the owner opening their own link counts nothing and writes no row", async () => {
    const s = await setup();
    const l = createShareLink(db, s.projectId, s.ownerId, { permission: "read", maxUses: 5 });
    const res = await join(l, s.ownerCookie);
    expect(res.status).toBe(200);
    expect(useCount(l)).toBe(0);
    expect(hasRow(s.projectId, s.ownerId)).toBe(false);
  });

  it("an existing collaborator re-joining the same link counts nothing", async () => {
    const s = await setup();
    const l = await makeLink(s, "read");
    const u = createUser(db, "Rejoiner");
    const cookie = await authCookie(u);
    expect((await join(l.token, cookie)).status).toBe(200);
    expect(useCount(l.token)).toBe(1);
    expect((await join(l.token, cookie)).status).toBe(200);
    expect(useCount(l.token)).toBe(1);
  });

  it("revoking the link that raised a permission removes the collaborator and closes the socket", async () => {
    const s = await setup();
    const l1 = await makeLink(s, "read");
    const l2 = await makeLink(s, "write");
    const u = createUser(db, "Raised");
    const cookie = await authCookie(u);
    expect((await join(l1.token, cookie)).status).toBe(200);
    expect((await join(l2.token, cookie)).status).toBe(200);
    const row = db
      .prepare("SELECT added_via_share_link AS via, permission FROM collaborators WHERE project_id = ? AND user_id = ?")
      .get(s.projectId, u) as { via: string; permission: string };
    expect(row).toEqual({ via: l2.id, permission: "write" });
    const c = open(s.projectId, { cookie });
    await c.next("sync", { ms: 5000 });
    const del = await request(server, "DELETE", `/api/projects/${s.projectId}/shares/${l2.id}`, {
      cookie: s.ownerCookie,
    });
    expect(del.status).toBe(200);
    expect(hasRow(s.projectId, u)).toBe(false);
    await expectRevokeClose(c);
  });

  it("a removed user cannot rejoin through the old link, but can through a newer one", async () => {
    const s = await setup();
    const l1 = await makeLink(s, "read");
    const u = createUser(db, "Removed");
    const cookie = await authCookie(u);
    expect((await join(l1.token, cookie)).status).toBe(200);
    const del = await request(server, "DELETE", `${collabsUrl(s.projectId)}/${u}`, { cookie: s.ownerCookie });
    expect(del.status).toBe(200);
    const before = useCount(l1.token);
    const refused = await join(l1.token, cookie);
    expect(refused.status).toBe(403);
    expect(refused.json()).toEqual(MOVED);
    expect(hasRow(s.projectId, u)).toBe(false);
    expect(useCount(l1.token)).toBe(before);
    await sleep(1100); // times have 1 s resolution
    const l2 = await makeLink(s, "read");
    expect((await join(l2.token, cookie)).status).toBe(200);
    expect(hasRow(s.projectId, u)).toBe(true);
  });

  it("a user who removes themselves can join the same link again", async () => {
    const s = await setup();
    const l1 = await makeLink(s, "read");
    const u = createUser(db, "Leaver");
    const cookie = await authCookie(u);
    expect((await join(l1.token, cookie)).status).toBe(200);
    const del = await request(server, "DELETE", `${collabsUrl(s.projectId)}/${u}`, { cookie });
    expect(del.status).toBe(200);
    expect(hasRow(s.projectId, u)).toBe(false);
    expect((await join(l1.token, cookie)).status).toBe(200);
    expect(hasRow(s.projectId, u)).toBe(true);
  });
});

describe.skipIf(TARGET !== "rust")("a removed person's sign-in never re-opens the project through an old link (D-408)", () => {
  const MOVED = { error: "You were removed from this project. Ask for a new link." };
  const mintLink = async (cookie: string, projectId: string, permission: "read" | "write") => {
    const res = await request(server, "POST", `/api/projects/${projectId}/shares`, { cookie, json: { permission } });
    expect(res.status).toBe(201);
    return res.json<{ id: string; token: string }>();
  };
  const join = (token: string, cookie: string) => request(server, "POST", `/api/shares/${token}/join`, { cookie });
  const remove = (s: Setup, userId: string) =>
    request(server, "DELETE", `${collabsUrl(s.projectId)}/${userId}`, { cookie: s.ownerCookie });

  it("the removed person's socket with the old link gets no sync, an anonymous one does", async () => {
    const s = await setup();
    const l = await mintLink(s.ownerCookie, s.projectId, "write");
    const b = createUser(db, "B");
    const bCookie = await authCookie(b);
    expect((await join(l.token, bCookie)).status).toBe(200);
    expect((await remove(s, b)).status).toBe(200);
    await expectNoSync(open(s.projectId, { cookie: bCookie, shareToken: l.token }));
    // an uncapped link stays usable anonymously, D-408.4
    await open(s.projectId, { shareToken: l.token }).next("sync", { ms: 5000 });
  });

  it("the shared HTTP routes refuse the removed person's cookie and answer without one", async () => {
    const s = await setup();
    const l = await mintLink(s.ownerCookie, s.projectId, "write");
    const b = createUser(db, "B");
    const bCookie = await authCookie(b);
    expect((await join(l.token, bCookie)).status).toBe(200);
    expect((await remove(s, b)).status).toBe(200);
    const refused = await request(server, "GET", `/api/shared/${l.token}/project`, { cookie: bCookie });
    expect(refused.status).toBe(403);
    expect(refused.json()).toEqual(MOVED);
    expect((await request(server, "GET", `/api/shared/${l.token}/project`)).status).toBe(200);
  });

  it("a link minted by the removed person stops working for everyone", async () => {
    const s = await setup();
    const b = await member(s.projectId, "admin", "B");
    const m = await mintLink(b.cookie, s.projectId, "write");
    const c = open(s.projectId, { shareToken: m.token });
    await c.next("sync", { ms: 5000 });
    expect((await remove(s, b.userId)).status).toBe(200);
    await expectRevokeClose(c);
    const row = db.prepare("SELECT is_active FROM share_links WHERE id = ?").get(m.id) as { is_active: number };
    expect(row.is_active).toBe(0);
    expect((await request(server, "GET", `/api/shares/${m.token}`)).status).not.toBe(200);
  });

  it("the removal answer names the link the person joined through", async () => {
    const s = await setup();
    const l = await mintLink(s.ownerCookie, s.projectId, "read");
    const b = createUser(db, "B");
    expect((await join(l.token, await authCookie(b))).status).toBe(200);
    const first = await remove(s, b);
    expect(first.status).toBe(200);
    expect(first.json()).toEqual({ ok: true, joinedViaLink: l.id, linkStillActive: true });
    const cId = createUser(db, "C");
    expect((await join(l.token, await authCookie(cId))).status).toBe(200);
    // revoking the link removes its people (D-403): put C's row back to ask about a link that is no longer active
    const revoke = await request(server, "DELETE", `/api/projects/${s.projectId}/shares/${l.id}`, {
      cookie: s.ownerCookie,
    });
    expect(revoke.status).toBe(200);
    db.prepare(
      "INSERT INTO collaborators (id, project_id, user_id, permission, added_via_share_link) VALUES (?, ?, ?, 'read', ?)",
    ).run(randomUUID(), s.projectId, cId, l.id);
    const second = await remove(s, cId);
    expect(second.status).toBe(200);
    expect(second.json()).toEqual({ ok: true, joinedViaLink: l.id, linkStillActive: false });
  });
});
