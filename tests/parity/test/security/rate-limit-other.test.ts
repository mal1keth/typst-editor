import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { createUser, openDb, type Db } from "../../src/db.js";
import { request, type Res } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";

let server: TestServer;
let db: Db | undefined;

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
});

afterAll(async () => {
  db?.close();
  await stopAll();
});

function theDb(): Db {
  if (!db) throw new Error("db not opened");
  return db;
}

function post(
  path: string,
  body: unknown,
  xff?: string,
  extra: Record<string, string> = {},
  cookie?: string
): Promise<Res> {
  return request(server, "POST", path, {
    json: body,
    cookie,
    headers: { ...(xff ? { "x-forwarded-for": xff } : {}), ...extra },
  });
}

function attempt(email: string, realIp: string): Promise<Res> {
  return post(
    "/api/auth/login",
    { email, password: "wrong-password" },
    undefined,
    { "x-real-ip": realIp }
  );
}

function expect429(res: Res, max: number): void {
  expect(res.status).toBe(429);
  expect(res.headers["content-type"]).toMatch(/application\/json/);
  expect(res.json()).toEqual({
    error: "Too many requests. Please try again later.",
  });
  const retry = Number(res.headers["retry-after"]);
  expect(Number.isInteger(retry)).toBe(true);
  expect(retry).toBeGreaterThanOrEqual(max - 60);
  expect(retry).toBeLessThanOrEqual(max);
}

async function sameBucket(
  tag: string,
  ips: string[],
  probe: string
): Promise<void> {
  expect(ips).toHaveLength(10);
  for (let i = 0; i < 10; i++) {
    const res = await attempt(`${tag}-${i}@example.com`, ips[i]!);
    expect(res.status).toBe(401);
  }
  const res = await attempt(`${tag}-probe@example.com`, probe);
  expect(res.status).toBe(429);
}

async function apart(tag: string, ip: string, other: string): Promise<void> {
  for (let i = 0; i < 10; i++) {
    const res = await attempt(`${tag}-${i}@example.com`, ip);
    expect(res.status).toBe(401);
  }
  expect((await attempt(`${tag}-x@example.com`, ip)).status).toBe(429);
  expect((await attempt(`${tag}-o@example.com`, other)).status).toBe(401);
}

function repeat(ip: string, n: number): string[] {
  return Array.from({ length: n }, () => ip);
}

describe("IPv6 clients share a bucket per /64", () => {
  it("keys IPv6 addresses by their /64 prefix", async () => {
    await sameBucket(
      "a",
      [
        ...repeat("2001:db8:1:2::a", 5),
        ...repeat("2001:0DB8:0001:0002:ffff:eeee:dddd:cccc", 5),
      ],
      "2001:db8:1:2::1234"
    );
    await sameBucket("b", repeat("2001:db8::1", 10), "2001:db8:0:0:ffff::1");
    await sameBucket("c", repeat("::1", 10), "::2");
    await sameBucket("d", repeat("fe80::1%eth0", 10), "fe80::2");
    await sameBucket("e", repeat("64:ff9b::1.2.3.4", 10), "64:ff9b::5");
  });

  it("leaves IPv4, IPv4-mapped IPv6 and anything else unchanged", async () => {
    await apart("v4", "1.2.3.4", "1.2.3.5");
    // D-130.2 / D-132: intentional difference. Node keeps an IPv4-mapped IPv6
    // address apart from its IPv4 address; Rust keys it as that IPv4 address,
    // so it shares the bucket the "v4" case above just spent.
    if (TARGET === "rust") {
      expect((await attempt("mapped-x@example.com", "::ffff:1.2.3.4")).status).toBe(
        429
      );
      expect((await attempt("mapped-o@example.com", "::ffff:1.2.3.5")).status).toBe(
        401
      );
    } else {
      await apart("mapped", "::ffff:1.2.3.4", "::ffff:1.2.3.5");
    }
    await apart("text", "not-an-ip", "not-an-ip-2");
  });

  it("counts addresses in one /64 together and other /64s apart", async () => {
    for (let i = 0; i < 10; i++) {
      const res = await attempt(`v6-${i}@example.com`, `2001:db8:aa:1::${i + 1}`);
      expect(res.status).toBe(401);
    }
    expect(
      (await attempt("v6@example.com", "2001:db8:aa:1:ffff::9")).status
    ).toBe(429);
    expect((await attempt("v6@example.com", "2001:db8:aa:2::1")).status).toBe(
      401
    );
  });

  it("keeps IPv4-mapped addresses apart", async () => {
    for (let i = 0; i < 10; i++) {
      const res = await attempt(`m${i}@example.com`, "::ffff:60.0.0.1");
      expect(res.status).toBe(401);
    }
    expect((await attempt("m@example.com", "::ffff:60.0.0.1")).status).toBe(
      429
    );
    expect((await attempt("n@example.com", "::ffff:60.0.0.2")).status).toBe(
      401
    );
  });
});

describe("register and set-password rate limits", () => {
  it("limits register per IP", async () => {
    for (let i = 0; i < 10; i++) {
      const res = await post(
        "/api/auth/register",
        {
          email: `r${i}-${randomUUID().slice(0, 8)}@example.com`,
          password: "Str0ng-passw0rd!",
          displayName: "R",
        },
        "7.7.7.7"
      );
      expect(res.status).toBe(201);
    }
    expect429(
      await post(
        "/api/auth/register",
        { email: "late@example.com", password: "x", displayName: "L" },
        "7.7.7.7"
      ),
      3600
    );
  }, 120_000);

  it("limits set-password per IP", async () => {
    const cookie = await authCookie(
      createUser(theDb(), "SP", { authProvider: "local" })
    );
    for (let i = 0; i < 10; i++) {
      const res = await post(
        "/api/auth/set-password",
        { password: "short" },
        "8.8.8.8",
        {},
        cookie
      );
      expect(res.status).toBe(400);
    }
    expect429(
      await post(
        "/api/auth/set-password",
        { password: "short" },
        "8.8.8.8",
        {},
        cookie
      ),
      900
    );
  });

  it("set-password is charged before authentication", async () => {
    for (let i = 0; i < 10; i++) {
      const res = await post(
        "/api/auth/set-password",
        { password: "short" },
        "8.8.4.4"
      );
      expect(res.status).toBe(401);
      expect(res.json()).toEqual({ error: "Unauthorized" });
    }
    const res = await post(
      "/api/auth/set-password",
      { password: "short" },
      "8.8.4.4"
    );
    expect(res.status).toBe(429);
  });
});

describe("other routes are not limited", () => {
  it("health, logout and me never return 429", async () => {
    const cookie = await authCookie(
      createUser(theDb(), "Other", { authProvider: "local" })
    );
    const headers = { "x-forwarded-for": "9.9.9.9" };
    for (let i = 0; i < 25; i++) {
      expect((await request(server, "GET", "/api/health", { headers })).status).toBe(200);
      expect((await post("/api/auth/logout", {}, "9.9.9.9")).status).toBe(200);
      expect(
        (await request(server, "GET", "/api/auth/me", { headers, cookie })).status
      ).toBe(200);
    }
  });
});
