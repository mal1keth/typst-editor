import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // test/ws-reconnect.test.ts loads the web client
      // (apps/web/src/lib/collaboration/yjs-setup.ts), which imports with the
      // web app's `@/` alias (apps/web/vite.config.ts).
      "@": fileURLToPath(new URL("../web/src", import.meta.url)),
    },
  },
  test: {
    include: ["test/**/*.test.ts"],
    // Each test file gets a fresh temp DATA_DIR (and therefore a fresh DB)
    // before any server module is imported. See test/setup.ts.
    setupFiles: ["test/setup.ts"],
    isolate: true,
    testTimeout: 15000,
  },
});
