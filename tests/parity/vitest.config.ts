import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // The web client (apps/web/src, loaded by src/web-client.ts) imports with the web app's `@/` alias.
    alias: { "@": fileURLToPath(new URL("../../apps/web/src", import.meta.url)) },
  },
  test: {
    setupFiles: ["./src/setup.ts"],
    include: ["test/**/*.test.ts"],
    pool: "forks",
    maxWorkers: Number(process.env.PARITY_MAX_WORKERS ?? 3),
    testTimeout: 30000,
    hookTimeout: 60000,
  },
});
