import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  decodeServerMessage,
  encodeFrame,
  encodeUpdate,
  MAX_SV_CHARS,
  PROTOCOL_VERSION,
  socketQuery,
  splitFrame,
  TAG_SYNC,
  TAG_UPDATE,
} from "./wire";

const utf8 = (s: string) => new TextEncoder().encode(s);
const bytes = (u: Uint8Array) => Array.from(u);

describe("wire v3 codec", () => {
  it("speaks protocol 3", () => {
    expect(PROTOCOL_VERSION).toBe("3");
    expect([TAG_SYNC, TAG_UPDATE]).toEqual([1, 2]);
  });

  it("encodes a frame byte for byte as the server does", () => {
    expect(bytes(encodeFrame(2, [utf8("{}"), Uint8Array.of(1, 2)]))).toEqual([
      2, 0, 0, 0, 2, 123, 125, 0, 0, 0, 2, 1, 2,
    ]);
    expect(bytes(encodeFrame(1, []))).toEqual([1]);
    expect(bytes(encodeFrame(1, [new Uint8Array(0)]))).toEqual([1, 0, 0, 0, 0]);
    // The length is big-endian.
    const long = encodeFrame(2, [new Uint8Array(0x0102)]);
    expect(bytes(long.subarray(0, 5))).toEqual([2, 0, 0, 1, 2]);
    expect(long.byteLength).toBe(5 + 0x0102);
  });

  it("encodes an update: header {seq}, and {seq, ref} with a base", () => {
    expect(bytes(encodeUpdate({ data: Uint8Array.of(9), seq: 3 }))).toEqual([
      2, 0, 0, 0, 9, ...bytes(utf8('{"seq":3}')), 0, 0, 0, 1, 9,
    ]);
    // A ref without a base is not sent.
    expect(bytes(encodeUpdate({ data: Uint8Array.of(9), seq: 3, ref: "h" }))).toEqual(
      bytes(encodeUpdate({ data: Uint8Array.of(9), seq: 3 })),
    );
    const restore = encodeUpdate({ data: Uint8Array.of(9), seq: 4, base: Uint8Array.of(0), ref: "h" });
    const split = splitFrame(restore)!;
    expect(split.tag).toBe(2);
    expect(split.sections.map((s) => bytes(s))).toEqual([
      bytes(utf8('{"seq":4,"ref":"h"}')),
      [9],
      [0],
    ]);
  });

  it("splits what it encodes, and rejects a section length past the end", () => {
    const frame = encodeFrame(1, [utf8("{}"), Uint8Array.of(1, 2, 3), new Uint8Array(0)]);
    const split = splitFrame(frame)!;
    expect(split.tag).toBe(1);
    expect(split.sections.map((s) => bytes(s))).toEqual([[123, 125], [1, 2, 3], []]);
    expect(splitFrame(new Uint8Array(0))).toBeNull();
    // Length 3 with only 2 bytes left.
    expect(splitFrame(Uint8Array.of(2, 0, 0, 0, 3, 1, 2))).toBeNull();
    // A truncated length.
    expect(splitFrame(Uint8Array.of(2, 0, 0))).toBeNull();
    expect(splitFrame(Uint8Array.of(2, 0, 0, 0, 0, 0))).toBeNull();
  });

  it("round-trips a sync frame with every header field", () => {
    const doc = new Y.Doc();
    doc.getText("content").insert(0, "Hello");
    const update = Y.encodeStateAsUpdate(doc);
    const sv = Y.encodeStateVector(doc);
    const header =
      '{"lineage":"L1","full":false,"diskHash":"h","savedSeq":7,"missing":true,"readOnly":true,"ackApplied":true,"recovery":[1,2]}';
    const frame = encodeFrame(1, [utf8(header), update, sv]);
    // As the socket hands it over: an ArrayBuffer, and a view into a larger buffer.
    const buffer = frame.buffer.slice(0) as ArrayBuffer;
    const padded = new Uint8Array(frame.byteLength + 3);
    padded.set(frame, 3);
    for (const data of [buffer, padded.subarray(3)]) {
      const msg = decodeServerMessage(data);
      expect(msg).toMatchObject({
        type: "sync",
        lineage: "L1",
        full: false,
        diskHash: "h",
        savedSeq: 7,
        missing: true,
        readOnly: true,
        ackApplied: true,
        recovery: [1, 2],
      });
      if (msg?.type !== "sync") throw new Error("not a sync");
      expect(bytes(msg.data)).toEqual(bytes(update));
      expect(bytes(msg.stateVector)).toEqual(bytes(sv));
    }
    // The minimal header: everything else at its default.
    const minimal = decodeServerMessage(encodeFrame(1, [utf8('{"lineage":"L1","full":true}'), update, sv]));
    expect(minimal).toMatchObject({
      type: "sync",
      full: true,
      savedSeq: undefined,
      readOnly: false,
      missing: false,
      diskHash: null,
      ackApplied: false,
      recovery: null,
    });
  });

  it("decodes relays with their restore flags", () => {
    const plain = decodeServerMessage(encodeFrame(2, [utf8("{}"), Uint8Array.of(0, 0)]));
    expect(plain).toMatchObject({ type: "update", restore: false, replaced: false });
    const restore = decodeServerMessage(
      encodeFrame(2, [utf8('{"restore":true,"replaced":true}'), Uint8Array.of(0, 0)]),
    );
    expect(restore).toMatchObject({ type: "update", restore: true, replaced: true });
  });

  it("ignores frames with a wrong layout, header or tag, and v2's JSON sync and update", () => {
    const sv = Uint8Array.of(0);
    expect(decodeServerMessage(encodeFrame(1, [utf8("{}"), sv]))).toBeNull();
    expect(decodeServerMessage(encodeFrame(2, [utf8("{}"), sv, sv]))).toBeNull();
    expect(decodeServerMessage(encodeFrame(3, [utf8("{}"), sv]))).toBeNull();
    expect(decodeServerMessage(encodeFrame(2, [utf8("[]"), sv]))).toBeNull();
    expect(decodeServerMessage(encodeFrame(2, [Uint8Array.of(0xff), sv]))).toBeNull();
    expect(decodeServerMessage(Uint8Array.of(2, 0, 0, 0, 9))).toBeNull();
    expect(decodeServerMessage(JSON.stringify({ type: "sync", data: [0, 0] }))).toBeNull();
    expect(decodeServerMessage(JSON.stringify({ type: "update", data: [0, 0] }))).toBeNull();
    expect(decodeServerMessage("not json")).toBeNull();
    expect(decodeServerMessage(42)).toBeNull();
  });

  it("decodes the text frames", () => {
    expect(decodeServerMessage('{"type":"saved","lineage":"L","seq":2,"diskHash":"h"}')).toEqual({
      type: "saved",
      lineage: "L",
      seq: 2,
      diskHash: "h",
    });
    expect(decodeServerMessage('{"type":"applied","seq":5}')).toEqual({ type: "applied", seq: 5 });
    expect(decodeServerMessage('{"type":"restored","replaced":true}')).toEqual({
      type: "restored",
      replaced: true,
    });
    expect(decodeServerMessage('{"type":"presence","users":[]}')).toEqual({ type: "presence", users: [] });
    expect(decodeServerMessage('{"type":"comments","thread":7}')).toEqual({ type: "comments", thread: 7 });
    expect(decodeServerMessage('{"type":"recovery","at":1,"text":"x"}')).toMatchObject({
      type: "recovery",
      at: 1,
      text: "x",
      gone: false,
    });
    expect(decodeServerMessage('{"type":"recovery","at":1,"gone":true}')).toMatchObject({ gone: true });
    expect(decodeServerMessage('{"type":"recovery","at":1,"error":"e"}')).toMatchObject({ error: "e" });
  });

  it("puts lineage and a base64url sv in the URL, and leaves out an sv over 4,096 chars", () => {
    expect(socketQuery("s1")).toBe("v=3&session=s1");
    expect(socketQuery("s1", "a b")).toBe("v=3&session=s1&shareToken=a%20b");
    expect(socketQuery("s1", undefined, { lineage: "L1", sv: Uint8Array.of(0xfb, 0xff, 0x01) })).toBe(
      "v=3&session=s1&lineage=L1&sv=-_8B",
    );
    expect(MAX_SV_CHARS).toBe(4096);
    // 3,072 bytes are 4,096 chars; one more byte is over.
    expect(socketQuery("s1", undefined, { lineage: "L1", sv: new Uint8Array(3072) })).toContain("&sv=");
    expect(socketQuery("s1", undefined, { lineage: "L1", sv: new Uint8Array(3073) })).toBe(
      "v=3&session=s1",
    );
  });
});
