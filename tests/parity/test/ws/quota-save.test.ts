// Rust only (D-440): WebSocket saves count against the project owner's account quota. Node has none.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";
import { authCookie } from "../../src/auth.js";
import { createProject, createUser, openDb, projectDir, type Db } from "../../src/db.js";
import { TARGET } from "../../src/target.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { connect, syncDoc, until, updateFrame, type ConnectOptions, type WsConn } from "../../src/ws.js";

const MIB = 1024 * 1024;
const QUOTA_REASON = "Storage limit reached. Delete documents to free space.";

describe.skipIf(TARGET !== "rust")("account quota on WebSocket saves", () => {
  let server: TestServer;
  let db: Db;
  const conns: WsConn[] = [];

  beforeAll(async () => {
    server = await startServer({ env: { ACCOUNT_QUOTA_MB: "1", QUOTA_LAND_WITHIN_MS: "1500", YJS_SAVE_DEBOUNCE_MS: "200", YJS_GC_MS: "60000" } });
    db = openDb(server);
  }, 90_000);

  afterAll(async () => {
    for (const c of conns) c.terminate();
    db?.close();
    await stopAll();
  });

  function open(projectId: string, file: string, opts: ConnectOptions = {}): WsConn {
    const c = connect(server, projectId, file, opts);
    conns.push(c);
    return c;
  }

  async function openSynced(
    projectId: string,
    file: string,
    opts: ConnectOptions = {},
  ): Promise<{ conn: WsConn; doc: Y.Doc }> {
    const conn = open(projectId, file, opts);
    const doc = syncDoc(await conn.next("sync", { ms: 15_000 }));
    return { conn, doc };
  }

  function change(conn: WsConn, doc: Y.Doc, edit: (t: Y.Text) => void): void {
    const before = Y.encodeStateVector(doc);
    edit(doc.getText("content"));
    conn.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before)));
  }

  function diskOf(projectId: string, file = "main.typ"): string | null {
    try {
      return readFileSync(join(projectDir(server, projectId), file), "utf8");
    } catch {
      return null;
    }
  }

  it("a save that would take the owner over the quota is not written; every socket on the document closes 1009", async () => {
    const user = createUser(db);
    const cookie = await authCookie(user);
    // Quota 1 MiB. A .typ save costs new_len + history entry, the entry being min(old + new, 256 KiB) (D-446.5);
    // growth = cost - current size. initial = 800000 bytes: usage 800000, under the quota. The edit adds 100
    // bytes: new_len = 800100, history = min(1600100, 262144) = 262144, cost = 1062244, growth = 262244,
    // usage after = 1062244 > 1048576: refused. (Without the history estimate the save would grow 100 bytes and pass.)
    const initial = "x".repeat(800_000);
    const P = createProject(server, db, user, { "main.typ": initial });
    const editor = await openSynced(P, "main.typ", { cookie });
    const viewer = open(P, "main.typ", { cookie });
    await viewer.next("sync", { ms: 15_000 });
    change(editor.conn, editor.doc, (t) => t.insert(0, "y".repeat(100)));
    expect(await editor.conn.closed).toEqual({ code: 1009, reason: QUOTA_REASON });
    expect(await viewer.closed).toEqual({ code: 1009, reason: QUOTA_REASON });
    expect(diskOf(P)).toBe(initial);
  }, 40_000);

  it("a save that shrinks the document is written at the quota", async () => {
    const user = createUser(db);
    // Usage starts at the quota (MIB). Deleting MIB/2 bytes leaves new_len = MIB/2; a .typ save costs
    // 2 x new_len = MIB (D-444.4), so growth = MIB - MIB (current size) = 0: it does not grow the account,
    // so it is written at the quota. (2 x new_len <= old size is the "does not grow" bound.)
    const P = createProject(server, db, user, { "main.typ": "x".repeat(MIB) });
    const { conn, doc } = await openSynced(P, "main.typ", { cookie: await authCookie(user) });
    change(conn, doc, (t) => t.delete(0, MIB / 2));
    await until(() => diskOf(P) === "x".repeat(MIB / 2), "the shorter text was not saved", 10_000);
    expect(conn.ws.readyState).toBe(conn.ws.OPEN);
  }, 40_000);

  it("an account with room saves as before", async () => {
    const user = createUser(db);
    const P = createProject(server, db, user, { "main.typ": "= Hi" });
    const { conn, doc } = await openSynced(P, "main.typ", { cookie: await authCookie(user) });
    change(conn, doc, (t) => t.insert(0, "y"));
    await until(() => diskOf(P) === "y= Hi", "the text was not saved", 10_000);
    expect(conn.ws.readyState).toBe(conn.ws.OPEN);
  }, 40_000);
});

