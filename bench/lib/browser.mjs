// Chrome via playwright-core (channel "chrome"; Playwright's own browsers are never
// downloaded), plus raw CDP for what Playwright's API does not reach (worker heaps).
import { createRequire } from "node:module";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { writeFileSync } from "node:fs";
import { REPO_ROOT, freePort, run, withTimeout } from "./util.mjs";
import { initScript } from "./inpage.mjs";

const require = createRequire(join(REPO_ROOT, "package.json"));

export function loadPlaywright() {
  try {
    return require("playwright-core");
  } catch (e) {
    throw new Error(`playwright-core is not installed (run pnpm install at the repo root): ${e.message}`);
  }
}

export function playwrightVersion() {
  try { return require("playwright-core/package.json").version; } catch { return null; }
}

export const VIEWPORT = { width: 1440, height: 900 };
export const DEVICE_SCALE_FACTOR = 2;

export const TRACE_CATEGORIES = [
  "devtools.timeline",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
  "blink.user_timing",
  "v8.execute",
  "loading",
  "toplevel",
];

export class BenchBrowser {
  /**
   * @param {object} o
   * @param {boolean} o.headed
   * @param {string} o.profileDir  on-disk Chrome profile (HTTP disk cache, like a real user's)
   * @param {Array} [o.cookies]    session cookies added to the context
   */
  constructor({ headed, profileDir, cookies = [] }) {
    this.headed = !!headed;
    this.profileDir = profileDir;
    this.cookies = cookies;
    this.context = null;
    this.debugPort = null;
    this.raw = null;
    this.connected = false;
    this.version = null;
  }

  async launch() {
    const { chromium } = loadPlaywright();
    this.debugPort = await freePort();
    // A persistent context uses a real on-disk profile, so the HTTP cache behaves as for a user
    // (an off-the-record context from browser.newContext() would not keep the 9 MB compiler WASM).
    this.context = await chromium.launchPersistentContext(this.profileDir, {
      ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" }),
      headless: !this.headed,
      viewport: VIEWPORT,
      deviceScaleFactor: DEVICE_SCALE_FACTOR,
      // bench/run.mjs does its own SIGINT/SIGTERM cleanup (server, temp dirs, partial results).
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      args: [
        `--remote-debugging-port=${this.debugPort}`,
        "--remote-allow-origins=*",
        // Keep background throttling from distorting timings of a page that is not focused.
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
      ],
    });
    this.connected = true;
    this.context.on("close", () => {
      this.connected = false;
      this.disconnectedAt = new Date().toISOString();
    });
    try {
      const v = await (await fetch(`http://127.0.0.1:${this.debugPort}/json/version`)).json();
      this.version = String(v.Browser ?? "").replace(/^\w*Chrome\//, "") || null;
    } catch { /* ignore */ }
    if (this.cookies.length) await this.context.addCookies(this.cookies);
    await this.context.addInitScript(initScript);
    return this;
  }

  /** Raw CDP connection to the browser endpoint (lazy). */
  async rawCdp() {
    if (this.raw && this.raw.open) return this.raw;
    this.raw = await RawCdp.connect(this.debugPort);
    return this.raw;
  }

  /** Chrome tracing through CDP (a persistent context has no browser object for Playwright's tracing). */
  async startTracing() {
    const raw = await this.rawCdp();
    await raw.send("Tracing.start", { categories: TRACE_CATEGORIES.join(","), transferMode: "ReturnAsStream", streamFormat: "json" });
  }

  /** Stop tracing and write the gzipped trace to `file`; returns its size. */
  async stopTracing(file) {
    const raw = await this.rawCdp();
    const complete = raw.once("Tracing.tracingComplete", 120_000);
    await raw.send("Tracing.end");
    const { stream } = await complete;
    const chunks = [];
    for (;;) {
      const r = await raw.send("IO.read", { handle: stream, size: 4 * 1024 * 1024 }, undefined, 60_000);
      chunks.push(Buffer.from(r.data, r.base64Encoded ? "base64" : "utf8"));
      if (r.eof) break;
    }
    try { await raw.send("IO.close", { handle: stream }); } catch { /* ignore */ }
    const buf = Buffer.concat(chunks);
    const gz = gzipSync(buf, { level: 6 });
    writeFileSync(file, gz);
    return { file, rawBytes: buf.length, gzBytes: gz.length };
  }

  async close() {
    try { this.raw?.close(); } catch { /* ignore */ }
    this.raw = null;
    if (this.context) {
      try { await withTimeout(this.context.close(), 15_000, "context.close"); } catch { /* ignore */ }
    }
    this.context = null;
    this.connected = false;
  }
}

/** Minimal flat-session CDP client over the browser's DevTools WebSocket. */
export class RawCdp {
  static async connect(port) {
    const v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const ws = new WebSocket(v.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.onopen = res;
      ws.onerror = (e) => rej(new Error(`raw CDP connect failed: ${e.message ?? e.type}`));
    });
    return new RawCdp(ws);
  }

