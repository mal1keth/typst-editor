// Jump bookkeeping for the compiler worker (D-023, D-032, D-033). Pure: the raw wasm object is
// passed in per call; no typst or DOM imports.
import { mapOffset } from "@/lib/textMap";
import type { TextBox } from "@/lib/jump";

export interface RawJump {
  jump_from_click(page: number, x: number, y: number): unknown;
  jump_from_cursor(path: string, offset: number): unknown;
  clear_jump(): void;
  text_at?(page: number, x: number, y: number): unknown;
}

export interface JumpState {
  /** (Re)mount: clear everything and clear_jump. */
  mount(raw: RawJump | null): void;
  /** Record a project file's text (BOM stripped). */
  setSource(path: string, text: string): void;
  /** The recorded texts by path. */
  readonly sources: ReadonlyMap<string, string>;
  /** A successful preview compile: snapshot sources, take a new serial and return it. */
  compileOk(): number;
  /** A successful PDF compile: clear if sources differ from the compiled snapshot. */
  pdfOk(raw: RawJump | null): void;
  /** A throwing compile: clear. */
  compileFailed(raw: RawJump | null): void;
  /** Worker reset: clear. */
  reset(raw: RawJump | null): void;
  /** Record the newest jump-click / jump-cursor id (call synchronously on arrival). */
  noteClick(id: number): void;
  noteCursor(id: number): void;
  click(raw: RawJump | null, id: number, serial: number | undefined, page: number, x: number, y: number): unknown;
  cursor(raw: RawJump | null, id: number, path: string, offset: number, text: string): unknown[];
  /** A compile message arrived (call synchronously on arrival). */
  noteCompileArrival(): void;
  /** Record the newest text-at id and the compile count at that moment. */
  noteTextAt(id: number): void;
  textAtSupported(raw: RawJump | null): boolean;
  textAt(raw: RawJump | null, id: number, serial: number | undefined, page: number, x: number, y: number): TextBox | null;
  readonly serial: number;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function sameSources(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [path, text] of a) if (b.get(path) !== text) return false;
  return true;
}

export function createJumpState(base: number = 1 + Math.floor(Math.random() * (2 ** 30 - 1))): JumpState {
  const sources = new Map<string, string>();
  let compiled = new Map<string, string>();
  let serial = 0;
  let counter = base - 1;
  let newestClick: number | null = null;
  let newestCursor: number | null = null;
  let compileArrivals = 0;
  let newestTextAt: number | null = null;
  let textAtCompiles = 0;

  function clear(raw: RawJump | null) {
    compiled = new Map();
    serial = 0;
    try {
      raw?.clear_jump?.();
    } catch {
      // jump state is best-effort
    }
  }

  return {
    sources,
    mount(raw) {
      sources.clear();
      clear(raw);
    },
    setSource(path, text) {
      sources.set(path, stripBom(text));
    },
    compileOk() {
      compiled = new Map(sources);
      serial = ++counter;
      return serial;
    },
    pdfOk(raw) {
      if (!sameSources(sources, compiled)) clear(raw);
    },
    compileFailed: clear,
    reset: clear,
    noteClick(id) {
      newestClick = id;
    },
    noteCursor(id) {
      newestCursor = id;
    },
    noteCompileArrival() {
      compileArrivals++;
    },
    noteTextAt(id) {
      newestTextAt = id;
      textAtCompiles = compileArrivals;
    },
    textAtSupported(raw) {
      return typeof raw?.text_at === "function";
    },
    textAt(raw, id, reqSerial, page, x, y) {
      if (newestTextAt !== null && id !== newestTextAt) return null;
      if (compileArrivals !== textAtCompiles) return null;
      if (!reqSerial || reqSerial !== serial) return null;
      if (typeof raw?.text_at !== "function") return null;
      try {
        const r = raw.text_at(page, x, y) as { x?: unknown; y?: unknown; w?: unknown; h?: unknown } | null | undefined;
        if (
          r && typeof r === "object" &&
          typeof r.x === "number" && Number.isFinite(r.x) &&
          typeof r.y === "number" && Number.isFinite(r.y) &&
          typeof r.w === "number" && Number.isFinite(r.w) && r.w > 0 &&
          typeof r.h === "number" && Number.isFinite(r.h) && r.h > 0
        ) {
          return { x: r.x, y: r.y, w: r.w, h: r.h };
        }
      } catch {
        // fall through
      }
      return null;
    },
    click(raw, id, reqSerial, page, x, y) {
      if (newestClick !== null && id !== newestClick) return null;
      if (!reqSerial || reqSerial !== serial) return null;
      try {
        const r = raw?.jump_from_click(page, x, y) as
          | { kind: string; package?: string | null; path?: string; offset?: number; url?: string; page?: number; x?: number; y?: number }
          | undefined
          | null;
        if (r?.kind === "file" && typeof r.path === "string" && typeof r.offset === "number") {
          const path = r.path.replace(/^\/+/, "");
          const text = compiled.get(path);
          if (r.package == null && text !== undefined) return { kind: "file", path, offset: r.offset, compiledText: text };
        } else if (r?.kind === "url" && typeof r.url === "string") {
          return { kind: "url", url: r.url };
        } else if (r?.kind === "position") {
          return { kind: "position", page: r.page, x: r.x, y: r.y };
        }
      } catch {
        // fall through
      }
      return null;
    },
    cursor(raw, id, path, offset, text) {
      if (newestCursor !== null && id !== newestCursor) return [];
      try {
        const compiledText = compiled.get(path);
        if (raw && compiledText !== undefined) {
          const o = mapOffset(text, compiledText, offset);
          const r = raw.jump_from_cursor(path, o);
          return Array.isArray(r) ? r : [];
        }
      } catch {
        // fall through
      }
      return [];
    },
    get serial() {
      return serial;
    },
  };
}
