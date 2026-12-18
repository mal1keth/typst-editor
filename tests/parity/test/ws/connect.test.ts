// Parity: the /ws/yjs handshake (plan §1 H1-H6 minus H6, O4, S5, L1). Ports apps/server/test/ws-authorize.test.ts
// (every case, as a socket: a `sync` or a 1008 "Unauthorized"), ws-integration.test.ts except :228 and :249
// (UNIT_ONLY.md), and templates-routes.test.ts:513.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";
import { authCookie, tokenFor } from "../../src/auth.js";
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
import { TARGET } from "../../src/target.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { connect, docText, settle, syncDoc, until, type ConnectOptions, type WsConn } from "../../src/ws.js";

const OUT_OF_DATE = "This page is out of date. Reload it to keep editing.";
const MAX_WS_MESSAGE_BYTES = 8 * 1024 * 1024;
const CONTENT = "= Hello\n\nSecret project content.";

let server: TestServer;
let db: Db;
const conns: WsConn[] = [];

beforeAll(async () => {
  server = await startServer({ env: { YJS_SAVE_DEBOUNCE_MS: "200", YJS_GC_MS: "60000" } });
  db = openDb(server);
});

afterAll(async () => {
  for (const c of conns) c.terminate();
  db.close();
  await stopAll();
});

