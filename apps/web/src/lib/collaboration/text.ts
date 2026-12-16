import type * as Y from "yjs";

/**
 * A random id (32 hex digits). Not crypto.randomUUID, which is missing on
 * plain-http pages such as the dev server opened by its LAN address.
 */
export function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Edits `ytext`, whose text is `from`, into `to` with at most one delete and
 * one insert: the common prefix and suffix are kept. Neither boundary splits
 * a UTF-16 surrogate pair, which Yjs would encode as two broken characters.
 */
export function replaceText(ytext: Y.Text, from: string, to: string) {
  const max = Math.min(from.length, to.length);
  let start = 0;
  while (start < max && from.charCodeAt(start) === to.charCodeAt(start)) start++;
  if (start > 0 && isHighSurrogate(from.charCodeAt(start - 1))) start--;
  let end = 0;
  while (
    end < max - start &&
    from.charCodeAt(from.length - 1 - end) === to.charCodeAt(to.length - 1 - end)
  ) {
    end++;
  }
  if (end > 0 && isLowSurrogate(from.charCodeAt(from.length - end))) end--;

  const deleteLen = from.length - start - end;
  if (deleteLen > 0) ytext.delete(start, deleteLen);
  const insertText = to.slice(start, to.length - end);
  if (insertText.length > 0) ytext.insert(start, insertText);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}
