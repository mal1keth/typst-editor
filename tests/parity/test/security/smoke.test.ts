import { existsSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createUser, openDb, type Db } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

let server: TestServer;
let db: Db | undefined;

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
});

afterAll(async () => {
  db?.close();
  await stopAll();
});

function theDb(): Db {
  if (!db) throw new Error("db not opened");
  return db;
}

async function waitForOutput(needle: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (server.output().includes(needle)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server output never contained ${needle}`);
}

describe("test harness", () => {
  it("uses a temp DATA_DIR, never apps/server/data", () => {
    const real = realpathSync(server.dataDir);
    expect(real.startsWith(realpathSync(tmpdir()))).toBe(true);
    expect(real).not.toMatch(/apps[/\\]server[/\\]data/);
    expect(existsSync(join(server.dataDir, "db.sqlite"))).toBe(true);
    expect(statSync(join(server.dataDir, "projects")).isDirectory()).toBe(true);
  });

  it("has an initialised schema", () => {
    const d = theDb();
    const id = createUser(d, "U", { authProvider: "local" });
    const row = d.prepare("SELECT id FROM users WHERE id=?").get(id) as { id: string } | undefined;
    expect(row?.id).toBe(id);

    const names = (
      d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as {
        name: string;
      }[]
    ).map((r) => r.name);
    for (const t of [
      "users",
      "projects",
      "project_files",
      "share_links",
      "collaborators",
      "edit_history",
      "edit_history_files",
    ]) {
      expect(names).toContain(t);
    }
  });

  it("serves /api/health", async () => {
    const res = await request(server, "GET", "/api/health");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.json()).toEqual({ ok: true });
  });
});

describe("request logging", () => {
  it("does not log /api/health", async () => {
    for (let i = 0; i < 3; i++) {
      expect((await request(server, "GET", "/api/health")).status).toBe(200);
    }
    expect((await request(server, "GET", "/api/does-not-exist")).status).toBe(404);
    await waitForOutput("/api/does-not-exist");
    expect(server.output()).not.toContain("/api/health");
  });

  it("still logs other requests", async () => {
    expect((await request(server, "GET", "/api/also-missing")).status).toBe(404);
    await waitForOutput("/api/also-missing");
  });
});
