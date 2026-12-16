import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import app, { setupStaticServing } from "../src/app.js";

const IMMUTABLE = "public, max-age=31536000, immutable";
const INDEX_HTML = `<!doctype html><html><head><title>Typst Editor</title></head><body><div id="root"></div></body></html>`;
const WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const JS = "console.log('hello from the app');".repeat(20);

let tmp: string;
const previousEnv = process.env.NODE_ENV;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "static-cache-test-"));
  const dist = join(tmp, "dist");
  mkdirSync(join(dist, "assets"), { recursive: true });
  writeFileSync(join(dist, "index.html"), INDEX_HTML);
  writeFileSync(join(dist, "assets", "app-abc123.js"), JS);
  writeFileSync(join(dist, "assets", "app-abc123.js.br"), brotliCompressSync(JS));
  writeFileSync(join(dist, "assets", "mod-def456.wasm"), WASM);
  writeFileSync(join(dist, "assets", "mod-def456.wasm.gz"), gzipSync(WASM));
  process.env.NODE_ENV = "production";
  setupStaticServing(dist);
});

afterAll(() => {
  process.env.NODE_ENV = previousEnv;
  rmSync(tmp, { recursive: true, force: true });
});

describe("static asset caching", () => {
  it("serves the gzip sibling of a wasm file with the original type", async () => {
    const res = await app.request("/assets/mod-def456.wasm", {
      headers: { "Accept-Encoding": "gzip" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.get("content-type")).toMatch(/^application\/wasm/);
    expect(res.headers.get("cache-control")).toBe(IMMUTABLE);
    expect(res.headers.get("vary")).toMatch(/Accept-Encoding/i);
  });

  it("serves the raw file when the browser accepts no encoding", async () => {
    const res = await app.request("/assets/mod-def456.wasm");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(res.headers.get("cache-control")).toBe(IMMUTABLE);
    expect(Buffer.from(await res.arrayBuffer()).equals(WASM)).toBe(true);
  });

  it("serves the brotli sibling of a script", async () => {
    const res = await app.request("/assets/app-abc123.js", {
      headers: { "Accept-Encoding": "br, gzip" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBe("br");
    expect(res.headers.get("content-type")).toMatch(/javascript/);
    expect(res.headers.get("cache-control")).toBe(IMMUTABLE);
  });

  it("revalidates index.html for client routes and the root", async () => {
    const route = await app.request("/some/client/route");
    expect(route.status).toBe(200);
    expect(await route.text()).toBe(INDEX_HTML);
    expect(route.headers.get("cache-control")).toBe("no-cache");

    const root = await app.request("/");
    expect(root.status).toBe(200);
    expect(root.headers.get("cache-control")).toBe("no-cache");
  });

  it("answers a missing hashed asset with 404, never cached as immutable", async () => {
    for (const method of ["GET", "HEAD"]) {
      const res = await app.request("/assets/does-not-exist-abc123.js", { method });
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type") ?? "").not.toMatch(/html/);
      expect(res.headers.get("cache-control") ?? "").not.toContain("immutable");
    }
  });

  it("sends Vary: Accept-Encoding on assets with and without a compressed variant", async () => {
    const withBr = await app.request("/assets/app-abc123.js", {
      headers: { "Accept-Encoding": "br" },
    });
    expect(withBr.headers.get("content-encoding")).toBe("br");
    expect(withBr.headers.get("vary")).toMatch(/Accept-Encoding/i);

    const without = await app.request("/assets/app-abc123.js");
    expect(without.status).toBe(200);
    expect(without.headers.get("content-encoding")).toBeNull();
    expect(without.headers.get("vary")).toMatch(/Accept-Encoding/i);
  });
});
