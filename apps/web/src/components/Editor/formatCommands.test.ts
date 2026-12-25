import { isolateHistory } from "@codemirror/commands";
import { EditorSelection, EditorState } from "@codemirror/state";
import type { SelectionRange, TransactionSpec } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import {
  TYPST_COLOURS,
  bold,
  highlight,
  insertReference,
  italic,
  math,
  setFont,
  setHeading,
  setTextColour,
  smallCaps,
  strike,
  subscript,
  superscript,
  toggleList,
  toggleMarkup,
  toggleRaw,
  underline,
} from "./formatCommands";
import type { FormatFn } from "./formatCommands";
import { findLabels } from "@/lib/references";
import { isRefusal } from "./formatResult";
import type { FormatResult } from "./formatResult";
import { validateEdit } from "./formatValidate";
import { collectErrors, parseTypst } from "./typstSyntax";

/**
 * Notation: ‹ › wrap a selection range, ‸ is an empty cursor. Several ranges
 * are allowed.
 */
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

function render(state: EditorState): string {
  const marks: Array<[number, string]> = [];
  for (const r of state.selection.ranges) {
    if (r.empty) marks.push([r.from, "‸"]);
    else {
      marks.push([r.from, "‹"]);
      marks.push([r.to, "›"]);
    }
  }
  marks.sort((a, b) => a[0] - b[0]);
  const doc = state.doc.toString();
  let out = "";
  let last = 0;
  for (const [pos, ch] of marks) {
    out += doc.slice(last, pos) + ch;
    last = pos;
  }
  return out + doc.slice(last);
}

/** What run() and docAfter() return for a refusal (D-039). */
const REFUSED = "REFUSED";

/** The spec of a result that must be a spec. */
function specOf(r: FormatResult): TransactionSpec {
  if (r === null || isRefusal(r)) throw new Error(`expected a spec, got ${JSON.stringify(r)}`);
  return r;
}

/** Applies fn; returns the result in marker notation, null, or REFUSED. */
function run(fn: FormatFn, text: string): string | null {
  const spec = fn(make(text));
  if (spec === null) return null;
  if (isRefusal(spec)) return REFUSED;
  return render(make(text).update(spec).state);
}

/** Applies fn and returns only the document text (markers stripped), null or REFUSED. */
function docAfter(fn: FormatFn, text: string): string | null {
  const state = make(text);
  const spec = fn(state);
  if (spec === null) return null;
  if (isRefusal(spec)) return REFUSED;
  return state.update(spec).state.doc.toString();
}

describe("toggleMarkup via bold and italic", () => {
  it("wraps a selection", () => {
    expect(run(bold, "a ‹bc› d")).toBe("a *‹bc›* d");
  });

  it("unwraps when the markers are outside the selection (1a)", () => {
    expect(run(bold, "a *‹bc›* d")).toBe("a ‹bc› d");
  });

  it("unwraps when the markers are inside the selection (1b)", () => {
    expect(run(bold, "a ‹*bc*› d")).toBe("a ‹bc› d");
  });

  it("wraps the word around a cursor inside a word, keeping the cursor in place", () => {
    expect(run(bold, "a b‸c d")).toBe("a *b‸c* d");
  });

  it("unwraps a cursor inside an already bold word", () => {
    expect(run(bold, "a *b‸c* d")).toBe("a b‸c d");
  });

  it("inserts an empty #strong[] with the cursor inside when outside a word (D-047(b))", () => {
    expect(run(bold, "a ‸ d")).toBe("a #strong[‸] d");
    expect(run(italic, "a ‸ d")).toBe("a #emph[‸] d");
  });

  it("handles a non-ASCII word", () => {
    expect(run(bold, "na‸ïve")).toBe("*na‸ïve*");
  });

  it("wraps the word for a cursor at the word end", () => {
    expect(run(bold, "a word‸ b")).toBe("a *word‸* b");
  });

  it("wraps the word for a cursor at the word start", () => {
    expect(run(bold, "a ‸word b")).toBe("a *‸word* b");
  });

  it("treats digits as word characters", () => {
    expect(run(bold, "a 12‸3 b")).toBe("a *12‸3* b");
  });

  it("treats an underscore between word characters as part of the word (D-033(a))", () => {
    expect(run(bold, "foo_b‸ar")).toBe("*foo_b‸ar*");
  });

  it("refuses a lone marker (no valid wrap exists)", () => {
    expect(run(bold, "‹*›")).toBe(REFUSED);
  });

  it("wraps with underscores for italic", () => {
    expect(run(italic, "a ‹bc› d")).toBe("a _‹bc›_ d");
  });

  it("wraps two ranges at once", () => {
    expect(run(bold, "‹a› ‹b›")).toBe("*‹a›* *‹b›*");
  });

  it("wraps math with dollar signs", () => {
    expect(run(math, "a ‹x› b")).toBe("a $‹x›$ b");
  });
});

describe("toggleFunction wrappers", () => {
  it("underline wraps", () => {
    expect(run(underline, "a ‹bc› d")).toBe("a #underline[‹bc›] d");
  });

  it("underline unwraps outside", () => {
    expect(run(underline, "a #underline[‹bc›] d")).toBe("a ‹bc› d");
  });

  it("underline unwraps inside", () => {
    expect(run(underline, "a ‹#underline[bc]› d")).toBe("a ‹bc› d");
  });

  it("strike wraps", () => {
    expect(run(strike, "a ‹bc› d")).toBe("a #strike[‹bc›] d");
  });

  it("highlight wraps", () => {
    expect(run(highlight, "a ‹bc› d")).toBe("a #highlight[‹bc›] d");
  });

  it("superscript wraps with #super", () => {
    expect(run(superscript, "a ‹bc› d")).toBe("a #super[‹bc›] d");
  });

  it("subscript wraps with #sub", () => {
    expect(run(subscript, "a ‹bc› d")).toBe("a #sub[‹bc›] d");
  });

  it("smallCaps wraps with #smallcaps", () => {
    expect(run(smallCaps, "a ‹bc› d")).toBe("a #smallcaps[‹bc›] d");
  });

  it("wraps the word around a cursor inside a word", () => {
    expect(run(underline, "a b‸c d")).toBe("a #underline[b‸c] d");
  });
});

describe("setFont", () => {
  const noto: FormatFn = (s) => setFont(s, "Noto Sans");
  const rule = '#set text(font: "Noto Sans")\n';

  it("wraps a selection, or changes the font it has", () => {
    expect(run(noto, "a ‹bc› d")).toBe('a #text(font: "Noto Sans")[‹bc›] d');
    expect(run(noto, 'a #text(font: "A")[‹bc›] d')).toBe('a #text(font: "Noto Sans")[‹bc›] d');
  });

  it("without a selection adds a rule before the paragraph", () => {
    expect(run(noto, "= T\none\ntw‸o")).toBe(`= T\n${rule}one\ntw‸o`);
    expect(run(noto, "‸")).toBe(`${rule}‸`);
    expect(run(noto, "#table([a‸b])")).toBe(`${rule}#table([a‸b])`);
  });

  it("changes the rule that already sets the font there, and no other", () => {
    expect(run(noto, '#set text(size: 9pt, font: ("A", "B"))\nx‸')).toBe('#set text(size: 9pt, font: "Noto Sans")\nx‸');
    expect(run(noto, `${rule}x‸`)).toBeNull();
    for (const other of ['#show heading: set text(font: "A")\n\n', '#[#set text(font: "A")\ny]\n\n', "#set text(size: 9pt)\n\n"]) {
      expect(run(noto, `${other}x‸`)).toBe(`${other}${rule}x‸`);
    }
    expect(run(noto, 'x‸\n\n#set text(font: "A")')).toBe(`${rule}x‸\n\n#set text(font: "A")`);
  });

  it("goes before the element or the code that the cursor is in", () => {
    for (const doc of ["#let a = {\n  ‸1\n}", "#table(\n  columns: 2,\n  [a‸b],\n)", "#figure([a])\n<fig>‸\n\n@fig", "- a\n  - b‸", "one\ntwo // c‸"]) {
      expect(run(noto, doc)).toBe(rule + doc);
    }
    expect(run(noto, '#set text(font: "A‸")\nx')).toBe('#set text(font: "Noto Sans"‸)\nx');
  });
});

