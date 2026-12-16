import { statSync } from "node:fs";
import { eq } from "drizzle-orm";
import { db, schema } from "../db/index.js";
import { GUEST_MAX_FILE_BYTES, GUEST_MAX_PROJECT_BYTES } from "../lib/guest.js";
import { projectDirSize, projectFileSize, resolveProjectPath } from "../lib/storage.js";

/** Close reason when a socket's path cannot be checked or read. */
export const FILE_UNREADABLE_REASON = "File cannot be opened";
/** Close reason when a socket's path is on disk but is not a regular file. */
const NOT_A_FILE_REASON = "Not a file";

// ── Guest storage caps ────────────────────────────────────────────────
// A guest's files are created over HTTP, which enforces the per-file and
// per-project caps. Over the socket a guest may only open files that already
// exist, and every save is held to the same two caps.

/** Close reason when a guest asks for a file that is not on disk. */
const FILE_NOT_FOUND_REASON = "File not found";

/** Whether the project's owner is a guest. Synchronous (better-sqlite3). */
function isGuestOwned(projectId: string): boolean {
  const row = db
    .select({ authProvider: schema.users.authProvider })
    .from(schema.projects)
    .innerJoin(schema.users, eq(schema.users.id, schema.projects.ownerId))
    .where(eq(schema.projects.id, projectId))
    .get();
  return row?.authProvider === "guest";
}

/**
 * Whether the owner is a guest, for when a document is opened. If the lookup
 * fails it assumes "guest", which fails safe: a new file is refused, and a
 * save over a guest cap re-checks the owner.
 */
export function ownerIsGuestOrUnknown(projectId: string): boolean {
  try {
    return isGuestOwned(projectId);
  } catch (err) {
    console.error(`Yjs: owner lookup failed for project ${projectId}; assuming a guest owner:`, err);
    return true;
  }
}

/**
 * Why a socket may not open `filePath` (`refusal`, null if it may), and
 * whether the path is on disk. A path on disk must be a regular file (a
 * folder is refused, even with its old document still in memory); a path not
 * on disk may be opened only by a real user, whose first save creates it.
 * Throws for any stat error but ENOENT (e.g. ENOTDIR, a path through a file,
 * which Node 22 would report as missing under `throwIfNoEntry: false`).
 */
export function openRefusal(projectId: string, filePath: string): { refusal: string | null; onDisk: boolean } {
  const fullPath = resolveProjectPath(projectId, filePath);
  let isFile: boolean;
  try {
    isFile = statSync(fullPath).isFile();
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw err;
    return { refusal: ownerIsGuestOrUnknown(projectId) ? FILE_NOT_FOUND_REASON : null, onDisk: false };
  }
  return { refusal: isFile ? null : NOT_A_FILE_REASON, onDisk: true };
}

/**
 * Whether saving `content` would break a guest cap for this document's
 * project: the file over GUEST_MAX_FILE_BYTES, or the project (the file on
 * disk counted out, the new content in) over GUEST_MAX_PROJECT_BYTES. The
 * owner is looked up when the document is opened; a guest owner can become a
 * real user on sign-in, so a cached "guest" is re-checked here. Throws if
 * that re-check or the size check fails (the cached answer is then left as
 * it was).
 */
export function overGuestCaps(
  state: { ownerIsGuest: boolean; projectId: string; filePath: string },
  content: string,
): boolean {
  if (!state.ownerIsGuest) return false;
  const newBytes = Buffer.byteLength(content, "utf8");
  if (newBytes <= GUEST_MAX_FILE_BYTES) {
    const oldBytes = projectFileSize(state.projectId, state.filePath) ?? 0;
    const projectBytes = projectDirSize(state.projectId) - oldBytes + newBytes;
    if (projectBytes <= GUEST_MAX_PROJECT_BYTES) return false;
  }
  state.ownerIsGuest = isGuestOwned(state.projectId);
  return state.ownerIsGuest;
}