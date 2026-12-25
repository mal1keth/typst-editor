// Live text, delete-drops-doc and the push flush order (plan §2.6, §5.2 WS-12, D-054, D-058).
// Node v2 has one of these sites: the GitHub push saves open documents before it checks the token
// (apps/server/src/routes/github.ts:435), so that row runs on both targets. Every other row is Rust-only,
// as an intentional difference: live text while a document is dirty (Node reads the disk), files-all,
// download and template copy flushing first, and delete-drops-doc (fix/delete-drops-doc @ 70f304b,
// apps/server/test/ws-delete.test.ts, ported to Rust only per D-058.5).
// Not ported: the claim path (a claim removes no project: the guest owns nothing by then).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { authCookie } from "../../src/auth.js";
import {
  createGuest,
  createProject,
  createShareLink,
  createUser,
  openDb,
  projectDir,
  type Db,
} from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { restart } from "../../src/web-client.js";
import { TARGET } from "../../src/target.js";
import { connect, docText, serverText, syncDoc, until, updateFrame, type WsConn } from "../../src/ws.js";

const RUST_ONLY = TARGET === "node";
const FILE_DELETED = { code: 1008, reason: "This file was deleted" };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let server: TestServer;
let db: Db;
let owner: string;
let cookie: string;
const conns: WsConn[] = [];

beforeAll(async () => {
  // A long save debounce and GC: a document stays dirty until something flushes or drops it.
  server = await startServer({ env: { YJS_SAVE_DEBOUNCE_MS: "60000", YJS_GC_MS: "60000" } });
  db = openDb(server);
  owner = createUser(db, "Owner");
  cookie = await authCookie(owner);
}, 90_000);

afterAll(async () => {
  for (const c of conns) c.terminate();
  db?.close();
  await stopAll();
});

/** Opens `file`, inserts `text` at 0 and waits until the server holds it; the document is then dirty. */
async function dirty(
  srv: TestServer,
  projectId: string,
  file: string,
  text: string,
  who: string = cookie,
): Promise<WsConn> {
  const conn = connect(srv, projectId, file, { cookie: who });
  conns.push(conn);
  const doc = syncDoc(await conn.next("sync", { ms: 10_000 }));
  const before = Y.encodeStateVector(doc);
  doc.getText("content").insert(0, text);
  conn.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before), { seq: 1 }));
  await until(async () => (await serverText(srv, projectId, file, { cookie: who })).includes(text), `server holds ${text}`);
  return conn;
}

const disk = (projectId: string, file = "main.typ") => readFileSync(join(projectDir(server, projectId), file), "utf8");
const get = (path: string, c: string | undefined = cookie) => request(server, "GET", path, { cookie: c });

function historyDiffs(projectId: string, source: string): string[] {
  return (
    db
      .prepare(
        "SELECT f.unified_diff AS d FROM edit_history h JOIN edit_history_files f ON f.history_id = h.id WHERE h.project_id = ? AND h.source = ?",
      )
      .all(projectId, source) as { d: string }[]
  ).map((r) => r.d);
}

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

describe.skipIf(RUST_ONLY)("live text (Rust only: Node reads the disk)", () => {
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

  it("PUT replaces the open document's text and records the live text as the old content", async () => {
    const p = createProject(server, db, owner, { "main.typ": "base" });
    // As dirty(), keeping the socket's doc.
    const conn = connect(server, p, "main.typ", { cookie });
    conns.push(conn);
    const doc = syncDoc(await conn.next("sync", { ms: 10_000 }));
    const before = Y.encodeStateVector(doc);
    doc.getText("content").insert(0, "LIVE ");
    conn.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before), { seq: 1 }));
    await until(async () => (await serverText(server, p, "main.typ", { cookie })).includes("LIVE "), "server holds LIVE ");
    const res = await request(server, "PUT", `/api/projects/${p}/files/main.typ`, { cookie, json: { content: "replaced" } });
    expect(res.status).toBe(200);
    expect(disk(p)).toBe("replaced");
    // A PUT records source "edit" on both servers ("file_edit" and "manual_save" are no source).
    const diffs = historyDiffs(p, "edit");
    expect(diffs.join("\n")).toContain("LIVE base");
    // D-300: the open document now holds the PUT text (its socket's doc, and a new socket's sync).
    await until(() => {
      for (const m of conn.messages) if (m.type === "update") Y.applyUpdate(doc, new Uint8Array(m.data ?? []));
      return docText(doc) === "replaced";
    }, "the socket's doc holds the PUT text");
    expect(await serverText(server, p, "main.typ", { cookie })).toBe("replaced");
    // A download flushes first: it still serves the PUT text.
    expect((await get(`/api/projects/${p}/download/main.typ`)).text).toBe("replaced");
    expect(disk(p)).toBe("replaced");
  });
});