describe("setTextColour", () => {
  it("lists the colours in order", () => {
    expect([...TYPST_COLOURS]).toEqual(["red", "orange", "green", "blue", "purple", "gray"]);
  });

  it("wraps a selection", () => {
    expect(run((s) => setTextColour(s, "red"), "a ‹bc› d")).toBe("a #text(fill: red)[‹bc›] d");
  });

  it("replaces the colour inside an existing wrapper", () => {
    expect(run((s) => setTextColour(s, "blue"), "a #text(fill: red)[‹bc›] d")).toBe(
      "a #text(fill: blue)[‹bc›] d",
    );
  });

  it("replaces the colour with a longer name and shifts the range", () => {
    expect(run((s) => setTextColour(s, "orange"), "#text(fill: red)[‹bc›]")).toBe(
      "#text(fill: orange)[‹bc›]",
    );
  });

  it("never unwraps: nests a new wrapper around a selected wrapper", () => {
    expect(run((s) => setTextColour(s, "blue"), "‹#text(fill: blue)[bc]›")).toBe(
      "#text(fill: blue)[‹#text(fill: blue)[bc]›]",
    );
  });

  it("wraps the word around a cursor inside a word", () => {
    expect(run((s) => setTextColour(s, "red"), "a b‸c d")).toBe("a #text(fill: red)[b‸c] d");
  });

  it("returns null when the colour is already set", () => {
    expect(run((s) => setTextColour(s, "blue"), "#text(fill: blue)[‹bc›]")).toBeNull();
  });

  it("inserts a wrapper with the cursor inside when outside a word", () => {
    expect(run((s) => setTextColour(s, "green"), "a ‸ d")).toBe("a #text(fill: green)[‸] d");
  });

  it("swaps the colour for a cursor inside a word of a wrapper (D-027)", () => {
    expect(run((s) => setTextColour(s, "blue"), "#text(fill: red)[he‸llo]")).toBe(
      "#text(fill: blue)[he‸llo]",
    );
  });

  it("returns null for a cursor inside a word of a wrapper with that colour (D-027)", () => {
    expect(run((s) => setTextColour(s, "red"), "#text(fill: red)[he‸llo]")).toBeNull();
  });

  it("still wraps the word when no colour wrapper surrounds it", () => {
    expect(run((s) => setTextColour(s, "blue"), "x he‸llo")).toBe(
      "x #text(fill: blue)[he‸llo]",
    );
  });
});

describe("selection direction (D-026)", () => {
  /** Builds a backward selection (anchor > head) over the ‹ › range. */
  function makeBackward(text: string): EditorState {
    const fwd = make(text);
    const r = fwd.selection.main;
    return EditorState.create({
      doc: fwd.doc,
      selection: EditorSelection.single(r.to, r.from),
    });
  }

  function after(fn: FormatFn, text: string): SelectionRange | null {
    const state = makeBackward(text);
    const spec = fn(state);
    if (spec === null) return null;
    return state.update(specOf(spec)).state.selection.main;
  }

  it("keeps a backward range backward for setHeading(1)", () => {
    const fwd = after((s) => setHeading(s, 1), "‹a\nb›");
    expect(fwd).not.toBeNull();
    expect(fwd!.anchor).toBeGreaterThan(fwd!.head);
  });

  it("keeps a backward range backward for toggleList", () => {
    const r = after((s) => toggleList(s, "-"), "‹a\nb›");
    expect(r).not.toBeNull();
    expect(r!.anchor).toBeGreaterThan(r!.head);
  });

  it("keeps a backward range backward for toggleRaw", () => {
    const r = after(toggleRaw, "‹a\nb›");
    expect(r).not.toBeNull();
    expect(r!.anchor).toBeGreaterThan(r!.head);
  });
});

describe("setHeading", () => {
  const h = (level: 0 | 1 | 2 | 3): FormatFn => (s) => setHeading(s, level);

  it("adds a level 1 heading to a plain line", () => {
    expect(run(h(1), "he‸llo")).toBe("= he‸llo");
  });

  it("changes level 1 to level 2", () => {
    expect(run(h(2), "= he‸llo")).toBe("== he‸llo");
  });

  it("level 0 removes the heading", () => {
    expect(run(h(0), "== he‸llo")).toBe("he‸llo");
  });

  it("keeps the indentation", () => {
    expect(run(h(2), "  = he‸llo")).toBe("  == he‸llo");
  });

  it("skips blank lines when several lines are touched", () => {
    expect(run(h(1), "x‹a\n\nb›")).toBe("= x‹a\n\n= b›");
  });

  it("gives a single blank line the prefix", () => {
    expect(docAfter(h(1), "a\n‸\nb")).toBe("a\n= \nb");
  });

  it("returns null when the line is already at that level", () => {
    expect(run(h(1), "= he‸llo")).toBeNull();
  });

  it("touches a line once when two ranges are on it", () => {
    expect(run(h(1), "a‸b‸c")).toBe("= a‸b‸c");
  });

  it("maps two ranges on two lines", () => {
    expect(run(h(1), "a‸b\nc‸d")).toBe("= a‸b\n= c‸d");
  });

  it("does not treat =x as a heading", () => {
    expect(docAfter(h(1), "=x‸")).toBe("= =x");
  });

  it("treats a bare == line as a heading; only the = run changes (D-048(b))", () => {
    expect(docAfter(h(1), "==‸")).toBe("=");
  });

  it("puts the cursor after the prefix (D-026)", () => {
    expect(run(h(1), "‸abc")).toBe("= ‸abc");
  });

  it("excludes the next line when the selection ends at its column 0", () => {
    expect(run(h(2), "x‹a\nb\n›c")).toBe("== x‹a\n== b\n›c");
  });
});

describe("toggleList", () => {
  const dash: FormatFn = (s) => toggleList(s, "-");
  const plus: FormatFn = (s) => toggleList(s, "+");

  it("adds markers to two lines", () => {
    expect(run(dash, "x‹a\nb›")).toBe("- x‹a\n- b›");
  });

  it("removes markers when every line has one", () => {
    expect(run(dash, "- x‹a\n- b›")).toBe("x‹a\nb›");
  });

  it("converts + and numbered markers to the dash", () => {
    expect(run(dash, "+ x‹a\n1. b›")).toBe("- x‹a\n- b›");
  });

  it("adds the marker to the lines that lack it when the lines are mixed", () => {
    expect(run(dash, "- x‹a\nb›")).toBe("- x‹a\n- b›");
  });

  it("uses + for a numbered list", () => {
    expect(run(plus, "x‹a\nb›")).toBe("+ x‹a\n+ b›");
  });

  it("skips blank lines", () => {
    expect(run(dash, "x‹a\n\nb›")).toBe("- x‹a\n\n- b›");
  });

  it("inserts a marker on a blank line, cursor after it", () => {
    expect(run(dash, "a\n‸\nb")).toBe("a\n- ‸\nb");
  });

  it("touches a line once when two ranges are on it", () => {
    expect(run(dash, "a‸b‸c")).toBe("- a‸b‸c");
  });

  it("maps two ranges on two lines", () => {
    expect(run(dash, "a‸b\nc‸d")).toBe("- a‸b\n- c‸d");
  });

  it("removal deletes the marker and exactly one following space", () => {
    expect(docAfter(dash, "-  a‸")).toBe(" a");
  });

  it("removal keeps the indentation", () => {
    expect(docAfter(dash, "  - a‸")).toBe("  a");
  });

  it("insertion keeps the indentation", () => {
    expect(docAfter(dash, "  a‸")).toBe("  - a");
  });

  it("puts the cursor after the marker (D-026)", () => {
    expect(run(dash, "‸abc")).toBe("- ‸abc");
  });

  it("excludes the next line when the selection ends at its column 0", () => {
    expect(run(dash, "x‹a\nb\n›c")).toBe("- x‹a\n- b\n›c");
  });
});

