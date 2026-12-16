import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Hono, type Context, type MiddlewareHandler } from "hono";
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
import { injectMeta, metaForPath, type PageMeta } from "./lib/html-meta.js";
import { allowedOrigin } from "./middleware/same-origin.js";

const app = new Hono();

// Docker's HEALTHCHECK hits /api/health every 30s; keep it out of the log.
const requestLogger = logger();
app.use("*", (c, next) =>
  c.req.path === "/api/health" ? next() : requestLogger(c, next)
);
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

/**
 * Serves the SPA's index.html with the page's title and description for the
 * public gallery paths (see metaForPath). index.html is read from
 * `indexHtmlPath` on first use and cached. Passes the request on (to the
 * static files and the SPA fallback) when the path has no metadata, e.g. a
 * hidden or unknown template, when the metadata lookup fails (logged), or
 * when index.html cannot be read.
 */
export function pageMetaHandler(indexHtmlPath: string): MiddlewareHandler {
  let indexHtml: string | null = null;
  return async (c, next) => {
    let meta: PageMeta | null;
    try {
      meta = await metaForPath(c.req.path);
    } catch (err) {
      console.error("Page metadata lookup failed:", err);
      return next();
    }
    if (!meta) return next();
    if (indexHtml === null) {
      try {
        indexHtml = await readFile(indexHtmlPath, "utf-8");
      } catch {
        return next();
      }
    }
    // index.html must be revalidated on every visit: it names the hashed assets.
    c.header("Cache-Control", "no-cache");
    return c.html(injectMeta(indexHtml, meta));
  };
}

// Deferred so WebSocket routes can be registered first in index.ts.
// The SPA fallback (app.get("*")) would catch /ws/* upgrade requests
// if registered before the WebSocket handler.
export function setupStaticServing(webDist = "../web/dist") {
  if (process.env.NODE_ENV === "production") {
    // Gallery pages get their own title and description, ahead of the
    // static files (which would serve index.html for "/" unchanged).
    const pageMeta = pageMetaHandler(join(webDist, "index.html"));
    app.get("/", pageMeta);
    app.get("/templates", pageMeta);
    app.get("/templates/*", pageMeta);
    // Files under /assets/ are content-hashed by Vite, so they never change.
    app.use("/assets/*", async (c, next) => {
      await next();
      if (c.res.status === 200 || c.res.status === 304) {
        c.header("Cache-Control", "public, max-age=31536000, immutable");
        // The body depends on Accept-Encoding (br/gz sibling or raw), so
        // shared caches must key on it even when the raw file was served.
        const vary = c.res.headers.get("Vary") ?? "";
        if (!/(^|,)\s*(accept-encoding|\*)\s*(,|$)/i.test(vary)) {
          c.header("Vary", "Accept-Encoding", { append: true });
        }
      } else if (c.res.status === 404) {
        c.header("Cache-Control", "no-store");
      }
    });
    // index.html (served for "/" by the directory lookup, and as the SPA
    // fallback) is revalidated on every visit.
    const onFound = (path: string, c: Context) => {
      if (/(^|[\\/])index\.html(\.br|\.gz)?$/.test(path)) {
        c.header("Cache-Control", "no-cache");
      }
    };
    app.use("/*", serveStatic({ root: webDist, precompressed: true, onFound }));
    // A missing hashed asset must be a real 404, not the SPA's index.html.
    app.get("/assets", (c) => c.notFound());
    app.get("/assets/*", (c) => c.notFound());
    // SPA fallback: serve index.html for non-API/WS routes
    app.get(
      "*",
      serveStatic({
        root: webDist,
        path: "index.html",
        precompressed: true,
        onFound,
      })
    );
  }
}

export default app;
