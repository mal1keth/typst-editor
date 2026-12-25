import { describe, expect, it } from "vitest";
import { BINARY_EXTS, isBinaryPath, isImagePath, isTypstImagePath, pastedImageName } from "./fileKinds";

describe("fileKinds", () => {
  it("recognises every binary extension", () => {
    for (const ext of BINARY_EXTS) expect(isBinaryPath(`dir/file${ext}`)).toBe(true);
    expect(BINARY_EXTS).toHaveLength(13);
  });
  it("is case-insensitive", () => {
    expect(isBinaryPath("a/B.PNG")).toBe(true);
    expect(isImagePath("x.JpEg")).toBe(true);
  });
  it("ignores dots in folders", () => {
    expect(isBinaryPath("a.png/x.typ")).toBe(false);
    expect(isBinaryPath("a.png/noext")).toBe(false);
    expect(isImagePath("a.png/x.typ")).toBe(false);
  });
  it("image paths are the six a browser shows; image() also takes PDFs", () => {
    for (const e of [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]) expect(isImagePath(`f${e}`)).toBe(true);
    for (const e of [".pdf", ".ttf", ".otf", ".woff", ".woff2", ".typ"]) expect(isImagePath(`f${e}`)).toBe(false);
    for (const e of [".PDF", ".webp"]) expect(isTypstImagePath(`f${e}`)).toBe(true);
    expect(isTypstImagePath("f.ttf")).toBe(false);
  });
  it("names pasted images", () => {
    const d = new Date(2026, 0, 5, 7, 8, 9);
    expect(pastedImageName(d, "image/png", 1)).toBe("pasted-20260105-070809.png");
    expect(pastedImageName(d, "image/jpeg", 2)).toBe("pasted-20260105-070809-2.jpg");
    expect(pastedImageName(d, "image/gif", 3)).toBe("pasted-20260105-070809-3.gif");
    expect(pastedImageName(d, "image/svg+xml", 1)).toBe("pasted-20260105-070809.svg");
    expect(pastedImageName(d, "image/webp", 1)).toBe("pasted-20260105-070809.webp");
    expect(pastedImageName(d, "image/bmp", 1)).toBeNull();
  });
});
