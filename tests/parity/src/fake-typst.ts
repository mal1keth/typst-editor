import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectDir } from "./db.js";
import type { TestServer } from "./server.js";
import { realpathOr } from "./util.js";

export type FakeTypstBehaviour =
  | { kind: "png"; bytes?: number }
  | { kind: "fail"; stderr?: string }
  | { kind: "hang" }
  | { kind: "oversize"; bytes: number };

// A 1x1 PNG.
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

export function writeFakeTypst(
  dir: string,
  behaviour: FakeTypstBehaviour,
  opts: { argvLog?: string } = {},
): string {
  const config = JSON.stringify({
    behaviour,
    argvLog: opts.argvLog ?? null,
    png: PNG_BASE64,
  });
  const script = `#!${process.execPath}
const fs = require("node:fs");
const cfg = ${config};
const b = cfg.behaviour;
if (cfg.argvLog) {
  const keys = ["TYPST_PACKAGE_PATH", "TYPST_PACKAGE_CACHE_PATH", "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "all_proxy", "no_proxy"];
  const env = {};
  for (const k of keys) env[k] = process.env[k] === undefined ? null : process.env[k];
  let packagePathEntries = null;
  const pp = process.env.TYPST_PACKAGE_PATH;
  if (pp && fs.existsSync(pp)) {
    try { packagePathEntries = fs.readdirSync(pp); } catch { packagePathEntries = null; }
  }
  fs.appendFileSync(
    cfg.argvLog,
    JSON.stringify({ pid: process.pid, cwd: process.cwd(), args: process.argv.slice(2), env, packagePathEntries }) + "\\n",
  );
}
const out = process.argv[process.argv.length - 1];
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
if (b.kind === "png") {
  let buf = Buffer.from(cfg.png, "base64");
  if (b.bytes !== undefined && b.bytes > buf.length) {
    buf = Buffer.concat([buf, Buffer.alloc(b.bytes - buf.length)]);
  }
  fs.writeFileSync(out, buf);
  process.exit(0);
} else if (b.kind === "fail") {
  process.stderr.write((b.stderr ?? "error: parity fake failure") + "\\n", () => process.exit(1));
} else if (b.kind === "hang") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
} else if (b.kind === "oversize") {
  const buf = Buffer.alloc(b.bytes);
  SIG.copy(buf, 0, 0, Math.min(SIG.length, b.bytes));
  fs.writeFileSync(out, buf);
  process.exit(0);
}
`;
  const path = join(dir, "typst");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  return path;
}

/** One run of the fake, as it logs it to `argvLog`. */
export interface FakeTypstCall {
  pid: number;
  cwd: string;
  args: string[];
  env: Record<string, string | null>;
  packagePathEntries: string[] | null;
}

export function readCalls(log: string): FakeTypstCall[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as FakeTypstCall);
}

/** The runs that rendered this project's thumbnail. */
export function callsFor(server: TestServer, log: string, projectId: string): FakeTypstCall[] {
  const dir = realpathSync(projectDir(server, projectId));
  return readCalls(log).filter((c) => c.args.length >= 14 && realpathOr(c.args[2] ?? "") === dir);
}
