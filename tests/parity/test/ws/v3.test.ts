// Protocol v3 of /ws/yjs (binary frames) against the Rust server, which speaks v2 and v3 (D-211).
// Written from "Wire format v3" in docs/reconnect-duplication-2026-12-04.md (PR #14) and the
// Stage C plan §1 (Q2, Q5-Q10, Q12, Q14), with an in-file codec: it uses no server code.
// The codec self-check runs on both targets; every server row is Rust-only (Node speaks v2 only).
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { authCookie } from "../../src/auth.js";
import {
  createProject,
  createShareLink,
  createUser,
  openDb,
  type Db,
} from "../../src/db.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import { connect, serverText, textHash, type WsConn } from "../../src/ws.js";

const FILE = "main.typ";
const INITIAL = "Hello world";
const OUT_OF_DATE = "This page is out of date. Reload it to keep editing.";
const MALFORMED = "Update could not be read";
const INCOMPLETE = "Update refers to changes the server does not have";
const TOO_BIG = "Message too big";
const ENV = { YJS_SAVE_DEBOUNCE_MS: "200", YJS_GC_MS: "60000" };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ── The codec, from the doc ───────────────────────────────────────────

/** A frame: one tag byte, then sections, each a u32 big-endian length and that many bytes. */
function frame(tag: number, sections: Uint8Array[]): Buffer {
  const parts: Buffer[] = [Buffer.from([tag])];
  for (const s of sections) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(s.length, 0);
    parts.push(len, Buffer.from(s));
  }
  return Buffer.concat(parts);
}

/** The tag and sections of a frame; null on a bad layout (empty, a cut length, a section past the end). */
function split(buf: Uint8Array): { tag: number; sections: Uint8Array[] } | null {
  if (buf.length < 1) return null;
  const sections: Uint8Array[] = [];
  let at = 1;
  while (at < buf.length) {
    if (at + 4 > buf.length) return null;
    const len = new DataView(buf.buffer, buf.byteOffset + at, 4).getUint32(0, false);
    at += 4;
    if (at + len > buf.length) return null;
    sections.push(buf.subarray(at, at + len));
    at += len;
  }
  return { tag: buf[0], sections };
}

/** A header: a UTF-8 JSON object. */
const hdr = (obj: unknown): Buffer => Buffer.from(JSON.stringify(obj), "utf8");

/** A client update frame: header `{seq}` (plus `ref` only with `base`), the update, and for a restore the base. */
function updateV3(
  update: Uint8Array,
  opts: { seq: number; base?: Uint8Array; ref?: string },
): Buffer {
  if (opts.base === undefined) return frame(2, [hdr({ seq: opts.seq }), update]);
  const header: Record<string, unknown> = { seq: opts.seq };
  if (opts.ref !== undefined) header.ref = opts.ref;
  return frame(2, [hdr(header), update, opts.base]);
}

const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

describe("v3 codec self-check", () => {
  it("frames and splits sections", () => {
    const f = frame(1, [Buffer.from("ab"), new Uint8Array(0), Buffer.from([1, 2, 3])]);
    expect([...f]).toEqual([1, 0, 0, 0, 2, 97, 98, 0, 0, 0, 0, 0, 0, 0, 3, 1, 2, 3]);
    const s = split(f)!;
    expect(s.tag).toBe(1);
    expect(s.sections.map((x) => [...x])).toEqual([[97, 98], [], [1, 2, 3]]);
    expect(split(frame(2, []))).toEqual({ tag: 2, sections: [] });
  });

  it("split gives null on a bad layout", () => {
    expect(split(new Uint8Array(0))).toBeNull();
    expect(split(Buffer.from([2, 0, 0]))).toBeNull();
    expect(split(Buffer.from([2, 0, 0, 0, 5, 1, 2]))).toBeNull();
  });

  it("builds update headers", () => {
    const u = new Uint8Array([0, 0]);
    expect(split(updateV3(u, { seq: 1 }))!.sections.map((x) => Buffer.from(x).toString())).toEqual([
      '{"seq":1}',
      "\0\0",
    ]);
    const r = split(updateV3(u, { seq: 2, base: new Uint8Array([0]), ref: "h" }))!;
    expect(Buffer.from(r.sections[0]).toString()).toBe('{"seq":2,"ref":"h"}');
    expect([...r.sections[2]]).toEqual([0]);
    expect(Buffer.from(hdr({})).toString()).toBe("{}");
    expect(b64url(new Uint8Array([0]))).toBe("AA");
    expect(b64url(new Uint8Array([251, 255]))).toBe("-_8");
  });
});

