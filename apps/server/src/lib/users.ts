import { eq, inArray, or } from "drizzle-orm";
import { db, schema } from "../db/index.js";
import { deleteProjectDir } from "./storage.js";

/** A transaction handle from `db.transaction` (better-sqlite3: synchronous). */
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Delete a user and everything that would block the delete, inside `tx`:
 * their projects (with the rows that cascade from them), their collaborator
 * rows, the share links they created elsewhere (collaborators who joined
 * through one keep their access), and their name on other projects' history.
 * Returns the deleted project ids; their directories are the caller's to
 * remove once the transaction has committed.
 */
export function deleteUserRows(tx: Tx, userId: string): string[] {
  const projectIds = tx
    .select({ id: schema.projects.id })
    .from(schema.projects)
    .where(eq(schema.projects.ownerId, userId))
    .all()
    .map((p) => p.id);

  // collaborators.added_via_share_link does not cascade: unlink first.
  const doomedLinks = tx
    .select({ id: schema.shareLinks.id })
    .from(schema.shareLinks)
    .where(
      projectIds.length > 0
        ? or(eq(schema.shareLinks.createdBy, userId), inArray(schema.shareLinks.projectId, projectIds))
        : eq(schema.shareLinks.createdBy, userId),
    )
    .all()
    .map((l) => l.id);
  if (doomedLinks.length > 0) {
    tx.update(schema.collaborators)
      .set({ addedViaShareLink: null })
      .where(inArray(schema.collaborators.addedViaShareLink, doomedLinks))
      .run();
  }

  if (projectIds.length > 0) {
    tx.delete(schema.projects).where(inArray(schema.projects.id, projectIds)).run();
  }
  tx.delete(schema.collaborators).where(eq(schema.collaborators.userId, userId)).run();
  tx.delete(schema.shareLinks).where(eq(schema.shareLinks.createdBy, userId)).run();
  tx.update(schema.editHistory)
    .set({ userId: null })
    .where(eq(schema.editHistory.userId, userId))
    .run();
  tx.delete(schema.users).where(eq(schema.users.id, userId)).run();
  return projectIds;
}

/** Remove project directories; a failure is logged, never thrown. */
export function removeProjectDirs(projectIds: string[]): void {
  for (const id of projectIds) {
    try {
      deleteProjectDir(id);
    } catch (err) {
      console.error(`Could not remove the directory of deleted project ${id}`, err);
    }
  }
}

/**
 * Delete a user and all their data in one transaction (see deleteUserRows),
 * then remove their project directories from disk.
 */
export async function deleteUserCascade(userId: string): Promise<void> {
  const projectIds = db.transaction((tx) => deleteUserRows(tx, userId));
  removeProjectDirs(projectIds);
}
