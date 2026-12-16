import { randomUUID } from "node:crypto";
import { decodeJwt } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { createGuest, createUser, openDb, type Db } from "../../src/db.js";
import { cookies, request, type Res } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

const PASSWORD = "correct horse battery staple 1";
const HASH_2B_04 = "$2b$04$6d3Y2SBEnyNO35EyTqv86exRpdPdfksHIk1CBfHoNjVNW/uPrIG0m";
const HASH_2A_04 = "$2a$04$6d3Y2SBEnyNO35EyTqv86exRpdPdfksHIk1CBfHoNjVNW/uPrIG0m";
const HASH_2B_12 = "$2b$12$DHnLZyySYWE7rsQ6acJqnO3m.z7QcaRZJO77B8LiN3eHxjbtgJDB6";

const BCRYPT12 = /^\$2[aby]\$12\$.{53}$/;
const REQUIRED = { error: "Email, password, and display name are required" };
const BAD_LOGIN = { error: "Invalid email or password" };
const SHORT = { error: "Password must be at least 8 characters" };
const LONG = { error: "Password must be at most 128 characters" };

let server: TestServer;
let db: Db | undefined;
let ipSeq = 0;

function newIp(): string {
  ipSeq += 1;
  return `198.18.${ipSeq >> 8}.${ipSeq & 255}`;
}

function theDb(): Db {
  if (!db) throw new Error("db not opened");
  return db;
}

function post(path: string, body: unknown, cookie?: string): Promise<Res> {
  return request(server, "POST", path, { json: body, cookie, headers: { "x-real-ip": newIp() } });
}

function row(id: string): Record<string, unknown> {
  return theDb().prepare("SELECT * FROM users WHERE id = ?").get(id) as Record<string, unknown>;
}

