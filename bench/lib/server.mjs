// Web build, server lifecycle (temp DATA_DIR, captured log), user registration,
// and fresh projects populated from a fixture directory.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdtempSync, readdirSync, rmSync, cpSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { REPO_ROOT, freePort, log, sleep } from "./util.mjs";

// The Rust server's release build (the Node server was retired in cut-over step 7, D-229).
// Build it with `cargo build --release --manifest-path rust-server/Cargo.toml`; BENCH_SERVER_BIN overrides the path.
const SERVER_BIN = resolve(process.env.BENCH_SERVER_BIN ?? join(REPO_ROOT, "rust-server/target/release/typst-editor-server"));
const WEB_DIST = join(REPO_ROOT, "apps/web/dist");

/** `pnpm --filter @typst-editor/web build`; returns its wall time in ms. Throws on failure. */
export async function buildWeb() {
  const t0 = Date.now();
  await new Promise((res, rej) => {
    const child = spawn("pnpm", ["--filter", "@typst-editor/web", "build"], { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    const keep = (d) => { tail = (tail + d).slice(-4000); };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.on("error", rej);
    child.on("exit", (code) => (code === 0 ? res() : rej(new Error(`web build failed (exit ${code}):\n${tail}`))));
  });
  return Date.now() - t0;
}

export function webDistExists() {
  return existsSync(join(WEB_DIST, "index.html"));
}

const ANSI = /\x1b\[[0-9;]*m/g;
// Hono logger: "--> GET /api/projects/abc/files-all 200 12ms" (also "1s" for slow ones). The retired
// Node server printed these; the Rust server does not, so per-request server timings stay empty.
const HONO_LINE = /^-->\s+(\w+)\s+(\S+)\s+(\d{3})\s+([\d.]+)(ms|s)\b/;

/** Classify a request path into the server-share buckets used in the summary. */
export function classifyPath(method, path) {
  const p = path.split("?")[0];
  if (/^\/api\/projects\/[^/]+\/files-all$/.test(p)) return "files-all";
  if (method === "PUT" && /^\/api\/projects\/[^/]+\/files\//.test(p)) return "save";
  if (/^\/api\/projects\/[^/]+\/files\//.test(p)) return "file";
  if (/^\/api\/projects\/[^/]+$/.test(p) && method === "GET") return "project";
  if (p.startsWith("/ws/")) return "ws";
  if (p.startsWith("/api/auth")) return "auth";
  if (p.startsWith("/api/")) return "api-other";
  return "static";
}

export class BenchServer {
  constructor({ logFile, templates = [] }) {
    this.templates = templates;
    this.logFile = logFile;
    this.lines = []; // {at: epoch ms, text, req?}
    this.child = null;
    this.dataDir = null;
    this.templatesDir = null;
    this.port = null;
    this.baseURL = null;
    this.cookie = null;
    this.exited = null;
  }

  async start() {
    if (!existsSync(SERVER_BIN)) {
      throw new Error(`Rust server binary not found at ${SERVER_BIN}; build it with "cargo build --release --manifest-path rust-server/Cargo.toml" or set BENCH_SERVER_BIN`);
    }
    this.port = await freePort();
    this.baseURL = `http://localhost:${this.port}`;
    this.dataDir = mkdtempSync(join(tmpdir(), "tp-bench-data-"));
    this.templatesDir = mkdtempSync(join(tmpdir(), "tp-bench-templates-"));
    for (const slug of this.templates) cpSync(join(REPO_ROOT, "templates", slug), join(this.templatesDir, slug), { recursive: true });
    const env = {
      ...process.env,
      NODE_ENV: "production",
      PORT: String(this.port),
      DATA_DIR: this.dataDir,
      TEMPLATES_DIR: this.templatesDir,
      WEB_DIST,
      TYPST_FONT_DIR: join(WEB_DIST, "fonts/typst"),
      TYPST_BIN: "/usr/bin/false",
      JWT_SECRET: randomBytes(32).toString("hex"),
      BASE_URL: this.baseURL,
      CORS_ORIGIN: this.baseURL,
      NO_COLOR: "1",
      GITHUB_CLIENT_ID: "",
      GITHUB_CLIENT_SECRET: "",
      TEMPLATE_OWNER_GITHUB_LOGIN: "",
    };
    this.out = createWriteStream(this.logFile, { flags: "a" });
    this.child = spawn(SERVER_BIN, [], {
      cwd: REPO_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.exited = new Promise((res) => this.child.on("exit", (code, signal) => res({ code, signal })));
    const onData = (stream) => {
      let buf = "";
      return (chunk) => {
        buf += chunk.toString();
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const text = buf.slice(0, nl).replace(ANSI, "");
          buf = buf.slice(nl + 1);
          const at = Date.now();
          const entry = { at, stream, text };
          const m = HONO_LINE.exec(text.trim());
          if (m) {
            const ms = Number(m[4]) * (m[5] === "s" ? 1000 : 1);
            entry.req = { method: m[1], path: m[2], status: Number(m[3]), ms, kind: classifyPath(m[1], m[2]) };
          }
          this.lines.push(entry);
          if (this.lines.length > 200_000) this.lines.splice(0, 50_000);
          this.out.write(`${new Date(at).toISOString()} ${stream} ${text}\n`);
        }
      };
    };
    this.child.stdout.on("data", onData("out"));
    this.child.stderr.on("data", onData("err"));

    const deadline = Date.now() + 60_000;
    let lastErr = null;
    while (Date.now() < deadline) {
      const st = await Promise.race([this.exited, sleep(250).then(() => null)]);
      if (st) throw new Error(`server exited during start-up (${JSON.stringify(st)}); see ${this.logFile}`);
      try {
        const r = await fetch(`${this.baseURL}/api/health`);
        if (r.ok) return;
        lastErr = `HTTP ${r.status}`;
      } catch (e) {
        lastErr = e.message;
      }
    }
    throw new Error(`server did not become healthy in 60 s (${lastErr}); see ${this.logFile}`);
  }

  /** Requests logged by Hono between two epoch-ms instants (inclusive, with slack for log latency). */
  requestsBetween(fromEpoch, toEpoch, slackMs = 250) {
    return this.lines
      .filter((l) => l.req && l.at >= fromEpoch && l.at <= toEpoch + slackMs)
      .map((l) => ({ ...l.req, at: l.at }));
  }

  async api(method, path, body, { origin = true } = {}) {
    const headers = { "content-type": "application/json" };
    if (origin) headers.origin = this.baseURL;
    if (this.cookie) headers.cookie = `token=${this.cookie}`;
    const r = await fetch(`${this.baseURL}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${text.slice(0, 200)}`);
    return { res: r, json };
  }

  /** Register a fresh user and keep its session cookie. */
  async register() {
    const email = `bench-${randomBytes(4).toString("hex")}@example.test`;
    const password = `Bench-${randomBytes(12).toString("hex")}!9`;
    const { res } = await this.api("POST", "/api/auth/register", { email, password, displayName: "Bench" });
    const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie") ?? ""];
    for (const c of setCookies) {
      const m = /(?:^|\s)token=([^;]+)/.exec(c);
      if (m) this.cookie = m[1];
    }
    if (!this.cookie) throw new Error("register: no token cookie in response");
    return { email };
  }

  /** Playwright storageState carrying the session cookie. */
  storageState() {
    return {
      cookies: [{
        name: "token",
        value: this.cookie,
        domain: "localhost",
        path: "/",
        expires: Math.floor(Date.now() / 1000) + 6 * 24 * 3600,
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      }],
      origins: [],
    };
  }

  /**
   * Create a fresh project and replace its files with the fixture's files
   * (everything in the fixture dir except bench-manifest.json).
   */
  async createProjectFromFixture(fixture) {
    const { json } = await this.api("POST", "/api/projects", { name: `bench ${fixture.name}`, mainFile: fixture.manifest.mainFile || "main.typ" });
    const id = json.id;
    const dest = resolve(this.dataDir, "projects", id);
    if (!dest.startsWith(resolve(this.dataDir, "projects"))) throw new Error("bad project path");
    for (const entry of readdirSync(fixture.dir)) {
      if (entry === "bench-manifest.json" || entry.startsWith(".")) continue;
      cpSync(join(fixture.dir, entry), join(dest, entry), { recursive: true, force: true });
    }
    return id;
  }

  /** Remove a project's files from the temp data dir (keeps disk use flat across runs). */
  removeProjectFiles(id) {
    try {
      const dir = resolve(this.dataDir, "projects", id);
      if (statSync(dir, { throwIfNoEntry: false })) rmSync(dir, { recursive: true, force: true });
    } catch { /* best effort */ }
  }

  async stop() {
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill("SIGTERM");
      const st = await Promise.race([this.exited, sleep(4000).then(() => null)]);
      if (!st) {
        this.child.kill("SIGKILL");
        await Promise.race([this.exited, sleep(2000)]);
      }
    }
    if (this.out) await new Promise((r) => this.out.end(r));
    this.out = null;
    for (const d of [this.dataDir, this.templatesDir]) {
      if (d) {
        try { rmSync(d, { recursive: true, force: true }); } catch (e) { log(`could not remove ${d}: ${e.message}`); }
      }
    }
    this.dataDir = this.templatesDir = null;
  }

  /** Synchronous last-resort cleanup for process exit. */
  killSync() {
    try { if (this.child && this.child.exitCode === null) this.child.kill("SIGKILL"); } catch { /* ignore */ }
    for (const d of [this.dataDir, this.templatesDir]) {
      if (d) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
    }
  }
}
