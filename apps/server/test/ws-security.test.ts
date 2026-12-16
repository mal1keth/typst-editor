// checkUpdate (D-028): ownership of client IDs and text-only content; and,
// over bare sockets, the attacks of the D-030 security review (H1-H3, M4),
// the claim cap and the safety net. validate-update.test.ts tests each rule.
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import * as Y from "yjs";
import { serve, type ServerType } from "@hono/node-server";
import { Hono } from "hono";
import WsWebSocket, { type WebSocketServer } from "ws";
import { checkUpdate } from "../src/ws/validate-update.js";
import { readProjectFile } from "../src/lib/storage.js";
import { decodeServerFrame, encodeClientUpdate, flattenServerFrame } from "./ws-frames.js";
import { authCookie, createProject, createShareLink, createUser } from "./helpers.js";

const SERVER_CLIENT = 1;
const owners = new Map<number, string>([[100, "me"], [200, "other"]]);
const opts = (known: number[] = []) => ({
  textKey: "content",
  ownerOf: (c: number) => owners.get(c),
  known: (c: number) => c === SERVER_CLIENT || owners.has(c) || known.includes(c),
  session: "me",
});

function updateBy(client: number, build: (d: Y.Doc) => void): Uint8Array {
  const d = new Y.Doc();
  d.clientID = client;
  build(d);
  return Y.encodeStateAsUpdate(d);
}
const insert = (c: number) => updateBy(c, (d) => d.getText("content").insert(0, "hi"));

describe("checkUpdate", () => {
  it("accepts the sender's own client", () => {
    expect(checkUpdate(insert(100), opts())).toEqual({ ok: true, claims: [] });
  });
  it("claims a client nobody has used", () => {
    expect(checkUpdate(insert(300), opts())).toEqual({ ok: true, claims: [300] });
  });
  it("refuses a client owned by another session", () => {
    expect(checkUpdate(insert(200), opts())).toEqual({ ok: false, reason: "foreign-client" });
  });
  it("refuses the server's own (known, unowned) client", () => {
    expect(checkUpdate(insert(SERVER_CLIENT), opts())).toEqual({ ok: false, reason: "foreign-client" });
  });
  it("refuses a GC struct under another client", () => {
    const gc = [1, 1, ...[200 & 127 | 128, 1], 5, 0, 10, 0];
    expect(checkUpdate(new Uint8Array(gc), opts())).toEqual({ ok: false, reason: "foreign-client" });
  });
  it("allows a delete set that names another client", () => {
    const d = new Y.Doc();
    d.clientID = 200;
    d.getText("content").insert(0, "abc");
    const mine = new Y.Doc();
    mine.clientID = 100;
    Y.applyUpdate(mine, Y.encodeStateAsUpdate(d));
    const before = Y.encodeStateVector(mine);
    mine.getText("content").delete(0, 2);
    const r = checkUpdate(Y.encodeStateAsUpdate(mine, before), opts());
    expect(r.ok).toBe(true);
  });
  it("refuses unreadable bytes", () => {
    expect(checkUpdate(new Uint8Array([255, 255, 255, 255]), opts())).toEqual({ ok: false, reason: "unreadable" });
  });
  it("accepts typing in the middle of text and deletions of its own", () => {
    const d = new Y.Doc();
    d.clientID = 100;
    const t = d.getText("content");
    t.insert(0, "abc");
    t.insert(1, "X");
    t.delete(0, 1);
    expect(checkUpdate(Y.encodeStateAsUpdate(d), opts()).ok).toBe(true);
  });
  const forbidden: Array<[string, (d: Y.Doc) => void]> = [
    ["a root map", (d) => d.getMap("x").set("a", 1)],
    ["a root array", (d) => d.getArray("x").push([1])],
    ["a root text of another name", (d) => d.getText("other").insert(0, "x")],
    ["a nested type", (d) => d.getMap("content2").set("a", new Y.Map())],
    ["a format", (d) => d.getText("content").insert(0, "a", { bold: true })],
    ["an embed", (d) => d.getText("content").insertEmbed(0, { a: 1 })],
    ["a binary", (d) => d.getMap("x").set("b", new Uint8Array([1]))],
  ];
  for (const [label, build] of forbidden) {
    it(`refuses ${label}`, () => {
      expect(checkUpdate(updateBy(100, build), opts())).toEqual({ ok: false, reason: "non-text" });
    });
  }
});