// ── A v3 socket ───────────────────────────────────────────────────────

type V3Msg =
  | {
      kind: "sync" | "update";
      header: Record<string, unknown>;
      headerText: string;
      update: Uint8Array;
      stateVector?: Uint8Array;
    }
  | { kind: "text"; msg: { type: string; [k: string]: unknown } };

interface V3Conn {
  readonly ws: WebSocket;
  readonly messages: V3Msg[];
  readonly closed: Promise<{ code: number; reason: string }>;
  /** The first binary message of `kind` or text message of type `kind`, at index `after` or later. */
  next(kind: string, opts?: { after?: number; ms?: number }): Promise<V3Msg>;
  /** Binary messages received. */
  binaries(): V3Msg[];
  sendBinary(data: Uint8Array): void;
  sendText(data: string): void;
  close(code: number): void;
  terminate(): void;
}

interface V3Options {
  cookie?: string;
  shareToken?: string;
  session?: string;
  v?: string;
  lineage?: string;
  sv?: string;
}

function connectV3(server: TestServer, projectId: string, file: string, o: V3Options = {}): V3Conn {
  const q: string[] = [`v=${encodeURIComponent(o.v ?? "3")}`];
  if (o.session !== undefined) q.push(`session=${encodeURIComponent(o.session)}`);
  if (o.shareToken !== undefined) q.push(`shareToken=${encodeURIComponent(o.shareToken)}`);
  if (o.lineage !== undefined) q.push(`lineage=${encodeURIComponent(o.lineage)}`);
  if (o.sv !== undefined) q.push(`sv=${encodeURIComponent(o.sv)}`);
  const url = `${server.wsBase}/ws/yjs/${projectId}/${encodeURIComponent(file)}?${q.join("&")}`;
  const ws = new WebSocket(url, { headers: o.cookie === undefined ? {} : { Cookie: o.cookie } });
  const messages: V3Msg[] = [];
  const waiting = new Set<() => void>();
  let closeInfo: { code: number; reason: string } | null = null;
  const wake = () => {
    for (const w of [...waiting]) w();
  };
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    const done = (info: { code: number; reason: string }) => {
      if (closeInfo) return;
      closeInfo = info;
      resolve(info);
      wake();
    };
    ws.on("close", (code, reason) => done({ code, reason: reason.toString("utf-8") }));
    ws.on("unexpected-response", (_req, res) => {
      res.resume();
      done({ code: 1006, reason: `HTTP ${res.statusCode}` });
    });
    ws.on("error", (err) => done({ code: 1006, reason: String(err.message) }));
  });
  ws.on("message", (data, isBinary) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]);
    if (!isBinary) {
      try {
        messages.push({ kind: "text", msg: JSON.parse(buf.toString("utf-8")) });
      } catch {
        messages.push({ kind: "text", msg: { type: "<unparsed>", text: buf.toString("utf-8") } });
      }
      wake();
      return;
    }
    const s = split(buf);
    if (s === null || (s.tag !== 1 && s.tag !== 2) || s.sections.length < 1) {
      throw new Error("the server sent a binary frame with a bad layout");
    }
    const headerText = Buffer.from(s.sections[0]).toString("utf-8");
    messages.push({
      kind: s.tag === 1 ? "sync" : "update",
      header: JSON.parse(headerText) as Record<string, unknown>,
      headerText,
      update: s.sections[1] ?? new Uint8Array(0),
      ...(s.tag === 1 ? { stateVector: s.sections[2] } : {}),
    });
    wake();
  });
  const matches = (m: V3Msg, kind: string) => (m.kind === "text" ? m.msg.type === kind : m.kind === kind);
  return {
    ws,
    messages,
    closed,
    next(kind, opts = {}) {
      const after = opts.after ?? 0;
      const ms = opts.ms ?? 3000;
      return new Promise<V3Msg>((resolve, reject) => {
        const finish = (fn: () => void) => {
          clearTimeout(timer);
          waiting.delete(check);
          fn();
        };
        const check = () => {
          for (let i = after; i < messages.length; i++) {
            const m = messages[i];
            if (matches(m, kind)) return finish(() => resolve(m));
          }
          if (closeInfo) {
            const c = closeInfo;
            return finish(() => reject(new Error(`closed with ${c.code} "${c.reason}" before a ${kind} message`)));
          }
        };
        const timer = setTimeout(() => finish(() => reject(new Error(`timeout: no ${kind} message within ${ms} ms`))), ms);
        waiting.add(check);
        check();
      });
    },
    binaries: () => messages.filter((m) => m.kind !== "text"),
    sendBinary: (data) => ws.send(data, { binary: true }),
    sendText: (data) => ws.send(data),
    close: (code) => ws.close(code),
    terminate: () => ws.terminate(),
  };
}

