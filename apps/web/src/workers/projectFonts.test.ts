import { createTypstCompiler, type TypstCompiler } from "@myriaddreamin/typst.ts";
import { beforeAll, expect, it } from "vitest";
import { readBytes } from "@/test/node";
import { addAppFonts, fontList, setProjectFonts, usedProjectFonts } from "./projectFonts";

const font = (file: string) => readBytes(new URL(file, import.meta.url));
const NOTO = "../../public/fonts/typst/NotoSans-Regular.ttf";
const SERIF = "../assets/typst-fonts/LibertinusSerif-Regular.otf";
const MONO = "../assets/typst-fonts/DejaVuSansMono.ttf";

let c: TypstCompiler;
beforeAll(async () => {
  c = createTypstCompiler();
  await c.init({
    getModule: () => readBytes(new URL("../../../../wasm/dist/typst-ts-web-compiler/pkg/typst_ts_web_compiler_bg.wasm", import.meta.url)),
    getWrapper: () => import("@typst-editor/typst-ts-web-compiler"),
    beforeBuild: [
      Object.assign(async (_: unknown, ctx: { builder: Parameters<typeof addAppFonts>[0] }) => addAppFonts(ctx.builder, [font(NOTO)]), {
        _preloadRemoteFontOptions: { assets: false },
        _kind: "fontLoader",
      }) as never,
    ],
  });
});

/** The fonts in the PDF of a word in `family`. */
async function used(family: string) {
  await c.reset();
  c.addSource("/main.typ", `#set text(font: "${family}")\nword`);
  const { result } = await c.compile({ mainFilePath: "/main.typ", format: 1, diagnostics: "full" });
  const names = new TextDecoder("latin1").decode(result as Uint8Array).matchAll(/\/BaseFont\s*\/\w+\+([A-Za-z]+)/g);
  return [...new Set([...names].map((m) => m[1]))];
}

it("uses the project's fonts while it has them, and the app's own all the time", async () => {
  expect(await used("Libertinus Serif")).toEqual(["NotoSans"]);
  await setProjectFonts(c, [{ path: "f/a.otf", bytes: font(SERIF) }, { path: "m.TTF", bytes: font(MONO) }], []);
  expect(fontList()).toEqual({ families: ["DejaVu Sans Mono", "Libertinus Serif"], problems: [] });
  expect(usedProjectFonts()).toEqual([]);
  expect(await used("Libertinus Serif")).toEqual(["LibertinusSerif"]);
  expect(usedProjectFonts()).toEqual(["f/a.otf"]);
  expect(await used("Noto Sans")).toEqual(["NotoSans"]);

  // A list for a PDF has no bytes for a font that hasn't changed.
  await setProjectFonts(c, [{ path: "f/a.otf" }], []);
  expect(fontList().families).toEqual(["Libertinus Serif"]);
  expect(await used("Libertinus Serif")).toEqual(["LibertinusSerif"]);

  // Another file under the same name.
  await setProjectFonts(c, [{ path: "f/a.otf", bytes: font(MONO) }], []);
  expect(await used("Libertinus Serif")).toEqual(["NotoSans"]);
  expect(await used("DejaVu Sans Mono")).toEqual(["DejaVuSansMono"]);

  await setProjectFonts(c, [], []);
  expect(fontList()).toEqual({ families: [], problems: [] });
  expect(await used("DejaVu Sans Mono")).toEqual(["NotoSans"]);
});

it("names the files that can't be used, and uses the others", async () => {
  // Its name can still be read, but not its letters.
  const cut = font(SERIF).slice(0, 100_000);
  const woff = new TextEncoder().encode("wOFF\0\x01\0\0 and so on");
  await setProjectFonts(
    c,
    [{ path: "cut.otf", bytes: cut }, { path: "web.woff", bytes: woff }, { path: "empty.ttf", bytes: new Uint8Array() }, { path: "m.ttf", bytes: font(MONO) }],
    ["big.ttc is over 10 MB, so it is left out."],
  );
  const unreadable = (path: string) => `${path} can't be read as a font. Typst takes TTF, OTF and TTC files.`;
  expect(fontList()).toEqual({
    families: ["DejaVu Sans Mono"],
    problems: ["big.ttc is over 10 MB, so it is left out.", unreadable("cut.otf"), unreadable("web.woff"), unreadable("empty.ttf")],
  });
  expect(await used("DejaVu Sans Mono")).toEqual(["DejaVuSansMono"]);
});