describe("checkUpdate: text-only rules, one at a time (D-028, D-030)", () => {
  const str = (x: string) => [x.length, ...new TextEncoder().encode(x)];
  /** One Item of client 100 at clock 0, no origins, parent the text root. */
  const rootItem = (info: number, afterParent: number[], content: number[]) =>
    new Uint8Array([1, 1, 100, 0, info, 1, ...str("content"), ...afterParent, ...content, 0]);

  it("sanity: a hand-built string item is accepted", () => {
    expect(checkUpdate(rootItem(4, [], [...str("a")]), opts()).ok).toBe(true);
  });
  it("refuses an item with a parentSub", () => {
    expect(checkUpdate(rootItem(4 | 32, str("k"), str("a")), opts())).toEqual({ ok: false, reason: "non-text" });
  });
  it("refuses an item whose parent is an ID (a nested type)", () => {
    const d = new Y.Doc();
    d.clientID = 100;
    const nested = new Y.Text();
    d.getMap("x").set("t", nested);
    const before = Y.encodeStateVector(d);
    nested.insert(0, "abc");
    expect(checkUpdate(Y.encodeStateAsUpdate(d, before), opts())).toEqual({ ok: false, reason: "non-text" });
  });
  it("refuses ContentAny inside the text", () => {
    expect(checkUpdate(rootItem(8, [], [1, 125, 5]), opts())).toEqual({ ok: false, reason: "non-text" });
  });
  it("refuses ContentType inside the text", () => {
    expect(checkUpdate(rootItem(7, [], [0]), opts())).toEqual({ ok: false, reason: "non-text" });
  });
});

// ── Attacks over bare sockets (D-030) ─────────────────────────────────

type YjsServer = typeof import("../src/ws/yjs-server.js");

const FILE = "main.typ";
const INITIAL = "Hello world";
const SLOW = { saveMs: 60_000, gcMs: 60_000 };
const FOREIGN_CLIENT_REASON = "Update contains another tab's changes";
const MALFORMED_UPDATE_REASON = "Update could not be read";
const RESET_REASON = "Document reset; reconnect";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function until(check: () => boolean, label: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
    await sleep(20);
  }
}

const disk = (projectId: string) => readProjectFile(projectId, FILE);

interface Running {
  server: ServerType;
  wss: WebSocketServer;
  yjs: YjsServer;
  port: number;
}
let running: Running | null = null;

async function startServer(delays: { saveMs: number; gcMs: number }): Promise<Running> {
  const { createYjsWebSocket } = await import("../src/ws/yjs-route.js");
  const yjs: YjsServer = await import("../src/ws/yjs-server.js");
  yjs._setYjsTimersForTests(delays);
  const app = new Hono();
  const { injectWebSocket, wss } = createYjsWebSocket(app);
  let server!: ServerType;
  const port = await new Promise<number>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port));
  });
  injectWebSocket(server);
  running = { server, wss, yjs, port };
  return running;
}

async function crash(r: Running): Promise<void> {
  const closed = new Promise<void>((resolve) => r.server.close(() => resolve()));
  for (const ws of r.wss.clients) ws.terminate();
  await sleep(50);
  r.yjs._dropAllDocsForTests();
  await Promise.race([closed, sleep(1000)]);
  vi.resetModules();
  running = null;
}

interface ServerMessage {
  type: string;
  data?: number[];
  lineage?: string;
  seq?: number;
}

interface Raw {
  ws: WsWebSocket;
  messages: ServerMessage[];
  closed: Promise<{ code: number; reason: string }>;
}

let ownerId: string;
let ownerCookie: string;

