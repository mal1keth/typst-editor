import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { nanoid } from "nanoid";
import { and, count, eq } from "drizzle-orm";
import app from "../src/app.js";
import { db, schema } from "../src/db/index.js";
import { GUEST_PROJECT_LIMIT } from "../src/lib/guest.js";
import { readProjectFile, readProjectFileBinary, writeProjectFile } from "../src/lib/storage.js";
import {
  GUEST_CREATE_IP_LIMIT,
  LOGIN_IP_LIMIT,
  REGISTER_IP_LIMIT,
  resetRateLimits,
} from "../src/middleware/rate-limit.js";
import { authorizeWsConnection } from "../src/ws/authorize.js";
import {
  authCookie,
  createGuest,
  createProject,
  createShareLink,
  createUser,
  tokenFor,
} from "./helpers.js";

const GONE = { error: "This template is no longer available" };
const TOO_MANY = { error: "Too many new documents from your network. Try again later or sign in." };
const GUEST_LIMIT = { error: "Sign in to create more documents", code: "guest_limit" };
const THIRTY_DAYS_S = 30 * 24 * 60 * 60;
// Not valid UTF-8 and contains NUL and CR/LF bytes, so any text round-trip would change it.
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80]);

let templateOwner: string;
let n = 0;
let ipN = 0;

/** A fresh client IP, so tests never share a rate-limit bucket by accident. */
function newIp(): string {
  return `10.5.0.${++ipN}`;
}

async function makeTemplate(
  files: Record<string, string> = { "main.typ": '#import "lib.typ": *\n= Invoice', "lib.typ": "#let x = 1" },
  opts: { isTemplate?: boolean } = {},
): Promise<{ id: string; slug: string; name: string }> {
  n++;
  const slug = `tpl-${n}`;
  const name = `Template ${n}`;
  const id = await createProject(templateOwner, files, {
    name,
    isTemplate: opts.isTemplate ?? true,
    templateSlug: slug,
    templateCategory: "legal",
    templateDescription: `Description ${n}`,
    templateOrder: n,
    templateUpdated: "2026-12",
  });
  for (const [path, content] of Object.entries(files)) {
    await db.insert(schema.projectFiles).values({
      id: nanoid(),
      projectId: id,
      path,
      isDirectory: false,
      sizeBytes: Buffer.byteLength(content),
    });
  }
  return { id, slug, name };
}

function copy(slug: string, opts: { cookie?: string; ip?: string } = {}) {
  const headers: Record<string, string> = { "X-Real-IP": opts.ip ?? newIp() };
  if (opts.cookie) headers.Cookie = opts.cookie;
  return app.request(`/api/templates/${slug}/copy`, { method: "POST", headers });
}

function startGuest(opts: { cookie?: string; ip?: string } = {}) {
  const headers: Record<string, string> = { "X-Real-IP": opts.ip ?? newIp() };
  if (opts.cookie) headers.Cookie = opts.cookie;
  return app.request("/api/auth/guest", { method: "POST", headers });
}

/** The `token=…` pair from a response's Set-Cookie header, or null. */
function sessionCookie(res: Response): string | null {
  const header = res.headers.get("set-cookie");
  const match = header?.match(/(?:^|,\s*)token=([^;]+)/);
  return match ? `token=${match[1]}` : null;
}

async function guestCount(): Promise<number> {
  const [{ value }] = await db
    .select({ value: count() })
    .from(schema.users)
    .where(eq(schema.users.authProvider, "guest"));
  return value;
}

async function project(id: string) {
  return db.query.projects.findFirst({ where: eq(schema.projects.id, id) });
}

/** Copy a template as a brand-new guest; returns the guest's cookie, id and project. */
async function copyAsNewGuest(slug: string) {
  const res = await copy(slug);
  expect(res.status).toBe(201);
  const { projectId } = (await res.json()) as { projectId: string };
  const cookie = sessionCookie(res)!;
  const row = await project(projectId);
  return { cookie, projectId, userId: row!.ownerId };
}

