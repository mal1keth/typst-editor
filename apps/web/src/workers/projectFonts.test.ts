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

const set = (files: Record<string, Uint8Array>, problems: string[] = []) => setProjectFonts(c, new Map(Object.entries(files)), problems);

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
  await set({ "m.TTF": font(MONO), "f/a.otf": font(SERIF) });
  expect(fontList()).toEqual({ families: ["DejaVu Sans Mono", "Libertinus Serif"], problems: [] });
  expect(usedProjectFonts()).toEqual([]);
  expect(await used("Libertinus Serif")).toEqual(["LibertinusSerif"]);
  expect(usedProjectFonts()).toEqual(["f/a.otf"]);
  expect(await used("Noto Sans")).toEqual(["NotoSans"]);

  // Another file under the same name.
  await set({ "f/a.otf": font(MONO) });
  expect(await used("Libertinus Serif")).not.toContain("LibertinusSerif");
  expect(await used("DejaVu Sans Mono")).toEqual(["DejaVuSansMono"]);

  await set({});
  expect(fontList()).toEqual({ families: [], problems: [] });
  expect(await used("DejaVu Sans Mono")).toEqual(["NotoSans"]);
});

it("names the files that can't be used, and uses the others", async () => {
  // Its name can still be read, but not its letters.
  const cut = font(SERIF).slice(0, 100_000);
  const woff = new TextEncoder().encode("wOFF\0\x01\0\0 and so on");
  // A collection that says it has two billion fonts, which the compiler would go through one by one.
  const endless = new Uint8Array(4096);
  endless.set([...new TextEncoder().encode("ttcf"), 0, 1, 0, 0, 0x80, 0, 0, 2]);
  await set({ "cut.otf": cut, "endless.ttc": endless, "empty.ttf": new Uint8Array(), "m.ttf": font(MONO), "web.woff": woff }, ["big.ttc is over 10 MB, so it is left out."]);
  const unreadable = (path: string) => `${path} can't be read as a font. Typst takes TTF, OTF and TTC files.`;
  expect(fontList()).toEqual({
    families: ["DejaVu Sans Mono"],
    problems: ["big.ttc is over 10 MB, so it is left out.", unreadable("cut.otf"), unreadable("endless.ttc"), unreadable("empty.ttf"), unreadable("web.woff")],
  });
  expect(await used("DejaVu Sans Mono")).toEqual(["DejaVuSansMono"]);
});