/**
 * A bare socket. With `shareToken`, it sends `cookie` only if given (a
 * logged-in visitor of a share link); otherwise the owner's cookie.
 */
function openRaw(r: Running, projectId: string, opts: { session?: string; cookie?: string; shareToken?: string } = {}): Raw {
  const query = new URLSearchParams({ v: "3" });
  if (opts.session !== undefined) query.set("session", opts.session);
  if (opts.shareToken !== undefined) query.set("shareToken", opts.shareToken);
  const cookie = opts.shareToken === undefined ? (opts.cookie ?? ownerCookie) : opts.cookie;
  const ws = new WsWebSocket(`ws://127.0.0.1:${r.port}/ws/yjs/${projectId}/${FILE}?${query}`, {
    headers: cookie === undefined ? {} : { Cookie: cookie },
  });
  const messages: ServerMessage[] = [];
  ws.on("message", (data, isBinary) =>
    messages.push(flattenServerFrame(decodeServerFrame(data, isBinary)) as ServerMessage),
  );
  ws.on("error", () => {});
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })),
  );
  return { ws, messages, closed };
}

const ofType = (raw: Raw, type: string) => raw.messages.filter((m) => m.type === type);

async function nth(raw: Raw, type: string, n = 1, ms = 5000): Promise<ServerMessage> {
  await until(() => ofType(raw, type).length >= n, `${type} #${n}`, ms);
  return ofType(raw, type)[n - 1];
}

function sendUpdate(raw: Raw, data: Uint8Array | number[], seq?: number): void {
  raw.ws.send(encodeClientUpdate({ seq }, data instanceof Uint8Array ? data : new Uint8Array(data)));
}

function docOf(sync: ServerMessage): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, new Uint8Array(sync.data!));
  return doc;
}

/** The update `change` makes to `doc` (which keeps the change). */
function change(doc: Y.Doc, fn: (text: Y.Text) => void): Uint8Array {
  const before = Y.encodeStateVector(doc);
  fn(doc.getText("content"));
  return Y.encodeStateAsUpdate(doc, before);
}

