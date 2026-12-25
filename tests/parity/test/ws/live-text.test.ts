// Live text, delete-drops-doc and what saves an open document first (plan §2.6, §5.2 WS-12, D-054, D-058): the push
// before it checks the token, files-all, a download and a template copy. outside-writes.test.ts has the writes that
// reach an open document. Not covered: the claim path (a claim removes no project: the guest owns nothing by then).
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { createGuest, createProject, createShareLink, createUser, projectDir, type Db } from "../../src/db.js";
import { historyRows } from "../../src/history.js";
import { request } from "../../src/http.js";
import { type TestServer } from "../../src/server.js";
import { rssBytes, sleep } from "../../src/util.js";
import { restart } from "../../src/web-client.js";
import { SLOW, startWorld, timerEnv } from "../../src/world.js";
import { connect, docText, insertAndSend, serverText, syncDoc, until, type WsConn } from "../../src/ws.js";

const FILE_DELETED = { code: 1008, reason: "This file was deleted" };

let server: TestServer;
let db: Db;
let owner: string;
let cookie: string;

beforeAll(async () => {
  // A document stays dirty until something flushes or drops it.
  ({ server, db, ownerId: owner, cookie } = await startWorld({ env: timerEnv(SLOW) }));
}, 90_000);

/** Opens `file`, inserts `text` at 0 and waits until the server holds it; the document is then dirty. */
async function dirty(
  srv: TestServer,
  projectId: string,
  file: string,
  text: string,
  who = cookie,
  path?: string,
): Promise<WsConn> {
  const conn = connect(srv, projectId, file, { cookie: who, path });
  insertAndSend(conn, syncDoc(await conn.next("sync", { ms: 10_000 })), 0, text, { seq: 1 });
  await until(async () => (await serverText(srv, projectId, file, { cookie: who })).includes(text), `server holds ${text}`);
  return conn;
}

const disk = (projectId: string, file = "main.typ") => readFileSync(join(projectDir(server, projectId), file), "utf8");
const get = (path: string, c: string | undefined = cookie) => request(server, "GET", path, { cookie: c });

describe("push saves open documents before it checks the GitHub token", () => {
  it("answers 'GitHub not connected' and the edit is on disk", async () => {
    const noToken = createUser(db, "No token");
    const noTokenCookie = await authCookie(noToken);
    const p = createProject(server, db, noToken, { "main.typ": "base" }, { githubRepoFullName: "o/r", githubBranch: "main" });
    await dirty(server, p, "main.typ", "EDIT ", noTokenCookie);
    expect(disk(p)).toBe("base");
    const res = await request(server, "POST", `/api/github/projects/${p}/github/push`, {
      cookie: noTokenCookie,
      json: { commitMessage: "m" },
    });
    expect(res.status).toBe(400);
    expect(res.json()).toEqual({ error: "GitHub not connected" });
    expect(disk(p)).toBe("EDIT base");
  });
});

describe("live text", () => {
  it("the owner's file GET answers the dirty document's text; the disk keeps the old text", async () => {
    const p = createProject(server, db, owner, { "main.typ": "base" });
    await dirty(server, p, "main.typ", "LIVE ");
    const res = await get(`/api/projects/${p}/files/main.typ`);
    expect(res.json()).toEqual({ path: "main.typ", content: "LIVE base" });
    expect(disk(p)).toBe("base");
  });

  it("a file without an open document answers from disk", async () => {
    const p = createProject(server, db, owner, { "main.typ": "base", "other.typ": "o" });
    await dirty(server, p, "main.typ", "LIVE ");
    expect((await get(`/api/projects/${p}/files/other.typ`)).json()).toEqual({ path: "other.typ", content: "o" });
  });

  it("the shared file GET answers the dirty document's text", async () => {
    const p = createProject(server, db, owner, { "main.typ": "base" });
    const token = createShareLink(db, p, owner);
    await dirty(server, p, "main.typ", "LIVE ");
    const res = await get(`/api/shared/${token}/files/main.typ`, undefined);
    expect(res.json()).toEqual({ path: "main.typ", content: "LIVE base" });
  });

  it("the template file GET answers the dirty document's text", async () => {
    const slug = `live-${Date.now()}`;
    const p = createProject(server, db, owner, { "main.typ": "base" }, { isTemplate: true, templateSlug: slug });
    await dirty(server, p, "main.typ", "LIVE ");
    const res = await get(`/api/templates/${slug}/files/main.typ`, undefined);
    expect(res.json()).toEqual({ path: "main.typ", content: "LIVE base" });
  });
});

