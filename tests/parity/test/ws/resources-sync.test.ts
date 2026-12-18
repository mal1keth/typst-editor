// D-102 (R4-T3, round-4 F4): sockets that never read do not pin a whole-document sync.
// Rust-only (Node has no write-stall rule): the server writes a large sync in 32 KiB fragments,
// and a socket that takes less than 16 KiB in 30 s while output is pending is dropped without a
// close frame. An honest reader of the same document still gets the whole sync.

import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProject, createShareLink, createUser, openDb, type Db } from "../../src/db.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import WebSocket from "ws";
import { connect, docText, syncDoc, type WsConn } from "../../src/ws.js";

const FILE = "main.typ";
const MIB = 1024 * 1024;
/** D-102's write-stall window. */
const STALL_WINDOW_MS = 30_000;
/** What the kernels may still be draining after the window (the client reads them on resume). */
const KERNEL_SLACK_MS = 10_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The server process's resident set in KiB (the process listening on `port`). */
function rssKib(port: number): number {
  const pid = execFileSync("lsof", ["-t", `-iTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf-8" }).trim().split("\n")[0];
  return Number(execFileSync("ps", ["-o", "rss=", "-p", pid], { encoding: "utf-8" }).trim());
}

describe.skipIf(TARGET === "node")("D-102: the write-stall rule (F4)", () => {
  let server: TestServer;
  let db: Db;
  let ownerId: string;
  const sockets: WsConn[] = [];

  beforeAll(async () => {
    server = await startServer({ realBudgets: true /* D-224: this file tests budgets. */, env: { YJS_SAVE_DEBOUNCE_MS: "60000", YJS_GC_MS: "60000" } });
    db = openDb(server);
    ownerId = createUser(db, "Owner");
  });

  afterAll(async () => {
    for (const s of sockets) s.terminate();
    db?.close();
    await server?.stop();
    await stopAll();
  });

  /** A read-link socket that stops reading as soon as it is open. */
  function stalled(projectId: string, link: string, i: number): WsConn {
    const c = connect(server, projectId, FILE, { shareToken: link, session: `stall-${i}-0123456`, realIp: `10.44.0.${i}` });
    c.ws.once("open", () => c.pause());
    sockets.push(c);
    return c;
  }

  it("10 read-link sockets that never read a 2 MB document are dropped; an honest reader gets it all", async () => {
    const text = "x".repeat(2 * MIB);
    const projectId = createProject(server, db, ownerId, { [FILE]: text });
    const link = createShareLink(db, projectId, ownerId, { permission: "read" });

    const stalls = Array.from({ length: 10 }, (_, i) => stalled(projectId, link, i + 1));
    await Promise.all(stalls.map((c) => new Promise<void>((r) => c.ws.once("open", () => r()))));

    const honest = connect(server, projectId, FILE, { shareToken: link, session: "honest-0123456789", realIp: "10.44.1.1" });
    sockets.push(honest);
    const sync = await honest.next("sync", { ms: 60_000 });
    expect(sync.readOnly).toBe(true);
    expect(docText(syncDoc(sync))).toBe(text);

    // Past the window (plus what the kernels hold), every stalled socket was dropped: once it
    // reads again it finds the connection gone (no close frame: 1006) and never a whole sync.
    await sleep(STALL_WINDOW_MS + KERNEL_SLACK_MS);
    for (const c of stalls) c.resume();
    const closed = await Promise.all(
      stalls.map((c) => Promise.race([c.closed, sleep(15_000).then(() => ({ code: -1, reason: "still open" }))])),
    );
    expect(closed.map((c) => c.code)).toEqual(stalls.map(() => 1006));
    expect(stalls.map((c) => c.count("sync"))).toEqual(stalls.map(() => 0));
    expect(honest.ws.readyState).toBe(1);
  }, 150_000);

  /** A write-link socket (one IP, like D-121.4's repro) that stops reading as soon as it is open. */
  function stalledWriter(projectId: string, link: string, i: number): WsConn {
    const c = connect(server, projectId, FILE, { shareToken: link, session: `wstall-${i}-012345`, realIp: "10.46.0.1" });
    c.ws.once("open", () => c.pause());
    sockets.push(c);
    return c;
  }

  // R6-S (D-121.4, H4): every socket's sync shares the document's data; the write-stall rule still
  // drops writers that never read, and an honest writer gets the whole sync intact.
  it("30 write-link sockets that never read a 2 MB document are dropped; an honest writer gets it all", async () => {
    const text = "w".repeat(2 * MIB);
    const projectId = createProject(server, db, ownerId, { [FILE]: text });
    const link = createShareLink(db, projectId, ownerId, { permission: "write" });

    const stalls = Array.from({ length: 30 }, (_, i) => stalledWriter(projectId, link, i + 1));
    await Promise.all(stalls.map((c) => new Promise<void>((r) => c.ws.once("open", () => r()))));

    const honest = connect(server, projectId, FILE, { shareToken: link, session: "whonest-0123456789", realIp: "10.46.1.1" });
    sockets.push(honest);
    const sync = await honest.next("sync", { ms: 60_000 });
    expect(sync.type).toBe("sync");
    expect(sync.readOnly).toBeUndefined();
    expect(typeof sync.lineage).toBe("string");
    expect(docText(syncDoc(sync))).toBe(text);

    await sleep(STALL_WINDOW_MS + KERNEL_SLACK_MS);
    for (const c of stalls) c.resume();
    const closed = await Promise.all(
      stalls.map((c) => Promise.race([c.closed, sleep(15_000).then(() => ({ code: -1, reason: "still open" }))])),
    );
    expect(closed.map((c) => c.code)).toEqual(stalls.map(() => 1006));
    expect(stalls.map((c) => c.count("sync"))).toEqual(stalls.map(() => 0));
    expect(honest.ws.readyState).toBe(1);
  }, 150_000);

  // D-121.4 (H4): the release RSS row of the repro, run only in the final release run
  // (RUST_SERVER_BIN=rust-server/target/release/typst-editor-server PARITY_FINAL_RUN=1).
  it.skipIf(process.env.PARITY_FINAL_RUN !== "1")(
    "[final release run] 200 write-link sockets from one IP that never read a 2 MB document grow RSS by at most 60 MB",
    async () => {
      const text = "v".repeat(2 * MIB + 100 * 1024);
      const projectId = createProject(server, db, ownerId, { [FILE]: text });
      const link = createShareLink(db, projectId, ownerId, { permission: "write" });
      const honest = connect(server, projectId, FILE, { shareToken: link, session: "rss-whonest-01234", realIp: "10.47.1.1" });
      sockets.push(honest);
      await honest.next("sync", { ms: 60_000 });
      await sleep(1_000);
      const before = rssKib(server.port);

      // Four links: each link identity holds at most 64 sockets (D-104's per-identity cap).
      const links = Array.from({ length: 4 }, () => createShareLink(db, projectId, ownerId, { permission: "write" }));
      const stalls = Array.from({ length: 200 }, (_, i) => stalledWriter(projectId, links[i % 4]!, 1_000 + i));
      await Promise.all(stalls.map((c) => new Promise<void>((r) => c.ws.once("open", () => r()))));
      await sleep(5_000);
      const during = rssKib(server.port);
      console.log(`RSS before ${before} KiB, with 200 stalled writers ${during} KiB`);
      expect(during - before).toBeLessThanOrEqual(60 * 1024);
    },
    150_000,
  );

  // D-110/D-112: an RSS row. It needs a release build (RUST_SERVER_BIN) and HEAVY_EXCLUSIVE=1, so it
  // runs only in the final release run on the final tip, never in a leaf's acceptance.
  it.skipIf(process.env.HEAVY_EXCLUSIVE !== "1")(
    "[final release run] 50 read-link sockets that never read a 2 MB document grow RSS by at most 60 MB",
    async () => {
      const text = "x".repeat(2 * MIB);
      const projectId = createProject(server, db, ownerId, { [FILE]: text });
      const link = createShareLink(db, projectId, ownerId, { permission: "read" });
      const honest = connect(server, projectId, FILE, { shareToken: link, session: "rss-honest-012345", realIp: "10.45.1.1" });
      sockets.push(honest);
      await honest.next("sync", { ms: 60_000 });
      await sleep(1_000);
      const before = rssKib(server.port);

      const stalls = Array.from({ length: 50 }, (_, i) => stalled(projectId, link, 100 + i));
      await Promise.all(stalls.map((c) => new Promise<void>((r) => c.ws.once("open", () => r()))));
      await sleep(5_000);
      const during = rssKib(server.port);
      console.log(`RSS before ${before} KiB, with 50 stalled readers ${during} KiB`);
      expect(during - before).toBeLessThanOrEqual(60 * 1024);
    },
    150_000,
  );

  // D-226: a v3 resume with an empty sv is a whole-document diff; it must not be a private copy per
  // socket. Same final-run gating and bound as the row above.
  it.skipIf(process.env.HEAVY_EXCLUSIVE !== "1")(
    "[final release run] 50 read-link v3 sockets with sv=AA that never read a 250k-character document grow RSS by at most 60 MB",
    async () => {
      const projectId = createProject(server, db, ownerId, { [FILE]: "x".repeat(250_000) });
      const link = createShareLink(db, projectId, ownerId, { permission: "read" });
      const url = (q: string) => `${server.wsBase}/ws/yjs/${projectId}/${encodeURIComponent(FILE)}?v=3&shareToken=${encodeURIComponent(link)}&${q}`;
      const first = new WebSocket(url("session=v3-first-0123456"), { headers: { "X-Real-IP": "10.46.1.1" } });
      const frame = await new Promise<Buffer>((resolve, reject) => {
        first.once("message", (d) => resolve(d as Buffer));
        first.once("error", reject);
      });
      // Frame: tag, u32 header length, header JSON, ...
      const lineage = JSON.parse(frame.subarray(5, 5 + frame.readUInt32BE(1)).toString("utf-8")).lineage as string;
      await sleep(1_000);
      const before = rssKib(server.port);

      const raw: WebSocket[] = [];
      for (let i = 0; i < 50; i++) {
        const ws = new WebSocket(url(`session=v3-stall-${i}-012345&lineage=${encodeURIComponent(lineage)}&sv=AA`), {
          headers: { "X-Real-IP": `10.46.0.${i + 1}` },
        });
        ws.once("open", () => ws.pause());
        raw.push(ws);
      }
      await Promise.all(raw.map((ws) => new Promise<void>((r) => ws.once("open", () => r()))));
      await sleep(5_000);
      const during = rssKib(server.port);
      console.log(`RSS before ${before} KiB, with 50 stalled v3 sv=AA readers ${during} KiB`);
      for (const ws of [...raw, first]) ws.terminate();
      expect(during - before).toBeLessThanOrEqual(60 * 1024);
    },
    150_000,
  );
});
