import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { SignJWT } from "jose";
import { eq } from "drizzle-orm";
import app from "../src/app.js";
import { db, schema } from "../src/db/index.js";
import { resolveJwtSecret } from "../src/lib/jwt.js";
import { createGuestUser } from "../src/lib/guest.js";
import {
  LAST_SEEN_MAX_ENTRIES,
  requireAuth,
  touchLastSeen,
  _lastSeenThrottleSizeForTests,
  _resetLastSeenThrottleForTests,
} from "../src/middleware/auth.js";
import { forbidGuest } from "../src/middleware/guest.js";
import { authCookie, createGuest, createUser } from "./helpers.js";

const DAY_S = 24 * 60 * 60;

/** A session token issued `ageSeconds` ago, signed the way the server signs. */
async function cookieIssuedAgo(userId: string, ageSeconds: number, ttlSeconds: number) {
  const secret = new TextEncoder().encode(resolveJwtSecret(process.env));
  const iat = Math.floor(Date.now() / 1000) - ageSeconds;
  const jwt = await new SignJWT({ userId })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt(iat)
    .setExpirationTime(iat + ttlSeconds)
    .sign(secret);
  return `token=${jwt}`;
}

function me(cookie: string) {
  return app.request("/api/auth/me", { headers: { Cookie: cookie } });
}

async function lastSeen(userId: string) {
  const row = await db.query.users.findFirst({ where: eq(schema.users.id, userId) });
  return row?.lastSeenAt ?? null;
}

describe("guest identity in auth", () => {
  beforeEach(() => {
    _resetLastSeenThrottleForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("me reports isGuest for a guest and false for a real user", async () => {
    const guest = await createGuestUser();
    const guestRow = await db.query.users.findFirst({ where: eq(schema.users.id, guest) });
    expect(guestRow?.authProvider).toBe("guest");
    expect(guestRow?.displayName).toBe("Guest");

    const guestRes = await me(await authCookie(guest));
    expect(guestRes.status).toBe(200);
    expect((await guestRes.json()).isGuest).toBe(true);

    const user = await createUser("Real");
    const userRes = await me(await authCookie(user));
    expect(userRes.status).toBe(200);
    expect((await userRes.json()).isGuest).toBe(false);
  });

  it("a token for a deleted user gets 401 and clears the cookie", async () => {
    const g = await createGuest();
    const cookie = await authCookie(g);
    await db.delete(schema.users).where(eq(schema.users.id, g));
    const res = await app.request("/api/auth/me", { headers: { Cookie: cookie } });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });
    expect(res.headers.get("set-cookie")).toMatch(/token=;/);
  });

  it("updates last_seen_at on an authenticated request, at most hourly", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    const user = await createUser();
    const cookie = await authCookie(user);
    expect(await lastSeen(user)).toBeNull();

    expect((await me(cookie)).status).toBe(200);
    expect(await lastSeen(user)).toBe("2030-01-01T00:00:00.000Z");

    // Within the hour: not touched again.
    vi.setSystemTime(new Date("2030-01-01T00:59:00Z"));
    expect((await me(cookie)).status).toBe(200);
    expect(await lastSeen(user)).toBe("2030-01-01T00:00:00.000Z");

    // An hour later: touched again.
    vi.setSystemTime(new Date("2030-01-01T01:00:00Z"));
    expect((await me(cookie)).status).toBe(200);
    expect(await lastSeen(user)).toBe("2030-01-01T01:00:00.000Z");
  });

  it("forgets throttle entries once their hour is over", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    const early = await createUser();
    const late = await createUser();
    await me(await authCookie(early));
    expect(_lastSeenThrottleSizeForTests()).toBe(1);

    vi.setSystemTime(new Date("2030-01-01T01:00:00Z"));
    await me(await authCookie(late));
    expect(_lastSeenThrottleSizeForTests()).toBe(1);
  });

  it("never remembers more than LAST_SEEN_MAX_ENTRIES users, and still throttles the newest", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    for (let i = 0; i < LAST_SEEN_MAX_ENTRIES + 5; i++) await touchLastSeen(`nobody-${i}`);
    expect(_lastSeenThrottleSizeForTests()).toBe(LAST_SEEN_MAX_ENTRIES);

    const user = await createUser();
    const cookie = await authCookie(user);
    await me(cookie);
    expect(await lastSeen(user)).toBe("2030-01-01T00:00:00.000Z");
    vi.setSystemTime(new Date("2030-01-01T00:30:00Z"));
    await me(cookie);
    expect(await lastSeen(user)).toBe("2030-01-01T00:00:00.000Z");
    expect(_lastSeenThrottleSizeForTests()).toBe(LAST_SEEN_MAX_ENTRIES);
  });

  it("a failed last_seen_at write does not fail the request, and the next request retries it", async () => {
    const user = await createUser();
    const cookie = await authCookie(user);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const update = vi.spyOn(db, "update").mockImplementationOnce(() => {
      throw new Error("disk I/O error");
    });
    try {
      const failed = await me(cookie);
      expect(failed.status).toBe(200);
      expect((await failed.json()).id).toBe(user);
      expect(await lastSeen(user)).toBeNull();
      expect(error).toHaveBeenCalledTimes(1);

      expect((await me(cookie)).status).toBe(200);
      expect(await lastSeen(user)).not.toBeNull();
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      update.mockRestore();
      error.mockRestore();
    }
  });

  it("re-issues a guest cookie older than a day with Max-Age=2592000; not for a fresh one; never for real users", async () => {
    const guest = await createGuest();

    const stale = await me(await cookieIssuedAgo(guest, DAY_S + 60, 30 * DAY_S));
    expect(stale.status).toBe(200);
    const reissued = stale.headers.get("set-cookie");
    expect(reissued).toMatch(/^token=[^;]+;/);
    expect(reissued).toMatch(/Max-Age=2592000/);
    expect(reissued).toMatch(/HttpOnly/);
    expect(reissued).toMatch(/SameSite=Lax/);

    const fresh = await me(await cookieIssuedAgo(guest, 60, 30 * DAY_S));
    expect(fresh.status).toBe(200);
    expect(fresh.headers.get("set-cookie")).toBeNull();

    const user = await createUser();
    const real = await me(await cookieIssuedAgo(user, 2 * DAY_S, 7 * DAY_S));
    expect(real.status).toBe(200);
    expect(real.headers.get("set-cookie")).toBeNull();
  });

  it("forbidGuest: 403 guest_forbidden for a guest, passes a real user", async () => {
    const throwaway = new Hono();
    throwaway.get("/x", requireAuth, forbidGuest, (c) => c.json({ ok: true }));

    const guest = await createGuest();
    const guestRes = await throwaway.request("/x", {
      headers: { Cookie: await authCookie(guest) },
    });
    expect(guestRes.status).toBe(403);
    expect(await guestRes.json()).toEqual({
      error: "Sign in to use this feature",
      code: "guest_forbidden",
    });

    const user = await createUser();
    const userRes = await throwaway.request("/x", {
      headers: { Cookie: await authCookie(user) },
    });
    expect(userRes.status).toBe(200);
    expect(await userRes.json()).toEqual({ ok: true });
  });
});
