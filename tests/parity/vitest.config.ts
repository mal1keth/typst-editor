import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./src/setup.ts"],
    include: ["test/**/*.test.ts"],
    pool: "forks",
    maxWorkers: Number(process.env.PARITY_MAX_WORKERS ?? 3),
    testTimeout: 30000,
    hookTimeout: 60000,
  },
});
