/** The part of the raw wasm compiler this needs; older compilers have neither evict. */
interface RawCompiler {
  snapshot(...args: unknown[]): { free(): void };
  add_source(path: string, text: string): unknown;
  /** Drops results that the last maxAge compiles have not used. */
  evict?(maxAge: number): void;
  /** Drops the stored versions of all texts. */
  evict_sources?(): void;
}

/** While the memory is small, results stay long: a part of the text that was left for more compiles than this is laid out anew. */
const ROOMY = { below: 2 ** 30, keepCompiles: 30 };
/** With 10, a document of 490 pages still filled the 4 GB. */
const KEEP_COMPILES = 2;
/** So many compiles in a row that end with an error don't count: with half a formula typed, Typst stops before it uses any result. */
const FREE_FAILURES = 10;
/** Each letter given to the compiler takes some 4.5 bytes, so this is about 550 MB, in Chinese or Japanese up to twice that. */
const KEEP_LETTERS = 120e6;

/**
 * Drops what earlier compiles left in the compiler's memory. Typst keeps every result and every version of a text, and
 * typst.ts never tells it to forget: a document of 290 pages filled the 4 GB after 77 letters, and the compiler died (D-570).
 */
export function compilerMemory(raw: RawCompiler, memory: { buffer: ArrayBufferLike }) {
  let snapshot: { free(): void } | null = null;
  const texts = new Map<string, string>();
  let changed = false;
  let letters = 0;
  let failures = 0;
  // typst.ts doesn't free it, and the garbage collector can't know that it holds a whole document.
  const { snapshot: take, add_source: add } = raw;
  raw.snapshot = (...args) => (snapshot = take.apply(raw, args));
  raw.add_source = (path, text) => {
    if (texts.get(path) !== text) {
      texts.set(path, text);
      changed = true;
      letters += text.length;
    }
    return add.call(raw, path, text);
  };
  /** Call after a compile, once its result is sent. Does nothing if the message ended before the compile. */
  return (success: boolean) => {
    if (!snapshot) return;
    snapshot.free();
    snapshot = null;
    // The same text again, as for a PDF, takes its stored result whole. To count it would make the results in it old, and the next letter slow.
    if (!changed) return;
    changed = false;
    failures = success ? 0 : failures + 1;
    if (!failures || failures > FREE_FAILURES) raw.evict?.(memory.buffer.byteLength < ROOMY.below ? ROOMY.keepCompiles : KEEP_COMPILES);
    if (letters < KEEP_LETTERS) return;
    raw.evict_sources?.(); // the next compile may take as long as the first
    letters = 0;
  };
}
