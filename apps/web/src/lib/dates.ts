/**
 * Parse a timestamp from the server. SQLite's `datetime('now')` stores UTC as
 * "YYYY-MM-DD HH:MM:SS" with no zone, which `Date` would read as local time;
 * other rows hold ISO strings. Returns null for anything unparseable.
 */
export function parseServerDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const sqlite = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.exec(value);
  const date = new Date(sqlite ? `${sqlite[1]}T${sqlite[2]}Z` : value);
  return Number.isNaN(date.getTime()) ? null : date;
}

const dayFormat = new Intl.DateTimeFormat("en-IN", {
  day: "numeric",
  month: "short",
  year: "numeric",
});

/** "4 Dec 2026", in the reader's time zone; null if the value is unparseable. */
export function formatServerDate(value: string | null | undefined): string | null {
  const date = parseServerDate(value);
  return date ? dayFormat.format(date) : null;
}
