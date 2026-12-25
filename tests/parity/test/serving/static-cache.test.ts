import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProject, createUser, openDb } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

const IMMUTABLE = "public, max-age=31536000, immutable";
const INDEX_HTML = `<!doctype html><html><head><title>Typst Editor</title></head><body><div id="root"></div></body></html>`;
const WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const JS = "console.log('hello from the app');".repeat(20);
const GZ_ONLY = "console.log('only gz');".repeat(30);
const CSS = "body{color:red;margin:0;padding:0}".repeat(30);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(200, 7)]);
const BIG = Buffer.from(Array.from({ length: 300 * 1024 }, (_, i) => (Math.imul(i, 2654435761) >>> 13) & 0xff));
const PLAIN = "console.log('plain');".repeat(10);

const T = mkdtempSync(join(tmpdir(), "parity-static-cache-"));
const DIST = join(T, "dist");

function put(rel: string, data: string | Buffer): void {
  const full = join(DIST, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, data);
}

function size(rel: string): number {
  return statSync(join(DIST, rel)).size;
}

function file(rel: string): Buffer {
  return readFileSync(join(DIST, rel));
}

let S: TestServer;

beforeAll(async () => {
  put("index.html", INDEX_HTML);
  put("assets/app-abc123.js", JS);
  put("assets/app-abc123.js.br", brotliCompressSync(JS));
  put("assets/mod-def456.wasm", WASM);
  put("assets/mod-def456.wasm.gz", gzipSync(WASM));
  put("assets/only-gz-1.js", GZ_ONLY);
  put("assets/only-gz-1.js.gz", gzipSync(GZ_ONLY));
  put("assets/both-2.css", CSS);
  put("assets/both-2.css.br", brotliCompressSync(CSS));
  put("assets/both-2.css.gz", gzipSync(CSS));
  put("assets/img-3.png", PNG);
  put("assets/img-3.png.gz", gzipSync(PNG));
  put("assets/plain-4.js", PLAIN);
  put("assets/big-5.bin", BIG);

  S = await startServer({ production: true, env: { WEB_DIST: DIST } });

  const db = openDb(S);
  const owner = createUser(db, "Template owner");
  createProject(S, db, owner, undefined, {
    name: "Mutual NDA",
    isTemplate: true,
    templateSlug: "mutual-nda",
    templateCategory: "legal",
    templateDescription: "A two-way non-disclosure agreement under Indian law.",
    templateOrder: 1,
    templateUpdated: "2026-12",
  });
  db.close();
});

afterAll(async () => {
  await stopAll();
  rmSync(T, { recursive: true, force: true });
});

describe("static asset caching", () => {
  it("serves the gzip sibling of a wasm file with the original type", async () => {
    const res = await request(S, "GET", "/assets/mod-def456.wasm", {
      headers: { "accept-encoding": "gzip" },
    });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(res.headers["content-type"]).toMatch(/^application\/wasm/);
    expect(res.headers["cache-control"]).toBe(IMMUTABLE);
    expect(res.headers["vary"]).toMatch(/Accept-Encoding/i);
  });

  it("serves the raw file when the browser accepts no encoding", async () => {
    const res = await request(S, "GET", "/assets/mod-def456.wasm");
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.headers["cache-control"]).toBe(IMMUTABLE);
    expect(res.body.equals(WASM)).toBe(true);
  });

  it("serves the brotli sibling of a script", async () => {
    const res = await request(S, "GET", "/assets/app-abc123.js", {
      headers: { "accept-encoding": "br, gzip" },
    });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("br");
    expect(res.headers["content-type"]).toMatch(/javascript/);
    expect(res.headers["cache-control"]).toBe(IMMUTABLE);
  });

  it("revalidates index.html for client routes and the root", async () => {
    const route = await request(S, "GET", "/some/client/route");
    expect(route.status).toBe(200);
    expect(route.text).toBe(INDEX_HTML);
    expect(route.headers["cache-control"]).toBe("no-cache");

    const root = await request(S, "GET", "/");
    expect(root.status).toBe(200);
    expect(root.headers["cache-control"]).toBe("no-cache");
  });

  it("answers a missing hashed asset with 404, never cached as immutable", async () => {
    for (const method of ["GET", "HEAD"]) {
      const res = await request(S, method, "/assets/does-not-exist-abc123.js");
      expect(res.status).toBe(404);
      expect(res.headers["content-type"] ?? "").not.toMatch(/html/);
      expect(res.headers["cache-control"] ?? "").not.toContain("immutable");
    }
  });

  it("sends Vary: Accept-Encoding on assets with and without a compressed variant", async () => {
    const withBr = await request(S, "GET", "/assets/app-abc123.js", {
      headers: { "accept-encoding": "br" },
    });
    expect(withBr.headers["content-encoding"]).toBe("br");
    expect(withBr.headers["vary"]).toMatch(/Accept-Encoding/i);

    const without = await request(S, "GET", "/assets/app-abc123.js");
    expect(without.status).toBe(200);
    expect(without.headers["content-encoding"]).toBeUndefined();
    expect(without.headers["vary"]).toMatch(/Accept-Encoding/i);
  });
});

