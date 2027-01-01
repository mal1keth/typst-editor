/** The part of the raw wasm compiler this needs; older compilers have neither evict. */
interface RawCompiler {
  snapshot(...args: unknown[]): { free(): void };
  /** Drops results that the last maxAge compiles have not used. */
  evict?(maxAge: number): void;
  /** Drops the stored versions of all texts. */
  evict_sources?(): void;
}

/** While the memory is small, results stay long: a part of the text that was left for more compiles than this is laid out anew. */
const ROOMY = { below: 2 ** 30, keepCompiles: 30 };
/** With 10, a document of 490 pages still filled the 4 GB. */
const KEEP_COMPILES = 2;
/** A compile that ends with an error, as while a formula is being typed, mostly uses no results, so they stay longer. */
const KEEP_COMPILES_FAILED = 10;
/** Each letter given to the compiler takes some 4.5 bytes, so this is about 550 MB, in Chinese or Japanese up to twice that. */
const KEEP_LETTERS = 120e6;

/**
 * Drops what earlier compiles left in the compiler's memory. Typst keeps every result and every version of a text, and
 * typst.ts never tells it to forget: a document of 290 pages filled the 4 GB after 77 letters, and the compiler died (D-570).
 */
export function compilerMemory(raw: RawCompiler, memory: { buffer: ArrayBufferLike }) {
  let snapshot: { free(): void } | null = null;
  let letters = 0;
  // typst.ts doesn't free it, and the garbage collector can't know that it holds a whole document.
  const take = raw.snapshot;
  raw.snapshot = (...args) => (snapshot = take.apply(raw, args));
  return {
    /** A text was given to the compiler. */
    given(text: string) {
      letters += text.length;
    },
    /** Call after a compile, once its result is sent. Does nothing if the message ended before the compile. */
    tidy(success: boolean) {
      if (!snapshot) return;
      snapshot.free();
      snapshot = null;
      raw.evict?.(memory.buffer.byteLength < ROOMY.below ? ROOMY.keepCompiles : success ? KEEP_COMPILES : KEEP_COMPILES_FAILED);
      if (letters < KEEP_LETTERS) return;
      raw.evict_sources?.(); // the next compile may take as long as the first
      letters = 0;
    },
  };
}