/** lib0's varUint, for numbers beyond 32 bits too. */
function varUint(n: number): number[] {
  const out: number[] = [];
  while (n >= 128) {
    out.push((n % 128) | 128);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return out;
}

const elapsedSince = (t: number) => Date.now() - t;

beforeAll(async () => {
  ownerId = await createUser("Owner");
  ownerCookie = await authCookie(ownerId);
});

afterEach(async () => {
  if (running) {
    running.yjs._setValidatorForTests?.(null);
    await crash(running);
  }
});

describe("D-030 attacks", () => {
  it("H1: GC lengths that overflow a client's clock are refused (1008); the doc still syncs", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(SLOW);
    const w = openRaw(r, projectId, { session: "tab-w-012345678" });
    await nth(w, "sync");
    const X = 4242;
    const update = [
      ...varUint(1), ...varUint(2), ...varUint(X), ...varUint(0),
      0, ...varUint(2 ** 56),
      0, ...varUint(2 ** 54),
      ...varUint(0),
    ];
    sendUpdate(w, update, 1);
    expect(await w.closed).toEqual({ code: 1008, reason: MALFORMED_UPDATE_REASON });

    const fresh = openRaw(r, projectId, { session: "tab-f-012345678" });
    expect(docOf(await nth(fresh, "sync")).getText("content").toString()).toBe(INITIAL);
  });

  it("H2: overlapping delete-set ranges are refused within 1 s; a large sorted delete applies in < 2 s", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer({ saveMs: 200, gcMs: SLOW.gcMs });
    const v = openRaw(r, projectId, { session: "tab-v-012345678" });
    const vdoc = docOf(await nth(v, "sync"));
    sendUpdate(v, change(vdoc, (t) => t.insert(t.length, "x".repeat(20_000))), 1);
    // Delete every other inserted character: 20k structs under V's client.
    sendUpdate(v, change(vdoc, (t) => {
      for (let i = 0; i < 10_000; i++) t.delete(INITIAL.length + i + 1, 1);
    }), 2);
    expect((await nth(v, "saved")).seq).toBe(2);

    const N = 10_000;
    const ranges: number[] = [];
    for (let i = 0; i < N; i++) ranges.push(...varUint(0), ...varUint(20_000));
    const attack = [...varUint(0), ...varUint(1), ...varUint(vdoc.clientID), ...varUint(N), ...ranges];
    const t0 = Date.now();
    sendUpdate(v, attack, 3);
    expect(await v.closed).toEqual({ code: 1008, reason: MALFORMED_UPDATE_REASON });
    const elapsed = elapsedSince(t0);
    console.log(`H2: overlapping delete set refused in ${elapsed} ms`);
    expect(elapsed).toBeLessThan(1000);

    // A legitimate select-all delete of a 2 MB text.
    const big = "0123456789abcdef\n".repeat(Math.ceil((2 * 1024 * 1024) / 17));
    const p2 = await createProject(ownerId, { [FILE]: big });
    const b = openRaw(r, p2, { session: "tab-b-012345678" });
    const bdoc = docOf(await nth(b, "sync", 1, 10_000));
    const t1 = Date.now();
    sendUpdate(b, change(bdoc, (t) => t.delete(0, t.length)), 1);
    expect((await nth(b, "saved", 1, 10_000)).seq).toBe(1);
    const applied = elapsedSince(t1);
    console.log(`H2: 2 MB select-all delete saved in ${applied} ms`);
    expect(r.yjs._docForTests(p2, FILE)!.getText("content").toString()).toBe("");
    expect(applied).toBeLessThan(2000);
  });

  it("H3: an update of 10k Skip-only sections is refused (1008) and claims nothing", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(SLOW);
    const w = openRaw(r, projectId, { session: "tab-w-012345678" });
    await nth(w, "sync");
    const bytes: number[] = [...varUint(10_000)];
    for (let i = 0; i < 10_000; i++) bytes.push(...varUint(1), ...varUint(10_000 + i), ...varUint(0), 10, ...varUint(5));
    bytes.push(...varUint(0));
    sendUpdate(w, bytes, 1);
    expect(await w.closed).toEqual({ code: 1008, reason: MALFORMED_UPDATE_REASON });
    // Nobody had claimed a client before.
    expect(r.yjs._ownersForTests(projectId, FILE).size).toBe(0);
  });

  it("M4: a share-link writer reconnecting anonymously under the same session keeps editing", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const link = await createShareLink(projectId, ownerId, { permission: "write" });
    const visitorCookie = await authCookie(await createUser("Visitor"));
    const r = await startServer({ saveMs: 200, gcMs: SLOW.gcMs });
    const session = "tab-m4-01234567";
    const a = openRaw(r, projectId, { session, shareToken: link, cookie: visitorCookie });
    const tab = docOf(await nth(a, "sync"));
    sendUpdate(a, change(tab, (t) => t.insert(11, "1")), 1);
    expect((await nth(a, "saved")).seq).toBe(1);
    a.ws.close();
    await a.closed;

    // Logged out: the same tab (same Yjs client) reconnects anonymously.
    const b = openRaw(r, projectId, { session, shareToken: link });
    Y.applyUpdate(tab, new Uint8Array((await nth(b, "sync")).data!));
    sendUpdate(b, change(tab, (t) => t.insert(12, "2")), 2);
    expect((await nth(b, "saved")).seq).toBe(2);
    expect(disk(projectId)).toBe("Hello world12");
  });

  it("a session's 9th client ID is refused (1008); its first 8 are applied", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer({ saveMs: 200, gcMs: SLOW.gcMs });
    const w = openRaw(r, projectId, { session: "tab-w-012345678" });
    const sync = await nth(w, "sync");
    for (let i = 1; i <= 8; i++) {
      const d = docOf(sync);
      d.clientID = 5000 + i;
      sendUpdate(w, change(d, (t) => t.insert(0, String(i % 10))), i);
      expect((await nth(w, "saved", i)).seq).toBe(i);
    }
    const d = docOf(sync);
    d.clientID = 5009;
    sendUpdate(w, change(d, (t) => t.insert(0, "9")), 9);
    expect(await w.closed).toEqual({ code: 1008, reason: FOREIGN_CLIENT_REASON });
    expect(r.yjs._docForTests(projectId, FILE)!.getText("content").toString()).not.toContain("9");
  });

  it("safety net: a missed root closes every socket with 1013, keeps the text and drops the doc", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer({ saveMs: SLOW.saveMs, gcMs: 200 });
    const v = openRaw(r, projectId, { session: "tab-v-012345678" });
    const vsync = await nth(v, "sync");
    const vdoc = docOf(vsync);
    sendUpdate(v, change(vdoc, (t) => t.insert(11, "!")), 1);
    const w = openRaw(r, projectId, { session: "tab-w-012345678" });
    const wdoc = docOf(await nth(w, "sync"));
    await until(() => r.yjs._docForTests(projectId, FILE)!.getText("content").toString() === "Hello world!", "V's edit");

    r.yjs._setValidatorForTests(() => ({ ok: true, claims: [] }));
    const before = Y.encodeStateVector(wdoc);
    wdoc.getMap("x").set("a", 1);
    sendUpdate(w, Y.encodeStateAsUpdate(wdoc, before), 1);
    expect(await w.closed).toEqual({ code: 1013, reason: RESET_REASON });
    expect(await v.closed).toEqual({ code: 1013, reason: RESET_REASON });
    expect(disk(projectId)).toBe("Hello world!");
    r.yjs._setValidatorForTests(null);

    const again = openRaw(r, projectId, { session: "tab-v-012345678" });
    const sync = await nth(again, "sync");
    expect(sync.lineage).not.toBe(vsync.lineage);
    const doc = docOf(sync);
    expect([...doc.share.keys()]).toEqual(["content"]);
    expect(doc.getText("content").toString()).toBe("Hello world!");
    const serverDoc = r.yjs._docForTests(projectId, FILE)!;
    expect([...serverDoc.share.keys()]).toEqual(["content"]);
    // The old document's GC, scheduled when its sockets closed, leaves the new one alone.
    await sleep(500);
    expect(r.yjs._docForTests(projectId, FILE)).toBe(serverDoc);
  });

  it("an update under the server's own client ID is refused (1008); the text is unchanged", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(SLOW);
    const w = openRaw(r, projectId, { session: "tab-w-012345678" });
    const doc = docOf(await nth(w, "sync"));
    const serverDoc = r.yjs._docForTests(projectId, FILE)!;
    doc.clientID = serverDoc.clientID;
    sendUpdate(w, change(doc, (t) => t.insert(11, "!")), 1);
    expect(await w.closed).toEqual({ code: 1008, reason: FOREIGN_CLIENT_REASON });
    expect(serverDoc.getText("content").toString()).toBe(INITIAL);
    expect(ofType(w, "saved")).toHaveLength(0);
  });

  describe("restores go through every check", () => {
    const NON_TEXT_REASON = "Update changes something other than the file's text";

    async function restoring(session: string, build: (doc: Y.Doc, ownerOfOtherTab: number) => void, reason: string) {
      const projectId = await createProject(ownerId, { [FILE]: INITIAL });
      const r = await startServer({ saveMs: 200, gcMs: SLOW.gcMs });
      // Another tab edits first, so it owns a client ID the restoring tab must not use.
      const other = openRaw(r, projectId, { session: "tab-o-012345678" });
      const otherDoc = docOf(await nth(other, "sync"));
      sendUpdate(other, change(otherDoc, (t) => t.insert(11, "!")), 1);
      expect((await nth(other, "saved")).seq).toBe(1);

      const w = openRaw(r, projectId, { session });
      const doc = docOf(await nth(w, "sync"));
      const base = Y.encodeStateVector(doc);
      build(doc, otherDoc.clientID);
      raw(w, Y.encodeStateAsUpdate(doc, base), base);
      expect(await w.closed).toEqual({ code: 1008, reason });
      const serverDoc = r.yjs._docForTests(projectId, FILE)!;
      expect([...serverDoc.share.keys()]).toEqual(["content"]);
      expect(serverDoc.getText("content").toString()).toBe("Hello world!");
      expect(ofType(w, "restored")).toHaveLength(0);
    }
    const raw = (w: Raw, update: Uint8Array, base: Uint8Array) => w.ws.send(encodeClientUpdate({ seq: 1 }, update, base));

    it("one carrying a struct of another tab's client is refused", async () => {
      await restoring("tab-w-012345678", (doc, otherClient) => {
        doc.clientID = otherClient;
        doc.getText("content").insert(0, "x");
      }, FOREIGN_CLIENT_REASON);
    });

    it("one carrying something other than text is refused", async () => {
      await restoring("tab-w-012345678", (doc) => {
        doc.getMap("x").set("a", 1);
      }, NON_TEXT_REASON);
    });
  });
});