beforeAll(async () => {
  templateOwner = await createUser("Template owner");
});

beforeEach(() => {
  resetRateLimits();
});

describe("public template reads", () => {
  it("lists templates without a cookie", async () => {
    const visible = await makeTemplate();
    const hidden = await makeTemplate(undefined, { isTemplate: false });

    const res = await app.request("/api/templates");
    expect(res.status).toBe(200);
    const { templates } = (await res.json()) as { templates: Array<{ slug: string }> };
    const slugs = templates.map((t) => t.slug);
    expect(slugs).toContain(visible.slug);
    expect(slugs).not.toContain(hidden.slug);
    expect(templates.find((t) => t.slug === visible.slug)).toEqual({
      slug: visible.slug,
      name: visible.name,
      category: "legal",
      description: `Description ${n - 1}`,
      order: n - 1,
      updated: "2026-12",
      thumbnailUrl: `/api/templates/${visible.slug}/thumbnail.png`,
    });
  });

  it("serves a template's files without a cookie, and 404s a non-template project's slug or a hidden template", async () => {
    const t = await makeTemplate();
    writeProjectFile(t.id, "images/logo.png", PNG_BYTES);
    await db
      .update(schema.projects)
      .set({ githubRepoFullName: "owner/private-repo", githubBranch: "draft", githubLastSyncSha: "abc123" })
      .where(eq(schema.projects.id, t.id));

    const projectRes = await app.request(`/api/templates/${t.slug}/project`);
    expect(projectRes.status).toBe(200);
    const body = (await projectRes.json()) as Record<string, unknown> & {
      files: Array<{ path: string }>;
      template: { slug: string; name: string };
    };
    expect(body.id).toBe(t.id);
    expect(body.name).toBe(t.name);
    expect(body.mainFile).toBe("main.typ");
    expect(body.permission).toBe("read");
    // The owner's private fields are present in the shape but never public.
    for (const key of ["ownerId", "githubRepoFullName", "githubBranch", "githubLastSyncSha"]) {
      expect(body, key).toHaveProperty(key, null);
    }
    expect(JSON.stringify(body)).not.toContain(templateOwner);
    expect(JSON.stringify(body)).not.toContain("private-repo");
    expect(body.files.map((f) => f.path).sort()).toEqual(
      ["images", "images/logo.png", "lib.typ", "main.typ"],
    );
    expect(body.template).toMatchObject({ slug: t.slug, name: t.name, category: "legal" });

    const allRes = await app.request(`/api/templates/${t.slug}/files-all`);
    expect(allRes.status).toBe(200);
    const all = (await allRes.json()) as { files: Array<{ path: string; content: string; binary: boolean }> };
    const byPath = Object.fromEntries(all.files.map((f) => [f.path, f]));
    expect(byPath["main.typ"]).toEqual({
      path: "main.typ",
      content: '#import "lib.typ": *\n= Invoice',
      binary: false,
    });
    expect(byPath["images/logo.png"]).toEqual({
      path: "images/logo.png",
      content: PNG_BYTES.toString("base64"),
      binary: true,
    });

    const textRes = await app.request(`/api/templates/${t.slug}/files/main.typ`);
    expect(textRes.status).toBe(200);
    expect(await textRes.json()).toEqual({ path: "main.typ", content: '#import "lib.typ": *\n= Invoice' });

    const binRes = await app.request(`/api/templates/${t.slug}/files/images/logo.png`);
    expect(binRes.status).toBe(200);
    expect(Buffer.from(await binRes.arrayBuffer()).equals(PNG_BYTES)).toBe(true);

    expect((await app.request(`/api/templates/${t.slug}/files/missing.typ`)).status).toBe(404);
    expect((await app.request(`/api/templates/${t.slug}/files/..%2F..%2Fdb.sqlite`)).status).toBe(400);
    for (const bad of ["bad%E0%A4%A.typ", "%zz.typ", "50%.typ"]) {
      const res = await app.request(`/api/templates/${t.slug}/files/${bad}`);
      expect(res.status, bad).toBe(400);
      expect(await res.json()).toEqual({ error: "Invalid path" });
    }

    // A plain project's id is not a template slug, even for its own files.
    const plain = await createProject(templateOwner, { "main.typ": "secret" });
    const hidden = await makeTemplate(undefined, { isTemplate: false });
    for (const slug of [plain, hidden.slug, "no-such-template", "legal"]) {
      for (const path of ["project", "files-all", "files/main.typ"]) {
        const res = await app.request(`/api/templates/${slug}/${path}`);
        expect(res.status, `${slug}/${path}`).toBe(404);
        expect(await res.json()).toEqual(GONE);
      }
    }
  });
});

