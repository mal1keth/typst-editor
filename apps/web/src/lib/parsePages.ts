/** The pages, from 0, that "1-3, 5" or "4-" names; all for an empty text, null when it makes no sense. */
export function parsePages(text: string, count: number): number[] | null {
  const pages = new Set<number>();
  for (const part of (text.trim() || "1-").split(",")) {
    const m = /^\s*(?:(\d+)|(\d+)?\s*-\s*(\d+)?)\s*$/.exec(part);
    if (!m || (!m[1] && !m[2] && !m[3])) return null;
    const from = Number(m[1] ?? m[2] ?? 1);
    const to = Number(m[1] ?? m[3] ?? count);
    if (from < 1 || to < from || to > count) return null;
    for (let page = from; page <= to; page++) pages.add(page - 1);
  }
  return [...pages].sort((a, b) => a - b);
}

export const pagesHelp = (count: number) => `Write pages between 1 and ${count}, for example 1-${count}.`;
