// D-117 (R5-L): frames in flight are charged at 8x their bytes in the memory ledger, and the process in-flight cap
// defaults to min(configured, budget / 8). The review's repro: 32 documents each processing one ~7 MB frame took RSS
// to 1,643 MB, over the 1,536 MB budget. Rust-only, release build, HEAVY_EXCLUSIVE, run once at the end (D-112):
//   HEAVY_EXCLUSIVE=1 bash .swarm/heavy.sh (build release first) then
//   RUST_SERVER_BIN=rust-server/target/release/typst-editor-server PARITY_FINAL_RUN=1 vitest run test/ws/resources-inflight.test.ts
// 32 documents each get one ~7 MB update frame at once; the server's RSS, sampled every 50 ms until every document has
// saved, stays within the budget plus the idle RSS (the margin).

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
const DOCS = 32;
const BUDGET_MB = 1536;
// 150,000 structs of this shape are 6.38 MB of JSON: 165,000 are about 7 MB.
const STRUCTS = 165_000;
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

describe.skipIf(TARGET === "node" || process.env.PARITY_FINAL_RUN !== "1")("D-117 (release): RSS with 32 frames of ~7 MB in flight", () => {
  let server: TestServer;
  let db: Db;
  let ownerId: string;
  let cookie: string;
  const conns: WsConn[] = [];

  beforeAll(async () => {
    server = await startServer({
      env: { YJS_MEMORY_BUDGET_MB: String(BUDGET_MB), YJS_SAVE_DEBOUNCE_MS: "200", YJS_TEST_LIMITS:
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

  it("32 documents processing one ~7 MB frame each keep RSS within the budget plus idle", async () => {
    const frame = updateFrame(bigUpdate(), { seq: 1 });
    expect(frame.length).toBeGreaterThan(6.5e6);
    expect(frame.length).toBeLessThan(8 * MIB);
    const projectId = createProject(server, db, ownerId, Object.fromEntries(Array.from({ length: DOCS }, (_, i) => [`f${i}.typ`, ""])));
    await sleep(2000);
    const idle = rssBytes(server);
    for (let i = 0; i < DOCS; i++) {
      const c = connect(server, projectId, `f${i}.typ`, { cookie });
      conns.push(c);
      await c.next("sync", { ms: 20_000 });
    }
    let peak = rssBytes(server);
    let done = false;
    const sampler = (async () => {
      while (!done) {
        peak = Math.max(peak, rssBytes(server));
        await sleep(50);
      }
    })();
    for (const c of conns) c.ws.send(frame);
    const outcomes = await Promise.all(
      conns.map((c) => c.next("saved", { ms: 600_000 }).then(() => "saved", () => "no saved")),
    );
    done = true;
    await sampler;
    const line =
      `D-117 RSS idle ${(idle / MIB).toFixed(1)} MB, peak ${(peak / MIB).toFixed(1)} MB (budget ${BUDGET_MB} MB), ` +
      `frame ${(frame.length / 1e6).toFixed(2)} MB, ${outcomes.filter((o) => o === "saved").length}/${DOCS} saved\n`;
    console.log(line);
    if (process.env.RSS_OUT) appendFileSync(process.env.RSS_OUT, line); // vitest's reporter may hide stdout
    expect(outcomes.every((o) => o === "saved")).toBe(true);
    expect(peak).toBeLessThanOrEqual(idle + BUDGET_MB * MIB);
  }, 900_000);
});
