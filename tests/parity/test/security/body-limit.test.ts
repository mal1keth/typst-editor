import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { createProject, createUser, openDb, type Db } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

const MAX = 10485760;
const TOO_LARGE = { error: "Request body too large" };

function jsonBody(n: number): string {
  return '{"content":"' + "x".repeat(n) + '"}';
}
const nExact = MAX - Buffer.byteLength(jsonBody(0));
const nOver = nExact + 1;

let server: TestServer;
let db: Db | undefined;
let P: string;
let cookie: string;

// The server may answer 413 and close while the client is still writing the body; the client then
// sees EPIPE/ECONNRESET before it has read the answer. Retry such transport races a few times.
async function retryReset<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (attempt >= 5 || (code !== "EPIPE" && code !== "ECONNRESET")) throw err;
    }
  }
}

function bigPut(path: string, n: number, withCookie: boolean) {
  const body = jsonBody(n);
  return retryReset(() => request(server, "PUT", path, {
    cookie: withCookie ? cookie : undefined,
    headers: {
      "content-type": "application/json",
      connection: "close",
      "content-length": String(Buffer.byteLength(body)),
    },
    body,
  }));
}

function postChunkedOnce(): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    let result: { status: number; body: string } | undefined;
    const req = http.request({
      host: "127.0.0.1",
      port: server.port,
      method: "POST",
      agent: false,
      path: "/api/auth/login",
      headers: {
        "content-type": "application/json",
        "transfer-encoding": "chunked",
        "x-real-ip": "203.0.113.7",
      },
    });
    req.on("response", (res) => {
      const parts: Buffer[] = [];
      const status = res.statusCode ?? 0;
      result = { status, body: "" };
      res.on("data", (d: Buffer) => parts.push(d));
      res.on("end", () => {
        result = { status, body: Buffer.concat(parts).toString("utf8") };
        resolve(result);
      });
      res.on("error", () => {
        if (result) resolve({ status, body: Buffer.concat(parts).toString("utf8") });
      });
    });
    req.on("error", (err) => {
      if (!result) reject(err);
    });
    void (async () => {
      const chunk = Buffer.alloc(1048576, 0x61);
      for (let i = 0; i < 12; i++) {
        if (result) break;
        if (!req.write(chunk)) {
          await new Promise<void>((r) => {
            const done = () => {
              req.off("drain", done);
              req.off("error", done);
              req.off("response", done);
              r();
            };
            req.once("drain", done);
            req.once("error", done);
            req.once("response", done);
          });
        }
      }
      if (!req.destroyed) req.end();
    })();
  });
}

function postChunked() {
  return retryReset(postChunkedOnce);
}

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

describe("request body size limit", () => {
  it("is 10 MiB", async () => {
    const put = await bigPut(`/api/projects/${P}/files/edge.typ`, nExact, true);
    expect(put.status).toBe(200);
    const get = await request(server, "GET", `/api/projects/${P}/files/edge.typ`, { cookie });
    expect(get.status).toBe(200);
    expect(get.json<{ content: string }>().content.length).toBe(nExact);
  });

  it("rejects an oversized PUT that declares Content-Length", async () => {
    const res = await bigPut(`/api/projects/${P}/files/huge.typ`, nOver, true);
    expect(res.status).toBe(413);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.json()).toEqual(TOO_LARGE);
    const get = await request(server, "GET", `/api/projects/${P}/files/huge.typ`, { cookie });
    expect(get.status).toBe(404);
    expect(get.json()).toEqual({ error: "File not found" });
  });

  it("rejects an oversized body before authentication", async () => {
    const res = await bigPut(`/api/projects/${P}/files/anon.typ`, nOver, false);
    expect(res.status).toBe(413);
    expect(res.json()).toEqual(TOO_LARGE);
  });

  it("rejects an oversized streamed POST without Content-Length", async () => {
    const res = await postChunked();
    expect(res.status).toBe(413);
    expect(JSON.parse(res.body)).toEqual(TOO_LARGE);
  });

  it("still accepts a 1 MiB file save", async () => {
    const content = "= Big\n" + "lorem ipsum ".repeat(87381);
    const put = await request(server, "PUT", `/api/projects/${P}/files/big.typ`, { cookie, json: { content } });
    expect(put.status).toBe(200);
    const get = await request(server, "GET", `/api/projects/${P}/files/big.typ`, { cookie });
    expect(get.json<{ content: string }>().content).toBe(content);
  });
});
