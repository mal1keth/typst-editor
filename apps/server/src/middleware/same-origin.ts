import { createMiddleware } from "hono/factory";

/** The web app's origin: the only cross-origin caller CORS lets through. */
export function allowedOrigin(): string {
  return process.env.CORS_ORIGIN || "http://localhost:5173";
}

function hostOf(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null; // e.g. "null" from a sandboxed frame
  }
}

/**
 * Refuse cross-site requests to routes that set or clear the session cookie
 * (creating a guest, signing in, signing out). Without this, a form on another
 * site could post to them: the browser withholds the SameSite=Lax cookie but
 * still applies the response's Set-Cookie, replacing the visitor's session
 * with a new guest or deleting it.
 *
 * - Sec-Fetch-Site present: only "same-origin" passes.
 * - Else Origin present: it must be the app's origin or match the Host header.
 * - Neither header (a non-browser client): allowed.
 *
 * Mount before anything with side effects, including rate-limit charges.
 */
export const requireSameOrigin = createMiddleware(async (c, next) => {
  const site = c.req.header("sec-fetch-site");
  const origin = c.req.header("origin");

  let allowed = true;
  if (site !== undefined) {
    allowed = site === "same-origin";
  } else if (origin !== undefined) {
    const host = c.req.header("host");
    allowed = origin === allowedOrigin() || (!!host && hostOf(origin) === host);
  }

  if (!allowed) return c.json({ error: "Cross-site request refused" }, 403);
  await next();
});
