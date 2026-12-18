import { afterEach, describe, expect, it, vi } from "vitest";
import { sha1, textHash } from "./textHash";

const b64url = (b: Uint8Array) =>
  btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
// Values from node: createHash("sha1").update(text, "utf8").digest("base64url").
const NODE_SHA1: Record<string, string> = {
  unicode: "smH-rLs3E_sPbDkgUvG5XjX3uNs",
  "100 KB": "WySH3jzAgBBMfgH_GhMUFGR1Gao",
};

describe("textHash (D-320)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("matches the server's known values", async () => {
    expect(await textHash("")).toBe("2jmj7l5rSw0yVb_vlWAYkK_YBwk");
    expect(await textHash("abc")).toBe("qZk-NkcGgWq6PiVxeFDCbJzQ2J0");
  });

  for (const [name, text] of [
    ["unicode", "é😀\na"],
    ["100 KB", "line of text é\n".repeat(7000).slice(0, 100_000)],
  ] as const) {
    it(`fallback and subtle agree with node for ${name}`, async () => {
      const bytes = new TextEncoder().encode(text);
      expect(b64url(sha1(bytes))).toBe(NODE_SHA1[name]);
      expect(await textHash(text)).toBe(NODE_SHA1[name]);
      vi.stubGlobal("crypto", {});
      expect(await textHash(text)).toBe(NODE_SHA1[name]);
    });
  }
});