describe("flush first", () => {
  it("files-all of the owner saves the dirty document and returns its text", async () => {
    const p = createProject(server, db, owner, { "main.typ": "base" });
    await dirty(server, p, "main.typ", "LIVE ");
    const res = await get(`/api/projects/${p}/files-all`);
    expect(res.json<{ files: { path: string; content: string }[] }>().files).toEqual([
      { path: "main.typ", content: "LIVE base", binary: false },
    ]);
    expect(disk(p)).toBe("LIVE base");
  });

  it("shared files-all saves the dirty document", async () => {
    const p = createProject(server, db, owner, { "main.typ": "base" });
    const token = createShareLink(db, p, owner);
    await dirty(server, p, "main.typ", "LIVE ");
    const res = await get(`/api/shared/${token}/files-all`, undefined);
    expect(res.json<{ files: { content: string }[] }>().files[0]?.content).toBe("LIVE base");
    expect(disk(p)).toBe("LIVE base");
  });

  it("template files-all saves the dirty document", async () => {
    const slug = `fa-${Date.now()}`;
    const p = createProject(server, db, owner, { "main.typ": "base" }, { isTemplate: true, templateSlug: slug });
    await dirty(server, p, "main.typ", "LIVE ");
    const res = await get(`/api/templates/${slug}/files-all`, undefined);
    expect(res.json<{ files: { content: string }[] }>().files[0]?.content).toBe("LIVE base");
    expect(disk(p)).toBe("LIVE base");
  });

  it("download saves the dirty document and serves its text", async () => {
    const p = createProject(server, db, owner, { "main.typ": "base" });
    await dirty(server, p, "main.typ", "LIVE ");
    const res = await get(`/api/projects/${p}/download/main.typ`);
    expect(res.text).toBe("LIVE base");
    expect(disk(p)).toBe("LIVE base");
  });

  it("a template copy holds the template's dirty text", async () => {
    const slug = `cp-${Date.now()}`;
    const p = createProject(server, db, owner, { "main.typ": "base" }, { isTemplate: true, templateSlug: slug });
    await dirty(server, p, "main.typ", "LIVE ");
    const res = await request(server, "POST", `/api/templates/${slug}/copy`, { cookie });
    expect(res.status).toBe(201);
    const copy = res.json<{ projectId: string }>().projectId;
    expect(disk(copy)).toBe("LIVE base");
  });
});