describe("copying a template", () => {
  it("copy without a cookie creates a guest, sets a 30-day cookie and returns a project the guest owns", async () => {
    const t = await makeTemplate();
    const guestsBefore = await guestCount();

    const res = await copy(t.slug);
    expect(res.status).toBe(201);
    const { projectId } = (await res.json()) as { projectId: string };
    expect(await guestCount()).toBe(guestsBefore + 1);

    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`Max-Age=${THIRTY_DAYS_S}`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    const cookie = sessionCookie(res)!;

    const row = await project(projectId);
    expect(row).toMatchObject({
      name: t.name,
      mainFile: "main.typ",
      copiedFromTemplate: t.slug,
      isTemplate: false,
      templateSlug: null,
      templateCategory: null,
      templateDescription: null,
      templateOrder: null,
      templateUpdated: null,
    });
    const owner = await db.query.users.findFirst({ where: eq(schema.users.id, row!.ownerId) });
    expect(owner?.authProvider).toBe("guest");

    const me = await app.request("/api/auth/me", { headers: { Cookie: cookie } });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ id: row!.ownerId, isGuest: true });

    const listRes = await app.request("/api/projects", { headers: { Cookie: cookie } });
    const list = (await listRes.json()) as { owned: Array<{ id: string }> };
    expect(list.owned.map((p) => p.id)).toEqual([projectId]);
  });

  it("copy with a stale cookie (deleted user) creates a fresh guest instead of failing", async () => {
    const t = await makeTemplate();
    const gone = await createGuest();
    const staleCookie = await authCookie(gone);
    await db.delete(schema.users).where(eq(schema.users.id, gone));

    const res = await copy(t.slug, { cookie: staleCookie });
    expect(res.status).toBe(201);
    const { projectId } = (await res.json()) as { projectId: string };
    const row = await project(projectId);
    expect(row!.ownerId).not.toBe(gone);
    const owner = await db.query.users.findFirst({ where: eq(schema.users.id, row!.ownerId) });
    expect(owner?.authProvider).toBe("guest");

    const fresh = sessionCookie(res);
    expect(fresh).not.toBeNull();
    expect(fresh).not.toBe(staleCookie);
    const me = await app.request("/api/auth/me", { headers: { Cookie: fresh! } });
    expect(await me.json()).toMatchObject({ id: row!.ownerId, isGuest: true });

    // An unverifiable token is treated the same way.
    const forged = await copy(t.slug, { cookie: "token=not-a-jwt" });
    expect(forged.status).toBe(201);
  });

  it("copy as a real user creates the project in their account and no guest", async () => {
    const t = await makeTemplate();
    const user = await createUser("Real");
    const guestsBefore = await guestCount();

    const res = await copy(t.slug, { cookie: await authCookie(user) });
    expect(res.status).toBe(201);
    const { projectId } = (await res.json()) as { projectId: string };
    expect(await guestCount()).toBe(guestsBefore);
    expect(sessionCookie(res)).toBeNull();
    expect(await project(projectId)).toMatchObject({
      ownerId: user,
      name: t.name,
      copiedFromTemplate: t.slug,
      isTemplate: false,
    });

    // An existing guest also copies into their own account.
    const guest = await createGuest();
    const guestRes = await copy(t.slug, { cookie: await authCookie(guest) });
    expect(guestRes.status).toBe(201);
    const guestProject = (await guestRes.json()) as { projectId: string };
    expect((await project(guestProject.projectId))!.ownerId).toBe(guest);
    expect(await guestCount()).toBe(guestsBefore + 1); // only the one created above
  });

  it("copy duplicates files byte-exact and leaves the template untouched after the copy is edited", async () => {
    const t = await makeTemplate();
    writeProjectFile(t.id, "images/logo.png", PNG_BYTES);

    const { cookie, projectId } = await copyAsNewGuest(t.slug);
    expect(projectId).not.toBe(t.id);

    expect(readProjectFile(projectId, "main.typ")).toBe('#import "lib.typ": *\n= Invoice');
    expect(readProjectFile(projectId, "lib.typ")).toBe("#let x = 1");
    expect(readProjectFileBinary(projectId, "images/logo.png")!.equals(PNG_BYTES)).toBe(true);

    const rows = await db.query.projectFiles.findMany({
      where: eq(schema.projectFiles.projectId, projectId),
    });
    expect(rows.map((r) => ({ path: r.path, sizeBytes: r.sizeBytes })).sort((a, b) => a.path.localeCompare(b.path)))
      .toEqual([
        { path: "lib.typ", sizeBytes: Buffer.byteLength("#let x = 1") },
        { path: "main.typ", sizeBytes: Buffer.byteLength('#import "lib.typ": *\n= Invoice') },
      ]);

    const put = await app.request(`/api/projects/${projectId}/files/main.typ`, {
      method: "PUT",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ content: "= Mine now" }),
    });
    expect(put.status).toBe(200);
    expect(readProjectFile(projectId, "main.typ")).toBe("= Mine now");

    expect(readProjectFile(t.id, "main.typ")).toBe('#import "lib.typ": *\n= Invoice');
    const templateRows = await db.query.projectFiles.findMany({
      where: eq(schema.projectFiles.projectId, t.id),
    });
    expect(templateRows).toHaveLength(2);
    expect(await project(t.id)).toMatchObject({ isTemplate: true, templateSlug: t.slug, ownerId: templateOwner });
  });

  it("the 11th guest creation from one IP in an hour gets 429; existing guests can still copy", async () => {
    const t = await makeTemplate();
    const ip = newIp();
    let firstGuestCookie: string | null = null;
    for (let i = 0; i < GUEST_CREATE_IP_LIMIT; i++) {
      const res = await copy(t.slug, { ip });
      expect(res.status).toBe(201);
      firstGuestCookie ??= sessionCookie(res);
    }
    const guestsBefore = await guestCount();

    const blocked = await copy(t.slug, { ip });
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual(TOO_MANY);
    const retryAfter = Number(blocked.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60 * 60);
    expect(sessionCookie(blocked)).toBeNull();
    expect(await guestCount()).toBe(guestsBefore);

    // Callers with a session do not create a guest, so the limit does not apply.
    expect((await copy(t.slug, { ip, cookie: firstGuestCookie! })).status).toBe(201);
    const user = await createUser("Real");
    expect((await copy(t.slug, { ip, cookie: await authCookie(user) })).status).toBe(201);

    // Another IP is unaffected.
    expect((await copy(t.slug)).status).toBe(201);
  });

  it("a guest with 20 projects gets 403 guest_limit", async () => {
    const t = await makeTemplate();
    const guest = await createGuest();
    for (let i = 0; i < GUEST_PROJECT_LIMIT - 1; i++) await createProject(guest);
    const cookie = await authCookie(guest);

    expect((await copy(t.slug, { cookie })).status).toBe(201); // the 20th
    const res = await copy(t.slug, { cookie });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(GUEST_LIMIT);
    const [{ value }] = await db
      .select({ value: count() })
      .from(schema.projects)
      .where(eq(schema.projects.ownerId, guest));
    expect(value).toBe(GUEST_PROJECT_LIMIT);

    // Real users have no such limit.
    const user = await createUser("Prolific");
    for (let i = 0; i < GUEST_PROJECT_LIMIT; i++) await createProject(user);
    expect((await copy(t.slug, { cookie: await authCookie(user) })).status).toBe(201);
  });

  it("POST /api/auth/guest creates one guest session, reuses an existing session, and shares the per-IP limit with copy", async () => {
    const ip = newIp();
    const guestsBefore = await guestCount();

    const created = await startGuest({ ip });
    expect(created.status).toBe(201);
    const cookie = sessionCookie(created)!;
    expect(created.headers.get("set-cookie")).toContain(`Max-Age=${THIRTY_DAYS_S}`);
    const body = (await created.json()) as Record<string, unknown>;
    expect(await guestCount()).toBe(guestsBefore + 1);

    // Same body as /me.
    const me = await app.request("/api/auth/me", { headers: { Cookie: cookie } });
    expect(body).toEqual(await me.json());
    expect(body).toMatchObject({ isGuest: true, authProvider: "guest", displayName: "Guest" });

    // A valid session is reused: 200, the same user, no new guest.
    const again = await startGuest({ ip, cookie });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(body);
    expect(await guestCount()).toBe(guestsBefore + 1);

    const user = await createUser("Real");
    const real = await startGuest({ ip, cookie: await authCookie(user) });
    expect(real.status).toBe(200);
    expect(await real.json()).toMatchObject({ id: user, isGuest: false });

    // A stale session creates a new guest.
    const gone = await createGuest();
    const stale = await authCookie(gone);
    await db.delete(schema.users).where(eq(schema.users.id, gone));
    const replaced = await startGuest({ ip, cookie: stale });
    expect(replaced.status).toBe(201);
    expect(((await replaced.json()) as { id: string }).id).not.toBe(gone);

    // Two creations so far from this IP; mix copies and guest starts up to the limit.
    const t = await makeTemplate();
    for (let i = 2; i < GUEST_CREATE_IP_LIMIT; i++) {
      const res = i % 2 ? await copy(t.slug, { ip }) : await startGuest({ ip });
      expect(res.status).toBe(201);
    }
    const blockedStart = await startGuest({ ip });
    expect(blockedStart.status).toBe(429);
    expect(await blockedStart.json()).toEqual(TOO_MANY);
    expect(Number(blockedStart.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await copy(t.slug, { ip })).status).toBe(429);

    // Existing sessions still work from the same IP.
    expect((await startGuest({ ip, cookie })).status).toBe(200);
  });

  it("copy of a hidden or deleted template gets 404 with the readable message", async () => {
    const hidden = await makeTemplate();
    await db.update(schema.projects).set({ isTemplate: false }).where(eq(schema.projects.id, hidden.id));
    const deleted = await makeTemplate();
    await db.delete(schema.projects).where(eq(schema.projects.id, deleted.id));
    const guestsBefore = await guestCount();
    const user = await createUser("Real");
    const userCookie = await authCookie(user);

    for (const slug of [hidden.slug, deleted.slug, "never-existed", "Not_A_Slug"]) {
      const anon = await copy(slug);
      expect(anon.status, slug).toBe(404);
      expect(await anon.json()).toEqual(GONE);
      expect(sessionCookie(anon)).toBeNull();

      const asUser = await copy(slug, { cookie: userCookie });
      expect(asUser.status, slug).toBe(404);
      expect(await asUser.json()).toEqual(GONE);
    }
    expect(await guestCount()).toBe(guestsBefore);
    const copies = await db.query.projects.findMany({ where: eq(schema.projects.ownerId, user) });
    expect(copies).toHaveLength(0);
  });
});

