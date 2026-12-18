// Rust only (D-443.5): upload and duplicate check the account quota. Node has neither route.
//
// Arithmetic (ACCOUNT_QUOTA_MB=1, so 1048576 bytes): write_cost counts a non-text file's bytes once and
// every new file or folder at least 4096 bytes (one block).
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { createProject, createUser, openDb, projectDir, type Db } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";

const KB = 1024;
const MB = 1024 * KB;
const QUOTA = {
  error:
    "Storage limit reached: your documents and their edit history can use up to 1 MB. Delete documents you no longer need to free space.",
  code: "quota_exceeded",
};

describe.skipIf(TARGET !== "rust")("upload and duplicate check the account quota", () => {
  let server: TestServer;
  let db: Db;

  beforeAll(async () => {
    server = await startServer({ env: { ACCOUNT_QUOTA_MB: "1", QUOTA_LAND_WITHIN_MS: "1500" } });
    db = openDb(server);
  }, 90_000);

  afterAll(async () => {
    db?.close();
    await stopAll();
  });

  const bin = (n: number) => Buffer.alloc(n, 1);
  async function fresh(files: Record<string, string | Buffer>) {
    const user = createUser(db, "Quota owner");
    const cookie = await authCookie(user);
    return { cookie, id: createProject(server, db, user, files) };
  }
  const onDisk = (id: string, f: string) => existsSync(join(projectDir(server, id), f));

  it("an upload of 2 MB of non-text bytes is 413 and writes nothing", async () => {
    // 2 MB + 4096 for the new file > 1 MB.
    const { cookie, id } = await fresh({ "main.typ": "= Hi\n" });
    const r = await request(server, "PUT", `/api/projects/${id}/upload/big.bin`, { cookie, body: bin(2 * MB) });
    expect(r.status).toBe(413);
    expect(r.json()).toEqual(QUOTA);
    expect(onDisk(id, "big.bin")).toBe(false);
  });

  it("an upload of 100 KB passes", async () => {
    // 100 KB + 4096 is well under 1 MB.
    const { cookie, id } = await fresh({ "main.typ": "= Hi\n" });
    const r = await request(server, "PUT", `/api/projects/${id}/upload/ok.bin`, { cookie, body: bin(100 * KB) });
    expect(r.status).toBe(201);
    expect(onDisk(id, "ok.bin")).toBe(true);
  });

  it("a duplicate that does not fit is 413 and creates no copy", async () => {
    // Held: 600 KB (614400) + 300 KB (307200) + main.typ (one block, 4096) = 925696. Room = 1048576 - 925696 =
    // 122880 < the copy's 600 KB + 4096.
    const { cookie, id } = await fresh({ "main.typ": "= Hi\n", "a.bin": bin(600 * KB), "b.bin": bin(300 * KB) });
    const r = await request(server, "POST", `/api/projects/${id}/duplicate`, {
      cookie,
      json: { from: "a.bin", to: "copy.bin" },
    });
    expect(r.status).toBe(413);
    expect(r.json()).toEqual(QUOTA);
    expect(onDisk(id, "copy.bin")).toBe(false);
  });

  it("a duplicate that fits passes", async () => {
    // Held: 100 KB + one block; the copy adds 100 KB + 4096, far under 1 MB.
    const { cookie, id } = await fresh({ "main.typ": "= Hi\n", "a.bin": bin(100 * KB) });
    const r = await request(server, "POST", `/api/projects/${id}/duplicate`, {
      cookie,
      json: { from: "a.bin", to: "copy.bin" },
    });
    expect(r.status).toBe(201);
    expect(onDisk(id, "copy.bin")).toBe(true);
  });

  // D-446.2: move checks the path limit for every moved path, and the folders it creates pay the quota.
  const move = (cookie: string, id: string, from: string, to: string) =>
    request(server, "POST", `/api/projects/${id}/move`, { cookie, json: { from, to } });

  it("moving a file to a 33-segment path is 400 Path too long", async () => {
    const { cookie, id } = await fresh({ "main.typ": "= Hi\n", "a.txt": "a" });
    const to = `${Array.from({ length: 32 }, (_, i) => `d${i}`).join("/")}/a.txt`;
    const r = await move(cookie, id, "a.txt", to);
    expect(r.status).toBe(400);
    expect(r.json()).toEqual({ error: "Path too long" });
    expect(onDisk(id, "a.txt")).toBe(true);
    expect(onDisk(id, "d0")).toBe(false);
  });

  it("moving a folder whose deepest descendant would pass 32 segments is 400 and moves nothing", async () => {
    // f/<31 folders>/x.txt is 32 segments below f; at t it would be 33.
    const deep = `${"d/".repeat(31)}x.txt`;
    const { cookie, id } = await fresh({ "main.typ": "= Hi\n", [`f/${deep}`]: "x" });
    const r = await move(cookie, id, "f", "t");
    expect(r.status).toBe(400);
    expect(r.json()).toEqual({ error: "Path too long" });
    expect(onDisk(id, `f/${deep}`)).toBe(true);
    expect(onDisk(id, "t")).toBe(false);
  });

  it("at the quota, a move into a new 3-folder chain is 413 and moves nothing", async () => {
    // Held: a.bin (1 MB - 4 blocks) + main.typ + m.bin (a block each) = 1 MB - 2 blocks; 3 folders add 3 blocks.
    const { cookie, id } = await fresh({
      "main.typ": "= Hi\n",
      "a.bin": bin(MB - 4 * 4096),
      "m.bin": bin(10),
    });
    const r = await move(cookie, id, "m.bin", "x/y/z/m.bin");
    expect(r.status).toBe(413);
    expect(r.json()).toEqual(QUOTA);
    expect(onDisk(id, "m.bin")).toBe(true);
    expect(onDisk(id, "x")).toBe(false);
  });

  it("at the quota, a move into an existing folder passes", async () => {
    // Held: a.bin (1 MB - 5 blocks) + main.typ + folder d + d/keep.bin + m.bin = exactly 1 MB; nothing grows.
    const { cookie, id } = await fresh({
      "main.typ": "= Hi\n",
      "a.bin": bin(MB - 5 * 4096),
      "d/keep.bin": bin(10),
      "m.bin": bin(10),
    });
    const r = await move(cookie, id, "m.bin", "d/m.bin");
    expect(r.status).toBe(200);
    expect(onDisk(id, "d/m.bin")).toBe(true);
    expect(onDisk(id, "m.bin")).toBe(false);
  });
});