describe("deleting drops the in-memory documents (70f304b)", () => {
  // 70f304b's timings: a save fires 300 ms after an edit and GC after 600 ms, so a drop that does
  // not happen shows up as the file coming back within the 1,500 ms each "absent" check waits.
  let srv: TestServer;
  let ddb: Db;
  let owner: string;
  let cookie: string;
  const WAIT_MS = 1500;
  const delFile = (p: string, f: string) => request(srv, "DELETE", `/api/projects/${p}/files/${f}`, { cookie });
  const onDisk = (p: string, f: string) => existsSync(join(projectDir(srv, p), f));
  /** A new socket on the deleted file starts from nothing: the dropped document's text is gone. */
  async function expectNoOldText(p: string, f: string): Promise<void> {
    const again = connect(srv, p, f, { cookie });
    const first = await Promise.race([again.next("sync", { ms: 10_000 }), again.closed]);
    if ("type" in first) expect(docText(syncDoc(first))).not.toContain("edited ");
    again.terminate();
  }

  beforeAll(async () => {
    ({ server: srv, db: ddb, ownerId: owner, cookie } = await startWorld({ env: timerEnv({ saveMs: 300, gcMs: 600 }) }));
  }, 90_000);

  it("a pending save does not write the deleted file back", async () => {
    const p = createProject(srv, ddb, owner, { "main.typ": "= Hello", "other.typ": "x" });
    await dirty(srv, p, "other.typ", "edited ", cookie);
    expect((await delFile(p, "other.typ")).status).toBe(200);
    await sleep(WAIT_MS);
    expect(onDisk(p, "other.typ")).toBe(false);
    await expectNoOldText(p, "other.typ");
  });

  it("a socketless dirty document waiting for GC does not write the deleted file back", async () => {
    const p = createProject(srv, ddb, owner, { "main.typ": "= Hello", "other.typ": "x" });
    const tab = await dirty(srv, p, "other.typ", "edited ", cookie);
    tab.terminate();
    await delFile(p, "other.typ");
    // Before GC runs: a document kept alive would still serve its text to a new socket.
    await expectNoOldText(p, "other.typ");
    await sleep(WAIT_MS);
    expect(onDisk(p, "other.typ")).toBe(false);
    await expectNoOldText(p, "other.typ");
  });

  it("a tab open on the deleted file is closed with 1008 and cannot recreate it", async () => {
    const p = createProject(srv, ddb, owner, { "main.typ": "= Hello", "other.typ": "x" });
    const tab = await dirty(srv, p, "other.typ", "edited ", cookie);
    await delFile(p, "other.typ");
    expect(await tab.closed).toEqual(FILE_DELETED);
    await sleep(WAIT_MS);
    expect(onDisk(p, "other.typ")).toBe(false);
  });

  it("a tab offline at the delete is closed FILE_DELETED when it reconnects, and the file is not recreated (D-206)", async () => {
    const p = createProject(srv, ddb, owner, { "main.typ": "= Hello", "other.typ": "x" });
    const session = "tab-offline-0123456789";
    const first = connect(srv, p, "other.typ", { cookie, session });
    await first.next("sync", { ms: 10_000 });
    first.terminate();
    expect((await delFile(p, "other.typ")).status).toBe(200);
    const again = connect(srv, p, "other.typ", { cookie, session });
    expect(await again.closed).toEqual(FILE_DELETED);
    await sleep(WAIT_MS);
    expect(onDisk(p, "other.typ")).toBe(false);
  });

  it("a tab on an alias path (%2E/other.typ) is closed FILE_DELETED and the file stays absent", async () => {
    const p = createProject(srv, ddb, owner, { "main.typ": "= Hello", "other.typ": "x" });
    const tab = await dirty(srv, p, "other.typ", "edited ", cookie, `/ws/yjs/${p}/%2E/other.typ`);
    await delFile(p, "other.typ");
    expect(await tab.closed).toEqual(FILE_DELETED);
    await sleep(WAIT_MS);
    expect(onDisk(p, "other.typ")).toBe(false);
  });

  it("deleting a folder drops its documents and keeps the folder gone", async () => {
    const p = createProject(srv, ddb, owner, { "main.typ": "= Hello", "dir/a.typ": "a" });
    const tab = await dirty(srv, p, "dir/a.typ", "edited ", cookie);
    expect((await delFile(p, "dir")).status).toBe(200);
    expect(await tab.closed).toEqual(FILE_DELETED);
    await sleep(WAIT_MS);
    expect(onDisk(p, "dir")).toBe(false);
  });

  it("deleting the project leaves no directory behind and closes its sockets", async () => {
    const p = createProject(srv, ddb, owner, { "main.typ": "= Hello" });
    const tab = await dirty(srv, p, "main.typ", "edited ", cookie);
    expect((await request(srv, "DELETE", `/api/projects/${p}`, { cookie })).status).toBe(200);
    expect(await tab.closed).toEqual(FILE_DELETED);
    await sleep(WAIT_MS);
    expect(existsSync(projectDir(srv, p))).toBe(false);
  });

  it("the delete's history entry holds text edited just before it", async () => {
    const p = createProject(srv, ddb, owner, { "main.typ": "= Hello", "other.typ": "x" });
    await dirty(srv, p, "other.typ", "justtyped ", cookie);
    await delFile(p, "other.typ");
    const deleted = () => historyRows(ddb, p).filter((r) => r.source === "file_delete");
    await until(() => deleted().length > 0, "delete history entry");
    expect(deleted()[0]!.before).toContain("justtyped");
  });
});

