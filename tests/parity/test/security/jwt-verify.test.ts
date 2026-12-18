import { SignJWT, UnsecuredJWT, decodeJwt, decodeProtectedHeader, jwtVerify } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_JWT_SECRET, authCookie, tokenFor } from "../../src/auth.js";
import { createUser, openDb, type Db } from "../../src/db.js";
import { cookies, request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

let server: TestServer;
let db: Db | undefined;
let user: string;

const INVALID = { error: "Invalid token" };
const UNAUTH = { error: "Unauthorized" };

const key = (s: string = TEST_JWT_SECRET) => new TextEncoder().encode(s);
const nowS = () => Math.floor(Date.now() / 1000);

async function signWith(
  payload: Record<string, unknown>,
  o: { alg?: string; iat: number; exp: number; secret?: string },
): Promise<string> {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: o.alg ?? "HS256" })
    .setIssuedAt(o.iat)
    .setExpirationTime(o.exp)
    .sign(key(o.secret));
}

function me(opts?: { headers?: Record<string, string>; cookie?: string }) {
  return request(server, "GET", "/api/auth/me", opts);
}

async function expectInvalid(t: string): Promise<void> {
  const res = await me({ cookie: `token=${t}` });
  expect(res.status).toBe(401);
  expect(res.json()).toEqual(INVALID);
}

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
  user = createUser(db, "U", { authProvider: "local" });
});

afterAll(async () => {
  db?.close();
  await stopAll();
});

describe("session token sources", () => {
  it("accepts the token cookie", async () => {
    const res = await me({ cookie: await authCookie(user) });
    expect(res.status).toBe(200);
    expect(res.json<{ id: string }>().id).toBe(user);
  });

  it("accepts the token among other cookies", async () => {
    const res = await me({ cookie: `a=1; ${await authCookie(user)}; b=2` });
    expect(res.status).toBe(200);
  });

  it("accepts Authorization: Bearer <token>", async () => {
    const res = await me({ headers: { authorization: "Bearer " + (await tokenFor(user)) } });
    expect(res.status).toBe(200);
    expect(res.json<{ id: string }>().id).toBe(user);
  });

  it("prefers the cookie over the Authorization header", async () => {
    const res = await me({
      cookie: "token=not-a-jwt",
      headers: { authorization: "Bearer " + (await tokenFor(user)) },
    });
    expect(res.status).toBe(401);
    expect(res.json()).toEqual(INVALID);
  });

  it("no token is 401 Unauthorized", async () => {
    const res = await me();
    expect(res.status).toBe(401);
    expect(res.json()).toEqual(UNAUTH);
    expect(res.setCookies).toEqual([]);
  });
});

describe("rejected tokens", () => {
  it("garbage", async () => {
    await expectInvalid("not-a-jwt");
  });

  it("wrong secret", async () => {
    await expectInvalid(await tokenFor(user, { secret: "some-other-secret" }));
  });

  it("expired", async () => {
    await expectInvalid(await signWith({ userId: user }, { iat: nowS() - 3600, exp: nowS() - 60 }));
  });

  it("HS512 with the right secret", async () => {
    await expectInvalid(
      await signWith({ userId: user }, { alg: "HS512", iat: nowS(), exp: nowS() + 3600 }),
    );
  });

  it("alg none", async () => {
    const t = new UnsecuredJWT({ userId: user }).setIssuedAt().setExpirationTime("1h").encode();
    await expectInvalid(t);
  });

  it("a connect-github token", async () => {
    await expectInvalid(
      await tokenFor(user, { expiresIn: "10m", extra: { state: "st", purpose: "connect-github" } }),
    );
  });

  it("any purpose claim", async () => {
    await expectInvalid(await tokenFor(user, { extra: { purpose: "anything" } }));
  });

  it("missing, empty or non-string userId", async () => {
    const o = { iat: nowS(), exp: nowS() + 3600 };
    await expectInvalid(await signWith({ sub: "x" }, o));
    await expectInvalid(await signWith({ userId: "" }, o));
    await expectInvalid(await signWith({ userId: 123 }, o));
  });
});

describe("valid token, missing user", () => {
  it("a valid token for a user that does not exist is 401 Unauthorized and clears the cookie", async () => {
    const res = await me({ cookie: await authCookie("no-such-user") });
    expect(res.status).toBe(401);
    expect(res.json()).toEqual(UNAUTH);
    const c = cookies(res).get("token");
    expect(c?.value).toBe("");
    expect(c?.attrs).toEqual({ "max-age": "0", path: "/" });
  });

  it("extra claims are ignored", async () => {
    const res = await me({
      cookie: "token=" + (await tokenFor(user, { extra: { githubLogin: "x", foo: 1 } })),
    });
    expect(res.status).toBe(200);
  });
});

describe("token format", () => {
  it("session tokens are HS256 with userId, githubLogin, iat and exp and last 7 days", async () => {
    const res = await request(server, "GET", "/api/auth/dev-login");
    expect(res.status).toBe(302);
    const t = cookies(res).get("token")?.value ?? "";
    expect(decodeProtectedHeader(t).alg).toBe("HS256");
    const p = decodeJwt(t);
    expect(Object.keys(p).sort()).toEqual(["exp", "githubLogin", "iat", "userId"]);
    expect(p["githubLogin"]).toBe("dev-user");
    expect((p.exp ?? 0) - (p.iat ?? 0)).toBe(604800);
    expect(Math.abs((p.iat ?? 0) - nowS())).toBeLessThanOrEqual(10);
    await expect(jwtVerify(t, key(), { algorithms: ["HS256"] })).resolves.toBeDefined();
  });
});