  constructor(ws) {
    this.ws = ws;
    this.open = true;
    this.nextId = 0;
    this.pending = new Map();
    this.waiters = [];
    ws.onmessage = (m) => {
      let msg;
      try { msg = JSON.parse(m.data); } catch { return; }
      if (msg.id == null && msg.method) {
        this.waiters = this.waiters.filter((w) => (w.method === msg.method ? (w.res(msg.params), false) : true));
        return;
      }
      if (msg.id != null && this.pending.has(msg.id)) {
        const { res, rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) rej(new Error(`${msg.error.message} (${msg.error.code})`));
        else res(msg.result);
      }
    };
    ws.onclose = () => {
      this.open = false;
      for (const { rej } of this.pending.values()) rej(new Error("raw CDP closed"));
      this.pending.clear();
    };
  }

  send(method, params = {}, sessionId, timeoutMs = 15_000) {
    if (!this.open) return Promise.reject(new Error("raw CDP closed"));
    const id = ++this.nextId;
    const p = new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
    return withTimeout(p, timeoutMs, `CDP ${method}`).finally(() => this.pending.delete(id));
  }

  /** Resolves with the params of the next event `method`. Call before the command that triggers it. */
  once(method, timeoutMs = 30_000) {
    return withTimeout(new Promise((res) => this.waiters.push({ method, res })), timeoutMs, `CDP event ${method}`);
  }

  close() {
    this.open = false;
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

/** The page's CDP target id (== its main frame id). */
export async function pageTargetId(cdpSession) {
  const { targetInfo } = await cdpSession.send("Target.getTargetInfo");
  return targetInfo.targetId;
}

/**
 * JS heap of the page's dedicated workers, via raw CDP: find worker targets whose
 * parentFrameId is the page's target id, attach (flat session), Runtime.getHeapUsage,
 * detach. Returns [{url, usedSize, totalSize, embedderHeapUsedSize, backingStorageSize}].
 * Note: WebAssembly linear memory is not part of the V8 JS heap; it shows in renderer RSS.
 */
export async function workerHeaps(bb, targetId) {
  const raw = await bb.rawCdp();
  const { targetInfos } = await raw.send("Target.getTargets");
  const workers = targetInfos.filter((t) => t.type === "worker" && (t.parentFrameId === targetId || t.openerId === targetId));
  const out = [];
  for (const w of workers) {
    let sessionId = null;
    try {
      ({ sessionId } = await raw.send("Target.attachToTarget", { targetId: w.targetId, flatten: true }));
      const heap = await raw.send("Runtime.getHeapUsage", {}, sessionId, 20_000);
      out.push({ url: w.url.replace(/^https?:\/\/[^/]+/, ""), ...heap });
    } catch (e) {
      out.push({ url: w.url.replace(/^https?:\/\/[^/]+/, ""), error: e.message });
    } finally {
      if (sessionId) { try { await raw.send("Target.detachFromTarget", { sessionId }); } catch { /* ignore */ } }
    }
  }
  return out;
}

/**
 * RSS of Chrome's processes: SystemInfo.getProcessInfo gives pids by type, `ps` their RSS.
 * The page's renderer is taken as the renderer with the largest RSS (one page is open at a
 * time; the others are spare/utility renderers). Includes WASM memory of page and workers.
 */
export async function processMemory(bb) {
  const raw = await bb.rawCdp();
  {
    const { processInfo } = await raw.send("SystemInfo.getProcessInfo");
    const pids = processInfo.map((p) => p.id).filter((id) => id > 0);
    if (pids.length === 0) return null;
    const ps = await run("ps", ["-o", "pid=,rss=", "-p", pids.join(",")], { timeout: 5000 });
    const rss = new Map();
    for (const line of ps.stdout.split("\n")) {
      const [pid, kb] = line.trim().split(/\s+/).map(Number);
      if (pid) rss.set(pid, kb * 1024);
    }
    const procs = processInfo.map((p) => ({ type: p.type, pid: p.id, cpuTime: p.cpuTime, rss: rss.get(p.id) ?? null }));
    const renderers = procs.filter((p) => p.type === "renderer" && p.rss != null).sort((a, b) => b.rss - a.rss);
    const gpu = procs.find((p) => p.type === "GPU");
    return {
      rendererRss: renderers[0]?.rss ?? null,
      rendererPid: renderers[0]?.pid ?? null,
      gpuRss: gpu?.rss ?? null,
      totalRss: procs.reduce((a, p) => a + (p.rss || 0), 0),
      processes: procs,
    };
  }
}
