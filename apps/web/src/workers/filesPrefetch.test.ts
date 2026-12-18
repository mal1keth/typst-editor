import { describe, expect, it, vi } from "vitest";
import { FilesPrefetch, fetchFilesAll, filesAllUrl } from "./filesPrefetch";

const DATA = { files: [{ path: "main.typ", content: "hi", binary: false }] };
const ok = () => new Response(JSON.stringify(DATA), { status: 200 });

describe("filesAllUrl", () => {
  it("picks template over share over project", () => {
    expect(filesAllUrl("p1")).toBe("/api/projects/p1/files-all");
    expect(filesAllUrl("p1", "tok")).toBe("/api/shared/tok/files-all");
    expect(filesAllUrl("p1", "tok", "a b")).toBe("/api/templates/a%20b/files-all");
  });
});

describe("fetchFilesAll", () => {
  it("succeeds on attempt 1", async () => {
    const f = vi.fn(async () => ok());
    expect(await fetchFilesAll("/u", f as unknown as typeof fetch, 0)).toEqual(DATA);
    expect(f).toHaveBeenCalledTimes(1);
  });
  it("succeeds on attempt 3 after two 500s", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = vi.fn()
      .mockResolvedValueOnce(new Response("", { status: 500 }))
      .mockResolvedValueOnce(new Response("", { status: 500 }))
      .mockResolvedValueOnce(ok());
    expect(await fetchFilesAll("/u", f as unknown as typeof fetch, 0)).toEqual(DATA);
    expect(f).toHaveBeenCalledTimes(3);
  });
  it("resolves null after 3 failures without rejecting", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = vi.fn(async () => { throw new Error("net"); });
    expect(await fetchFilesAll("/u", f as unknown as typeof fetch, 0)).toBeNull();
    expect(f).toHaveBeenCalledTimes(3);
  });
});

describe("FilesPrefetch", () => {
  it("fetches at start and hands the entry out once", async () => {
    const f = vi.fn(async () => ok());
    const p = new FilesPrefetch(f as unknown as typeof fetch, 0);
    const onData = vi.fn();
    p.start("/a", onData);
    expect(f).toHaveBeenCalledTimes(1);
    const got = p.take("/a");
    expect(got).not.toBeNull();
    expect(await got!.data).toEqual(DATA);
    expect(onData).toHaveBeenCalledWith(DATA);
    expect(got!.end).toBeGreaterThan(0);
    expect(p.take("/a")).toBeNull();
  });
  it("keeps the entry when another url is taken", () => {
    const p = new FilesPrefetch((async () => ok()) as unknown as typeof fetch, 0);
    p.start("/a");
    expect(p.take("/b")).toBeNull();
    expect(p.take("/a")).not.toBeNull();
  });
  it("replaces an earlier start", () => {
    const p = new FilesPrefetch((async () => ok()) as unknown as typeof fetch, 0);
    p.start("/a");
    p.start("/b");
    expect(p.take("/a")).toBeNull();
    expect(p.take("/b")).not.toBeNull();
  });
});
