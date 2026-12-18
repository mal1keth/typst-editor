import { isolateHistory } from "@codemirror/commands";
import { EditorSelection, EditorState } from "@codemirror/state";
import type { SelectionRange, TransactionSpec } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { bold, insertReference, italic, math, setTextColour, strike, toggleMarkup, underline } from "./formatCommands";
import type { FormatFn } from "./formatCommands";
import { isRefusal } from "./formatResult";

/**
 * D-058(a): an inline command on a selection across blocks formats each
 * block's selected text separately, in one transaction. Notation: ‹ › a
 * selection, ‸ a cursor.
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

const REFUSED = "REFUSED";

function docAfter(fn: FormatFn, text: string): string | null {
  const state = make(text);
  const spec = fn(state);
  if (spec === null) return null;
  if (isRefusal(spec)) return REFUSED;
  return state.update(spec).state.doc.toString();
}

function reason(fn: FormatFn, text: string): string {
  const spec = fn(make(text));
  if (!isRefusal(spec)) throw new Error(`expected a refusal, got ${JSON.stringify(spec)}`);
  return spec.reason;
}

/** The selected text after the command. */
function selectedAfter(fn: FormatFn, text: string): string {
  const state = make(text);
  const spec = fn(state);
  if (spec === null || isRefusal(spec)) throw new Error("expected a spec");
  const next = state.update(spec).state;
  const r = next.selection.main;
  return next.doc.sliceString(r.from, r.to);
}

describe("D-058(a): case table", () => {
  it("bold across two paragraphs wraps each part", () => {
    expect(docAfter(bold, "First paragraph ‹here.\n\nSecond› paragraph here.")).toBe(
      "First paragraph *here.*\n\n*Second* paragraph here.",
    );
  });

  it("bold across two list items wraps each item's text", () => {
    expect(docAfter(bold, "- ‹one\n- two›")).toBe("- *one*\n- *two*");
  });

  it("bold across a heading and a paragraph", () => {
    expect(docAfter(bold, "= ‹Title\nBody› text.")).toBe("= *Title*\n*Body* text.");
  });

  it("all segments formatted: unformats all", () => {
    expect(docAfter(bold, "‹*a*\n\n*b*›")).toBe("a\n\nb");
  });

  it("mixed segments: formats the rest", () => {
    expect(docAfter(bold, "‹*a*\n\nb›")).toBe("*a*\n\n*b*");
  });

  it("skips a line that holds only a code statement", () => {
    expect(docAfter(underline, "‹one\n\n#set text(size: 12pt)\n\ntwo›")).toBe(
      "#underline[one]\n\n#set text(size: 12pt)\n\n#underline[two]",
    );
  });

  it("refuses when one segment would be refused on its own (a whole label)", () => {
    expect(docAfter(bold, "‹one\n\n<intro>\n\ntwo›")).toBe(REFUSED);
    expect(reason(bold, "‹one\n\n<intro>\n\ntwo›")).toBe("the selection is a label");
  });
});

describe("D-058(a): more cases", () => {
  it("colour across list items", () => {
    expect(docAfter((s) => setTextColour(s, "red"), "- ‹one\n- two›")).toBe(
      "- #text(fill: red)[one]\n- #text(fill: red)[two]",
    );
  });

  it("colour across items where one already has the colour wraps only the other", () => {
    expect(docAfter((s) => setTextColour(s, "red"), "- ‹#text(fill: red)[one]\n- two›")).toBe(
      "- #text(fill: red)[one]\n- #text(fill: red)[two]",
    );
  });

  it("underline across list items", () => {
    expect(docAfter(underline, "- ‹one\n- two\n- three›")).toBe(
      "- #underline[one]\n- #underline[two]\n- #underline[three]",
    );
  });

  it("underline across list items toggles off when all are underlined", () => {
    expect(docAfter(underline, "- ‹#underline[one]\n- #underline[two]›")).toBe("- one\n- two");
  });

  it("a selection from mid-word in one paragraph to mid-word in another", () => {
    expect(docAfter(strike, "First para‹graph here\n\nSecond pa›ragraph.")).toBe(
      "First para#strike[graph here]\n\n#strike[Second pa]ragraph.",
    );
  });

  it("a selection across a heading and a paragraph separated by a blank line", () => {
    expect(docAfter(italic, "= Intro ‹title\n\nBody› text.")).toBe("= Intro _title_\n\n_Body_ text.");
  });

  it("a selection including a #figure block is refused (the figure call is not a paragraph)", () => {
    const text = "‹Intro text.\n\n#figure([Box], caption: [A box])\n\nOutro›";
    expect(docAfter(bold, text)).toBe(REFUSED);
  });

  it("nested list items each get their own wrap", () => {
    expect(docAfter(bold, "- ‹one\n  - two\n- three›")).toBe("- *one*\n  - *two*\n- *three*");
  });

  it("the selection covers the formatted range afterwards", () => {
    expect(selectedAfter(bold, "First ‹here.\n\nSecond› more.")).toBe("here.*\n\n*Second");
  });

  it("returns a single TransactionSpec (one undo step)", () => {
    const spec = bold(make("‹one\n\ntwo\n\nthree›"));
    expect(spec).not.toBeNull();
    expect(Array.isArray(spec)).toBe(false);
    if (spec === null || isRefusal(spec)) throw new Error("expected a spec");
    const s: TransactionSpec = spec;
    expect("changes" in s).toBe(true);
    expect(s.annotations).toEqual(isolateHistory.of("full"));
    expect(make("‹one\n\ntwo\n\nthree›").update(s).state.doc.toString()).toBe("*one*\n\n*two*\n\n*three*");
  });
});

describe("D-058(a): unchanged refusals", () => {
  it("math across blocks stays refused", () => {
    expect(docAfter(math, "‹one\n\ntwo›")).toBe(REFUSED);
  });

  it("insertReference across blocks stays refused", () => {
    expect(docAfter((s) => insertReference(s, "x"), "‹one\n\ntwo›")).toBe(REFUSED);
  });

  it("a selection over only a code statement and blank lines stays refused", () => {
    expect(docAfter(bold, "‹\n#set text(size: 12pt)\n\n›")).toBe(REFUSED);
  });

  it("inline raw across one line keeps the single-block path", () => {
    expect(docAfter((s) => toggleMarkup(s, "`", "`"), "a ‹bc› d")).toBe("a `bc` d");
  });
});