type Sync = Extract<V3Msg, { kind: "sync" | "update" }>;

const asBinary = (m: V3Msg): Sync => {
  if (m.kind === "text") throw new Error("expected a binary message");
  return m;
};

const docOf = (m: Sync): Y.Doc => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, m.update);
  return doc;
};

const textOf = (doc: Y.Doc) => doc.getText("content").toString();

/** Makes `change` on `doc` and returns exactly the update it produced. */
function edit(doc: Y.Doc, change: (t: Y.Text) => void): Uint8Array {
  const before = Y.encodeStateVector(doc);
  change(doc.getText("content"));
  return Y.encodeStateAsUpdate(doc, before);
}

const equalBytes = (a: Uint8Array, b: Uint8Array) => Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

// ── The server ────────────────────────────────────────────────────────

const sockets: Array<{ terminate(): void }> = [];
let server: TestServer;
let db: Db;
let ownerId: string;
let ownerCookie: string;
let counter = 0;

const session = (name: string) => `tab-${name}-${String(++counter).padStart(6, "0")}`;

function v3(projectId: string, name: string, o: V3Options = {}): V3Conn {
  const opts: V3Options = { session: session(name), ...o };
  if (opts.shareToken === undefined && opts.cookie === undefined) opts.cookie = ownerCookie;
  const c = connectV3(server, projectId, FILE, opts);
  sockets.push(c);
  return c;
}

interface V2Conn {
  conn: WsConn;
  /** How many binary messages arrived. */
  binaryCount(): number;
}

function v2(projectId: string, name: string): V2Conn {
  const conn = connect(server, projectId, FILE, { cookie: ownerCookie, session: session(name) });
  sockets.push(conn);
  let binary = 0;
  conn.ws.on("message", (_d, isBinary) => {
    if (isBinary) binary++;
  });
  return { conn, binaryCount: () => binary };
}

const project = (files: Record<string, string> = { [FILE]: INITIAL }) =>
  createProject(server, db, ownerId, files);