describe.skipIf(RUST_ONLY)("flush first (Rust only)", () => {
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

describe.skipIf(RUST_ONLY)("deleting drops the in-memory documents (Rust only; fix/delete-drops-doc 70f304b)", () => {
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
    conns.push(again);
    const first = await Promise.race([again.next("sync", { ms: 10_000 }), again.closed]);
    if ("type" in first) expect(docText(syncDoc(first))).not.toContain("edited ");
    again.terminate();
  }

  beforeAll(async () => {
    srv = await startServer({ env: { YJS_SAVE_DEBOUNCE_MS: "300", YJS_GC_MS: "600" } });
    ddb = openDb(srv);
    owner = createUser(ddb, "Owner");
    cookie = await authCookie(owner);
  }, 90_000);
  afterAll(() => ddb?.close());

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
    conns.push(first);
    await first.next("sync", { ms: 10_000 });
    first.terminate();
    expect((await delFile(p, "other.typ")).status).toBe(200);
    const again = connect(srv, p, "other.typ", { cookie, session });
    conns.push(again);
    expect(await again.closed).toEqual(FILE_DELETED);
    await sleep(WAIT_MS);
    expect(onDisk(p, "other.typ")).toBe(false);
  });

  it("a tab on an alias path (%2E/other.typ) is closed FILE_DELETED and the file stays absent", async () => {
    const p = createProject(srv, ddb, owner, { "main.typ": "= Hello", "other.typ": "x" });
    const tab = connect(srv, p, "other.typ", { cookie, path: `/ws/yjs/${p}/%2E/other.typ` });
    conns.push(tab);
    const doc = syncDoc(await tab.next("sync", { ms: 10_000 }));
    const before = Y.encodeStateVector(doc);
    doc.getText("content").insert(0, "edited ");
    tab.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before), { seq: 1 }));
    await until(async () => (await serverText(srv, p, "other.typ", { cookie })).includes("edited "), "server holds the alias edit");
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
    const diffs = () =>
      (
        ddb
          .prepare(
            "SELECT f.unified_diff AS d FROM edit_history h JOIN edit_history_files f ON f.history_id = h.id WHERE h.project_id = ? AND h.source = ?",
          )
          .all(p, "file_delete") as { d: string }[]
      ).map((r) => r.d);
    await until(() => diffs().length > 0, "delete history entry");
    expect(diffs().join("\n")).toContain("justtyped");
  });
});

describe.skipIf(RUST_ONLY)("the tombstone file stays bounded under repeated moves (Rust only; D-225)", () => {
  const COMPACT_BYTES = 8 * 1024 * 1024;
  const MOVES = 100_000;
  const BUDGET_MS = 60_000;
  const MIB = 1024 * 1024;
  const rss = (s: TestServer): number => {
    const pid = execFileSync("lsof", ["-t", "-sTCP:LISTEN", `-iTCP:${s.port}`]).toString().trim().split("\n")[0];
    return Number(execFileSync("ps", ["-o", "rss=", "-p", pid]).toString().trim()) * 1024;
  };

  it("moving one file between two long paths 100,000 times (or as many as fit in 60 s) keeps the file small and a restart lean", async () => {
    let srv = await startServer({});
    const sdb = openDb(srv);
    const who = createUser(sdb, "Mover");
    const ck = await authCookie(who);
    const dir = Array.from({ length: 13 }, (_, i) => `${"d".repeat(58)}${String(i).padStart(2, "0")}`).join("/");
    // macOS PATH_MAX (1024) bounds the on-disk path below the briefed 1,000 characters.
    expect(dir.length).toBeGreaterThanOrEqual(780);
    const a = `${dir}/a.typ`;
    const b = `${dir}/b.typ`;
    const p = createProject(srv, sdb, who, { "main.typ": "= Hello", [a]: "x" });
    const idle = rss(srv);
    const mv = (from: string, to: string) => request(srv, "POST", `/api/projects/${p}/move`, { cookie: ck, json: { from, to } });
    const start = Date.now();
    let moves = 0;
    while (moves < MOVES && Date.now() - start < BUDGET_MS) {
      const res = moves % 2 === 0 ? await mv(a, b) : await mv(b, a);
      expect(res.status).toBe(200);
      moves++;
    }
    const secs = (Date.now() - start) / 1000;
    const file = join(srv.dataDir, ".ws-deleted.jsonl");
    const size = statSync(file).size;
    const oneLine = readFileSync(file, "utf8").split("\n")[0].length + 1;
    process.stderr.write(`D-225: ${moves} moves in ${secs.toFixed(1)} s (${(moves / secs).toFixed(0)}/s); tombstone file ${size} bytes; idle RSS ${(idle / MIB).toFixed(0)} MiB\n`);
    expect(size).toBeLessThanOrEqual(COMPACT_BYTES + oneLine);
    sdb.close();
    srv = await restart(srv);
    const after = rss(srv);
    process.stderr.write(`D-225: restart RSS ${(after / MIB).toFixed(0)} MiB\n`);
    expect(after).toBeLessThanOrEqual(idle + 64 * MIB);
  }, 240_000);
});

describe.skipIf(RUST_ONLY)("guest cleanup drops the documents (Rust only)", () => {
  it("a deleted idle guest's project directory is not written back", async () => {
    const srv = await startServer({
      env: {
        YJS_SAVE_DEBOUNCE_MS: "4000",
        YJS_GC_MS: "60000",
        GUEST_CLEANUP_FIRST_RUN_MS: "500",
        GUEST_CLEANUP_INTERVAL_MS: "500",
      },
    });
    const gdb = openDb(srv);
    try {
      const guest = createGuest(gdb, { lastSeenAt: new Date().toISOString() });
      const gp = createProject(srv, gdb, guest, { "main.typ": "base" });
      const tab = await dirty(srv, gp, "main.typ", "edited ", await authCookie(guest));
      gdb.prepare("UPDATE users SET last_seen_at = ? WHERE id = ?").run(new Date(Date.now() - 31 * 86400000).toISOString(), guest);
      await until(() => !existsSync(projectDir(srv, gp)), "cleanup removes the directory", 15_000);
      expect(await tab.closed).toEqual(FILE_DELETED);
      await sleep(5000);
      expect(existsSync(projectDir(srv, gp))).toBe(false);
    } finally {
      gdb.close();
    }
  }, 60_000);
});
