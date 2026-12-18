// Rust only (D-443.5, D-444.5): zip import checks the account quota, the project count and the path limit.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { createProject, createUser, openDb, type Db } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import { makeZip, type ZipEntry } from "../../src/zip.js";

const MB = 1024 * 1024;
const QUOTA = {
  error:
    "Storage limit reached: your documents and their edit history can use up to 1 MB. Delete documents you no longer need to free space.",
  code: "quota_exceeded",
};
const PROJECT_LIMIT = {
  error: "You have reached the limit of 1 documents. Delete some to create more.",
  code: "project_limit",
};

describe.skipIf(TARGET !== "rust")("zip import checks the quota, the project count and the path limit", () => {
  let a: TestServer;
  let b: TestServer;
  let dbA: Db;
  let dbB: Db;

  beforeAll(async () => {
    [a, b] = await Promise.all([
      startServer({ env: { ACCOUNT_QUOTA_MB: "1", QUOTA_LAND_WITHIN_MS: "1500" } }),
      startServer({ env: { ACCOUNT_MAX_PROJECTS: "1" } }),
    ]);
    dbA = openDb(a);
    dbB = openDb(b);
  }, 90_000);

  afterAll(async () => {
    dbA?.close();
    dbB?.close();
    await stopAll();
  });

  const importZip = (s: TestServer, cookie: string, entries: ZipEntry[]) =>
    request(s, "POST", "/api/projects/import-zip", {
      cookie,
      headers: { "content-type": "application/zip" },
      body: makeZip(entries),
    });
  const count = (db: Db, owner: string) =>
    (db.prepare("SELECT count(*) AS n FROM projects WHERE owner_id = ?").get(owner) as { n: number }).n;
  const small: ZipEntry[] = [{ name: "main.typ", data: "= Hi\n" }];

  it("an archive with 2 MB of content is 413 and creates no project", async () => {
    const u = createUser(dbA, "Importer");
    const cookie = await authCookie(u);
    const r = await importZip(a, cookie, [
      { name: "main.typ", data: "= Hi\n" },
      { name: "big.bin", data: Buffer.alloc(2 * MB, 1) },
    ]);
    expect(r.status).toBe(413);
    expect(r.json()).toEqual(QUOTA);
    expect(count(dbA, u)).toBe(0);
  });

  it("a small archive imports", async () => {
    const u = createUser(dbA, "Importer");
    const cookie = await authCookie(u);
    const r = await importZip(a, cookie, small);
    expect(r.status).toBe(201);
    expect(count(dbA, u)).toBe(1);
  });

  it("a 33-segment path is 400 Path too long and creates no project", async () => {
    const u = createUser(dbA, "Importer");
    const cookie = await authCookie(u);
    const deep = Array.from({ length: 32 }, (_, i) => `d${i}`).join("/") + "/f.txt";
    const r = await importZip(a, cookie, [{ name: "main.typ", data: "= Hi\n" }, { name: deep, data: "x" }]);
    expect(r.status).toBe(400);
    expect(r.json()).toEqual({ error: "Path too long" });
    expect(count(dbA, u)).toBe(0);
  });

  it("ACCOUNT_MAX_PROJECTS refuses an import with 403 project_limit and writes nothing", async () => {
    const u = createUser(dbB, "Importer");
    const cookie = await authCookie(u);
    createProject(b, dbB, u);
    const r = await importZip(b, cookie, small);
    expect(r.status).toBe(403);
    expect(r.json()).toEqual(PROJECT_LIMIT);
    expect(count(dbB, u)).toBe(1);
  });
});