describe("precompressed negotiation", () => {
  it("matches Accept-Encoding tokens exactly", async () => {
    const q = await request(S, "GET", "/assets/only-gz-1.js", {
      headers: { "accept-encoding": "gzip;q=1.0" },
    });
    expect(q.status).toBe(200);
    expect(q.headers["content-encoding"]).toBeUndefined();
    expect(q.body.equals(file("assets/only-gz-1.js"))).toBe(true);

    const plain = await request(S, "GET", "/assets/only-gz-1.js", {
      headers: { "accept-encoding": "gzip" },
    });
    expect(plain.status).toBe(200);
    expect(plain.headers["content-encoding"]).toBe("gzip");
    expect(plain.body.equals(file("assets/only-gz-1.js.gz"))).toBe(true);
  });

  it("prefers br over gzip whatever the order", async () => {
    for (const ae of ["br, gzip", "gzip, br"]) {
      const res = await request(S, "GET", "/assets/both-2.css", { headers: { "accept-encoding": ae } });
      expect(res.status, ae).toBe(200);
      expect(res.headers["content-encoding"], ae).toBe("br");
      expect(res.body.equals(file("assets/both-2.css.br")), ae).toBe(true);
      expect(res.headers["content-length"], ae).toBe(String(size("assets/both-2.css.br")));
    }
    const gz = await request(S, "GET", "/assets/both-2.css", { headers: { "accept-encoding": "gzip" } });
    expect(gz.headers["content-encoding"]).toBe("gzip");
    expect(gz.body.equals(file("assets/both-2.css.gz"))).toBe(true);
    expect(gz.headers["content-length"]).toBe(String(size("assets/both-2.css.gz")));
  });

  it("does not precompress a non-compressible type", async () => {
    const res = await request(S, "GET", "/assets/img-3.png", { headers: { "accept-encoding": "gzip" } });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.body.equals(PNG)).toBe(true);
    expect(res.headers["content-length"]).toBe(String(size("assets/img-3.png")));
  });

  it("serves raw bytes with a matching Content-Length", async () => {
    for (const rel of ["assets/plain-4.js", "assets/app-abc123.js", "assets/mod-def456.wasm"]) {
      const res = await request(S, "GET", "/" + rel);
      expect(res.status, rel).toBe(200);
      expect(res.headers["content-encoding"], rel).toBeUndefined();
      expect(res.body.equals(file(rel)), rel).toBe(true);
      expect(res.headers["content-length"], rel).toBe(String(size(rel)));
    }
    const wasm = await request(S, "GET", "/assets/mod-def456.wasm", { headers: { "accept-encoding": "gzip" } });
    expect(wasm.body.equals(file("assets/mod-def456.wasm.gz"))).toBe(true);
    expect(wasm.headers["content-length"]).toBe(String(size("assets/mod-def456.wasm.gz")));
  });

  it("answers HEAD with the brotli headers and no body", async () => {
    const res = await request(S, "HEAD", "/assets/app-abc123.js", { headers: { "accept-encoding": "br" } });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("br");
    expect(res.headers["content-length"]).toBe(String(size("assets/app-abc123.js.br")));
    expect(res.headers["cache-control"]).toBe(IMMUTABLE);
    expect(res.body.length).toBe(0);
  });

  it("answers a missing hashed asset with a plain 404, not stored", async () => {
    const res = await request(S, "GET", "/assets/does-not-exist-abc123.js");
    expect(res.status).toBe(404);
    expect(res.headers["content-type"]).toBe("text/plain; charset=UTF-8");
    expect(res.text).toBe("404 Not Found");
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("answers a bare /assets and /assets/ with 404 no-store, not the SPA index", async () => {
    for (const path of ["/assets", "/assets/"]) {
      const res = await request(S, "GET", path);
      expect(res.status, path).toBe(404);
      expect(res.headers["content-type"], path).toBe("text/plain; charset=UTF-8");
      expect(res.headers["cache-control"], path).toBe("no-store");
      expect(res.text, path).toBe("404 Not Found");
    }
  });

  it("serves the wasm asset as application/wasm with and without gzip", async () => {
    for (const headers of [undefined, { "accept-encoding": "gzip" }]) {
      const res = await request(S, "GET", "/assets/mod-def456.wasm", headers ? { headers } : {});
      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toBe("application/wasm");
    }
  });

  it("marks page metadata responses no-cache", async () => {
    const res = await request(S, "GET", "/templates");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-cache");
  });
});

describe("static ranges, decoded paths and large files", () => {
  it("answers a satisfiable byte range with 206", async () => {
    const res = await request(S, "GET", "/assets/plain-4.js", { headers: { range: "bytes=2-5" } });
    expect(res.status).toBe(206);
    expect(res.headers["content-range"]).toBe(`bytes 2-5/${size("assets/plain-4.js")}`);
    expect(res.headers["content-length"]).toBe("4");
    expect(res.body.equals(file("assets/plain-4.js").subarray(2, 6))).toBe(true);
  });

  it("HEAD ignores Range: 200 with the full length", async () => {
    const res = await request(S, "HEAD", "/assets/plain-4.js", { headers: { range: "bytes=0-0" } });
    expect(res.status).toBe(200);
    expect(res.headers["content-length"]).toBe(String(size("assets/plain-4.js")));
    expect(res.headers["content-range"]).toBeUndefined();
    expect(res.body.length).toBe(0);
  });

  it("classifies /assets on the decoded path", async () => {
    const missing = await request(S, "GET", "/%61ssets/missing.js");
    expect(missing.status).toBe(404);
    expect(missing.headers["cache-control"]).toBe("no-store");
    const hit = await request(S, "GET", "/%61ssets/app-abc123.js");
    expect(hit.status).toBe(200);
    expect(hit.headers["cache-control"]).toBe(IMMUTABLE);
  });

  it("serves a 300 KiB file whole with a matching Content-Length", async () => {
    const res = await request(S, "GET", "/assets/big-5.bin");
    expect(res.status).toBe(200);
    expect(res.headers["content-length"]).toBe(String(BIG.length));
    expect(res.body.equals(BIG)).toBe(true);
  });
});
