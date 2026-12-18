// D-114/D-123 (R4-A1, R4-A1b): RSS returns to the OS after a spike. Rust-only, release build, HEAVY_EXCLUSIVE, run once:
//   HEAVY_EXCLUSIVE=1 bash .swarm/heavy.sh (build release first) then
//   RUST_SERVER_BIN=rust-server/target/release/typst-editor-server PARITY_FINAL_RUN=1 vitest run test/ws/resources-rss.test.ts
// Twenty documents of about 5 MB of yrs memory each are opened and closed; once they unload and 10 s pass,
// the server's RSS is at most idle + 40 MB.

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { authCookie } from "../../src/auth.js";
import { createProject, createUser, openDb, type Db } from "../../src/db.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import { connect, updateFrame, type WsConn } from "../../src/ws.js";

const MIB = 1024 * 1024;
const DOCS = 20;
// ~191 bytes of ledger per struct (limits.rs bytes_per_struct): 27,000 structs is about 5 MB.
const STRUCTS = 27_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The server's resident set in bytes (`ps`; the listener's pid from `lsof`). */
function rssBytes(server: TestServer): number {
  const pid = execFileSync("lsof", ["-t", "-sTCP:LISTEN", `-iTCP:${server.port}`]).toString().trim().split("\n")[0];
  return Number(execFileSync("ps", ["-o", "rss=", "-p", pid]).toString().trim()) * 1024;
}

/** One update of about STRUCTS structs: "xy" appended and the "x" deleted, so no two structs merge. */
function bigUpdate(): Uint8Array {
  const doc = new Y.Doc();
  const text = doc.getText("content");
  doc.transact(() => {
    for (let i = 0; i < STRUCTS / 2; i++) {
      text.insert(text.length, "xy");
      text.delete(text.length - 2, 1);
    }
  });
  return Y.encodeStateAsUpdate(doc);
}

// D-123: glibc's malloc_trim (memtrim.rs, every 10 s) is what returns memory, so the row runs on Linux only.
describe.skipIf(TARGET === "node" || process.env.PARITY_FINAL_RUN !== "1" || process.platform !== "linux")("D-123 (release): RSS after a spike", () => {
  let server: TestServer;
  let db: Db;
  let ownerId: string;
  let cookie: string;
  const conns: WsConn[] = [];

  beforeAll(async () => {
    server = await startServer({
 realBudgets: true, // D-224: this file tests budgets.
      env: { YJS_SAVE_DEBOUNCE_MS: "200", YJS_GC_MS: "1000", YJS_TEST_LIMITS:
          "session_capacity_ms=100000000,identity_capacity_ms=100000000,process_capacity_ms=100000000," +
          "session_refill_ms=1000000,identity_refill_ms=1000000,process_refill_ms=1000000", },
    });
    db = openDb(server);
    ownerId = createUser(db, "Owner");
    cookie = await authCookie(ownerId);
  });

  afterAll(async () => {
    for (const c of conns) c.terminate();
    db?.close();
    await server?.stop();
    await stopAll();
  });

  it("20 documents of about 5 MB, closed and unloaded, leave RSS within 40 MB of idle", async () => {
    const update = bigUpdate();
    const projectId = createProject(server, db, ownerId, Object.fromEntries(Array.from({ length: DOCS }, (_, i) => [`f${i}.typ`, ""])));
    await sleep(2000);
    const idle = rssBytes(server);
    for (let i = 0; i < DOCS; i++) {
      const c = connect(server, projectId, `f${i}.typ`, { cookie });
      conns.push(c);
      await c.next("sync", { ms: 20_000 });
      c.ws.send(updateFrame(update, { seq: 1 }));
      const saved = await c.next("saved", { ms: 60_000 }).catch(() => undefined);
      if (saved === undefined) throw new Error(`document ${i}: no "saved" after the update: ${JSON.stringify(await Promise.race([c.closed, sleep(1000)]))}`);
    }
    const peak = rssBytes(server);
    for (const c of conns) c.terminate();
    // The server has no observable for "documents unloaded" (no log line, no stats endpoint; the memory ledger is
    // internal), so wait: the unload timer (YJS_GC_MS=1000), then past two 10 s trim checks, then until RSS is
    // stable (three samples 2 s apart within 2 MB) or 60 s.
    await sleep(5000);
    await sleep(21_000);
    let after = rssBytes(server);
    for (let stable = 0, waited = 0; stable < 3 && waited < 60_000; waited += 2000) {
      await sleep(2000);
      const next = rssBytes(server);
      stable = Math.abs(next - after) <= 2 * MIB ? stable + 1 : 0;
      after = next;
    }
    const line = `RSS idle ${(idle / MIB).toFixed(1)} MB, peak ${(peak / MIB).toFixed(1)} MB, after ${(after / MIB).toFixed(1)} MB\n`;
    console.log(line);
    if (process.env.RSS_OUT) appendFileSync(process.env.RSS_OUT, line); // vitest's reporter may hide stdout
    expect(after).toBeLessThanOrEqual(idle + 40 * MIB);
  }, 300_000);
});
