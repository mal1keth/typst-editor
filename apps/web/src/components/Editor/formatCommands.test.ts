import { isolateHistory } from "@codemirror/commands";
import { EditorSelection, EditorState } from "@codemirror/state";
import type { SelectionRange } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import {
  TYPST_COLOURS,
  bold,
  findLabels,
  highlight,
  insertReference,
  italic,
  math,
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

/** Applies fn; returns the result in marker notation, or null. */
function run(fn: FormatFn, text: string): string | null {
  const spec = fn(make(text));
  if (spec === null) return null;
  return render(make(text).update(spec).state);
}

/** Applies fn and returns only the document text (markers stripped). */
function docAfter(fn: FormatFn, text: string): string | null {
  const state = make(text);
  const spec = fn(state);
  if (spec === null) return null;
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

  it("inserts an empty pair with the cursor between when outside a word", () => {
    expect(run(bold, "a ‸ d")).toBe("a *‸* d");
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

  it("wraps a lone marker instead of unwrapping it (1b length guard)", () => {
    expect(run(bold, "‹*›")).toBeNull();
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
    return state.update(spec).state.selection.main;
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

  it("treats a bare == line as a heading", () => {
    expect(docAfter(h(1), "==‸")).toBe("= ");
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

  it("fences again when only the opening fence line is present", () => {
    expect(run(toggleRaw, "```\nx‹a\nb›")).toBe("```\n```\nx‹a\nb›\n```");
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
});

describe("findLabels", () => {
  it("returns labels in first-seen order, unique", () => {
    expect(findLabels("<a> <b> <a> <c>")).toEqual(["a", "b", "c"]);
  });

  it("caps the result at 50", () => {
    const text = Array.from({ length: 60 }, (_, i) => `<l${i}>`).join(" ");
    const labels = findLabels(text);
    expect(labels).toHaveLength(50);
    expect(labels[0]).toBe("l0");
    expect(labels[49]).toBe("l49");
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
    const tr = state.update(spec!);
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

  it("(b) bold on a selection with inner markers wraps instead of unwrapping", () => {
    expect(run(bold, "‹*Note:* see the *appendix*›")).toBe("#strong[‹*Note:* see the *appendix*›]");
  });

  it("(b) strike on a selection of two strike/link calls wraps", () => {
    expect(docAfter(strike, '‹#strike[old] price #link("x")[here]›')).toBe(
      '#strike[#strike[old] price #link("x")[here]]',
    );
  });

  it("(b) italic on 'var' inside my_var_name is refused (D-033)", () => {
    expect(run(italic, "my_‹var›_name")).toBeNull();
  });

  it("(b) math on '$a$ and $b$' is refused (D-033)", () => {
    expect(run(math, "‹$a$ and $b$›")).toBeNull();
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
      const next = state.update(fn(state)!).state;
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
    expect(run(bold, "a ‹b *c› d")).toBeNull();
    expect(run(underline, "a ‹b *c› d")).toBeNull();
    expect(run(bold, "a ‹b*c› d")).toBe("a #strong[‹b*c›] d");
    expect(run(underline, "a ‹b*c› d")).toBe("a #underline[‹b*c›] d");
  });

  it("(b)1 an odd count of $ or ` refuses the range", () => {
    expect(run(math, "a ‹b$c› d")).toBeNull();
    expect(run(toggleRaw, "a ‹b`c› d")).toBeNull();
  });

  it("(b)1 an odd count of free _ refuses the range, a word-internal _ is not free", () => {
    expect(run(bold, "a ‹b _ c› d")).toBeNull();
    expect(run(bold, "a ‹foo_bar› d")).toBe("a *‹foo_bar›* d");
  });

  it("(b)2 unbalanced square brackets refuse the range", () => {
    expect(run(bold, "a ‹b ] c› d")).toBeNull();
    expect(run(underline, "a ‹b [ c› d")).toBeNull();
    expect(run(underline, "a ‹b [c] d› e")).toBe("a #underline[‹b [c] d›] e");
  });

  it("(b)3 a marker glued to a word before from refuses the range", () => {
    expect(run(italic, "foo*‹bar›")).toBeNull();
    expect(run(bold, "a$‹b›")).toBeNull();
  });

  it("(b)3 a marker glued to a word after to refuses the range", () => {
    expect(run(bold, "‹bar›_x")).toBeNull();
    expect(run(italic, "‹bar›$x")).toBeNull();
  });

  it("(b)4 a symmetric marker equal to open before from, or close after to, refuses the range", () => {
    expect(run(bold, "a *‹b›")).toBeNull();
    expect(run(bold, "‹b›* a")).toBeNull();
    expect(run(math, "$‹a›")).toBeNull();
    expect(run(math, "$(a)$‹ and ›$(b)$")).toBeNull();
  });

  it("D-037 underline refuses a free * and allows a word-internal *", () => {
    expect(run(underline, "a ‹b *c› d")).toBeNull();
    expect(run(underline, "a ‹b*c› d")).toBe("a #underline[‹b*c›] d");
  });

  it("(b)4 does not apply to function wrappers", () => {
    expect(run(underline, "a *‹b›* c")).toBe("a *#underline[‹b›]* c");
  });

  it("(b)5 math with its own marker or a blank line refuses the range", () => {
    expect(run(math, "‹$a$ and $b$›")).toBeNull();
    expect(run(math, "‹a\n\nb›")).toBeNull();
    expect(run(math, "‹a\n \t\nb›")).toBeNull();
  });

  it("(b)5 inline raw with a blank line refuses the range", () => {
    expect(toggleMarkup(make("‹a\n\nb›"), "`", "`")).toBeNull();
  });

  it("(c) bold uses #strong[ ] when the selection contains *", () => {
    expect(run(bold, "‹a *b* c›")).toBe("#strong[‹a *b* c›]");
    expect(run(bold, "‹*Note:* see the *appendix*›")).toBe("#strong[‹*Note:* see the *appendix*›]");
  });

  it("(c) italic uses #emph[ ] when the selection contains a free _", () => {
    expect(run(italic, "‹a _b_ c›")).toBe("#emph[‹a _b_ c›]");
  });

  it("(c) a blank line selects the function form", () => {
    expect(run(bold, "‹a\n\nb›")).toBe("#strong[‹a\n\nb›]");
    expect(run(italic, "‹a\n\nb›")).toBe("#emph[‹a\n\nb›]");
  });

  it("(c) a wrap inside a word selects the function form", () => {
    expect(run(bold, "my‹var›name")).toBe("my#strong[‹var›]name");
    expect(run(italic, "my‹var›name")).toBe("my#emph[‹var›]name");
  });

  it("(c) a #strong[ ] wrapper is not unwrapped by bold", () => {
    expect(run(bold, "#strong[‹a›]")).toBe("#strong[*‹a›*]");
  });

  it("(c) the markup form still unwraps", () => {
    expect(run(bold, "a *‹b›* c")).toBe("a ‹b› c");
    expect(run(italic, "a _‹b›_ c")).toBe("a ‹b› c");
  });

  it("(d) an empty pair next to a word character is not toggled off", () => {
    expect(run(bold, "x *‸*y")).toBeNull();
    expect(run(bold, "2*‸*3")).toBeNull();
  });

  it("(d) an empty pair away from words toggles off", () => {
    expect(run(bold, "a *‸* b")).toBe("a ‸ b");
  });

  it("(d) rule 3 refuses when the char before or at the cursor is a marker", () => {
    expect(run(bold, "a *‸ b")).toBeNull();
    expect(run(bold, "a ‸* b")).toBeNull();
    expect(run(math, "$a$‸$b$")).toBeNull();
    expect(run(italic, "a `‸ b")).toBeNull();
  });

  it("(e) unwrap outside needs a space or opening punctuation before, closing punctuation after", () => {
    expect(run(bold, "(*‹bc›*)")).toBe("(‹bc›)");
    expect(run(bold, "\u201c*‹bc›*\u201d")).toBe("\u201c‹bc›\u201d");
    expect(run(bold, "a *‹bc›*.")).toBe("a ‹bc›.");
    expect(run(bold, "a-*‹bc›*")).toBeNull();
    expect(run(bold, "a *‹bc›*-")).toBeNull();
  });

  it("(f) a refused range is left alone while others are wrapped", () => {
    expect(run(bold, "‹a *b› ‹c›")).toBe("‹a *b› *‹c›*");
  });

  it("(f) the command returns null when every range is refused", () => {
    expect(run(bold, "‹a *b› ‹c *d›")).toBeNull();
  });

  it("examples: my_‹var›_name gives null for italic and bold", () => {
    expect(run(italic, "my_‹var›_name")).toBeNull();
    expect(run(bold, "my_‹var›_name")).toBeNull();
  });

  it("examples: foo ‹*b›ar* baz with bold gives null", () => {
    expect(run(bold, "foo ‹*b›ar* baz")).toBeNull();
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

  it("(a) the trailing-space rule still applies after @", () => {
    expect(run(ref("intro"), "@‸x")).toBe("@intro‸ x");
  });

  it("(a) insertReference(null) right after @ returns null", () => {
    expect(run(ref(null), "@‸")).toBeNull();
  });

  it("(c) setHeading(0) on a plain line returns null", () => {
    expect(run((s) => setHeading(s, 0), "he‸llo")).toBeNull();
    expect(run((s) => setHeading(s, 0), "‹a\nb›")).toBeNull();
  });

  it("(c) setHeading(0) changes only the lines that have a prefix", () => {
    expect(run((s) => setHeading(s, 0), "‹= a\nb›")).toBe("‹a\nb›");
  });
});
