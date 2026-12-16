import { SignJWT, decodeJwt } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_JWT_SECRET, tokenFor } from "../../src/auth.js";
import { createUser, openDb, type Db } from "../../src/db.js";
import { startGithubMock, type GithubMock } from "../../src/github-mock.js";
import { cookies, request, type Res } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

interface GhUser {
  id: number;
  login: string;
  name: string | null;
  avatar_url: string;
  email: string | null;
}

let server: TestServer;
let mock: GithubMock | undefined;
let db: Db | undefined;
let tokenBody: Record<string, unknown> = {};
let ghUser: GhUser = gh(0, "x", null, "", null);
let mark = 0;

function gh(
  id: number,
  login: string,
  name: string | null,
  avatar: string,
  email: string | null,
): GhUser {
  return { id, login, name, avatar_url: avatar, email };
}

function theDb(): Db {
  if (!db) throw new Error("db not opened");
  return db;
}

function theMock(): GithubMock {
  if (!mock) throw new Error("mock not started");
  return mock;
}

beforeAll(async () => {
  mock = await startGithubMock();
  mock.on("POST", /\/login\/oauth\/access_token$/, () => ({ json: tokenBody }));
  mock.on("GET", /\/user$/, () => ({ json: ghUser }));
  server = await startServer({
    env: { GITHUB_OAUTH_URL: mock.oauthUrl, GITHUB_API_URL: mock.apiUrl },
  });
  db = openDb(server);
});

beforeEach(() => {
  tokenBody = { access_token: "gho_fake_token" };
  mark = theMock().requests.length;
});

afterAll(async () => {
  db?.close();
  await mock?.close();
  await stopAll();
});

function newReqs(): GithubMock["requests"] {
  return theMock().requests.slice(mark);
}