describe("the tombstone file stays bounded under repeated moves (D-225)", () => {
  const COMPACT_BYTES = 8 * 1024 * 1024;
  const MOVES = 100_000;
  const BUDGET_MS = 60_000;
  const MIB = 1024 * 1024;

  it("moving one file between two long paths 100,000 times (or as many as fit in 60 s) keeps the file small and a restart lean", async () => {
    const { server: before, db: sdb, ownerId: who, cookie: ck } = await startWorld();
    const dir = Array.from({ length: 13 }, (_, i) => `${"d".repeat(58)}${String(i).padStart(2, "0")}`).join("/");
    // macOS PATH_MAX (1024) bounds the on-disk path below the briefed 1,000 characters.
    expect(dir.length).toBeGreaterThanOrEqual(780);
    const a = `${dir}/a.typ`;
    const b = `${dir}/b.typ`;
    const p = createProject(before, sdb, who, { "main.typ": "= Hello", [a]: "x" });
    const idle = rssBytes(before);
    const mv = (from: string, to: string) => request(before, "POST", `/api/projects/${p}/move`, { cookie: ck, json: { from, to } });
    const start = Date.now();
    let moves = 0;
    while (moves < MOVES && Date.now() - start < BUDGET_MS) {
      const res = moves % 2 === 0 ? await mv(a, b) : await mv(b, a);
      expect(res.status).toBe(200);
      moves++;
    }
    const secs = (Date.now() - start) / 1000;
    const file = join(before.dataDir, ".ws-deleted.jsonl");
    const size = statSync(file).size;
    const oneLine = readFileSync(file, "utf8").split("\n")[0].length + 1;
    process.stderr.write(`D-225: ${moves} moves in ${secs.toFixed(1)} s (${(moves / secs).toFixed(0)}/s); tombstone file ${size} bytes; idle RSS ${(idle / MIB).toFixed(0)} MiB\n`);
    expect(size).toBeLessThanOrEqual(COMPACT_BYTES + oneLine);
    sdb.close();
    const after = rssBytes(await restart(before));
    process.stderr.write(`D-225: restart RSS ${(after / MIB).toFixed(0)} MiB\n`);
    expect(after).toBeLessThanOrEqual(idle + 64 * MIB);
  }, 240_000);
});

describe("guest cleanup drops the documents", () => {
  it("a deleted idle guest's project directory is not written back", async () => {
    const { server: srv, db: gdb } = await startWorld({
      env: {
        ...timerEnv({ saveMs: 4000, gcMs: 60_000 }),
        GUEST_CLEANUP_FIRST_RUN_MS: "500",
        GUEST_CLEANUP_INTERVAL_MS: "500",
      },
    });
    const guest = createGuest(gdb, { lastSeenAt: new Date().toISOString() });
    const gp = createProject(srv, gdb, guest, { "main.typ": "base" });
    const tab = await dirty(srv, gp, "main.typ", "edited ", await authCookie(guest));
    gdb.prepare("UPDATE users SET last_seen_at = ? WHERE id = ?").run(new Date(Date.now() - 31 * 86400000).toISOString(), guest);
    await until(() => !existsSync(projectDir(srv, gp)), "cleanup removes the directory", 15_000);
    expect(await tab.closed).toEqual(FILE_DELETED);
    await sleep(5000);
    expect(existsSync(projectDir(srv, gp))).toBe(false);
  }, 60_000);
});
