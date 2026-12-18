import path from "node:path";
import { defineConfig } from "vitest/config";
import wasm from "vite-plugin-wasm";

export default defineConfig({
  plugins: [wasm()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "typst-syntax-wasm": path.resolve(
        __dirname,
        "node_modules/codemirror-lang-typst/wasm/typst_syntax.js",
      ),
    },
  },
  test: {
    environment: "node",
    // SWARM-PATCH(B4): component tests are .test.tsx and were not picked up
    include: ["src/**/*.test.{ts,tsx}"],
    server: { deps: { inline: ["codemirror-lang-typst"] } },
  },
});