function cb(query: string, cookie?: string): Promise<Res> {
  return request(server, "GET", `/api/auth/github/callback?${query}`, cookie ? { cookie } : {});
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function row(id: string): any {
  return theDb().prepare("SELECT * FROM users WHERE id = ?").get(id);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function byGh(id: number): any {
  return theDb()
    .prepare("SELECT * FROM users WHERE auth_provider = 'github' AND auth_provider_id = ?")
    .get(String(id));
}

function userCount(): number {
  const r = theDb().prepare("SELECT count(*) AS n FROM users").get() as { n: number };
  return r.n;
}

async function connectCookie(u: string, state: string): Promise<string> {
  const t = await tokenFor(u, {
    expiresIn: "10m",
    extra: { state, purpose: "connect-github" },
  });
  return `oauth_state=${state}; connect_github=${t}`;
}

function nowS(): number {
  return Math.floor(Date.now() / 1000);
}

function signWith(
  payload: Record<string, unknown>,
  t: { iat: number; exp: number },
): Promise<string> {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt(t.iat)
    .setExpirationTime(t.exp)
    .sign(new TextEncoder().encode(TEST_JWT_SECRET));
}

function expectSession(res: Res, n: number): string {
  const c = cookies(res).get("token");
  expect(c).toBeDefined();
  expect(c?.value).not.toBe("");
  expect(c?.attrs).toEqual({
    "max-age": String(n),
    path: "/",
    httponly: true,
    samesite: "Lax",
  });
  return c?.value ?? "";
}

function expectCleared(res: Res, name: string): void {
  const c = cookies(res).get(name);
  expect(c, name).toBeDefined();
  expect(c?.value).toBe("");
  expect(c?.attrs).toEqual({ "max-age": "0", path: "/" });
}

function expectOauth3(res: Res): void {
  expectCleared(res, "oauth_state");
  expectCleared(res, "connect_github");
  expectCleared(res, "connect_github_user_id");
}

describe("GitHub OAuth callback", () => {
  it("a missing code or state is 400 and clears the OAuth cookies", async () => {
    for (const res of [
      await cb("state=st", "oauth_state=st"),
      await cb("code=abc", "oauth_state=st"),
    ]) {
      expect(res.status).toBe(400);
      expect(res.json()).toEqual({ error: "Missing code or state" });
      expectOauth3(res);
    }
    expect(newReqs()).toEqual([]);
  });

  it("an invalid state clears the OAuth cookies", async () => {
    const res = await cb("code=abc&state=a", "oauth_state=b");
    expect(res.status).toBe(400);
    expect(res.json()).toEqual({ error: "Invalid OAuth state" });
    expectOauth3(res);
    expect(newReqs()).toEqual([]);
  });

  it("an invalid or expired connect token clears the OAuth cookies", async () => {
    const u = createUser(theDb(), "Conn", { authProvider: "local" });
    const expired = await signWith(
      { userId: u, state: "st", purpose: "connect-github" },
      { iat: nowS() - 1200, exp: nowS() - 600 },
    );
    for (const res of [
      await cb("code=abc&state=st", "oauth_state=st; connect_github=garbage"),
      await cb("code=abc&state=st", `oauth_state=st; connect_github=${expired}`),
    ]) {
      expect(res.status).toBe(400);
      expect(res.json()).toEqual({ error: "Invalid connect request" });
      expectOauth3(res);
    }
    expect(newReqs()).toEqual([]);
  });

  it("exchanges the code, then reads the user, with the configured client credentials", async () => {
    ghUser = gh(9001, "octo-new", "Octo Cat", "https://example.invalid/o.png", "octo@example.com");
    const res = await cb("code=the-code&state=s4", "oauth_state=s4");
    expect(res.status).toBe(302);
    const r = newReqs();
    expect(r.length).toBe(2);
    expect(r[0]?.method).toBe("POST");
    expect(r[0]?.path).toMatch(/\/login\/oauth\/access_token$/);
    expect(r[0]?.headers["accept"]).toContain("application/json");
    const raw = r[0]?.body ?? "";
    const body = (r[0]?.headers["content-type"] ?? "").includes("json")
      ? JSON.parse(raw)
      : Object.fromEntries(new URLSearchParams(raw));
    expect(body).toEqual({
      client_id: "parity-client-id",
      client_secret: "parity-client-secret",
      code: "the-code",
    });
    expect(r[1]?.method).toBe("GET");
    expect(r[1]?.path).toMatch(/\/user$/);
    expect(r[1]?.headers["authorization"]).toMatch(/^(Bearer|token) gho_fake_token$/);
  });

  it("creates a GitHub user and signs them in", async () => {
    ghUser = gh(9010, "octo-made", "Octo Cat", "https://example.invalid/o.png", "octo@example.com");
    const res = await cb("code=abc&state=s5", "oauth_state=s5");
    expect(res.status).toBe(302);
    expect(res.headers["location"]).toBe("/");
    const u = byGh(9010);
    expect(u).toMatchObject({
      github_id: 9010,
      github_login: "octo-made",
      display_name: "Octo Cat",
      avatar_url: "https://example.invalid/o.png",
      email: "octo@example.com",
      github_access_token: "gho_fake_token",
      password_hash: null,
    });
    const token = expectSession(res, 604800);
    const p = decodeJwt(token);
    expect(Object.keys(p).sort()).toEqual(["exp", "githubLogin", "iat", "userId"]);
    expect(p["githubLogin"]).toBe("octo-made");
    expect(p["userId"]).toBe(u.id);
    const me = await request(server, "GET", "/api/auth/me", { cookie: `token=${token}` });
    expect(me.json()).toMatchObject({
      id: u.id,
      authProvider: "github",
      hasGithub: true,
      isGuest: false,
    });
  });

  it("uses the login as display name when GitHub has no name", async () => {
    ghUser = gh(9002, "nameless", null, "https://example.invalid/n.png", null);
    const res = await cb("code=abc&state=s6", "oauth_state=s6");
    expect(res.status).toBe(302);
    expect(res.headers["location"]).toBe("/");
    const u = byGh(9002);
    expect(u.display_name).toBe("nameless");
    expect(u.email).toBeNull();
  });

  it("updates the same user on a second sign-in", async () => {
    ghUser = gh(9003, "first", null, "https://example.invalid/a1.png", "a@example.com");
    expect((await cb("code=abc&state=s7a", "oauth_state=s7a")).status).toBe(302);
    const id1 = byGh(9003).id;
    ghUser = gh(9003, "renamed", null, "https://example.invalid/a2.png", null);
    tokenBody = { access_token: "gho_second" };
    expect((await cb("code=abc&state=s7b", "oauth_state=s7b")).status).toBe(302);
    const n = theDb()
      .prepare("SELECT count(*) AS n FROM users WHERE auth_provider_id = '9003'")
      .get() as { n: number };
    expect(n.n).toBe(1);
    const u = byGh(9003);
    expect(u.id).toBe(id1);
    expect(u).toMatchObject({
      github_login: "renamed",
      display_name: "renamed",
      avatar_url: "https://example.invalid/a2.png",
      email: null,
      github_access_token: "gho_second",
      github_id: 9003,
    });
  });

  it("a failed code exchange is 400 and creates no user", async () => {
    tokenBody = { error: "bad_verification_code" };
    const n = userCount();
    const res = await cb("code=bad&state=s8", "oauth_state=s8");
    expect(res.status).toBe(400);
    expect(res.json()).toEqual({ error: "Failed to get access token" });
    expect(cookies(res).has("token")).toBe(false);
    expect(newReqs().length).toBe(1);
    expect(userCount()).toBe(n);
  });

  it("connect refuses a GitHub account linked to another user", async () => {
    ghUser = gh(9100, "taken", null, "https://example.invalid/t.png", null);
    expect((await cb("code=abc&state=s9a", "oauth_state=s9a")).status).toBe(302);
    const u1 = byGh(9100).id;
    const u2 = createUser(theDb(), "U2", { authProvider: "local" });
    const before = row(u2);
    const res = await cb("code=abc&state=s9b", await connectCookie(u2, "s9b"));
    expect(res.status).toBe(302);
    expect(res.headers["location"]).toBe("/?error=github_already_linked");
    expect(cookies(res).has("token")).toBe(false);
    expect(row(u2)).toEqual(before);
    expect(byGh(9100).id).toBe(u1);
  });

  it("connect links GitHub to the signed-in account and keeps its identity", async () => {
    const u3 = createUser(theDb(), "Keep Me", { authProvider: "local" });
    ghUser = gh(9200, "linked", "Other Name", "https://example.invalid/l.png", "x@example.com");
    const res = await cb("code=abc&state=s10", await connectCookie(u3, "s10"));
    expect(res.status).toBe(302);
    expect(res.headers["location"]).toBe("/?github_connected=true");
    expect(row(u3)).toMatchObject({
      github_id: 9200,
      github_login: "linked",
      github_access_token: "gho_fake_token",
      avatar_url: "https://example.invalid/l.png",
      display_name: "Keep Me",
      auth_provider: "local",
      email: null,
    });
    const p = decodeJwt(expectSession(res, 604800));
    expect(p["userId"]).toBe(u3);
    expect(p["githubLogin"]).toBe("linked");
    expect(byGh(9200)).toBeUndefined();
  });
});