describe("toggleRaw", () => {
  it("wraps a single-line selection in backticks", () => {
    expect(run(toggleRaw, "a ‹bc› d")).toBe("a `‹bc›` d");
  });

  it("fences a multi-line selection", () => {
    expect(run(toggleRaw, "x‹a\nb›")).toBe("```\nx‹a\nb›\n```");
  });

  it("unfences a fenced selection", () => {
    expect(run(toggleRaw, "```\nx‹a\nb›\n```")).toBe("x‹a\nb›");
  });

  it("unfences a fence with a language tag", () => {
    expect(docAfter(toggleRaw, "```typ\nx‹a\nb›\n```")).toBe("xa\nb");
  });

  it("fences a range that spans whole lines (D-026)", () => {
    expect(run(toggleRaw, "‹a\nb›")).toBe("```\n‹a\nb›\n```");
  });

  it("refuses when only the opening fence line is present (the lines are in an unclosed raw)", () => {
    expect(run(toggleRaw, "```\nx‹a\nb›")).toBe(REFUSED);
  });

  it("fences again when only the closing fence line is present", () => {
    expect(run(toggleRaw, "x‹a\nb›\n```")).toBe("```\nx‹a\nb›\n```\n```");
  });
});

describe("insertReference", () => {
  const ref = (label: string | null): FormatFn => (s) => insertReference(s, label);

  it("replaces the selection with @label", () => {
    expect(run(ref("fig"), "a ‹bc› d")).toBe("a @fig‸ d");
  });

  it("inserts a bare @ when the label is null", () => {
    expect(run(ref(null), "a ‹bc› d")).toBe("a @‸ d");
  });

  it("prefixes a space after a word character", () => {
    expect(run(ref("fig"), "ab‸")).toBe("ab @fig‸");
  });

  it("prefixes a space when replacing a selection that follows a word character", () => {
    expect(run(ref("fig"), "ab‹cd›")).toBe("ab @fig‸");
  });

  describe("positions where a reference would not render", () => {
    const cases: [string, string][] = [
      ["cursor inside inline maths", "$x^‸$"],
      ["cursor in inline maths text", "$a + ‸b$"],
      ["selection inside display maths", "$ ‹a + b› $"],
      ["selection straddling the maths edge", "see ‹this $x› y$"],
      ["cursor inside raw", "`co‸de`"],
      ["cursor inside a raw block", "```\nco‸de\n```"],
      ["cursor inside a label", "a <la‸bel>"],
      ["cursor inside a code expression", "#let x = 1\n#(x +‸ 1)"],
      ["cursor inside a URL", "see https://exa‸mple.com"],
      ["cursor inside a line comment", "a // no‸te"],
      ["cursor inside a link string", '#link("https://a‸.b")[text]'],
    ];
    for (const [name, input] of cases) {
      it("refuses: " + name, () => {
        expect(run(ref("fig1"), input)).toBe(REFUSED);
      });
    }

    it("still inserts just after the closing dollar", () => {
      expect(run(ref("fig1"), "$x$‸")).toBe("$x$@fig1‸");
      expect(run(ref("fig1"), "$x$ ‸")).toBe("$x$ @fig1‸");
    });

    it("still inserts just before the opening dollar", () => {
      expect(run(ref("fig1"), "a ‸$x$")).toBe("a @fig1‸$x$");
    });

    it("replacing a whole equation is allowed", () => {
      expect(run(ref("fig1"), "see ‹$x$› now")).toBe("see @fig1‸ now");
    });

    it("still inserts in text beside maths", () => {
      expect(run(ref("fig1"), "$x$ and ‸ more")).toBe("$x$ and @fig1‸ more");
    });
  });
});

describe("findLabels", () => {
  it("returns labels in first-seen order, unique", () => {
    expect(findLabels("<a> <b> <a> <c>")).toEqual(["a", "b", "c"]);
  });

  it("does not treat <> or < a> as labels", () => {
    expect(findLabels("<> < a>")).toEqual([]);
  });

  it("accepts dashes, dots, colons and a leading underscore or digit", () => {
    expect(findLabels("<a-b.c:d> <_x> <1y>")).toEqual(["a-b.c:d", "_x", "1y"]);
  });

  it("rejects a label starting with a dash", () => {
    expect(findLabels("<-x>")).toEqual([]);
  });
});

describe("transaction metadata (D-002)", () => {
  it("carries the format user event, full history isolation and scrollIntoView", () => {
    const state = make("a ‹bc› d");
    const spec = bold(state);
    expect(spec).not.toBeNull();
    const tr = state.update(specOf(spec));
    expect(tr.isUserEvent("input.format")).toBe(true);
    expect(tr.annotation(isolateHistory)).toBe("full");
    expect(tr.scrollIntoView).toBe(true);
  });
});

describe("D-030 robustness", () => {
  function back(text: string, anchor: number, head: number): EditorState {
    return EditorState.create({ doc: text, selection: EditorSelection.single(anchor, head) });
  }

  it("(a) bold with the caret inside a Devanagari word wraps the whole word", () => {
    expect(run(bold, "कि‸ताब")).toBe("*कि‸ताब*");
  });

  it("(a) a decomposed accent stays one word", () => {
    expect(run(bold, "café‸")).toBe("*café‸*");
  });

  it("(a) an apostrophe between letters belongs to the word", () => {
    expect(run(bold, "don‸'t")).toBe("*don‸'t*");
  });

  it("(a) findLabels finds a Devanagari label", () => {
    expect(findLabels("= परिचय <परिचय>")).toEqual(["परिचय"]);
  });

  it("(b) bold on a selection with inner markers merges them into one wrapper (D-058(e))", () => {
    expect(run(bold, "‹*Note:* see the *appendix*›")).toBe("*‹Note: see the appendix›*");
  });

  it("(b) strike on a selection of a strike call and a link merges into one strike (D-058(e))", () => {
    expect(docAfter(strike, '‹#strike[old] price #link("x")[here]›')).toBe(
      '#strike[old price #link("x")[here]]',
    );
  });

  it("(b) italic on 'var' inside my_var_name is refused (D-033)", () => {
    expect(run(italic, "my_‹var›_name")).toBe(REFUSED);
  });

  it("(b) math on '$a$ and $b$' is refused (D-033)", () => {
    expect(run(math, "‹$a$ and $b$›")).toBe(REFUSED);
  });

  it("(c) an empty bold pair toggles off", () => {
    expect(run(bold, "a *‸*")).toBe("a ‸");
  });

  it("(c) an empty function pair toggles off", () => {
    expect(run(underline, "#underline[‸]")).toBe("‸");
  });

  it("(d) a backward selection stays backward after bold, underline and setTextColour", () => {
    for (const fn of [bold, underline, (s: EditorState) => setTextColour(s, "red")]) {
      const state = back("abc def", 6, 4);
      const next = state.update(specOf(fn(state))).state;
      const r = next.selection.main;
      expect(r.anchor).toBeGreaterThan(r.head);
      expect(next.sliceDoc(r.from, r.to)).toBe("de");
    }
  });

  it("(e) insertReference inside a word spaces both sides", () => {
    expect(run((s) => insertReference(s, "intro"), "hel‸lo")).toBe("hel @intro‸ lo");
  });

  it("(f) findLabels ignores labels in raw blocks, spans and comments", () => {
    const text = "```\n<div>\n```\n`<b>`\n// <x>\n/* <y> */\n<intro>";
    expect(findLabels(text)).toEqual(["intro"]);
  });

  it("(g) toggleList removes a bare marker line", () => {
    expect(docAfter((s) => toggleList(s, "-"), "‸-")).toBe("");
    expect(docAfter((s) => toggleList(s, "-"), "  ‸-")).toBe("  ");
  });
});

