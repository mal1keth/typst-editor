// Production-build browser check over the Chrome DevTools Protocol.
//
// Checks that a production build of the editor actually renders: the template page and a guest
// project (with an #include) each show a preview canvas, the "Download PDF" button is enabled and
// no exceptions or console errors are logged, on a cold and on a warm load.
//
// Why a real browser: the preview attaches page canvases from requestAnimationFrame, so a tab in
// the background shows nothing. The check runs in a fresh headless Chrome without extensions,
// where the measured tab is in front. `--background` additionally measures the background case
// (informational only, it never affects the exit code).
//
// Usage: node scripts/prod-browser-check.mjs [--chrome <path>] [--timeout <ms>]
//          [--template <slug>] [--background] <label>=<baseUrl> [...]
// Requires Node >= 22 (global fetch and WebSocket), no dependencies.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const USAGE = `Usage: node scripts/prod-browser-check.mjs [--chrome <path>] [--timeout <ms>] [--template <slug>] [--background] <label>=<baseUrl> [...]

Each baseUrl must serve a production build (server started with NODE_ENV=production).
  --chrome <path>    Chrome/Chromium binary (default: CHROME_PATH, then a platform default)
  --timeout <ms>     wait for the first preview canvas (default 15000)
  --template <slug>  template page to load (default quotation)
  --background       also measure the template page in a background tab (informational)
  --help             print this text`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function usageError(msg) {
  console.error(`${msg}\n\n${USAGE}`);
  process.exit(2);
}

function parseArgs(argv) {
  const o = { chrome: null, timeout: 15000, template: "quotation", background: false, targets: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) usageError(`Missing value for ${a}`);
      return argv[++i];
    };
    if (a === "--help" || a === "-h") { console.log(USAGE); process.exit(0); }
    else if (a === "--chrome") o.chrome = val();
    else if (a === "--timeout") {
      o.timeout = Number(val());
      if (!Number.isFinite(o.timeout) || o.timeout <= 0) usageError("--timeout must be a positive number");
    } else if (a === "--template") o.template = val();
    else if (a === "--background") o.background = true;
    else if (a.startsWith("--")) usageError(`Unknown option ${a}`);
    else {
      const k = a.indexOf("=");
      if (k < 1 || k === a.length - 1) usageError(`Bad target "${a}", expected <label>=<baseUrl>`);
      o.targets.push({ label: a.slice(0, k), baseUrl: a.slice(k + 1).replace(/\/+$/, "") });
    }
  }
  if (o.targets.length === 0) usageError("No targets given");
  return o;
}

function findChrome(explicit) {
  if (explicit) return explicit;
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  if (process.platform === "darwin") {
    const p = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    if (existsSync(p)) return p;
  } else if (process.platform === "linux") {
    for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
      const r = spawnSync("which", [name], { encoding: "utf8" });
      if (r.status === 0 && r.stdout.trim()) return r.stdout.trim().split("\n")[0];
    }
  }
  usageError("Chrome not found: pass --chrome <path> or set CHROME_PATH");
}

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.addEventListener("open", res, { once: true });
    ws.addEventListener("error", () => rej(new Error("CDP websocket failed")), { once: true });
  });
  let id = 0;
  const pending = new Map();
  const events = [];
  ws.addEventListener("message", (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    else if (msg.method) events.push(msg);
  });
  const send = (method, params = {}) =>
    new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, timeout: 20000 });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300));
    return r.result?.result?.value;
  };
  return { ws, send, evaluate, events };
}

async function launch(chrome) {
  const dir = mkdtempSync(join(tmpdir(), "prod-browser-check-"));
  const proc = spawn(chrome, [
    "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-extensions",
    `--user-data-dir=${dir}`, "--remote-debugging-port=0", "--window-size=1440,900", "about:blank",
  ], { stdio: "ignore" });
  const b = { page: null, main: null, other: null, http: null };
  b.close = () => {
    try { b.page?.ws.close(); } catch {}
    try { proc.kill("SIGKILL"); } catch {}
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  };
  try {
    const portFile = join(dir, "DevToolsActivePort");
    for (let i = 0; i < 150 && !existsSync(portFile); i++) await sleep(100);
    if (!existsSync(portFile)) throw new Error("Chrome did not start (no DevToolsActivePort)");
    const port = readFileSync(portFile, "utf8").split("\n")[0];
    b.http = `http://127.0.0.1:${port}`;
    b.main = (await (await fetch(`${b.http}/json/list`)).json()).find((t) => t.type === "page");
    b.page = await connect(b.main.webSocketDebuggerUrl);
    await b.page.send("Runtime.enable");
    await b.page.send("Page.enable");
    return b;
  } catch (e) {
    b.close();
    throw e;
  }
}

const activate = (b, t) => fetch(`${b.http}/json/activate/${t.id}`).catch(() => {});

const CANVASES = `document.querySelectorAll('[aria-label="Preview"] canvas').length`;
const DOWNLOAD = `(() => { const b = [...document.querySelectorAll('button')].find((b) => /Download PDF/.test(b.textContent)); return b ? !b.disabled : false; })()`;
const RAF5 = `new Promise((res) => { const t0 = performance.now(); let n = 0; const tick = () => { if (++n < 5) requestAnimationFrame(tick); else res(Math.round(performance.now() - t0)); }; requestAnimationFrame(tick); setTimeout(() => res(-1), 3000); })`;

