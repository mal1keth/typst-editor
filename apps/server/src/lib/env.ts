/** A non-negative integer from env var `name`, else `fallback` (unset, empty, or invalid). */
export function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw || !/^\d+$/.test(raw.trim())) return fallback;
  return Number(raw.trim());
}

/** env var `name` without trailing slashes, else `fallback` (unset or empty). */
export function envUrl(name: string, fallback: string): string {
  const raw = process.env[name];
  if (!raw) return fallback;
  return raw.replace(/\/+$/, "");
}