describe("isolation between visitors", () => {
  it("guest A cannot GET, PUT or delete guest B's copy over HTTP (403/404)", async () => {
    const t = await makeTemplate();
    const a = await copyAsNewGuest(t.slug);
    const b = await copyAsNewGuest(t.slug);
    expect(a.userId).not.toBe(b.userId);

    const asA = async (path: string, init: RequestInit = {}): Promise<Response> =>
      app.request(path, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), Cookie: a.cookie },
      });
    const json = (method: string, body: unknown): RequestInit => ({
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const base = `/api/projects/${b.projectId}`;
    const attempts: Array<[string, () => Promise<Response>]> = [
      ["GET project", () => asA(base)],
      ["GET files-all", () => asA(`${base}/files-all`)],
      ["GET file", () => asA(`${base}/files/main.typ`)],
      ["GET download", () => asA(`${base}/download/main.typ`)],
      ["GET history", () => asA(`${base}/history`)],
      ["PUT file", () => asA(`${base}/files/main.typ`, json("PUT", { content: "= Taken over" }))],
      ["POST file", () => asA(`${base}/files`, json("POST", { path: "evil.typ", content: "x" }))],
      ["PATCH project", () => asA(base, json("PATCH", { name: "Mine" }))],
      ["DELETE file", () => asA(`${base}/files/main.typ`, { method: "DELETE" })],
      ["DELETE project", () => asA(base, { method: "DELETE" })],
    ];
    for (const [name, send] of attempts) {
      const res = await send();
      expect([403, 404], name).toContain(res.status);
    }

    expect(readProjectFile(b.projectId, "main.typ")).toBe('#import "lib.typ": *\n= Invoice');
    expect(readProjectFile(b.projectId, "evil.typ")).toBeNull();
    expect(await project(b.projectId)).toMatchObject({ ownerId: b.userId, name: t.name });

    const listRes = await app.request("/api/projects", { headers: { Cookie: a.cookie } });
    const list = (await listRes.json()) as { owned: Array<{ id: string }>; collaborated: unknown[] };
    expect(list.owned.map((p) => p.id)).toEqual([a.projectId]);
    expect(list.collaborated).toEqual([]);
  });

  it("authorizeWsConnection denies guest A on guest B's copy, and denies everyone but the owner on a template project", async () => {
    const t = await makeTemplate();
    const a = await copyAsNewGuest(t.slug);
    const b = await copyAsNewGuest(t.slug);
    const tokenA = await tokenFor(a.userId);
    const tokenB = await tokenFor(b.userId);
    const ws = (projectId: string, token?: string | null, shareToken?: string | null) =>
      authorizeWsConnection({ projectId, filePath: "main.typ", token, shareToken });

    expect(await ws(b.projectId, tokenA)).toBeNull();
    expect((await ws(b.projectId, tokenB))?.permission).toBe("owner");
    // A's share-less copy of the same template grants nothing on B's.
    expect(await ws(b.projectId, null, null)).toBeNull();

    const stranger = await createUser("Stranger");
    const otherProject = await createProject(stranger);
    const otherLink = await createShareLink(otherProject, stranger, { permission: "write" });

    expect((await ws(t.id, await tokenFor(templateOwner)))?.permission).toBe("owner");
    expect(await ws(t.id, tokenA)).toBeNull();
    expect(await ws(t.id, await tokenFor(stranger))).toBeNull();
    expect(await ws(t.id, null)).toBeNull();
    expect(await ws(t.id, "not-a-jwt")).toBeNull();
    expect(await ws(t.id, tokenA, otherLink)).toBeNull();
  });

  it("PUT to a template project's file by a non-owner is refused", async () => {
    const t = await makeTemplate();
    const guest = await createGuest();
    const user = await createUser("Real");

    for (const cookie of [await authCookie(guest), await authCookie(user)]) {
      const res = await app.request(`/api/projects/${t.id}/files/main.typ`, {
        method: "PUT",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "= Defaced" }),
      });
      expect(res.status).toBe(403);
    }
    const anon = await app.request(`/api/projects/${t.id}/files/main.typ`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "= Defaced" }),
    });
    expect(anon.status).toBe(401);

    expect(readProjectFile(t.id, "main.typ")).toBe('#import "lib.typ": *\n= Invoice');
    const rows = await db.query.projectFiles.findMany({
      where: and(eq(schema.projectFiles.projectId, t.id), eq(schema.projectFiles.path, "main.typ")),
    });
    expect(rows[0].sizeBytes).toBe(Buffer.byteLength('#import "lib.typ": *\n= Invoice'));
  });
});

