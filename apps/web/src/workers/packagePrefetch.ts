import { FetchPackageRegistry } from "@myriaddreamin/typst.ts";

export interface PreviewSpec { namespace: "preview"; name: string; version: string }

/** Every `@preview/name:x.y.z` in text, deduplicated, in first-seen order. */
export function scanPackageImports(text: string): PreviewSpec[] {
  const out: PreviewSpec[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(/@preview\/([A-Za-z0-9][A-Za-z0-9_-]*):(\d+\.\d+\.\d+)/g)) {
    const key = `${m[1]}:${m[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ namespace: "preview", name: m[1], version: m[2] });
  }
  return out;
}

export function packageUrl(spec: PreviewSpec): string {
  return `https://packages.typst.org/preview/${spec.name}-${spec.version}.tar.gz`;
}

function cString(b: Uint8Array, from: number, to: number): string {
  let end = from;
  while (end < to && b[end] !== 0) end++;
  return new TextDecoder().decode(b.subarray(from, end));
}

/** UTF-8 text of every regular file ending in ".typ" in a .tar.gz (or .tar). Never throws. */
export async function typFilesInTarGz(bytes: Uint8Array): Promise<string[]> {
  try {
    let tar = bytes;
    if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
      const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
      tar = new Uint8Array(await new Response(stream).arrayBuffer());
    }
    const out: string[] = [];
    let pos = 0;
    while (pos + 512 <= tar.length) {
      const header = tar.subarray(pos, pos + 512);
      if (header.every((x) => x === 0)) break;
      let path = cString(header, 0, 100);
      if (cString(header, 257, 262) === "ustar") {
        const prefix = cString(header, 345, 500);
        if (prefix) path = `${prefix}/${path}`;
      }
      const parsed = parseInt(cString(header, 124, 136).trim(), 8);
      const size = Number.isNaN(parsed) ? 0 : parsed;
      const type = header[156];
      const dataStart = pos + 512;
      if ((type === 0 || type === 0x30) && path.endsWith(".typ")) {
        out.push(new TextDecoder().decode(tar.subarray(dataStart, dataStart + size)));
      }
      pos = dataStart + Math.ceil(size / 512) * 512;
    }
    return out;
  } catch {
    return [];
  }
}

export class PackagePrefetcher {
  private readonly stored = new Map<string, Uint8Array>();
  private readonly started = new Set<string>();
  private readonly inflight = new Set<Promise<void>>();
  private readonly maxPackages: number;
  private readonly timeoutMs: number;

  constructor(
    private readonly fetchFn: typeof fetch = fetch,
    opts: { maxPackages?: number; timeoutMs?: number } = {},
  ) {
    this.maxPackages = opts.maxPackages ?? 64;
    this.timeoutMs = opts.timeoutMs ?? 30000;
  }

  prefetch(specs: PreviewSpec[]): void {
    for (const spec of specs) {
      const url = packageUrl(spec);
      if (this.started.has(url) || this.started.size >= this.maxPackages) continue;
      this.started.add(url);
      const p: Promise<void> = this.fetchAndScan(url).finally(() => {
        this.inflight.delete(p);
      });
      this.inflight.add(p);
    }
  }

  private async fetchAndScan(url: string): Promise<void> {
    try {
      // Called bare: browsers reject fetch invoked as a method of another object ("Illegal invocation").
      const fetchFn = this.fetchFn;
      const res = await fetchFn(url, { signal: AbortSignal.timeout(this.timeoutMs) });
      if (!res.ok) return;
      const bytes = new Uint8Array(await res.arrayBuffer());
      this.stored.set(url, bytes);
      const deps = new Set<string>();
      const specs: PreviewSpec[] = [];
      for (const text of await typFilesInTarGz(bytes)) {
        for (const s of scanPackageImports(text)) {
          const k = packageUrl(s);
          if (!deps.has(k)) {
            deps.add(k);
            specs.push(s);
          }
        }
      }
      this.prefetch(specs);
    } catch {
      // Nothing stored: the registry downloads this package itself.
    }
  }

  get pending(): boolean {
    return this.inflight.size > 0;
  }

  get count(): number {
    return this.stored.size;
  }

  async settled(deadlineMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        resolve();
      }, deadlineMs);
    });
    try {
      while (this.inflight.size > 0 && !expired) {
        await Promise.race([Promise.allSettled([...this.inflight]), deadline]);
      }
    } catch {
      // never rejects
    } finally {
      clearTimeout(timer);
    }
  }

  get(url: string): Uint8Array | undefined {
    return this.stored.get(url);
  }
}

/** FetchPackageRegistry that serves prefetched packages and falls back to its own synchronous download. */
export class PrefetchingPackageRegistry extends FetchPackageRegistry {
  constructor(
    am: ConstructorParameters<typeof FetchPackageRegistry>[0],
    private readonly prefetched: Pick<PackagePrefetcher, "get">,
  ) {
    super(am);
  }

  override pullPackageData(spec: Parameters<FetchPackageRegistry["pullPackageData"]>[0]) {
    return this.prefetched.get(this.resolvePath(spec)) ?? super.pullPackageData(spec);
  }
}
