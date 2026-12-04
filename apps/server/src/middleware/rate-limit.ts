import { isIPv6 } from "node:net";
import type { Context, MiddlewareHandler } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";

// --- Limits -----------------------------------------------------------------

export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_IP_LIMIT = 10;
export const LOGIN_EMAIL_LIMIT = 10;
export const REGISTER_WINDOW_MS = 60 * 60 * 1000;
export const REGISTER_IP_LIMIT = 10;
export const SET_PASSWORD_WINDOW_MS = 15 * 60 * 1000;
export const SET_PASSWORD_IP_LIMIT = 10;
export const GUEST_CREATE_WINDOW_MS = 60 * 60 * 1000;
export const GUEST_CREATE_IP_LIMIT = 10;

/** Upper bound on tracked keys, so the store cannot grow without bound. */
export const RATE_LIMIT_MAX_KEYS = 10_000;
const SWEEP_INTERVAL_MS = 60 * 1000;

// --- Store ------------------------------------------------------------------

export interface RateLimitCheck {
  key: string;
  limit: number;
  windowMs: number;
}

export type RateLimitResult = { ok: true } | { ok: false; retryAfterSec: number };

interface Entry {
  count: number;
  resetAt: number;
}

/**
 * In-memory fixed-window counters. A request is checked against several
 * keys at once (e.g. IP and email); it is rejected if any key is at its
 * limit, and only charged against the keys when all of them allow it.
 */
export class FixedWindowStore {
  private entries = new Map<string, Entry>();
  private readonly now: () => number;
  private readonly maxKeys: number;
  private readonly sweepIntervalMs: number;
  private nextSweepAt = 0;

  constructor(
    opts: { now?: () => number; maxKeys?: number; sweepIntervalMs?: number } = {}
  ) {
    this.now = opts.now ?? (() => Date.now());
    this.maxKeys = opts.maxKeys ?? RATE_LIMIT_MAX_KEYS;
    this.sweepIntervalMs = opts.sweepIntervalMs ?? SWEEP_INTERVAL_MS;
  }

  get size(): number {
    return this.entries.size;
  }

  reset(): void {
    this.entries.clear();
    this.nextSweepAt = 0;
  }

  hit(checks: RateLimitCheck[]): RateLimitResult {
    const now = this.now();
    if (now >= this.nextSweepAt) this.sweep(now);

    let retryAfterMs = 0;
    for (const { key, limit } of checks) {
      const entry = this.live(key, now);
      if (entry && entry.count >= limit) {
        retryAfterMs = Math.max(retryAfterMs, entry.resetAt - now);
      }
    }
    if (retryAfterMs > 0) {
      return { ok: false, retryAfterSec: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
    }

    for (const { key, windowMs } of checks) {
      const entry = this.live(key, now);
      if (entry) {
        entry.count++;
      } else {
        this.makeRoom(now);
        this.entries.set(key, { count: 1, resetAt: now + windowMs });
      }
    }
    return { ok: true };
  }

  private live(key: string, now: number): Entry | undefined {
    const entry = this.entries.get(key);
    if (entry && entry.resetAt <= now) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  private sweep(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.resetAt <= now) this.entries.delete(key);
    }
    this.nextSweepAt = now + this.sweepIntervalMs;
  }

  private makeRoom(now: number): void {
    if (this.entries.size < this.maxKeys) return;
    this.sweep(now);
    // Still full: evict the oldest windows (Map preserves insertion order,
    // and entries are re-inserted when their window restarts).
    for (const key of this.entries.keys()) {
      if (this.entries.size < this.maxKeys) break;
      this.entries.delete(key);
    }
  }
}

const store = new FixedWindowStore();

/** Clear all counters. For tests. */
export function resetRateLimits(): void {
  store.reset();
}

// --- Keys -------------------------------------------------------------------

/** The eight 16-bit groups of a valid IPv6 address (zone already removed). */
function ipv6Groups(ip: string): number[] {
  // A trailing dotted IPv4 part ("::ffff:1.2.3.4") is the last two groups.
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  let hex = ip;
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    hex = `${ip.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = hex.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? [] : Array<string>(8 - left.length - right.length).fill("0");
  return [...left, ...zeros, ...right].map((group) => parseInt(group, 16));
}

/**
 * The rate-limit bucket for a client address. An IPv6 client usually holds a
 * whole /64, so IPv6 addresses are keyed by that prefix ("2001:db8:1:2::/64").
 * IPv4, IPv4-mapped IPv6 ("::ffff:1.2.3.4") and anything that is not an IP
 * address are returned unchanged.
 */
export function ipBucket(ip: string): string {
  const address = ip.split("%")[0];
  if (!isIPv6(address)) return ip;
  const groups = ipv6Groups(address);
  const mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (mapped) return ip;
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(":")}::/64`;
}

