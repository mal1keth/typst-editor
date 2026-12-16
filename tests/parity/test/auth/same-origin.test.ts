import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { createGuest, createProject, createUser, openDb, type Db } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

const REFUSED = { error: "Cross-site request refused" };

interface Route {
  name: string;
  path: string;
  body: () => unknown;
  allowed: number;
  limit?: number;
}

const guestRoute: Route = { name: "guest", path: "/api/auth/guest", body: () => undefined, allowed: 201, limit: 10 };
const loginRoute: Route = {
  name: "login",
  path: "/api/auth/login",
  body: () => ({ email: `victim-${randomUUID().slice(0, 8)}@example.com`, password: "wrong-password" }),
  allowed: 401,
  limit: 10,
};
const registerRoute: Route = {
  name: "register",
  path: "/api/auth/register",
  body: () => ({
    email: `new-${randomUUID().slice(0, 8)}@example.com`,
    password: "Str0ng-passw0rd!",
    displayName: "New",
  }),
  allowed: 201,
  limit: 10,
};
const logoutRoute: Route = { name: "logout", path: "/api/auth/logout", body: () => ({}), allowed: 200 };
const routes = [guestRoute, loginRoute, registerRoute, logoutRoute];

let ipSeq = 0;
function newIp(): string {
  ipSeq += 1;
  return `198.18.${ipSeq >> 8}.${ipSeq & 255}`;
}

let A: TestServer;
let db: Db;
let victimCookie: string;
let guestId: string;
let guestProject: string;
let guestCookie: string;

function send(route: Route, extra: Record<string, string>, ip: string = newIp(), server: TestServer = A) {
  const { cookie, ...headers } = extra;
  const body = route.body();
  return request(server, "POST", route.path, {
    ...(body !== undefined ? { json: body } : {}),
    headers: { "x-real-ip": ip, ...headers },
    cookie,
  });
}

function counts(): unknown {
  return db.prepare("SELECT (SELECT count(*) FROM users) AS u, (SELECT count(*) FROM projects) AS p").get();
}

beforeAll(async () => {
  A = await startServer();
  db = openDb(A);
  victimCookie = await authCookie(createUser(db, "Victim", { authProvider: "local" }));
  guestId = createGuest(db);
  guestProject = createProject(A, db, guestId, { "main.typ": "= G" });
  guestCookie = await authCookie(guestId);
});

afterAll(async () => {
  db?.close();
  await stopAll();
});

describe("same-origin rule on auth routes", () => {
  for (const R of routes) {
    it(`${R.name}: a cross-site request gets 403, sets no cookie and claims nothing`, async () => {
      const before = counts();
      const attempts: Array<Record<string, string>> = [
        { "sec-fetch-site": "cross-site" },
        { "sec-fetch-site": "same-site" },
        { "sec-fetch-site": "none" },
        { "sec-fetch-site": "cross-site", cookie: victimCookie },
        { "sec-fetch-site": "cross-site", origin: "http://localhost:5173" },
        { origin: "https://evil.example" },
        { origin: "null" },
        { origin: "https://evil.example", cookie: guestCookie },
        { "sec-fetch-site": "cross-site", cookie: guestCookie },
        { origin: `http://127.0.0.1:${A.port + 1}` },
      ];
      for (const extra of attempts) {
        const res = await send(R, extra);
        expect(res.status, `${R.path}: ${JSON.stringify(extra)}`).toBe(403);
        expect(res.json(), `${R.path}: ${JSON.stringify(extra)}`).toEqual(REFUSED);
        expect(res.setCookies, `${R.path}: ${JSON.stringify(extra)}`).toEqual([]);
      }
      expect(counts()).toEqual(before);
      const row = db.prepare("SELECT owner_id FROM projects WHERE id = ?").get(guestProject) as {
        owner_id: string;
      };
      expect(row.owner_id).toBe(guestId);
    }, 120_000);

    it(`${R.name}: same-origin and header-less requests reach the handler`, async () => {
      const allowed: Array<Record<string, string>> = [
        {},
        { "sec-fetch-site": "same-origin" },
        { "sec-fetch-site": "same-origin", origin: "https://evil.example" },
        { origin: "http://localhost:5173" },
        { origin: "https://editor.example", host: "editor.example" },
        { origin: `http://127.0.0.1:${A.port}` },
      ];
      for (const extra of allowed) {
        const res = await send(R, extra);
        expect(res.status, `${R.path}: ${JSON.stringify(extra)}`).toBe(R.allowed);
      }
    }, 120_000);

    const limit = R.limit;
    if (limit !== undefined) {
      it(`${R.name}: refused cross-site requests do not use up the rate limit`, async () => {
        const ip = newIp();
        for (let i = 0; i <= limit; i++) {
          const extra: Record<string, string> =
            i % 2 ? { origin: "https://evil.example" } : { "sec-fetch-site": "cross-site" };
          expect((await send(R, extra, ip)).status, `${R.path}: refused #${i}`).toBe(403);
        }
        for (let i = 0; i < limit; i++) {
          expect((await send(R, { "sec-fetch-site": "same-origin" }, ip)).status, `${R.path}: allowed #${i}`).toBe(
            R.allowed,
          );
        }
        expect((await send(R, {}, ip)).status).toBe(429);
      }, 120_000);
    }
  }

  it("set-password does not apply the same-origin rule", async () => {
    const res = await request(A, "POST", "/api/auth/set-password", {
      json: { password: "short" },
      cookie: victimCookie,
      headers: { "sec-fetch-site": "cross-site", "x-real-ip": newIp() },
    });
    expect(res.status).toBe(400);
    expect(res.json()).toEqual({ error: "Password must be at least 8 characters" });
  });

  it("CORS_ORIGIN is the trusted origin", async () => {
    const B = await startServer({ env: { CORS_ORIGIN: "https://app.example" } });
    const ok = await send(logoutRoute, { origin: "https://app.example" }, newIp(), B);
    expect(ok.status).toBe(200);
    const refused = await send(logoutRoute, { origin: "http://localhost:5173" }, newIp(), B);
    expect(refused.status).toBe(403);
    expect(refused.json()).toEqual(REFUSED);
  });
});
