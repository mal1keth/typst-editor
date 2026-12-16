import type { RenderSession, TypstRenderer } from "@myriaddreamin/typst.ts";
import type { PageInfo } from "@myriaddreamin/typst.ts/dist/esm/internal.types.mjs";

export interface RenderDoc {
  readonly id: number;
  readonly artifactId: number;
  readonly pages: PageInfo[];
  readonly renderer: TypstRenderer;
  readonly closed: boolean;
  /** Runs fn with the live session and resolves true; resolves false WITHOUT calling fn when closed. */
  use(fn: (session: RenderSession) => Promise<unknown>): Promise<boolean>;
  /** Idempotent. Marks closed; frees the session as soon as no `use` is running. */
  close(): void;
}

const chains = new WeakMap<TypstRenderer, Promise<unknown>>();
/** Every call into a renderer runs here, one at a time: its wasm panics on lock contention. */
export function runOnRenderer<T>(renderer: TypstRenderer, task: () => Promise<T> | T): Promise<T> {
  const prev = chains.get(renderer) ?? Promise.resolve();
  const run = prev.then(task);
  chains.set(renderer, run.catch(() => undefined));
  return run;
}

let nextId = 0;

function makeDoc(
  renderer: TypstRenderer,
  session: RenderSession,
  pages: PageInfo[],
  artifactId: number | undefined,
  releaseNow: () => void,
): RenderDoc {
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    void runOnRenderer(renderer, () => releaseNow());
  };
  const id = ++nextId;
  let closed = false;
  let users = 0;
  return {
    id,
    artifactId: artifactId ?? id,
    pages,
    renderer,
    get closed() {
      return closed;
    },
    async use(fn) {
      if (closed) return false;
      users++;
      try {
        return await runOnRenderer(renderer, async () => {
          if (closed) return false;
          await fn(session);
          return true;
        });
      } finally {
        users--;
        if (closed && users === 0) release();
      }
    },
    close() {
      if (closed) return;
      closed = true;
      if (users === 0) release();
    },
  };
}

// The artifact is decoded once per compile and the session is held open
// (typst.ts frees it when the runWithSession callback resolves). `use` counts
// running users because a session freed mid-draw is a WASM use-after-free.
export function openRenderDoc(
  renderer: TypstRenderer,
  artifact: Uint8Array,
  artifactId?: number,
): Promise<RenderDoc> {
  return runOnRenderer(
    renderer,
    () =>
      new Promise<RenderDoc>((resolve, reject) => {
        let release!: () => void;
        const held = new Promise<void>((r) => {
          release = r;
        });
        let handed = false;
        renderer
          .runWithSession({ format: "vector", artifactContent: artifact }, async (session) => {
            handed = true;
            let pages: PageInfo[];
            try {
              pages = session.retrievePagesInfo();
            } catch (e) {
              reject(e);
              return; // returning frees it
            }
            resolve(makeDoc(renderer, session, pages, artifactId, release));
            await held; // typst.ts frees the session when this resolves
          })
          .catch((e) => {
            if (!handed) reject(e);
            else console.warn("Render session failed:", e);
          });
      }),
  );
}
