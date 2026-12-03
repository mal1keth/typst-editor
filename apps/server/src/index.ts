import { serve } from "@hono/node-server";
import app, { setupStaticServing } from "./app.js";
import { initDb } from "./db/init.js";
import { createYjsWebSocket } from "./ws/yjs-route.js";

// Create tables if they don't exist
initDb();

// WebSocket setup: authorized Yjs route with an incoming message size cap
const { injectWebSocket } = createYjsWebSocket(app);

// Register SPA static serving AFTER WebSocket routes so /ws/ paths aren't caught by the catch-all
setupStaticServing();

const port = parseInt(process.env.PORT || "3000");

console.log(`Server starting on port ${port}`);

const server = serve({
  fetch: app.fetch,
  port,
  hostname: "0.0.0.0",
});

injectWebSocket(server);

console.log(`Server running at http://localhost:${port}`);
