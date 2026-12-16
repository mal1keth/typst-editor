import type { RenderSession, TypstRenderer } from "@myriaddreamin/typst.ts";
import type { PageInfo } from "@myriaddreamin/typst.ts/dist/esm/internal.types.mjs";

export interface RenderDoc {
  readonly id: number;
  readonly artifactId: number;
  readonly pages: PageInfo[];
  readonly renderer: TypstRenderer;
  readonly closed: boolean;
  /** Runs fn with the live session and resolves true; resolves false WITHOUT calling fn once the LiveDoc is closed or broken, or a later payload was applied. */
  use(fn: (session: RenderSession) => Promise<unknown>): Promise<boolean>;
  /** No-op for snapshots: the LiveDoc owns the session and frees it. */
  close(): void;
}

let tail: Promise<unknown> = Promise.resolve();
/**
 * Every call into a renderer runs here, one at a time: its wasm panics on lock contention. The
 * chain is shared by all renderers because they share one wasm instance.
 */
export function runOnRenderer<T>(_renderer: TypstRenderer, task: () => Promise<T> | T): Promise<T> {
  const run = tail.then(task);
  tail = run.catch(() => undefined);
  return run;
}

let nextId = 0;

export interface LiveDoc {
  readonly generation: number;
  readonly version: number;
  readonly pages: PageInfo[];
  readonly broken: boolean;
  readonly closed: boolean;
  /** Apply a worker payload, prefix included ("diff-v1," or "new,"). Serialised with every draw. */
  apply(action: "reset" | "merge", payload: Uint8Array): Promise<void>;
  /** A RenderDoc for the preview; use() draws on the live session, close() is a no-op. */
  snapshot(artifactId: number): RenderDoc;
  /** Idempotent; frees the session after queued work. */
  close(): void;
}

function makeLive(
  renderer: TypstRenderer,
  session: RenderSession,
  generation: number,
  release: () => Promise<unknown>,
): LiveDoc {
  let version = 0;
  let pages: PageInfo[] = [];
  let broken = false;
  let closed = false;
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => runOnRenderer(renderer, task);
  const prefixOk = (payload: Uint8Array): number => {
    const comma = payload.indexOf(0x2c);
    if (comma <= 0 || comma >= 16) return -1;
    const text = String.fromCharCode(...payload.subarray(0, comma));
    return text === "diff-v1" || text === "new" ? comma : -1;
  };
  return {
    get generation() {
      return generation;
    },
    get version() {
      return version;
    },
    get pages() {
      return pages;
    },
    get broken() {
      return broken;
    },
    get closed() {
      return closed;
    },
    apply(action, payload) {
      if (closed) return Promise.reject(new Error("LiveDoc closed"));
      return enqueue(async () => {
        const comma = prefixOk(payload);
        if (comma < 0) {
          broken = true;
          throw new Error("LiveDoc: unknown payload prefix");
        }
        try {
          renderer.manipulateData({
            renderSession: session,
            action,
            data: payload.subarray(comma + 1),
          });
          pages = session.retrievePagesInfo();
        } catch (e) {
          broken = true;
          throw e;
        }
        version++;
      });
    },
    snapshot(artifactId) {
      const snapVersion = version;
      return {
        id: ++nextId,
        artifactId,
        pages,
        renderer,
        get closed() {
          return closed;
        },
        use: (fn) =>
          closed
            ? Promise.resolve(false)
            : enqueue(async () => {
                if (closed || broken || version !== snapVersion) return false;
                await fn(session);
                return true;
              }),
        close() {},
      };
    },
    close() {
      if (closed) return;
      closed = true;
      void enqueue(() => release());
    },
  };
}

// One mutable session per document, so worker deltas are merged into it instead of decoding
// the whole document per compile. Every call runs on the renderer's chain: a session must never be
// mutated while a draw awaits (wasm-bindgen borrow panics or torn pixels).
export function openLiveDoc(renderer: TypstRenderer, generation: number): Promise<LiveDoc> {
  // Creating the session touches wasm, so it runs on the chain; the chained task ends once the
  // session is handed over. The release task waits for typst.ts to actually free the session.
  return runOnRenderer(
    renderer,
    () =>
      new Promise<LiveDoc>((resolve, reject) => {
        let releaseNow!: () => void;
        const held = new Promise<void>((r) => {
          releaseNow = r;
        });
        let handed = false;
        const sessionDone: Promise<unknown> = renderer
          .runWithSession(async (session) => {
            handed = true;
            const release = () => {
              releaseNow();
              return sessionDone.catch(() => undefined);
            };
            resolve(makeLive(renderer, session, generation, release));
            await held;
          })
          .catch((e) => {
            if (!handed) reject(e);
            else console.warn("Render session failed:", e);
          });
      }),
  );
}
