import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { request } from "../../src/http.js";
import { TARGET } from "../../src/target.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

const ALLOWED = "http://localhost:5173";
const OTHER_APP = "https://app.example";
const EVIL = "https://evil.example";
const PREFLIGHT_PATH = "/api/projects/some-id/files/main.typ";

let a: TestServer;
let b: TestServer;
let c: TestServer;

beforeAll(async () => {
  [a, b, c] = await Promise.all([
    startServer(),
    startServer({ env: { CORS_ORIGIN: OTHER_APP } }),
    startServer({ env: { CORS_ORIGIN: `${OTHER_APP}/` } }),
  ]);
});

afterAll(async () => {
  await stopAll();
});

function tokens(h: string | undefined): string[] {
  return (h ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function preflight(origin: string) {
  return request(a, "OPTIONS", PREFLIGHT_PATH, {
    headers: {
      origin,
      "access-control-request-method": "PUT",
      "access-control-request-headers": "content-type",
    },
  });
}

describe("CORS headers", () => {
  it("an allowed Origin gets Access-Control-Allow-Origin and credentials", async () => {
    const res = await request(a, "GET", "/api/health", { headers: { origin: ALLOWED } });
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe(ALLOWED);
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
    expect(tokens(res.headers["vary"])).toContain("origin");
  });

  it("any other Origin gets no Access-Control-Allow-Origin", async () => {
    const res = await request(a, "GET", "/api/health", { headers: { origin: EVIL } });
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("a request without Origin gets no Access-Control-Allow-Origin", async () => {
    const res = await request(a, "GET", "/api/health");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("error responses carry the CORS headers too", async () => {
    const res = await request(a, "GET", "/api/auth/me", { headers: { origin: ALLOWED } });
    expect(res.status).toBe(401);
    expect(res.headers["access-control-allow-origin"]).toBe(ALLOWED);
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
  });

  it("a preflight from the allowed origin is answered before routing and auth", async () => {
    const res = await preflight(ALLOWED);
    expect(res.status).toBe(204);
    expect(res.body.length).toBe(0);
    expect(res.headers["access-control-allow-origin"]).toBe(ALLOWED);
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
    expect(new Set(tokens(res.headers["access-control-allow-methods"]))).toEqual(
      new Set(["get", "head", "put", "post", "delete", "patch"]),
    );
    expect(tokens(res.headers["access-control-allow-headers"])).toContain("content-type");
  });

  it("a preflight from another origin gets no Access-Control-Allow-Origin", async () => {
    const res = await preflight(EVIL);
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("CORS_ORIGIN sets the allowed origin", async () => {
    const ok = await request(b, "GET", "/api/health", { headers: { origin: OTHER_APP } });
    expect(ok.headers["access-control-allow-origin"]).toBe(OTHER_APP);
    const no = await request(b, "GET", "/api/health", { headers: { origin: ALLOWED } });
    expect(no.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

// Followups bug 7: Node compares CORS_ORIGIN as written, so a trailing slash never matches a browser's Origin;
// Rust normalises it at start (D-431). Node's expectations are kept as they are.
describe("CORS_ORIGIN with a trailing slash", () => {
  it("matches the Origin without the slash on Rust only", async () => {
    const res = await request(c, "GET", "/api/health", { headers: { origin: OTHER_APP } });
    expect(res.status).toBe(200);
    if (TARGET === "node") expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    else expect(res.headers["access-control-allow-origin"]).toBe(OTHER_APP);
  });

  it("is the trusted origin of the same-origin check on Rust only", async () => {
    const res = await request(c, "POST", "/api/auth/logout", {
      json: {},
      headers: { origin: OTHER_APP, "x-real-ip": "198.18.250.1" },
    });
    if (TARGET === "node") {
      expect(res.status).toBe(403);
      expect(res.json()).toEqual({ error: "Cross-site request refused" });
    } else {
      expect(res.status).toBe(200);
    }
  });
});
