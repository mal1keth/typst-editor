// Rust-only (D-104): document caps in the open path. A read-only identity keeps at most four live
// documents for paths missing on disk; the fifth is refused 1008 "File not found". Node has no
// such cap (its reader on a deleted file stays allowed), so the row is skipped there.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
});
