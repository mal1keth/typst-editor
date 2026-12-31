export interface FilesAll {
  /** `content` is text, or base64 of a binary file; a binary file has none in a list asked for with `?binaries=listed`, but a version. */
  files: Array<{ path: string; content?: string; binary: boolean; version?: string }>;
  /** Binary files left out because they are larger than maxBinaryBytes. Both are missing from a server before D-506. */
  tooLarge?: string[];
  maxBinaryBytes?: number;
}

/** The files-all URL for a project, shared project or template. */
export function filesAllUrl(projectId: string, shareToken?: string, templateSlug?: string): string {
  return templateSlug
    ? `/api/templates/${encodeURIComponent(templateSlug)}/files-all`
    : shareToken
      ? `/api/shared/${shareToken}/files-all`
      : `/api/projects/${projectId}/files-all`;
}

/** GET url, up to 3 attempts with retryDelayMs between them. Resolves null after 3 failures; never rejects. */
export async function fetchFilesAll(
  url: string,
  fetchFn: typeof fetch = fetch,
  retryDelayMs = 1000,
): Promise<FilesAll | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetchFn(url, { credentials: "include" });
      if (res.ok) return (await res.json()) as FilesAll;
      console.error(`files-all fetch failed (attempt ${attempt + 1}): ${res.status}`);
    } catch (e) {
      console.error(`Failed to fetch project files (attempt ${attempt + 1}):`, e);
    }
    if (attempt < 2) await new Promise((r) => setTimeout(r, retryDelayMs));
  }
  return null;
}

export interface FilesFetch {
  url: string;
  data: Promise<FilesAll | null>;
  /** Absolute ms (timeOrigin + now). */
  start: number;
  /** Absolute ms; 0 until data resolves non-null. */
  end: number;
}

const absNow = () => performance.timeOrigin + performance.now();

export class FilesPrefetch {
  private pending: FilesFetch | null = null;

  constructor(
    private readonly fetchFn: typeof fetch = fetch,
    private readonly retryDelayMs = 1000,
  ) {}

  /** Starts fetchFilesAll(url) now, replacing any earlier prefetch. onData runs once if data arrives. */
  start(url: string, onData?: (data: FilesAll) => void): void {
    const entry: FilesFetch = { url, start: absNow(), end: 0, data: Promise.resolve(null) };
    entry.data = fetchFilesAll(url, this.fetchFn, this.retryDelayMs).then((data) => {
      if (data) {
        entry.end = absNow();
        onData?.(data);
      }
      return data;
    });
    this.pending = entry;
  }

  /** Returns and clears the pending prefetch if its url equals `url`. */
  take(url: string): FilesFetch | null {
    if (!this.pending || this.pending.url !== url) return null;
    const p = this.pending;
    this.pending = null;
    return p;
  }
}