// D-447.2: a save refused by the quota keeps the text: after the last socket is gone it ends in a recovery file.
describe.skipIf(TARGET !== "rust")("a save refused by the quota is recovered at shutdown", () => {
  const conns: WsConn[] = [];

  afterAll(async () => {
    for (const c of conns) c.terminate();
    await stopAll();
  });

  function walk(dir: string): string[] {
    if (!existsSync(dir)) return [];
    const out: string[] = [];
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) out.push(...walk(p));
      else out.push(p);
    }
    return out;
  }

  it("writes a recovery file with the refused text on SIGTERM; the live file is unchanged", async () => {
    const server = await startServer({
      env: { ACCOUNT_QUOTA_MB: "1", QUOTA_LAND_WITHIN_MS: "1500", YJS_SAVE_DEBOUNCE_MS: "200", YJS_GC_MS: "600000" },
    });
    const db = openDb(server);
    const user = createUser(db);
    const cookie = await authCookie(user);
    const initial = "x".repeat(800_000);
    const P = createProject(server, db, user, { "main.typ": initial });
    db.close();
    const conn = connect(server, P, "main.typ", { cookie });
    conns.push(conn);
    const doc = syncDoc(await conn.next("sync", { ms: 15_000 }));
    const before = Y.encodeStateVector(doc);
    doc.getText("content").insert(0, "y".repeat(100));
    conn.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before)));
    expect(await conn.closed).toEqual({ code: 1009, reason: QUOTA_REASON });
    const live = join(projectDir(server, P), "main.typ");
    expect(readFileSync(live, "utf8")).toBe(initial);
    const exit = await server.stop("SIGTERM");
    expect(exit.code).toBe(0);
    const files = walk(join(server.dataDir, "recovery")).filter((f) => f.endsWith(".typ"));
    expect(files.length).toBe(1);
    expect(readFileSync(files[0], "utf8")).toBe("y".repeat(100) + initial);
    expect(readFileSync(live, "utf8")).toBe(initial);
  }, 60_000);
});

