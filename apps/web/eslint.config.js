import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig(
  globalIgnores(["dist", "public", "**/*.tsbuildinfo"]),
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: { globals: globals.browser },
    plugins: { "react-hooks": reactHooks },
    // Only the two classic hooks rules; the plugin's React Compiler rules stay off.
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
    },
  },
  {
    // Build config runs in Node, not the browser.
    files: ["vite.config.ts", "test/**/*.mjs"],
    languageOptions: { globals: globals.node },
  },
  {
    // EditorLayout is being reworked (and touched by the Yjs reconnect fix), so
    // its one `catch (e: any)` is left alone for now. Drop this with that rework.
    files: ["src/components/Layout/EditorLayout.tsx"],
    rules: { "@typescript-eslint/no-explicit-any": "off" },
  },
);
