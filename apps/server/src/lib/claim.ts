import type { Context } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import { eq } from "drizzle-orm";
import { db, schema } from "../db/index.js";
import { readAuthCookie } from "./auth-cookie.js";
import { verifyToken } from "./jwt.js";
import { deleteUserRows, removeProjectDirs } from "./users.js";

/** Tells the web app how many documents were moved (read by script). */
const CLAIMED_COOKIE = "claimed";
const CLAIMED_COOKIE_MAX_AGE = 120;

/** Drop the `claimed` cookie, e.g. on logout, so the next sign-in starts clean. */
export function clearClaimedCookie(c: Context): void {
  deleteCookie(c, CLAIMED_COOKIE, { path: "/" });
}

/**
 * Move a guest's projects and edit history to `userId` and delete the guest,
 * in one transaction. Only a guest is ever claimed: unless `guestId` is an
 * existing user with auth provider "guest", distinct from `userId`, nothing
 * changes and 0 is returned. Returns the number of projects moved.
 */
export async function claimGuestProjects(guestId: string, userId: string): Promise<number> {
  if (guestId === userId) return 0;

  const { moved, removedProjects } = db.transaction((tx) => {
    const guest = tx
      .select({ authProvider: schema.users.authProvider })
      .from(schema.users)
      .where(eq(schema.users.id, guestId))
      .get();
    if (guest?.authProvider !== "guest") return { moved: 0, removedProjects: [] };

    const target = tx
      .select({ authProvider: schema.users.authProvider })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .get();
    if (!target || target.authProvider === "guest") return { moved: 0, removedProjects: [] };

    const moved = tx
      .update(schema.projects)
      .set({ ownerId: userId })
      .where(eq(schema.projects.ownerId, guestId))
      .run().changes;
    tx.update(schema.editHistory)
      .set({ userId })
      .where(eq(schema.editHistory.userId, guestId))
      .run();
    // The guest owns nothing now, so this deletes no projects.
    return { moved, removedProjects: deleteUserRows(tx, guestId) };
  });

  removeProjectDirs(removedProjects);
  return moved;
}

/**
 * On sign-in as `userId`: if the request's `token` cookie is a valid session
 * for a guest, claim that guest's projects and, when any moved, set the
 * `claimed=<n>` cookie. Never throws: on failure the guest is left as it was
 * and sign-in goes on. Returns the number of projects moved.
 */
export async function claimFromRequest(c: Context, userId: string): Promise<number> {
  try {
    const token = readAuthCookie(c);
    if (!token) return 0;
    const session = await verifyToken(token);
    if (!session) return 0;

    const moved = await claimGuestProjects(session.userId, userId);
    if (moved > 0) {
      setCookie(c, CLAIMED_COOKIE, String(moved), {
        httpOnly: false,
        secure: process.env.NODE_ENV === "production",
        sameSite: "Lax",
        maxAge: CLAIMED_COOKIE_MAX_AGE,
        path: "/",
      });
    }
    return moved;
  } catch (err) {
    console.error("Claim: could not move guest documents on sign-in", err);
    return 0;
  }
}
