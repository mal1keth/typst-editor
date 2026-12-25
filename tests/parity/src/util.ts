import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestServer } from "./server.js";

/** Absolute path of the repository root. */
export const REPO_ROOT: string = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let ips = 0;
/** A client address no other call in this file gets (sent as X-Real-IP), so per-IP limits do not mix tests. */
export function newIp(): string {
  ips += 1;
  return `198.18.${ips >> 8}.${ips & 255}`;
}

export function realpathOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** Every file under `dir`, at any depth. */
export function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)],
  );
}

/** The server process's resident memory. */
export function rssBytes(server: TestServer): number {
  const pid = execFileSync("lsof", ["-t", "-sTCP:LISTEN", `-iTCP:${server.port}`]).toString().trim().split("\n")[0];
  return Number(execFileSync("ps", ["-o", "rss=", "-p", pid]).toString().trim()) * 1024;
}

/** Prints a measurement, and appends it to the file PARITY_WS_REPORT names. */
export function report(line: string): void {
  console.log(line);
  const file = process.env.PARITY_WS_REPORT;
  if (file) appendFileSync(file, `${line}\n`);
}
