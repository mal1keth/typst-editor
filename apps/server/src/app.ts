import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { bodyLimit } from "hono/body-limit";
import { serveStatic } from "@hono/node-server/serve-static";
import auth from "./routes/auth.js";
import projects from "./routes/projects.js";
import share from "./routes/share.js";
import github from "./routes/github.js";
import templates from "./routes/templates.js";
import { InvalidPathError } from "./lib/storage.js";
import { allowedOrigin } from "./middleware/same-origin.js";

const app = new Hono();

app.use("*", logger());
app.use(
  "*",
  cors({
    origin: allowedOrigin(),
    credentials: true,
  })
);

// Ceiling on request bodies. File saves are JSON PUTs of text files, so this
// is generous for normal use while stopping memory-exhaustion uploads.
export const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024;

app.use(
  "/api/*",
  bodyLimit({
    maxSize: MAX_REQUEST_BODY_BYTES,
    onError: (c) => c.json({ error: "Request body too large" }, 413),
  })
);

app.route("/api/auth", auth);
app.route("/api/projects", projects);
app.route("/api", share);
app.route("/api/github", github);
app.route("/api/templates", templates);

app.get("/api/health", (c) => c.json({ ok: true }));

// Sub-apps mounted with app.route() have no onError of their own, so errors
// thrown in their handlers reach this handler too.
app.onError((err, c) => {
  if (err instanceof InvalidPathError) {
    return c.json({ error: "Invalid path" }, 400);
  }
  // A streamed body that crosses MAX_REQUEST_BODY_BYTES errors inside the
  // handler's body read. bodyLimit turns that into a 413 afterwards; answer
  // the same here so it is not logged as an unexpected server error.
  if (err.name === "BodyLimitError") {
    return c.json({ error: "Request body too large" }, 413);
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