/**
 * Client IP, used as the rate-limit bucket key (see ipBucket).
 *
 * Railway's docs list X-Real-IP as the header its edge sets to identify the
 * client's remote IP, and do not document X-Forwarded-For at all. If we only
 * looked at X-Forwarded-For, every request would fall back to the proxy's
 * socket address and all users would share one bucket. So prefer X-Real-IP
 * (ignored when blank). The X-Forwarded-For branch is kept for other proxies:
 * they append the real client address, so the right-most entry is the one we
 * can trust (anything to its left is client-supplied). Without either header,
 * use the socket address; under app.request() in tests there is no socket, so
 * fall back to a shared "unknown" bucket.
 */
export function clientIp(c: Context): string {
  const realIp = c.req.header("x-real-ip")?.trim();
  if (realIp) return ipBucket(realIp);
  const xff = c.req.header("x-forwarded-for");
  if (xff) {
    const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length) return ipBucket(parts[parts.length - 1]);
  }
  try {
    const address = getConnInfo(c).remote.address;
    if (address) return ipBucket(address);
  } catch {
    // No Node socket bound to this request.
  }
  return "unknown";
}

/**
 * Normalised email from a JSON body, or null. Uses c.req.json(), which
 * caches the body text, so the route handler can still read it.
 */
async function bodyEmail(c: Context): Promise<string | null> {
  try {
    const body = (await c.req.json()) as { email?: unknown } | null;
    if (body && typeof body.email === "string") {
      const email = body.email.trim().toLowerCase();
      return email || null;
    }
  } catch {
    // Malformed or empty body: the handler reports that itself.
  }
  return null;
}

// --- Guest creation ----------------------------------------------------------

const GUEST_CREATE_LIMIT_ERROR =
  "Too many new documents from your network. Try again later or sign in.";

/**
 * Charge one new guest account against the caller's IP. Shared by every
 * route that creates guests (template copy, "start with a blank document"),
 * so they draw on one bucket.
 */
export function hitGuestCreateLimit(c: Context): RateLimitResult {
  return store.hit([
    {
      key: `guest-create-ip:${clientIp(c)}`,
      limit: GUEST_CREATE_IP_LIMIT,
      windowMs: GUEST_CREATE_WINDOW_MS,
    },
  ]);
}

/** The 429 answer for a request refused by hitGuestCreateLimit. */
export function guestCreateLimitResponse(c: Context, retryAfterSec: number): Response {
  c.header("Retry-After", String(retryAfterSec));
  return c.json({ error: GUEST_CREATE_LIMIT_ERROR }, 429);
}

// --- Middleware ---------------------------------------------------------------

interface Rule {
  name: string;
  limit: number;
  windowMs: number;
  /** Bucket key for this request, or null to skip this rule. */
  key: (c: Context) => string | null | Promise<string | null>;
}

function rateLimit(rules: Rule[]): MiddlewareHandler {
  return async (c, next) => {
    const checks: RateLimitCheck[] = [];
    for (const rule of rules) {
      const key = await rule.key(c);
      if (key !== null) {
        checks.push({ key: `${rule.name}:${key}`, limit: rule.limit, windowMs: rule.windowMs });
      }
    }
    const result = store.hit(checks);
    if (!result.ok) {
      c.header("Retry-After", String(result.retryAfterSec));
      return c.json({ error: "Too many requests. Please try again later." }, 429);
    }
    await next();
  };
}

export const loginRateLimit = rateLimit([
  { name: "login-ip", limit: LOGIN_IP_LIMIT, windowMs: LOGIN_WINDOW_MS, key: clientIp },
  { name: "login-email", limit: LOGIN_EMAIL_LIMIT, windowMs: LOGIN_WINDOW_MS, key: bodyEmail },
]);

export const registerRateLimit = rateLimit([
  { name: "register-ip", limit: REGISTER_IP_LIMIT, windowMs: REGISTER_WINDOW_MS, key: clientIp },
]);

export const setPasswordRateLimit = rateLimit([
  {
    name: "set-password-ip",
    limit: SET_PASSWORD_IP_LIMIT,
    windowMs: SET_PASSWORD_WINDOW_MS,
    key: clientIp,
  },
]);
