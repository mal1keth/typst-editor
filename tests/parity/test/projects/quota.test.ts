// Rust only (D-440): the per-account disk quota and the free-disk guard on HTTP writes. Node has neither.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import {
  addCollaborator,
  createProject,
  createGuest,
  createUser,
  openDb,
  projectDir,
  type Db,
} from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";

const MIB = 1024 * 1024;
const QUOTA = {
  error: "Storage limit reached: your documents and their edit history can use up to 1 MB. Delete documents you no longer need to free space.",
  code: "quota_exceeded",
};
const DISK_FULL = {
  error: "The server is low on disk space, so nothing new can be saved right now. Try again later.",
  code: "disk_full",
};
const PROJECT_LIMIT = {
  error: "You have reached the limit of 2 documents. Delete some to create more.",
  code: "project_limit",
};

describe.skipIf(TARGET !== "rust")("account quota and free-disk guard", () => {
  let T: string;
  let a: TestServer;
  let b: TestServer;
  let c: TestServer;
  let dbA: Db;
  let dbB: Db;
  let dbC: Db;

  beforeAll(async () => {
    T = mkdtempSync(join(tmpdir(), "parity-quota-"));
    const tpl = join(T, "templates", "quota-tpl");
    mkdirSync(tpl, { recursive: true });
    writeFileSync(
      join(tpl, "template.json"),
      JSON.stringify({ name: "Quota template", category: "internal", description: "d", order: 1, updated: "2026-12" }),
    );
    writeFileSync(join(tpl, "main.typ"), "= T\n");
    [a, b, c] = await Promise.all([
      startServer({ env: { ACCOUNT_QUOTA_MB: "1", QUOTA_LAND_WITHIN_MS: "1500", TEMPLATES_DIR: join(T, "templates") } }),
      startServer({ env: { MIN_FREE_DISK_MB: "999999999", QUOTA_LAND_WITHIN_MS: "1500" } }),
      startServer({ env: { ACCOUNT_MAX_PROJECTS: "2", TEMPLATES_DIR: join(T, "templates") } }),
    ]);
    dbA = openDb(a);
    dbB = openDb(b);
    dbC = openDb(c);
  }, 90_000);

  afterAll(async () => {
    dbA?.close();
    dbB?.close();
    dbC?.close();
    await stopAll();
    if (T) rmSync(T, { recursive: true, force: true });
  });

  const onDisk = (s: TestServer, p: string, path: string) => existsSync(join(projectDir(s, p), path));
  const put = (s: TestServer, cookie: string, p: string, path: string, content: string) =>
    request(s, "PUT", `/api/projects/${p}/files/${path}`, { cookie, json: { content } });
  const createIn = (s: TestServer, cookie: string, body: unknown) =>
    request(s, "POST", "/api/projects", { cookie, json: body });

  it("PUT up to the quota passes; one byte more is 413 and writes nothing", async () => {
    // D-444.4/.5: usage counts every file as max(size, 4096). main.typ ("= Q") counts 4096 and the project folder
    // itself does not count. A new non-text file of length L costs L + 4096 (no history doubling, one new block).
    // The write passes while 4096 + L + 4096 <= MIB, so the largest L is MIB - 8192; one byte more is refused.
    const L = MIB - 8192;
    const u = createUser(dbA, "U");
    const cookie = await authCookie(u);
    const P = createProject(a, dbA, u, { "main.typ": "= Q" });
    expect((await put(a, cookie, P, "big.bin", "x".repeat(L))).status).toBe(200);
    // A fresh account and project in the same state: one byte more does not fit.
    const u2 = createUser(dbA, "U2");
    const cookie2 = await authCookie(u2);
    const P2 = createProject(a, dbA, u2, { "main.typ": "= Q" });
    const r = await put(a, cookie2, P2, "big.bin", "x".repeat(L + 1));
    expect(r.status).toBe(413);
    expect(r.json()).toEqual(QUOTA);
    expect(onDisk(a, P2, "big.bin")).toBe(false);
  });

  it("a write that does not grow the account passes at the quota", async () => {
    // The only file is 1 MiB, so usage is exactly the quota (no main.typ). Non-text rewrites have no history
    // doubling, so a rewrite that is not longer than the old file grows nothing (D-440.4a).
    const u = createUser(dbA, "U");
    const cookie = await authCookie(u);
    const P = createProject(a, dbA, u, { "big.bin": "x".repeat(MIB) });
    expect((await put(a, cookie, P, "big.bin", "z".repeat(MIB))).status).toBe(200);
    expect((await put(a, cookie, P, "big.bin", "z".repeat(MIB - 10))).status).toBe(200);
    const r = await put(a, cookie, P, "one.bin", "a");
    expect(r.status).toBe(413);
    expect(r.json()).toEqual(QUOTA);
    // D-444.4: a same-length TEXT rewrite at the quota is refused: its history entry counts as growth.
    const u2 = createUser(dbA, "U2");
    const cookie2 = await authCookie(u2);
    const P2 = createProject(a, dbA, u2, { "t.txt": "x".repeat(MIB) });
    const t = await put(a, cookie2, P2, "t.txt", "z".repeat(MIB));
    expect(t.status).toBe(413);
    expect(t.json()).toEqual(QUOTA);
  });

  it("usage counts every project the account owns", async () => {
    const u = createUser(dbA, "U");
    const cookie = await authCookie(u);
    createProject(a, dbA, u, { "a.bin": Buffer.alloc(700 * 1024, "a") });
    const second = createProject(a, dbA, u, { "main.typ": "= x" });
    const r = await put(a, cookie, second, "b.txt", "b".repeat(400 * 1024));
    expect(r.status).toBe(413);
    expect(r.json()).toEqual(QUOTA);
  });

  it("POST /files: content counts; an empty file and a folder cost 4 KiB each (D-444.5)", async () => {
    const u = createUser(dbA, "U");
    const cookie = await authCookie(u);
    const P = createProject(a, dbA, u, { "big.bin": Buffer.alloc(MIB, "a") });
    const base = `/api/projects/${P}/files`;
    const r = await request(a, "POST", base, { cookie, json: { path: "c.txt", content: "c" } });
    expect(r.status).toBe(413);
    expect(r.json()).toEqual(QUOTA);
    expect(onDisk(a, P, "c.txt")).toBe(false);
    // At the quota an empty file and an empty folder each cost one 4096-byte block: refused.
    const ef = await request(a, "POST", base, { cookie, json: { path: "empty.typ" } });
    expect(ef.status).toBe(413);
    expect(ef.json()).toEqual(QUOTA);
    const ed = await request(a, "POST", base, { cookie, json: { path: "dir", isDirectory: true } });
    expect(ed.status).toBe(413);
    expect(ed.json()).toEqual(QUOTA);
    expect(onDisk(a, P, "empty.typ")).toBe(false);
    expect(onDisk(a, P, "dir")).toBe(false);
    // With 8 KiB of room left (usage MIB - 8192) both pass: 4096 + 4096 reaches the quota exactly.
    const u2 = createUser(dbA, "U2");
    const cookie2 = await authCookie(u2);
    const P2 = createProject(a, dbA, u2, { "big.bin": Buffer.alloc(MIB - 8192, "a") });
    const base2 = `/api/projects/${P2}/files`;
    expect((await request(a, "POST", base2, { cookie: cookie2, json: { path: "empty.typ" } })).status).toBe(201);
    expect((await request(a, "POST", base2, { cookie: cookie2, json: { path: "dir", isDirectory: true } })).status).toBe(201);
  });

  it("creating a project is refused when the starter document does not fit", async () => {
    const u = createUser(dbA, "U");
    const cookie = await authCookie(u);
    createProject(a, dbA, u, { "big.bin": Buffer.alloc(MIB - 5, "a") });
    const r = await createIn(a, cookie, { name: "New" });
    expect(r.status).toBe(413);
    expect(r.json()).toEqual(QUOTA);
    const row = dbA.prepare("SELECT count(*) AS n FROM projects WHERE owner_id = ?").get(u) as { n: number };
    expect(row.n).toBe(1);
  });

  it("a collaborator's write counts against the owner", async () => {
    const o = createUser(dbA, "Owner");
    const z = createUser(dbA, "Z");
    const P = createProject(a, dbA, o, { "big.bin": Buffer.alloc(MIB - 100, "a") });
    addCollaborator(dbA, P, z, "write");
    const cookie = await authCookie(z);
    const r = await put(a, cookie, P, "z.txt", "z".repeat(200));
    expect(r.status).toBe(413);
    expect(r.json()).toEqual(QUOTA);
    expect((await createIn(a, cookie, { name: "Mine" })).status).toBe(201);
  });

  it("deleting a file frees space within two seconds", async () => {
    const u = createUser(dbA, "U");
    const cookie = await authCookie(u);
    const P = createProject(a, dbA, u, { "big.bin": Buffer.alloc(MIB, "a") });
    expect((await put(a, cookie, P, "s.txt", "s")).status).toBe(413);
    expect((await request(a, "DELETE", `/api/projects/${P}/files/big.bin`, { cookie })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 2500));
    // D-443.1: history counts too; clear it so this row checks the file-byte rule alone
    dbA.prepare("DELETE FROM edit_history WHERE project_id = ?").run(P);
    expect((await put(a, cookie, P, "s.txt", "s")).status).toBe(200);
  }, 20_000);

  it("edit history counts against the quota (D-443.1)", async () => {
    const u = createUser(dbA, "U");
    const cookie = await authCookie(u);
    // Varied text so each replacement diff really holds roughly the old and new text.
    // S = 100 KB: a replacement diff holds the old and the new text (about 200 KB), under the 256 KiB per-row
    // cap of D-445, so it is stored. D-446.5 prices a text replacement at new + min(old + new, 256 KiB) =
    // 100000 + 200000 = 300000, minus the 100000 replaced: the cached usage grows by 200000 per replacement.
    // 104096 after the seed measurement (h.txt plus the 4096 of main.typ), 904096 after four replacements, so
    // each fits under 1 MiB (1048576); a fifth (1104096) would not, so there are four. A 230 KB text write
    // costs 464096, so the cached figure says over; it is older than 2 s, so the walk measures again: files
    // 104096 plus four history entries of about 200 KB is far over the quota, while the files alone
    // (104096 + 230000) would fit, so only history makes it a 413.
    const S = 100 * 1000;
    const text = (seed: string) => {
      let out = "";
      for (let i = 0; out.length < S; i++) out += `${seed}${i * 7919 + seed.length}\n`;
      return out.slice(0, S);
    };
    // The seed file goes in on disk, so no write has measured the account yet (D-440.4: growth adds file bytes
    // to the cached usage, history bytes only enter at a measurement); the replacements do not grow the files.
    const P = createProject(a, dbA, u, { "main.typ": "= H", "h.txt": text("alpha-") });
    for (const seed of ["bravo-", "charlie-", "delta-", "echo-"]) {
      expect((await put(a, cookie, P, "h.txt", text(seed))).status).toBe(200);
    }
    const files = statSync(join(projectDir(a, P), "h.txt")).size + statSync(join(projectDir(a, P), "main.typ")).size;
    expect(files).toBeLessThan(MIB);
    await new Promise((r) => setTimeout(r, 2500));
    const r = await put(a, cookie, P, "new.txt", "0123456789".repeat(23000));
    expect(r.status).toBe(413);
    expect(r.json()).toEqual(QUOTA);
  }, 20_000);

  it("deleting a document frees its files and its history within two seconds (D-443.1)", async () => {
    // Text files of 150 KB cost 300096 each (doubled, plus one block); with the two main.typ files (4096 each)
    // three of them reach 920480 <= 1048576 and a fourth (1224576) does not fit.
    const S = 150 * 1000;
    const u = createUser(dbA, "U");
    const cookie = await authCookie(u);
    createProject(a, dbA, u, { "main.typ": "= keep" });
    const second = createProject(a, dbA, u, { "main.typ": "= x" });
    expect((await put(a, cookie, second, "f1.txt", "a".repeat(S))).status).toBe(200);
    expect((await put(a, cookie, second, "f2.txt", "b".repeat(S))).status).toBe(200);
    expect((await put(a, cookie, second, "f3.txt", "c".repeat(S))).status).toBe(200);
    const refused = await put(a, cookie, second, "f4.txt", "d".repeat(S));
    expect(refused.status).toBe(413);
    expect((await request(a, "DELETE", `/api/projects/${second}`, { cookie })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 2500));
    const keep = dbA.prepare("SELECT id FROM projects WHERE owner_id = ?").get(u) as { id: string };
    expect((await put(a, cookie, keep.id, "f4.txt", "d".repeat(S))).status).toBe(200);
  }, 20_000);

  it("folders cost space: 300 empty folders are refused before the 300th (D-444.5)", async () => {
    const u = createUser(dbA, "U");
    const cookie = await authCookie(u);
    const P = createProject(a, dbA, u, { "main.typ": "= F" });
    const base = `/api/projects/${P}/files`;
    let refusedAt = -1;
    for (let i = 0; i < 300; i++) {
      const r = await request(a, "POST", base, { cookie, json: { path: `d${i}`, isDirectory: true } });
      if (r.status === 413) {
        expect(r.json()).toEqual(QUOTA);
        refusedAt = i;
        break;
      }
      expect(r.status).toBe(201);
    }
    expect(refusedAt).toBeGreaterThan(0);
    expect(refusedAt).toBeLessThan(299);
  }, 60_000);

  it("a path of 33 segments is 400 Path too long (D-444.5)", async () => {
    const u = createUser(dbA, "U");
    const cookie = await authCookie(u);
    const P = createProject(a, dbA, u, { "main.typ": "= P" });
    const r = await put(a, cookie, P, `${Array.from({ length: 32 }, () => "d").join("/")}/f.txt`, "x");
    expect(r.status).toBe(400);
    expect(r.json()).toEqual({ error: "Path too long" });
  });

  it("deleting a 400 KB text file frees its space; its history entry has no diff (D-444.3)", async () => {
    const u = createUser(dbA, "U");
    const cookie = await authCookie(u);
    const P = createProject(a, dbA, u, { "main.typ": "= D" });
    expect((await put(a, cookie, P, "a.txt", "a".repeat(400 * 1000))).status).toBe(200);
    expect((await put(a, cookie, P, "b.txt", "b".repeat(100 * 1000))).status).toBe(200);
    const refused = await put(a, cookie, P, "c.txt", "c".repeat(300 * 1000));
    expect(refused.status).toBe(413);
    expect((await request(a, "DELETE", `/api/projects/${P}/files/a.txt`, { cookie })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 2500));
    expect((await put(a, cookie, P, "c.txt", "c".repeat(300 * 1000))).status).toBe(200);
  }, 20_000);

  it("copying a template counts against the copier's quota", async () => {
    const u = createUser(dbA, "U");
    const cookie = await authCookie(u);
    createProject(a, dbA, u, { "big.bin": Buffer.alloc(MIB - 2, "a") });
    const headers = { "sec-fetch-site": "same-origin" };
    const r = await request(a, "POST", "/api/templates/quota-tpl/copy", { cookie, headers });
    expect(r.status).toBe(413);
    expect(r.json()).toEqual(QUOTA);
    const row = dbA.prepare("SELECT count(*) AS n FROM projects WHERE owner_id = ?").get(u) as { n: number };
    expect(row.n).toBe(1);
    const fresh = await authCookie(createUser(dbA, "Fresh"));
    expect((await request(a, "POST", "/api/templates/quota-tpl/copy", { cookie: fresh, headers })).status).toBe(201);
  });

  it("a growing write is 507 while free disk is below MIN_FREE_DISK_MB", async () => {
    const u = createUser(dbB, "U");
    const cookie = await authCookie(u);
    const P = createProject(b, dbB, u, { "a.typ": "hello" });
    const r = await put(b, cookie, P, "a.typ", "hello world");
    expect(r.status).toBe(507);
    expect(r.json()).toEqual(DISK_FULL);
    expect(readFileSync(join(projectDir(b, P), "a.typ"), "utf8")).toBe("hello");
    const n = await createIn(b, cookie, { name: "N" });
    expect(n.status).toBe(507);
    expect(n.json()).toEqual(DISK_FULL);
  });

  it("a write that does not grow passes", async () => {
    const u = createUser(dbB, "U");
    const cookie = await authCookie(u);
    const P = createProject(b, dbB, u, { "a.typ": "hello" });
    expect((await put(b, cookie, P, "a.typ", "hi")).status).toBe(200);
  });

  it("ACCOUNT_MAX_PROJECTS refuses a third project and a template copy; guests are unaffected", async () => {
    const u = createUser(dbC, "U");
    const cookie = await authCookie(u);
    createProject(c, dbC, u);
    createProject(c, dbC, u);
    const count = () => (dbC.prepare("SELECT count(*) AS n FROM projects WHERE owner_id = ?").get(u) as { n: number }).n;
    const r = await createIn(c, cookie, { name: "Third" });
    expect(r.status).toBe(403);
    expect(r.json()).toEqual(PROJECT_LIMIT);
    const headers = { "sec-fetch-site": "same-origin" };
    const t = await request(c, "POST", "/api/templates/quota-tpl/copy", { cookie, headers });
    expect(t.status).toBe(403);
    expect(t.json()).toEqual(PROJECT_LIMIT);
    expect(count()).toBe(2);
    const g = createGuest(dbC);
    const gCookie = await authCookie(g);
    createProject(c, dbC, g);
    createProject(c, dbC, g);
    expect((await createIn(c, gCookie, { name: "Guest third" })).status).toBe(201);
  });
});

describe.skipIf(TARGET === "rust")("path length (D-444.5)", () => {
  it("Node accepts a path of 33 segments; only Rust limits it", async () => {
    const s = await startServer();
    const d = openDb(s);
    try {
      const u = createUser(d, "U");
      const cookie = await authCookie(u);
      const P = createProject(s, d, u, { "main.typ": "= P" });
      const path = `${Array.from({ length: 32 }, () => "d").join("/")}/f.txt`;
      expect((await request(s, "PUT", `/api/projects/${P}/files/${path}`, { cookie, json: { content: "x" } })).status).toBe(200);
    } finally {
      d.close();
    }
  }, 60_000);
});
