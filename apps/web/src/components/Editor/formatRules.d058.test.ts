import { EditorSelection, EditorState } from "@codemirror/state";
import type { SelectionRange, TransactionSpec } from "@codemirror/state";
import { beforeAll, describe, expect, it } from "vitest";
import { bold, italic, math, setHeading, toggleList, underline } from "./formatCommands";
import type { FormatFn } from "./formatCommands";
import { isRefusal } from "./formatResult";

/**
 * D-058: typst.app's rules unless ours is strictly better. One test per row of
 * the D-058 case table. Notation: « » wrap a selection, ‸ is an empty cursor.
 * "≈" rows (markup or function form allowed) are judged by render: the output
 * is compiled with the Typst CLI's HTML export and compared with the render
 * of the table's canonical output.
 */

function make(text: string): EditorState {
  let doc = "";
  let open = -1;
  const ranges: SelectionRange[] = [];
  for (const ch of text) {
    if (ch === "«") open = doc.length;
    else if (ch === "»") ranges.push(EditorSelection.range(open, doc.length));
    else if (ch === "‸") ranges.push(EditorSelection.cursor(doc.length));
    else doc += ch;
  }
  return EditorState.create({
    doc,
    selection: EditorSelection.create(ranges),
    extensions: [EditorState.allowMultipleSelections.of(true)],
  });
}

interface Outcome {
  kind: "spec" | "null" | "refused";
  reason?: string;
  doc?: string;
  /** The main selection head after the edit. */
  head?: number;
  /** The raw result (to check it is one TransactionSpec). */
  raw: unknown;
}

function run(fn: FormatFn, text: string): Outcome {
  const state = make(text);
  const r = fn(state);
  if (r === null) return { kind: "null", raw: r };
  if (isRefusal(r)) return { kind: "refused", reason: r.reason, raw: r };
  const next = state.update(r as TransactionSpec).state;
  return { kind: "spec", doc: next.doc.toString(), head: next.selection.main.head, raw: r };
}

/** The document after fn, or a marker string when there is no spec. */
function docAfter(fn: FormatFn, text: string): string {
  const o = run(fn, text);
  return o.kind === "spec" ? o.doc! : `<${o.kind}${o.reason ? `: ${o.reason}` : ""}>`;
}

const normal: FormatFn = (s) => setHeading(s, 0);
const bullet: FormatFn = (s) => toggleList(s, "-");

// ------------------------------------------------------------ render (≈ rows)

interface Child {
  stdin: { end(data: string): void };
  stdout: { on(e: "data", cb: (c: Uint8Array) => void): void };
  stderr: { on(e: "data", cb: (c: Uint8Array) => void): void };
  on(e: "close", cb: (code: number | null) => void): void;
}
type Spawn = (cmd: string, args: string[], opts: { stdio: ["pipe", "pipe", "pipe"] }) => Child;
let spawn: Spawn;
let typstBin = "";
const env: Record<string, string | undefined> =
  (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};

beforeAll(async () => {
  const cpName = "node:child_process";
  const fsName = "node:fs";
  spawn = ((await import(/* @vite-ignore */ cpName)) as { spawn: Spawn }).spawn;
  const fs = (await import(/* @vite-ignore */ fsName)) as { existsSync(p: string): boolean };
  typstBin = env.TYPST_BIN ?? "";
  if (!typstBin) {
    for (const dir of (env.PATH ?? "").split(":")) if (dir && fs.existsSync(`${dir}/typst`)) typstBin = `${dir}/typst`;
  }
  if (!typstBin) throw new Error("the Typst CLI was not found: set TYPST_BIN or put typst on PATH (D-058 ≈ rows render)");
});

/** The <body> of the Typst CLI's HTML export, or the diagnostics when it fails. */
function renderHtml(body: string): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(typstBin, ["compile", "--features", "html", "--format", "html", "-", "-"], { stdio: ["pipe", "pipe", "pipe"] });
    const out: Uint8Array[] = [];
    const err: Uint8Array[] = [];
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => err.push(c));
    child.on("close", (code) => {
      const text = (cs: Uint8Array[]) => cs.map((c) => new TextDecoder().decode(c)).join("");
      const html = text(out);
      const m = /<body>([\s\S]*)<\/body>/.exec(html);
      resolve(code === 0 && m ? m[1] : `<compile failed: ${text(err).split("\n").filter((l) => l.startsWith("error")).join("; ")}>`);
    });
    child.stdin.end(body);
  });
}

