import { serve } from "@hono/node-server";
import app, { setupStaticServing } from "./app.js";
import { initDb } from "./db/init.js";
import { seedTemplates } from "./lib/templates.js";
import { startCleanupJob } from "./lib/cleanup.js";
import { startThumbnails } from "./lib/thumbnails.js";
import { createYjsWebSocket } from "./ws/yjs-route.js";

// Create tables if they don't exist
initDb();

// Create template projects from templates/ that are not in the DB yet.
// A failure only logs: the editor must start without templates.
try {
  const seeded = await seedTemplates();
  console.log(
    `Templates: ${seeded.created.length} created, ${seeded.skipped.length} already present, ${seeded.invalid.length} invalid`
  );
} catch (err) {
  console.error("Templates: seeding failed", err);
}

// Register every template for re-rendering on edit and render missing
// thumbnails, in the background: this must never delay or break start-up.
startThumbnails().catch((err) => console.error("Thumbnails: start-up failed", err));

// Remove guests idle for 30 days, with their projects: first run in 5 minutes, then daily.
startCleanupJob();

// WebSocket setup: authorized Yjs route with an incoming message size cap
const { injectWebSocket } = createYjsWebSocket(app);

// Register SPA static serving AFTER WebSocket routes so /ws/ paths aren't caught by the catch-all
setupStaticServing(process.env.WEB_DIST || "../web/dist");

const port = parseInt(process.env.PORT || "3000");

console.log(`Server starting on port ${port}`);

const server = serve({
  fetch: app.fetch,
  port,
  hostname: "0.0.0.0",
});

injectWebSocket(server);

console.log(`Server running at http://localhost:${port}`);