describe("D-033 wrapping never produces broken markup", () => {
  it("(a) foo_bar, user_id and x_1 are one word", () => {
    expect(run(bold, "us‸er_id")).toBe("*us‸er_id*");
    expect(run(bold, "‸x_1")).toBe("*‸x_1*");
  });

  it("(a) a curly apostrophe between letters belongs to the word", () => {
    expect(run(bold, "don‸\u2019t")).toBe("*don‸\u2019t*");
  });

  it("(b)1 an odd count of * refuses the range", () => {
    expect(run(bold, "a ‹b *c› d")).toBe(REFUSED);
    expect(run(underline, "a ‹b *c› d")).toBe(REFUSED);
    expect(run(bold, "a ‹b*c› d")).toBe("a *‹b*c›* d");
    expect(run(underline, "a ‹b*c› d")).toBe("a #underline[‹b*c›] d");
  });

  it("(b)1 an odd count of $ or ` refuses the range", () => {
    expect(run(math, "a ‹b$c› d")).toBe(REFUSED);
    expect(run(toggleRaw, "a ‹b`c› d")).toBe(REFUSED);
  });

  it("(b)1 an odd count of free _ refuses the range, a word-internal _ is not free", () => {
    expect(run(bold, "a ‹b _ c› d")).toBe(REFUSED);
    expect(run(bold, "a ‹foo_bar› d")).toBe("a *‹foo_bar›* d");
  });

  it("(b)2 unbalanced square brackets refuse the range", () => {
    expect(run(bold, "a ‹b ] c› d")).toBe(REFUSED);
    expect(run(underline, "a ‹b [ c› d")).toBe(REFUSED);
    expect(run(underline, "a ‹b [c] d› e")).toBe("a #underline[‹b [c] d›] e");
  });

  it("(b)3 a marker glued to a word before from refuses the range", () => {
    expect(run(italic, "foo*‹bar›")).toBe(REFUSED);
    expect(run(bold, "a$‹b›")).toBe(REFUSED);
  });

  it("(b)3 a marker glued to a word after to refuses the range", () => {
    expect(run(bold, "‹bar›_x")).toBe(REFUSED);
    // The input already has an unclosed equation; the wrap adds no error.
    expect(run(italic, "‹bar›$x")).toBe("_‹bar›_$x");
  });

  it("(b)4 a marker next to the selection: refused unless the result adds no error", () => {
    // The first two inputs already have an unclosed strong; the wraps add no error.
    expect(run(bold, "a *‹b›")).toBe("a *#strong[‹b›];");
    expect(run(bold, "‹b›* a")).toBe("*‹b›** a");
    expect(run(math, "$‹a›")).toBe(REFUSED);
    expect(run(math, "$(a)$‹ and ›$(b)$")).toBe(REFUSED);
  });

  it("D-037 underline refuses a free * and allows a word-internal *", () => {
    expect(run(underline, "a ‹b *c› d")).toBe(REFUSED);
    expect(run(underline, "a ‹b*c› d")).toBe("a #underline[‹b*c›] d");
  });

  it("(b)4 does not apply to function wrappers", () => {
    expect(run(underline, "a *‹b›* c")).toBe("a *#underline[‹b›]* c");
  });

  it("(b)5 math with its own marker is refused; a blank line inside an equation is valid", () => {
    expect(run(math, "‹$a$ and $b$›")).toBe(REFUSED);
    // D-048(a): a selection across a paragraph break crosses a block.
    expect(run(math, "‹a\n\nb›")).toBe(REFUSED);
    expect(run(math, "‹a\n \t\nb›")).toBe(REFUSED);
  });

  it("(b)5 inline raw across a blank line wraps each block (D-058(a))", () => {
    expect(run((s) => toggleMarkup(s, "`", "`"), "‹a\n\nb›")).toBe("`‹a`\n\n`b›`");
  });

  it("(c) bold merges the strong spans inside the selection (D-058(e))", () => {
    expect(run(bold, "‹a *b* c›")).toBe("*‹a b c›*");
    expect(run(bold, "‹*Note:* see the *appendix*›")).toBe("*‹Note: see the appendix›*");
  });

  it("(c) italic merges the emph spans inside the selection (D-058(e))", () => {
    expect(run(italic, "‹a _b_ c›")).toBe("_‹a b c›_");
  });

  it("(c) a selection across a blank line wraps each block (D-058(a))", () => {
    expect(run(bold, "‹a\n\nb›")).toBe("*‹a*\n\n*b›*");
    expect(run(italic, "‹a\n\nb›")).toBe("_‹a_\n\n_b›_");
  });

  it("(c) a wrap inside a word selects the function form", () => {
    expect(run(bold, "my‹var›name")).toBe("my#strong[‹var›];name");
    expect(run(italic, "my‹var›name")).toBe("my#emph[‹var›];name");
  });

  it("(c) bold removes a #strong[ ] wrapper (M-7)", () => {
    expect(run(bold, "#strong[‹a›]")).toBe("‹a›");
  });

  it("(c) the markup form still unwraps", () => {
    expect(run(bold, "a *‹b›* c")).toBe("a ‹b› c");
    expect(run(italic, "a _‹b›_ c")).toBe("a ‹b› c");
  });

  it("(d) an empty pair that Typst parses as strong toggles off, even next to a word", () => {
    expect(run(bold, "x *‸*y")).toBe("x ‸y");
    expect(run(bold, "2*‸*3")).toBe("2‸3");
  });

  it("(d) an empty pair away from words toggles off", () => {
    expect(run(bold, "a *‸* b")).toBe("a ‸ b");
  });

  it("(d) an empty pair next to a marker is validated like any other candidate", () => {
    // The first two inputs already have an unclosed strong; the inserts add no error.
    expect(run(bold, "a *‸ b")).toBe("a *#strong[‸] b");
    expect(run(bold, "a ‸* b")).toBe("a #strong[‸]* b");
    expect(run(math, "$a$‸$b$")).toBe("$a$$‸$$b$");
    expect(run(italic, "a `‸ b")).toBe(REFUSED);
  });

  it("(e) unwrap works wherever the tree has a Strong node", () => {
    expect(run(bold, "(*‹bc›*)")).toBe("(‹bc›)");
    expect(run(bold, "\u201c*‹bc›*\u201d")).toBe("\u201c‹bc›\u201d");
    expect(run(bold, "a *‹bc›*.")).toBe("a ‹bc›.");
    expect(run(bold, "a-*‹bc›*")).toBe("a-‹bc›");
    expect(run(bold, "a *‹bc›*-")).toBe("a ‹bc›-");
  });

  it("(f) one refused range refuses the whole command (D-040 point 5)", () => {
    expect(run(bold, "‹a *b› ‹c›")).toBe(REFUSED);
  });

  it("(f) the command is refused when every range is refused", () => {
    expect(run(bold, "‹a *b› ‹c *d›")).toBe(REFUSED);
  });

  it("examples: my_‹var›_name is refused for italic and bold", () => {
    expect(run(italic, "my_‹var›_name")).toBe(REFUSED);
    expect(run(bold, "my_‹var›_name")).toBe(REFUSED);
  });

  it("examples: foo ‹*b›ar* baz with bold changes nothing: the union is the wrapper itself (D-058(e))", () => {
    expect(run(bold, "foo ‹*b›ar* baz")).toBe(null);
  });

  it("examples: _b‸ar_ with bold gives _*b‸ar*_", () => {
    expect(run(bold, "_b‸ar_")).toBe("_*b‸ar*_");
  });
});

