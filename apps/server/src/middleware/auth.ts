import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { deleteCookie } from "hono/cookie";
import { eq } from "drizzle-orm";
import { db, schema } from "../db/index.js";
import { verifyToken, type JWTPayload } from "../lib/jwt.js";
import { readAuthCookie } from "../lib/auth-cookie.js";

declare module "hono" {
  interface ContextVariableMap {
    user: SessionUser;
  }
}

const LAST_SEEN_INTERVAL_MS = 60 * 60 * 1000;
/** Most users the throttle remembers at once (see rememberLastSeenWrite). */
export const LAST_SEEN_MAX_ENTRIES = 10_000;
// userId -> when last_seen_at was last written (ms), oldest write first. Per process.
const lastSeenWrittenAt = new Map<string, number>();

export function _resetLastSeenThrottleForTests(): void {
  lastSeenWrittenAt.clear();
}

export function _lastSeenThrottleSizeForTests(): number {
  return lastSeenWrittenAt.size;
}

/**
 * Note a write for `userId` at `now`. The entry is re-inserted so the map
 * stays in write order; then, from the oldest, entries past the throttle
 * window are dropped (they no longer hold anything back), and so are the
 * oldest ones while the map is over LAST_SEEN_MAX_ENTRIES (forgetting one
 * only costs that user an early write).
 */
function rememberLastSeenWrite(userId: string, now: number): void {
  lastSeenWrittenAt.delete(userId);
  lastSeenWrittenAt.set(userId, now);
  for (const [id, at] of lastSeenWrittenAt) {
    const expired = now - at >= LAST_SEEN_INTERVAL_MS;
    if (!expired && lastSeenWrittenAt.size <= LAST_SEEN_MAX_ENTRIES) break;
    lastSeenWrittenAt.delete(id);
  }
}

/**
 * Records that the user was active (at most hourly). Never throws: a failed
 * write is logged and dropped from the throttle, so the next request retries.
 * Exported for tests.
 */
export async function touchLastSeen(userId: string): Promise<void> {
  const now = Date.now();
  const last = lastSeenWrittenAt.get(userId);
  if (last !== undefined && now - last < LAST_SEEN_INTERVAL_MS) return;
  rememberLastSeenWrite(userId, now);
  try {
    await db
      .update(schema.users)
      .set({ lastSeenAt: new Date(now).toISOString() })
      .where(eq(schema.users.id, userId));
  } catch (err) {
    lastSeenWrittenAt.delete(userId);
    console.error("Failed to update last_seen_at:", err);
  }
}

export type SessionUser = JWTPayload & { isGuest: boolean };

function readSessionToken(c: Context): string | undefined {
  return readAuthCookie(c) || c.req.header("Authorization")?.replace("Bearer ", "");
}

/** The session for a verified token, or null when its user row is gone. */
async function loadSessionUser(payload: JWTPayload): Promise<SessionUser | null> {
  // The token may outlive its user (e.g. a cleaned-up guest).
  const user = await db.query.users.findFirst({
    where: eq(schema.users.id, payload.userId),
    columns: { authProvider: true },
  });
  if (!user) return null;
  await touchLastSeen(payload.userId);
  return { ...payload, isGuest: user.authProvider === "guest" };
}

/**
 * For routes open to everyone: the caller's session when the request carries
 * a valid token for a user that still exists, else null (no token, a bad or
 * expired token, or a deleted user all count as "no session").
 */
export async function findSessionUser(c: Context): Promise<SessionUser | null> {
  const token = readSessionToken(c);
  if (!token) return null;
  const payload = await verifyToken(token);
  if (!payload) return null;
  return loadSessionUser(payload);
}

export const requireAuth = createMiddleware(async (c, next) => {
  const token = readSessionToken(c);
  if (!token) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const payload = await verifyToken(token);
  if (!payload) {
    return c.json({ error: "Invalid token" }, 401);
  }

  const user = await loadSessionUser(payload);
  if (!user) {
    deleteCookie(c, "token", { path: "/" });
    return c.json({ error: "Unauthorized" }, 401);
  }

  c.set("user", user);
  await next();
});
