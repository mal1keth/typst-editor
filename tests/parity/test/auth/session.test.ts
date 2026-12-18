import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { createGuest, createUser, openDb, type Db } from "../../src/db.js";
import { cookies, request, type Res } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

const HASH_2B_04 = "$2b$04$6d3Y2SBEnyNO35EyTqv86exRpdPdfksHIk1CBfHoNjVNW/uPrIG0m";

let D: TestServer;
let db: Db | undefined;
let Prod: TestServer | undefined;
let dbP: Db | undefined;
let ipSeq = 0;

function newIp(): string {
  ipSeq += 1;
  return `198.18.7.${ipSeq}`;
}

function theDb(): Db {
  if (!db) throw new Error("db not opened");
  return db;
}

function prod(): TestServer {
  if (!Prod) throw new Error("production server not started");
  return Prod;
}

function theDbP(): Db {
  if (!dbP) throw new Error("production db not opened");
  return dbP;
}

function createdAt(id: string): string {
  const r = theDb().prepare("SELECT created_at FROM users WHERE id = ?").get(id) as {
    created_at: string;
  };
  return r.created_at;
}

function expectSession(res: Res, n: number): void {
  const t = cookies(res).get("token");
  expect(t).toBeDefined();
  expect(t?.value).not.toBe("");
  expect(t?.attrs).toEqual({ "max-age": String(n), path: "/", httponly: true, samesite: "Lax" });
}

function expectCleared(res: Res, name: string): void {
  const t = cookies(res).get(name);
  expect(t).toBeDefined();
  expect(t?.value).toBe("");
  expect(t?.attrs).toEqual({ "max-age": "0", path: "/" });
}

beforeAll(async () => {
  D = await startServer();
  db = openDb(D);
});

afterAll(async () => {
  db?.close();
  dbP?.close();
  await stopAll();
});

describe("GET /api/auth/me", () => {
  it("returns the profile without secrets", async () => {
    const u = createUser(theDb(), "Full", {
      authProvider: "github",
      githubLogin: "octo",
      githubId: 42,
      email: "full@example.com",
      avatarUrl: "https://example.invalid/a.png",
      passwordHash: HASH_2B_04,
    });
    const created = createdAt(u);
    const res = await request(D, "GET", "/api/auth/me", { cookie: await authCookie(u) });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({
      id: u,
      authProvider: "github",
      email: "full@example.com",
      githubLogin: "octo",
      githubId: 42,
      displayName: "Full",
      avatarUrl: "https://example.invalid/a.png",
      createdAt: created,
      hasPassword: true,
      hasGithub: true,
      isGuest: false,
    });
    expect(res.setCookies).toEqual([]);
  });

  it("reports nulls and false flags for a bare user", async () => {
    const u = createUser(theDb(), "Bare", { authProvider: "local" });
    const res = await request(D, "GET", "/api/auth/me", { cookie: await authCookie(u) });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({
      id: u,
      authProvider: "local",
      email: null,
      githubLogin: null,
      githubId: null,
      displayName: "Bare",
      avatarUrl: null,
      createdAt: createdAt(u),
      hasPassword: false,
      hasGithub: false,
      isGuest: false,
    });
  });

  it("is 401 without a session", async () => {
    const res = await request(D, "GET", "/api/auth/me");
    expect(res.status).toBe(401);
    expect(res.json()).toEqual({ error: "Unauthorized" });
  });
});

describe("POST /api/auth/logout", () => {
  it("clears the session and claimed cookies and keeps the account", async () => {
    const g = createGuest(theDb());
    const res = await request(D, "POST", "/api/auth/logout", {
      cookie: await authCookie(g),
      json: {},
      headers: { "x-real-ip": newIp() },
    });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expectCleared(res, "token");
    expectCleared(res, "claimed");
    const row = theDb().prepare("SELECT id FROM users WHERE id = ?").get(g);
    expect(row).toBeDefined();
  });

  it("works without any session", async () => {
    const res = await request(D, "POST", "/api/auth/logout", {
      json: {},
      headers: { "x-real-ip": newIp() },
    });
    expect(res.status).toBe(200);
    expectCleared(res, "token");
  });
});

describe("GET /api/auth/dev-login (non-production)", () => {
  it("signs in as the dev user and redirects to /", async () => {
    const res = await request(D, "GET", "/api/auth/dev-login");
    expect(res.status).toBe(302);
    expect(res.headers["location"]).toBe("/");
    expectSession(res, 604800);
    const token = cookies(res).get("token")?.value ?? "";
    const me = await request(D, "GET", "/api/auth/me", { cookie: `token=${token}` });
    expect(me.json()).toMatchObject({
      authProvider: "dev",
      displayName: "Dev User",
      githubLogin: "dev-user",
      githubId: 1,
      hasGithub: true,
      hasPassword: false,
      isGuest: false,
    });
  });

  it("reuses the same dev user", async () => {
    const first = await request(D, "GET", "/api/auth/dev-login");
    const second = await request(D, "GET", "/api/auth/dev-login");
    const a = await request(D, "GET", "/api/auth/me", {
      cookie: `token=${cookies(first).get("token")?.value ?? ""}`,
    });
    const b = await request(D, "GET", "/api/auth/me", {
      cookie: `token=${cookies(second).get("token")?.value ?? ""}`,
    });
    expect(first.status).toBe(302);
    expect(second.status).toBe(302);
    expect(cookies(first).get("token")?.value).toBeTruthy();
    expect(cookies(second).get("token")?.value).toBeTruthy();
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(typeof (a.json() as { id: unknown }).id).toBe("string");
    expect(typeof (b.json() as { id: unknown }).id).toBe("string");
    expect((b.json() as { id: string }).id).toBe((a.json() as { id: string }).id);
    const count = theDb()
      .prepare("SELECT count(*) AS n FROM users WHERE auth_provider = 'dev'")
      .get() as { n: number };
    expect(count.n).toBe(1);
    const row = theDb()
      .prepare("SELECT auth_provider_id FROM users WHERE auth_provider = 'dev'")
      .get() as { auth_provider_id: string };
    expect(row.auth_provider_id).toBe("1");
  });
});

describe("production server", () => {
  beforeAll(async () => {
    Prod = await startServer({ production: true });
    dbP = openDb(Prod);
  });

  it("dev-login is not available in production", async () => {
    const res = await request(prod(), "GET", "/api/auth/dev-login");
    expect(res.status).toBe(404);
    expect(res.json()).toEqual({ error: "Not available" });
    expect(res.setCookies).toEqual([]);
    const n = theDbP()
      .prepare("SELECT count(*) AS n FROM users WHERE auth_provider = 'dev'")
      .get() as { n: number };
    expect(n.n).toBe(0);
  });

  it("session cookies are Secure in production", async () => {
    const res = await request(prod(), "POST", "/api/auth/guest", {
      headers: { "x-real-ip": newIp() },
    });
    expect(res.status).toBe(201);
    expect(cookies(res).get("token")?.attrs).toEqual({
      "max-age": "2592000",
      path: "/",
      httponly: true,
      secure: true,
      samesite: "Lax",
    });
  });

  it("OAuth cookies are Secure in production", async () => {
    const res = await request(prod(), "GET", "/api/auth/github");
    expect(res.status).toBe(302);
    expect(cookies(res).get("oauth_state")?.attrs).toEqual({
      "max-age": "600",
      path: "/",
      httponly: true,
      secure: true,
      samesite: "Lax",
    });
  });
});
