import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { createProject, createUser, openDb, projectDir, type Db } from "../../src/db.js";
import { request, type Res } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

let server: TestServer;
let db: Db | undefined;
let P: string;
let cookie: string;

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
  const owner = createUser(db, "Owner", { authProvider: "local" });
  P = createProject(server, db, owner, { "main.typ": "= Hello" });
  cookie = await authCookie(owner);
});

afterAll(async () => {
  db?.close();
  await stopAll();
});

function put(name: string, data: string | Buffer): void {
  const full = join(projectDir(server, P), name);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, data);
}

function download(urlPath: string): Promise<Res> {
  return request(server, "GET", `/api/projects/${P}/download/${urlPath}`, { cookie });
}

function parse(h: string): { ascii: string | undefined; ext: string | undefined } {
  return {
    ascii: /(?:^|;\s*)filename="([^"]*)"/.exec(h)?.[1],
    ext: /(?:^|;\s*)filename\*=UTF-8''([^;\s]+)/.exec(h)?.[1],
  };
}

function expectOctet(res: Res): void {
  expect(res.headers["content-type"]).toBe("application/octet-stream");
}

describe("GET /download Content-Disposition", () => {
  it("handles a name with a double quote and non-ASCII characters", async () => {
    const name = 'my "quoted" ü.typ';
    put(name, "content");
    const res = await download(encodeURIComponent(name));
    expect(res.status).toBe(200);
    expectOctet(res);
    expect(res.headers["content-disposition"]).toBe(
      `attachment; filename="my quoted _.typ"; filename*=UTF-8''my%20%22quoted%22%20%C3%BC.typ`,
    );
    expect(res.text).toBe("content");
  });

  it("does not let CR/LF in a file name reach the response headers", async () => {
    const name = "evil\r\nSet-Cookie: pwned=1\r\nX-Injected: yes.typ";
    put(name, "content");
    const res = await download(encodeURIComponent(name));
    // Node answers 404 (Hono's wildcard does not match a newline); a server that serves the file must sanitise the header (D-009).
    expect(res.setCookies).toEqual([]);
    expect(res.headers).not.toHaveProperty("x-injected");
    if (res.status === 404) return;
    expect(res.status).toBe(200);
    expectOctet(res);
    expect(res.text).toBe("content");
    const h = res.headers["content-disposition"] ?? "";
    expect(h.startsWith("attachment;")).toBe(true);
    expect(h).not.toMatch(/[\r\n]/);
    expect(parse(h).ascii).toBe("evilSet-Cookie: pwned=1X-Injected: yes.typ");
    const ext = parse(h).ext;
    expect(ext).toBeDefined();
    expect(decodeURIComponent(ext as string)).toBe(name);
  });

  it("strips other control characters (tab, ESC) that do reach the route", async () => {
    const name = "tab\there\x1besc.typ";
    put(name, "content");
    const res = await download(encodeURIComponent(name));
    expect(res.status).toBe(200);
    expectOctet(res);
    const h = res.headers["content-disposition"] ?? "";
    expect(h).toBe(`attachment; filename="tabhereesc.typ"; filename*=UTF-8''tab%09here%1Besc.typ`);
    // eslint-disable-next-line no-control-regex
    expect(h).not.toMatch(/[\x00-\x1f\x7f]/);
    expect(res.text).toBe("content");
  });

  it("uses only the last path segment as the file name", async () => {
    put("dir/sub.typ", "x");
    for (const p of ["dir%2Fsub.typ", "dir/sub.typ"]) {
      const res = await download(p);
      expect(res.status).toBe(200);
      expectOctet(res);
      expect(res.headers["content-disposition"]).toBe(
        `attachment; filename="sub.typ"; filename*=UTF-8''sub.typ`,
      );
      expect(res.text).toBe("x");
    }
  });
});

describe("contentDisposition() through the download route", () => {
  it("adds an RFC 5987 filename* parameter that round-trips non-ASCII", async () => {
    const name = `naïve "résumé" (v2)*'.typ`;
    put(name, "content");
    const res = await download(encodeURIComponent(name));
    expect(res.status).toBe(200);
    expectOctet(res);
    const h = res.headers["content-disposition"] ?? "";
    expect(h).toBe(
      `attachment; filename="na_ve r_sum_ (v2)*'.typ"; filename*=UTF-8''na%C3%AFve%20%22r%C3%A9sum%C3%A9%22%20%28v2%29%2A%27.typ`,
    );
    const ext = parse(h).ext;
    expect(ext).toMatch(/^[A-Za-z0-9!#$&+\-.^_`|~%]+$/);
    expect(decodeURIComponent(ext as string)).toBe(name);
    expect(res.text).toBe("content");
  });

  it("falls back to a placeholder when nothing printable is left", async () => {
    put('""', "content");
    const res = await download("%22%22");
    expect(res.status).toBe(200);
    expectOctet(res);
    expect(res.headers["content-disposition"]).toBe(
      `attachment; filename="download"; filename*=UTF-8''%22%22`,
    );
    expect(res.text).toBe("content");
  });

  it("strips backslashes from the ASCII fallback", async () => {
    put("back\\slash.typ", "content");
    const res = await download("back%5Cslash.typ");
    expect(res.status).toBe(200);
    expectOctet(res);
    expect(res.headers["content-disposition"]).toBe(
      `attachment; filename="backslash.typ"; filename*=UTF-8''back%5Cslash.typ`,
    );
    expect(res.text).toBe("content");
  });

  it("trims the ASCII fallback but keeps spaces in filename*", async () => {
    put("  spaced  .typ", "content");
    const res = await download("%20%20spaced%20%20.typ");
    expect(res.status).toBe(200);
    expectOctet(res);
    expect(res.headers["content-disposition"]).toBe(
      `attachment; filename="spaced  .typ"; filename*=UTF-8''%20%20spaced%20%20.typ`,
    );
    expect(res.text).toBe("content");
  });

  it("downloads binary bytes unchanged", async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x0a]);
    put("img/logo.png", bytes);
    const res = await download("img/logo.png");
    expect(res.status).toBe(200);
    expectOctet(res);
    expect(Buffer.compare(res.body, bytes)).toBe(0);
    expect(res.headers["content-disposition"]).toBe(
      `attachment; filename="logo.png"; filename*=UTF-8''logo.png`,
    );
  });

  it("a missing file is 404", async () => {
    const res = await download("nope.typ");
    expect(res.status).toBe(404);
    expect(res.json()).toEqual({ error: "File not found" });
  });
});