describe("D-034 reference insertion and no-op headings", () => {
  const ref = (label: string | null): FormatFn => (s) => insertReference(s, label);

  it("(a) after a typed @ only the label is inserted", () => {
    expect(run(ref("intro"), "@‸")).toBe("@intro‸");
    expect(run(ref("intro"), "see @‸")).toBe("see @intro‸");
  });

  it("(a) the trailing-space rule still applies after a word", () => {
    expect(run(ref("intro"), "see‸x")).toBe("see @intro‸ x");
  });

  it("(a) after @ directly before a word, the ref would split @x, so it is refused (D-044(a))", () => {
    expect(run(ref("intro"), "@‸x")).toBe(REFUSED);
  });

  it("(a) insertReference(null) right after @ returns null", () => {
    expect(run(ref(null), "@‸")).toBeNull();
  });

  it("(c) setHeading(0) on a plain line returns null", () => {
    expect(run((s) => setHeading(s, 0), "he‸llo")).toBeNull();
    expect(run((s) => setHeading(s, 0), "‹a\nb›")).toBeNull();
  });

  it("(c) setHeading(0) changes only the lines that have a prefix", () => {
    expect(run((s) => setHeading(s, 0), "‹= a\n\nb›")).toBe("‹a\n\nb›");
    // D-058(b): the heading's text would join the untouched line b, so a blank line keeps it apart.
    expect(run((s) => setHeading(s, 0), "‹= a\nb›")).toBe("‹a\n\nb›");
  });
});

describe("D-040 generate, validate, fall back, refuse", () => {
  const red: FormatFn = (s) => setTextColour(s, "red");

  it("a refusal is { refused: true } with a reason", () => {
    const r = bold(make("a ‹b *c› d"));
    expect(r).toMatchObject({ refused: true });
    expect(isRefusal(r)).toBe(true);
    expect(typeof (r as { reason: unknown }).reason).toBe("string");
  });

  it("null still means nothing to do", () => {
    expect(red(make("#text(fill: red)[he‸llo]"))).toBeNull();
    expect(setHeading(make("he‸llo"), 0)).toBeNull();
  });

  it("I-A: bold next to / never makes a comment", () => {
    expect(run(bold, "and/‹or›")).toBe("and/#strong[‹or›];");
    expect(run(bold, "‹and›/or")).toBe("#strong[‹and›];/or");
    expect(run(bold, "/‹usr›/bin")).toBe("/#strong[‹usr›];/bin");
    expect(run(bold, "and/o‸r")).toBe("and/#strong[o‸r];");
    expect(run(bold, "/u‸sr/bin")).toBe("/#strong[u‸sr];/bin");
    expect(run(bold, "‹/usr/bin›")).toBe("#strong[‹/usr/bin›];");
    expect(run(bold, "‹src/›")).toBe("#strong[‹src/›];");
    expect(run(bold, "km/‸ x")).toBe("km/#strong[‸] x");
  });

  it("I-B: a function wrapper followed by .x, ( or [ ends with ;", () => {
    expect(run(underline, "‹config›.yaml")).toBe("#underline[‹config›];.yaml");
    expect(run(underline, "Node.‹js›")).toBe("Node.#underline[‹js›]");
    expect(run(underline, "‹init›()")).toBe("#underline[‹init›];()");
    expect(run(underline, "‹item›[0]")).toBe("#underline[‹item›];[0]");
    expect(run(underline, "con‸fig.yaml")).toBe("#underline[con‸fig];.yaml");
    expect(run(red, "‹user›(s)")).toBe("#text(fill: red)[‹user›];(s)");
  });

  it("I-B: bold uses the markup form there", () => {
    expect(run(bold, "‹config›.yaml")).toBe("*‹config›*.yaml");
    expect(run(bold, "Node.‹js›")).toBe("Node.*‹js›*");
    expect(run(bold, "‹init›()")).toBe("*‹init›*()");
    expect(run(bold, "‹item›[0]")).toBe("*‹item›*[0]");
  });

  it("I-C: colour wraps the whole snake_case word at a cursor", () => {
    expect(run(red, "foo_b‸ar")).toBe("#text(fill: red)[foo_b‸ar]");
  });

  it("I-C: colour refuses what would break the document or restyle text outside", () => {
    expect(run(red, "foo_‹bar›")).toBe(REFUSED);
    expect(run(red, "2‸*3")).toBe(REFUSED);
    expect(run(red, "a #emph[‹b] c›")).toBe(REFUSED);
  });

  it("M-1: bold toggles off next to danda, dashes, ellipsis, percent and hyphen", () => {
    expect(run(bold, "यह *कि‸ताब*। है")).toBe("यह कि‸ताब। है");
    expect(run(bold, "a *wo‸rd*— next")).toBe("a wo‸rd— next");
    expect(run(bold, "a *wo‸rd*… next")).toBe("a wo‸rd… next");
    expect(run(bold, "*5‸0*% off")).toBe("5‸0% off");
    expect(run(bold, "a *wo‸rd*-based")).toBe("a wo‸rd-based");
    expect(run(italic, "a _wo‸rd_— next")).toBe("a wo‸rd— next");
  });

  it("M-7: bold removes the #strong[ ] wrapper it inserted, including the ;", () => {
    expect(run(bold, "#strong[‹x›];")).toBe("‹x›");
    expect(run(bold, "#strong[x‸]")).toBe("x‸");
    expect(run(bold, "‹#strong[x];›")).toBe("‹x›");
    expect(run(bold, "my#strong[v‸ar];name")).toBe("myv‸arname");
    expect(run(italic, "#emph[‹x›];")).toBe("‹x›");
  });

  it("M-7: bold twice returns to plain text", () => {
    const once = make("my‹var›name");
    const s1 = once.update(specOf(bold(once))).state;
    const s2 = s1.update(specOf(bold(s1))).state;
    expect(s2.doc.toString()).toBe("myvarname");
  });

  it("M-3: line commands on bullets and headings give a clean result or a refusal", () => {
    const docs = ["‹- a\n- b›", "‹= a\n- b›", "‹- a\n= b›", "‹= a\n= b›", "‹+ a\n- b›", "‹- a\n\n= b\n+ c›"];
    const fns: FormatFn[] = [
      (s) => setHeading(s, 0),
      (s) => setHeading(s, 1),
      (s) => setHeading(s, 2),
      (s) => toggleList(s, "-"),
      (s) => toggleList(s, "+"),
    ];
    for (const d of docs) {
      for (const fn of fns) {
        const out = docAfter(fn, d);
        if (out === REFUSED || out === null) continue;
        expect(collectErrors(parseTypst(out)), `${d} -> ${out}`).toEqual([]);
      }
    }
    expect(run((s) => setHeading(s, 1), "‹- a\n- b›")).toBe(REFUSED);
    expect(run((s) => setHeading(s, 0), "‹- a\n= b›")).toBe("‹- a\nb›");
  });

  it("M-3 under D-058(a) and D-052(a): a selection's leading marker is skipped; two items each get a wrap", () => {
    expect(run(bold, "‹- a\n- b›")).toBe("‹- *a*\n- *b›*");
    expect(run(italic, "‹- a\n- b›")).toBe("‹- _a_\n- _b›_");
    expect(run(bold, "‹= Intro›")).toBe("= *‹Intro›*");
    expect(run(bold, "‹- buy milk›")).toBe("- *‹buy milk›*");
    expect(run(bold, "‹- buy milk\n›- eggs")).toBe("- *‹buy milk›*\n- eggs");
    expect(run(underline, "  ‹+ one›")).toBe("  + #underline[‹one›]");
    expect(run(bold, "‹12. step›")).toBe("12. *‹step›*");
    expect(run(bold, "-‹ › x")).toBe(REFUSED);
    expect(run(bold, "‹- ›")).toBe(REFUSED);
    expect(run(bold, "= ‹Intro›")).toBe("= *‹Intro›*");
    expect(run(bold, "- ‹buy milk›")).toBe("- *‹buy milk›*");
  });

  it("refuses formatting inside a comment", () => {
    expect(run(bold, "// a wo‸rd")).toBe(REFUSED);
  });

  it("toggleRaw unfences by the tree", () => {
    expect(run(toggleRaw, "```py\nx‹a\nb›\n```")).toBe("x‹a\nb›");
    expect(run(toggleRaw, "‹a\n```\nb›")).toBe(REFUSED);
  });
});

