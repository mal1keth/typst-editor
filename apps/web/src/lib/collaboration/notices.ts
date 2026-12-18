/**
 * The collaboration notice store (D-201): things a tab's collaboration needs
 * to tell the user about even when no editor shows the file (edits that could
 * not be saved, a recovery file on the server, ...). Pure module state, no
 * DOM use; yjs-setup.ts posts, the UI reads through useSyncExternalStore.
 */

export type CollabNoticeKind =
  | "pending"
  | "saveFailed"
  | "restoredOver"
  | "coRestored"
  | "stopped"
  | "tooLarge"
  | "tooLargeToMerge"
  | "readOnly"
  | "recovery"
  | "httpStale";

export interface CollabNotice {
  /** Unique, increasing from 1. */
  id: number;
  kind: CollabNoticeKind;
  projectId: string;
  filePath: string;
  /** The token the collaboration was opened with; null for an account. */
  shareToken: string | null;
  /** The server's close reason for "stopped" | "tooLarge" | "saveFailed"; "" otherwise. */
  reason: string;
  /** The tab's text, offered for download because it could not be saved; else null. */
  text: string | null;
  /** Kind "recovery": the server's recovery file time (unix ms); else null. */
  recoveryAt: number | null;
  /** Set by markNoticeDownloaded. */
  downloaded: boolean;
}

let notices: readonly CollabNotice[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function replace(next: readonly CollabNotice[]): void {
  notices = next;
  for (const listener of [...listeners]) listener();
}

/** The same array object until the next change (useSyncExternalStore). */
export function getCollabNotices(): readonly CollabNotice[] {
  return notices;
}

export function subscribeCollabNotices(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function dismissCollabNotice(id: number): void {
  if (!notices.some((n) => n.id === id)) return;
  replace(notices.filter((n) => n.id !== id));
}

export function markNoticeDownloaded(id: number): void {
  if (!notices.some((n) => n.id === id)) return;
  replace(notices.map((n) => (n.id === id ? { ...n, downloaded: true } : n)));
}

export function clearCollabNotices(): void {
  if (notices.length === 0) return;
  replace([]);
}

/** Internal (yjs-setup.ts): adds a notice and returns it with its id. */
export function postNotice(n: Omit<CollabNotice, "id" | "downloaded">): CollabNotice {
  const notice: CollabNotice = { ...n, id: nextId++, downloaded: false };
  replace([...notices, notice]);
  return notice;
}

/** Internal (yjs-setup.ts): changes the reason or text of a notice. */
export function updateNotice(id: number, patch: Partial<Pick<CollabNotice, "reason" | "text">>): void {
  if (!notices.some((n) => n.id === id)) return;
  replace(notices.map((n) => (n.id === id ? { ...n, ...patch } : n)));
}

/** Internal (yjs-setup.ts): removes every notice `pred` matches. */
export function removeNotices(pred: (n: CollabNotice) => boolean): void {
  if (!notices.some(pred)) return;
  replace(notices.filter((n) => !pred(n)));
}

/** Internal (yjs-setup.ts): whether some notice holds text not yet downloaded. */
export function hasUnsavedNoticeText(): boolean {
  return notices.some((n) => n.text !== null && !n.downloaded);
}
