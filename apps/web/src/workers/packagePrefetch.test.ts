import { afterEach, describe, expect, it, vi } from "vitest";
import { FetchPackageRegistry, MemoryAccessModel } from "@myriaddreamin/typst.ts";
import {
  PackagePrefetcher,
  PrefetchingPackageRegistry,
  packageUrl,
  scanPackageImports,
  typFilesInTarGz,
  type PreviewSpec,
} from "./packagePrefetch";

const enc = new TextEncoder();
const spec = (name: string, version = "1.0.0"): PreviewSpec => ({ namespace: "preview", name, version });

function octal(n: number, len: number) {
  return n.toString(8).padStart(len - 1, "0") + "\0";
}

/** Minimal ustar writer. */
function tar(entries: Array<{ name: string; prefix?: string; data?: string; type?: string }>): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const e of entries) {
    const data = enc.encode(e.data ?? "");
    const h = new Uint8Array(512);
    const put = (off: number, s: string) => h.set(enc.encode(s), off);
    put(0, e.name);
    put(100, "0000644\0");
    put(124, octal(data.length, 12));
    put(136, octal(0, 12));
    put(148, "        ");
    put(156, e.type ?? "0");
    put(257, "ustar\0");
    put(263, "00");
    if (e.prefix) put(345, e.prefix);
    let sum = 0;
    for (const b of h) sum += b;
    put(148, sum.toString(8).padStart(6, "0") + "\0 ");
    parts.push(h);
    const padded = new Uint8Array(Math.ceil(data.length / 512) * 512);
    padded.set(data);
    parts.push(padded);
  }
  parts.push(new Uint8Array(1024));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

afterEach(() => vi.restoreAllMocks());

describe("scanPackageImports", () => {
  it("finds, dedups, and ignores non-matching", () => {
    const text = `#import "@preview/fletcher:0.5.8" as fletcher
#import "@preview/theorion:0.4.1": *
#import "@preview/fletcher:0.5.8"
#import "@local/x:1.0.0"
#import "@preview/cetz:0.3"`;
    expect(scanPackageImports(text)).toEqual([spec("fletcher", "0.5.8"), spec("theorion", "0.4.1")]);
  });
});

describe("packageUrl", () => {
  it("matches FetchPackageRegistry#resolvePath", () => {
    const s = spec("fletcher", "0.5.8");
    expect(packageUrl(s)).toBe(new FetchPackageRegistry(new MemoryAccessModel()).resolvePath(s));
  });
});

describe("typFilesInTarGz", () => {
  const t = tar([
    { name: "lib.typ", data: "#let a = 1" },
    { name: "a.typ", prefix: "src", data: "#let b = 2" },
    { name: "typst.toml", data: "[package]" },
    { name: "dir/", type: "5" },
  ]);
  it("reads gzipped tar", async () => {
    expect(await typFilesInTarGz(await gzip(t))).toEqual(["#let a = 1", "#let b = 2"]);
  });
  it("reads plain tar", async () => {
    expect(await typFilesInTarGz(t)).toEqual(["#let a = 1", "#let b = 2"]);
  });
  it("returns [] for garbage", async () => {
    const junk = new Uint8Array(2000);
    for (let i = 0; i < junk.length; i++) junk[i] = (i * 7919 + 13) % 251 + 1;
    junk[0] = 0x1f; junk[1] = 0x8b;
    expect(await typFilesInTarGz(junk)).toEqual([]);
    expect(await typFilesInTarGz(new Uint8Array([1, 2, 3]))).toEqual([]);
  });
});

