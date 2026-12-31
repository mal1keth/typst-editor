import type { TypstCompiler } from "@myriaddreamin/typst.ts";
import { beforeAll, expect, it, vi } from "vitest";
import { standards } from "@/components/Layout/ExportDialog";
import { compiler, pdfFonts } from "@/test/compiler";
import { readBytes } from "@/test/node";
import { exportPdf, type PdfOptions } from "./exportPdf";
import { setProjectFonts } from "./projectFonts";

const font = (name: string) => readBytes(new URL(`../assets/typst-fonts/${name}`, import.meta.url));
vi.mock("./appFonts", async () => {
  const infos = (await import("../assets/typst-fonts/infos.json")).default;
  const names = ["LibertinusSerif-Regular.otf", "LibertinusSerif-Bold.otf", "NewCMMath-Regular.otf"] as const;
  return { forgetMissingFont() {}, appFonts: names.map((name) => ({ info: infos[name], blob: () => font(name) })) };
});

const THREE_PAGES = `#set document(title: [Title])
#set page(height: 4cm)
= One
#pagebreak()
#text(font: "DejaVu Sans Mono")[Two]
#pagebreak()
Three`;
/** Typst 0.14 can't tag it. */
const UNTAGGABLE = `#set page(width: 100mm, height: 100mm, margin: 10mm, columns: 2)
#place(top, scope: "parent", float: true, rect(height: 10mm))
= Figures
#figure(placement: auto, rect(height: 25mm))
#figure(placement: auto, scope: "parent", rect(height: 25mm))
= Tables
#table(columns: (auto, 2cm), [a], [b], [c], [d, with more words in it])`;

let c: TypstCompiler;
beforeAll(async () => {
  c = await compiler();
  await setProjectFonts(c, new Map([["fonts/mono.ttf", font("DejaVuSansMono.ttf")]]), []);
});

function made(text: string, options?: PdfOptions) {
  c.addSource("/main.typ", text);
  return exportPdf(c, "/main.typ", options);
}
/** The PDF as text. */
const pdf = (text: string, options?: PdfOptions) => new TextDecoder("latin1").decode(made(text, options).result);
/** Why there is no PDF. */
const refusal = (text: string, options: PdfOptions) => made(text, options).diagnostics?.[0]?.message;
const pages = (text: string) => Number(/\/Count (\d+)/.exec(text)?.[1]);

it("frees the compiled document, whether there is a PDF or not", () => {
  const { compiler: raw } = c as unknown as { compiler: { snapshot(...args: unknown[]): { free(): void } } };
  const snapshot = vi.spyOn(raw, "snapshot");
  for (const [text, options] of [[THREE_PAGES], [THREE_PAGES, { pages: "9" }], ["#nothing"], [UNTAGGABLE]] as [string, PdfOptions?][]) {
    made(text, options);
    // A freed object can't be used.
    expect(() => snapshot.mock.results.at(-1)!.value.page_count()).toThrow();
  }
  expect(snapshot).toHaveBeenCalledTimes(4);
  snapshot.mockRestore();
});

it("takes the pages asked for, all of them with tags", () => {
  const some = pdf(THREE_PAGES, { pages: "1, 3-" });
  expect(pages(some)).toBe(2);
  expect(some).not.toContain("/StructTreeRoot");
  for (const all of [undefined, "", "1-3"]) {
    const whole = pdf(THREE_PAGES, { pages: all });
    expect(pages(whole)).toBe(3);
    expect(whole).toContain("/StructTreeRoot");
  }
});

it("says which pages there are when others are asked for", () => {
  for (const outside of ["4", "2-9", "0", "x"]) {
    expect(refusal(THREE_PAGES, { pages: outside })).toBe("Write pages between 1 and 3, for example 1-3.");
  }
});

it("makes a PDF to each standard the dialog offers, with the project's own font", () => {
  const offered = standards.flatMap(({ options }) => Object.keys(options));
  expect(offered).toHaveLength(16);
  for (const standard of offered) {
    const { result } = made(THREE_PAGES, { standard });
    const text = new TextDecoder("latin1").decode(result);
    const [, part, level] = /^a-(\d)(\w?)$/.exec(standard) ?? [];
    if (part) {
      expect([/pdfaid:part>(\d)/.exec(text)?.[1], /pdfaid:conformance>(\w)/.exec(text)?.[1] ?? ""], standard).toEqual([part, level!.toUpperCase()]);
    } else expect(text, standard).toContain(standard === "ua-1" ? "pdfuaid:part>1" : `%PDF-${standard}`);
    expect(pdfFonts(result!), standard).toContain("DejaVuSansMono");
  }
});

it("says where and why a document breaks a standard", () => {
  const formula = `${THREE_PAGES}\n$ x $`;
  expect(pdf(formula, { standard: "a-2u" })).toContain("pdfaid:part>2");
  const { result, diagnostics } = made(formula, { standard: "ua-1" });
  expect(result).toBeUndefined();
  expect(diagnostics).toMatchObject([{ path: "/main.typ", severity: "error", message: expect.stringContaining("PDF/UA-1 error: missing alt text, hints: ") }]);
  expect(diagnostics![0]!.range).toMatch(/^7:/);
});

it("needs the whole document for a standard with tags", () => {
  for (const standard of ["ua-1", "a-1a", "a-2a", "a-3a"]) {
    expect(refusal(THREE_PAGES, { pages: "1", standard })).toContain("needs the whole document");
  }
  expect(pages(pdf(THREE_PAGES, { pages: "1", standard: "a-2u" }))).toBe(1);
});

it("leaves the tags out when Typst can't make them, unless the standard needs them", () => {
  for (const standard of [undefined, "a-2u"]) expect(pdf(UNTAGGABLE, { standard })).not.toContain("/StructTreeRoot");
  for (const standard of ["ua-1", "a-2a"]) expect(refusal(UNTAGGABLE, { standard })).toContain("can't tag this document");
});
