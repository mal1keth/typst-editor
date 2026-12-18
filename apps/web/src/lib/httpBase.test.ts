import { beforeEach, describe, expect, it } from "vitest";
import { chooseBaseHash, noteStale } from "@/lib/httpBase";
import { clearCollabNotices, dismissCollabNotice, getCollabNotices } from "@/lib/collaboration/notices";

const H = async (t: string) => `H(${t})`;

describe("chooseBaseHash", () => {
  it("is undefined with no base and no disk", async () => {
    expect(await chooseBaseHash(undefined, null, H)).toBeUndefined();
  });
  it("hashes the base when there is no disk", async () => {
    expect(await chooseBaseHash({ text: "a", at: 1 }, null, H)).toBe("H(a)");
  });
  it("takes a strictly newer disk hash", async () => {
    expect(await chooseBaseHash({ text: "a", at: 1 }, { hash: "D", at: 2 }, H)).toBe("D");
  });
  it("takes the base when it is newer or equal", async () => {
    expect(await chooseBaseHash({ text: "a", at: 2 }, { hash: "D", at: 1 }, H)).toBe("H(a)");
    expect(await chooseBaseHash({ text: "a", at: 2 }, { hash: "D", at: 2 }, H)).toBe("H(a)");
  });
  it("follows a collaboration save (gap 1)", async () => {
    expect(await chooseBaseHash({ text: "a", at: 1 }, { hash: "H(a+b)", at: 2 }, H)).toBe(
      "H(a+b)",
    );
  });
});

describe("noteStale", () => {
  beforeEach(() => clearCollabNotices());
  it("posts once, then updates the text", () => {
    const ids = new Map<string, number>();
    const id = noteStale(ids, "p", "a.typ", "one");
    expect(noteStale(ids, "p", "a.typ", "two")).toBe(id);
    const ns = getCollabNotices();
    expect(ns).toHaveLength(1);
    expect(ns[0]).toMatchObject({ kind: "httpStale", filePath: "a.typ", text: "two" });
  });
  it("posts a new notice after a dismiss", () => {
    const ids = new Map<string, number>();
    const id = noteStale(ids, "p", "a.typ", "one");
    dismissCollabNotice(id);
    const id2 = noteStale(ids, "p", "a.typ", "two");
    expect(id2).not.toBe(id);
    expect(getCollabNotices()).toHaveLength(1);
  });
  it("keeps a switched-away file's notice (gap 2)", () => {
    const ids = new Map<string, number>();
    noteStale(ids, "p", "a.typ", "A");
    noteStale(ids, "p", "b.typ", "B");
    expect(getCollabNotices().map((n) => n.filePath)).toEqual(["a.typ", "b.typ"]);
  });
});