describe("PackagePrefetcher", () => {
  const body = (b: Uint8Array) => new Response(b as BlobPart, { status: 200 });

  it("fetches in parallel", async () => {
    const calls: string[] = [];
    const resolvers: Array<() => void> = [];
    const f = vi.fn((url: string) => {
      calls.push(url);
      return new Promise<Response>((r) => resolvers.push(() => r(body(tar([])))));
    });
    const p = new PackagePrefetcher(f as unknown as typeof fetch);
    p.prefetch([spec("a"), spec("b")]);
    expect(calls).toHaveLength(2);
    expect(p.pending).toBe(true);
    resolvers.forEach((r) => r());
    await p.settled(1000);
    expect(p.pending).toBe(false);
    expect(p.count).toBe(2);
  });

  it("prefetches dependencies before settled resolves", async () => {
    const pkg = await gzip(tar([{ name: "lib.typ", data: '#import "@preview/dep:1.0.0"' }]));
    const f = vi.fn(async (url: string) => {
      if (url.includes("/dep-")) {
        await new Promise((r) => setTimeout(r, 20));
        return body(tar([]));
      }
      return body(pkg);
    });
    const p = new PackagePrefetcher(f as unknown as typeof fetch);
    p.prefetch([spec("main")]);
    await p.settled(2000);
    expect(p.get(packageUrl(spec("dep")))).toBeDefined();
    expect(p.count).toBe(2);
  });

  it("fetches a URL once", async () => {
    const f = vi.fn(async () => body(tar([])));
    const p = new PackagePrefetcher(f as unknown as typeof fetch);
    p.prefetch([spec("a")]);
    p.prefetch([spec("a")]);
    await p.settled(1000);
    p.prefetch([spec("a")]);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("stores nothing on 404", async () => {
    const p = new PackagePrefetcher((async () => new Response("", { status: 404 })) as unknown as typeof fetch);
    p.prefetch([spec("a")]);
    await p.settled(1000);
    expect(p.get(packageUrl(spec("a")))).toBeUndefined();
    expect(p.count).toBe(0);
  });

  it("settled resolves at the deadline when a fetch hangs", async () => {
    const p = new PackagePrefetcher((() => new Promise<Response>(() => {})) as unknown as typeof fetch);
    p.prefetch([spec("a")]);
    const t0 = Date.now();
    await p.settled(50);
    const dt = Date.now() - t0;
    expect(dt).toBeGreaterThanOrEqual(40);
    expect(dt).toBeLessThan(1000);
    expect(p.pending).toBe(true);
  });

  it("calls fetch as a plain function, as browsers require", async () => {
    // Browser fetch throws "Illegal invocation" when called as a method of another object.
    function strictFetch(this: unknown) {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      return Promise.resolve(body(tar([])));
    }
    const p = new PackagePrefetcher(strictFetch as unknown as typeof fetch);
    p.prefetch([spec("a")]);
    await p.settled(1000);
    expect(p.get(packageUrl(spec("a")))).toBeDefined();
  });

  it("caps distinct URLs at maxPackages", async () => {
    const f = vi.fn(async () => body(tar([])));
    const p = new PackagePrefetcher(f as unknown as typeof fetch, { maxPackages: 2 });
    p.prefetch([spec("a"), spec("b"), spec("c")]);
    await p.settled(1000);
    expect(f).toHaveBeenCalledTimes(2);
  });
});

describe("PrefetchingPackageRegistry", () => {
  const s = spec("a");
  it("serves stored bytes without downloading", () => {
    const spy = vi.spyOn(FetchPackageRegistry.prototype, "pullPackageData");
    const bytes = new Uint8Array([1, 2]);
    const reg = new PrefetchingPackageRegistry(new MemoryAccessModel(), { get: () => bytes });
    expect(reg.pullPackageData(s)).toBe(bytes);
    expect(spy).not.toHaveBeenCalled();
  });
  it("falls back on a miss", () => {
    const fallback = new Uint8Array([9]);
    const spy = vi.spyOn(FetchPackageRegistry.prototype, "pullPackageData").mockReturnValue(fallback);
    const reg = new PrefetchingPackageRegistry(new MemoryAccessModel(), { get: () => undefined });
    expect(reg.pullPackageData(s)).toBe(fallback);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
