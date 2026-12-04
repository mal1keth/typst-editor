import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { nanoid } from "nanoid";
import app from "../src/app.js";
import { db, schema } from "../src/db/index.js";
import { hashPassword } from "../src/lib/password.js";
import {
  FixedWindowStore,
  LOGIN_EMAIL_LIMIT,
  LOGIN_IP_LIMIT,
  LOGIN_WINDOW_MS,
  REGISTER_IP_LIMIT,
  SET_PASSWORD_IP_LIMIT,
  ipBucket,
  resetRateLimits,
} from "../src/middleware/rate-limit.js";
import { authCookie, createUser } from "./helpers.js";

beforeEach(() => {
  resetRateLimits();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

function post(path: string, body: unknown, ip?: string, extraHeaders: Record<string, string> = {}) {
  return app.request(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(ip ? { "X-Forwarded-For": ip } : {}),
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

const login = (email: string, ip?: string, password = "wrong-password") =>
  post("/api/auth/login", { email, password }, ip);

async function expect429(res: Response, maxRetryAfter: number) {
  expect(res.status).toBe(429);
  expect(res.headers.get("content-type")).toMatch(/application\/json/);
  expect(typeof ((await res.json()) as { error?: unknown }).error).toBe("string");
  const retryAfter = Number(res.headers.get("retry-after"));
  expect(Number.isInteger(retryAfter)).toBe(true);
  expect(retryAfter).toBeGreaterThan(0);
  expect(retryAfter).toBeLessThanOrEqual(maxRetryAfter);
}

describe("login rate limit", () => {
  it("allows 10 attempts per IP in the window, then 429 with Retry-After", async () => {
    expect(LOGIN_IP_LIMIT).toBe(10);
    for (let i = 0; i < LOGIN_IP_LIMIT; i++) {
      expect((await login(`u${i}@example.com`, "1.1.1.1")).status).toBe(401);
    }
    await expect429(await login("another@example.com", "1.1.1.1"), LOGIN_WINDOW_MS / 1000);
  });

  it("restores access once the window has passed", async () => {
    for (let i = 0; i < LOGIN_IP_LIMIT; i++) await login(`w${i}@example.com`, "2.2.2.2");
    expect((await login("w@example.com", "2.2.2.2")).status).toBe(429);

    vi.setSystemTime(Date.now() + LOGIN_WINDOW_MS - 1000);
    expect((await login("w@example.com", "2.2.2.2")).status).toBe(429);

    vi.setSystemTime(Date.now() + 1001);
    expect((await login("w@example.com", "2.2.2.2")).status).toBe(401);
  });

  it("keeps different IPs independent", async () => {
    for (let i = 0; i < LOGIN_IP_LIMIT; i++) await login(`a${i}@example.com`, "3.3.3.3");
    expect((await login("a@example.com", "3.3.3.3")).status).toBe(429);
    expect((await login("b@example.com", "4.4.4.4")).status).toBe(401);
  });

  it("limits attempts against one email across rotating IPs (normalised)", async () => {
    expect(LOGIN_EMAIL_LIMIT).toBe(10);
    for (let i = 0; i < LOGIN_EMAIL_LIMIT; i++) {
      const email = i % 2 ? "Victim@Example.com " : "victim@example.com";
      expect((await login(email, `10.0.0.${i}`)).status).toBe(401);
    }
    await expect429(await login("VICTIM@example.com", "10.0.1.1"), LOGIN_WINDOW_MS / 1000);
    // Another account from a fresh IP is unaffected.
    expect((await login("someone-else@example.com", "10.0.1.2")).status).toBe(401);
  });

  it("uses the right-most X-Forwarded-For entry (client-controlled prefixes are ignored)", async () => {
    for (let i = 0; i < LOGIN_IP_LIMIT; i++) {
      await login(`x${i}@example.com`, `spoof-${i}, 5.5.5.5`);
    }
    expect((await login("x@example.com", "spoof-new, 5.5.5.5")).status).toBe(429);
  });

  it("prefers X-Real-IP over X-Forwarded-For when both are present", async () => {
    const attempt = (email: string, xff: string) =>
      post("/api/auth/login", { email, password: "wrong-password" }, xff, { "X-Real-IP": "20.0.0.1" });
    for (let i = 0; i < LOGIN_IP_LIMIT; i++) {
      expect((await attempt(`rp${i}@example.com`, `30.0.0.${i}`)).status).toBe(401);
    }
    // A different X-Forwarded-For does not matter: the bucket is keyed on X-Real-IP.
    expect((await attempt("rp@example.com", "30.0.1.1")).status).toBe(429);
  });

  it("ignores a blank X-Real-IP and falls through to X-Forwarded-For", async () => {
    const attempt = (email: string, xff: string) =>
      post("/api/auth/login", { email, password: "wrong-password" }, xff, { "X-Real-IP": "   " });
    for (let i = 0; i < LOGIN_IP_LIMIT; i++) {
      expect((await attempt(`bl${i}@example.com`, "40.0.0.1")).status).toBe(401);
    }
    expect((await attempt("bl@example.com", "40.0.0.1")).status).toBe(429);
    // Different X-Forwarded-For means a different bucket, so it was used.
    expect((await attempt("bl2@example.com", "40.0.0.2")).status).toBe(401);
  });

  it("keeps different X-Real-IP values in separate buckets", async () => {
    const attempt = (email: string, realIp: string) =>
      post("/api/auth/login", { email, password: "wrong-password" }, undefined, { "X-Real-IP": realIp });
    for (let i = 0; i < LOGIN_IP_LIMIT; i++) await attempt(`ri${i}@example.com`, "50.0.0.1");
    expect((await attempt("ri@example.com", "50.0.0.1")).status).toBe(429);
    expect((await attempt("rj@example.com", "50.0.0.2")).status).toBe(401);
  });

  it("falls back to a shared bucket when no client IP is available", async () => {
    for (let i = 0; i < LOGIN_IP_LIMIT; i++) {
      expect((await login(`n${i}@example.com`)).status).toBe(401);
    }
    expect((await login("n@example.com")).status).toBe(429);
  });

  it("does not stop the handler from reading the JSON body", async () => {
    const email = `ok-${nanoid(6)}@example.com`.toLowerCase();
    await db.insert(schema.users).values({
      id: nanoid(),
      authProvider: "email",
      authProviderId: email,
      email,
      displayName: "OK",
      passwordHash: await hashPassword("Correct-horse-1"),
    });
    const res = await login(email, "6.6.6.6", "Correct-horse-1");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});

describe("IPv6 clients share a bucket per /64", () => {
  const attempt = (email: string, realIp: string) =>
    post("/api/auth/login", { email, password: "wrong-password" }, undefined, { "X-Real-IP": realIp });

  it("keys IPv6 addresses by their /64 prefix", () => {
    expect(ipBucket("2001:db8:1:2::a")).toBe("2001:db8:1:2::/64");
    expect(ipBucket("2001:0DB8:0001:0002:ffff:eeee:dddd:cccc")).toBe("2001:db8:1:2::/64");
    expect(ipBucket("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(ipBucket("::1")).toBe("0:0:0:0::/64");
    expect(ipBucket("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(ipBucket("64:ff9b::1.2.3.4")).toBe("64:ff9b:0:0::/64");
  });

  it("leaves IPv4, IPv4-mapped IPv6 and anything else unchanged", () => {
    for (const ip of ["1.2.3.4", "::ffff:1.2.3.4", "::FFFF:10.0.0.1", "::ffff:102:304", "unknown", "not-an-ip"]) {
      expect(ipBucket(ip)).toBe(ip);
    }
  });

  it("counts addresses in one /64 together and other /64s apart", async () => {
    for (let i = 0; i < LOGIN_IP_LIMIT; i++) {
      expect((await attempt(`v6-${i}@example.com`, `2001:db8:aa:1::${i + 1}`)).status).toBe(401);
    }
    expect((await attempt("v6@example.com", "2001:db8:aa:1:ffff::9")).status).toBe(429);
    expect((await attempt("v6@example.com", "2001:db8:aa:2::1")).status).toBe(401);
  });

  it("keeps IPv4-mapped addresses apart", async () => {
    for (let i = 0; i < LOGIN_IP_LIMIT; i++) await attempt(`m${i}@example.com`, "::ffff:60.0.0.1");
    expect((await attempt("m@example.com", "::ffff:60.0.0.1")).status).toBe(429);
    expect((await attempt("n@example.com", "::ffff:60.0.0.2")).status).toBe(401);
  });
});

describe("register and set-password rate limits", () => {
  it("limits register per IP", async () => {
    for (let i = 0; i < REGISTER_IP_LIMIT; i++) {
      const res = await post(
        "/api/auth/register",
        { email: `r${i}-${nanoid(4)}@example.com`, password: "Str0ng-passw0rd!", displayName: "R" },
        "7.7.7.7"
      );
      expect(res.status).not.toBe(429);
    }
    await expect429(
      await post("/api/auth/register", { email: "late@example.com", password: "x", displayName: "L" }, "7.7.7.7"),
      60 * 60
    );
  });

  it("limits set-password per IP", async () => {
    const cookie = await authCookie(await createUser("SP"));
    const attempt = () =>
      post("/api/auth/set-password", { password: "short" }, "8.8.8.8", { Cookie: cookie });
    for (let i = 0; i < SET_PASSWORD_IP_LIMIT; i++) {
      expect((await attempt()).status).toBe(400);
    }
    await expect429(await attempt(), LOGIN_WINDOW_MS / 1000);
  });
});

describe("other routes are not limited", () => {
  it("health, logout and me never return 429", async () => {
    const cookie = await authCookie(await createUser("Other"));
    for (let i = 0; i < 25; i++) {
      expect((await app.request("/api/health", { headers: { "X-Forwarded-For": "9.9.9.9" } })).status).toBe(200);
      expect((await post("/api/auth/logout", {}, "9.9.9.9")).status).toBe(200);
      expect(
        (await app.request("/api/auth/me", { headers: { Cookie: cookie, "X-Forwarded-For": "9.9.9.9" } })).status
      ).toBe(200);
    }
  });
});

describe("FixedWindowStore", () => {
  it("prunes expired entries", () => {
    let now = 0;
    const store = new FixedWindowStore({ now: () => now, sweepIntervalMs: 1000 });
    for (let i = 0; i < 50; i++) store.hit([{ key: `k${i}`, limit: 5, windowMs: 1000 }]);
    expect(store.size).toBe(50);
    now = 5000;
    store.hit([{ key: "fresh", limit: 5, windowMs: 1000 }]);
    expect(store.size).toBe(1);
  });

  it("never holds more than maxKeys entries", () => {
    const store = new FixedWindowStore({ now: () => 0, maxKeys: 10 });
    for (let i = 0; i < 100; i++) store.hit([{ key: `k${i}`, limit: 5, windowMs: 60_000 }]);
    expect(store.size).toBeLessThanOrEqual(10);
  });

  it("does not consume one rule's budget when another rule rejects", () => {
    const store = new FixedWindowStore({ now: () => 0 });
    const ip = { key: "ip", limit: 1, windowMs: 1000 };
    const email = { key: "email", limit: 5, windowMs: 1000 };
    expect(store.hit([ip, email]).ok).toBe(true);
    expect(store.hit([ip, email]).ok).toBe(false);
    expect(store.hit([ip, email]).ok).toBe(false);
    // email has been charged once only
    for (let i = 0; i < 4; i++) expect(store.hit([email]).ok).toBe(true);
    expect(store.hit([email]).ok).toBe(false);
  });
});
