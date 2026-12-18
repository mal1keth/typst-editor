import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createUser, openDb, type Db } from "../../src/db.js";
import { request, type Res } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

const PASSWORD = "correct horse battery staple 1";
const HASH_2B_04 = "$2b$04$6d3Y2SBEnyNO35EyTqv86exRpdPdfksHIk1CBfHoNjVNW/uPrIG0m";
const TOO_MANY = { error: "Too many requests. Please try again later." };

let server: TestServer;
let db: Db;

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
});

afterAll(async () => {
  db?.close();
  await stopAll();
});

const post = (path: string, body: unknown, xff?: string, extra: Record<string, string> = {}) =>
  request(server, "POST", path, {
    json: body,
    headers: { ...(xff ? { "x-forwarded-for": xff } : {}), ...extra },
  });

const login = (email: string, xff?: string, password = "wrong-password") =>
  post("/api/auth/login", { email, password }, xff);

function expect429(res: Res, max: number): void {
  expect(res.status).toBe(429);
  expect(res.headers["content-type"]).toMatch(/application\/json/);
  expect(res.json()).toEqual(TOO_MANY);
  const n = Number(res.headers["retry-after"]);
  expect(Number.isInteger(n)).toBe(true);
  expect(n).toBeGreaterThanOrEqual(max - 60);
  expect(n).toBeLessThanOrEqual(max);
}

describe("login rate limit", () => {
  it("allows 10 attempts per IP in the window, then 429 with Retry-After", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await login(`u${i}@example.com`, "1.1.1.1")).status).toBe(401);
    }
    expect429(await login("another@example.com", "1.1.1.1"), 900);
  });

  it("keeps different IPs independent", async () => {
    for (let i = 0; i < 10; i++) await login(`a${i}@example.com`, "3.3.3.3");
    expect((await login("a@example.com", "3.3.3.3")).status).toBe(429);
    expect((await login("b@example.com", "4.4.4.4")).status).toBe(401);
  });

  it("limits attempts against one email across rotating IPs (normalised)", async () => {
    for (let i = 0; i < 10; i++) {
      const email = i % 2 ? "Victim@Example.com " : "victim@example.com";
      expect((await login(email, `10.0.0.${i}`)).status).toBe(401);
    }
    expect429(await login("VICTIM@example.com", "10.0.1.1"), 900);
    expect((await login("someone-else@example.com", "10.0.1.2")).status).toBe(401);
  });

  it("uses the right-most X-Forwarded-For entry (client-controlled prefixes are ignored)", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await login(`x${i}@example.com`, `spoof-${i}, 5.5.5.5`)).status).toBe(401);
    }
    expect((await login("x@example.com", "spoof-new, 5.5.5.5")).status).toBe(429);
  });

  it("prefers X-Real-IP over X-Forwarded-For when both are present", async () => {
    const attempt = (email: string, xff: string) =>
      post("/api/auth/login", { email, password: "wrong-password" }, xff, { "x-real-ip": "20.0.0.1" });
    for (let i = 0; i < 10; i++) {
      expect((await attempt(`rp${i}@example.com`, `30.0.0.${i}`)).status).toBe(401);
    }
    expect((await attempt("rp@example.com", "30.0.1.1")).status).toBe(429);
  });

  it("ignores a blank X-Real-IP and falls through to X-Forwarded-For", async () => {
    const attempt = (email: string, xff: string) =>
      post("/api/auth/login", { email, password: "wrong-password" }, xff, { "x-real-ip": "   " });
    for (let i = 0; i < 10; i++) {
      expect((await attempt(`bl${i}@example.com`, "40.0.0.1")).status).toBe(401);
    }
    expect((await attempt("bl@example.com", "40.0.0.1")).status).toBe(429);
    expect((await attempt("bl2@example.com", "40.0.0.2")).status).toBe(401);
  });

  it("keeps different X-Real-IP values in separate buckets", async () => {
    const attempt = (email: string, realIp: string) =>
      post("/api/auth/login", { email, password: "wrong-password" }, undefined, { "x-real-ip": realIp });
    for (let i = 0; i < 10; i++) {
      expect((await attempt(`ri${i}@example.com`, "50.0.0.1")).status).toBe(401);
    }
    expect((await attempt("ri@example.com", "50.0.0.1")).status).toBe(429);
    expect((await attempt("rj@example.com", "50.0.0.2")).status).toBe(401);
  });

  it("falls back to a shared bucket when no client IP is available", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await login(`n${i}@example.com`)).status).toBe(401);
    }
    expect((await login("n@example.com")).status).toBe(429);
  });

  it("does not stop the handler from reading the JSON body", async () => {
    const email = `ok-${randomUUID().slice(0, 8)}@example.com`;
    createUser(db, "OK", { authProvider: "email", email, passwordHash: HASH_2B_04 });
    const res = await login(email, "6.6.6.6", PASSWORD);
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  it("a request refused by one rule does not charge the other rule", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await login(`fill${i}@example.com`, "60.1.1.1")).status).toBe(401);
    }
    for (let i = 0; i < 5; i++) {
      expect((await login("budget@example.com", "60.1.1.1")).status).toBe(429);
    }
    for (let i = 0; i < 10; i++) {
      expect((await login("budget@example.com", `60.2.0.${i}`)).status).toBe(401);
    }
    expect((await login("budget@example.com", "60.2.1.1")).status).toBe(429);
  });
});
