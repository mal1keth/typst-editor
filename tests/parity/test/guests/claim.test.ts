import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie, tokenFor } from "../../src/auth.js";
import { createGuest, createProject, createUser, openDb, projectDir, type Db } from "../../src/db.js";
import { startGithubMock, type GithubMock } from "../../src/github-mock.js";
import { cookies, request, type Res } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";

const PASSWORD = "correct horse battery staple 1";
const HASH_2B_04 = "$2b$04$6d3Y2SBEnyNO35EyTqv86exRpdPdfksHIk1CBfHoNjVNW/uPrIG0m";

let server: TestServer;
let db: Db | undefined;
let mock: GithubMock | undefined;
let ipSeq = 0;
let nextGithubId = 5000;
let ghUser = { id: 0, login: "" };

function newIp(): string {
  ipSeq += 1;
  return `198.18.${ipSeq >> 8}.${ipSeq & 255}`;
}

function theDb(): Db {
  if (!db) throw new Error("db not opened");
  return db;
}

function freshGhUser(): void {
  ghUser = { id: nextGithubId, login: `gh-${nextGithubId}` };
  nextGithubId++;
}

function emailUser(prefix: string): { id: string; email: string } {
  const email = `${prefix}-${randomUUID().slice(0, 8)}@example.com`;
  const id = createUser(theDb(), "Email user", {
    authProvider: "email",
    email,
    passwordHash: HASH_2B_04,
  });
  return { id, email };
}

function login(email: string, cookie?: string): Promise<Res> {
  return request(server, "POST", "/api/auth/login", {
    json: { email, password: PASSWORD },
    cookie,
    headers: { "x-real-ip": newIp() },
  });
}

function addHistory(projectId: string, userId: string): string {
  const id = randomUUID();
  theDb()
    .prepare("INSERT INTO edit_history (id, project_id, user_id, group_id) VALUES (?, ?, ?, ?)")
    .run(id, projectId, userId, randomUUID());
  return id;
}

function historyUser(id: string): string | undefined {
  const r = theDb().prepare("SELECT user_id FROM edit_history WHERE id = ?").get(id) as
    | { user_id: string }
    | undefined;
  return r?.user_id;
}

function owned(userId: string): string[] {
  const rows = theDb()
    .prepare("SELECT id FROM projects WHERE owner_id = ? ORDER BY id")
    .all(userId) as { id: string }[];
  return rows.map((r) => r.id);
}

function exists(userId: string): boolean {
  return theDb().prepare("SELECT 1 FROM users WHERE id = ?").get(userId) !== undefined;
}

interface Work {
  guest: string;
  projects: string[];
  history: string;
}

function guestWithWork(): Work {
  const guest = createGuest(theDb());
  const p1 = createProject(server, theDb(), guest, { "main.typ": "= Hello" });
  const p2 = createProject(server, theDb(), guest, { "main.typ": "= Hello" });
  const history = addHistory(p1, guest);
  return { guest, projects: [p1, p2].sort(), history };
}

function expectClaimed(res: Res, work: Work, userId: string): void {
  const now = owned(userId);
  for (const p of work.projects) expect(now).toContain(p);
  expect(historyUser(work.history)).toBe(userId);
  expect(exists(work.guest)).toBe(false);
  for (const p of work.projects) expect(existsSync(projectDir(server, p))).toBe(true);
  const c = cookies(res).get("claimed");
  expect(c).toBeDefined();
  expect(c?.value).toBe(String(work.projects.length));
  expect(c?.attrs).toEqual({ "max-age": "120", path: "/", samesite: "Lax" });
}

function expectCleared(res: Res, name: string): void {
  const c = cookies(res).get(name);
  expect(c).toBeDefined();
  expect(c?.value).toBe("");
  expect(c?.attrs).toEqual({ "max-age": "0", path: "/" });
}

beforeAll(async () => {
  mock = await startGithubMock();
  mock.on("POST", /\/login\/oauth\/access_token$/, () => ({
    json: { access_token: "gho_fake_token" },
  }));
  mock.on("GET", /\/user$/, () => ({
    json: {
      id: ghUser.id,
      login: ghUser.login,
      name: null,
      avatar_url: "https://example.invalid/a.png",
      email: null,
    },
  }));
  server = await startServer({
    env: { GITHUB_OAUTH_URL: mock.oauthUrl, GITHUB_API_URL: mock.apiUrl },
  });
  db = openDb(server);
});

