import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import {
  createGuest,
  createProject,
  createUser,
  openDb,
  projectDir,
  type Db,
} from "../../src/db.js";
import { request, type Res } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

const GONE = { error: "This template is no longer available" };
const TOO_MANY = { error: "Too many new documents from your network. Try again later or sign in." };
const GUEST_LIMIT = { error: "Sign in to create more documents", code: "guest_limit" };
const GUEST_CREATE_IP_LIMIT = 10;
const GUEST_PROJECT_LIMIT = 20;
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80]);
const MAIN = '#import "lib.typ": *\n= Invoice';

let server: TestServer;
let db: Db;
let owner: string;
let n = 0;
let ipN = 0;

function newIp(): string {
  ipN++;
  return "10.2." + Math.floor(ipN / 250) + "." + ((ipN % 250) + 1);
}

interface Made {
  id: string;
  slug: string;
  name: string;
}

function makeTemplate(
  files: Record<string, string | Buffer> = { "main.typ": MAIN, "lib.typ": "#let x = 1" },
  isTemplate = true,
): Made {
  n++;
  const slug = "tpl-" + n;
  const name = "Template " + n;
  const id = createProject(server, db, owner, files, {
    name,
    isTemplate,
    templateSlug: slug,
    templateCategory: "legal",
    templateDescription: "Description " + n,
    templateOrder: n,
    templateUpdated: "2026-12",
  });
  for (const [path, content] of Object.entries(files)) {
    db.prepare(
      "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) VALUES (?, ?, ?, 0, ?)",
    ).run(randomUUID(), id, path, Buffer.byteLength(content));
  }
  return { id, slug, name };
}

function copy(slug: string, opts: { cookie?: string; ip?: string } = {}): Promise<Res> {
  return request(server, "POST", "/api/templates/" + slug + "/copy", {
    cookie: opts.cookie,
    headers: { "x-real-ip": opts.ip ?? newIp() },
  });
}

function sessionCookie(res: Res): string | null {
  for (const line of res.setCookies) {
    if (!line.startsWith("token=")) continue;
    const value = line.split(";")[0]!.slice("token=".length);
    if (value !== "") return "token=" + value;
  }
  return null;
}

function guestCount(): number {
  const r = db.prepare("SELECT COUNT(*) AS n FROM users WHERE auth_provider='guest'").get() as { n: number };
  return r.n;
}

function row(id: string): Record<string, unknown> | undefined {
  return db.prepare("SELECT * FROM projects WHERE id=?").get(id) as Record<string, unknown> | undefined;
}

async function copyAsNewGuest(slug: string): Promise<{ cookie: string; projectId: string; userId: string }> {
  const res = await copy(slug);
  expect(res.status).toBe(201);
  const projectId = res.json<{ projectId: string }>().projectId;
  return {
    cookie: sessionCookie(res)!,
    projectId,
    userId: row(projectId)!.owner_id as string,
  };
}

function readFile(id: string, path: string): string {
  return readFileSync(join(projectDir(server, id), path), "utf8");
}

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
  owner = createUser(db, "Template owner");
});

afterAll(async () => {
  db.close();
  await stopAll();
});