// ── Delete-set false positive (D-031 item 1, kept by D-033) ──────────────────────────────────────────

describe("D-031 false positive (D-033)", () => {
  /** Deleted ranges in the document's delete set, over all clients. */
  function deletedRanges(doc: Y.Doc): number {
    let n = 0;
    for (const items of Y.decodeUpdate(Y.encodeStateAsUpdate(doc)).ds.clients.values()) n += items.length;
    return n;
  }

  it("false positive: an offline tab's reconnect diff on a doc with > 100k deleted ranges is accepted and acknowledged", async () => {
    const N = 240_000;
    const projectId = await createProject(ownerId, { [FILE]: "ab".repeat(N / 2) });
    const link = await createShareLink(projectId, ownerId, { permission: "write" });
    const r = await startServer({ saveMs: 200, gcMs: SLOW.gcMs });
    // A share-link writer deletes every other character of the file, in
    // updates of 40k ranges each (each under the old 100k cap). Built by hand:
    // a Yjs transaction of 40k deletes takes a minute on the client.
    const a = openRaw(r, projectId, { session: "tab-a-012345678", shareToken: link });
    const adoc = docOf(await nth(a, "sync", 1, 10_000));
    const [fileClient] = [...adoc.store.clients.keys()];
    for (let batch = 0; batch < 3; batch++) {
      const ranges: number[] = [];
      for (let k = batch * 40_000; k < (batch + 1) * 40_000; k++) ranges.push(...varUint(2 * k + 1), ...varUint(1));
      sendUpdate(a, [...varUint(0), ...varUint(1), ...varUint(fileClient), ...varUint(40_000), ...ranges], batch + 1);
    }
    await until(() => ofType(a, "saved").some((m) => m.seq === 3), "A's deletes saved", 30_000);
    const serverDoc = r.yjs._docForTests(projectId, FILE)!;
    expect(deletedRanges(serverDoc)).toBeGreaterThan(100_000);

    // The owner's tab syncs, loses its socket, types, and reconnects on the
    // same lineage: it sends everything the server's state vector lacks.
    const b = openRaw(r, projectId, { session: "tab-b-012345678" });
    const bdoc = docOf(await nth(b, "sync", 1, 10_000));
    const serverSv = Y.encodeStateVector(bdoc);
    b.ws.close();
    await b.closed;
    bdoc.getText("content").insert(0, "x");
    const b2 = openRaw(r, projectId, { session: "tab-b-012345678" });
    await nth(b2, "sync", 1, 10_000);
    sendUpdate(b2, Y.encodeStateAsUpdate(bdoc, serverSv), 1);
    expect(await Promise.race([
      until(() => ofType(b2, "saved").some((m) => m.seq === 1), "B's diff saved", 10_000).then(() => "saved"),
      b2.closed.then((c) => `closed ${c.code} ${c.reason}`),
    ])).toBe("saved");
    expect(serverDoc.getText("content").toString().startsWith("xa")).toBe(true);
  }, 60_000);
});
