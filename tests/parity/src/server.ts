import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEST_JWT_SECRET } from "./auth.js";
import { writeFakeTypst } from "./fake-typst.js";
import { REPO_ROOT, TARGET, type Target } from "./target.js";

export interface StartOptions {
  env?: Record<string, string | undefined>;
  dataDir?: string;
  production?: boolean;
  waitForReady?: boolean;
  port?: number;
}
export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}
export interface TestServer {
  readonly target: Target;
  readonly port: number;
  readonly baseUrl: string;
  readonly wsBase: string;
  readonly dataDir: string;
  readonly env: Readonly<Record<string, string>>;
  output(): string;
  readonly exited: Promise<ExitInfo>;
  stop(signal?: NodeJS.Signals): Promise<ExitInfo>;
}

interface Running {
  server: TestServer;
  stop: () => Promise<ExitInfo>;
  rootDir: string;
}
const running = new Set<Running>();

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

function healthStatus(port: number): Promise<number> {
  return new Promise((resolve) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: "/api/health", method: "GET", timeout: 2000 },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("error", () => resolve(0));
    req.on("timeout", () => {
      req.destroy();
      resolve(0);
    });
    req.end();
  });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function startServer(opts: StartOptions = {}): Promise<TestServer> {
  const port = opts.port ?? (await freePort());
  const rootDir = mkdtempSync(join(tmpdir(), "parity-"));
  const sub = (name: string) => {
    const p = join(rootDir, name);
    mkdirSync(p, { recursive: true });
    return p;
  };
  const dataDir = opts.dataDir ?? sub("data");
  const typstBin = writeFakeTypst(sub("bin"), {
    kind: "fail",
    stderr: "typst is disabled in parity tests",
  });

  const env: Record<string, string> = {};
  for (const k of ["PATH", "HOME"]) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  Object.assign(env, {
    PORT: String(port),
    DATA_DIR: dataDir,
    JWT_SECRET: TEST_JWT_SECRET,
    TEMPLATES_DIR: sub("templates"),
    TYPST_BIN: typstBin,
    TYPST_FONT_DIR: sub("fonts"),
    WEB_DIST: sub("web"),
    CORS_ORIGIN: "http://localhost:5173",
    BASE_URL: "http://localhost:5173",
    GITHUB_CLIENT_ID: "parity-client-id",
    GITHUB_CLIENT_SECRET: "parity-client-secret",
    GITHUB_OAUTH_URL: "http://127.0.0.1:9",
    GITHUB_API_URL: "http://127.0.0.1:9",
    RUST_LOG: "info",
  });
  if (opts.production) env.NODE_ENV = "production";
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }

  let cmd: string;
  let args: string[];
  let cwd: string;
  if (TARGET === "node") {
    cmd = process.execPath;
    args = ["--import", "tsx", "src/index.ts"];
    cwd = join(REPO_ROOT, "apps/server");
  } else {
    cmd = process.env.RUST_SERVER_BIN ?? join(REPO_ROOT, "rust-server/target/debug/typst-editor-server");
    args = [];
    cwd = join(REPO_ROOT, "rust-server");
    if (!existsSync(cmd)) {
      rmSync(rootDir, { recursive: true, force: true });
      throw new Error(
        `Rust server binary not found at ${cmd}; run bash .swarm/cargo.sh build`,
      );
    }
  }

  const child: ChildProcess = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout?.on("data", (d: Buffer) => (out += d.toString("utf-8")));
  child.stderr?.on("data", (d: Buffer) => (out += d.toString("utf-8")));

  let exitInfo: ExitInfo | null = null;
  const exited = new Promise<ExitInfo>((resolve) => {
    child.on("error", (err) => {
      out += `\n[spawn error] ${String(err)}\n`;
      exitInfo ??= { code: null, signal: null };
      resolve(exitInfo);
    });
    child.on("exit", (code, signal) => {
      exitInfo = { code, signal };
      resolve(exitInfo);
    });
  });

  let stopping: Promise<ExitInfo> | null = null;
  const stop = (signal: NodeJS.Signals = "SIGTERM"): Promise<ExitInfo> => {
    if (exitInfo) return Promise.resolve(exitInfo);
    if (stopping) return stopping;
    stopping = (async () => {
      child.kill(signal);
      const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
      try {
        return await exited;
      } finally {
        clearTimeout(timer);
      }
    })();
    return stopping;
  };

  const server: TestServer = {
    target: TARGET,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    wsBase: `ws://127.0.0.1:${port}`,
    dataDir,
    env,
    output: () => out,
    exited,
    stop,
  };
  const entry: Running = {
    server,
    stop,
    rootDir,
  };
  running.add(entry);

  if (opts.waitForReady ?? true) {
    const deadline = Date.now() + 30_000;
    const fail = async (why: string): Promise<never> => {
      await stop("SIGKILL").catch(() => undefined);
      throw new Error(`${why}\n--- server output (last 2000 chars) ---\n${out.slice(-2000)}`);
    };
    for (;;) {
      if (exitInfo) await fail("Server exited before becoming ready");
      if ((await healthStatus(port)) === 200) break;
      if (Date.now() > deadline) await fail("Server did not become ready within 30 s");
      await sleep(100);
    }
  }
  return server;
}

export async function stopAll(): Promise<void> {
  const entries = [...running];
  await Promise.all(entries.map((e) => e.stop().catch(() => undefined)));
  for (const e of entries) {
    // The root holds only dirs this harness created; a caller-supplied dataDir lives elsewhere.
    rmSync(e.rootDir, { recursive: true, force: true });
    running.delete(e);
  }
}
