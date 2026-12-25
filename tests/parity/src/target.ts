import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Absolute path of the repository root (two levels above tests/parity). */
export const REPO_ROOT: string = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** Still read by outside-writes.test.ts, live-text.test.ts and web-client.ts, which another change is editing. */
export const TARGET = "rust" as "rust" | "node";
