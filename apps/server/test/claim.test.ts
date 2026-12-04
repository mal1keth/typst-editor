import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync } from "node:fs";
import { nanoid } from "nanoid";
import { eq } from "drizzle-orm";
import app from "../src/app.js";
import { db, schema } from "../src/db/index.js";
import * as jwt from "../src/lib/jwt.js";
import { hashPassword } from "../src/lib/password.js";
import { resolveProjectPath } from "../src/lib/storage.js";
import { GUEST_PROJECT_LIMIT } from "../src/lib/guest.js";
import { claimGuestProjects } from "../src/lib/claim.js";
import { deleteUserCascade } from "../src/lib/users.js";
import { resetRateLimits } from "../src/middleware/rate-limit.js";
import {
  addCollaborator,
  authCookie,
  createGuest,
  createProject,
  createShareLink,
  createUser,
} from "./helpers.js";

const PASSWORD = "correct horse battery staple 1";
let nextGithubId = 5000;

function stubGithub(user: { id: number; login: string }) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://github.com/login/oauth/access_token")) {
        return Response.json({ access_token: "gho_fake_token" });
      }
      if (url.startsWith("https://api.github.com/user")) {
        return Response.json({
          id: user.id,
          login: user.login,
          name: null,
          avatar_url: "https://example.invalid/a.png",
          email: null,
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }),
  );
}

/** Parse Set-Cookie headers into name -> full header line. */
function setCookieLines(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of res.headers.getSetCookie()) {
    out[line.slice(0, line.indexOf("="))] = line;
  }
  return out;
}

function cookieValue(line: string | undefined): string | undefined {
  if (line === undefined) return undefined;
  const [pair] = line.split(";");
  return pair.slice(pair.indexOf("=") + 1);
}

async function createEmailUser(email: string): Promise<string> {
  const id = nanoid();
  await db.insert(schema.users).values({
    id,
    authProvider: "email",
    authProviderId: email,
    email,
    displayName: "Email user",
    passwordHash: await hashPassword(PASSWORD),
  });
  return id;
}

