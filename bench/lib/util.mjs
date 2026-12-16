// Small shared helpers: paths, stats, timing, a seeded PRNG, process helpers.
import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const BENCH_DIR = resolve(here, "..");
export const REPO_ROOT = resolve(BENCH_DIR, "..");

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Linear-interpolated percentile (type 7) of numeric values; nulls/NaN ignored. */
export function percentile(values, p) {
  const xs = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (xs.length === 0) return null;
  if (xs.length === 1) return xs[0];
  const pos = (xs.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return xs[lo] + (xs[hi] - xs[lo]) * (pos - lo);
}
export const median = (values) => percentile(values, 0.5);
export const p95 = (values) => percentile(values, 0.95);

/** {n, median, p95, min, max, mean} of the finite numbers in `values`. */
export function stats(values) {
  const xs = (values || []).filter((v) => typeof v === "number" && Number.isFinite(v));
  if (xs.length === 0) return { n: 0, median: null, p95: null, min: null, max: null, mean: null };
  return {
    n: xs.length,
    median: percentile(xs, 0.5),
    p95: percentile(xs, 0.95),
    min: Math.min(...xs),
    max: Math.max(...xs),
    mean: xs.reduce((a, b) => a + b, 0) / xs.length,
  };
}

export const sum = (xs) => xs.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
export const round = (v, d = 1) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : v);

/** mulberry32: small deterministic PRNG. */
export function rng(seed) {
  let a = typeof seed === "number" ? seed >>> 0 : hashString(String(seed));
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function hashString(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** Resolve within `ms` or reject with a labelled timeout error. */
export async function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(Object.assign(new Error(`${label} timed out after ${ms} ms`), { timeout: true })), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** A JSON-safe error record. */
export function errorInfo(err, where) {
  const e = err instanceof Error ? err : new Error(String(err));
  return { where, message: e.message.split("\n").slice(0, 6).join("\n"), timeout: !!e.timeout || /Timeout|timed out/i.test(e.message) };
}

/** execFile with a timeout; resolves {ok, stdout, stderr, code}; never rejects. */
export function run(cmd, args, opts = {}) {
  return new Promise((resolveRun) => {
    execFile(cmd, args, { timeout: 10_000, maxBuffer: 8 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      resolveRun({ ok: !err, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), code: err?.code ?? 0, error: err ? String(err.message) : null });
    });
  });
}

export function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.on("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

export function timestampDir(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

export function log(...args) {
  const t = new Date().toISOString().slice(11, 19);
  console.log(`[${t}]`, ...args);
}