// D-448: the recovery files of one owner are bounded (RECOVERY_OWNER_MAX_MB). Over the cap a new recovery file is
// skipped (ERROR in the log) and existing files are never deleted, since a newer file holds only its own session's
// edits, not an older file's (D-448.6).
describe.skipIf(TARGET !== "rust")("recovery files stay within the owner's recovery cap", () => {
  const conns: WsConn[] = [];
  const CAP = 4 * MIB;

  afterAll(async () => {
    for (const c of conns) c.terminate();
    await stopAll();
  });

  function recoveryFiles(server: TestServer): { path: string; name: string; ms: number; size: number }[] {
    const out: { path: string; name: string; ms: number; size: number }[] = [];
    const walk = (dir: string): void => {
      if (!existsSync(dir)) return;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (!e.name.startsWith(".")) {
          const m = /^(.*)\.(\d+)\.typ$/.exec(e.name);
          out.push({ path: p, name: m ? m[1] : e.name, ms: m ? Number(m[2]) : 0, size: statSync(p).size });
        }
      }
    };
    walk(join(server.dataDir, "recovery"));
    return out;
  }

  it("keeps the first recovery file of each path once over the cap, and never holds more than the cap", async () => {
    const server = await startServer({
      env: {
        ACCOUNT_QUOTA_MB: "3",
        MIN_FREE_DISK_MB: "0",
        RECOVERY_OWNER_MAX_MB: "4",
        QUOTA_LAND_WITHIN_MS: "1500",
        YJS_SAVE_DEBOUNCE_MS: "200",
        YJS_GC_MS: "1000",
      },
    });
    const db = openDb(server);
    const user = createUser(db);
    const cookie = await authCookie(user);
    // Two documents of 1.9 MiB: 3.8 MiB held, over the 3 MiB quota, so every growing save is refused. Each recovery
    // file is 1.9 MiB: two fit in the 4 MiB cap, a second file of either path would pass it and is skipped.
    const files = { "a.typ": "a".repeat(Math.floor(1.9 * MIB)), "b.typ": "b".repeat(Math.floor(1.9 * MIB)) };
    const P = createProject(server, db, user, files);
    db.close();
    const total = (): number => recoveryFiles(server).reduce((n, f) => n + f.size, 0);
    const errors = (f: string): number =>
      server.output().split("\n").filter((l) => l.includes("no recovery file written for " + JSON.stringify(f))).length;
    for (let cycle = 1; cycle <= 3; cycle++) {
      const mark = "MARK" + cycle;
      const opened: { conn: WsConn; doc: Y.Doc }[] = [];
      for (const f of Object.keys(files)) {
        const conn = connect(server, P, f, { cookie });
        conns.push(conn);
        opened.push({ conn, doc: syncDoc(await conn.next("sync", { ms: 20_000 })) });
      }
      for (const { conn, doc } of opened) {
        const before = Y.encodeStateVector(doc);
        doc.getText("content").insert(0, mark);
        conn.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before)));
      }
      for (const { conn } of opened) expect(await conn.closed).toEqual({ code: 1009, reason: QUOTA_REASON });
      if (cycle === 1) {
        // The first unload of each path writes its recovery file.
        await until(
          () => {
            expect(total()).toBeLessThanOrEqual(CAP);
            return Object.keys(files).every((f) => {
              const mine = recoveryFiles(server).filter((r) => r.name === f).sort((x, y) => y.ms - x.ms);
              return mine.length > 0 && readFileSync(mine[0].path, "utf8").startsWith("MARK1");
            });
          },
          "cycle 1: the recovery files did not appear",
          30_000,
        );
        expect(total()).toBeLessThanOrEqual(CAP);
        for (const f of Object.keys(files)) {
          const mine = recoveryFiles(server).filter((r) => r.name === f).sort((x, y) => y.ms - x.ms);
          expect(readFileSync(mine[0].path, "utf8")).toBe("MARK1" + files[f as keyof typeof files]);
        }
      } else {
        // Later unloads are skipped with an ERROR each; the first file of each path stays.
        await until(
          () => Object.keys(files).every((f) => errors(f) === cycle - 1),
          `cycle ${cycle}: the skipped recovery files were not logged`,
          30_000,
        );
        for (const [f, text] of Object.entries(files)) {
          const mine = recoveryFiles(server).filter((r) => r.name === f);
          expect(mine).toHaveLength(1);
          expect(readFileSync(mine[0].path, "utf8")).toBe("MARK1" + text);
        }
        for (const r of recoveryFiles(server)) {
          const text = readFileSync(r.path, "utf8");
          expect(text.includes("MARK2") || text.includes("MARK3")).toBe(false);
        }
        expect(total()).toBeLessThanOrEqual(CAP);
      }
      // The live files stay as they were.
      for (const [f, text] of Object.entries(files)) expect(readFileSync(join(projectDir(server, P), f), "utf8")).toBe(text);
      await new Promise((r) => setTimeout(r, 1100)); // distinct timestamps in the file names
    }
  }, 240_000);
});
