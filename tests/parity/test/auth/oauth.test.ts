import { decodeJwt, decodeProtectedHeader } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { authCookie, tokenFor } from "../../src/auth.js";
import { createGuest, createUser, openDb, type Db } from "../../src/db.js";
import { startGithubMock, type GithubMock } from "../../src/github-mock.js";
import { cookies, request, type Res } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

type Row = Record<string, unknown>;
type Cookie = { value: string; attrs: Record<string, string | true> };

const INVALID_STATE = { error: "Invalid OAuth state" };
const INVALID_CONNECT = { error: "Invalid connect request" };

let server: TestServer;
let db: Db | undefined;
let mock: GithubMock | undefined;
let ghUser: Record<string, unknown> = {};
let nextGithubId = 1000;
let mark = 0;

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
  mock.on("POST", /\/login\/oauth\/access_token$/, () => ({
    json: { access_token: "gho_fake_token" },
  }));
  mock.on("GET", /\/user$/, () => ({ json: ghUser }));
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

beforeEach(() => {
  ghUser = {
    id: nextGithubId,
    login: `gh-user-${nextGithubId}`,
    name: null,
    avatar_url: "https://example.invalid/a.png",
    email: null,
  };
  nextGithubId++;
  mark = theMock().requests.length;
});

function notContacted(): void {
  expect(theMock().requests.length).toBe(mark);
}

function callback(state: string, jar: Record<string, string>): Promise<Res> {
  const entries = Object.entries(jar);
  return request(
    server,
    "GET",
    `/api/auth/github/callback?code=abc&state=${encodeURIComponent(state)}`,
    entries.length > 0
      ? { cookie: entries.map(([k, v]) => `${k}=${v}`).join("; ") }
      : {},
  );
}

function userRow(id: string): Row | undefined {
  return theDb().prepare("SELECT * FROM users WHERE id = ?").get(id) as
    | Row
    | undefined;
}

function need(jar: Map<string, Cookie>, name: string): Cookie {
  const c = jar.get(name);
  if (!c) throw new Error(`cookie ${name} not set`);
  return c;
}

function expectCleared(jar: Map<string, Cookie>, name: string): void {
  const c = need(jar, name);
  expect(c.value).toBe("");
  expect(c.attrs).toEqual({ "max-age": "0", path: "/" });
}

function expectOauthCookie(c: Cookie | undefined): void {
  if (!c) throw new Error("cookie not set");
  expect(c.value).not.toBe("");
  expect(c.attrs).toEqual({
    "max-age": "600",
    path: "/",
    httponly: true,
    samesite: "Lax",
  });
}

function expectAuthorize(location: string | undefined, state: string): void {
  if (!location) throw new Error("no location header");
  const u = new URL(location);
  expect(u.origin + u.pathname).toBe(
    theMock().oauthUrl + "/login/oauth/authorize",
  );
  expect([...u.searchParams.keys()].sort()).toEqual([
    "client_id",
    "redirect_uri",
    "scope",
    "state",
  ]);
  expect(u.searchParams.get("client_id")).toBe("parity-client-id");
  expect(u.searchParams.get("redirect_uri")).toBe(
    "http://localhost:5173/api/auth/github/callback",
  );
  expect(u.searchParams.get("scope")).toBe("repo user:email");
  expect(u.searchParams.get("state")).toBe(state);
}

function connectToken(userId: string, state: string): Promise<string> {
  return tokenFor(userId, {
    expiresIn: "10m",
    extra: { state, purpose: "connect-github" },
  });
}

function localUser(name: string): string {
  return createUser(theDb(), name, { authProvider: "local" });
}

describe("GitHub callback state check", () => {
  it("rejects a callback with no oauth_state cookie, without contacting GitHub", async () => {
    const res = await callback("s1", {});
    expect(res.status).toBe(400);
    expect(res.json()).toEqual(INVALID_STATE);
    notContacted();
  });

  it("rejects a mismatched state, without contacting GitHub", async () => {
    const res = await callback("attacker-state", { oauth_state: "real-state" });
    expect(res.status).toBe(400);
    expect(res.json()).toEqual(INVALID_STATE);
    notContacted();
  });

  it("rejects a state that is a prefix of the cookie (different length)", async () => {
    const res = await callback("real", { oauth_state: "real-state" });
    expect(res.status).toBe(400);
    expect(res.json()).toEqual(INVALID_STATE);
    notContacted();
  });

  it("accepts a matching state, logs in, and clears oauth_state", async () => {
    const res = await callback("good-state", { oauth_state: "good-state" });
    expect(res.status).toBe(302);
    expect(theMock().requests.length).toBe(mark + 2);
    const jar = cookies(res);
    expectCleared(jar, "oauth_state");
    const token = need(jar, "token");
    expect(token.value).not.toBe("");
    const me = await request(server, "GET", "/api/auth/me", {
      cookie: `token=${token.value}`,
    });
    expect(me.status).toBe(200);
    const row = userRow(me.json<{ id: string }>().id);
    expect(row?.auth_provider).toBe("github");
    expect(row?.github_access_token).toBe("gho_fake_token");
  });
});

