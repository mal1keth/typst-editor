// D-117, D-222: frames in flight are charged at 32x their bytes in the memory ledger. With protocol v2, 32 documents each
// processing one ~7 MB frame took RSS to 1,643 MB, over the 1,536 MB budget; the same updates are 1.85 MB each in v3. Release build, HEAVY_EXCLUSIVE, run once at the end (D-112):
//   HEAVY_EXCLUSIVE=1 bash .swarm/heavy.sh (build release first) then
//   RUST_SERVER_BIN=rust-server/target/release/typst-editor-server PARITY_FINAL_RUN=1 vitest run test/ws/resources-inflight.test.ts
// 32 documents each get one 1.85 MB update frame at once; the server's RSS, sampled every 50 ms until every document has
// saved, stays within the budget plus the idle RSS (the margin).

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { authCookie } from "../../src/auth.js";
import { createProject, createUser, openDb, type Db } from "../../src/db.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { connectV3, savedUpTo3, updateV3, type V3Conn } from "../../src/ws3.js";
import { docText, serverText } from "../../src/ws.js";
import { sleep, rssBytes, report } from "../../src/util.js";

const MIB = 1024 * 1024;
const DOCS = 32;
const BUDGET_MB = 1536;
// The most one frame may add (max_new_structs, D-125): 1.85 MB in this shape.
const STRUCTS = 150_000;
const SEQ = 1;
/** Each of the 32 clients has its own address (X-Real-IP; loopback is a trusted proxy), as 32 users would (D-125). */
const ipOf = (i: number) => `10.77.${Math.floor(i / 250)}.${(i % 250) + 1}`;

/** One update of about STRUCTS structs: "xy" appended and the "x" deleted, so no two structs merge. */
function bigUpdate(): { update: Uint8Array; text: string } {
  const doc = new Y.Doc();
  const text = doc.getText("content");
  doc.transact(() => {
    for (let i = 0; i < STRUCTS / 2; i++) {
      text.insert(text.length, "xy");
      text.delete(text.length - 2, 1);
    }
  });
  return { update: Y.encodeStateAsUpdate(doc), text: docText(doc) };
}

const LIMITS =
  "session_capacity_ms=100000000,identity_capacity_ms=100000000,process_capacity_ms=100000000," +
  "session_refill_ms=1000000,identity_refill_ms=1000000,process_refill_ms=1000000";

