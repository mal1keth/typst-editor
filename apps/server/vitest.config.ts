import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Each test file gets a fresh temp DATA_DIR (and therefore a fresh DB)
    // before any server module is imported. See test/setup.ts.
    setupFiles: ["test/setup.ts"],
    isolate: true,
    testTimeout: 15000,
  },
});
