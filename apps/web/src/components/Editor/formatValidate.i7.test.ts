import { EditorSelection, EditorState } from "@codemirror/state";
import type { SelectionRange } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { bold, setHeading, toggleList } from "./formatCommands";
import type { FormatFn } from "./formatCommands";
import { isRefusal } from "./formatResult";

/** ‹ › wrap a selection, ‸ is an empty cursor (as in formatCommands.test.ts). */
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
  return EditorState.create({
    doc,
    selection: EditorSelection.create(ranges),
    extensions: [EditorState.allowMultipleSelections.of(true)],
  });
}

const REFUSED = "REFUSED";

/** Applies fn and returns the document text, null or REFUSED. */
function docAfter(fn: FormatFn, text: string): string | null {
  const state = make(text);
  const spec = fn(state);
  if (spec === null) return null;
  if (isRefusal(spec)) return REFUSED;
  return state.update(spec).state.doc.toString();
}

const normal: FormatFn = (s) => setHeading(s, 0);
const bulletOff: FormatFn = (s) => toggleList(s, "-");

describe("D-057: unknown calls are inline; box and footnote content is its own scope (I-7)", () => {
  // [command, refused document, safe document, the safe document's result]
  const scenarios: Array<[string, FormatFn, string, string, string]> = [
    ["#lorem after a heading", normal, "= Introduc‸tion\n#lorem(12)", "= Introduc‸tion\n\n#lorem(12)", "Introduction\n\n#lorem(12)"],
    [
      "#footnote after a heading",
      normal,
      "= In‸tro\n#footnote[A note.] More text follows.",
      "= In‸tro\n\n#footnote[A note.] More text follows.",
      "Intro\n\n#footnote[A note.] More text follows.",
    ],
    [
      "a user function after a heading",
      normal,
      "#let tag(x) = [(#x)]\n\n= Introduc‸tion\n#tag[draft] More text follows.",
      "#let tag(x) = [(#x)]\n\n= Introduc‸tion\n\n#tag[draft] More text follows.",
      "#let tag(x) = [(#x)]\n\nIntroduction\n\n#tag[draft] More text follows.",
    ],
    [
      "a method chain after a heading",
      normal,
      "= Introduc‸tion\n#datetime(year: 2024, month: 1, day: 1).display() is the date.",
      "= Introduc‸tion\n\n#datetime(year: 2024, month: 1, day: 1).display() is the date.",
      "Introduction\n\n#datetime(year: 2024, month: 1, day: 1).display() is the date.",
    ],
    ["#lorem after a list item", bulletOff, "- Fir‸st point\n#lorem(8)", "- Fir‸st point\n\n#lorem(8)", "First point\n\n#lorem(8)"],
    ["#lorem before a heading", normal, "#lorem(5)\n= Ti‸tle", "#lorem(5)\n\n= Ti‸tle", "#lorem(5)\n\nTitle"],
    [
      "#box holding a list after a heading",
      normal,
      "= Ti‸tle\n#box[\n- a\n- b\n]",
      "= Ti‸tle\n\n#box[\n- a\n- b\n]",
      "Title\n\n#box[\n- a\n- b\n]",
    ],
    [
      "#box holding a shape after a heading",
      normal,
      "= Company na‸me\n#box[#rect(width: 2cm, height: 8pt)]",
      "= Company na‸me\n\n#box[#rect(width: 2cm, height: 8pt)]",
      "Company name\n\n#box[#rect(width: 2cm, height: 8pt)]",
    ],
    ["#box holding a list after a list item", bulletOff, "- la‸st item\n#box[\n- a\n]", "- la‸st item\n\n#box[\n- a\n]", "last item\n\n#box[\n- a\n]"],
  ];

  for (const [name, fn, refused, safe, result] of scenarios) {
    // D-058(b): the join is no longer refused; the command inserts the blank line itself.
    it(`${name}: a join gets a blank line, as the safe document has`, () => {
      expect(docAfter(fn, refused)).toBe(result);
      expect(docAfter(fn, safe)).toBe(result);
    });
  }

  it("a block call still closes the paragraph: Normal text before #figure is accepted", () => {
    expect(docAfter(normal, "= Ti‸tle\n#figure[x]")).toBe("Title\n#figure[x]");
    expect(docAfter(normal, "= Ti‸tle\n#raw(block: true, \"x\")")).toBe('Title\n#raw(block: true, "x")');
  });

  it("raw, math.equation and quote without block: true are inline", () => {
    // D-058(b): the join gets a blank line rather than a refusal.
    expect(docAfter(normal, '= Ti‸tle\n#raw("x") more')).toBe('Title\n\n#raw("x") more');
    expect(docAfter(normal, "= Ti‸tle\n#math.equation[x] more")).toBe("Title\n\n#math.equation[x] more");
    expect(docAfter(normal, "= Ti‸tle\n#quote[x] more")).toBe("Title\n\n#quote[x] more");
    expect(docAfter(normal, "= Ti‸tle\n#quote(block: true)[x]")).toBe("Title\n#quote(block: true)[x]");
  });

  it("inline edits next to inline calls still work", () => {
    expect(docAfter(bold, "Some ‹words› #lorem(3) and more.")).toBe("Some *words* #lorem(3) and more.");
    expect(docAfter(bold, "A ‹word›#footnote[A note.] more.")).toBe("A *word*#footnote[A note.] more.");
    expect(docAfter(bold, "Before ‹it› #box[\n- a\n- b\n] after.")).toBe("Before *it* #box[\n- a\n- b\n] after.");
    expect(docAfter(bold, "#box[\n- ‹a›\n- b\n] after.")).toBe("#box[\n- *a*\n- b\n] after.");
  });
});