// D-447.1: refused writes must not lower the cached usage. A non-growing check used to lower the cache before
// the write budget refused the write, so repeated refused uploads walked the cached figure down.
describe.skipIf(TARGET !== "rust")("refused uploads never lower the account usage", () => {
  let server: TestServer;
  let db: Db;

  beforeAll(async () => {
    server = await startServer({ env: { ACCOUNT_QUOTA_MB: "8", QUOTA_LAND_WITHIN_MS: "60000" } });
    db = openDb(server);
  }, 90_000);

  afterAll(async () => {
    db?.close();
    await stopAll();
  });

  it("uploads refused 429 by the write budget leave room for nothing more than the quota", async () => {
    const user = createUser(db, "Bypass owner");
    const cookie = await authCookie(user);
    const id = createProject(server, db, user, { "main.typ": "= Hi\n", "big.bin": Buffer.alloc(6 * MB, 1) });
    const upload = (n: number) =>
      request(server, "PUT", `/api/projects/${id}/upload/big.bin?overwrite=1`, { cookie, body: Buffer.alloc(n, 1) });

    // Drain the owner's write budget (256 MiB): same-size overwrites of big.bin, then 1 MB overwrites of a
    // side file, until the budget refuses a 1 MB upload.
    const side = (n: number) =>
      request(server, "PUT", `/api/projects/${id}/upload/side.bin?overwrite=1`, { cookie, body: Buffer.alloc(n, 1) });
    let drained = false;
    for (let i = 0; i < 80 && !drained; i++) drained = (await upload(6 * MB)).status === 429;
    expect(drained).toBe(true);
    drained = false;
    for (let i = 0; i < 20 && !drained; i++) drained = (await side(MB)).status === 429;
    expect(drained).toBe(true);
    expect(statSync(join(projectDir(server, id), "big.bin")).size).toBe(6 * MB);

    // A 1 MB replacement of the 6 MB file shrinks it, but the budget refuses it every time.
    const before = statSync(join(projectDir(server, id), "big.bin")).size;
    for (let i = 0; i < 6; i++) expect((await upload(MB)).status).toBe(429);
    expect(statSync(join(projectDir(server, id), "big.bin")).size).toBe(before);

    // The refused uploads lowered nothing: a new 4 MB file still does not fit beside the 6 MB one.
    const put = await request(server, "PUT", `/api/projects/${id}/files/new.txt`, {
      cookie,
      json: { content: "a".repeat(4 * MB) },
    });
    expect(put.status).toBe(413);
    expect(put.json<{ code: string }>().code).toBe("quota_exceeded");
    expect(existsSync(join(projectDir(server, id), "new.txt"))).toBe(false);
    const held = readdirSync(projectDir(server, id)).reduce(
      (n, f) => n + statSync(join(projectDir(server, id), f)).size,
      0,
    );
    expect(held).toBeLessThanOrEqual(8 * MB);
  }, 240_000);
});
