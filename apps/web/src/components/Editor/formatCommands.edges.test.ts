import { EditorSelection, EditorState } from "@codemirror/state";
import type { SelectionRange } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { bold, italic, math, setTextColour, strike, underline } from "./formatCommands";
import type { FormatFn } from "./formatCommands";
import { isRefusal } from "./formatResult";
import { collectErrors, parseTypst } from "./typstSyntax";
import type { TNode } from "./typstSyntax";

/** D-058(d)-(g). Notation: ‹ › a selection, ‸ a cursor. */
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

function render(state: EditorState): string {
  const marks: Array<[number, string]> = [];
  for (const r of state.selection.ranges) {
    if (r.empty) marks.push([r.from, "‸"]);
    else marks.push([r.from, "‹"], [r.to, "›"]);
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

const REFUSED = "REFUSED";

/** The result in marker notation, or REFUSED. */
function run(fn: FormatFn, text: string): string {
  const state = make(text);
  const spec = fn(state);
  if (spec === null) return "NULL";
  if (isRefusal(spec)) return REFUSED;
  return render(state.update(spec).state);
}

function doc(fn: FormatFn, text: string): string {
  return run(fn, text).replace(/[‹›‸]/g, "");
}

/** The text of every strong node (`*…*` or `#strong[…]`) in a document. */
function wrapped(text: string, kind: "Strong" | "Emph" | "strong" | "emph" | "underline"): string[] {
  const out: string[] = [];
  const walk = (n: TNode, parent: TNode | null): void => {
    if (n.kind === kind) {
      const inner = n.children.slice(1, -1);
      out.push(text.slice(inner[0]?.from ?? n.to, inner[inner.length - 1]?.to ?? n.to));
    }
    if (n.kind === "FuncCall" && parent && n.children[0]?.kind === "Ident" && text.slice(n.children[0].from, n.children[0].to) === kind) {
      const block = n.children[n.children.length - 1]!.children.at(-1)!;
      out.push(text.slice(block.from + 1, block.to - 1));
    }
    for (const c of n.children) walk(c, n);
  };
  walk(parseTypst(text), null);
  return out;
}

const clean = (text: string) => expect(collectErrors(parseTypst(text))).toEqual([]);

describe("D-058(d): maths functions", () => {
  it("bold, italic and underline wrap a selection in maths", () => {
    expect(doc(bold, "Sum $‹x› + y$ done.")).toBe("Sum $bold(x) + y$ done.");
    expect(doc(italic, "Sum $‹x› + y$ done.")).toBe("Sum $italic(x) + y$ done.");
    expect(doc(underline, "Sum $‹x› + y$ done.")).toBe("Sum $underline(x) + y$ done.");
  });

  it("keeps the selection on the inner text", () => {
    expect(run(bold, "Sum $‹x› + y$ done.")).toBe("Sum $bold(‹x›) + y$ done.");
  });

  it("wraps several symbols and a multi-letter name", () => {
    expect(doc(bold, "Sum $‹x + y›$ done.")).toBe("Sum $bold(x + y)$ done.");
    expect(doc(bold, "Sum $‹alpha› + y$ done.")).toBe("Sum $bold(alpha) + y$ done.");
  });

  it("pressing again on the inner text or on the whole call unwraps", () => {
    expect(doc(bold, "Sum $bold(‹x›) + y$ done.")).toBe("Sum $x + y$ done.");
    expect(doc(bold, "Sum $‹bold(x)› + y$ done.")).toBe("Sum $x + y$ done.");
    expect(doc(italic, "Sum $italic(‹x›) + y$ done.")).toBe("Sum $x + y$ done.");
    expect(doc(underline, "Sum $‹underline(x)› + y$ done.")).toBe("Sum $x + y$ done.");
  });

  it("a cursor on a one-letter symbol wraps it; a function name is refused", () => {
    expect(doc(bold, "Sum $x‸ + y$ done.")).toBe("Sum $bold(x) + y$ done.");
    expect(run(bold, "Sum $bo‸ld(x)$ done.")).toBe(REFUSED);
  });

  it("does not take a markup wrapper outside the equation for its own", () => {
    expect(doc(bold, "*a $‹x› + y$ b*")).toBe("*a $bold(x) + y$ b*");
  });

  it("other commands keep today's behaviour in maths", () => {
    expect(run(strike, "Sum $‹x› + y$ done.")).toBe(REFUSED);
    expect(run(math, "«hello» world".replace(/[«»]/g, (c) => (c === "«" ? "‹" : "›")))).toBe(REFUSED);
  });
});

describe("D-058(e): a selection partly inside a same-kind wrapper extends it", () => {
  it("extends to the right", () => {
    expect(doc(bold, "Some *bold ‹text* here›.")).toBe("Some *bold text here*.");
  });

  it("extends to the left", () => {
    expect(doc(bold, "‹Some *bold› text* here.")).toBe("*Some bold text* here.");
  });

  it("extends on both sides: two wrappers merge", () => {
    expect(doc(bold, "*a ‹b* and *c› d*")).toBe("*a b and c d*");
  });

  it("a selection covering two separate bold spans merges them into one", () => {
    expect(doc(bold, "‹*a* and *b*›")).toBe("*a and b*");
    expect(doc(bold, "x ‹*a* and *b*› y")).toBe("x *a and b* y");
  });

  it("works for italic, underline and the function form", () => {
    expect(doc(italic, "Some _bold ‹text_ here›.")).toBe("Some _bold text here_.");
    expect(doc(underline, "Some #underline[bold ‹text] here›.")).toBe("Some #underline[bold text here].");
    expect(doc(bold, "Some #strong[bold ‹text] here›.")).toBe("Some *bold text here*.");
  });

  it("leaves a wrapper of another kind alone", () => {
    expect(run(bold, "Some _bold ‹text_ here›.")).toBe(REFUSED);
  });
});

describe("D-058(f): a partial selection in a link, reference or raw snaps to the whole element", () => {
  it("inline raw", () => {
    expect(doc(bold, "Use `code ‹here›` now.")).toBe("Use *`code here`* now.");
  });

  it("a reference", () => {
    expect(doc(bold, "see @pl‹an› for")).toBe("see *@plan* for");
    expect(doc(bold, "see @pl‸an for")).toBe("see *@plan* for");
  });

  it("a bare URL gets the whole URL bold, in the form that does not absorb the star", () => {
    const out = doc(bold, "See https://wiki.exa‹mple›.com/ops now.");
    clean(out);
    expect(wrapped(out, "Strong").concat(wrapped(out, "strong"))).toEqual(["https://wiki.example.com/ops"]);
    expect(out).toBe("See #strong[https://wiki.example.com/ops]; now.");
  });

  it("#link(...)[text]", () => {
    expect(doc(bold, 'Go #link("https://a.b")[some ‹te›xt] now.')).toBe('Go *#link("https://a.b")[some text]* now.');
    expect(doc(bold, 'Go #link("https://a.b")[‹some› text] now.')).toBe('Go *#link("https://a.b")[some text]* now.');
  });

  it("pressing again on the snapped element unwraps", () => {
    expect(doc(bold, "Use *`code ‹here›`* now.")).toBe("Use `code here` now.");
  });

  it("the raw command itself still unwraps from inside", () => {
    expect(doc((s) => bold(s), "a `b‸c` d")).toBe("a *`bc`* d");
  });
});

describe("D-058(g): a bare cursor outside a word inserts an empty wrapper", () => {
  it("next to emphasis markup", () => {
    expect(run(bold, "x ‸_e_ y")).toBe("x #strong[‸]_e_ y");
    expect(run(bold, "x _e_‸ y")).toBe("x _e_#strong[‸] y");
    expect(run(italic, "x ‸_e_ y")).toBe("x #emph[‸]_e_ y");
  });

  it("D-059(f): a cursor touching *e* gets an empty wrapper, never the inner-word target", () => {
    const red = (s: EditorState) => setTextColour(s, "red");
    for (const [name, fn, open] of [
      ["strike", strike, "#strike["],
      ["underline", underline, "#underline["],
      ["setTextColour", red, "#text(fill: red)["],
      ["bold", bold, "#strong["],
    ] as const) {
      expect(run(fn, "x ‸*e* y"), name).toBe(`x ${open}‸]*e* y`);
      expect(run(fn, "x *e*‸ y"), name).toBe(`x *e*${open}‸] y`);
    }
  });

  it("between spaces", () => {
    expect(run(bold, "a ‸ b")).toBe("a #strong[‸] b");
    expect(run(italic, "a ‸ b")).toBe("a #emph[‸] b");
    expect(run(underline, "a ‸ b")).toBe("a #underline[‸] b");
    expect(run((s) => setTextColour(s, "red"), "a ‸ b")).toBe("a #text(fill: red)[‸] b");
  });

  it("the result is valid and compiles to an empty strong", () => {
    const out = doc(bold, "x ‸_e_ y");
    clean(out);
    expect(wrapped(out, "strong")).toEqual([""]);
    expect(wrapped(out, "Emph")).toEqual(["e"]);
  });

  it("inside a word nothing changes", () => {
    expect(doc(bold, "I do‸n't know.")).toBe("I *don't* know.");
    expect(doc(bold, "नम‸स्ते दुनिया")).toBe("*नमस्ते* दुनिया");
    expect(doc(italic, "A ‹_word_› here.")).toBe("A word here.");
    expect(doc(italic, "A _wo‸rd_ here.")).toBe("A word here.");
  });

  it("a blank line is still refused", () => {
    expect(run(bold, "a\n‸\nb")).toBe(REFUSED);
  });
});

describe("unchanged refusals", () => {
  it("code statements, labels, whitespace", () => {
    expect(run(bold, '#set heading(numbering: "1.nu‸mbering")\n')).toBe(REFUSED);
    expect(run(bold, "= Heading <in‸tro>")).toBe(REFUSED);
    expect(run(bold, "a‹ ›b")).toBe(REFUSED);
  });
});