/** ≈: the output renders exactly as the table's canonical output (suffix: context such as a label to refer to). */
async function expectRendersAs(fn: FormatFn, input: string, canonical: string, suffix = ""): Promise<Outcome> {
  const o = run(fn, input);
  expect(o.kind, o.reason).toBe("spec");
  const [got, want] = await Promise.all([renderHtml(o.doc! + suffix), renderHtml(canonical + suffix)]);
  expect(want.startsWith("<compile failed")).toBe(false);
  expect({ output: o.doc, html: got }).toEqual({ output: o.doc, html: want });
  return o;
}

/** (g): the cursor sits between an empty wrapper's delimiters. */
function expectCursorInEmptyWrapper(o: Outcome): void {
  const before = o.doc!.slice(0, o.head);
  const after = o.doc!.slice(o.head);
  const markup = before.endsWith("*") && after.startsWith("*");
  const fn = before.endsWith("#strong[") && after.startsWith("]");
  expect({ doc: o.doc, head: o.head, between: markup || fn }).toEqual({ doc: o.doc, head: o.head, between: true });
}

// ---------------------------------------------------------------------- (a)

describe("D-058(a)", () => {
  it("bold across two paragraphs wraps each one", () => {
    const o = run(bold, "First paragraph «here.\n\nSecond» paragraph here.");
    expect(o.doc ?? o.kind).toBe("First paragraph *here.*\n\n*Second* paragraph here.");
    // One TransactionSpec (one undo step), not several.
    expect(Array.isArray(o.raw)).toBe(false);
    expect(typeof o.raw === "object" && o.raw !== null && "changes" in o.raw).toBe(true);
  });
  it("bold across two list items wraps each item", () => {
    const o = run(bold, "- «one\n- two»");
    expect(o.doc ?? o.kind).toBe("- *one*\n- *two*");
    expect(Array.isArray(o.raw)).toBe(false);
  });
  it("bold across a heading and a paragraph wraps each", () => {
    const o = run(bold, "= «Title\nBody» text.");
    expect(o.doc ?? o.kind).toBe("= *Title*\n*Body* text.");
    expect(Array.isArray(o.raw)).toBe(false);
  });
  it("bold when every segment is bold unformats all", () => {
    const o = run(bold, "«*a*\n\n*b*»");
    expect(o.doc ?? o.kind).toBe("a\n\nb");
    expect(Array.isArray(o.raw)).toBe(false);
  });
  it("bold when some segments are bold formats the rest", () => {
    const o = run(bold, "«*a*\n\nb»");
    expect(o.doc ?? o.kind).toBe("*a*\n\n*b*");
    expect(Array.isArray(o.raw)).toBe(false);
  });
  it("underline skips a line holding only a code statement", () => {
    const o = run(underline, "«one\n\n#set text(size: 12pt)\n\ntwo»");
    expect(o.doc ?? o.kind).toBe("#underline[one]\n\n#set text(size: 12pt)\n\n#underline[two]");
    expect(Array.isArray(o.raw)).toBe(false);
  });
  it("refuses when one segment is a whole label", () => {
    // The label is a middle segment (a label at either end is trimmed off, D-052(a)).
    expect(run(bold, "«one\n\n<intro>\n\ntwo»").kind).toBe("refused");
  });
  it("refuses when one segment splits an escape", () => {
    expect(run(bold, "«one\n\nprice \\»$5").kind).toBe("refused");
  });
});

// ---------------------------------------------------------------------- (b)

describe("D-058(b)", () => {
  it("Normal text on a heading before #lorem inserts a blank line after it", () => {
    expect(docAfter(normal, "= Introduc‸tion\n#lorem(12)")).toBe("Introduction\n\n#lorem(12)");
  });
  it("Normal text on a heading after #lorem inserts a blank line before it", () => {
    expect(docAfter(normal, "#lorem(5)\n= Ti‸tle")).toBe("#lorem(5)\n\nTitle");
  });
  it("bullet off before #lorem inserts a blank line after the item", () => {
    expect(docAfter(bullet, "- Fir‸st point\n#lorem(8)")).toBe("First point\n\n#lorem(8)");
  });
  it("Normal text on a heading before a #box holding a list inserts a blank line", () => {
    expect(docAfter(normal, "= Ti‸tle\n#box[\n- a\n- b\n]")).toBe("Title\n\n#box[\n- a\n- b\n]");
  });
  it("Normal text on a heading already followed by a blank line adds none", () => {
    expect(docAfter(normal, "= Ti‸tle\n\nBody.")).toBe("Title\n\nBody.");
  });
});

// ---------------------------------------------------------------------- (c)

describe("D-058(c)", () => {
  it("bullet on a heading prefixes the marker", () => {
    expect(docAfter(bullet, "= Ti‸tle\nBody text.")).toBe("- = Title\nBody text.");
  });
});

