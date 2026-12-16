import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";

const AUTH_COOKIE = "token";
const DAY_SECONDS = 24 * 60 * 60;

/** Set the session cookie: 30 days for guests (renewed while active), else 7. */
export function setAuthCookie(c: Context, jwt: string, opts: { guest?: boolean } = {}): void {
  setCookie(c, AUTH_COOKIE, jwt, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "Lax",
    maxAge: (opts.guest ? 30 : 7) * DAY_SECONDS,
    path: "/",
  });
}

export function readAuthCookie(c: Context): string | undefined {
  return getCookie(c, AUTH_COOKIE);
}
