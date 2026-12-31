import { expect, it, vi } from "vitest";
import { readBytes } from "@/test/node";
import { compilePdf, compiler, pdfFonts } from "@/test/compiler";
import { missingFont } from "./appFonts";
import { resetFonts, setProjectFonts } from "./projectFonts";
import { BUNDLED_FONT_FILES, TEXT_FONT_FILES } from "./textFonts";

const read = (name: string) =>
  readBytes(new URL((name.startsWith("Noto") ? "../../public/fonts/typst/" : "../assets/typst-fonts/") + name, import.meta.url));

it("knows beforehand what is in the fonts (after a change of a font file, `vitest -u` writes it anew)", async () => {
  await compiler();
  const { get_font_info } = await import("@typst-editor/typst-ts-web-compiler");
  const infos = [...TEXT_FONT_FILES, ...BUNDLED_FONT_FILES].map((name) => `${JSON.stringify(name)}: ${JSON.stringify(get_font_info(read(name)))}`);
  await expect(`{\n${infos.join(",\n")}\n}\n`).toMatchFileSnapshot("../assets/typst-fonts/infos.json");
});

it("loads a font when a document uses it, and again after it could not be loaded", async () => {
  const asked: string[] = [];
  let offline = false;
  vi.stubGlobal("self", { location: { origin: "http://localhost" } });
  vi.stubGlobal("XMLHttpRequest", class {
    status = 200;
    response?: ArrayBuffer;
    name = "";
    open = (_: string, url: URL) => void (this.name = url.pathname.split("/").pop()!);
    send() {
      asked.push(this.name);
      if (offline) throw new Error("NetworkError");
      this.response = read(this.name).buffer as ArrayBuffer;
    }
  });
  const c = await compiler();
  await setProjectFonts(c, new Map(), []);
  expect(pdfFonts(await compilePdf(c, "word"))).toEqual(["LibertinusSerif"]);
  expect(asked.splice(0)).toEqual(["LibertinusSerif-Regular.otf"]);
  expect(missingFont()).toBe("");

  offline = true;
  await compilePdf(c, "`word`");
  expect(missingFont()).toBe("DejaVuSansMono.ttf");
  expect(asked.splice(0)).toEqual(["DejaVuSansMono.ttf"]);
  offline = false;
  await resetFonts(c);
  expect(pdfFonts(await compilePdf(c, "`word`"))).toEqual(["DejaVuSansMono"]);
  expect(missingFont()).toBe("");
  expect(asked).toEqual(["DejaVuSansMono.ttf"]);
  vi.unstubAllGlobals();
});