function uniq(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}@example.com`;
}

function tokenOf(res: Res): string {
  const t = cookies(res).get("token");
  if (!t) throw new Error("no token cookie");
  return t.value;
}

function expectSession(res: Res, n: number): void {
  const t = cookies(res).get("token");
  expect(t).toBeDefined();
  expect(t?.value).not.toBe("");
  expect(t?.attrs).toEqual({ "max-age": String(n), path: "/", httponly: true, samesite: "Lax" });
}

function login(email: string, password: string): Promise<Res> {
  return post("/api/auth/login", { email, password });
}

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
});

afterAll(async () => {
  db?.close();
  await stopAll();
});

describe("POST /api/auth/register", () => {
  it("creates an email account, signs it in and normalises email and name", async () => {
    const plain = uniq("new.user");
    const res = await post("/api/auth/register", {
      email: `  ${plain.toUpperCase()}  `,
      password: PASSWORD,
      displayName: "  New User  ",
    });
    expect(res.status).toBe(201);
    const body = res.json<{ ok: boolean; userId: string }>();
    expect(body).toEqual({ ok: true, userId: expect.any(String) });
    expectSession(res, 604800);
    const payload = decodeJwt(tokenOf(res));
    expect(Object.keys(payload).sort()).toEqual(["exp", "iat", "userId"]);
    expect(payload.userId).toBe(body.userId);
    const u = row(body.userId);
    expect(u.auth_provider).toBe("email");
    expect(u.email).toBe(plain);
    expect(u.auth_provider_id).toBe(plain);
    expect(u.display_name).toBe("New User");
    expect(u.password_hash).toMatch(BCRYPT12);
    expect(u.github_login).toBeNull();
    expect(u.github_id).toBeNull();
    expect(u.github_access_token).toBeNull();
    const me = await request(server, "GET", "/api/auth/me", { cookie: `token=${tokenOf(res)}` });
    expect(me.json()).toMatchObject({
      id: body.userId,
      authProvider: "email",
      hasPassword: true,
      isGuest: false,
    });
  });

  it("requires email, password and display name", async () => {
    const bodies = [
      { password: PASSWORD, displayName: "N" },
      { email: "   ", password: PASSWORD, displayName: "N" },
      { email: uniq("a"), displayName: "N" },
      { email: uniq("a"), password: "", displayName: "N" },
      { email: uniq("a"), password: PASSWORD, displayName: "   " },
      { email: uniq("a"), password: PASSWORD },
    ];
    for (const b of bodies) {
      const res = await post("/api/auth/register", b);
      expect(res.status).toBe(400);
      expect(res.json()).toEqual(REQUIRED);
      expect(res.setCookies).toEqual([]);
    }
  });

  it("rejects a malformed email", async () => {
    for (const email of ["plainaddress", "a@b", "a b@c.de", "@example.com"]) {
      const res = await post("/api/auth/register", { email, password: PASSWORD, displayName: "N" });
      expect(res.status).toBe(400);
      expect(res.json()).toEqual({ error: "Invalid email format" });
    }
  });

  it("checks the email before the password", async () => {
    const res = await post("/api/auth/register", {
      email: "plainaddress",
      password: "short",
      displayName: "N",
    });
    expect(res.status).toBe(400);
    expect(res.json()).toEqual({ error: "Invalid email format" });
  });

  it("enforces 8 to 128 characters", async () => {
    const attempt = (password: string): Promise<Res> =>
      post("/api/auth/register", { email: uniq("len"), password, displayName: "N" });
    const short = await attempt("x".repeat(7));
    expect(short.status).toBe(400);
    expect(short.json()).toEqual(SHORT);
    const long = await attempt("x".repeat(129));
    expect(long.status).toBe(400);
    expect(long.json()).toEqual(LONG);
    expect((await attempt("x".repeat(8))).status).toBe(201);
    expect((await attempt("y".repeat(128))).status).toBe(201);
  });

  it("refuses a second account for the same email, in any case", async () => {
    const e = uniq("dup");
    const first = await post("/api/auth/register", { email: e, password: PASSWORD, displayName: "D" });
    expect(first.status).toBe(201);
    const second = await post("/api/auth/register", {
      email: e.toUpperCase(),
      password: PASSWORD,
      displayName: "D",
    });
    expect(second.status).toBe(409);
    expect(second.json()).toEqual({ error: "An account with this email already exists" });
    const count = theDb().prepare("SELECT count(*) AS n FROM users WHERE email = ?").get(e) as { n: number };
    expect(count.n).toBe(1);
  });
});

describe("POST /api/auth/login", () => {
  it("signs in with a normalised email", async () => {
    const e = uniq("login");
    const id = createUser(theDb(), "L", { authProvider: "email", email: e, passwordHash: HASH_2B_04 });
    const res = await login(`  ${e.toUpperCase()} `, PASSWORD);
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expectSession(res, 604800);
    const payload = decodeJwt(tokenOf(res));
    expect(Object.keys(payload).sort()).toEqual(["exp", "iat", "userId"]);
    expect(payload.userId).toBe(id);
  });

  it("accepts bcryptjs hashes in $2a$ and $2b$ form and at cost 12", async () => {
    for (const hash of [HASH_2A_04, HASH_2B_12]) {
      const e = uniq("hash");
      createUser(theDb(), "H", { authProvider: "email", email: e, passwordHash: hash });
      const res = await login(e, PASSWORD);
      expect(res.status).toBe(200);
    }
  });

  it("puts githubLogin in the token of a GitHub user who set a password", async () => {
    const e9 = uniq("gh");
    createUser(theDb(), "G", {
      authProvider: "github",
      githubLogin: "octo-pw",
      githubId: 77,
      email: e9,
      passwordHash: HASH_2B_04,
    });
    const res = await login(e9, PASSWORD);
    expect(res.status).toBe(200);
    const payload = decodeJwt(tokenOf(res));
    expect(Object.keys(payload).sort()).toEqual(["exp", "githubLogin", "iat", "userId"]);
    expect(payload.githubLogin).toBe("octo-pw");
  });

  it("answers 401 with one message for a wrong password, an unknown email and an account without a password", async () => {
    const e = uniq("login");
    createUser(theDb(), "L", { authProvider: "email", email: e, passwordHash: HASH_2B_04 });
    const e10 = uniq("nopw");
    createUser(theDb(), "NP", { authProvider: "github", email: e10 });
    const results = [
      await login(e, "wrong-password"),
      await login(uniq("ghost"), PASSWORD),
      await login(e10, PASSWORD),
    ];
    for (const res of results) {
      expect(res.status).toBe(401);
      expect(res.json()).toEqual(BAD_LOGIN);
      expect(res.setCookies).toEqual([]);
    }
  });

  it("requires email and password", async () => {
    const bodies = [{ email: uniq("x") }, { password: PASSWORD }, { email: "   ", password: PASSWORD }];
    for (const b of bodies) {
      const res = await post("/api/auth/login", b);
      expect(res.status).toBe(400);
      expect(res.json()).toEqual({ error: "Email and password are required" });
    }
  });
});

describe("POST /api/auth/set-password", () => {
  it("sets a first password for a signed-in user", async () => {
    const e = uniq("sp");
    const u = createUser(theDb(), "SP", { authProvider: "local", email: e });
    const res = await post("/api/auth/set-password", { password: "brand-new-pass-1" }, await authCookie(u));
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(row(u).password_hash).toMatch(BCRYPT12);
    expect((await login(e, "brand-new-pass-1")).status).toBe(200);
  });

  it("validates the new password", async () => {
    const u = createUser(theDb(), "V", { authProvider: "local", email: uniq("val") });
    const c = await authCookie(u);
    const short = await post("/api/auth/set-password", { password: "short" }, c);
    expect(short.status).toBe(400);
    expect(short.json()).toEqual(SHORT);
    const long = await post("/api/auth/set-password", { password: "x".repeat(129) }, c);
    expect(long.status).toBe(400);
    expect(long.json()).toEqual(LONG);
  });

  it("requires the current password when one is set", async () => {
    const e = uniq("cur");
    const u = createUser(theDb(), "C", { authProvider: "email", email: e, passwordHash: HASH_2B_04 });
    const c = await authCookie(u);
    const missing = await post("/api/auth/set-password", { password: "another-pass-2" }, c);
    expect(missing.status).toBe(400);
    expect(missing.json()).toEqual({ error: "Current password required" });
    const wrong = await post(
      "/api/auth/set-password",
      { password: "another-pass-2", currentPassword: "wrong-password" },
      c,
    );
    expect(wrong.status).toBe(401);
    expect(wrong.json()).toEqual({ error: "Current password is incorrect" });
    const wrongShort = await post(
      "/api/auth/set-password",
      { password: "short", currentPassword: "wrong-password" },
      c,
    );
    expect(wrongShort.status).toBe(401);
    expect(wrongShort.json()).toEqual({ error: "Current password is incorrect" });
    const shortNew = await post("/api/auth/set-password", { password: "short", currentPassword: PASSWORD }, c);
    expect(shortNew.status).toBe(400);
    expect(shortNew.json()).toEqual(SHORT);
    const ok = await post(
      "/api/auth/set-password",
      { password: "another-pass-2", currentPassword: PASSWORD },
      c,
    );
    expect(ok.status).toBe(200);
    const old = await login(e, PASSWORD);
    expect(old.status).toBe(401);
    expect(old.json()).toEqual(BAD_LOGIN);
    expect((await login(e, "another-pass-2")).status).toBe(200);
  });

  it("needs a session and is closed to guests", async () => {
    const anon = await post("/api/auth/set-password", { password: "brand-new-pass-1" });
    expect(anon.status).toBe(401);
    expect(anon.json()).toEqual({ error: "Unauthorized" });
    const guest = await post(
      "/api/auth/set-password",
      { password: "brand-new-pass-1" },
      await authCookie(createGuest(theDb())),
    );
    expect(guest.status).toBe(403);
    expect(guest.json()).toEqual({ error: "Sign in to use this feature", code: "guest_forbidden" });
  });
});
