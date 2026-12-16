import { normalizeLineEndings } from "./lineEndings";

/** Raw offset to normalised offset (an offset between "\r" and "\n" counts as before the "\r"). */
function toNormalized(raw: string, offset: number): number {
  let norm = 0;
  let r = 0;
  while (r < offset) {
    if (raw[r] === "\r" && raw[r + 1] === "\n") {
      if (r + 1 >= offset) break; // between \r and \n
      r += 2;
    } else {
      r++;
    }
    norm++;
  }
  return norm;
}

/** Normalised offset to raw offset (start of the nth normalised character). */
function toRaw(raw: string, norm: number): number {
  let r = 0;
  let m = 0;
  while (m < norm && r < raw.length) {
    r += raw[r] === "\r" && raw[r + 1] === "\n" ? 2 : 1;
    m++;
  }
  return r;
}

/**
 * Maps a cursor offset in `fromText` to the corresponding offset in `toText`
 * (D-031: prefix P and suffix S are computed independently and may overlap;
 * a position at or after len(from) - S shifts by the length delta, else one at or before P
 * stays, else it maps to P). Pure and O(n).
 */
export function mapOffset(fromText: string, toText: string, offset: number): number {
  const o = Number.isFinite(offset) ? Math.min(Math.max(Math.trunc(offset), 0), fromText.length) : 0;
  const from = normalizeLineEndings(fromText);
  const to = normalizeLineEndings(toText);
  const pos = toNormalized(fromText, o);

  const max = Math.min(from.length, to.length);
  let p = 0;
  while (p < max && from.charCodeAt(p) === to.charCodeAt(p)) p++;
  let s = 0;
  while (
    s < max &&
    from.charCodeAt(from.length - 1 - s) === to.charCodeAt(to.length - 1 - s)
  ) {
    s++;
  }

  // Never put a boundary between a high and a low surrogate in either text.
  const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
  const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
  if (p > 0 && isHigh(from.charCodeAt(p - 1))) p--;
  if (s > 0 && isLow(from.charCodeAt(from.length - s))) s--;
  if (s > 0 && isLow(to.charCodeAt(to.length - s))) s--;

  let mapped: number;
  if (pos >= from.length - s) mapped = pos + (to.length - from.length);
  else if (pos <= p) mapped = pos;
  else mapped = p;
  mapped = Math.min(Math.max(mapped, 0), to.length);
  if (mapped > 0 && mapped < to.length && isHigh(to.charCodeAt(mapped - 1)) && isLow(to.charCodeAt(mapped))) mapped--;
  return toRaw(toText, mapped);
}