function login(email: string, cookie?: string) {
  return app.request("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
}

async function userRow(id: string) {
  return db.query.users.findFirst({ where: eq(schema.users.id, id) });
}

async function ownerOf(projectId: string) {
  const row = await db.query.projects.findFirst({ where: eq(schema.projects.id, projectId) });
  return row?.ownerId;
}

async function projectsOwnedBy(userId: string) {
  const rows = await db.query.projects.findMany({ where: eq(schema.projects.ownerId, userId) });
  return rows.map((r) => r.id).sort();
}

async function addHistory(projectId: string, userId: string | null): Promise<string> {
  const id = nanoid();
  await db.insert(schema.editHistory).values({ id, projectId, userId, groupId: nanoid() });
  return id;
}

async function historyUser(historyId: string) {
  const row = await db.query.editHistory.findFirst({ where: eq(schema.editHistory.id, historyId) });
  return row?.userId;
}

/** A guest with two projects, one with edit history. */
async function guestWithWork() {
  const guest = await createGuest();
  const p1 = await createProject(guest);
  const p2 = await createProject(guest);
  const h1 = await addHistory(p1, guest);
  return { guest, projects: [p1, p2].sort(), history: h1 };
}

async function expectClaimed(
  res: Response,
  work: Awaited<ReturnType<typeof guestWithWork>>,
  userId: string,
) {
  expect(await projectsOwnedBy(userId)).toEqual(expect.arrayContaining(work.projects));
  expect(await historyUser(work.history)).toBe(userId);
  expect(await userRow(work.guest)).toBeUndefined();
  for (const p of work.projects) expect(existsSync(resolveProjectPath(p))).toBe(true);

  const claimed = setCookieLines(res).claimed;
  expect(cookieValue(claimed)).toBe(String(work.projects.length));
  expect(claimed).toMatch(/Max-Age=120/);
  expect(claimed).toMatch(/SameSite=Lax/);
  expect(claimed).toMatch(/Path=\//);
  expect(claimed).not.toMatch(/HttpOnly/i);
}

beforeEach(() => {
  resetRateLimits();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("claiming a guest's documents on sign-in", () => {
  it("login with a guest cookie moves the guest's projects, history and deletes the guest; sets claimed=<n>", async () => {
    const work = await guestWithWork();
    const email = `login-${nanoid(6).toLowerCase()}@example.com`;
    const userId = await createEmailUser(email);

    const res = await login(email, await authCookie(work.guest));
    expect(res.status).toBe(200);
    await expectClaimed(res, work, userId);

    const session = await jwt.verifyToken(cookieValue(setCookieLines(res).token)!);
    expect(session?.userId).toBe(userId);
  });

  it("register with a guest cookie does the same", async () => {
    const work = await guestWithWork();
    const email = `reg-${nanoid(6).toLowerCase()}@example.com`;

    const res = await app.request("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: await authCookie(work.guest) },
      body: JSON.stringify({ email, password: PASSWORD, displayName: "New" }),
    });
    expect(res.status).toBe(201);
    const { userId } = (await res.json()) as { userId: string };
    await expectClaimed(res, work, userId);
  });

  it("GitHub callback with a guest cookie does the same", async () => {
    const work = await guestWithWork();
    const githubId = nextGithubId++;
    stubGithub({ id: githubId, login: `gh-${githubId}` });

    const res = await app.request("/api/auth/github/callback?code=abc&state=st", {
      headers: { Cookie: `oauth_state=st; ${await authCookie(work.guest)}` },
    });
    expect(res.status).toBe(302);
    const user = await db.query.users.findFirst({
      where: eq(schema.users.authProviderId, String(githubId)),
    });
    expect(user?.authProvider).toBe("github");
    await expectClaimed(res, work, user!.id);
  });

  it("GitHub connect callback with a guest cookie moves the guest's work to the connecting user", async () => {
    const userId = await createUser("Connector");
    const work = await guestWithWork();
    const githubId = nextGithubId++;
    stubGithub({ id: githubId, login: `gh-${githubId}` });
    const connect = await jwt.signConnectToken(userId, "st");

    const res = await app.request("/api/auth/github/callback?code=abc&state=st", {
      headers: {
        Cookie: `oauth_state=st; connect_github=${connect}; ${await authCookie(work.guest)}`,
      },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/?github_connected=true");
    await expectClaimed(res, work, userId);
  });

  it("a real user's cookie is never claimed when another account logs in", async () => {
    const a = await createUser("A");
    const a1 = await createProject(a);
    const a2 = await createProject(a);
    const aHistory = await addHistory(a1, a);
    const email = `b-${nanoid(6).toLowerCase()}@example.com`;
    const b = await createEmailUser(email);

    const res = await login(email, await authCookie(a));
    expect(res.status).toBe(200);

    expect(await projectsOwnedBy(a)).toEqual([a1, a2].sort());
    expect(await projectsOwnedBy(b)).toEqual([]);
    expect(await historyUser(aHistory)).toBe(a);
    expect(await userRow(a)).toBeDefined();
    expect(setCookieLines(res).claimed).toBeUndefined();

    // Directly, too: a non-guest source is a no-op.
    expect(await claimGuestProjects(a, b)).toBe(0);
    expect(await projectsOwnedBy(a)).toEqual([a1, a2].sort());
  });

  it("a guest at the 20-project limit is claimed into a user who already has projects", async () => {
    const guest = await createGuest();
    const guestProjects: string[] = [];
    for (let i = 0; i < GUEST_PROJECT_LIMIT; i++) guestProjects.push(await createProject(guest));
    const email = `full-${nanoid(6).toLowerCase()}@example.com`;
    const userId = await createEmailUser(email);
    const own1 = await createProject(userId);
    const own2 = await createProject(userId);

    const res = await login(email, await authCookie(guest));
    expect(res.status).toBe(200);

    expect(await projectsOwnedBy(userId)).toEqual([...guestProjects, own1, own2].sort());
    expect(await userRow(guest)).toBeUndefined();
    expect(cookieValue(setCookieLines(res).claimed)).toBe(String(GUEST_PROJECT_LIMIT));
  });

  it("claiming twice, or with a stale/invalid cookie, returns 0 and changes nothing", async () => {
    const work = await guestWithWork();
    const userId = await createUser("Claimer");

    expect(await claimGuestProjects(work.guest, userId)).toBe(2);
    expect(await claimGuestProjects(work.guest, userId)).toBe(0);
    expect(await projectsOwnedBy(userId)).toEqual(work.projects);

    // A guest cannot be claimed into itself.
    const self = await createGuest();
    const selfProject = await createProject(self);
    expect(await claimGuestProjects(self, self)).toBe(0);
    expect(await ownerOf(selfProject)).toBe(self);
    expect(await userRow(self)).toBeDefined();

    // Unknown user id.
    expect(await claimGuestProjects("no-such-user", userId)).toBe(0);

    // Over HTTP: the now-deleted guest's cookie, and a garbage cookie.
    const email = `stale-${nanoid(6).toLowerCase()}@example.com`;
    const other = await createEmailUser(email);
    for (const cookie of [await authCookie(work.guest), "token=not-a-jwt"]) {
      const res = await login(email, cookie);
      expect(res.status).toBe(200);
      expect(setCookieLines(res).claimed).toBeUndefined();
    }
    expect(await projectsOwnedBy(other)).toEqual([]);
    expect(await projectsOwnedBy(userId)).toEqual(work.projects);
    expect(await ownerOf(selfProject)).toBe(self);
  });

  it("sign-in still succeeds and nothing moves when claiming fails", async () => {
    const work = await guestWithWork();
    const email = `fail-${nanoid(6).toLowerCase()}@example.com`;
    const userId = await createEmailUser(email);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(db, "transaction").mockImplementation(() => {
      throw new Error("boom");
    });

    const res = await login(email, await authCookie(work.guest));
    expect(res.status).toBe(200);
    expect(setCookieLines(res).token).toBeTruthy();
    expect(setCookieLines(res).claimed).toBeUndefined();
    expect(error).toHaveBeenCalled();

    vi.restoreAllMocks();
    expect(await projectsOwnedBy(work.guest)).toEqual(work.projects);
    expect(await projectsOwnedBy(userId)).toEqual([]);
    expect(await userRow(work.guest)).toBeDefined();
  });
});

describe("logout", () => {
  it("clears the claimed cookie along with the session", async () => {
    const res = await app.request("/api/auth/logout", {
      method: "POST",
      headers: { Cookie: "claimed=2" },
    });
    expect(res.status).toBe(200);
    const lines = setCookieLines(res);
    expect(cookieValue(lines.claimed)).toBe("");
    expect(lines.claimed).toMatch(/Max-Age=0/);
    expect(lines.claimed).toMatch(/Path=\//);
  });

  it.each([
    [{ "Sec-Fetch-Site": "cross-site" }],
    [{ "Sec-Fetch-Site": "same-site" }],
    [{ Origin: "https://evil.example" }],
  ])("refuses a cross-site logout (%j) and leaves the cookies alone", async (headers) => {
    const guest = await createGuest();
    const res = await app.request("/api/auth/logout", {
      method: "POST",
      headers: { ...headers, Cookie: `${await authCookie(guest)}; claimed=2` },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Cross-site request refused" });
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it.each([
    [{ "Sec-Fetch-Site": "same-origin" }],
    [{ Origin: "http://localhost:5173" }],
  ])("a same-origin logout (%j) clears the session", async (headers) => {
    const guest = await createGuest();
    const res = await app.request("/api/auth/logout", {
      method: "POST",
      headers: { ...headers, Cookie: await authCookie(guest) },
    });
    expect(res.status).toBe(200);
    const lines = setCookieLines(res);
    expect(cookieValue(lines.token)).toBe("");
    expect(lines.token).toMatch(/Max-Age=0/);
  });
});

describe("deleteUserCascade", () => {
  it("deleteUserCascade removes project rows and directories and leaves other users' data", async () => {
    const doomed = await createUser("Doomed");
    const other = await createUser("Other");
    const third = await createUser("Third");

    const doomedProject = await createProject(doomed);
    const otherProject = await createProject(other);
    await db.insert(schema.projectFiles).values({ id: nanoid(), projectId: doomedProject, path: "main.typ" });
    await db.insert(schema.projectFiles).values({ id: nanoid(), projectId: otherProject, path: "main.typ" });

    // Doomed's footprint on someone else's project.
    await addCollaborator(otherProject, doomed, "write");
    const doomedLinkToken = await createShareLink(otherProject, doomed);
    const doomedLink = await db.query.shareLinks.findFirst({
      where: eq(schema.shareLinks.token, doomedLinkToken),
    });
    // A third user joined through Doomed's link.
    await db.insert(schema.collaborators).values({
      id: nanoid(),
      projectId: otherProject,
      userId: third,
      permission: "read",
      addedViaShareLink: doomedLink!.id,
    });
    const doomedEditOnOther = await addHistory(otherProject, doomed);
    const otherEdit = await addHistory(otherProject, other);
    const otherLinkToken = await createShareLink(otherProject, other);
    // Someone else's footprint on Doomed's project (goes with the project).
    await addCollaborator(doomedProject, other, "read");
    await addHistory(doomedProject, other);

    await deleteUserCascade(doomed);

    expect(await userRow(doomed)).toBeUndefined();
    expect(await ownerOf(doomedProject)).toBeUndefined();
    expect(existsSync(resolveProjectPath(doomedProject))).toBe(false);
    expect(
      await db.query.projectFiles.findMany({ where: eq(schema.projectFiles.projectId, doomedProject) }),
    ).toEqual([]);

    expect(await ownerOf(otherProject)).toBe(other);
    expect(existsSync(resolveProjectPath(otherProject))).toBe(true);
    expect(
      await db.query.projectFiles.findMany({ where: eq(schema.projectFiles.projectId, otherProject) }),
    ).toHaveLength(1);

    const collabs = await db.query.collaborators.findMany({
      where: eq(schema.collaborators.projectId, otherProject),
    });
    expect(collabs.map((c) => c.userId)).toEqual([third]);
    expect(collabs[0].addedViaShareLink).toBeNull();
    expect(await db.query.shareLinks.findFirst({ where: eq(schema.shareLinks.token, doomedLinkToken) })).toBeUndefined();
    expect(await db.query.shareLinks.findFirst({ where: eq(schema.shareLinks.token, otherLinkToken) })).toBeDefined();
    expect(await historyUser(doomedEditOnOther)).toBeNull();
    expect(await historyUser(otherEdit)).toBe(other);
    expect(await userRow(other)).toBeDefined();
    expect(await userRow(third)).toBeDefined();
  });

  it("is a no-op for an unknown user", async () => {
    await expect(deleteUserCascade("no-such-user")).resolves.toBeUndefined();
  });
});