afterAll(async () => {
  db?.close();
  await mock?.close();
  await stopAll();
});

describe("claiming a guest's documents on sign-in", () => {
  it("login with a guest cookie moves the guest's projects, history and deletes the guest; sets claimed=<n>", async () => {
    const work = guestWithWork();
    const u = emailUser("login");
    const res = await login(u.email, await authCookie(work.guest));
    expect(res.status).toBe(200);
    expectClaimed(res, work, u.id);
    const me = await request(server, "GET", "/api/auth/me", {
      cookie: `token=${cookies(res).get("token")?.value}`,
    });
    expect(me.json<{ id: string }>().id).toBe(u.id);
  });

  it("register with a guest cookie does the same", async () => {
    const work = guestWithWork();
    const res = await request(server, "POST", "/api/auth/register", {
      json: {
        email: `reg-${randomUUID().slice(0, 8)}@example.com`,
        password: PASSWORD,
        displayName: "New",
      },
      cookie: await authCookie(work.guest),
      headers: { "x-real-ip": newIp() },
    });
    expect(res.status).toBe(201);
    expectClaimed(res, work, res.json<{ userId: string }>().userId);
  });

  it("GitHub callback with a guest cookie does the same", async () => {
    const work = guestWithWork();
    freshGhUser();
    const res = await request(server, "GET", "/api/auth/github/callback?code=abc&state=st", {
      cookie: `oauth_state=st; ${await authCookie(work.guest)}`,
    });
    expect(res.status).toBe(302);
    const row = theDb()
      .prepare("SELECT id, auth_provider FROM users WHERE auth_provider_id = ?")
      .get(String(ghUser.id)) as { id: string; auth_provider: string };
    expect(row.auth_provider).toBe("github");
    expectClaimed(res, work, row.id);
  });

  it("GitHub connect callback with a guest cookie moves the guest's work to the connecting user", async () => {
    const userId = createUser(theDb(), "Connector", { authProvider: "local" });
    const work = guestWithWork();
    freshGhUser();
    const connect = await tokenFor(userId, {
      expiresIn: "10m",
      extra: { state: "st", purpose: "connect-github" },
    });
    const res = await request(server, "GET", "/api/auth/github/callback?code=abc&state=st", {
      cookie: `oauth_state=st; connect_github=${connect}; ${await authCookie(work.guest)}`,
    });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/?github_connected=true");
    expectClaimed(res, work, userId);
  });

  it("a real user's cookie is never claimed when another account logs in", async () => {
    const a = createUser(theDb(), "A", { authProvider: "local" });
    const a1 = createProject(server, theDb(), a, { "main.typ": "= A" });
    const a2 = createProject(server, theDb(), a, { "main.typ": "= A" });
    const ah = addHistory(a1, a);
    const b = emailUser("b");
    const res = await login(b.email, await authCookie(a));
    expect(res.status).toBe(200);
    expect(owned(a)).toEqual([a1, a2].sort());
    expect(owned(b.id)).toEqual([]);
    expect(historyUser(ah)).toBe(a);
    expect(exists(a)).toBe(true);
    expect(cookies(res).get("claimed")).toBeUndefined();
  });

  it("a guest at the 20-project limit is claimed into a user who already has projects", async () => {
    const guest = createGuest(theDb());
    const guestProjects: string[] = [];
    for (let i = 0; i < 20; i++) {
      guestProjects.push(createProject(server, theDb(), guest, { "main.typ": "= G" }));
    }
    const u = emailUser("full");
    const own1 = createProject(server, theDb(), u.id, { "main.typ": "= U" });
    const own2 = createProject(server, theDb(), u.id, { "main.typ": "= U" });
    const res = await login(u.email, await authCookie(guest));
    expect(res.status).toBe(200);
    expect(owned(u.id)).toEqual([...guestProjects, own1, own2].sort());
    expect(exists(guest)).toBe(false);
    expect(cookies(res).get("claimed")?.value).toBe("20");
  });

  it("claiming twice, or with a stale/invalid cookie, returns 0 and changes nothing", async () => {
    const work = guestWithWork();
    const first = emailUser("first");
    const r1 = await login(first.email, await authCookie(work.guest));
    expect(r1.status).toBe(200);
    expect(cookies(r1).get("claimed")?.value).toBe("2");
    const other = emailUser("stale");
    for (const cookie of [await authCookie(work.guest), "token=not-a-jwt"]) {
      const res = await login(other.email, cookie);
      expect(res.status).toBe(200);
      expect(cookies(res).get("claimed")).toBeUndefined();
    }
    expect(owned(other.id)).toEqual([]);
    expect(owned(first.id)).toEqual(work.projects);
  });

  it("a guest without projects is deleted on sign-in without a claimed cookie", async () => {
    const g = createGuest(theDb());
    const u = emailUser("empty");
    const res = await login(u.email, await authCookie(g));
    expect(res.status).toBe(200);
    expect(cookies(res).get("claimed")).toBeUndefined();
    expect(exists(g)).toBe(false);
  });

  it("sign-in still succeeds and nothing moves when claiming fails", async () => {
    const work = guestWithWork();
    const u = emailUser("fail");
    theDb().exec(
      "CREATE TRIGGER parity_fail_claim BEFORE UPDATE OF owner_id ON projects BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    try {
      const res = await login(u.email, await authCookie(work.guest));
      expect(res.status).toBe(200);
      expect(cookies(res).get("token")?.value).toBeTruthy();
      expect(cookies(res).get("claimed")).toBeUndefined();
    } finally {
      theDb().exec("DROP TRIGGER IF EXISTS parity_fail_claim");
    }
    expect(owned(work.guest)).toEqual(work.projects);
    expect(owned(u.id)).toEqual([]);
    expect(exists(work.guest)).toBe(true);
    expect(historyUser(work.history)).toBe(work.guest);
  });
});