describe("connect-GitHub flow", () => {
  it("rejects a forged plain user-ID connect cookie and leaves the victim untouched", async () => {
    const victim = localUser("Victim");
    const before = userRow(victim);
    for (const name of ["connect_github", "connect_github_user_id"]) {
      const res = await callback("st", { oauth_state: "st", [name]: victim });
      expect(res.status).toBe(400);
      expect(res.json()).toEqual(INVALID_CONNECT);
      notContacted();
      expect(userRow(victim)).toEqual(before);
      expect(userRow(victim)?.github_access_token).toBeNull();
    }
  });

  it("rejects a session JWT placed in the connect cookie", async () => {
    const victim2 = localUser("Victim2");
    const res = await callback("st", {
      oauth_state: "st",
      connect_github: await tokenFor(victim2),
    });
    expect(res.status).toBe(400);
    expect(res.json()).toEqual(INVALID_CONNECT);
    notContacted();
    expect(userRow(victim2)?.github_access_token).toBeNull();
  });

  it("rejects a connect token bound to a different state", async () => {
    const victim3 = localUser("Victim3");
    const res = await callback("st", {
      oauth_state: "st",
      connect_github: await connectToken(victim3, "other-state"),
    });
    expect(res.status).toBe(400);
    expect(res.json()).toEqual(INVALID_CONNECT);
    notContacted();
    expect(userRow(victim3)?.github_access_token).toBeNull();
  });

  it("links GitHub to the user with a genuine signed cookie from /connect-github", async () => {
    const userId = localUser("Linker");
    const start = await request(server, "GET", "/api/auth/connect-github", {
      cookie: await authCookie(userId),
    });
    expect(start.status).toBe(302);
    const issued = cookies(start);
    const issuedConnect = need(issued, "connect_github");
    expect(issuedConnect.value).not.toBe("");
    expect(issuedConnect.value).not.toBe(userId);
    const state = new URL(start.headers.location ?? "").searchParams.get(
      "state",
    );
    expect(state).not.toBeNull();
    expect(need(issued, "oauth_state").value).toBe(state);
    const res = await callback(state ?? "", {
      oauth_state: state ?? "",
      connect_github: issuedConnect.value,
    });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/?github_connected=true");
    const jar = cookies(res);
    expectCleared(jar, "connect_github");
    expectCleared(jar, "oauth_state");
    const row = userRow(userId);
    expect(row?.github_access_token).toBe("gho_fake_token");
    expect(String(row?.github_login)).toMatch(/^gh-user-/);
  });

  it("/github clears any stale connect cookie", async () => {
    const res = await request(server, "GET", "/api/auth/github");
    expect(res.status).toBe(302);
    const jar = cookies(res);
    expectCleared(jar, "connect_github");
    expectCleared(jar, "connect_github_user_id");
  });
});

describe("token purposes are not interchangeable", () => {
  it("requireAuth rejects a connect token as a session", async () => {
    const u = localUser("PurposeUser");
    const res = await request(server, "GET", "/api/auth/me", {
      cookie: `token=${await connectToken(u, "st")}`,
    });
    expect(res.status).toBe(401);
    expect(res.json()).toEqual({ error: "Invalid token" });
  });

  it("verifyConnectToken rejects a session token and accepts its own", async () => {
    const u = localUser("PurposeUser2");
    const bad = await callback("st", {
      oauth_state: "st",
      connect_github: await tokenFor(u),
    });
    expect(bad.status).toBe(400);
    expect(bad.json()).toEqual(INVALID_CONNECT);
    const good = await callback("st", {
      oauth_state: "st",
      connect_github: await connectToken(u, "st"),
    });
    expect(good.status).toBe(302);
    expect(good.headers.location).toBe("/?github_connected=true");
    expect(userRow(u)?.github_login).toBe(ghUser.login);
  });
});

describe("starting the OAuth flow", () => {
  it("GET /github redirects to the authorize URL with a fresh state cookie", async () => {
    const res = await request(server, "GET", "/api/auth/github");
    expect(res.status).toBe(302);
    const s = cookies(res).get("oauth_state");
    expectOauthCookie(s);
    const value = s?.value ?? "";
    expect(value).toMatch(/^[A-Za-z0-9_-]{21}$/);
    expectAuthorize(res.headers.location, value);
    const second = await request(server, "GET", "/api/auth/github");
    expect(second.status).toBe(302);
    const secondValue = cookies(second).get("oauth_state")?.value;
    expect(secondValue).toBeTruthy();
    expect(secondValue).not.toBe(value);
    notContacted();
  });

  it("GET /connect-github needs a real signed-in user", async () => {
    const anon = await request(server, "GET", "/api/auth/connect-github");
    expect(anon.status).toBe(401);
    expect(anon.json()).toEqual({ error: "Unauthorized" });
    const guest = await request(server, "GET", "/api/auth/connect-github", {
      cookie: await authCookie(createGuest(theDb())),
    });
    expect(guest.status).toBe(403);
    expect(guest.json()).toEqual({
      error: "Sign in to use this feature",
      code: "guest_forbidden",
    });
  });

  it("GET /connect-github sets a 10-minute connect token bound to the state", async () => {
    const u = localUser("Connector");
    const res = await request(server, "GET", "/api/auth/connect-github", {
      cookie: await authCookie(u),
    });
    expect(res.status).toBe(302);
    const jar = cookies(res);
    expectCleared(jar, "connect_github_user_id");
    const oauthState = need(jar, "oauth_state");
    const connect = need(jar, "connect_github");
    expectOauthCookie(oauthState);
    expectOauthCookie(connect);
    expectAuthorize(res.headers.location, oauthState.value);
    const p = decodeJwt(connect.value);
    expect(Object.keys(p).sort()).toEqual([
      "exp",
      "iat",
      "purpose",
      "state",
      "userId",
    ]);
    expect(p.purpose).toBe("connect-github");
    expect(p.state).toBe(oauthState.value);
    expect(p.userId).toBe(u);
    expect((p.exp ?? 0) - (p.iat ?? 0)).toBe(600);
    expect(decodeProtectedHeader(connect.value).alg).toBe("HS256");
  });
});
