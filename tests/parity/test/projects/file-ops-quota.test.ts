// Rust only (D-443.5): upload and duplicate check the account quota. Node has neither route.
//
// Arithmetic (ACCOUNT_QUOTA_MB=1, so 1048576 bytes): write_cost counts a non-text file's bytes once and
// every new file or folder at least 4096 bytes (one block).
import { existsSync } from "node:fs";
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
