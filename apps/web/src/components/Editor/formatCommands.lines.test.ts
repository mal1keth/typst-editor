import { describe, expect, it } from "vitest";
import { REFUSED, docAfter, run } from "@/test/format";
import { setHeading, toggleList } from "./formatCommands";
import type { FormatFn } from "./formatCommands";

/**
 * D-058(b)(c): line commands keep the line its own block (a blank line on the
 * joining side), and a list on a heading prefixes the marker.
 */

const normal: FormatFn = (s) => setHeading(s, 0);
const h1: FormatFn = (s) => setHeading(s, 1);
const bullet: FormatFn = (s) => toggleList(s, "-");
const numbered: FormatFn = (s) => toggleList(s, "+");

describe("D-058(b): a line command inserts a blank line on the joining side", () => {
  it("Normal text on a heading followed by an inline call", () => {
    expect(docAfter(normal, "= Introduc‸tion\n#lorem(12)")).toBe("Introduction\n\n#lorem(12)");
  });

  it("Normal text on a heading after a paragraph", () => {
    expect(docAfter(normal, "#lorem(5)\n= Ti‸tle")).toBe("#lorem(5)\n\nTitle");
  });

  it("bullet off before a paragraph", () => {
    expect(docAfter(bullet, "- Fir‸st point\n#lorem(8)")).toBe("First point\n\n#lorem(8)");
  });

  it("numbered list off before a paragraph", () => {
    expect(docAfter(numbered, "+ Fir‸st point\n#lorem(8)")).toBe("First point\n\n#lorem(8)");
  });

  it("Normal text on a heading before a box holding a list", () => {
    expect(docAfter(normal, "= Ti‸tle\n#box[\n- a\n- b\n]")).toBe("Title\n\n#box[\n- a\n- b\n]");
  });

  it("no join: no extra blank line", () => {
    expect(docAfter(normal, "= Ti‸tle\n\nBody.")).toBe("Title\n\nBody.");
    expect(docAfter(bullet, "Intro.\n\n- Fir‸st\n\nMore.")).toBe("Intro.\n\nFirst\n\nMore.");
    expect(docAfter(normal, "= Ti‸tle\n= Next")).toBe("Title\n= Next");
  });

  it("joins on both sides get a blank line on each", () => {
    expect(docAfter(normal, "#lorem(3)\n= Ti‸tle\n#lorem(3)")).toBe("#lorem(3)\n\nTitle\n\n#lorem(3)");
    expect(docAfter(bullet, "Intro.\n- Fir‸st\nMore.")).toBe("Intro.\n\nFirst\n\nMore.");
  });

  it("keeps the cursor on the converted line", () => {
    expect(run(normal, "= Introduc‸tion\n#lorem(12)")).toBe("Introduc‸tion\n\n#lorem(12)");
    expect(run(normal, "= Title‸\n#lorem(3)")).toBe("Title‸\n\n#lorem(3)");
    expect(run(normal, "#lorem(3)\n= Ti‸tle\n#lorem(3)")).toBe("#lorem(3)\n\nTi‸tle\n\n#lorem(3)");
    expect(run(bullet, "Intro.\n- ‸First\nMore.")).toBe("Intro.\n\n‸First\n\nMore.");
  });

  it("multi-line Normal text: blank lines only at the outer sides", () => {
    expect(run(normal, "#lorem(3)\n= ‹A\n= B›\n#lorem(3)")).toBe("#lorem(3)\n\n‹A\nB›\n\n#lorem(3)");
  });

  it("multi-line bullet off before a paragraph", () => {
    expect(docAfter(bullet, "‹- a\n- b›\nMore.")).toBe("a\nb\n\nMore.");
  });

  it("multi-line numbered list off between paragraphs", () => {
    expect(docAfter(numbered, "Intro.\n‹+ a\n+ b›\nMore.")).toBe("Intro.\n\na\nb\n\nMore.");
  });

  it("several cursors in separate groups", () => {
    expect(run(normal, "= A‸\n#lorem(3)\n= B‸")).toBe("A‸\n\n#lorem(3)\n\nB‸");
  });

  it("an indented list item off inside a parent item keeps the parent's text apart", () => {
    const out = docAfter(bullet, "- Parent\n  - Chi‸ld\n  more");
    expect(out).not.toBe(REFUSED);
    expect(out).toContain("Child");
  });
});

describe("D-058(c): a list on a heading prefixes the marker", () => {
  it("bullet on a heading", () => {
    expect(docAfter(bullet, "= Ti‸tle\nBody text.")).toBe("- = Title\nBody text.");
  });

  it("number on a heading", () => {
    expect(docAfter(numbered, "== Ti‸tle")).toBe("+ == Title");
  });

  it("bullet off on a list item holding a heading", () => {
    expect(docAfter(bullet, "- = Ti‸tle\nBody text.")).toBe("= Title\nBody text.");
  });

  it("bullet on a heading and a paragraph line", () => {
    expect(docAfter(bullet, "‹= A\nB›")).toBe("- = A\n- B");
  });

  it("bullet on a term line", () => {
    expect(docAfter(bullet, "/ Te‸rm: desc")).toBe("- / Term: desc");
  });
});

describe("refusals that stay", () => {
  it("heading on a list item", () => {
    expect(docAfter(h1, "- ite‸m")).toBe(REFUSED);
  });

  it("Normal text on a heading with a label", () => {
    expect(docAfter(normal, "= Ti‸tle <intro>\n\nSee @intro.")).toBe(REFUSED);
  });

  it("a code statement line", () => {
    expect(docAfter(bullet, "#set text(si‸ze: 12pt)")).toBe(REFUSED);
  });
});

describe("D-058: a list on a line holding a whole block", () => {
  it("bullet on a display equation or figure line", () => {
    expect(docAfter(bullet, "A\n\n$ x + ‸y $")).toBe("A\n\n- $ x + y $");
    expect(docAfter(bullet, "#figure[Bo‸dy]")).toBe("- #figure[Body]");
    expect(docAfter(bullet, "- $ x + ‸y $")).toBe("$ x + y $");
  });

  it("a multi-line raw block or equation stays refused", () => {
    expect(docAfter(bullet, "```\nco‸de\n```")).toBe(REFUSED);
    expect(docAfter(bullet, "$ x\n+ ‸y $")).toBe(REFUSED);
  });
});
