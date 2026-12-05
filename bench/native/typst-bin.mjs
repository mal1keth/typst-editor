// Ensures the Typst CLI 0.14.2 (same Typst as typst.ts 0.7.0-rc2) is available under bench/.cache.
// Usage: node bench/native/typst-bin.mjs   -> prints the binary path.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, chmodSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TYPST_VERSION = "0.14.2";
const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, "../..");
export const CACHE_DIR = join(REPO_ROOT, "bench/.cache/typst-" + TYPST_VERSION);
export const FONT_DIR = join(REPO_ROOT, "apps/web/public/fonts/typst");

function triple() {
  const a = process.arch;
  if (process.platform === "darwin") return a === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
  if (process.platform === "linux") return a === "arm64" ? "aarch64-unknown-linux-musl" : "x86_64-unknown-linux-musl";
  throw new Error(`unsupported platform ${process.platform}/${a}`);
}

async function releaseDigest(assetName) {
  const url = `https://api.github.com/repos/typst/typst/releases/tags/v${TYPST_VERSION}`;
  let meta;
  try {
    const r = await fetch(url, { headers: { accept: "application/vnd.github+json", "user-agent": "bench" } });
    if (!r.ok) throw new Error(String(r.status));
    meta = await r.json();
  } catch {
    meta = JSON.parse(execFileSync("gh", ["api", `repos/typst/typst/releases/tags/v${TYPST_VERSION}`], { encoding: "utf8" }));
  }
  const asset = meta.assets.find((x) => x.name === assetName);
  if (!asset?.digest?.startsWith("sha256:")) throw new Error(`no sha256 digest for ${assetName} in release metadata`);
  return { url: asset.browser_download_url, sha256: asset.digest.slice(7) };
}

function findBin(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { const r = findBin(p); if (r) return r; }
    else if (e.name === "typst" && statSync(p).mode & 0o111) return p;
  }
  return null;
}

/** Returns the absolute path of the verified typst 0.14.2 binary (downloads on first use). */
export async function ensureTypst() {
  const bin = join(CACHE_DIR, "typst");
  const okFile = join(CACHE_DIR, "VERIFIED");
  if (existsSync(bin) && existsSync(okFile)) return bin;
  const name = `typst-${triple()}.tar.xz`;
  const { url, sha256 } = await releaseDigest(name);
  mkdirSync(CACHE_DIR, { recursive: true });
  const r = await fetch(url, { headers: { "user-agent": "bench" } });
  if (!r.ok) throw new Error(`download failed: ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  const got = createHash("sha256").update(buf).digest("hex");
  if (got !== sha256) throw new Error(`sha256 mismatch for ${name}: expected ${sha256}, got ${got}; refusing to use it`);
  const archive = join(CACHE_DIR, name);
  writeFileSync(archive, buf);
  const ex = join(CACHE_DIR, "extract");
  rmSync(ex, { recursive: true, force: true });
  mkdirSync(ex);
  execFileSync("tar", ["-xJf", archive, "-C", ex]);
  const found = findBin(ex);
  if (!found) throw new Error("typst binary not found in archive");
  renameSync(found, bin);
  chmodSync(bin, 0o755);
  rmSync(ex, { recursive: true, force: true });
  const ver = execFileSync(bin, ["--version"], { encoding: "utf8" });
  if (!ver.includes(TYPST_VERSION)) throw new Error(`unexpected version: ${ver}`);
  writeFileSync(okFile, JSON.stringify({ sha256: got, asset: name, version: ver.trim() }) + "\n");
  return bin;
}

export function verifiedInfo() {
  try { return JSON.parse(readFileSync(join(CACHE_DIR, "VERIFIED"), "utf8")); } catch { return null; }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const p = await ensureTypst();
  console.log(p);
  console.error(JSON.stringify(verifiedInfo()));
}
