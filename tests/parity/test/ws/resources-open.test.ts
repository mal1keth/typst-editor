// Rust-only (D-104): document caps in the open path. A read-only identity keeps at most four live
// documents for paths missing on disk; the fifth is refused 1008 "File not found". Node has no
// such cap (its reader on a deleted file stays allowed), so the row is skipped there.
// D-116 (Rust-only too): the caps count under the shed key (a minter's write links together), a
// writer keeps 16 missing documents, and a key holds a document only while one of its sockets is
// attached.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { createProject, createShareLink, createUser, openDb, type Db } from "../../src/db.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import { connect, type ConnectOptions, type WsConn } from "../../src/ws.js";

let server: TestServer;
let db: Db;
const conns: WsConn[] = [];

beforeAll(async () => {
  if (TARGET === "node") return;
  server = await startServer({ env: { YJS_SAVE_DEBOUNCE_MS: "200", YJS_GC_MS: "60000" } });
  db = openDb(server);
});

afterAll(async () => {
  for (const c of conns) c.terminate();
  if (TARGET === "node") return;
  db.close();
  await stopAll();
});

function open(projectId: string, file: string, opts: ConnectOptions): WsConn {
  const c = connect(server, projectId, file, opts);
  conns.push(c);
  return c;
}

/** "synced", or the close as "<code> <reason>". */
function outcome(c: WsConn): Promise<string> {
  return c.next("sync", { ms: 10_000 }).then(
    () => "synced",
    async () => {
      const x = await c.closed;
      return `${x.code} ${x.reason}`;
    },
  );
}

describe.skipIf(TARGET === "node")("document caps in the open path (D-104, Rust-only)", () => {
  it("an anonymous read-link holder keeps four missing documents; the fifth is refused 1008", async () => {
    const ownerId = createUser(db, "Owner");
    const projectId = createProject(server, db, ownerId, { "main.typ": "= Hi" });
    const readLink = createShareLink(db, projectId, ownerId, { permission: "read" });

    const kept: WsConn[] = [];
    for (let i = 0; i < 4; i++) {
      const c = open(projectId, `missing${i}.typ`, { shareToken: readLink });
      await c.next("sync");
      kept.push(c);
    }
    const fifth = open(projectId, "missing4.typ", { shareToken: readLink });
    expect(await fifth.closed).toEqual({ code: 1008, reason: "File not found" });

    // The first four stay, and an existing file still opens.
    expect(kept.every((c) => c.ws.readyState === c.ws.OPEN)).toBe(true);
    await open(projectId, "main.typ", { shareToken: readLink }).next("sync");
  });

  it("a minter's write links share one key: 16 missing documents, and others are still served (D-116)", async () => {
    // The Critical repro at a reduced scale (links x sockets > 16 missing paths per key).
    const minter = createUser(db, "Minter");
    const projectId = createProject(server, db, minter, { "main.typ": "= Hi" });
    const links = Array.from({ length: 8 }, () => createShareLink(db, projectId, minter, { permission: "write" }));
    const socks: WsConn[] = [];
    for (let l = 0; l < links.length; l++) {
      for (let i = 0; i < 4; i++) socks.push(open(projectId, `nope/${l}/${i}.typ`, { shareToken: links[l] }));
    }
    const outcomes = await Promise.all(socks.map(outcome));
    expect(outcomes.filter((o) => o === "synced")).toHaveLength(16);
    expect(outcomes.filter((o) => o !== "synced")).toEqual(Array(16).fill("1013 Too many open documents; close some tabs"));

    // Another user opening their own existing file is served.
    const other = createUser(db, "Other");
    const otherProject = createProject(server, db, other, { "main.typ": "= Mine" });
    await open(otherProject, "main.typ", { cookie: await authCookie(other) }).next("sync");
  });

  it("a key releases a document when its sockets detach, not at unload (D-116 G2)", async () => {
    const owner = createUser(db, "Busy");
    const files: Record<string, string> = {};
    for (let i = 0; i <= 64; i++) files[`b${i}.typ`] = `= ${i}`;
    const projectId = createProject(server, db, owner, files);
    const link = createShareLink(db, projectId, owner, { permission: "write" });
    const cookie = await authCookie(owner);

    // Another key keeps all 64 documents live.
    for (let i = 0; i < 64; i++) await open(projectId, `b${i}.typ`, { shareToken: link }).next("sync");
    const mine: WsConn[] = [];
    for (let i = 0; i < 64; i++) {
      const c = open(projectId, `b${i}.typ`, { cookie });
      await c.next("sync");
      mine.push(c);
    }
    for (const c of mine) c.ws.close();
    await Promise.all(mine.map((c) => c.closed));

    // The server releases the sockets asynchronously after the close: retry briefly.
    let last = "";
    for (let attempt = 0; attempt < 50; attempt++) {
      const c = open(projectId, "b64.typ", { cookie });
      const r = await outcome(c);
      last = r;
      if (r === "synced") break;
      await new Promise((res) => setTimeout(res, 100));
    }
    expect(last).toBe("synced");
  });
});
