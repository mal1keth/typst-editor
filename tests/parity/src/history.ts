import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import type { Db } from "./db.js";
import { until } from "./ws.js";

/** A unified diff as the server makes it. */
export function patch(path: string, hunks: string): string {
  return `Index: ${path}\n${"=".repeat(67)}\n--- ${path}\t\n+++ ${path}\t\n${hunks}`;
}

/** How the history names a kept text. */
export const keptText = (text: string) => createHash("sha256").update(text).digest("hex");

/** History may be written after the response: waits until the project has `n` entries. */
export function waitForHistory(db: Db, projectId: string, n: number): Promise<void> {
  const count = db.prepare("SELECT COUNT(*) AS n FROM edit_history WHERE project_id = ?");
  return until(() => (count.get(projectId) as { n: number }).n >= n, `${n} history entries for ${projectId}`, 2000);
}

export interface HistoryRow {
  id: string;
  groupId: string;
  userId: string | null;
  source: string;
  summary: string | null;
  path: string;
  diffType: string;
  /** The texts before and after; null where there is no file, or the text is not kept. */
  before: string | null;
  after: string | null;
}

/** A project's history, one row per entry and file, oldest first. */
export function historyRows(db: Db, projectId: string): HistoryRow[] {
  const sql = `SELECT h.id, h.group_id AS groupId, h.user_id AS userId, h.source, h.summary, f.file_path AS path,
      f.diff_type AS diffType, b.data AS before, a.data AS after
    FROM edit_history h JOIN edit_history_files f ON f.history_id = h.id
    LEFT JOIN history_texts b ON b.id = f.before_id LEFT JOIN history_texts a ON a.id = f.after_id
    WHERE h.project_id = ? ORDER BY h.created_at, h.rowid`;
  const text = (data: Buffer | null) => data && inflateSync(data).toString();
  const rows = db.prepare(sql).all(projectId) as (Omit<HistoryRow, "before" | "after"> & Record<"before" | "after", Buffer | null>)[];
  return rows.map((r) => ({ ...r, before: text(r.before), after: text(r.after) }));
}
