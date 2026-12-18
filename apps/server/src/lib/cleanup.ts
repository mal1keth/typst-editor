import { and, eq, sql } from "drizzle-orm";
import { db, schema } from "../db/index.js";
import { GUEST_MAX_IDLE_DAYS } from "./guest.js";
import { envInt } from "./env.js";
import { deleteUserRows, removeProjectDirs } from "./users.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Users that are guests idle since before `cutoff` (an ISO time).
 *
 * deleteUserRows deletes any user it is given, so this condition is the only
 * thing that keeps real users and the system templates user safe: the
 * auth_provider = 'guest' filter must stay in it.
 * last_seen_at is an ISO string ("…T…Z") and created_at is SQLite
 * datetime() text ("YYYY-MM-DD HH:MM:SS"); they do not compare as plain
 * strings, so both sides go through julianday(). A NULL or unparseable
 * time gives NULL, which never matches.
 */
function staleGuest(cutoff: string) {
  return and(
    eq(schema.users.authProvider, "guest"),
    sql`julianday(coalesce(${schema.users.lastSeenAt}, ${schema.users.createdAt})) < julianday(${cutoff})`,
  );
}

/**
 * Delete every guest idle for more than GUEST_MAX_IDLE_DAYS before `now`,
 * with their projects (see deleteUserRows). Idle time runs from
 * last_seen_at, or created_at for a guest never seen since sign-up.
 * Each guest is checked again inside the transaction that deletes them, so
 * one who came back (or was claimed) after the first query is left alone.
 * A guest that fails to delete is logged and skipped. Returns how many
 * guests were deleted.
 */
export async function deleteStaleGuests(now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - GUEST_MAX_IDLE_DAYS * DAY_MS).toISOString();

  const stale = await db.select({ id: schema.users.id }).from(schema.users).where(staleGuest(cutoff));

  let deleted = 0;
  for (const { id } of stale) {
    try {
      const projectIds = db.transaction((tx) => {
        const still = tx
          .select({ id: schema.users.id })
          .from(schema.users)
          .where(and(eq(schema.users.id, id), staleGuest(cutoff)))
          .get();
        return still ? deleteUserRows(tx, id) : null;
      });
      if (projectIds === null) continue;
      removeProjectDirs(projectIds);
      deleted++;
    } catch (err) {
      console.error(`Cleanup: could not delete idle guest ${id}`, err);
    }
  }
  return deleted;
}

async function runCleanup(): Promise<void> {
  try {
    const deleted = await deleteStaleGuests();
    if (deleted > 0) console.log(`Cleanup: removed ${deleted} idle guests`);
  } catch (err) {
    console.error("Cleanup: removing idle guests failed", err);
  }
}

/**
 * Remove idle guests 5 minutes after start, then every 24 hours. The timers
 * are unref'ed so they never keep the process alive, and errors are logged,
 * never thrown. Returns the first-run timer; clearing it cancels the job only
 * before that first run.
 */
export function startCleanupJob(): NodeJS.Timeout {
  const firstRunDelayMs = envInt("GUEST_CLEANUP_FIRST_RUN_MS", 5 * 60 * 1000);
  const runIntervalMs = envInt("GUEST_CLEANUP_INTERVAL_MS", DAY_MS);
  return setTimeout(() => {
    void runCleanup();
    setInterval(() => void runCleanup(), runIntervalMs).unref();
  }, firstRunDelayMs).unref();
}
