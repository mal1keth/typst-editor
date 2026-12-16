// checkUpdate (D-028): ownership of client IDs and text-only content.
import { describe, it, expect } from "vitest";
import * as Y from "yjs";
import { checkUpdate } from "../src/ws/validate-update.js";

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
