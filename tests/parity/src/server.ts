import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEST_JWT_SECRET } from "./auth.js";
import { writeFakeTypst } from "./fake-typst.js";
import { REPO_ROOT } from "./util.js";

export interface StartOptions {
  env?: Record<string, string | undefined>;
  dataDir?: string;
  production?: boolean;
  waitForReady?: boolean;
  port?: number;
  /**
   * D-224: by default the server runs with HONEST_BUDGETS so wall-clock budget charges cannot refuse honest-path
   * rows on a loaded runner. Files whose rows assert budget behaviour pass `realBudgets: true` and keep the defaults.
   */
  realBudgets?: boolean;
}
/** D-224: budgets measured time cannot exhaust (YJS_TEST_LIMITS keys; later keys win, so callers' keys override). */
export const HONEST_BUDGETS =
  "session_capacity_ms=1000000,session_refill_ms=1000000,identity_capacity_ms=1000000,identity_refill_ms=1000000,process_capacity_ms=1000000,process_refill_ms=1000000";
export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}
export interface TestServer {
  readonly port: number;
  readonly baseUrl: string;
  readonly wsBase: string;
  readonly dataDir: string;
  readonly env: Readonly<Record<string, string>>;
  output(): string;
  /** Closes the reading ends of the server's stdout and stderr. */
  closeOutput(): void;
  readonly exited: Promise<ExitInfo>;
  stop(signal?: NodeJS.Signals): Promise<ExitInfo>;
}

interface Running {
  server: TestServer;
  stop: () => Promise<ExitInfo>;
  rootDir: string;
  pid: number | undefined;
}
const running = new Set<Running>();

function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // ESRCH: the group is already gone.
  }
}

/** Synchronous safety net: SIGKILL every tracked server's process group. */
export function killTrackedGroups(): void {
  for (const e of running) killGroup(e.pid, "SIGKILL");
}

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

/** Thrown by a start attempt whose server died on a port collision (retryable). */
export class AddrInUseError extends Error {
  constructor(
    message: string,
    readonly dataDir?: string,
  ) {
    super(message);
  }
}

/**
 * Runs `attempt(port)` with a harness-chosen port; retries (fresh port) only on AddrInUseError,
 * up to `maxAttempts` attempts in total. Any other error propagates at once.
 */
export async function retryOnAddrInUse<T>(
  attempt: (port: number, previous: AddrInUseError | undefined) => Promise<T>,
  pickPort: () => Promise<number> = freePort,
  maxAttempts = 3,
): Promise<T> {
  let previous: AddrInUseError | undefined;
  for (let n = 1; ; n++) {
    try {
      return await attempt(await pickPort(), previous);
    } catch (err) {
      if (!(err instanceof AddrInUseError) || n >= maxAttempts) throw err;
      previous = err;
    }
  }
}

export async function startServer(opts: StartOptions = {}): Promise<TestServer> {
  // An explicit port is never retried.
  if (opts.port !== undefined) return startOnce(opts, opts.port, false);
  return retryOnAddrInUse((port, previous) =>
    startOnce(
      previous?.dataDir !== undefined && opts.dataDir === undefined
        ? { ...opts, dataDir: previous.dataDir }
        : opts,
      port,
      true,
    ),
  );
}

