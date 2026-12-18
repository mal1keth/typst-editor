import { getCollabNotices, postNotice, updateNotice } from "@/lib/collaboration/notices";

export interface HttpBase {
  text: string;
  at: number;
}

/** D-321: the disk hash when it is strictly newer than the base text, else the base text's hash, else undefined. */
export async function chooseBaseHash(
  base: HttpBase | undefined,
  disk: { hash: string; at: number } | null,
  hash: (text: string) => Promise<string>,
): Promise<string | undefined> {
  if (disk !== null && (base === undefined || disk.at > base.at)) return disk.hash;
  return base === undefined ? undefined : hash(base.text);
}

/** D-321: posts an "httpStale" notice for `filePath` holding `text`, or updates the text of the one this map already
 *  holds for it if that notice is still in the store; returns its id. */
export function noteStale(ids: Map<string, number>, projectId: string, filePath: string, text: string): number {
  const existing = ids.get(filePath);
  if (existing !== undefined && getCollabNotices().some((n) => n.id === existing)) {
    updateNotice(existing, { text });
    return existing;
  }
  const notice = postNotice({
    kind: "httpStale",
    projectId,
    filePath,
    shareToken: null,
    reason: "",
    text,
    recoveryAt: null,
  });
  ids.set(filePath, notice.id);
  return notice.id;
}
