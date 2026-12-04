import { createMiddleware } from "hono/factory";
import { deleteCookie } from "hono/cookie";
import { eq } from "drizzle-orm";
import { db, schema } from "../db/index.js";
import { verifyToken, type JWTPayload } from "../lib/jwt.js";
import { readAuthCookie } from "../lib/auth-cookie.js";

declare module "hono" {
  interface ContextVariableMap {
    user: JWTPayload & { isGuest: boolean };
  }
}

const LAST_SEEN_INTERVAL_MS = 60 * 60 * 1000;
// userId -> when last_seen_at was last written (ms). Per process.
const lastSeenWrittenAt = new Map<string, number>();

export function _resetLastSeenThrottleForTests(): void {
  lastSeenWrittenAt.clear();
}

async function touchLastSeen(userId: string): Promise<void> {
  const now = Date.now();
  const last = lastSeenWrittenAt.get(userId);
  if (last !== undefined && now - last < LAST_SEEN_INTERVAL_MS) return;
  lastSeenWrittenAt.set(userId, now);
  await db
    .update(schema.users)
    .set({ lastSeenAt: new Date(now).toISOString() })
    .where(eq(schema.users.id, userId));
}

export const requireAuth = createMiddleware(async (c, next) => {
  const token =
    readAuthCookie(c) ||
    c.req.header("Authorization")?.replace("Bearer ", "");

  if (!token) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const payload = await verifyToken(token);
  if (!payload) {
    return c.json({ error: "Invalid token" }, 401);
  }

  // The token may outlive its user (e.g. a cleaned-up guest).
  const user = await db.query.users.findFirst({
    where: eq(schema.users.id, payload.userId),
    columns: { authProvider: true },
  });
  if (!user) {
    deleteCookie(c, "token", { path: "/" });
    return c.json({ error: "Unauthorized" }, 401);
  }

  await touchLastSeen(payload.userId);
  c.set("user", { ...payload, isGuest: user.authProvider === "guest" });
  await next();
});