describe("copying a template", () => {
  it("copy without a cookie creates a guest, sets a 30-day cookie and returns a project the guest owns", async () => {
    const t = makeTemplate();
    const before = guestCount();

    const res = await copy(t.slug);
    expect(res.status).toBe(201);
    expect(guestCount()).toBe(before + 1);
    const body = res.json<{ projectId: string }>();
    expect(body).toEqual({ projectId: expect.any(String) });
    const projectId = body.projectId;

    const tokenLine = res.setCookies.find((l) => l.startsWith("token="))!;
    expect(tokenLine).toContain("Max-Age=2592000");
    expect(tokenLine).toContain("HttpOnly");
    expect(tokenLine).toContain("SameSite=Lax");
    expect(tokenLine).toContain("Path=/");
    const cookie = sessionCookie(res)!;

    const p = row(projectId)!;
    expect(p).toMatchObject({
      name: t.name,
      main_file: "main.typ",
      copied_from_template: t.slug,
      is_template: 0,
      template_slug: null,
      template_category: null,
      template_description: null,
      template_order: null,
      template_updated: null,
    });
    const ownerRow = db.prepare("SELECT auth_provider FROM users WHERE id=?").get(p.owner_id) as {
      auth_provider: string;
    };
    expect(ownerRow.auth_provider).toBe("guest");

    const me = await request(server, "GET", "/api/auth/me", { cookie });
    expect(me.status).toBe(200);
    expect(me.json()).toMatchObject({ id: p.owner_id, isGuest: true });

    const list = await request(server, "GET", "/api/projects", { cookie });
    expect(list.json<{ owned: { id: string }[] }>().owned.map((x) => x.id)).toEqual([projectId]);
  });

  it("copy with a stale cookie (deleted user) creates a fresh guest instead of failing", async () => {
    const t = makeTemplate();
    const gone = createGuest(db);
    const stale = await authCookie(gone);
    db.prepare("DELETE FROM users WHERE id=?").run(gone);

    const res = await copy(t.slug, { cookie: stale });
    expect(res.status).toBe(201);
    const projectId = res.json<{ projectId: string }>().projectId;
    const p = row(projectId)!;
    expect(p.owner_id).not.toBe(gone);
    const ownerRow = db.prepare("SELECT auth_provider FROM users WHERE id=?").get(p.owner_id) as {
      auth_provider: string;
    };
    expect(ownerRow.auth_provider).toBe("guest");

    const fresh = sessionCookie(res);
    expect(fresh).not.toBeNull();
    expect(fresh).not.toBe(stale);
    const me = await request(server, "GET", "/api/auth/me", { cookie: fresh! });
    expect(me.json()).toMatchObject({ id: p.owner_id, isGuest: true });

    const forged = await copy(t.slug, { cookie: "token=not-a-jwt" });
    expect(forged.status).toBe(201);
  });

  it("copy as a real user creates the project in their account and no guest", async () => {
    const t = makeTemplate();
    const user = createUser(db, "Real");
    const before = guestCount();

    const res = await copy(t.slug, { cookie: await authCookie(user) });
    expect(res.status).toBe(201);
    expect(guestCount()).toBe(before);
    expect(sessionCookie(res)).toBeNull();
    expect(row(res.json<{ projectId: string }>().projectId)).toMatchObject({
      owner_id: user,
      name: t.name,
      copied_from_template: t.slug,
      is_template: 0,
    });

    const guest = createGuest(db);
    const guestRes = await copy(t.slug, { cookie: await authCookie(guest) });
    expect(guestRes.status).toBe(201);
    expect(row(guestRes.json<{ projectId: string }>().projectId)!.owner_id).toBe(guest);
    expect(guestCount()).toBe(before + 1);
  });

  it("copy duplicates files byte-exact and leaves the template untouched after the copy is edited", async () => {
    const t = makeTemplate();
    const logo = join(projectDir(server, t.id), "images/logo.png");
    mkdirSync(dirname(logo), { recursive: true });
    writeFileSync(logo, PNG_BYTES);

    const { cookie, projectId } = await copyAsNewGuest(t.slug);
    expect(projectId).not.toBe(t.id);

    expect(readFile(projectId, "main.typ")).toBe(MAIN);
    expect(readFile(projectId, "lib.typ")).toBe("#let x = 1");
    expect(readFileSync(join(projectDir(server, projectId), "images/logo.png")).equals(PNG_BYTES)).toBe(true);

    const rows = db
      .prepare("SELECT path, size_bytes FROM project_files WHERE project_id=? ORDER BY path")
      .all(projectId);
    expect(rows).toEqual([
      { path: "lib.typ", size_bytes: 10 },
      { path: "main.typ", size_bytes: Buffer.byteLength(MAIN) },
    ]);

    const put = await request(server, "PUT", "/api/projects/" + projectId + "/files/main.typ", {
      cookie,
      json: { content: "= Mine now" },
    });
    expect(put.status).toBe(200);
    expect(readFile(projectId, "main.typ")).toBe("= Mine now");

    expect(readFile(t.id, "main.typ")).toBe(MAIN);
    const count = db.prepare("SELECT COUNT(*) AS n FROM project_files WHERE project_id=?").get(t.id) as {
      n: number;
    };
    expect(count.n).toBe(2);
    expect(row(t.id)).toMatchObject({ is_template: 1, template_slug: t.slug, owner_id: owner });
  });

  it("the 11th guest creation from one IP in an hour gets 429; existing guests can still copy", async () => {
    const t = makeTemplate();
    const ip = newIp();
    let first: string | null = null;
    for (let i = 0; i < GUEST_CREATE_IP_LIMIT; i++) {
      const res = await copy(t.slug, { ip });
      expect(res.status).toBe(201);
      first ??= sessionCookie(res);
    }
    const before = guestCount();

    const blocked = await copy(t.slug, { ip });
    expect(blocked.status).toBe(429);
    expect(blocked.json()).toEqual(TOO_MANY);
    const retry = Number(blocked.headers["retry-after"]);
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(3600);
    expect(sessionCookie(blocked)).toBeNull();
    expect(guestCount()).toBe(before);

    expect((await copy(t.slug, { ip, cookie: first! })).status).toBe(201);
    const user = createUser(db, "Real");
    expect((await copy(t.slug, { ip, cookie: await authCookie(user) })).status).toBe(201);
    expect((await copy(t.slug)).status).toBe(201);
  });

  it("a guest with 20 projects gets 403 guest_limit", async () => {
    const t = makeTemplate();
    const guest = createGuest(db);
    for (let i = 0; i < GUEST_PROJECT_LIMIT - 1; i++) createProject(server, db, guest);
    const cookie = await authCookie(guest);

    expect((await copy(t.slug, { cookie })).status).toBe(201);
    const res = await copy(t.slug, { cookie });
    expect(res.status).toBe(403);
    expect(res.json()).toEqual(GUEST_LIMIT);
    const c = db.prepare("SELECT COUNT(*) AS n FROM projects WHERE owner_id=?").get(guest) as { n: number };
    expect(c.n).toBe(GUEST_PROJECT_LIMIT);

    const user = createUser(db, "Prolific");
    for (let i = 0; i < GUEST_PROJECT_LIMIT; i++) createProject(server, db, user);
    expect((await copy(t.slug, { cookie: await authCookie(user) })).status).toBe(201);
  });

  it("copy of a hidden or deleted template gets 404 with the readable message", async () => {
    const hidden = makeTemplate();
    db.prepare("UPDATE projects SET is_template=0 WHERE id=?").run(hidden.id);
    const deleted = makeTemplate();
    db.prepare("DELETE FROM projects WHERE id=?").run(deleted.id);
    const before = guestCount();
    const user = createUser(db, "Real");
    const userCookie = await authCookie(user);

    for (const slug of [hidden.slug, deleted.slug, "never-existed", "Not_A_Slug"]) {
      const anon = await copy(slug);
      expect(anon.status, slug).toBe(404);
      expect(anon.json()).toEqual(GONE);
      expect(sessionCookie(anon)).toBeNull();

      const asUser = await copy(slug, { cookie: userCookie });
      expect(asUser.status, slug).toBe(404);
      expect(asUser.json()).toEqual(GONE);
    }
    expect(guestCount()).toBe(before);
    const c = db.prepare("SELECT COUNT(*) AS n FROM projects WHERE owner_id=?").get(user) as { n: number };
    expect(c.n).toBe(0);
  });
});

describe("failure", () => {
  it("a copy that fails after the guest is created leaves no guest, project, directory or cookie", async () => {
    const t = makeTemplate();
    rmSync(projectDir(server, t.id), { recursive: true });
    const before = guestCount();
    const projectsDir = join(server.dataDir, "projects");
    const dirs = readdirSync(projectsDir).sort();

    const res = await copy(t.slug);
    expect(res.status).toBe(500);
    expect(sessionCookie(res)).toBeNull();
    expect(guestCount()).toBe(before);
    const c = db.prepare("SELECT COUNT(*) AS n FROM projects WHERE copied_from_template=?").get(t.slug) as {
      n: number;
    };
    expect(c.n).toBe(0);
    expect(readdirSync(projectsDir).sort()).toEqual(dirs);
  });
});
