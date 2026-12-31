import type { TypstCompiler } from "@myriaddreamin/typst.ts";
import { pagesHelp, parsePages } from "@/lib/parsePages";

/** What a PDF is made with; without either, the whole document as PDF 1.7. */
export interface PdfOptions {
  /** As in "1-3, 5", by place in the document. */
  pages?: string;
  /** A name `typst compile --pdf-standard` takes. */
  standard?: string;
}

/** A PDF, or why there is none. */
interface Made {
  result?: Uint8Array;
  diagnostics?: { path: string; range: string; severity: string; message: string }[];
}

/** The part of the wasm TypstCompiler that our patch adds for PDFs (D-560). */
interface World {
  page_count(): number;
  get_pdf(pages: Uint32Array, standard: string | undefined, tagged: boolean): Made;
  free(): void;
}

const refused = (message: string): Made => ({ diagnostics: [{ path: "", range: "", severity: "error", message }] });

/** PDF/UA and the "a" levels of PDF/A. */
const NEEDS_TAGS = /^(ua-|a-\da)/;

export function exportPdf(c: TypstCompiler, mainFilePath: string, options?: PdfOptions): Made {
  const { compiler } = c as unknown as { compiler: { snapshot(root: string, mainFilePath: string): World } };
  const world = compiler.snapshot("/", mainFilePath);
  const made = exportWorld(world, options);
  // Not in a `finally`: after a crash of the compiler this throws too, and would hide what happened.
  world.free();
  return made;
}

function exportWorld(world: World, { pages = "", standard }: PdfOptions = {}): Made {
  const count = world.page_count();
  const chosen = count ? parsePages(pages, count) : [];
  if (!chosen) return refused(pagesHelp(count));
  const numbers = Uint32Array.from(chosen.length < count ? chosen : [], (page) => page + 1);
  const needsTags = !!standard && NEEDS_TAGS.test(standard);
  if (numbers.length && needsTags) {
    return refused("This standard needs the whole document: Typst can't tag a part of one for screen readers. Leave Pages empty, or choose another standard.");
  }
  const made = world.get_pdf(numbers, standard, true);
  // A fault of Typst 0.14 in some documents with floating figures and tables.
  if (!made.diagnostics?.some((d) => d.message.includes("internal error: parent group"))) return made;
  if (needsTags) {
    return refused("Typst 0.14 can't tag this document for screen readers, which this standard needs. A table or figure that breaks over pages or columns is the usual cause.");
  }
  return world.get_pdf(numbers, standard, false);
}
