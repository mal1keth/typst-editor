import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { serveStatic } from "@hono/node-server/serve-static";
import auth from "./routes/auth.js";
import projects from "./routes/projects.js";
import share from "./routes/share.js";
import github from "./routes/github.js";
import { InvalidPathError } from "./lib/storage.js";

const app = new Hono();

app.use("*", logger());
app.use(
  "*",
  cors({
    origin: process.env.CORS_ORIGIN || "http://localhost:5173",
    credentials: true,
  })
);

app.route("/api/auth", auth);
app.route("/api/projects", projects);
app.route("/api", share);
app.route("/api/github", github);

app.get("/api/health", (c) => c.json({ ok: true }));

// Sub-apps mounted with app.route() have no onError of their own, so errors
// thrown in their handlers reach this handler too.
app.onError((err, c) => {
  if (err instanceof InvalidPathError) {
    return c.json({ error: "Invalid path" }, 400);
  }
  // Everything else: same as Hono's default error handler.
  if ("getResponse" in err && typeof err.getResponse === "function") {
    const res = err.getResponse() as Response;
    return c.newResponse(res.body, res);
  }
  console.error(err);
  return c.text("Internal Server Error", 500);
});

// Deferred so WebSocket routes can be registered first in index.ts.
// The SPA fallback (app.get("*")) would catch /ws/* upgrade requests
// if registered before the WebSocket handler.
export function setupStaticServing() {
  if (process.env.NODE_ENV === "production") {
    app.use("/*", serveStatic({ root: "../web/dist" }));
    // SPA fallback: serve index.html for non-API/WS routes
    app.get("*", serveStatic({ root: "../web/dist", path: "index.html" }));
  }
}

export default app;