/** connect(), remembered so that afterAll closes it. */
function open(projectId: string, file: string, opts: ConnectOptions = {}): WsConn {
  const c = connect(server, projectId, file, opts);
  conns.push(c);
  return c;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface World {
  ownerId: string;
  projectId: string;
  otherProjectId: string;
  ownerCookie: string;
  writerId: string;
  writerCookie: string;
  readerId: string;
  readerCookie: string;
  strangerId: string;
  strangerCookie: string;
  readLink: string;
  writeLink: string;
  otherProjectLink: string;
}

/** ws-authorize.test.ts's fixture, a fresh one per test so that presence never carries over. */
async function world(): Promise<World> {
  const ownerId = createUser(db, "Owner");
  const projectId = createProject(server, db, ownerId, { "main.typ": CONTENT, "ro.typ": "read only" });
  const otherProjectId = createProject(server, db, ownerId, { "main.typ": "other" });
  const writerId = createUser(db, "Writer");
  addCollaborator(db, projectId, writerId, "write");
  const readerId = createUser(db, "Reader");
  addCollaborator(db, projectId, readerId, "read");
  const strangerId = createUser(db, "Stranger");
  return {
    ownerId,
    projectId,
    otherProjectId,
    ownerCookie: await authCookie(ownerId),
    writerId,
    writerCookie: await authCookie(writerId),
    readerId,
    readerCookie: await authCookie(readerId),
    strangerId,
    strangerCookie: await authCookie(strangerId),
    readLink: createShareLink(db, projectId, ownerId, { permission: "read" }),
    writeLink: createShareLink(db, projectId, ownerId, { permission: "write" }),
    otherProjectLink: createShareLink(db, otherProjectId, ownerId, { permission: "write" }),
  };
}

/** Closed 1008 "Unauthorized" with no message at all. */
async function expectUnauthorized(c: WsConn): Promise<void> {
  expect(await c.closed).toEqual({ code: 1008, reason: "Unauthorized" });
  expect(c.count()).toBe(0);
}

/** Accepted: a sync, then a presence that names `user` (null: the one anonymous entry). */
async function expectAccepted(
  c: WsConn,
  expected: { readOnly: boolean; user: { userId: string; displayName: string } | null },
): Promise<void> {
  const sync = await c.next("sync", { ms: 5000 });
  expect(sync.readOnly).toBe(expected.readOnly ? true : undefined);
  const presence = await c.next("presence", { ms: 5000 });
  const users = presence.users as Array<Record<string, unknown>>;
  if (expected.user) {
    expect(users).toContainEqual(expect.objectContaining(expected.user));
    expect(users.some((u) => u.anonymous === true)).toBe(false);
  } else {
    expect(users).toEqual([
      { userId: "__anonymous__", displayName: "Anonymous", avatarUrl: null, anonymous: true },
    ]);
  }
}

describe("H3/H4: who may connect (ws-authorize.test.ts, as sockets)", () => {
  describe("JWT", () => {
    it("owner gets owner with user info", async () => {
      const w = await world();
      const c = open(w.projectId, "main.typ", { cookie: w.ownerCookie });
      await expectAccepted(c, { readOnly: false, user: { userId: w.ownerId, displayName: "Owner" } });
      expect(docText(syncDoc(await c.next("sync")))).toBe(CONTENT);
    });

    it("write collaborator gets write", async () => {
      const w = await world();
      const c = open(w.projectId, "main.typ", { cookie: w.writerCookie });
      await expectAccepted(c, { readOnly: false, user: { userId: w.writerId, displayName: "Writer" } });
    });

    it("read collaborator gets read", async () => {
      const w = await world();
      const c = open(w.projectId, "main.typ", { cookie: w.readerCookie });
      await expectAccepted(c, { readOnly: true, user: { userId: w.readerId, displayName: "Reader" } });
    });

    it("stranger with a valid JWT and no share token is denied", async () => {
      const w = await world();
      await expectUnauthorized(open(w.projectId, "main.typ", { cookie: w.strangerCookie }));
    });

    it("no credentials at all is denied", async () => {
      const w = await world();
      await expectUnauthorized(open(w.projectId, "main.typ"));
    });

    it("garbage JWT and no share token is denied", async () => {
      const w = await world();
      await expectUnauthorized(open(w.projectId, "main.typ", { cookie: "token=not-a-jwt" }));
      await expectUnauthorized(open(w.projectId, "main.typ", { token: "not-a-jwt" }));
    });

    it("a valid JWT for a user that does not exist is denied", async () => {
      const w = await world();
      const ghost = await authCookie("no-such-user-id-0000000");
      await expectUnauthorized(open(w.projectId, "main.typ", { cookie: ghost }));
    });
  });

  describe("share tokens", () => {
    it("anonymous + read share token gets read, no user info", async () => {
      const w = await world();
      await expectAccepted(open(w.projectId, "main.typ", { shareToken: w.readLink }), { readOnly: true, user: null });
    });

    it("anonymous + write share token gets write", async () => {
      const w = await world();
      await expectAccepted(open(w.projectId, "main.typ", { shareToken: w.writeLink }), {
        readOnly: false,
        user: null,
      });
    });

    it("share token for a different project is denied", async () => {
      const w = await world();
      await expectUnauthorized(open(w.projectId, "main.typ", { shareToken: w.otherProjectLink }));
    });

    it("unknown share token is denied", async () => {
      const w = await world();
      await expectUnauthorized(open(w.projectId, "main.typ", { shareToken: "nope" }));
    });

    it("inactive share token is denied", async () => {
      const w = await world();
      const t = createShareLink(db, w.projectId, w.ownerId, { isActive: false });
      await expectUnauthorized(open(w.projectId, "main.typ", { shareToken: t }));
    });

    it("expired share token is denied", async () => {
      const w = await world();
      const t = createShareLink(db, w.projectId, w.ownerId, { expiresAt: new Date(Date.now() - 60_000).toISOString() });
      await expectUnauthorized(open(w.projectId, "main.typ", { shareToken: t }));
    });

    it("not-yet-expired share token is allowed", async () => {
      const w = await world();
      const t = createShareLink(db, w.projectId, w.ownerId, {
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
      await expectAccepted(open(w.projectId, "main.typ", { shareToken: t }), { readOnly: true, user: null });
    });

    it("share token at maxUses is denied", async () => {
      const w = await world();
      const t = createShareLink(db, w.projectId, w.ownerId, { maxUses: 2, useCount: 2 });
      await expectUnauthorized(open(w.projectId, "main.typ", { shareToken: t }));
    });

    it("share token under maxUses is allowed", async () => {
      const w = await world();
      const t = createShareLink(db, w.projectId, w.ownerId, { maxUses: 2, useCount: 1 });
      // D-404: on Rust a capped link is an invitation and grants nothing to an anonymous socket.
      if (TARGET === "rust") return expectUnauthorized(open(w.projectId, "main.typ", { shareToken: t }));
      await expectAccepted(open(w.projectId, "main.typ", { shareToken: t }), { readOnly: true, user: null });
    });

    it("connecting does not use up the link (no use_count change)", async () => {
      const w = await world();
      const t = createShareLink(db, w.projectId, w.ownerId, { maxUses: 5, useCount: 1 });
      // D-404: on Rust a capped link grants nothing to an anonymous socket (and still counts no use).
      if (TARGET === "rust") await expectUnauthorized(open(w.projectId, "main.typ", { shareToken: t }));
      else await expectAccepted(open(w.projectId, "main.typ", { shareToken: t }), { readOnly: true, user: null });
      const row = db.prepare("SELECT use_count FROM share_links WHERE token=?").get(t) as { use_count: number };
      expect(row.use_count).toBe(1);
    });

    it("stranger with JWT + valid share token gets the link permission and keeps user info", async () => {
      const w = await world();
      const c = open(w.projectId, "main.typ", { cookie: w.strangerCookie, shareToken: w.writeLink });
      await expectAccepted(c, { readOnly: false, user: { userId: w.strangerId, displayName: "Stranger" } });
    });

    it("stranger with JWT + share token for another project is denied", async () => {
      const w = await world();
      await expectUnauthorized(
        open(w.projectId, "main.typ", { cookie: w.strangerCookie, shareToken: w.otherProjectLink }),
      );
    });

    it("read collaborator + write share token gets the higher (write)", async () => {
      const w = await world();
      const c = open(w.projectId, "main.typ", { cookie: w.readerCookie, shareToken: w.writeLink });
      await expectAccepted(c, { readOnly: false, user: { userId: w.readerId, displayName: "Reader" } });
    });

    it("write collaborator + read share token keeps write", async () => {
      const w = await world();
      const c = open(w.projectId, "main.typ", { cookie: w.writerCookie, shareToken: w.readLink });
      await expectAccepted(c, { readOnly: false, user: { userId: w.writerId, displayName: "Writer" } });
    });

    it("owner + read share token stays owner", async () => {
      const w = await world();
      const c = open(w.projectId, "main.typ", { cookie: w.ownerCookie, shareToken: w.readLink });
      await expectAccepted(c, { readOnly: false, user: { userId: w.ownerId, displayName: "Owner" } });
    });

    it("invalid JWT + valid share token gets link permission with no user info", async () => {
      const w = await world();
      const c = open(w.projectId, "main.typ", { token: "expired.or.invalid", shareToken: w.readLink });
      await expectAccepted(c, { readOnly: true, user: null });
    });
  });

  describe("project and path validation", () => {
    it("nonexistent project is denied even for a valid user", async () => {
      const w = await world();
      await expectUnauthorized(open("doesNotExist123", "main.typ", { cookie: w.ownerCookie }));
    });

    // Reaches the route: closed 1008 after the upgrade (ws-integration's traversal shapes and ws-authorize's list).
    for (const bad of ["../", "../x", "a/b", "abc%2F", "..\\x", "x".repeat(65)]) {
      it(`invalid project id ${JSON.stringify(bad.slice(0, 20))} is denied (owner JWT + share token)`, async () => {
        const w = await world();
        const c = open(w.projectId, "main.typ", {
          cookie: w.ownerCookie,
          shareToken: w.readLink,
          path: `/ws/yjs/${encodeURIComponent(bad)}/main.typ`,
        });
        await expectUnauthorized(c);
      });
    }

    // The URL (or the route) never reaches the handler for these: either refused way is a refusal.
    for (const bad of ["..", ""]) {
      it(`invalid project id ${JSON.stringify(bad)} is refused (owner JWT + share token)`, async () => {
        const w = await world();
        const c = open(w.projectId, "main.typ", {
          cookie: w.ownerCookie,
          shareToken: w.readLink,
          path: `/ws/yjs/${encodeURIComponent(bad)}/main.typ`,
        });
        const close = await c.closed;
        expect(close.code === 1008 || close.reason.startsWith("HTTP ")).toBe(true);
        expect(c.count()).toBe(0);
      });
    }

    for (const bad of ["../../db.sqlite", "a/../../x", "/etc/passwd", "a\0b", "..\\x"]) {
      it(`invalid file path ${JSON.stringify(bad)} is denied for the owner`, async () => {
        const w = await world();
        const c = open(w.projectId, bad, { cookie: w.ownerCookie });
        await expectUnauthorized(c);
      });
    }

    for (const bad of ["..", ""]) {
      it(`invalid file path ${JSON.stringify(bad)} is refused for the owner`, async () => {
        const w = await world();
        const c = open(w.projectId, bad, { cookie: w.ownerCookie });
        const close = await c.closed;
        expect(close.code === 1008 || close.reason.startsWith("HTTP ")).toBe(true);
        expect(c.count()).toBe(0);
      });
    }

    it("a dotted file name is fine", async () => {
      const w = await world();
      const root = projectDir(server, w.projectId);
      expect(existsSync(join(root, "notes..old.typ"))).toBe(false);
      // Not on disk, and the owner is a real user: a sync with `missing`.
      const c = open(w.projectId, "notes..old.typ", { cookie: w.ownerCookie });
      expect((await c.next("sync")).missing).toBe(true);
    });
  });

  // ws-integration.test.ts: "refused connections"
  describe("refused connections (ws-integration)", () => {
    it("no cookie and no share token: zero messages, close 1008", async () => {
      const w = await world();
      await expectUnauthorized(open(w.projectId, "denied-anon.typ"));
      expect(existsSync(join(projectDir(server, w.projectId), "denied-anon.typ"))).toBe(false);
    });

    it("stranger JWT: zero messages, close 1008", async () => {
      const w = await world();
      await expectUnauthorized(open(w.projectId, "denied-stranger.typ", { cookie: w.strangerCookie }));
    });

    it("read share token for a different existing project: close 1008", async () => {
      const w = await world();
      await expectUnauthorized(open(w.otherProjectId, "main.typ", { shareToken: w.readLink }));
    });

    const traversalShapes: Array<[string, boolean]> = [
      // [path, reaches the route (so exactly 1008)]
      ["/ws/yjs/..%2F/main.typ", true],
      ["/ws/yjs/..%2F..%2F/db.sqlite", true],
      ["/ws/yjs/..%2F..%2Fdb.sqlite/x", true],
      ["/ws/yjs/..%2F..%2Fdb.sqlite", false], // single segment: the route does not match
      ["/ws/yjs/%2E%2E/db.sqlite", false], // URL-normalised away by the client
      ["/ws/yjs/..%5C..%5C/db.sqlite", true],
    ];
    for (const [path, reachesRoute] of traversalShapes) {
      it(`owner cookie + ${path}: zero messages, refused`, async () => {
        const w = await world();
        const c = open(w.projectId, "main.typ", { cookie: w.ownerCookie, path });
        const close = await c.closed;
        expect(c.count()).toBe(0);
        if (reachesRoute) expect(close).toEqual({ code: 1008, reason: "Unauthorized" });
        else expect(close.code === 1008 || close.reason.startsWith("HTTP ")).toBe(true);
      });
    }

    it("owner cookie + traversal in the file path segment: close 1008", async () => {
      const w = await world();
      const c = open(w.projectId, "main.typ", {
        cookie: w.ownerCookie,
        path: `/ws/yjs/${w.projectId}/..%2F..%2F..%2Fdb.sqlite`,
      });
      await expectUnauthorized(c);
    });

    it("share token + ..%2F project segment: close 1008", async () => {
      const w = await world();
      const c = open(w.projectId, "main.typ", { shareToken: w.readLink, path: "/ws/yjs/..%2F/main.typ" });
      await expectUnauthorized(c);
    });
  });
});

describe("allowed connections (ws-integration)", () => {
  it("owner receives a sync message that decodes to the file content", async () => {
    const w = await world();
    const c = open(w.projectId, "main.typ", { cookie: w.ownerCookie });
    const first = await c.next("sync");
    expect(c.messages[0]).toBe(first);
    expect(docText(syncDoc(first))).toBe(CONTENT);
  });

  it("read share token works for its own project and its updates are ignored", async () => {
    const w = await world();
    const owner = open(w.projectId, "ro.typ", { cookie: w.ownerCookie });
    await owner.next("sync");
    const reader = open(w.projectId, "ro.typ", { shareToken: w.readLink });
    const sync = await reader.next("sync");
    expect(docText(syncDoc(sync))).toBe("read only");

    // The reader tries to edit: the server ignores it.
    const d = syncDoc(sync);
    const before = Y.encodeStateVector(d);
    d.getText("content").insert(0, "HACKED ");
    reader.send({ type: "update", data: Array.from(Y.encodeStateAsUpdate(d, before)) });
    await sleep(300);
    expect(owner.count("update")).toBe(0);

    const late = open(w.projectId, "ro.typ", { cookie: w.ownerCookie });
    expect(docText(syncDoc(await late.next("sync")))).toBe("read only");
  });

  it("a path with spaces, slashes and non-ASCII characters is encoded once by the client and found", async () => {
    const ownerId = createUser(db, "Path owner");
    const projectId = createProject(server, db, ownerId, {
      "sub dir/a b.typ": "spaced",
      "é/ü#1.typ": "unicode",
    });
    const cookie = await authCookie(ownerId);
    expect(docText(syncDoc(await open(projectId, "sub dir/a b.typ", { cookie }).next("sync")))).toBe("spaced");
    expect(docText(syncDoc(await open(projectId, "é/ü#1.typ", { cookie }).next("sync")))).toBe("unicode");
  });
});

describe("H2: protocol version", () => {
  // The check comes first: before authorization, so even a valid owner of a real project gets the out-of-date
  // reason, and a stranger gets it instead of "Unauthorized".
  for (const [label, v] of [
    ["missing", null],
    ["1", "1"],
    ["4", "4"],
    ["empty", ""],
    ["2.0", "2.0"],
    ["3.0", "3.0"],
  ] as const) {
    it(`v=${label}: upgrade, then close 1008 with the out-of-date reason, no message`, async () => {
      const w = await world();
      const c = open(w.projectId, "main.typ", { cookie: w.ownerCookie, v });
      expect(await c.closed).toEqual({ code: 1008, reason: OUT_OF_DATE });
      expect(c.count()).toBe(0);
    });
  }

  // D-211: Node speaks v2 only and refuses v=3; the Rust server accepts it (the binary protocol).
  it(`v=3: ${TARGET === "rust" ? "accepted, the socket stays open and gets a message" : "refused as out of date"}`, async () => {
    const w = await world();
    const c = open(w.projectId, "main.typ", { cookie: w.ownerCookie, v: "3" });
    if (TARGET === "rust") {
      const gone = await Promise.race([c.closed, new Promise((r) => setTimeout(() => r(null), 500))]);
      expect(gone).toBeNull();
      await until(() => c.count() > 0, "a message on a v=3 socket");
    } else {
      expect(await c.closed).toEqual({ code: 1008, reason: OUT_OF_DATE });
      expect(c.count()).toBe(0);
    }
  });

  it("is checked before authorization", async () => {
    const w = await world();
    const anon = open(w.projectId, "main.typ", { v: "1" });
    expect(await anon.closed).toEqual({ code: 1008, reason: OUT_OF_DATE });
    const missingProject = open("doesNotExist123", "main.typ", { cookie: w.ownerCookie, v: null });
    expect(await missingProject.closed).toEqual({ code: 1008, reason: OUT_OF_DATE });
  });

  it("is checked before the path: a traversal path with a bad version gets the version reason", async () => {
    const w = await world();
    const c = open(w.projectId, "main.typ", {
      cookie: w.ownerCookie,
      v: "1",
      path: "/ws/yjs/..%2F/main.typ",
    });
    expect(await c.closed).toEqual({ code: 1008, reason: OUT_OF_DATE });
  });

  it("an out-of-date socket creates no document and no presence", async () => {
    const w = await world();
    const stale = open(w.projectId, "main.typ", { cookie: w.ownerCookie, v: "1" });
    await stale.closed;
    const c = open(w.projectId, "main.typ", { cookie: w.ownerCookie });
    const presence = await c.next("presence");
    expect((presence.users as unknown[]).length).toBe(1);
  });
});

describe("H3: credentials", () => {
  it("the cookie is used, and ?token= only when there is no cookie", async () => {
    const w = await world();
    const ownerJwt = await tokenFor(w.ownerId);
    const strangerJwt = await tokenFor(w.strangerId);

    // ?token= alone works.
    await expectAccepted(open(w.projectId, "main.typ", { token: ownerJwt }), {
      readOnly: false,
      user: { userId: w.ownerId, displayName: "Owner" },
    });
    // A cookie wins over ?token=: a valid cookie with a stranger's ?token= is the cookie's user.
    const both = open(w.projectId, "main.typ", { cookie: w.ownerCookie, token: strangerJwt });
    await expectAccepted(both, { readOnly: false, user: { userId: w.ownerId, displayName: "Owner" } });
    // An unusable cookie is not replaced by a valid ?token=.
    await expectUnauthorized(open(w.projectId, "main.typ", { cookie: "token=garbage", token: ownerJwt }));
  });

  it("an expired JWT is denied", async () => {
    const w = await world();
    const expired = await tokenFor(w.ownerId, { expiresIn: -60 });
    await expectUnauthorized(open(w.projectId, "main.typ", { cookie: `token=${expired}` }));
  });

  it("a JWT signed with another secret is denied", async () => {
    const w = await world();
    const forged = await tokenFor(w.ownerId, { secret: "another-secret-of-sufficient-length-0000" });
    await expectUnauthorized(open(w.projectId, "main.typ", { cookie: `token=${forged}` }));
  });
});

describe("H4: guest copies of a template (templates-routes.test.ts:513)", () => {
  let ipN = 0;
  const newIp = () => `10.6.0.${++ipN}`;

  it("denies guest A on guest B's copy, and everyone but the owner on a template project", async () => {
    const templateOwner = createUser(db, "Template owner");
    const files = { "main.typ": '#import "lib.typ": *\n= Invoice', "lib.typ": "#let x = 1" };
    const slug = "ws-tpl-1";
    const templateId = createProject(server, db, templateOwner, files, {
      name: "WS template",
      isTemplate: true,
      templateSlug: slug,
      templateCategory: "legal",
      templateDescription: "d",
      templateOrder: 1,
      templateUpdated: "2026-12",
    });
    for (const [path, content] of Object.entries(files)) {
      db.prepare(
        "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) VALUES (?, ?, ?, 0, ?)",
      ).run(`f-${templateId}-${path}`, templateId, path, Buffer.byteLength(content));
    }

    async function copyAsNewGuest(): Promise<{ cookie: string; projectId: string }> {
      const res = await request(server, "POST", `/api/templates/${slug}/copy`, { headers: { "x-real-ip": newIp() } });
      expect(res.status).toBe(201);
      const cookie = res.setCookies.map((l) => l.split(";")[0]!).find((l) => l.startsWith("token=") && l.length > 7)!;
      return { cookie, projectId: res.json<{ projectId: string }>().projectId };
    }
    const a = await copyAsNewGuest();
    const b = await copyAsNewGuest();
    const stranger = createUser(db, "Stranger");
    const strangerProject = createProject(server, db, stranger);
    const otherLink = createShareLink(db, strangerProject, stranger, { permission: "write" });
    const ownerCookie = await authCookie(templateOwner);

    await expectUnauthorized(open(b.projectId, "main.typ", { cookie: a.cookie }));
    expect((await open(b.projectId, "main.typ", { cookie: b.cookie }).next("sync")).readOnly).toBeUndefined();
    // A's copy of the same template grants nothing on B's.
    await expectUnauthorized(open(b.projectId, "main.typ"));

    expect(docText(syncDoc(await open(templateId, "main.typ", { cookie: ownerCookie }).next("sync")))).toBe(
      files["main.typ"],
    );
    await expectUnauthorized(open(templateId, "main.typ", { cookie: a.cookie }));
    await expectUnauthorized(open(templateId, "main.typ", { cookie: await authCookie(stranger) }));
    await expectUnauthorized(open(templateId, "main.typ"));
    await expectUnauthorized(open(templateId, "main.typ", { cookie: "token=not-a-jwt" }));
    await expectUnauthorized(open(templateId, "main.typ", { cookie: a.cookie, shareToken: otherLink }));
  });
});

describe("H5: message size limit (ws-integration)", () => {
  it("an oversize message closes the connection with 1009 and writes nothing", async () => {
    const w = await world();
    const c = open(w.projectId, "big.typ", { cookie: w.ownerCookie });
    await c.next("sync");
    c.sendRaw("x".repeat(MAX_WS_MESSAGE_BYTES + 1));
    expect((await c.closed).code).toBe(1009);
    await sleep(400); // longer than the save debounce
    expect(existsSync(join(projectDir(server, w.projectId), "big.typ"))).toBe(false);
  });

  it("a message of exactly the limit is accepted", async () => {
    const w = await world();
    const c = open(w.projectId, "limit.typ", { cookie: w.ownerCookie });
    await c.next("sync");
    c.sendRaw("x".repeat(MAX_WS_MESSAGE_BYTES));
    await sleep(500);
    expect(c.ws.readyState).toBe(c.ws.OPEN);
  });

  it("a message just under the limit is accepted", async () => {
    const w = await world();
    const c = open(w.projectId, "under.typ", { cookie: w.ownerCookie });
    await c.next("sync");
    c.send({ type: "awareness", pad: "x".repeat(1024 * 1024) });
    await sleep(200);
    expect(c.ws.readyState).toBe(c.ws.OPEN);
  });

  it("a binary frame over the limit closes with 1009 too", async () => {
    const w = await world();
    const c = open(w.projectId, "bigbin.typ", { cookie: w.ownerCookie });
    await c.next("sync");
    c.sendRaw(Buffer.alloc(MAX_WS_MESSAGE_BYTES + 1, 0x78));
    expect((await c.closed).code).toBe(1009);
  });
});

describe("O4/S5/L1: presence", () => {
  it("a joining socket gets sync first, then presence", async () => {
    const w = await world();
    const c = open(w.projectId, "main.typ", { cookie: w.ownerCookie });
    await c.next("presence");
    expect(c.messages.map((m) => m.type).slice(0, 2)).toEqual(["sync", "presence"]);
  });

  it("every join and leave is sent to the whole project, one entry per user in join order, anonymous last", async () => {
    const w = await world();
    const a = open(w.projectId, "main.typ", { cookie: w.ownerCookie });
    await a.next("presence");
    expect((a.messages.find((m) => m.type === "presence")!.users as unknown[]).length).toBe(1);

    // B (a collaborator) joins another file of the same project: presence is project-wide.
    const b = open(w.projectId, "ro.typ", { cookie: w.writerCookie });
    await b.next("presence");
    const aSeen = await a.next("presence", { after: 2 });
    expect((aSeen.users as Array<{ userId: string }>).map((u) => u.userId)).toEqual([w.ownerId, w.writerId]);

    // The same user on a second socket: still one entry.
    const b2 = open(w.projectId, "main.typ", { cookie: w.writerCookie });
    await b2.next("presence");
    await until(() => a.count("presence") >= 3, "a sees b2 join");
    const afterB2 = a.messages.filter((m) => m.type === "presence").at(-1)!;
    expect((afterB2.users as Array<{ userId: string }>).map((u) => u.userId)).toEqual([w.ownerId, w.writerId]);

    // Anonymous sockets become one trailing entry, counted.
    const anon1 = open(w.projectId, "main.typ", { shareToken: w.readLink });
    await anon1.next("presence");
    await until(() => a.count("presence") >= 4, "a sees anon1 join");
    expect(a.messages.filter((m) => m.type === "presence").at(-1)!.users).toEqual([
      expect.objectContaining({ userId: w.ownerId, displayName: "Owner" }),
      expect.objectContaining({ userId: w.writerId, displayName: "Writer" }),
      { userId: "__anonymous__", displayName: "Anonymous", avatarUrl: null, anonymous: true },
    ]);
    const anon2 = open(w.projectId, "ro.typ", { shareToken: w.readLink });
    await anon2.next("presence");
    await until(() => a.count("presence") >= 5, "a sees anon2 join");
    const users = a.messages.filter((m) => m.type === "presence").at(-1)!.users as Array<Record<string, unknown>>;
    expect(users.at(-1)).toEqual({
      userId: "__anonymous__",
      displayName: "2 anonymous",
      avatarUrl: null,
      anonymous: true,
    });

    // L1: a leave is sent too. B still has b2 open, so it stays; the anonymous count drops.
    anon2.terminate();
    await until(() => a.count("presence") >= 6, "a sees anon2 leave");
    expect((a.messages.filter((m) => m.type === "presence").at(-1)!.users as Array<Record<string, unknown>>).at(-1)).toEqual(
      { userId: "__anonymous__", displayName: "Anonymous", avatarUrl: null, anonymous: true },
    );
    b.terminate();
    await sleep(300);
    expect((a.messages.filter((m) => m.type === "presence").at(-1)!.users as Array<{ userId: string }>).map((u) => u.userId)).toEqual([
      w.ownerId,
      w.writerId,
      "__anonymous__",
    ]);
    b2.terminate();
    await until(
      () =>
        (a.messages.filter((m) => m.type === "presence").at(-1)!.users as Array<{ userId: string }>).every(
          (u) => u.userId !== w.writerId,
        ),
      "writer leaves the list",
    );
  });

  it("presence of a project does not leak into another project", async () => {
    const w = await world();
    const a = open(w.projectId, "main.typ", { cookie: w.ownerCookie });
    await a.next("presence");
    const other = open(w.otherProjectId, "main.typ", { cookie: w.ownerCookie });
    await other.next("presence");
    await settle(() => false, 200);
    expect(a.count("presence")).toBe(1);
    expect((other.messages.find((m) => m.type === "presence")!.users as unknown[]).length).toBe(1);
  });

  it("after a socket closes, a new one gets the file as before", async () => {
    const w = await world();
    const a = open(w.projectId, "main.typ", { cookie: w.ownerCookie });
    await a.next("presence");
    a.terminate();
    await a.closed;
    const again = open(w.projectId, "main.typ", { cookie: w.ownerCookie });
    expect(docText(syncDoc(await again.next("sync")))).toBe(CONTENT);
    await again.next("presence");
  });
});
