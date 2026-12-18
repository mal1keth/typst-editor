import { initOptions } from "@myriaddreamin/typst.ts";
import { describe, expect, it } from "vitest";
import { BUNDLED_FONT_FILES, BUNDLED_FONT_HASHED_URLS, TEXT_FONT_FILES, TEXT_FONT_URLS, bundledFontUrl } from "./textFonts";

// The web tsconfig has no Node types: load fs through a variable specifier.
async function readFile(url: URL): Promise<Uint8Array> {
  const fsName = "node:fs";
  const fs = (await import(/* @vite-ignore */ fsName)) as { readFileSync(f: URL): Uint8Array };
  return new Uint8Array(fs.readFileSync(url));
}

describe("text fonts", () => {
  it("matches typst.ts's own text asset list", () => {
    const expected = initOptions
      ._resolveAssets({ assets: ["text"] })
      .map((u: string) => u.slice(u.lastIndexOf("/") + 1));
    expect([...TEXT_FONT_FILES]).toEqual(expected);
  });

  it("has a distinct URL per font with the right extension", () => {
    expect(TEXT_FONT_URLS).toHaveLength(17);
    expect(new Set(TEXT_FONT_URLS).size).toBe(17);
    TEXT_FONT_FILES.forEach((name, i) => {
      expect(typeof TEXT_FONT_URLS[i]).toBe("string");
      expect(TEXT_FONT_URLS[i].endsWith(name.slice(name.lastIndexOf(".")))).toBe(true);
    });
  });

  it("vendors real font files", async () => {
    for (const name of TEXT_FONT_FILES) {
      const b = await readFile(new URL("../assets/typst-fonts/" + name, import.meta.url));
      const tag = String.fromCharCode(b[0], b[1], b[2], b[3]);
      expect(["\0\x01\0\0", "true", "OTTO"], name).toContain(tag);
    }
  });

  it("gives every bundled Noto Sans face an importable URL", () => {
    for (const name of BUNDLED_FONT_FILES) {
      expect(BUNDLED_FONT_HASHED_URLS[name], name).toMatch(/NotoSans-.*\.ttf/);
    }
  });

  it("keeps the public path in dev", () => {
    expect(import.meta.env.DEV).toBe(true);
    expect(bundledFontUrl("NotoSans-Bold.ttf")).toBe("/fonts/typst/NotoSans-Bold.ttf");
  });
});