describe("D-041 validateEdit", () => {
  const span = (beforeFrom: number, beforeTo: number, afterFrom: number, afterTo: number) => ({
    beforeFrom,
    beforeTo,
    afterFrom,
    afterTo,
  });

  it("(a) rejects a new syntax error", () => {
    const v = validateEdit("foo_bar", "foo_*bar*", { parts: [{ span: span(4, 7, 4, 9), expect: { type: "insert" } }] });
    expect(v.ok).toBe(false);
  });

  it("(b) rejects a new comment", () => {
    const v = validateEdit("and/or", "and/*or*", { parts: [{ span: span(4, 6, 4, 8), expect: { type: "insert" } }] });
    expect(v).toMatchObject({ ok: false, reason: "the edit changes comments" });
  });

  it("(c) rejects a function call that becomes a field access", () => {
    const v = validateEdit("c.yaml", "#underline[c].yaml", {
      parts: [
        {
          span: span(0, 1, 0, 13),
          expect: { type: "wrap", form: "function", name: "underline", wrapFrom: 0, wrapTo: 13, selFrom: 11, selTo: 12 },
        },
      ],
    });
    expect(v.ok).toBe(false);
  });

  it("(c) accepts a markup wrap that covers the selection", () => {
    const v = validateEdit("a bc d", "a *bc* d", {
      parts: [
        {
          span: span(2, 4, 2, 6),
          expect: { type: "wrap", form: "markup", node: "Strong", wrapFrom: 2, wrapTo: 6, selFrom: 3, selTo: 5 },
        },
      ],
    });
    expect(v).toEqual({ ok: true });
  });

  it("(d) rejects emphasis flipping outside the edit", () => {
    const v = validateEdit("a _b c_ d", "a _b _c_ d", { parts: [{ span: span(5, 5, 5, 6), expect: { type: "insert" } }] });
    expect(v.ok).toBe(false);
  });

  it("(e) rejects a line that does not become a heading", () => {
    const v = validateEdit("- a", "= - a", {
      parts: [
        {
          span: span(0, 3, 0, 5),
          expect: {
            type: "lines",
            lines: [{ beforeFrom: 0, beforeTo: 3, afterFrom: 0, afterTo: 5, kind: { type: "heading", level: 1 } }],
          },
        },
      ],
    });
    expect(v.ok).toBe(false);
  });
});

describe("D-044 stricter validation (from the first fuzz run)", () => {
  it("(a) subscript on a word followed by ; keeps the ; (fuzz #31)", () => {
    const out = docAfter(subscript, "= नमस्ते‸snake_case_word;");
    expect(out).toBe("= #sub[नमस्तेsnake_case_word];;");
  });

  it("(a) italic with the cursor in an @ref takes the whole reference (D-058(f))", () => {
    expect(docAfter(italic, "see @bo‸x here")).toBe("see #emph[@box]; here");
  });

  it("(a) insertReference over part of #emph[e]; is refused (fuzz #234)", () => {
    expect(run((s) => insertReference(s, "box"), "a #em‹ph[e];› b")).toBe(REFUSED);
  });

  it("(c) math on a multi-letter word is refused (fuzz #150, #109)", () => {
    expect(run(math, ", snake_case‸_word")).toBe(REFUSED);
    expect(run(math, "typst foo‸_bar usr")).toBe(REFUSED);
    expect(run(math, "typst ‸typst")).toBe(REFUSED);
  });

  it("(c) math on one letter still wraps", () => {
    expect(docAfter(math, "a ‸x b")).toBe("a $x$ b");
  });

  it("(b) a selection that splits a grapheme cluster is refused", () => {
    expect(run(bold, "नमस्त‹े›")).toBe(REFUSED);
    expect(run(bold, "‹नमस्त›े")).toBe(REFUSED);
    expect(run(bold, "‹नमस्ते›")).toBe("*‹नमस्ते›*");
  });

  it("(a) validateEdit rejects a Text leaf that straddles the edit and changes kind", () => {
    const v = validateEdit("word;", "#sub[word];", {
      parts: [
        {
          span: { beforeFrom: 0, beforeTo: 4, afterFrom: 0, afterTo: 10 },
          expect: { type: "wrap", form: "function", name: "sub", wrapFrom: 0, wrapTo: 10, selFrom: 5, selTo: 9 },
        },
      ],
    });
    expect(v.ok).toBe(false);
  });

  it("(c) validateEdit rejects a multi-letter MathIdent", () => {
    const v = validateEdit("ab", "$ab$", {
      parts: [
        {
          span: { beforeFrom: 0, beforeTo: 2, afterFrom: 0, afterTo: 4 },
          expect: { type: "wrap", form: "markup", node: "Equation", wrapFrom: 0, wrapTo: 4, selFrom: 1, selTo: 3 },
        },
      ],
    });
    expect(v.ok).toBe(false);
  });
});

describe("V-07: the outside check under the minimal diff", () => {
  it("highlight over tem[0] keeps the ] as text: the close gets a ; (fuzz #1802)", () => {
    expect(run(highlight, "+ i‹tem[0]›")).toBe("+ i#highlight[‹tem[0]›];");
  });

  it("bold over a selection ending in ; never gives #strong[…;]; (fuzz #51; D-058(a): the ; item is its own block)", () => {
    expect(run(bold, "= usr/bin ,\nusr/bi‹n / _e_ /\n- ;›")).toBe("= usr/bin ,\nusr/bi#strong[‹n / _e_ /];\n- *;›*");
  });

  it("validateEdit checks the minimal diff span for wraps", () => {
    const v = validateEdit("a[0]", "#highlight[a[0]]", {
      parts: [
        {
          span: { beforeFrom: 0, beforeTo: 4, afterFrom: 0, afterTo: 16 },
          expect: { type: "wrap", form: "function", name: "highlight", wrapFrom: 0, wrapTo: 16, selFrom: 11, selTo: 15 },
        },
      ],
    });
    expect(v.ok).toBe(false);
  });
});