describe("failure and cross-site safety", () => {
  const projectsDir = () => join(process.env.DATA_DIR!, "projects");

  it("a copy that fails after the guest is created leaves no guest, project, directory or cookie", async () => {
    const t = await makeTemplate();
    rmSync(join(projectsDir(), t.id), { recursive: true }); // copyProjectDir will throw
    const guestsBefore = await guestCount();
    const dirsBefore = readdirSync(projectsDir()).sort();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await copy(t.slug);
      expect(res.status).toBe(500);
      expect(sessionCookie(res)).toBeNull();
    } finally {
      consoleError.mockRestore();
    }
    expect(await guestCount()).toBe(guestsBefore);
    expect(
      await db.query.projects.findMany({ where: eq(schema.projects.copiedFromTemplate, t.slug) }),
    ).toEqual([]);
    expect(readdirSync(projectsDir()).sort()).toEqual(dirsBefore);
  });

  const guestRoutes = [
    ["copy", (headers: Record<string, string>, slug: string) =>
      app.request(`/api/templates/${slug}/copy`, { method: "POST", headers })],
    ["auth/guest", (headers: Record<string, string>) =>
      app.request("/api/auth/guest", { method: "POST", headers })],
  ] as const;

  for (const [name, send] of guestRoutes) {
    it(`${name}: a cross-site request is refused before any side effect`, async () => {
      const t = await makeTemplate();
      const user = await createUser("Victim");
      const victimCookie = await authCookie(user);
      const usersBefore = await db.select({ value: count() }).from(schema.users);
      const projectsBefore = await db.select({ value: count() }).from(schema.projects);

      const attempts: Array<Record<string, string>> = [
        { "Sec-Fetch-Site": "cross-site" },
        { "Sec-Fetch-Site": "same-site" },
        { "Sec-Fetch-Site": "cross-site", Cookie: victimCookie },
        // Sec-Fetch-Site wins over a matching Origin.
        { "Sec-Fetch-Site": "cross-site", Origin: "http://localhost:5173" },
        { Origin: "https://evil.example" },
        { Origin: "null" },
        { Origin: "https://evil.example", Cookie: victimCookie },
      ];
      for (const extra of attempts) {
        const res = await send({ "X-Real-IP": newIp(), ...extra }, t.slug);
        expect(res.status, JSON.stringify(extra)).toBe(403);
        expect(await res.json()).toEqual({ error: "Cross-site request refused" });
        expect(res.headers.get("set-cookie")).toBeNull();
      }
      expect(await db.select({ value: count() }).from(schema.users)).toEqual(usersBefore);
      expect(await db.select({ value: count() }).from(schema.projects)).toEqual(projectsBefore);
    });

    it(`${name}: same-origin and header-less requests are allowed`, async () => {
      const t = await makeTemplate();
      const allowed: Array<Record<string, string>> = [
        {},
        { "Sec-Fetch-Site": "same-origin" },
        { "Sec-Fetch-Site": "same-origin", Origin: "https://evil.example" },
        { Origin: "http://localhost:5173" }, // CORS_ORIGIN (default)
        { Origin: "https://editor.example", Host: "editor.example" },
      ];
      for (const extra of allowed) {
        const res = await send({ "X-Real-IP": newIp(), ...extra }, t.slug);
        expect(res.status, JSON.stringify(extra)).toBe(201);
        expect(sessionCookie(res)).not.toBeNull();
      }
    });

    it(`${name}: refused cross-site requests do not use up the per-IP guest quota`, async () => {
      const t = await makeTemplate();
      const ip = newIp();
      for (let i = 0; i <= GUEST_CREATE_IP_LIMIT; i++) {
        expect((await send({ "X-Real-IP": ip, "Sec-Fetch-Site": "cross-site" }, t.slug)).status).toBe(403);
      }
      for (let i = 0; i < GUEST_CREATE_IP_LIMIT; i++) {
        expect((await send({ "X-Real-IP": ip, "Sec-Fetch-Site": "same-origin" }, t.slug)).status).toBe(201);
      }
      expect((await send({ "X-Real-IP": ip }, t.slug)).status).toBe(429);
    });
  }
});

