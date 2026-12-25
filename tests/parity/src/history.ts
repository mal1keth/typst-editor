import type { Db } from "./db.js";
import { until } from "./ws.js";

/** A unified diff as the server stores it. */
export function patch(path: string, hunks: string): string {
  return `Index: ${path}\n${"=".repeat(67)}\n--- ${path}\t\n+++ ${path}\t\n${hunks}`;
}

/** History may be written after the response: waits until the project has `n` entries. */
export function waitForHistory(db: Db, projectId: string, n: number): Promise<void> {
  const count = db.prepare("SELECT COUNT(*) AS n FROM edit_history WHERE project_id = ?");
  return until(() => (count.get(projectId) as { n: number }).n >= n, `${n} history entries for ${projectId}`, 2000);
}

/** The diffs of a project's history entries that came from `source`. */
export function historyDiffs(db: Db, projectId: string, source: string): string[] {
  const sql =
    "SELECT f.unified_diff FROM edit_history h JOIN edit_history_files f ON f.history_id = h.id WHERE h.project_id = ? AND h.source = ?";
  return db.prepare(sql).pluck().all(projectId, source) as string[];
}