describe("D-048(a): inline commands stay inside one block", () => {
  const red: FormatFn = (s) => setTextColour(s, "red");

  it("I-1: a triple-clicked paragraph is trimmed, so the paragraph break stays", () => {
    const para = "‹First paragraph.\n›\nSecond paragraph.";
    expect(run(bold, para)).toBe("*‹First paragraph.›*\n\nSecond paragraph.");
    expect(run(italic, para)).toBe("_‹First paragraph.›_\n\nSecond paragraph.");
    expect(run(underline, para)).toBe("#underline[‹First paragraph.›]\n\nSecond paragraph.");
    expect(run(red, para)).toBe("#text(fill: red)[‹First paragraph.›]\n\nSecond paragraph.");
  });

  it("I-1: a selection starting on the blank line above a paragraph is trimmed", () => {
    expect(run(bold, "a\n‹\nb›")).toBe("a\n\n*‹b›*");
  });

  it("I-1: a cursor on a blank line refuses", () => {
    expect(run(bold, "a\n\n‸\n\nb")).toBe(REFUSED);
    expect(run(bold, "a\n‸\nb")).toBe(REFUSED);
    expect(run(subscript, "- a\n‸\n- b")).toBe(REFUSED);
    expect(run(red, "a\n  ‸\nb")).toBe(REFUSED);
    expect(run((s) => insertReference(s, "x"), "a\n‸\nb")).toBe(REFUSED);
  });

  it("a selection of only whitespace refuses", () => {
    expect(run(bold, "a‹ \n ›b")).toBe(REFUSED);
  });

  it("I-2 under D-058(a): a selection across two bullets, enum items or headings wraps each one", () => {
    expect(run(bold, "- it‹em one\n- item› two\n- item three")).toBe("- it#strong[‹em one];\n- *item›* two\n- item three");
    expect(run(underline, "+ one\n+ t‹wo\n+ thr›ee")).toBe("+ one\n+ t#underline[‹wo]\n+ #underline[thr›]ee");
    expect(run(bold, "= Ab‹c\n= De›f")).toBe("= Ab#strong[‹c];\n= #strong[De›];f");
    expect(run(italic, "- a‹b\n  - c›d")).toBe("- a#emph[‹b];\n  - #emph[c›];d");
    expect(run(bold, "par‹a\n= He›ad")).toBe("par#strong[‹a];\n= #strong[He›];ad");
  });

  it("a selection inside one item, or across lines of one paragraph, still wraps", () => {
    expect(run(bold, "- it‹em› one\n- item two")).toBe("- it#strong[‹em›]; one\n- item two");
    expect(run(bold, "‹one\ntwo›\n\nthree")).toBe("*‹one\ntwo›*\n\nthree");
  });

  it("I-3: wrapping any part of a #set, #show or #let line refuses", () => {
    // D-058(a): across lines, a code-statement line is skipped and the rest is wrapped.
    expect(run(bold, "‹#set text(size: 20pt)\nBig› text here.")).toBe("‹#set text(size: 20pt)\n*Big›* text here.");
    expect(run(bold, "#set text(size: 2‸0pt)\nBig")).toBe(REFUSED);
    expect(run(underline, "‹#show \"XX\": \"YY\"›\nXX")).toBe(REFUSED);
    expect(run(italic, "#let na‸me = [Ann]\n#name")).toBe(REFUSED);
    expect(run(red, "a\n‹#import \"x.typ\": y›")).toBe(REFUSED);
  });

  it("I-3: a label at the selection's end is excluded; the heading keeps it", () => {
    const doc = '#set heading(numbering: "1.")\n= ‹Introduction <intro>›\nSee @intro.';
    expect(run(bold, doc)).toBe('#set heading(numbering: "1.")\n= *‹Introduction›* <intro>\nSee @intro.');
    expect(run(red, doc)).toBe('#set heading(numbering: "1.")\n= #text(fill: red)[‹Introduction›] <intro>\nSee @intro.');
  });

  it("I-3: a label alone, or in the middle of the selection, refuses", () => {
    expect(run(bold, "= Intro ‹<intro>›")).toBe(REFUSED);
    expect(run(bold, "= Intro <in‸tro>")).toBe(REFUSED);
    expect(run(bold, "‹a <x> b›")).toBe(REFUSED);
  });

  it("a label right after the selection would attach to the wrapper: refuse", () => {
    expect(run(bold, "a ‹word› <x>")).toBe(REFUSED);
  });

  it("an edge inside an identifier, escape or reference refuses", () => {
    expect(run(bold, "#let name = [Ann]\n\nx #na‹me› y")).toBe(REFUSED);
    expect(run(bold, "a \\‹$›5")).toBe(REFUSED);
  });

  it("D-054(a): a word next to a quote is accepted", () => {
    expect(run(bold, "the ‹team›'s plan")).toBe("the *‹team›*'s plan");
    expect(run(bold, 'a "‹customer› retention" plan')).toBe('a "*‹customer›* retention" plan');
    expect(run(bold, "say '‹hello›' now")).toBe("say '*‹hello›*' now");
    expect(run(bold, "I ‹don›'t know")).toBe("I *‹don›*'t know");
    expect(run(bold, "‹O'Brien›")).toBe("*‹O'Brien›*");
  });

  it("a selection splitting text that a show rule replaces refuses", () => {
    expect(run(bold, '#show "cat": "dog"\n\nc‹at› sat')).toBe(REFUSED);
    expect(run(bold, '#show "cat": "dog"\n\n‹cat› sat')).toBe('#show "cat": "dog"\n\n*‹cat›* sat');
  });

  it("D-054(a): a show rule on the command's own element does not refuse the command", () => {
    expect(run(italic, "#show emph: strong\n\nwo‸rd")).toBe("#show emph: strong\n\n_wo‸rd_");
    expect(run(bold, "#show emph: strong\n\nwo‸rd")).toBe("#show emph: strong\n\n*wo‸rd*");
    expect(run(bold, "#show strong: set text(fill: blue)\n\n‹word›")).toBe("#show strong: set text(fill: blue)\n\n*‹word›*");
  });

  it("a cursor after a line's trailing space still inserts a reference", () => {
    expect(run((s) => insertReference(s, "x"), "see ‸")).toBe("see @x‸");
  });
});

describe("D-053: content blocks are block containers (I-5)", () => {
  const red: FormatFn = (s) => setTextColour(s, "red");
  const h0: FormatFn = (s) => setHeading(s, 0);
  const plus: FormatFn = (s) => toggleList(s, "+");
  const dash: FormatFn = (s) => toggleList(s, "-");

  it("bold or red across two bullets inside #[…] wraps each item (D-058(a))", () => {
    const doc = "#[\n#set text(size: 9pt)\n- Buy mi‹lk\n- Call› the bank\n- Pay rent\n]";
    expect(run(bold, doc)).toBe("#[\n#set text(size: 9pt)\n- Buy mi#strong[‹lk];\n- *Call›* the bank\n- Pay rent\n]");
    expect(run(red, doc)).toBe(
      "#[\n#set text(size: 9pt)\n- Buy mi#text(fill: red)[‹lk]\n- #text(fill: red)[Call›] the bank\n- Pay rent\n]",
    );
  });

  it("a selection across numbered items inside #[…] wraps each item (D-058(a))", () => {
    expect(run(bold, "#[\n+ First st‹ep\n+ Second› step\n+ Third step\n]")).toBe(
      "#[\n+ First st#strong[‹ep];\n+ *Second›* step\n+ Third step\n]",
    );
    expect(run(underline, "#[\n1. First st‹ep\n2. Second› step\n]")).toBe(
      "#[\n1. First st#underline[‹ep]\n2. #underline[Second›] step\n]",
    );
  });

  it("a selection across headings inside #[…] wraps each heading (D-058(a))", () => {
    expect(run(bold, "#[\n= Ab‹c\n= De›f\n]")).toBe("#[\n= Ab#strong[‹c];\n= #strong[De›];f\n]");
  });

  it("a word inside a block in a content block still wraps", () => {
    expect(run(bold, "#[\n- Buy ‹milk›\n]")).toBe("#[\n- Buy *‹milk›*\n]");
    expect(run(bold, "a #[b‸c] d")).toBe("a #[*b‸c*] d");
  });

  it("Normal text on a heading inside #[…] that would join a paragraph keeps it apart or refuses (D-053(c), D-058(b))", () => {
    expect(run(h0, "#[\n#set text(size: 9pt)\n= Not‸es\nSome body text.\n]")).toBe(REFUSED);
    // Typst flattens content blocks: text after the `]` would join the heading's text too, so (D-058(b))
    // a blank line keeps it apart; typst renders <p>Notes</p><p>Some body text.</p>.
    expect(run(h0, "#[\n= Not‸es\n]\nSome body text.")).toBe("#[\nNot‸es\n\n]\nSome body text.");
    expect(run(h0, "intro\n#[\n= He‸ad\n]")).toBe("intro\n#[\n\nHe‸ad\n]");
    expect(run(h0, "#[\n= Not‸es\n\nSome body text.\n]")).toBe("#[\nNot‸es\n\nSome body text.\n]");
  });

  it("a nested item turned off inside #[…] that would join its parent refuses", () => {
    expect(run(plus, "#[\n+ one\n  + ne‸sted\n+ two\n]")).toBe(REFUSED);
  });

  it("a line command on a content block's bracket line refuses", () => {
    expect(run(dash, "#[\n- a\n‸]")).toBe(REFUSED);
    expect(run(dash, "#[\nb‸\n]")).toBe("#[\n- b‸\n]");
  });

  it("selections over a whole #text(fill: red)[- a\\n- b] refuse; its items' text wraps (D-058(a))", () => {
    expect(run(bold, "‹#text(fill: red)[- a\n- b]›")).toBe(REFUSED);
    expect(run(bold, "#text(fill: red)[‹- a\n- b›]")).toBe("#text(fill: red)[‹- *a*\n- *b›*]");
    expect(run(italic, "x ‹#text(fill: red)[\n- a\n- b\n]›")).toBe(REFUSED);
    expect(run(bold, "#text(fill: red)[- ‹a›\n- b]")).toBe("#text(fill: red)[- *‹a›*\n- b]");
    expect(run(bold, "#text(fill: red)[\n‹- a\n›- b\n]")).toBe("#text(fill: red)[\n- *‹a›*\n- b\n]");
  });

  it("an empty wrapper before a block-holding content block refuses (it would be a paragraph of its own)", () => {
    expect(run(strike, "a\n‸#text(fill: red)[\n- x\n]")).toBe(REFUSED);
    expect(run(strike, "‸#text(fill: red)[- x]")).toBe(REFUSED);
  });

  it("D-053(b): an edit after an unclosed [ refuses; one before it does not", () => {
    expect(run(bold, "x\n#[\n- a ‹b›\n")).toBe(REFUSED);
    expect(run(bold, "‹x›\n#[\n- a b\n")).toBe("*‹x›*\n#[\n- a b\n");
  });
});