describe.skipIf(process.env.PARITY_FINAL_RUN !== "1")("D-117/D-215/D-216 (release): RSS with 32 frames of 150,000 structs in flight", () => {
  let server: TestServer;
  let db: Db;
  let ownerId: string;
  let cookie: string;
  const conns: V3Conn[] = [];

  beforeAll(async () => {
    server = await startServer({
      env: { RUST_LOG: process.env.RUST_LOG ?? "info", YJS_MEMORY_BUDGET_MB: String(BUDGET_MB), YJS_SAVE_DEBOUNCE_MS: "200", YJS_TEST_LIMITS: LIMITS },
    });
    db = openDb(server);
    ownerId = createUser(db, "Owner");
    cookie = await authCookie(ownerId);
  });

  afterAll(stopAll);

  it("32 documents processing one such frame each keep RSS within the budget x 1.6 plus idle", async () => {
    const big = bigUpdate();
    const frame = updateV3(big.update, { seq: SEQ });
    expect(frame.length).toBeGreaterThan(1e6);
    expect(frame.length).toBeLessThan(8 * MIB);
    const projectId = createProject(server, db, ownerId, Object.fromEntries(Array.from({ length: DOCS }, (_, i) => [`f${i}.typ`, ""])));
    await sleep(2000);
    const idle = rssBytes(server);
    for (let i = 0; i < DOCS; i++) {
      const c = connectV3(server, projectId, `f${i}.typ`, { cookie, realIp: ipOf(i) });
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
    for (const c of conns) c.sendBinary(frame);
    const closes: string[] = conns.map(() => "");
    conns.forEach((c, i) => void c.closed.then((x) => (closes[i] = `closed ${x.code} ${x.reason}`)));
    const deadline = Date.now() + 600_000;
    while (Date.now() < deadline && !conns.every((c, i) => savedUpTo3(c, SEQ) || closes[i] !== "")) await sleep(50);
    done = true;
    await sampler;
    const outcomes: string[] = [];
    const refusedWithSaved: number[] = [];
    for (let i = 0; i < DOCS; i++) {
      const text = await serverText(server, projectId, `f${i}.typ`, { cookie, realIp: ipOf(i) }).catch(() => "");
      const applied = text === big.text;
      const saved = savedUpTo3(conns[i], SEQ);
      // No `saved` may carry the seq of a frame the server refused (closed, or its content never applied).
      if (saved && (!applied || closes[i] !== "")) refusedWithSaved.push(i);
      outcomes.push(applied && saved ? "saved" : `not saved: content applied ${applied}, saved ${saved}, ${closes[i] || "open"}`);
    }
    report(
      `D13 v3 RSS idle ${(idle / MIB).toFixed(1)} MB, peak ${(peak / MIB).toFixed(1)} MB (budget ${BUDGET_MB} MB), ` +
        `frame ${(frame.length / 1e6).toFixed(2)} MB, ${outcomes.filter((o) => o === "saved").length}/${DOCS} saved`,
    );
    if (outcomes.some((o) => o !== "saved")) console.log(outcomes.map((o, i) => `  f${i}: ${o}`).join("\n"));
    expect(refusedWithSaved).toEqual([]);
    expect(outcomes.every((o) => o === "saved")).toBe(true);
    expect(peak).toBeLessThanOrEqual(idle + BUDGET_MB * MIB * 1.6);
  }, 900_000);
});

// D-215: scan memory is in the ledger. D2's S5 layout (n four-byte structs of one client, each with an origin) is
// 4 bytes per struct on the wire and costs far more to scan: 16 users each send one 8 MB frame at once and every one
// is refused 1013, with RSS held within idle + 512 MiB x 1.6.
const SCAN_BUDGET_MB = 512;
const SCAN_USERS = 16;
const SCAN_STRUCTS = 2_000_000;

function varuint(n: number): number[] {
  const out: number[] = [];
  while (n > 0x7f) {
    out.push(0x80 | (n & 0x7f));
    n = Math.floor(n / 128);
  }
  out.push(n);
  return out;
}

/** v1 bytes of one client with `n` four-byte structs (info 0x81, origin client 1, origin clock 0, len 1). */
function adversarial(n: number): Uint8Array {
  const head = [1, ...varuint(n), 1, 0];
  const out = new Uint8Array(head.length + n * 4 + 1);
  out.set(head, 0);
  let at = head.length;
  for (let i = 0; i < n; i++) {
    out[at++] = 0x81;
    out[at++] = 1;
    out[at++] = 0;
    out[at++] = 1;
  }
  out[at] = 0;
  return out;
}

describe.skipIf(process.env.PARITY_FINAL_RUN !== "1")("D-215 (release, v3): RSS with 16 scan-expanding frames of ~8 MB", () => {
  let server: TestServer;
  let db: Db;
  const conns: V3Conn[] = [];

  beforeAll(async () => {
    server = await startServer({
      realBudgets: true /* D-224: this file tests budgets. */,
      env: {
        RUST_LOG: process.env.RUST_LOG ?? "info",
        YJS_MEMORY_BUDGET_MB: String(SCAN_BUDGET_MB),
        YJS_SAVE_DEBOUNCE_MS: "200",
        YJS_TEST_LIMITS: LIMITS,
        // D-231: on macOS only, libmalloc's large-entry cache keeps freed scan buffers resident (ps RSS 1.1-1.4 GB
        // while the live heap peaks at 323 MB); MallocSpaceEfficient=1 returns them. Linux (CI, production) runs with
        // no allocator setting and must meet the same bound. The bound itself is unchanged.
        ...(process.platform === "darwin" ? { MallocSpaceEfficient: "1" } : {}),
      },
    });
    db = openDb(server);
  });

  afterAll(stopAll);

  it("16 users each sending one 2,000,000-struct frame are all refused 1013 within idle + budget x 1.6", async () => {
    const frame = updateV3(adversarial(SCAN_STRUCTS), { seq: SEQ });
    expect(frame.length).toBeGreaterThan(8_000_000);
    expect(frame.length).toBeLessThan(8 * MIB);
    const cookies: string[] = [];
    const projects: string[] = [];
    for (let i = 0; i < SCAN_USERS; i++) {
      const id = createUser(db, `Scan${i}`);
      cookies.push(await authCookie(id));
      projects.push(createProject(server, db, id, { "main.typ": "" }));
    }
    await sleep(2000);
    const idle = rssBytes(server);
    for (let i = 0; i < SCAN_USERS; i++) {
      const c = connectV3(server, projects[i], "main.typ", { cookie: cookies[i], realIp: ipOf(i) });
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
    const closes: { code: number; reason: string }[] = [];
    const all = Promise.all(conns.map((c, i) => c.closed.then((x) => void (closes[i] = x))));
    for (const c of conns) c.sendBinary(frame);
    await Promise.race([all, sleep(600_000)]);
    done = true;
    await sampler;
    report(
      `D13 scan RSS idle ${(idle / MIB).toFixed(1)} MB, peak ${(peak / MIB).toFixed(1)} MB (budget ${SCAN_BUDGET_MB} MB, ` +
        `bound ${((idle + SCAN_BUDGET_MB * MIB * 1.6) / MIB).toFixed(1)} MB), frame ${(frame.length / 1e6).toFixed(2)} MB, ` +
        `${closes.filter((c) => c?.code === 1013).length}/${SCAN_USERS} closed 1013`,
    );
    const odd = closes.map((c, i) => `${i}: ${c?.code} ${c?.reason}`).filter((l) => !/ 1013 /.test(l));
    if (odd.length > 0) report(`D13 scan unexpected closes: ${odd.join("; ")}`);
    for (let i = 0; i < SCAN_USERS; i++) {
      expect(closes[i]?.code, `socket ${i}`).toBe(1013);
      expect(closes[i]?.reason, `socket ${i}`).toMatch(/^Update too costly to apply; (document reset|reconnect)$/);
    }
    expect(peak).toBeLessThanOrEqual(idle + SCAN_BUDGET_MB * MIB * 1.6);
  }, 900_000);
});
