import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { createGuest, createProject, createUser, openDb, type Db } from "../../src/db.js";
import { cookies, request, type Res } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

const MAIN = '#import "lib.typ": *\n= Invoice';
const REFUSED = { error: "Cross-site request refused" };
const TOO_MANY = { error: "Too many new documents from your network. Try again later or sign in." };
const GUEST_CREATE_IP_LIMIT = 10;
const THIRTY_DAYS_S = 2592000;

let server: TestServer;
let db: Db;
let owner: string;
let n = 0;
let ipN = 0;

function newIp(): string {
  ipN++;
  return "10.4." + Math.floor(ipN / 250) + "." + ((ipN % 250) + 1);
}

function makeTemplate(
  files: Record<string, string> = { "main.typ": MAIN, "lib.typ": "#let x = 1" },
  isTemplate = true,
): { id: string; slug: string; name: string } {
  n++;
  const slug = "tpl-" + n;
  const name = "Template " + n;
  const id = createProject(server, db, owner, files, {
    name,
    isTemplate,
    templateSlug: slug,
    templateCategory: "legal",
    templateDescription: "Description " + n,
    templateOrder: n,
    templateUpdated: "2026-12",
  });
  const ins = db.prepare(
    "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) VALUES (?, ?, ?, 0, ?)",
  );
  for (const [path, content] of Object.entries(files)) {
    ins.run(randomUUID(), id, path, Buffer.byteLength(content));
  }
  return { id, slug, name };
}

function copy(slug: string, opts: { cookie?: string; ip?: string } = {}): Promise<Res> {
  return request(server, "POST", "/api/templates/" + slug + "/copy", {
    cookie: opts.cookie,
    headers: { "x-real-ip": opts.ip ?? newIp() },
  });
}

function startGuest(opts: { ip: string; cookie?: string }): Promise<Res> {
  return request(server, "POST", "/api/auth/guest", {
    cookie: opts.cookie,
    headers: { "x-real-ip": opts.ip },
  });
}

function sessionCookie(res: Res): string | null {
  for (const line of res.setCookies) {
    if (!line.startsWith("token=")) continue;
    const value = line.split(";")[0]?.slice("token=".length) ?? "";
    if (value !== "") return "token=" + value;
  }
  return null;
}

function guestCount(): number {
  const r = db.prepare("SELECT COUNT(*) AS n FROM users WHERE auth_provider='guest'").get() as { n: number };
  return r.n;
}

function count(table: "users" | "projects"): number {
  const r = db.prepare("SELECT COUNT(*) AS n FROM " + table).get() as { n: number };
  return r.n;
}

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
  owner = createUser(db, "Template owner");
});

afterAll(async () => {
  db.close();
  await stopAll();
});

describe("copying a template", () => {
  it("POST /api/auth/guest creates one guest session, reuses an existing session, and shares the per-IP limit with copy", async () => {
    const ip = newIp();
    const guestsBefore = guestCount();

    const created = await startGuest({ ip });
    expect(created.status).toBe(201);
    const cookie = sessionCookie(created);
    expect(cookie).not.toBeNull();
    expect(cookies(created).get("token")?.attrs["max-age"]).toBe(String(THIRTY_DAYS_S));
    const body = created.json<Record<string, unknown>>();
    expect(guestCount()).toBe(guestsBefore + 1);

    const me = await request(server, "GET", "/api/auth/me", { cookie: cookie ?? undefined });
    expect(body).toEqual(me.json());
    expect(body).toMatchObject({ isGuest: true, authProvider: "guest", displayName: "Guest" });

    const again = await startGuest({ ip, cookie: cookie ?? undefined });
    expect(again.status).toBe(200);
    expect(again.json()).toEqual(body);
    expect(guestCount()).toBe(guestsBefore + 1);

    const user = createUser(db, "Real");
    const real = await startGuest({ ip, cookie: await authCookie(user) });
    expect(real.status).toBe(200);
    expect(real.json()).toMatchObject({ id: user, isGuest: false });

    const gone = createGuest(db);
    const stale = await authCookie(gone);
    db.prepare("DELETE FROM users WHERE id=?").run(gone);
    const replaced = await startGuest({ ip, cookie: stale });
    expect(replaced.status).toBe(201);
    expect(replaced.json<{ id: string }>().id).not.toBe(gone);

    const t = makeTemplate();
    for (let i = 2; i < GUEST_CREATE_IP_LIMIT; i++) {
      const res = i % 2 ? await copy(t.slug, { ip }) : await startGuest({ ip });
      expect(res.status).toBe(201);
    }
    const blockedStart = await startGuest({ ip });
    expect(blockedStart.status).toBe(429);
    expect(blockedStart.json()).toEqual(TOO_MANY);
    expect(Number(blockedStart.headers["retry-after"])).toBeGreaterThan(0);
    expect((await copy(t.slug, { ip })).status).toBe(429);

    expect((await startGuest({ ip, cookie: cookie ?? undefined })).status).toBe(200);
  });
});

describe("failure and cross-site safety", () => {
  const name = "copy";
  const send = (headers: Record<string, string>, slug: string): Promise<Res> =>
    request(server, "POST", "/api/templates/" + slug + "/copy", { headers });

  it(name + ": a cross-site request is refused before any side effect", async () => {
    const t = makeTemplate();
    const victim = await authCookie(createUser(db, "Victim"));
    const usersBefore = count("users");
    const projectsBefore = count("projects");

    const attempts: Array<Record<string, string>> = [
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { "sec-fetch-site": "cross-site", cookie: victim },
      { "sec-fetch-site": "cross-site", origin: "http://localhost:5173" },
      { origin: "https://evil.example" },
      { origin: "null" },
      { origin: "https://evil.example", cookie: victim },
    ];
    for (const extra of attempts) {
      const res = await send({ "x-real-ip": newIp(), ...extra }, t.slug);
      expect(res.status, JSON.stringify(extra)).toBe(403);
      expect(res.json()).toEqual(REFUSED);
      expect(res.setCookies).toEqual([]);
    }
    expect(count("users")).toBe(usersBefore);
    expect(count("projects")).toBe(projectsBefore);
  });

  it(name + ": same-origin and header-less requests are allowed", async () => {
    const t = makeTemplate();
    const allowed: Array<Record<string, string>> = [
      {},
      { "sec-fetch-site": "same-origin" },
      { "sec-fetch-site": "same-origin", origin: "https://evil.example" },
      { origin: "http://localhost:5173" },
      { origin: "https://editor.example", host: "editor.example" },
    ];
    for (const extra of allowed) {
      const res = await send({ "x-real-ip": newIp(), ...extra }, t.slug);
      expect(res.status, JSON.stringify(extra)).toBe(201);
      expect(sessionCookie(res)).not.toBeNull();
    }
  });

  it(name + ": refused cross-site requests do not use up the per-IP guest quota", async () => {
    const t = makeTemplate();
    const ip = newIp();
    for (let i = 0; i <= GUEST_CREATE_IP_LIMIT; i++) {
      expect((await send({ "x-real-ip": ip, "sec-fetch-site": "cross-site" }, t.slug)).status).toBe(403);
    }
    for (let i = 0; i < GUEST_CREATE_IP_LIMIT; i++) {
      expect((await send({ "x-real-ip": ip, "sec-fetch-site": "same-origin" }, t.slug)).status).toBe(201);
    }
    expect((await send({ "x-real-ip": ip }, t.slug)).status).toBe(429);
  });
});
