// Rust-only socket tests of the measured-time budgets (plan §3.3; WS-10). Node v2 has no budgets, so the whole file is
// skipped for PARITY_TARGET=node. It translates the socket-level rows of Phase C's ws-budget.test.ts (perf/phase-c @
// 5508129): a stream of costly updates is cut off (1013, then 1008 for a session that keeps coming back), fresh sessions
// of one account share a bucket, the process bucket sheds only the identity that spent most, a repeat kill starts a
// cooldown, and an identity in debt is not served. D-086 (replacing D-077) keys budgets per share link: each link has its
// own bucket, a minter's links share a parent of four buckets, and read-only sockets have their own `read:` identities,
// so every connect is gated (read ones too) while a writer's cooldown never refuses its reads (K3). The small budgets
// come from YJS_TEST_LIMITS (C8).
// The documents are files on disk (one big item of the server's own client, found from the sync), so no frame of a seeder
// is charged to the identities under test.
import { afterAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";
import { authCookie } from "../../src/auth.js";
import {
  addCollaborator,
  createProject,
  createShareLink,
  createUser,
  openDb,
  projectDir,
  type Db,
} from "../../src/db.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import { connect, docText, syncDoc, until, updateFrame, type CloseInfo, type ConnectOptions, type ServerMsg, type WsConn } from "../../src/ws.js";
import { strItem, v1 } from "../../../../apps/server/scripts/crdt-bench/shapes.js";

const FILE = "main.typ";
const SLOW_DOWN = "Too many costly changes; slow down";
const RESET = "Document reset; reconnect";
const TOO_COSTLY = "Update too costly to apply; reconnect";
/** D-133: the sender of the frame that reset the document gets its own reason on Rust; Node sends it RESET. */
const SENDER_RESET = TARGET === "rust" ? "Update too costly to apply; document reset" : RESET;

interface World {
  server: TestServer;
  db: Db;
  ownerId: string;
  cookie: string;
}

const conns: WsConn[] = [];
const dbs: Db[] = [];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function boot(limits: string[], env: Record<string, string> = {}): Promise<World> {
  const server = await startServer({
 realBudgets: true, // D-224: this file tests budgets.
    env: { YJS_SAVE_DEBOUNCE_MS: "200", YJS_GC_MS: "60000", YJS_TEST_LIMITS: limits.join(","), ...env },
  });
  const db = openDb(server);
  dbs.push(db);
  const ownerId = createUser(db, "Owner");
  return { server, db, ownerId, cookie: await authCookie(ownerId) };
}

afterAll(async () => {
  for (const c of conns) c.terminate();
  for (const d of dbs) d.close();
  await stopAll();
});

/** A document of 2*BATCH*n characters, and the k-th update: it deletes every other character of the k-th 2*BATCH. */
const BATCH = 20_000;
const BATCHES = 30;
const bigFile = "ab".repeat(BATCH * BATCHES);

function project(w: World, text = bigFile): string {
  return createProject(w.server, w.db, w.ownerId, { [FILE]: text });
}

function open(w: World, projectId: string, session: string, opts: ConnectOptions = {}): WsConn {
  const withCookie = opts.cookie === undefined && opts.shareToken === undefined ? { ...opts, cookie: w.cookie } : opts;
  const c = connect(w.server, projectId, FILE, { ...withCookie, session });
  conns.push(c);
  return c;
}

const savedUpTo = (c: WsConn, seq: number) => c.messages.some((m) => m.type === "saved" && (m.seq ?? 0) >= seq);
const send = (c: WsConn, u: Uint8Array, seq: number) => c.sendRaw(updateFrame(u, { seq }));
const isOpen = (c: WsConn) => c.ws.readyState === 1;
const serverClientOf = (sync: ServerMsg) => [...syncDoc(sync).store.clients.keys()][0];

/** The k-th batch of deletes under the server's client. */
function batch(serverClient: number, k: number): Uint8Array {
  const ranges: [number, number][] = [];
  for (let i = k * BATCH; i < (k + 1) * BATCH; i++) ranges.push([2 * i + 1, 1]);
  return v1([], [{ client: serverClient, ranges }]);
}

/** The update `tab` makes by typing `mark` at the front. */
function type(tab: Y.Doc, mark: string): Uint8Array {
  let out!: Uint8Array;
  const on = (u: Uint8Array) => (out = u);
  tab.on("update", on);
  tab.getText("content").insert(0, mark);
  tab.off("update", on);
  return out;
}

/** The first of: the socket closing (before any sync), or its sync (null). */
const closedBeforeSync = (c: WsConn): Promise<CloseInfo | null> =>
  Promise.race([c.closed, c.next("sync", { ms: 20_000 }).then(() => null)]);

const SLOW_CLOSE = { code: 1013, reason: SLOW_DOWN };

/** Sends costly batches (from the `from`-th, wrapping around) in rounds of ten until `c` is closed; its close, or null. */
async function spendUntilClosed(c: WsConn, sc: number, from: number): Promise<CloseInfo | null> {
  for (let round = 0; round < 20; round++) {
    for (let i = 1; i <= 10; i++) send(c, batch(sc, (from + round * 10 + i - 1) % BATCHES), round * 10 + i);
    const closed = await Promise.race([
      c.closed,
      until(() => savedUpTo(c, round * 10 + 10), "round saved", 20_000).then(
        () => null,
        () => null,
      ),
    ]);
    if (closed) return closed;
  }
  return Promise.race([c.closed, sleep(5_000).then(() => null)]);
}

describe.skipIf(TARGET !== "rust")("a stream of costly updates is cut off", () => {
  it("one session: 1013, then 1013, then 1008 once it has been closed three times; an honest tab keeps editing", async () => {
    // Each update costs some tens of ms; this budget lasts a few of them.
    const w = await boot(["session_capacity_ms=100", "session_refill_ms=5"]);
    const projectId = project(w);
    const attacker = open(w, projectId, "tab-a-0123456789");
    const sync = await attacker.next("sync", { ms: 20_000 });
    const sc = serverClientOf(sync);

    const honest = open(w, projectId, "tab-h-0123456789");
    const tab = syncDoc(await honest.next("sync", { ms: 20_000 }));
    let seq = 0;
    const typed: string[] = [];
    const typing = setInterval(() => {
      const mark = `<H${seq}>`;
      typed.push(mark);
      send(honest, type(tab, mark), ++seq);
    }, 80);
    try {
      const t0 = Date.now();
      for (let k = 0; k < 20; k++) send(attacker, batch(sc, k), k + 1);
      expect(await attacker.closed).toEqual(SLOW_CLOSE);
      console.log(`stream cut off after ${Date.now() - t0} ms`);
      expect(Date.now() - t0).toBeLessThan(10_000);

      // The same session comes back (its edits are kept by the client) and is closed again.
      const second = open(w, projectId, "tab-a-0123456789");
      await second.next("sync", { ms: 20_000 });
      send(second, batch(sc, 20), 21);
      expect(await second.closed).toEqual(SLOW_CLOSE);

      const third = open(w, projectId, "tab-a-0123456789");
      await third.next("sync", { ms: 20_000 });
      send(third, batch(sc, 21), 22);
      expect(await third.closed).toEqual({ code: 1008, reason: SLOW_DOWN });
      await sleep(1000);
    } finally {
      clearInterval(typing);
    }

    await until(() => savedUpTo(honest, seq), "honest edits saved", 20_000);
    expect(isOpen(honest)).toBe(true);
    expect(seq).toBeGreaterThan(8);
    const disk = () => readFileSync(join(projectDir(w.server, projectId), FILE), "utf8");
    await until(() => typed.every((m) => disk().includes(m)), "honest text on disk", 20_000);
  }, 120_000);

  it("fresh sessions of one account share a bucket", async () => {
    const w = await boot(["identity_capacity_ms=100", "identity_refill_ms=5"]);
    const projectId = project(w);
    let cut: CloseInfo | null = null;
    let sc = 0;
    for (let i = 0; i < BATCHES && !cut; i++) {
      const current = open(w, projectId, `tab-c${i}-0123456789`);
      // An identity in debt is closed at connect, before any sync.
      const early = await closedBeforeSync(current);
      if (early) {
        cut = early;
        break;
      }
      if (i === 0) sc = serverClientOf(current.messages.find((m) => m.type === "sync")!);
      send(current, batch(sc, i), 1);
      const outcome = await Promise.race([
        current.closed,
        until(() => savedUpTo(current, 1), "saved", 20_000).then(() => null),
      ]);
      if (outcome) cut = outcome;
      current.terminate();
    }
    expect(cut).toEqual(SLOW_CLOSE);
  }, 120_000);

  it("refused frames are charged: fresh sockets of one account that send frames over the counts are cut off", async () => {
    const w = await boot(["identity_capacity_ms=100", "identity_refill_ms=1", "max_new_structs=1000"]);
    const projectId = project(w, "Hello");
    // 100k items in a chain: over the counts, but the frame is scanned and reduced first.
    const costly = (client: number) =>
      v1([{ client, clock: 0, n: 100_000, write: (b) => { for (let i = 0; i < 100_000; i++) strItem(b, i === 0 ? null : [client, i - 1], null, "a"); } }]);
    let n = 0;
    let cut = false;
    for (; n < 80 && !cut; n++) {
      const current = open(w, projectId, `tab-c${n}-0123456789`);
      const early = await closedBeforeSync(current);
      if (early) {
        expect(early).toEqual(SLOW_CLOSE);
        cut = true;
        break;
      }
      send(current, costly(7 + n), 1);
      const closed = await current.closed;
      if (closed.reason === SLOW_DOWN) cut = true;
      else expect([SENDER_RESET, TOO_COSTLY]).toContain(closed.reason);
    }
    console.log(`refused frames drained the identity's bucket after ${n} sessions`);
    expect(cut).toBe(true);
    expect(n).toBeGreaterThan(0);
    // The refusals drained the account's bucket: a new socket is closed at connect.
    const probe = open(w, projectId, "tab-probe-0123456789");
    expect(await probe.closed).toEqual(SLOW_CLOSE);
    expect(probe.messages.filter((m) => m.type === "sync")).toHaveLength(0);
  }, 180_000);
});

describe.skipIf(TARGET !== "rust")("the budget follows the account, and the process as a whole", () => {
  it("each share link has its own bucket; a minter's links share four", async () => {
    const w = await boot(["identity_capacity_ms=80", "identity_refill_ms=0"]);
    const projectId = project(w);
    const seeder = open(w, projectId, "tab-s-0123456789");
    const sc = serverClientOf(await seeder.next("sync", { ms: 20_000 }));
    const minter = createUser(w.db, "Minter");
    const [linkA, linkB, linkC, linkD, linkE, linkF] = [1, 2, 3, 4, 5, 6].map(() =>
      createShareLink(w.db, projectId, minter, { permission: "write" }),
    );
    const a = open(w, projectId, "tab-a-0123456789", { shareToken: linkA });
    const b = open(w, projectId, "tab-b-0123456789", { shareToken: linkB });
    const e = open(w, projectId, "tab-e-0123456789", { shareToken: linkE });
    await a.next("sync", { ms: 20_000 });
    const tabB = syncDoc(await b.next("sync", { ms: 20_000 }));
    const tabE = syncDoc(await e.next("sync", { ms: 20_000 }));
    // A link that spends its own bucket is cut off ...
    expect(await spendUntilClosed(a, sc, 0)).toEqual(SLOW_CLOSE);
    // ... and another link of the same minter edits on.
    send(b, type(tabB, "x"), 1);
    await until(() => savedUpTo(b, 1), "link B saved", 20_000);
    expect(isOpen(b)).toBe(true);
    // Three more links spend: the minter's parent (four buckets) is drained, whether at their connects or by their frames.
    for (const [i, link] of [linkC, linkD, linkF].entries()) {
      const c = open(w, projectId, `tab-c${i}-0123456789`, { shareToken: link });
      const early = await closedBeforeSync(c);
      expect(early ?? (await spendUntilClosed(c, sc, 10 * (i + 1)))).toEqual(SLOW_CLOSE);
    }
    // Now every link of the minter is refused, even one that never spent.
    send(e, type(tabE, "y"), 1);
    expect(await e.closed).toEqual(SLOW_CLOSE);
    // The owner is another account and is not affected.
    expect(isOpen(seeder)).toBe(true);
  }, 180_000);

  it("a write-link holder cut off for spending leaves the minter's own socket editing (D-086)", async () => {
    const w = await boot(["identity_capacity_ms=80", "identity_refill_ms=1"]);
    const projectId = project(w);
    const seeder = open(w, projectId, "tab-s-0123456789");
    const sc = serverClientOf(await seeder.next("sync", { ms: 20_000 }));
    const minter = createUser(w.db, "Minter");
    addCollaborator(w.db, projectId, minter, "write");
    const link = createShareLink(w.db, projectId, minter, { permission: "write" });
    const holder = open(w, projectId, "tab-h-0123456789", { shareToken: link });
    const own = open(w, projectId, "tab-m-0123456789", { cookie: await authCookie(minter) });
    await holder.next("sync", { ms: 20_000 });
    const tab = syncDoc(await own.next("sync", { ms: 20_000 }));
    for (let k = 0; k < 20; k++) send(holder, batch(sc, k), k + 1);
    expect(await holder.closed).toEqual(SLOW_CLOSE);
    // The link's spending is the link identity's, not the minter's own.
    send(own, type(tab, "x"), 1);
    await until(() => savedUpTo(own, 1), "minter saved", 20_000);
    expect(isOpen(own)).toBe(true);
  }, 120_000);

  it("the process bucket sheds only the identity that spent the most", async () => {
    const w = await boot(["process_capacity_ms=15", "process_refill_ms=1"]);
    const projectId = project(w);
    const heavy = open(w, projectId, "tab-h-0123456789");
    const sc = serverClientOf(await heavy.next("sync", { ms: 20_000 }));
    const lightUser = createUser(w.db, "Light");
    const link = createShareLink(w.db, projectId, lightUser, { permission: "write" });
    const light = open(w, projectId, "tab-l-0123456789", { shareToken: link });
    const tab = syncDoc(await light.next("sync", { ms: 20_000 }));
    send(heavy, batch(sc, 0), 1);
    await Promise.race([heavy.closed, until(() => savedUpTo(heavy, 1), "heavy saved", 20_000)]);
    send(heavy, batch(sc, 1), 2);
    expect(await heavy.closed).toEqual(SLOW_CLOSE);
    // The light identity keeps editing while the process is over budget.
    send(light, type(tab, "x"), 1);
    await until(() => savedUpTo(light, 1), "light saved", 20_000);
    expect(isOpen(light)).toBe(true);
  }, 120_000);

  it("a repeat kill puts the identity in cooldown, and its writer sockets are refused at connect; a read-only one is not", async () => {
    // A 1 ms apply deadline kills any big frame; the identity's bucket refills at once, so only a cooldown can refuse it.
    const w = await boot(["apply_deadline=1", "identity_capacity_ms=1000", "identity_refill_ms=1000000"]);
    const projectId = project(w);
    const killer = createUser(w.db, "Killer");
    addCollaborator(w.db, projectId, killer, "write");
    const killerCookie = await authCookie(killer);
    const asKiller = (session: string, id = projectId) =>
      open(w, id, session, { cookie: killerCookie });
    // The sender is closed 1013 by the kill itself (D-066.2: §3.5's reason, never the debt the kill leaves).
    const killed = async (session: string) => {
      const c = asKiller(session);
      const sync = await c.next("sync", { ms: 20_000 });
      send(c, batch(serverClientOf(sync), 0), 1);
      const closed = await c.closed;
      expect(closed.code).toBe(1013);
      expect([SENDER_RESET, TOO_COSTLY]).toContain(closed.reason);
      expect(c.messages.filter((m) => m.type === "saved" && m.seq !== undefined)).toHaveLength(0);
    };

    // The first kill resets the document: every other socket of it gets 1013 "Document reset" (§3.5).
    const watcher = open(w, projectId, "tab-o0-0123456789");
    await watcher.next("sync", { ms: 20_000 });
    await killed("tab-k1-0123456789");
    expect(await watcher.closed).toEqual({ code: 1013, reason: RESET });
    await sleep(300);
    // One kill is a debt, not a cooldown: the next socket gets its sync.
    await killed("tab-k2-0123456789");
    await sleep(300);
    // The second kill within 5 minutes: cooldown; the bucket has refilled, so only the cooldown refuses.
    const refused = asKiller("tab-k3-0123456789");
    expect(await refused.closed).toEqual(SLOW_CLOSE);
    expect(refused.messages.filter((m) => m.type === "sync")).toHaveLength(0);

    // A read socket has its own `read:` identity (D-086): the same account may still read another project.
    const other = createProject(w.server, w.db, w.ownerId, { [FILE]: "Hello" });
    addCollaborator(w.db, other, killer, "read");
    const reader = asKiller("tab-k4-0123456789", other);
    const sync = await reader.next("sync", { ms: 20_000 });
    expect(sync.readOnly).toBe(true);
    expect(docText(syncDoc(sync))).toBe("Hello");
    // And another account is not affected.
    const owner = open(w, projectId, "tab-o-0123456789");
    await owner.next("sync", { ms: 20_000 });
    expect(isOpen(owner)).toBe(true);
  }, 120_000);

  it("readers without X-Real-IP share one IP bucket and are refused past its burst; the minter's write link edits on (N6, D-094)", async () => {
    const w = await boot(["identity_capacity_ms=20", "identity_refill_ms=0"]);
    const projectId = createProject(w.server, w.db, w.ownerId, { [FILE]: bigFile, "small.typ": "Hello" });
    const minter = createUser(w.db, "Minter");
    const readLink = createShareLink(w.db, projectId, minter, { permission: "read" });
    const writeLink = createShareLink(w.db, projectId, minter, { permission: "write" });
    const writer = connect(w.server, projectId, "small.typ", { shareToken: writeLink, session: "tab-w-0123456789" });
    conns.push(writer);
    const tab = syncDoc(await writer.next("sync", { ms: 20_000 }));
    // Each read connect pays its sync encode, to the read link's identity, until it is refused at connect.
    let refused: CloseInfo | null = null;
    let tries = 0;
    for (; tries < 200 && !refused; tries++) {
      const r = open(w, projectId, `tab-r${tries}-0123456789`, { shareToken: readLink });
      refused = await closedBeforeSync(r);
      r.terminate();
    }
    console.log(`the read link was refused at connect after ${tries} connects`);
    expect(refused).toEqual(SLOW_CLOSE);
    // The reads never touched the write link's bucket or its minter's.
    send(writer, type(tab, "x"), 1);
    await until(() => savedUpTo(writer, 1), "writer saved", 20_000);
    expect(isOpen(writer)).toBe(true);
  }, 180_000);
});

const CAPACITY_MS = 150;
const REFILL_MS_PER_S = 10;

describe.skipIf(TARGET !== "rust")("an identity in debt is not served", () => {
  it("its fresh sockets' near-limit updates are not applied, and a socket opened in debt gets no sync; it recovers as the bucket refills", async () => {
    // yjs_budget=debug: the server logs the identity's level at each refusal, which is how the row learns its debt.
    const w = await boot([`identity_capacity_ms=${CAPACITY_MS}`, `identity_refill_ms=${REFILL_MS_PER_S}`], {
      RUST_LOG: "yjs_budget=debug",
    });
    const lastRefusedLevel = (world: World): number => {
      const mine = `user:${world.ownerId}`;
      const levels = world.server
        .output()
        .split("\n")
        .filter((l) => l.includes("refused " + mine + ": identity "))
        .map((l) => Number(/identity (-?\d+) ms/.exec(l)![1]));
      if (levels.length === 0) throw new Error("the server logged no refusal of the identity");
      return levels[levels.length - 1];
    };
    const projectId = project(w);
    const spender = open(w, projectId, "tab-c0-0123456789");
    const sc = serverClientOf(await spender.next("sync", { ms: 20_000 }));
    // Sockets opened while the account is still in credit.
    const early = [1, 2, 3].map((i) => open(w, projectId, `tab-e${i}-0123456789`));
    for (const e of early) await e.next("sync", { ms: 20_000 });
    const watcher = early[0];
    // A second account's tab: its edit after the spender's close marks the end of the spender's relays.
    const other = createUser(w.db, "Barrier");
    addCollaborator(w.db, projectId, other, "write");
    const barrier = open(w, projectId, "tab-b0-0123456789", { cookie: await authCookie(other) });
    const barrierTab = syncDoc(await barrier.next("sync", { ms: 20_000 }));

    for (let k = 0; k < 20; k++) send(spender, batch(sc, k), k + 1);
    expect(await spender.closed).toEqual(SLOW_CLOSE);
    // The actor relays in order: once the barrier's edit reaches the watcher, every update the spender got applied has too.
    send(barrier, type(barrierTab, "z"), 1);
    await until(
      () =>
        watcher.messages.some(
          (m) =>
            m.type === "update" &&
            Y.decodeUpdate(Uint8Array.from(m.data as number[])).structs.some((st) => st.id.client === barrierTab.clientID),
        ),
      "the barrier's edit relayed",
      20_000,
    );
    const relayed = watcher.count("update");

    // Their first frames are near-limit updates; none is applied or relayed.
    const t0 = Date.now();
    early.slice(1).forEach((e, i) => send(e, batch(sc, 20 + i), 1));
    for (const e of early.slice(1)) expect(await e.closed).toEqual(SLOW_CLOSE);
    expect(Date.now() - t0).toBeLessThan(2000);
    // A socket opened now is closed before any sync.
    const late = open(w, projectId, "tab-l1-0123456789");
    expect(await late.closed).toEqual(SLOW_CLOSE);
    expect(late.messages.filter((m) => m.type === "sync")).toHaveLength(0);
    await sleep(100);
    expect(watcher.count("update")).toBe(relayed);

    // Once the bucket has refilled, a new socket works. A served connect is charged (the sync's encode, and the frame:
    // measured wall time, which a starved runner inflates to more than the whole 150 ms bucket: the measured charges of
    // a loaded run were 195 + 36 + 199 ms), so probing for recovery would put the identity straight back into debt.
    // Instead read the level the server logged at its last refusal (refusals are free), wait until the bucket is full
    // again at 10 ms per second, connect once, and then wait out whatever that connect charged (read from the process
    // bucket's debug log: every charge drops its level) before sending the one update. The document stays loaded
    // throughout by the barrier's socket (another account, open since before the debt, closed with the world), so no
    // attempt pays a rebuild; `barrier` is asserted open for that reason.
    expect(isOpen(barrier)).toBe(true);
    const processLevels = (): number[] =>
      w.server
        .output()
        .split("\n")
        .map((l) => /process budget (-?\d+) ms of/.exec(l))
        .filter((m): m is RegExpExecArray => m !== null)
        .map((m) => Number(m[1]));
    /** What the process bucket was charged by log lines after the first `from`: the sum of its level's drops. */
    const spentSince = (from: number): number => {
      const levels = processLevels();
      let spent = 0;
      for (let k = Math.max(from, 1); k < levels.length; k++) spent += Math.max(0, levels[k - 1] - levels[k]);
      return spent;
    };
    let worked = false;
    let closedAt = Date.now();
    for (let i = 0; !worked && i < 3; i++) {
      const level = lastRefusedLevel(w);
      const waitMs = Math.max(0, (CAPACITY_MS - level) * (1000 / REFILL_MS_PER_S) - (Date.now() - closedAt)) + 1500;
      console.log(`identity was at ${level} ms; waiting ${Math.round(waitMs)} ms for it to refill to ${CAPACITY_MS} ms`);
      await sleep(waitMs);
      const mark = processLevels().length;
      const s = open(w, projectId, `tab-r${i}-0123456789`);
      if (!(await closedBeforeSync(s))) {
        const tab = syncDoc(s.messages.find((m) => m.type === "sync")!);
        // The connect's own charge may exceed the bucket on a loaded runner: let it refill before the frame is judged.
        await sleep(500);
        const debt = Math.max(0, spentSince(mark) - CAPACITY_MS);
        if (debt > 0) {
          console.log(`the connect was charged ${Math.round(debt + CAPACITY_MS)} ms; waiting ${Math.round(debt * 100)} ms`);
          await sleep(debt * (1000 / REFILL_MS_PER_S) + 1000);
        }
        send(s, type(tab, "back"), 1);
        worked = await Promise.race([
          s.closed.then(() => false),
          until(() => savedUpTo(s, 1), "saved", 20_000).then(() => true),
        ]);
      }
      s.terminate();
      closedAt = Date.now();
    }
    expect(worked, "the identity was not served again after waiting for its bucket (capacity 150 ms) to refill at 10 ms/s").toBe(true);
  }, 180_000);
});

// D-068.3: v2 sends the whole document in every frame, so every honest keystroke pays a JSON parse and a scan of it. The
// session and identity budgets charge reduce + estimate + apply only, unless the frame has nothing new after reduction.
// The budgets are Phase C's shrunk to a tenth (capacity and refill alike), so a debug build's parse and scan of the big
// document would drain them within seconds if they were charged; YJS_V2_CHARGE=full shows that they would.
const SHRUNK = ["session_capacity_ms=200", "session_refill_ms=20", "identity_capacity_ms=600", "identity_refill_ms=60"];
const FRAMES = 40;

/** The whole state of `tab`, as v2's client sends it with every frame. */
const wholeState = (tab: Y.Doc) => Y.encodeStateAsUpdate(tab);

/** A tab of a fresh big project that types FRAMES keystrokes at random places, one every 200 ms, each sent as the whole
 * state. Resolves with the socket's close, or null when it stayed open and every frame was saved. */
async function typeWholeStates(w: World, session: string): Promise<CloseInfo | null> {
  const projectId = project(w);
  const c = open(w, projectId, session);
  const tab = syncDoc(await c.next("sync", { ms: 20_000 }));
  let rnd = 99;
  const next = () => (rnd = (rnd * 1_103_515_245 + 12_345) % 2_147_483_648);
  for (let seq = 1; seq <= FRAMES; seq++) {
    if (!isOpen(c)) break;
    const text = tab.getText("content");
    text.insert(next() % (text.length + 1), "k");
    send(c, wholeState(tab), seq);
    await sleep(200);
  }
  return Promise.race([c.closed, until(() => savedUpTo(c, FRAMES), "every keystroke saved", 30_000).then(() => null)]);
}

describe.skipIf(TARGET !== "rust")("v2 whole-state frames (D-068.3)", () => {
  it("an honest typist on a large document types steadily and is never told to slow down", async () => {
    const w = await boot(SHRUNK);
    const t0 = Date.now();
    expect(await typeWholeStates(w, "tab-t-0123456789")).toBeNull();
    console.log(`${FRAMES} whole-state keystrokes of ${bigFile.length} characters in ${Date.now() - t0} ms`);
  }, 180_000);

  it("the same typist is throttled when the parse and scan are charged (YJS_V2_CHARGE=full)", async () => {
    const w = await boot(SHRUNK, { YJS_V2_CHARGE: "full" });
    expect(await typeWholeStates(w, "tab-t-0123456789")).toEqual(SLOW_CLOSE);
  }, 180_000);

  it("a client re-sending the same whole state is charged in full: 1013, then 1008 for a session that keeps coming back", async () => {
    const w = await boot(SHRUNK);
    const projectId = project(w);
    const session = "tab-r-0123456789";
    const resend = async (first: number): Promise<CloseInfo> => {
      const c = open(w, projectId, session);
      const tab = syncDoc(await c.next("sync", { ms: 20_000 }));
      const state = wholeState(tab);
      for (let seq = first; seq < first + 200 && isOpen(c); seq++) {
        send(c, state, seq);
        await sleep(50);
      }
      return c.closed;
    };
    expect(await resend(1)).toEqual(SLOW_CLOSE);
    expect(await resend(1_000)).toEqual(SLOW_CLOSE);
    expect(await resend(2_000)).toEqual({ code: 1008, reason: SLOW_DOWN });
  }, 180_000);
});

// D-094 as amended for NAT (R3-C2, X3): readers are never locked out as a link class. Each reader connect spends a
// per-client-IP bucket (X-Real-IP; burst 120, refill 3/s) and its sync is charged to a reader pool of 25% of the process
// bucket, shed before writers. The "minute" between reloads is compressed 4× (15 s); the refills are scaled by the same
// 4× (YJS_READER_IP_REFILL_PER_S 3 -> 12; the process refill, and so the pool's, at 2 cores 1,400 -> 5,600 ms/s), so
// every ratio of load to refill is the real one. None of these rows needs a release build or HEAVY_EXCLUSIVE.
const MINUTE = 15_000;
const COMPRESSED = {
  env: { YJS_PROCESS_BUDGET_CORES: "2", YJS_READER_IP_REFILL_PER_S: "12" },
  limits: ["process_refill_ms=5600"],
};
const lecture = "Lecture notes. ".repeat(1_500);

/** A viewer of `link` from `ip`: its socket, and its close if it was refused before any sync (else null). */
async function viewer(w: World, projectId: string, link: string, name: string, ip: string) {
  const c = connect(w.server, projectId, FILE, { shareToken: link, session: `view-${name}-0123456789`, realIp: ip });
  conns.push(c);
  return { c, refused: await closedBeforeSync(c) };
}

/** Every viewer reloads once, spread evenly over one (compressed) minute; the refusals. */
async function reloadRound(w: World, projectId: string, link: string, open: WsConn[], ips: string[], round: number) {
  const refused: (CloseInfo | null)[] = [];
  const gap = MINUTE / open.length;
  for (let i = 0; i < open.length; i++) {
    const started = Date.now();
    open[i].terminate();
    const v = await viewer(w, projectId, link, `${round}-${i}`, ips[i]);
    open[i] = v.c;
    refused.push(v.refused);
    await sleep(Math.max(0, gap - (Date.now() - started)));
  }
  return refused.filter((r) => r !== null);
}

/** The teacher types a character every `every` ms until `stop()`; resolves to the edits sent, all of them saved. */
async function teacherTypes(w: World, projectId: string, every: number, stop: () => boolean): Promise<number> {
  const teacher = open(w, projectId, "tab-teacher-0123456789");
  const tab = syncDoc(await teacher.next("sync", { ms: 20_000 }));
  let seq = 0;
  while (!stop()) {
    send(teacher, type(tab, "x"), ++seq);
    await sleep(every);
  }
  await until(() => savedUpTo(teacher, seq), "every teacher edit saved", 20_000);
  expect(isOpen(teacher)).toBe(true);
  return seq;
}

describe.skipIf(TARGET === "node")("readers are never locked out as a link class (D-094 amended, X3)", () => {
  it("(a) 200 viewers of one read link from distinct IPs, each reloading about once a minute: none refused", async () => {
    const w = await boot(COMPRESSED.limits, COMPRESSED.env);
    const projectId = project(w, lecture);
    const link = createShareLink(w.db, projectId, w.ownerId, { permission: "read" });
    let done = false;
    const typing = teacherTypes(w, projectId, 500, () => done);
    const ips = Array.from({ length: 200 }, (_, i) => `10.20.${i >> 8}.${i & 255}`);
    const first = await Promise.all(ips.map((ip, i) => viewer(w, projectId, link, `0-${i}`, ip)));
    expect(first.filter((v) => v.refused !== null)).toEqual([]);
    const open = first.map((v) => v.c);
    for (const round of [1, 2]) expect(await reloadRound(w, projectId, link, open, ips, round)).toEqual([]);
    done = true;
    console.log(`(a) 200 viewers x 3 connects, none refused; the teacher's ${await typing} edits all saved`);
  }, 180_000);

  it("(b) 60 viewers behind ONE IP open at once, then each reloads about once a minute: none refused", async () => {
    const w = await boot(COMPRESSED.limits, COMPRESSED.env);
    const projectId = project(w, lecture);
    const link = createShareLink(w.db, projectId, w.ownerId, { permission: "read" });
    const ips = Array.from({ length: 60 }, () => "203.0.113.7");
    const first = await Promise.all(ips.map((ip, i) => viewer(w, projectId, link, `0-${i}`, ip)));
    expect(first.filter((v) => v.refused !== null)).toEqual([]);
    const open = first.map((v) => v.c);
    for (const round of [1, 2]) expect(await reloadRound(w, projectId, link, open, ips, round)).toEqual([]);
  }, 180_000);

  it("(c) a single-IP connect loop on a read link is refused and does not starve writers", async () => {
    const w = await boot([]);
    const projectId = project(w);
    const link = createShareLink(w.db, projectId, w.ownerId, { permission: "read" });
    let done = false;
    // The writer edits every 100 ms throughout, which also invalidates the cached sync each loop connect re-encodes.
    const typing = teacherTypes(w, projectId, 100, () => done);
    let refused = 0;
    let served = 0;
    for (let i = 0; i < 400 && refused < 20; i++) {
      const v = await viewer(w, projectId, link, `loop-${i}`, "198.51.100.9");
      if (v.refused === null) served++;
      else {
        expect(v.refused).toEqual(SLOW_CLOSE);
        refused++;
      }
      v.c.terminate();
    }
    done = true;
    const edits = await typing;
    console.log(`(c) the loop was served ${served} times and refused ${refused}; the writer's ${edits} edits all saved`);
    expect(refused).toBe(20);
  }, 180_000);
});