function errorsOf(b) {
  return b.page.events
    .filter((e) => e.method === "Runtime.exceptionThrown" || (e.method === "Runtime.consoleAPICalled" && e.params.type === "error"))
    .map((e) => (e.method === "Runtime.exceptionThrown"
      ? "exception: " + (e.params.exceptionDetails?.exception?.description ?? e.params.exceptionDetails?.text ?? "")
      : "console.error: " + e.params.args.map((a) => a.value ?? a.description ?? "").join(" ")).slice(0, 200))
    .slice(0, 5);
}

async function waitCanvas(b, since, timeout) {
  while (Date.now() - since < timeout) {
    await sleep(100);
    const c = await b.page.evaluate(CANVASES).catch(() => 0);
    if (c > 0) return Date.now() - since;
  }
  return null;
}

// One load of `url`. With `background`, the measured tab is put behind a second tab right after
// navigation starts, then brought back to the front.
async function load(b, url, timeout, background = false) {
  b.page.events.length = 0;
  const t0 = Date.now();
  await b.page.send("Page.navigate", { url });
  if (background) await activate(b, b.other);
  const firstCanvasMs = await waitCanvas(b, t0, timeout);
  if (background) {
    await activate(b, b.main);
    const t1 = Date.now();
    const canvasAfterForegroundMs = await waitCanvas(b, t1, timeout);
    return { firstCanvasMs, canvasAfterForegroundMs, errors: errorsOf(b) };
  }
  if (firstCanvasMs !== null) await sleep(300);
  const downloadEnabled = await b.page.evaluate(DOWNLOAD).catch(() => false);
  const raf5Ms = await b.page.evaluate(RAF5).catch(() => -1);
  return { firstCanvasMs, downloadEnabled, raf5Ms, errors: errorsOf(b) };
}

async function createProject(b, baseUrl) {
  await b.page.send("Page.navigate", { url: `${baseUrl}/` });
  await sleep(1500);
  return b.page.evaluate(`(async () => {
    const post = (url, method, body) => fetch(url, { method, credentials: 'include', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    await fetch('/api/auth/guest', { method: 'POST', credentials: 'include' });
    const p = await post('/api/projects', 'POST', { name: 'Browser check' }).then((r) => r.json());
    await post('/api/projects/' + p.id + '/files', 'POST', { path: 'chapters/one.typ', content: '= Chapter one\\nIncluded text.\\n' });
    await post('/api/projects/' + p.id + '/files/main.typ', 'PUT', { content: '#set page(width: 300pt, height: 200pt)\\nMain text.\\n#include "chapters/one.typ"\\n' });
    return p.id;
  })()`);
}

const FAILED = { firstCanvasMs: null, downloadEnabled: false, raf5Ms: -1, errors: [] };
const loadOk = (l) => l && l.firstCanvasMs !== null && l.downloadEnabled === true && l.errors.length === 0;

async function checkTarget(opts, { label, baseUrl }) {
  const out = { label, baseUrl };
  const tplUrl = `${baseUrl}/templates/${opts.template}`;
  let b = await launch(opts.chrome);
  try {
    const foreground = {};
    foreground.templateCold = await load(b, tplUrl, opts.timeout);
    foreground.templateWarm = await load(b, tplUrl, opts.timeout);
    try {
      const id = await createProject(b, baseUrl);
      if (!id) throw new Error("project creation failed");
      foreground.projectCold = await load(b, `${baseUrl}/p/${id}`, opts.timeout);
      foreground.projectWarm = await load(b, `${baseUrl}/p/${id}`, opts.timeout);
    } catch (e) {
      const err = { ...FAILED, errors: [`project setup: ${String(e).slice(0, 180)}`] };
      foreground.projectCold ??= err;
      foreground.projectWarm ??= err;
    }
    out.foreground = foreground;
  } catch (e) {
    const err = { ...FAILED, errors: [String(e).slice(0, 200)] };
    out.foreground = { templateCold: err, templateWarm: err, projectCold: err, projectWarm: err };
  } finally {
    b.close();
  }
  if (opts.background) {
    out.background = {};
    try {
      b = await launch(opts.chrome);
      try {
        b.other = await (await fetch(`${b.http}/json/new?about:blank`, { method: "PUT" })).json();
        await activate(b, b.main);
        out.background.templateCold = await load(b, tplUrl, opts.timeout, true);
        out.background.templateWarm = await load(b, tplUrl, opts.timeout, true);
      } finally {
        b.close();
      }
    } catch (e) {
      out.background.error = String(e).slice(0, 200);
    }
  }
  out.pass = Object.values(out.foreground).every(loadOk);
  return out;
}

const opts = parseArgs(process.argv.slice(2));
opts.chrome = findChrome(opts.chrome);
let passed = 0;
for (const t of opts.targets) {
  const r = await checkTarget(opts, t);
  if (r.pass) passed++;
  const { label, baseUrl, foreground, background, pass } = r;
  console.log(JSON.stringify({ label, baseUrl, foreground, ...(background ? { background } : {}), pass }));
}
const total = opts.targets.length;
console.log(passed === total ? `PASS ${passed}/${total}` : `FAIL ${passed}/${total} targets passed`);
process.exit(passed === total ? 0 : 1);
