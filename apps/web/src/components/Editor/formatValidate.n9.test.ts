import { EditorSelection, EditorState } from "@codemirror/state";
import type { SelectionRange } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { bold, setHeading, toggleList } from "./formatCommands";
import type { FormatFn } from "./formatCommands";
import { isRefusal } from "./formatResult";

/** ‹ › wrap a selection, ‸ is an empty cursor. */
function make(text: string): EditorState {
  let doc = "";
  let open = -1;
  const ranges: SelectionRange[] = [];
  for (const ch of text) {
    if (ch === "‹") open = doc.length;
    else if (ch === "›") ranges.push(EditorSelection.range(open, doc.length));
    else if (ch === "‸") ranges.push(EditorSelection.cursor(doc.length));
    else doc += ch;
  }
  return EditorState.create({ doc, selection: EditorSelection.create(ranges) });
}

const REFUSED = "REFUSED";
function docAfter(fn: FormatFn, text: string): string | null {
  const state = make(text);
  const spec = fn(state);
  if (spec === null) return null;
  if (isRefusal(spec)) return REFUSED;
  return state.update(spec).state.doc.toString();
}

const normal: FormatFn = (s) => setHeading(s, 0);
const h1: FormatFn = (s) => setHeading(s, 1);
const bulletOff: FormatFn = (s) => toggleList(s, "-");

describe("D-058(h): content of block functions is paragraphs (N-9, N-15)", () => {
  it("bold in a figure caption", () => {
    expect(docAfter(bold, "#figure([Box], caption: [A b‸ox])")).toBe("#figure([Box], caption: [A *box*])");
  });
  it("bold in an align paragraph", () => {
    expect(docAfter(bold, "#align(center)[Some te‸xt here.]")).toBe("#align(center)[Some *text* here.]");
  });
  it("bold in a block with two paragraphs", () => {
    expect(docAfter(bold, "#block[\nFirst pa‸ra.\n\nSecond.\n]")).toBe("#block[\nFirst *para*.\n\nSecond.\n]");
  });
  it("heading inside #block[…]", () => {
    expect(docAfter(h1, "#block[\nTi‸tle\n\nBody.\n]")).toBe("#block[\n= Title\n\nBody.\n]");
  });
  it("bullet off on a sole list item in a content block", () => {
    expect(docAfter(bulletOff, "#text(fill: red)[\n- on f‸oo\n]")).toBe("#text(fill: red)[\non foo\n]");
  });
  it("bullet off with two items still works", () => {
    expect(docAfter(bulletOff, "#text(fill: red)[\n- on f‸oo\n- bar\n]")).toBe("#text(fill: red)[\non foo\n- bar\n]");
  });
  it("normal text before a figure", () => {
    expect(docAfter(normal, "= Ti‸tle\n#figure([Box], caption: [A box])")).toBe("Title\n#figure([Box], caption: [A box])");
  });
  it("a word next to a figure is formatted without touching it", () => {
    expect(docAfter(bold, "Some wo‸rd\n#figure([Box], caption: [A box])")).toBe("Some *word*\n#figure([Box], caption: [A box])");
  });
  it("still refuses a selection across the figure boundary", () => {
    expect(docAfter(bold, "#figure([Box], caption: [A ‹box]) after› text")).toBe(REFUSED);
  });
  it("still refuses a selection from outside into the caption", () => {
    expect(docAfter(bold, "Before ‹text #figure([Box], caption: [A b›ox])")).toBe(REFUSED);
  });
  it("still refuses a line command on the line that opens the figure", () => {
    expect(docAfter(h1, "#fig‸ure([Box], caption: [A box])")).toBe(REFUSED);
  });
  it("still refuses a line command on a line with the block's bracket", () => {
    expect(docAfter(h1, "#block[‸Title\n\nBody.\n]")).toBe(REFUSED);
  });
});