describe.skipIf(TARGET !== "rust")("protocol v3 on the Rust server", () => {
  beforeAll(async () => {
    server = await startServer({ env: ENV });
    db = openDb(server);
    ownerId = createUser(db, "Owner");
    ownerCookie = await authCookie(ownerId);
  }, 60_000);

  afterEach(() => {
    for (const s of sockets.splice(0)) s.terminate();
  });

  afterAll(async () => {
    db?.close();
    await server?.stop();
    await stopAll();
  });

  // ── 1: the first sync ───────────────────────────────────────────────

  describe("the first sync", () => {
    it("an owner gets a binary sync of three sections, then presence", async () => {
      const p = project();
      const c = v3(p, "owner");
      const first = c.next("sync");
      const sync = asBinary(await first);
      expect(c.messages[0]).toBe(sync);
      expect(sync.kind).toBe("sync");
      const lineage = sync.header.lineage as string;
      expect(typeof lineage).toBe("string");
      expect(sync.headerText).toBe(
        `{"lineage":"${lineage}","full":true,"diskHash":"${textHash(INITIAL)}","ackApplied":true}`,
      );
      const doc = docOf(sync);
      expect(textOf(doc)).toBe(INITIAL);
      expect(sync.stateVector).toBeDefined();
      expect(Y.decodeStateVector(sync.stateVector!)).toEqual(Y.decodeStateVector(Y.encodeStateVector(doc)));
      expect((await c.next("presence")).kind).toBe("text");
    });

    it("a read link's sync says readOnly and has no ackApplied", async () => {
      const p = project();
      const token = createShareLink(db, p, ownerId, { permission: "read" });
      const c = v3(p, "reader", { shareToken: token });
      const sync = asBinary(await c.next("sync"));
      expect(sync.header.readOnly).toBe(true);
      expect(sync.headerText).toContain('"readOnly":true');
      expect(sync.headerText).not.toContain("ackApplied");
      expect(textOf(docOf(sync))).toBe(INITIAL);
    });
  });

  // ── 2: the version gate ─────────────────────────────────────────────

  describe("the version gate", () => {
    it.each(["4", "3.0", "03"])("?v=%s is closed 1008 out of date, with no message", async (v) => {
      const p = project();
      const c = v3(p, "gate", { v });
      expect(await c.closed).toEqual({ code: 1008, reason: OUT_OF_DATE });
      expect(c.messages).toHaveLength(0);
    });

    it("?v=2 still gets a JSON sync and no binary message", async () => {
      const p = project();
      const o = v2(p, "v2");
      const sync = await o.conn.next("sync");
      expect(sync.lineage).toBeTypeOf("string");
      await sleep(300);
      expect(o.binaryCount()).toBe(0);
      expect(o.conn.messages.some((m) => m.type === "<unparsed>")).toBe(false);
    });
  });

  // ── 3: resuming with a state vector ─────────────────────────────────

  describe("resume", () => {
    /** Syncs an owner tab, lets another writer type, and returns what a resume needs. */
    async function prepare() {
      const p = project();
      const first = v3(p, "first");
      const sync = asBinary(await first.next("sync"));
      const sv = Y.encodeStateVector(docOf(sync));
      const typist = v3(p, "typist");
      const doc = docOf(asBinary(await typist.next("sync")));
      typist.sendBinary(updateV3(edit(doc, (t) => t.insert(t.length, " and more")), { seq: 1 }));
      await typist.next("applied");
      return { p, lineage: sync.header.lineage as string, sv, doc, base: docOf(sync), typist };
    }

    it("a matching lineage and a decodable sv get a diff that applies", async () => {
      const { p, lineage, sv, base, doc } = await prepare();
      const c = v3(p, "resume", { lineage, sv: b64url(sv) });
      const sync = asBinary(await c.next("sync"));
      expect(sync.header.full).toBe(false);
      expect(sync.header.lineage).toBe(lineage);
      Y.applyUpdate(base, sync.update);
      expect(textOf(base)).toBe(textOf(doc));
      expect(textOf(base)).toBe(`${INITIAL} and more`);
    });

    it.each([
      ["a wrong lineage", (l: string, sv: string) => ({ lineage: `${l}x`, sv })],
      ["a lineage with a dot", (_l: string, sv: string) => ({ lineage: "a.b", sv })],
      ["an sv that is not base64url", (l: string) => ({ lineage: l, sv: "!!" })],
      ["an sv of 4097 characters", (l: string) => ({ lineage: l, sv: "A".repeat(4097) })],
      ["a lineage without an sv", (l: string) => ({ lineage: l })],
    ])("%s gets a full sync", async (_label, make) => {
      const { p, lineage, sv, doc } = await prepare();
      const c = v3(p, "resume", make(lineage, b64url(sv)));
      const sync = asBinary(await c.next("sync"));
      expect(sync.header.full).toBe(true);
      expect(textOf(docOf(sync))).toBe(textOf(doc));
    });

    it("a diff over the cap is answered with a full sync", async () => {
      const big = "x".repeat(300_000);
      const p = project({ [FILE]: big });
      const first = v3(p, "first");
      const sync = asBinary(await first.next("sync"));
      expect(sync.header.full).toBe(true);
      const c = v3(p, "resume", { lineage: sync.header.lineage as string, sv: b64url(new Uint8Array([0])) });
      const again = asBinary(await c.next("sync", { ms: 10_000 }));
      expect(again.header.full).toBe(true);
      expect(textOf(docOf(again))).toBe(big);
    });

    it("an empty sv on a document over 32 KiB gets a full sync (D-226)", async () => {
      const big = "x".repeat(40_000);
      const p = project({ [FILE]: big });
      const first = v3(p, "first");
      const sync = asBinary(await first.next("sync"));
      expect(sync.header.full).toBe(true);
      expect(sync.update.length).toBeGreaterThan(32 * 1024);
      const c = v3(p, "resume", { lineage: sync.header.lineage as string, sv: "AA" });
      const again = asBinary(await c.next("sync", { ms: 10_000 }));
      expect(again.header.full).toBe(true);
      expect(textOf(docOf(again))).toBe(big);
    });

    it("a client that closes 4002 and reconnects without sv gets a full sync", async () => {
      const { p, lineage, sv } = await prepare();
      const c = v3(p, "resume", { lineage, sv: b64url(sv) });
      await c.next("sync");
      c.close(4002);
      await c.closed;
      const again = v3(p, "resume");
      const sync = asBinary(await again.next("sync"));
      expect(sync.header.full).toBe(true);
      expect(textOf(docOf(sync))).toBe(`${INITIAL} and more`);
    });
  });

  // ── 4: typing and relays ────────────────────────────────────────────

  describe("typing", () => {
    it("a v3 writer's update is relayed to v3 and v2 observers, then applied and saved", async () => {
      const p = project();
      const o3 = v3(p, "obs3");
      const o2 = v2(p, "obs2");
      const w = v3(p, "writer");
      await o3.next("sync");
      await o2.conn.next("sync");
      const doc = docOf(asBinary(await w.next("sync")));
      const u = edit(doc, (t) => t.insert(t.length, "!"));
      w.sendBinary(updateV3(u, { seq: 1 }));
      const relay = asBinary(await o3.next("update"));
      expect(relay.headerText).toBe("{}");
      expect(equalBytes(relay.update, u)).toBe(true);
      const json = await o2.conn.next("update");
      expect(json).toEqual({ type: "update", data: Array.from(u) });
      const applied = (await w.next("applied")) as Extract<V3Msg, { kind: "text" }>;
      expect(applied.msg.seq).toBe(1);
      const saved = (await w.next("saved")) as Extract<V3Msg, { kind: "text" }>;
      expect(saved.msg.seq).toBe(1);
      expect(w.messages.filter((m) => m.kind === "update")).toHaveLength(0);
      expect(o2.binaryCount()).toBe(0);
    });

    it("a v2 writer's update reaches a v3 observer as tag 2 with an empty header", async () => {
      const p = project();
      const o3 = v3(p, "obs3");
      const w = v2(p, "writer2");
      await o3.next("sync");
      const doc = new Y.Doc();
      Y.applyUpdate(doc, Uint8Array.from((await w.conn.next("sync")).data ?? []));
      const u = edit(doc, (t) => t.insert(0, ">"));
      w.conn.send({ type: "update", data: Array.from(u), seq: 1 });
      const relay = asBinary(await o3.next("update"));
      expect(relay.headerText).toBe("{}");
      expect(equalBytes(relay.update, u)).toBe(true);
    });
  });

  // ── 5: restores ─────────────────────────────────────────────────────

  describe("restore", () => {
    it("is answered with restored and relayed with the restore header in both protocols", async () => {
      const p = project();
      const o3 = v3(p, "obs3");
      const o2 = v2(p, "obs2");
      const w = v3(p, "writer");
      await o3.next("sync");
      await o2.conn.next("sync");
      const sync = asBinary(await w.next("sync"));
      const doc = docOf(sync);
      const u = edit(doc, (t) => t.insert(t.length, "?"));
      w.sendBinary(updateV3(u, { seq: 1, base: sync.stateVector, ref: sync.header.diskHash as string }));
      const restored = (await w.next("restored")) as Extract<V3Msg, { kind: "text" }>;
      expect(restored.msg.replaced).toBe(false);
      const relay = asBinary(await o3.next("update"));
      expect(relay.headerText).toBe('{"restore":true,"replaced":false}');
      expect(equalBytes(relay.update, u)).toBe(true);
      const json = await o2.conn.next("update");
      expect(JSON.stringify(json)).toContain('"restore":true,"replaced":false');
    });

    it("a stale base gets a full binary sync, with no close and no restored", async () => {
      const p = project();
      const w = v3(p, "writer");
      const sync = asBinary(await w.next("sync"));
      const typist = v3(p, "typist");
      const tdoc = docOf(asBinary(await typist.next("sync")));
      typist.sendBinary(updateV3(edit(tdoc, (t) => t.insert(0, "X")), { seq: 1 }));
      await typist.next("applied");
      const mine = edit(docOf(sync), (t) => t.insert(t.length, "?"));
      const after = w.messages.length;
      w.sendBinary(updateV3(mine, { seq: 1, base: sync.stateVector, ref: sync.header.diskHash as string }));
      const second = asBinary(await w.next("sync", { after }));
      expect(second.header.full).toBe(true);
      expect(textOf(docOf(second))).toBe(`X${INITIAL}`);
      await sleep(300);
      expect(w.messages.some((m) => m.kind === "text" && m.msg.type === "restored")).toBe(false);
      expect(await Promise.race([w.closed, sleep(50).then(() => null)])).toBeNull();
    });
  });

  // ── 6: refusals ─────────────────────────────────────────────────────

  describe("refusals", () => {
    const empty = Y.encodeStateAsUpdate(new Y.Doc());
    const bytes = (...b: number[]) => Buffer.from(b);
    const withHeader = (h: Uint8Array) => frame(2, [h, empty]);
    const cases: Array<[string, () => Buffer | string]> = [
      ["an empty binary", () => Buffer.alloc(0)],
      ["tag 1 with two sections", () => frame(1, [hdr({ seq: 1 }), empty])],
      ["tag 2 with one section", () => frame(2, [hdr({ seq: 1 })])],
      ["tag 2 with four sections", () => frame(2, [hdr({ seq: 1 }), empty, bytes(0), bytes(0)])],
      ["a declared length past the end", () => Buffer.from([2, 0, 0, 0, 100, 1, 2, 3])],
      ["header nope", () => withHeader(Buffer.from("nope"))],
      ["header [1]", () => withHeader(Buffer.from("[1]"))],
      ["header bytes ff", () => withHeader(bytes(0xff))],
      ["header {}", () => withHeader(hdr({}))],
      ['header {"seq":"1"}', () => withHeader(hdr({ seq: "1" }))],
      ['header {"seq":-1}', () => withHeader(hdr({ seq: -1 }))],
      ['header {"seq":1.5}', () => withHeader(Buffer.from('{"seq":1.5}'))],
      ["a base that is not a state vector", () => frame(2, [hdr({ seq: 1, ref: "x" }), empty, bytes(0x80)])],
      ["a text frame of type update with data", () => '{"type":"update","data":[0,0],"seq":1}'],
      ["a text frame of type update", () => '{"type":"update"}'],
    ];

    it.each(cases)("%s closes 1008 and relays nothing", async (label, make) => {
      const p = project();
      const obs = v3(p, "obs");
      const w = v3(p, "writer");
      await obs.next("sync");
      await w.next("sync");
      const data = make();
      if (typeof data === "string") w.sendText(data);
      else w.sendBinary(data);
      expect(await w.closed).toEqual({ code: 1008, reason: MALFORMED });
      await sleep(200);
      expect(obs.binaries()).toHaveLength(1);
      if (label.includes("base")) {
        expect(w.messages.some((m) => m.kind === "text" && m.msg.type === "restored")).toBe(false);
      }
    });

    it("unknown text frames are not refused, and the next update is acknowledged", async () => {
      const p = project();
      const w = v3(p, "writer");
      const doc = docOf(asBinary(await w.next("sync")));
      w.sendText('{"type":"nope"}');
      w.sendText("garbage");
      expect(await Promise.race([w.closed, sleep(300).then(() => null)])).toBeNull();
      w.sendBinary(updateV3(edit(doc, (t) => t.insert(0, "k")), { seq: 2 }));
      const applied = (await w.next("applied")) as Extract<V3Msg, { kind: "text" }>;
      expect(applied.msg.seq).toBe(2);
    });

    it("an update with missing dependencies closes 1008 with the incomplete reason", async () => {
      const p = project();
      const w = v3(p, "writer");
      await w.next("sync");
      const other = new Y.Doc();
      other.clientID = 7;
      other.getText("content").insert(0, "hello");
      const sv = Y.encodeStateVector(other);
      other.getText("content").insert(5, "x");
      w.sendBinary(updateV3(Y.encodeStateAsUpdate(other, sv), { seq: 1 }));
      expect(await w.closed).toEqual({ code: 1008, reason: INCOMPLETE });
    });
  });

  // ── 7: readers and limits ───────────────────────────────────────────

  describe("readers and limits", () => {
    it("a v3 reader's frames are dropped: no close, no relay, no change", async () => {
      const p = project();
      const token = createShareLink(db, p, ownerId, { permission: "read" });
      const obs = v3(p, "obs");
      const r = v3(p, "reader", { shareToken: token });
      await obs.next("sync");
      const doc = docOf(asBinary(await r.next("sync")));
      r.sendBinary(Buffer.from([9, 9, 9]));
      r.sendBinary(updateV3(edit(doc, (t) => t.insert(0, "R")), { seq: 1 }));
      expect(await Promise.race([r.closed, sleep(400).then(() => null)])).toBeNull();
      expect(obs.binaries()).toHaveLength(1);
      expect(await serverText(server, p, FILE, { cookie: ownerCookie })).toBe(INITIAL);
    });

    it("a v3 reader's 300 KiB binary closes 1009", async () => {
      const p = project();
      const token = createShareLink(db, p, ownerId, { permission: "read" });
      const r = v3(p, "reader", { shareToken: token });
      await r.next("sync");
      r.sendBinary(Buffer.alloc(300 * 1024, 1));
      expect(await r.closed).toEqual({ code: 1009, reason: TOO_BIG });
    });

    it("a v3 writer's binary of 8 MiB + 1 closes 1009", async () => {
      const p = project();
      const w = v3(p, "writer");
      await w.next("sync");
      w.sendBinary(Buffer.alloc(8 * 1024 * 1024 + 1, 1));
      expect(await w.closed).toEqual({ code: 1009, reason: TOO_BIG });
    });
  });

  // ── 8: awareness stays text ─────────────────────────────────────────

  describe("awareness", () => {
    it("a v3 writer's awareness frame reaches a v2 and a v3 observer as the same text", async () => {
      const p = project();
      const o3 = v3(p, "obs3");
      const o2 = v2(p, "obs2");
      const w = v3(p, "writer");
      await o3.next("sync");
      await o2.conn.next("sync");
      await w.next("sync");
      const aware = { type: "awareness", data: [1, 2, 3] };
      w.sendText(JSON.stringify(aware));
      const a3 = (await o3.next("awareness")) as Extract<V3Msg, { kind: "text" }>;
      const a2 = await o2.conn.next("awareness");
      expect(a3.msg).toEqual(aware);
      expect(a2).toEqual(aware);
    });
  });
});