async function startOnce(opts: StartOptions, port: number, retryable: boolean): Promise<TestServer> {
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
  if (opts.realBudgets !== true) {
    const own = env.YJS_TEST_LIMITS;
    env.YJS_TEST_LIMITS = own === undefined || own === "" ? HONEST_BUDGETS : `${HONEST_BUDGETS},${own}`;
  }

  // PARITY_RUST_PROFILE=release runs the release build (target/release), as the I12a release-build job does.
  const profile = process.env.PARITY_RUST_PROFILE ?? "debug";
  if (profile !== "debug" && profile !== "release") {
    rmSync(rootDir, { recursive: true, force: true });
    throw new Error(`PARITY_RUST_PROFILE must be "debug" or "release", got "${profile}"`);
  }
  const cmd = process.env.RUST_SERVER_BIN ?? join(REPO_ROOT, `rust-server/target/${profile}/typst-editor-server`);
  const args: string[] = [];
  const cwd = join(REPO_ROOT, "rust-server");
  if (!existsSync(cmd)) {
    rmSync(rootDir, { recursive: true, force: true });
    throw new Error(
      `Rust server binary not found at ${cmd}; build it with "cargo build --manifest-path rust-server/Cargo.toml" (add --release for PARITY_RUST_PROFILE=release) or set RUST_SERVER_BIN`,
    );
  }

  const child: ChildProcess = spawn(cmd, args, {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let out = "";
  child.stdout?.on("data", (d: Buffer) => (out += d.toString("utf-8")));
  child.stderr?.on("data", (d: Buffer) => (out += d.toString("utf-8")));

  // `exitInfo` is set when the process exits; `exited` resolves on `close`, once stdout/stderr
  // are drained.
  let exitInfo: ExitInfo | null = null;
  const exited = new Promise<ExitInfo>((resolve) => {
    child.on("error", (err) => {
      out += `\n[spawn error] ${String(err)}\n`;
      exitInfo ??= { code: null, signal: null };
      resolve(exitInfo);
    });
    child.on("exit", (code, signal) => {
      exitInfo = { code, signal };
    });
    child.on("close", (code, signal) => {
      exitInfo ??= { code, signal };
      resolve(exitInfo);
    });
  });
  const pid = child.pid;

  let stopping: Promise<ExitInfo> | null = null;
  const stop = (signal: NodeJS.Signals = "SIGTERM"): Promise<ExitInfo> => {
    if (stopping) return stopping;
    stopping = (async () => {
      killGroup(pid, signal);
      const timer = setTimeout(() => killGroup(pid, "SIGKILL"), 10_000);
      try {
        const info = await exited;
        // Reap anything the server left behind (e.g. a hung fake Typst).
        killGroup(pid, "SIGKILL");
        return info;
      } finally {
        clearTimeout(timer);
      }
    })();
    return stopping;
  };

  const server: TestServer = {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    wsBase: `ws://127.0.0.1:${port}`,
    dataDir,
    env,
    output: () => out,
    closeOutput: () => [child.stdout, child.stderr].forEach((s) => s?.destroy()),
    exited,
    stop,
  };
  const entry: Running = {
    server,
    stop,
    rootDir,
    pid,
  };
  running.add(entry);

  if (opts.waitForReady ?? true) {
    const deadline = Date.now() + 30_000;
    const fail = async (why: string): Promise<never> => {
      await stop("SIGKILL").catch(() => undefined);
      const msg = `${why}\n--- server output (last 2000 chars) ---\n${out.slice(-2000)}`;
      if (retryable && why.startsWith("Server exited") && /EADDRINUSE|Address already in use/i.test(out)) {
        // Keep this attempt's root (it holds the data dir the retry reuses); stopAll removes it.
        throw new AddrInUseError(msg, dataDir);
      }
      throw new Error(msg);
    };
    for (;;) {
      if (exitInfo) await fail("Server exited before becoming ready");
      if ((await healthStatus(port)) === 200) {
        // The 200 must come from this child, not another process on the port.
        if (exitInfo) await fail("Server exited before becoming ready");
        break;
      }
      if (Date.now() > deadline) await fail("Server did not become ready within 30 s");
      await sleep(100);
    }
  }
  return server;
}

/**
 * Drops the documents' states on disk (D-512), as a power failure does: the next open of a document
 * that is not in memory builds it from its text, under a new lineage.
 */
export function forgetDocuments(server: TestServer): void {
  rmSync(join(server.dataDir, "live"), { recursive: true, force: true });
}

const closers = new Set<() => void>();
/** `close` runs at the next stopAll(), before the servers stop, unless the returned function has been called. */
export function beforeStop(close: () => void): () => void {
  closers.add(close);
  return () => void closers.delete(close);
}

const cleanups: (() => unknown)[] = [];
/** `clean` runs when the test file is over, after its servers have stopped (setup.ts). */
export const atEnd = (clean: () => unknown) => void cleanups.push(clean);

/** A temporary directory, removed when the test file is over. */
export function scratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  atEnd(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** After the last test of a file: stops everything it started. */
export async function endFile(): Promise<void> {
  await stopAll();
  for (const clean of cleanups.splice(0).reverse()) await clean();
}

/** Closes the sockets and databases opened so far and stops every server. */
export async function stopAll(): Promise<void> {
  for (const close of closers) close();
  closers.clear();
  const entries = [...running];
  await Promise.all(entries.map((e) => e.stop().catch(() => undefined)));
  for (const e of entries) {
    // The root holds only dirs this harness created; a caller-supplied dataDir lives elsewhere.
    rmSync(e.rootDir, { recursive: true, force: true });
    running.delete(e);
  }
}
