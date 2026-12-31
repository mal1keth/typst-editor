import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import wasm from "vite-plugin-wasm";
import topLevelAwait from "vite-plugin-top-level-await";
import path from "path";
import fs from "fs";
import zlib from "zlib";

// Write .br/.gz siblings of the big assets so the server can serve them precompressed.
const precompressAssets = {
  name: "precompress-assets",
  apply: "build" as const,
  closeBundle() {
    const dir = path.resolve(__dirname, "dist/assets");
    if (!fs.existsSync(dir)) return;
    let count = 0;
    let before = 0;
    let after = 0;
    for (const name of fs.readdirSync(dir)) {
      if (!/\.(wasm|js|css|svg|otf|ttf)$/.test(name)) continue;
      const file = path.join(dir, name);
      const buf = fs.readFileSync(file);
      if (buf.length <= 1024) continue;
      const br = zlib.brotliCompressSync(buf, {
        params: {
          // 11 takes a minute for the compiler and saves a first visit 0.9 of its 8.1 MB.
          [zlib.constants.BROTLI_PARAM_QUALITY]: name.endsWith(".wasm") ? 11 : 9,
          [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
        },
      });
      const gz = zlib.gzipSync(buf, { level: 9 });
      fs.writeFileSync(file + ".br", br);
      fs.writeFileSync(file + ".gz", gz);
      count++;
      before += buf.length;
      after += br.length;
    }
    console.log(`precompress-assets: ${count} files, ${before} -> ${after} bytes (br)`);
  },
};


// Where the dev server proxies /api, /pdf and /ws (override to run against another port).
const apiTarget = process.env.VITE_API_TARGET || "http://localhost:3000";

export default defineConfig({
  plugins: [react(), tailwindcss(), wasm(), topLevelAwait(), precompressAssets],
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
      "/pdf": apiTarget,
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
