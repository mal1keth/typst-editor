import { SignJWT, decodeJwt } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_JWT_SECRET, authCookie } from "../../src/auth.js";
import { createGuest, createUser, openDb, type Db } from "../../src/db.js";
import { cookies, request, type Res } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

let server: TestServer;
let db: Db;
const extraDbs: Db[] = [];

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
});

afterAll(async () => {
  db?.close();
  for (const h of extraDbs) h.close();
  await stopAll();
});

let ipSeq = 0;
function newIp(): string {
  ipSeq += 1;
  return `198.18.${ipSeq >> 8}.${ipSeq & 255}`;
}

const DAY = 86400;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function nowS(): number {
  return Math.floor(Date.now() / 1000);
}

function signWith(
  payload: Record<string, unknown>,
  { iat, exp }: { iat: number; exp: number },
): Promise<string> {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .sign(new TextEncoder().encode(TEST_JWT_SECRET));
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function real(name: string): string {
  return createUser(db, name, { authProvider: "local" });
}

function lastSeen(id: string, h: Db = db): string | null {
  const row = h.prepare("SELECT last_seen_at AS v FROM users WHERE id = ?").get(id) as
    | { v: string | null }
    | undefined;
  return row?.v ?? null;
}

function me(cookie: string, s: TestServer = server): Promise<Res> {
  return request(s, "GET", "/api/auth/me", { cookie });
}

function guestCount(): number {
  const row = db
    .prepare("SELECT count(*) AS n FROM users WHERE auth_provider = 'guest'")
    .get() as { n: number };
  return row.n;
}

function startGuest(cookie?: string, ip: string = newIp()): Promise<Res> {
  return request(server, "POST", "/api/auth/guest", {
    ...(cookie === undefined ? {} : { cookie }),
    headers: { "x-real-ip": ip },
  });
}

function expectSession(res: Res, n: number): string {
  const t = cookies(res).get("token");
  expect(t).toBeDefined();
  expect(t?.value).not.toBe("");
  expect(t?.attrs).toEqual({
    "max-age": String(n),
    path: "/",
    httponly: true,
    samesite: "Lax",
  });
  return t?.value ?? "";
}

describe("guest identity in auth", () => {
  it("me reports isGuest for a guest and false for a real user", async () => {
    const g = await me(await authCookie(createGuest(db)));
    expect(g.status).toBe(200);
    expect(g.json()).toMatchObject({ isGuest: true, authProvider: "guest" });
    const r = await me(await authCookie(real("Real")));
    expect(r.status).toBe(200);
    expect(r.json()).toMatchObject({ isGuest: false });
  });

  it("a token for a deleted user gets 401 and clears the cookie", async () => {
    const g = createGuest(db);
    const c = await authCookie(g);
    db.prepare("DELETE FROM users WHERE id = ?").run(g);
    const res = await me(c);
    expect(res.status).toBe(401);
    expect(res.json()).toEqual({ error: "Unauthorized" });
    const t = cookies(res).get("token");
    expect(t?.value).toBe("");
    expect(t?.attrs).toEqual({ "max-age": "0", path: "/" });
  });

  it("updates last_seen_at on an authenticated request, at most hourly", async () => {
    const u = real("LS");
    const c = await authCookie(u);
    expect(lastSeen(u)).toBeNull();
    const t0 = Date.now();
    const r1 = await me(c);
    expect(r1.status).toBe(200);
    const v1 = lastSeen(u);
    expect(v1).toMatch(ISO);
    expect(Math.abs(Date.parse(v1 ?? "") - t0)).toBeLessThan(10000);
    await sleep(1100);
    const r2 = await me(c);
    expect(r2.status).toBe(200);
    expect(lastSeen(u)).toBe(v1);
  });

  it("a failed last_seen_at write does not fail the request, and the next request retries it", async () => {
    const u = real("F");
    const c = await authCookie(u);
    db.exec(
      "CREATE TRIGGER parity_fail_last_seen BEFORE UPDATE OF last_seen_at ON users BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END",
    );
    try {
      const r = await me(c);
      expect(r.status).toBe(200);
      expect(r.json<{ id: string }>().id).toBe(u);
      expect(lastSeen(u)).toBeNull();
    } finally {
      db.exec("DROP TRIGGER IF EXISTS parity_fail_last_seen");
    }
    const r2 = await me(c);
    expect(r2.status).toBe(200);
    expect(lastSeen(u)).toMatch(ISO);
  });

  it("records last_seen_at for sessions checked by POST /api/auth/guest", async () => {
    const u = real("G5");
    const res = await startGuest(await authCookie(u));
    expect(res.status).toBe(200);
    expect(lastSeen(u)).toMatch(ISO);
  });

  it("the last_seen_at throttle is per process", async () => {
    const B = await startServer();
    const dbB = openDb(B);
    extraDbs.push(dbB);
    const u = createUser(dbB, "R", { authProvider: "local" });
    const c = await authCookie(u);
    expect((await me(c, B)).status).toBe(200);
    const v1 = lastSeen(u, dbB);
    expect(v1).toMatch(ISO);
    await B.stop();
    const C = await startServer({ dataDir: B.dataDir });
    expect((await me(c, C)).status).toBe(200);
    const v2 = lastSeen(u, dbB);
    expect(Date.parse(v2 ?? "")).toBeGreaterThan(Date.parse(v1 ?? ""));
  });

  it("re-issues a guest cookie older than a day with Max-Age=2592000; not for a fresh one; never for real users", async () => {
    const g = createGuest(db);
    const iat = nowS() - DAY - 60;
    const res = await me(`token=${await signWith({ userId: g }, { iat, exp: iat + 30 * DAY })}`);
    expect(res.status).toBe(200);
    const token = expectSession(res, 2592000);
    const p = decodeJwt(token);
    expect(p["userId"]).toBe(g);
    expect((p.exp ?? 0) - (p.iat ?? 0)).toBe(2592000);
    expect(p.iat ?? 0).toBeGreaterThanOrEqual(nowS() - 10);

    const iat2 = nowS() - 60;
    const fresh = await me(`token=${await signWith({ userId: g }, { iat: iat2, exp: iat2 + 30 * DAY })}`);
    expect(fresh.status).toBe(200);
    expect(fresh.setCookies).toEqual([]);

    const u = real("R7");
    const iat3 = nowS() - 2 * DAY;
    const realRes = await me(`token=${await signWith({ userId: u }, { iat: iat3, exp: iat3 + 7 * DAY })}`);
    expect(realRes.status).toBe(200);
    expect(realRes.setCookies).toEqual([]);
  });

  it("does not re-issue a guest cookie just under a day old", async () => {
    const g = createGuest(db);
    const iat = nowS() - DAY + 60;
    const res = await me(`token=${await signWith({ userId: g }, { iat, exp: iat + 30 * DAY })}`);
    expect(res.status).toBe(200);
    expect(res.setCookies).toEqual([]);
  });

  it("forbidGuest: 403 guest_forbidden for a guest, passes a real user", async () => {
    const post = (cookie: string): Promise<Res> =>
      request(server, "POST", "/api/auth/set-password", {
        cookie,
        json: { password: "a-Strong-passw0rd!" },
        headers: { "x-real-ip": newIp() },
      });
    const g = await post(await authCookie(createGuest(db)));
    expect(g.status).toBe(403);
    expect(g.json()).toEqual({ error: "Sign in to use this feature", code: "guest_forbidden" });
    const r = await post(await authCookie(real("R9")));
    expect(r.status).toBe(200);
    expect(r.json()).toEqual({ ok: true });
  });
});

describe("POST /api/auth/guest", () => {
  it("creates one guest session with a 30-day cookie and the /me body", async () => {
    const before = guestCount();
    const res = await startGuest();
    expect(res.status).toBe(201);
    const token = expectSession(res, 2592000);
    const p = decodeJwt(token);
    expect(Object.keys(p).sort()).toEqual(["exp", "iat", "userId"]);
    expect((p.exp ?? 0) - (p.iat ?? 0)).toBe(2592000);
    const body = res.json<{ id: string }>();
    expect(body).toEqual((await me(`token=${token}`)).json());
    expect(body).toMatchObject({
      isGuest: true,
      authProvider: "guest",
      displayName: "Guest",
      email: null,
      githubLogin: null,
      githubId: null,
      avatarUrl: null,
      hasPassword: false,
      hasGithub: false,
    });
    expect(guestCount()).toBe(before + 1);
    const row = db
      .prepare("SELECT auth_provider, display_name, auth_provider_id FROM users WHERE id = ?")
      .get(body.id) as { auth_provider: string; display_name: string; auth_provider_id: string };
    expect(row.auth_provider).toBe("guest");
    expect(row.display_name).toBe("Guest");
    expect(typeof row.auth_provider_id).toBe("string");
    expect(row.auth_provider_id).not.toBe("");
    expect(row.auth_provider_id).not.toBe(body.id);
  });

  it("reuses a valid session: 200, the same body, no new guest", async () => {
    const first = await startGuest();
    expect(first.status).toBe(201);
    const token = expectSession(first, 2592000);
    const before = guestCount();
    const again = await startGuest(`token=${token}`);
    expect(again.status).toBe(200);
    expect(again.json()).toEqual(first.json());
    expect(again.setCookies).toEqual([]);
    expect(guestCount()).toBe(before);

    const u = real("R11");
    const r = await startGuest(await authCookie(u));
    expect(r.status).toBe(200);
    expect(r.json()).toMatchObject({ id: u, isGuest: false });
  });

  it("slides an old guest session", async () => {
    const g = createGuest(db);
    const iat = nowS() - DAY - 60;
    const res = await startGuest(`token=${await signWith({ userId: g }, { iat, exp: iat + 30 * DAY })}`);
    expect(res.status).toBe(200);
    expectSession(res, 2592000);
  });

  it("a stale or invalid session creates a new guest", async () => {
    const gone = createGuest(db);
    const c = await authCookie(gone);
    db.prepare("DELETE FROM users WHERE id = ?").run(gone);
    const res = await startGuest(c);
    expect(res.status).toBe(201);
    expect(res.json<{ id: string }>().id).not.toBe(gone);
    const bad = await startGuest("token=not-a-jwt");
    expect(bad.status).toBe(201);
  });

  it("allows 10 new guests per IP per hour, then 429", async () => {
    const ip = newIp();
    const before = guestCount();
    let first = "";
    for (let i = 0; i < 10; i++) {
      const r = await startGuest(undefined, ip);
      expect(r.status).toBe(201);
      if (i === 0) first = cookies(r).get("token")?.value ?? "";
    }
    const over = await startGuest(undefined, ip);
    expect(over.status).toBe(429);
    expect(over.json()).toEqual({
      error: "Too many new documents from your network. Try again later or sign in.",
    });
    const retry = Number(over.headers["retry-after"]);
    expect(Number.isInteger(retry)).toBe(true);
    expect(retry).toBeGreaterThanOrEqual(3540);
    expect(retry).toBeLessThanOrEqual(3600);
    expect(guestCount()).toBe(before + 10);
    expect((await startGuest(`token=${first}`, ip)).status).toBe(200);
  });
});
