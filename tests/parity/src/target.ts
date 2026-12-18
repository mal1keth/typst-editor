import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The Rust server is the only target. "node" stays in the type so the test files' old
// `TARGET === "node"` branches still type-check (they are dead code, cleaned up later).
export type Target = "node" | "rust";

export const NODE_RETIRED = 'PARITY_TARGET=node: the Node server was retired (cut-over step 7); the Rust server is the only target';

export function resolveTarget(value: string | undefined): Target {
  const v = value ?? "rust";
  if (v === "rust") return v;
  if (v === "node") throw new Error(NODE_RETIRED);
  throw new Error(`PARITY_TARGET must be "rust", got "${v}"`);
}

export const TARGET: Target = resolveTarget(process.env.PARITY_TARGET);

/** Absolute path of the repository root (two levels above tests/parity). */
export const REPO_ROOT: string = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