// ---------------------------------------------------------------------- (d)

describe("D-058(d)", () => {
  it("bold on x in maths uses bold(x)", () => {
    expect(docAfter(bold, "Sum $«x» + y$ done.")).toBe("Sum $bold(x) + y$ done.");
  });
  it("bold again on x inside bold(x) removes it", () => {
    expect(docAfter(bold, "Sum $bold(«x») + y$ done.")).toBe("Sum $x + y$ done.");
  });
  it("bold again on bold(x) removes it", () => {
    expect(docAfter(bold, "Sum $«bold(x)» + y$ done.")).toBe("Sum $x + y$ done.");
  });
  it("italic on x in maths uses italic(x)", () => {
    expect(docAfter(italic, "Sum $«x» + y$ done.")).toBe("Sum $italic(x) + y$ done.");
  });
  it("underline on x in maths uses underline(x)", () => {
    expect(docAfter(underline, "Sum $«x» + y$ done.")).toBe("Sum $underline(x) + y$ done.");
  });
});

// ---------------------------------------------------------------------- (e)

describe("D-058(e)", () => {
  it("bold on a selection starting inside a bold wrapper extends it", () => {
    expect(docAfter(bold, "Some *bold «text* here».")).toBe("Some *bold text here*.");
  });
  it("bold on a selection ending inside a bold wrapper extends it", () => {
    expect(docAfter(bold, "«Some *bold» text* here.")).toBe("*Some bold text* here.");
  });
});

// ---------------------------------------------------------------------- (f)

describe("D-058(f)", () => {
  it("bold on part of inline raw formats the whole raw (≈)", async () => {
    await expectRendersAs(bold, "Use `code «here»` now.", "Use *`code here`* now.");
  });
  it("bold on part of a bare URL formats the whole URL (≈)", async () => {
    // `*` right after a bare URL is part of the URL, so the canonical form is the function form.
    await expectRendersAs(bold, "See https://wiki.exa«mple».com/ops now.", "See #strong[https://wiki.example.com/ops] now.");
  });
  it("bold on part of a reference formats the whole reference (≈)", async () => {
    await expectRendersAs(bold, "see @pl«an» for", "see *@plan* for", '\n\n#set heading(numbering: "1.")\n= Plan <plan>');
  });
});

// ---------------------------------------------------------------------- (g)

describe("D-058(g)", () => {
  it("bold with the cursor touching markup inserts an empty wrapper (≈)", async () => {
    expectCursorInEmptyWrapper(await expectRendersAs(bold, "x ‸_e_ y", "x **_e_ y"));
  });
  it("bold with the cursor between spaces inserts an empty wrapper (≈)", async () => {
    expectCursorInEmptyWrapper(await expectRendersAs(bold, "a ‸ b", "a ** b"));
  });
  it("unchanged (ours): bold inside don't takes the whole word", () => {
    expect(docAfter(bold, "I do‸n't know.")).toBe("I *don't* know.");
  });
  it("unchanged (ours): bold inside नमस्ते takes the whole word", () => {
    expect(docAfter(bold, "नम‸स्ते दुनिया")).toBe("*नमस्ते* दुनिया");
  });
  it("unchanged (ours): italic on _word_ unwraps it", () => {
    expect(docAfter(italic, "A «_word_» here.")).toBe("A word here.");
  });
});

// ---------------------------------------------------------------------- (h)

describe("D-058(h)", () => {
  it("bold in a figure caption formats the word", () => {
    expect(docAfter(bold, "#figure([Box], caption: [A b‸ox])")).toBe("#figure([Box], caption: [A *box*])");
  });
  it("bullet off on a sole list item inside a content block", () => {
    expect(docAfter(bullet, "#text(fill: red)[\n- on f‸oo\n]")).toBe("#text(fill: red)[\non foo\n]");
  });
});

// ------------------------------------------------------------- still refused

describe("D-058 still refused", () => {
  it("bold with the cursor in a code statement's word", () => {
    expect(run(bold, '#set heading(numb‸ering: "1.")').kind).toBe("refused");
  });
  it("bold with the cursor in a label name", () => {
    expect(run(bold, "= Intro <in‸tro>").kind).toBe("refused");
  });
  it("maths on a multi-letter word", () => {
    expect(run(math, "«hello» world").kind).toBe("refused");
  });
  it("bold on a whitespace-only selection", () => {
    expect(run(bold, "a«   »b").kind).toBe("refused");
  });
  it("bold with the cursor on a blank line", () => {
    expect(run(bold, "a\n‸\nb").kind).toBe("refused");
  });
});