describe("D-048(b) and D-051(c): line commands change only markers and never merge blocks", () => {
  const h =
    (level: 0 | 1 | 2 | 3): FormatFn =>
    (s) =>
      setHeading(s, level);
  const dash: FormatFn = (s) => toggleList(s, "-");

  it("keeps the spaces after a marker byte-identical", () => {
    expect(docAfter(h(1), "==   x‸")).toBe("=   x");
    expect(docAfter(dash, "+   x‸")).toBe("-   x");
    expect(docAfter(dash, "12.  x‸")).toBe("-  x");
  });

  it("keeps a heading turned off apart from the next paragraph with a blank line (D-058(b))", () => {
    expect(run(h(0), "= H‸\npara")).toBe("H‸\n\npara");
    expect(run(h(0), "para\n= H‸")).toBe("para\n\nH‸");
    expect(docAfter(h(0), "= H‸\n\npara")).toBe("H\n\npara");
  });

  it("refuses a nested item turned off that would join its parent", () => {
    expect(run(dash, "- a\n  - b‸")).toBe(REFUSED);
  });

  it("prefixes a list marker on a heading line (D-058(c)), and refuses a heading on a list line", () => {
    expect(run(dash, "= H‸")).toBe("- = H‸");
    expect(run(h(1), "- it‸em")).toBe(REFUSED);
  });

  it("refuses rule, figure and raw lines", () => {
    expect(run(dash, "#set text(red)‸")).toBe(REFUSED);
    expect(run(h(1), "#show \"a\": \"b\"‸")).toBe(REFUSED);
    expect(run(dash, "#figure([Box])‸ <f>")).toBe(REFUSED);
    expect(run(dash, "```\nlet‸ x\n```")).toBe(REFUSED);
  });

  it("refuses moving a label off its heading, but allows a level change", () => {
    expect(run(h(0), '#set heading(numbering: "1.")\n= In‸tro <intro>\n\n@intro')).toBe(REFUSED);
    expect(docAfter(h(2), '#set heading(numbering: "1.")\n= In‸tro <intro>\n\n@intro')).toBe(
      '#set heading(numbering: "1.")\n== Intro <intro>\n\n@intro',
    );
  });

  it("refuses fencing lines that hold a code statement or a label", () => {
    expect(run(toggleRaw, "‹#set text(red)\nb›")).toBe(REFUSED);
    expect(run(toggleRaw, "‹= A <a>\nb›")).toBe(REFUSED);
  });

  it("still turns a paragraph line into a heading or bullet", () => {
    expect(docAfter(h(1), "a\nb‸\nc")).toBe("a\n= b\nc");
    expect(docAfter(dash, "hello world‸")).toBe("- hello world");
  });
});

describe("D-048(c) validateEdit: block structure", () => {
  const wrap = (bf: number, bt: number, open: number, close: number, name: string) => ({
    span: { beforeFrom: bf, beforeTo: bt, afterFrom: bf, afterTo: bt + open + close },
    expect: {
      type: "wrap" as const,
      form: "function" as const,
      name,
      wrapFrom: bf,
      wrapTo: bt + open + close,
      selFrom: bf + open,
      selTo: bt + open,
    },
  });

  it("rejects a wrap whose newline merges two paragraphs", () => {
    // `#strong[First.\n]` would leave one newline: the paragraph break is gone.
    const v = validateEdit("First.\n\nSecond.", "#strong[First.\n]\nSecond.", { parts: [wrap(0, 7, 8, 1, "strong")] });
    expect(v.ok).toBe(false);
  });

  it("rejects a wrap that moves an item into the previous one", () => {
    const before = "- item one\n- item two";
    const after = "- it#strong[em one\n- item] two";
    const v = validateEdit(before, after, { parts: [wrap(4, 18, 8, 1, "strong")] });
    expect(v.ok).toBe(false);
  });

  it("accepts a wrap inside one paragraph", () => {
    const v = validateEdit("a bc d\n\ne", "a #strong[bc] d\n\ne", { parts: [wrap(2, 4, 8, 1, "strong")] });
    expect(v.ok).toBe(true);
  });

  it("rejects a heading turned off that joins the next paragraph", () => {
    const v = validateEdit("= H\npara", "H\npara", {
      parts: [
        {
          span: { beforeFrom: 0, beforeTo: 3, afterFrom: 0, afterTo: 1 },
          expect: { type: "lines", lines: [{ beforeFrom: 0, beforeTo: 3, afterFrom: 0, afterTo: 1, kind: { type: "plain" } }] },
        },
      ],
    });
    expect(v.ok).toBe(false);
  });
});

describe("D-058(g) (replaces Z-04): a cursor next to emphasis markup gets an empty wrapper", () => {
  const cmds: [string, FormatFn][] = [
    ["bold", bold],
    ["strike", strike],
    ["underline", underline],
    ["highlight", highlight],
    ["superscript", superscript],
    ["subscript", subscript],
    ["smallCaps", smallCaps],
    ["setTextColour", (s) => setTextColour(s, "red")],
    ["toggleRaw", (s) => toggleMarkup(s, "`", "`")],
  ];
  const docs = ["x ‸_e_ y", "x _e_‸ y", "x ‸_some cat_ y", "x _some cat_‸ y"];
  for (const [name, fn] of cmds) {
    for (const d of docs) {
      it(`${name} on ${JSON.stringify(d)} leaves the emphasis whole: an empty wrapper beside it, or a refusal`, () => {
        const out = docAfter(fn, d);
        if (out === null || out === REFUSED) return;
        expect(out).toMatch(/_.*(some|e).*_/);
        expect(collectErrors(parseTypst(out))).toEqual([]);
      });
    }
  }

  it("bold and strike put an empty wrapper beside the emphasis, cursor inside", () => {
    expect(run(bold, "x ‸_e_ y")).toBe("x #strong[‸]_e_ y");
    expect(run(bold, "x _e_‸ y")).toBe("x _e_#strong[‸] y");
    expect(run(strike, "x _e_‸ y")).toBe("x _e_#strike[‸] y");
    expect(run(bold, "x ‸_some cat_ y")).toBe("x #strong[‸]_some cat_ y");
  });
});
