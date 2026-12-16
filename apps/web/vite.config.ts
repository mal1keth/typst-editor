import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import wasm from "vite-plugin-wasm";
import topLevelAwait from "vite-plugin-top-level-await";
import path from "path";

// Where the dev server proxies /api and /ws (override to run against another port).
const apiTarget = process.env.VITE_API_TARGET || "http://localhost:3000";

export default defineConfig({
  plugins: [react(), tailwindcss(), wasm(), topLevelAwait()],
  worker: {
    format: "es",
    plugins: () => [wasm(), topLevelAwait()],
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "typst-syntax-wasm": path.resolve(
        __dirname,
        "node_modules/codemirror-lang-typst/wasm/typst_syntax.js",
      ),
    },
  },
  optimizeDeps: {
    exclude: ["codemirror-lang-typst"],
  },
  server: {
    port: 5173,
    host: true,
    proxy: {
      "/api": apiTarget,
      "/ws": {
        target: apiTarget.replace(/^http/, "ws"),
        ws: true,
        // Suppress EPIPE errors when backend WS drops (e.g. server restart)
        configure: (proxy) => {
          proxy.on("error", () => {});
        },
      },
    },
  },
});