describe("logout", () => {
  it("clears the claimed cookie along with the session", async () => {
    const res = await request(server, "POST", "/api/auth/logout", {
      cookie: "claimed=2",
      json: {},
    });
    expect(res.status).toBe(200);
    expectCleared(res, "claimed");
    expectCleared(res, "token");
  });

  const cross: Record<string, string>[] = [
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
    { origin: "https://evil.example" },
  ];
  for (const headers of cross) {
    it(`refuses a cross-site logout (${JSON.stringify(headers)}) and leaves the cookies alone`, async () => {
      const g = createGuest(theDb());
      const res = await request(server, "POST", "/api/auth/logout", {
        headers,
        cookie: `${await authCookie(g)}; claimed=2`,
        json: {},
      });
      expect(res.status).toBe(403);
      expect(res.json()).toEqual({ error: "Cross-site request refused" });
      expect(res.setCookies).toEqual([]);
    });
  }

  const same: Record<string, string>[] = [
    { "sec-fetch-site": "same-origin" },
    { origin: "http://localhost:5173" },
  ];
  for (const headers of same) {
    it(`a same-origin logout (${JSON.stringify(headers)}) clears the session`, async () => {
      const g = createGuest(theDb());
      const res = await request(server, "POST", "/api/auth/logout", {
        headers,
        cookie: `${await authCookie(g)}; claimed=2`,
        json: {},
      });
      expect(res.status).toBe(200);
      expectCleared(res, "token");
    });
  }
});

describe.skipIf(TARGET !== "rust")("claim limits (D-444.8)", () => {
  it("a claim that would pass ACCOUNT_MAX_PROJECTS moves nothing and sign-in still succeeds", async () => {
    const limited = await startServer({ env: { ACCOUNT_MAX_PROJECTS: "2" } });
    const ldb = openDb(limited);
    try {
      const email = `limit-${randomUUID().slice(0, 8)}@example.com`;
      const id = createUser(ldb, "Email user", { authProvider: "email", email, passwordHash: HASH_2B_04 });
      createProject(limited, ldb, id, { "main.typ": "= a" });
      createProject(limited, ldb, id, { "main.typ": "= b" });
      const guest = createGuest(ldb);
      const gp = createProject(limited, ldb, guest, { "main.typ": "= g" });
      const res = await request(limited, "POST", "/api/auth/login", {
        json: { email, password: PASSWORD },
        cookie: await authCookie(guest),
        headers: { "x-real-ip": newIp() },
      });
      expect(res.status).toBe(200);
      expect(cookies(res).get("token")?.value).toBeTruthy();
      const own = (u: string) =>
        (ldb.prepare("SELECT id FROM projects WHERE owner_id = ?").all(u) as { id: string }[]).map((r) => r.id);
      expect(own(id)).toHaveLength(2);
      expect(own(id)).not.toContain(gp);
      expect(own(guest)).toEqual([gp]);
      expect(ldb.prepare("SELECT 1 FROM users WHERE id = ?").get(guest)).toBeDefined();
    } finally {
      ldb.close();
    }
  }, 60_000);
});
