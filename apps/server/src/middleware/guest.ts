import { createMiddleware } from "hono/factory";

/** Reject guests from a route. Mount after requireAuth. */
export const forbidGuest = createMiddleware(async (c, next) => {
  if (c.get("user").isGuest) {
    return c.json({ error: "Sign in to use this feature", code: "guest_forbidden" }, 403);
  }
  await next();
});