describe("register and login: cross-site safety", () => {
  const routes = [
    ["login", LOGIN_IP_LIMIT, 401, () => ({ email: "victim@example.com", password: "wrong-password" })],
    ["register", REGISTER_IP_LIMIT, 201, () => ({
      email: `new-${nanoid(6)}@example.com`,
      password: "Str0ng-passw0rd!",
      displayName: "New",
    })],
  ] as const;

  function send(route: string, body: unknown, headers: Record<string, string>) {
    return app.request(`/api/auth/${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  }

  for (const [route, limit, allowedStatus, body] of routes) {
    it(`${route}: a cross-site request gets 403, sets no cookie and claims nothing`, async () => {
      const guest = await createGuest();
      const guestCookie = await authCookie(guest);
      const guestProject = await createProject(guest);
      const attempts: Array<Record<string, string>> = [
        { "Sec-Fetch-Site": "cross-site" },
        { Origin: "https://evil.example" },
        { "Sec-Fetch-Site": "cross-site", Cookie: guestCookie },
        { Origin: "https://evil.example", Cookie: guestCookie },
      ];
      for (const extra of attempts) {
        const res = await send(route, body(), { "X-Real-IP": newIp(), ...extra });
        expect(res.status, JSON.stringify(extra)).toBe(403);
        expect(await res.json()).toEqual({ error: "Cross-site request refused" });
        expect(res.headers.get("set-cookie")).toBeNull();
      }
      expect((await project(guestProject))?.ownerId).toBe(guest);
    });

    it(`${route}: refused cross-site requests do not use up the rate limit`, async () => {
      const ip = newIp();
      for (let i = 0; i <= limit; i++) {
        const extra: Record<string, string> =
          i % 2 ? { Origin: "https://evil.example" } : { "Sec-Fetch-Site": "cross-site" };
        expect((await send(route, body(), { "X-Real-IP": ip, ...extra })).status).toBe(403);
      }
      for (let i = 0; i < limit; i++) {
        expect((await send(route, body(), { "X-Real-IP": ip, "Sec-Fetch-Site": "same-origin" })).status).toBe(
          allowedStatus,
        );
      }
      expect((await send(route, body(), { "X-Real-IP": ip })).status).toBe(429);
    });

    it(`${route}: same-origin and header-less requests reach the handler`, async () => {
      const allowed: Array<Record<string, string>> = [
        {},
        { "Sec-Fetch-Site": "same-origin" },
        { Origin: "http://localhost:5173" },
        { Origin: "https://editor.example", Host: "editor.example" },
      ];
      for (const extra of allowed) {
        const res = await send(route, body(), { "X-Real-IP": newIp(), ...extra });
        expect(res.status, JSON.stringify(extra)).toBe(allowedStatus);
      }
    });
  }
});
