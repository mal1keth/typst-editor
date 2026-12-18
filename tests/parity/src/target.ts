import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type Target = "node" | "rust";

function resolveTarget(value: string | undefined): Target {
  const v = value ?? "node";
  if (v === "node" || v === "rust") return v;
  throw new Error(`PARITY_TARGET must be "node" or "rust", got "${v}"`);
}

export const TARGET: Target = resolveTarget(process.env.PARITY_TARGET);

/** Absolute path of the repository root (two levels above tests/parity). */
export const REPO_ROOT: string = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
