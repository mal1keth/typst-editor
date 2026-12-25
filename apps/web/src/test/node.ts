// apps/web has no @types/node: the Node built-ins the tests use, typed here by hand.
// @ts-expect-error no type declarations
import * as fs from "node:fs";
// @ts-expect-error no type declarations
import { createRequire as nodeCreateRequire } from "node:module";
// @ts-expect-error no type declarations
import { spawn as nodeSpawn } from "node:child_process";
// @ts-expect-error no type declarations
import { tmpdir as nodeTmpdir } from "node:os";

declare const process: { env: Record<string, string | undefined> };

interface Output {
  on(event: "data", cb: (chunk: string) => void): void;
  setEncoding(encoding: "utf8"): void;
}
interface Child {
  stdin: { end(data: string): void; on(event: "error", cb: () => void): void };
  stdout: Output;
  stderr: Output;
  on(event: "close", cb: (code: number | null) => void): void;
  on(event: "error", cb: (err: Error) => void): void;
}

export const env = process.env;
export const createRequire = nodeCreateRequire as (url: string) => { resolve(id: string): string };
export const mkdtempSync = fs.mkdtempSync as (prefix: string) => string;
export const readBytes = (file: URL | string): Uint8Array => new Uint8Array(fs.readFileSync(file));
export const readText = (file: URL | string): string => fs.readFileSync(file, "utf8");
export const tmpdir = nodeTmpdir as () => string;
export const writeFileSync = fs.writeFileSync as (file: string, data: string) => void;

/** The Typst CLI: TYPST_BIN, or `typst` on PATH. The tests that need it fail without it; they never skip. */
export function findTypst(): string {
  const found = env.TYPST_BIN || (env.PATH ?? "").split(":").map((dir) => `${dir}/typst`).find((f) => fs.existsSync(f));
  if (!found) throw new Error("The Typst CLI was not found: set TYPST_BIN to the typst binary or put `typst` on PATH");
  if (!fs.existsSync(found)) throw new Error(`TYPST_BIN is set to ${found}, but no file exists there`);
  return found;
}

/** Runs the Typst CLI with `input` on stdin. */
export function typst(args: string[], input = ""): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = nodeSpawn(findTypst(), args, { stdio: ["pipe", "pipe", "pipe"] }) as Child;
    const out = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"] as const) {
      child[name].setEncoding("utf8");
      child[name].on("data", (chunk) => (out[name] += chunk));
    }
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, ...out }));
    child.stdin.on("error", () => {}); // typst may exit before reading stdin (EPIPE)
    child.stdin.end(input);
  });
}
