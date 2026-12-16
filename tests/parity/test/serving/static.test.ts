import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";

// The shape of the built apps/web/dist/index.html.
const INDEX_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
    <title>Typst Editor</title>
    <script type="module" crossorigin src="/assets/index-abc.js"></script>
  </head>
  <body class="bg-gray-950 text-gray-100">
    <div id="root"></div>
  </body>
</html>
`;
const ROOT_DIV = '<div id="root"></div>';

const APP_JS = "console.log('app');";
const STYLE_CSS = "body{}";
const LOGO_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff,
]);
const ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg"/>';
const TYPST_WASM = Buffer.from([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
]);
const FONT_WOFF2 = Buffer.from("wOF2fake");

let T: string;
let P: TestServer;
let DEV: TestServer;

beforeAll(async () => {
  T = mkdtempSync(join(tmpdir(), "parity-k3-"));
  const W = join(T, "web");
  mkdirSync(join(W, "assets"), { recursive: true });
  mkdirSync(join(W, "fonts", "typst"), { recursive: true });
  writeFileSync(join(W, "index.html"), INDEX_HTML);
  writeFileSync(join(W, "assets", "app.js"), APP_JS);
  writeFileSync(join(W, "assets", "style.css"), STYLE_CSS);
  writeFileSync(join(W, "assets", "logo.png"), LOGO_PNG);
  writeFileSync(join(W, "assets", "icon.svg"), ICON_SVG);
  writeFileSync(join(W, "assets", "typst.wasm"), TYPST_WASM);
  writeFileSync(join(W, "fonts", "typst", "Font.woff2"), FONT_WOFF2);
  writeFileSync(join(T, "secret.txt"), "parity-secret");
  P = await startServer({ production: true, env: { WEB_DIST: W } });
  DEV = await startServer({ env: { WEB_DIST: W } });
});

afterAll(async () => {
  await stopAll();
  rmSync(T, { recursive: true, force: true });
});

describe("serving WEB_DIST", () => {
  it("serves files from WEB_DIST with their content types", async () => {
    const cases: [string, Buffer, RegExp | string][] = [
      ["/assets/app.js", Buffer.from(APP_JS), /^text\/javascript/i],
      ["/assets/style.css", Buffer.from(STYLE_CSS), /^text\/css/i],
      ["/assets/logo.png", LOGO_PNG, "image/png"],
      ["/assets/icon.svg", Buffer.from(ICON_SVG), /^image\/svg\+xml/i],
      ["/assets/typst.wasm", TYPST_WASM, /^application\/wasm$/i],
      ["/fonts/typst/Font.woff2", FONT_WOFF2, /^font\/woff2$/i],
    ];
    for (const [path, bytes, type] of cases) {
      const res = await request(P, "GET", path);
      expect(res.status, path).toBe(200);
      expect(res.body.equals(bytes), path).toBe(true);
      const ct = res.headers["content-type"] ?? "";
      if (typeof type === "string") expect(ct, path).toBe(type);
      else expect(ct, path).toMatch(type);
    }
    const index = await request(P, "GET", "/index.html");
    expect(index.status).toBe(200);
    expect(index.headers["content-type"]).toMatch(/^text\/html/i);
    expect(index.text).toBe(INDEX_HTML);
  });

  it("HEAD on a static file answers 200 without a body", async () => {
    const res = await request(P, "HEAD", "/assets/app.js");
    expect(res.status).toBe(200);
    expect(res.body.length).toBe(0);
    expect(res.headers["content-type"]).toMatch(/^text\/javascript/i);
    expect(res.headers["content-length"]).toBe(
      String(Buffer.byteLength(APP_JS)),
    );
  });

  it("unknown GET paths outside /api and /ws get index.html (SPA fallback)", async () => {
    const paths = [
      "/project/abc",
      "/project/abc/main.typ",
      "/login",
      "/assets/missing.js",
      "/assets",
      "/some/deep/path?x=1",
      "/templatesx",
    ];
    for (const p of paths) {
      const res = await request(P, "GET", p);
      expect(res.status, p).toBe(200);
      expect(res.headers["content-type"], p).toMatch(/^text\/html/i);
      expect(res.text, p).toBe(INDEX_HTML);
    }
  });

  it("non-GET requests to unknown paths are not answered with index.html", async () => {
    const post = await request(P, "POST", "/project/abc");
    expect(post.status).toBe(404);
    expect(post.text).not.toContain(ROOT_DIV);
    const put = await request(P, "PUT", "/login");
    expect(put.status).toBe(404);
    expect(put.text).not.toContain(ROOT_DIV);
    const api = await request(P, "POST", "/api/nope");
    expect(api.status).toBe(404);
    expect(api.text).not.toContain(ROOT_DIV);
  });

  it("never serves files outside WEB_DIST", async () => {
    const paths = [
      "/../secret.txt",
      "/assets/..%2f..%2fsecret.txt",
      "/%2e%2e/secret.txt",
      "/assets/%2e%2e/%2e%2e/secret.txt",
      "/..%5csecret.txt",
    ];
    for (const p of paths) {
      const res = await request(P, "GET", p);
      expect([200, 400, 404], p).toContain(res.status);
      expect(res.text, p).not.toContain("parity-secret");
    }
  });

  it("the API answers JSON in production", async () => {
    const health = await request(P, "GET", "/api/health");
    expect(health.status).toBe(200);
    expect(health.json()).toEqual({ ok: true });
    const templates = await request(P, "GET", "/api/templates");
    expect(templates.status).toBe(200);
    expect(templates.headers["content-type"]).toMatch(/^application\/json/);
  });

  // Node bug (parity inventory): the SPA fallback app.get("*") (app.ts:116) answers unknown /api/* and /ws/* GETs with index.html
  it.skipIf(TARGET === "node")(
    "unknown /api/* GETs are never answered with index.html",
    async () => {
      for (const p of [
        "/api/nope",
        "/api",
        "/api/",
        "/api/templates/some-slug/unknown",
      ]) {
        const res = await request(P, "GET", p);
        expect(res.status, p).toBe(404);
        expect(res.headers["content-type"] ?? "", p).not.toMatch(
          /^text\/html/i,
        );
        expect(res.text, p).not.toContain(ROOT_DIV);
      }
    },
  );

  // Node bug (parity inventory): the SPA fallback app.get("*") (app.ts:116) answers unknown /api/* and /ws/* GETs with index.html
  it.skipIf(TARGET === "node")(
    "/ws/* GETs are never answered with index.html",
    async () => {
      for (const p of ["/ws/yjs/abc/main.typ", "/ws/other"]) {
        const res = await request(P, "GET", p);
        expect(res.status, p).toBeGreaterThanOrEqual(400);
        expect(res.status, p).toBeLessThan(500);
        expect(res.text, p).not.toContain(ROOT_DIV);
      }
    },
  );

  it("static files are only served in production", async () => {
    expect((await request(DEV, "GET", "/")).status).toBe(404);
    expect((await request(DEV, "GET", "/assets/app.js")).status).toBe(404);
    expect((await request(DEV, "GET", "/project/abc")).status).toBe(404);
    expect((await request(DEV, "GET", "/api/health")).status).toBe(200);
  });
});
