import { EditorSelection, EditorState } from "@codemirror/state";
import type { SelectionRange } from "@codemirror/state";
import { createTypstCompiler, initOptions } from "@myriaddreamin/typst.ts";
import { beforeAll, describe, expect, it } from "vitest";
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
  toggleFunction,
  toggleList,
  toggleMarkup,
  toggleRaw,
  underline,
} from "./formatCommands";
import type { FormatFn, HeadingLevel } from "./formatCommands";
import { findLabels } from "@/lib/references";
import { isRefusal } from "./formatResult";

/**
 * D-036: every case runs a command on an input document and compiles the
 * input and the output with the real Typst compiler (the typst.ts web
 * compiler, as the editor's worker uses it). Notation: ‹ › a selection,
 * ‸ a cursor.
 */

// apps/web has no @types/node, so the Node built-ins are loaded through a
// variable specifier and a minimal local type.
interface NodeApi {
  readFileSync(file: URL | string): Uint8Array;
  createRequire(url: string): { resolve(id: string): string };
}
async function nodeApi(): Promise<NodeApi> {
  const fsName = "node:fs";
  const moduleName = "node:module";
  const fs = (await import(/* @vite-ignore */ fsName)) as Pick<NodeApi, "readFileSync">;
  const mod = (await import(/* @vite-ignore */ moduleName)) as Pick<NodeApi, "createRequire">;
  return { readFileSync: fs.readFileSync, createRequire: mod.createRequire };
}
const HEADER = '#set text(font: "Noto Sans")\n';

type Compiler = ReturnType<typeof createTypstCompiler>;
let compiler: Compiler;

beforeAll(async () => {
  const node = await nodeApi();
  const req = node.createRequire(import.meta.url);
  const wasm = node.readFileSync(req.resolve("@myriaddreamin/typst-ts-web-compiler/pkg/typst_ts_web_compiler_bg.wasm"));
  const fonts = ["Regular", "Bold", "Italic", "BoldItalic"].map(
    (s) => new Uint8Array(node.readFileSync(new URL(`../../../public/fonts/typst/NotoSans-${s}.ttf`, import.meta.url))),
  );
  compiler = createTypstCompiler();
  await compiler.init({
    getModule: () => wasm,
    // assets: false stops typst.ts fetching its default fonts: no network.
    beforeBuild: [initOptions.loadFonts(fonts, { assets: false })],
  });
}, 60_000);

const SENTINEL = "SENTINEL-d036";

/**
 * Compiles `body` under the header; returns the diagnostics' text ("" when
 * clean). A `#context panic(...)` line is appended (M-2): typst.ts reports
 * warnings only when a compile fails, and a document that a comment silently
 * truncated never reaches the panic. So a clean body gives exactly the panic.
 */
async function diagnose(body: string): Promise<string> {
  await compiler.reset();
  compiler.addSource("/main.typ", `${HEADER}${body}\n#context panic("${SENTINEL}")\n`);
  const res = await compiler.compile({ mainFilePath: "/main.typ", format: 1, diagnostics: "full" });
  const all = res.diagnostics ?? [];
  // The four Noto Sans files have no math table, so typst.ts reports "no font
  // could be found" for every equation (D-036). That error stops layout, so the
  // panic is not reached either. Every other diagnostic fails.
  const noMathFont = all.some((d) => d.message === "no font could be found");
  const isSentinel = (d: (typeof all)[number]) => (d.message ?? "").includes(SENTINEL);
  const diags = all.filter((d) => d.message !== "no font could be found" && !isSentinel(d));
  if (diags.length > 0) {
    return diags
      .map((d) => `${d.severity ?? ""} ${d.path ?? ""}${d.range ? ` ${d.range}` : ""}: ${d.message ?? JSON.stringify(d)}`)
      .join("\n");
  }
  if (!noMathFont && !all.some(isSentinel)) return "the end of the document was never reached (silent truncation)";
  return "";
}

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

interface Case {
  name: string;
  input: string;
  cmd: FormatFn;
  /** "either": a refusal, or an output that compiles (M-3). */
  expect: "compiles" | "null" | "refused" | "either";
  /** The input itself warns (D-033 example "2**3": "no text within stars"); only the output is checked. */
  inputWarns?: true;
}

const FIGURE = "#figure(rect(), caption: [A box]) <box>\n\n";
const ref =
  (label: string): FormatFn =>
  (s) =>
    insertReference(s, label);
const heading =
  (level: HeadingLevel): FormatFn =>
  (s) =>
    setHeading(s, level);
const list =
  (marker: "-" | "+"): FormatFn =>
  (s) =>
    toggleList(s, marker);
const font: FormatFn = (s) => setFont(s, "Noto Sans");
const colour =
  (c: (typeof TYPST_COLOURS)[number]): FormatFn =>
  (s) =>
    setTextColour(s, c);

const cases: Case[] = [
  // Cursor in a plain word, a snake_case word and a Devanagari word.
  { name: "bold, cursor in a plain word", input: "a wo‸rd b", cmd: bold, expect: "compiles" },
  { name: "italic, cursor in a plain word", input: "a wo‸rd b", cmd: italic, expect: "compiles" },
  { name: "underline, cursor in a plain word", input: "a wo‸rd b", cmd: underline, expect: "compiles" },
  { name: "highlight, cursor in a plain word", input: "a wo‸rd b", cmd: highlight, expect: "compiles" },
  { name: "bold, cursor in a snake_case word", input: "a foo_b‸ar b", cmd: bold, expect: "compiles" },
  { name: "italic, cursor in a snake_case word", input: "a foo_b‸ar b", cmd: italic, expect: "compiles" },
  { name: "underline, cursor in a snake_case word", input: "a foo_b‸ar b", cmd: underline, expect: "compiles" },
  { name: "highlight, cursor in a snake_case word", input: "a foo_b‸ar b", cmd: highlight, expect: "compiles" },
  { name: "bold, cursor in a Devanagari word", input: "a कि‸ताब b", cmd: bold, expect: "compiles" },
  { name: "italic, cursor in a Devanagari word", input: "a कि‸ताब b", cmd: italic, expect: "compiles" },
  { name: "underline, cursor in a Devanagari word", input: "a कि‸ताब b", cmd: underline, expect: "compiles" },
  { name: "highlight, cursor in a Devanagari word", input: "a कि‸ताब b", cmd: highlight, expect: "compiles" },

  // Selections inside a sentence and inside a word.
  { name: "bold, selection in a sentence", input: "The ‹quick brown› fox", cmd: bold, expect: "compiles" },
  { name: "italic, selection in a sentence", input: "The ‹quick brown› fox", cmd: italic, expect: "compiles" },
  { name: "underline, selection in a sentence", input: "The ‹quick brown› fox", cmd: underline, expect: "compiles" },
  { name: "highlight, selection in a sentence", input: "The ‹quick brown› fox", cmd: highlight, expect: "compiles" },
  { name: "bold, selection inside a word", input: "my‹var›name", cmd: bold, expect: "compiles" },
  { name: "italic, selection inside a word", input: "my‹var›name", cmd: italic, expect: "compiles" },
  { name: "underline, selection inside a word", input: "my‹var›name", cmd: underline, expect: "compiles" },
  { name: "bold unwraps a bold selection", input: "a *‹bc›* d", cmd: bold, expect: "compiles" },
  { name: "italic unwraps an italic selection", input: "a _‹bc›_ d", cmd: italic, expect: "compiles" },

  // Other function wrappers.
  { name: "strike, selection", input: "a ‹bc› d", cmd: strike, expect: "compiles" },
  { name: "superscript, selection", input: "x‹2›", cmd: superscript, expect: "compiles" },
  { name: "subscript, selection", input: "x‹2›", cmd: subscript, expect: "compiles" },
  { name: "smallCaps, selection", input: "a ‹bc› d", cmd: smallCaps, expect: "compiles" },
  { name: "math, selection", input: "a ‹x› b", cmd: math, expect: "compiles" },
  { name: "math, cursor outside a word", input: "a ‸ b", cmd: math, expect: "compiles" },
  // D-047(b): an empty bold or italic is #strong[] / #emph[], which compiles without the "no text within" warning.
  { name: "bold, cursor outside a word (D-047(b))", input: "a ‸ b", cmd: bold, expect: "compiles" },
  { name: "italic, cursor outside a word (D-047(b))", input: "a ‸ b", cmd: italic, expect: "compiles" },
  // D-047(a): a heading or bullet on a blank line between paragraphs.
  { name: "setHeading 1 on a blank line between paragraphs (D-047(a))", input: "a\n‸\nb", cmd: (s) => setHeading(s, 1), expect: "compiles" },
  { name: "toggleList on a blank line between paragraphs (D-047(a))", input: "a\n‸\nb", cmd: (s) => toggleList(s, "-"), expect: "compiles" },
  // V-07 fuzz #1802 and #51: the close ends like the selection.
  { name: "highlight over tem[0] in a list item (fuzz #1802)", input: "+ i‹tem[0]›", cmd: highlight, expect: "compiles" },
  { name: "bold over a selection ending in ; (fuzz #51)", input: "usr/bi‹n / _e_ /\n- ;›", cmd: bold, expect: "either" },
  { name: "toggleMarkup with * wraps", input: "a ‹bc› d", cmd: (s) => toggleMarkup(s, "*", "*"), expect: "compiles" },
  { name: "toggleFunction with emph wraps", input: "a ‹bc› d", cmd: (s) => toggleFunction(s, "emph"), expect: "compiles" },

  // D-033 and PR review examples.
  { name: "bold, foo_b‸ar", input: "foo_b‸ar", cmd: bold, expect: "compiles" },
  { name: "italic, my_‹var›_name is refused", input: "my_‹var›_name", cmd: italic, expect: "refused" },
  { name: "bold, my_‹var›_name is refused", input: "my_‹var›_name", cmd: bold, expect: "refused" },
  { name: "bold, ‹*Note:* see the *appendix*›", input: "‹*Note:* see the *appendix*›", cmd: bold, expect: "compiles" },
  { name: "math, ‹$a$ and $b$› is refused", input: "‹$a$ and $b$›", cmd: math, expect: "refused" },
  { name: "math, $(a)$‹ and ›$(b)$ is refused", input: "$(a)$‹ and ›$(b)$", cmd: math, expect: "refused" },
  { name: "bold, 2*‸*3 removes the empty strong", input: "2*‸*3", cmd: bold, expect: "compiles", inputWarns: true },
  { name: "math, $a$‸$b$ inserts an empty equation", input: "$a$‸$b$", cmd: math, expect: "compiles" },
  { name: "bold, foo ‹*b›ar* baz is a no-op: the union is the wrapper (D-058(e))", input: "foo ‹*b›ar* baz", cmd: bold, expect: "null" },
  { name: "bold, _b‸ar_", input: "_b‸ar_", cmd: bold, expect: "compiles" },
  { name: "bold, two paragraphs (D-058(a))", input: "‹one two\n\nthree four›", cmd: bold, expect: "compiles" },
  { name: "italic, two paragraphs (D-058(a))", input: "‹one two\n\nthree four›", cmd: italic, expect: "compiles" },
  { name: "math, two paragraphs of one-letter words (D-048(a))", input: "‹a b\n\nc d›", cmd: math, expect: "refused" },
  { name: "bold, selection containing bold markup", input: "‹a *b* c›", cmd: bold, expect: "compiles" },
  { name: "italic, selection containing italic markup", input: "‹a _b_ c›", cmd: italic, expect: "compiles" },
  { name: "bold, snake_case selection", input: "a ‹foo_bar› b", cmd: bold, expect: "compiles" },
  { name: "bold, wrapper after bold text with punctuation", input: "(*‹bc›*)", cmd: bold, expect: "compiles" },

  // setHeading 0 to 3 on plain and heading lines.
  { name: "setHeading 1 on a plain line", input: "he‸llo", cmd: heading(1), expect: "compiles" },
  { name: "setHeading 2 on a plain line", input: "he‸llo", cmd: heading(2), expect: "compiles" },
  { name: "setHeading 3 on a plain line", input: "he‸llo", cmd: heading(3), expect: "compiles" },
  { name: "setHeading 0 on a plain line is a no-op", input: "he‸llo", cmd: heading(0), expect: "null" },
  { name: "setHeading 0 on a heading line", input: "== he‸llo", cmd: heading(0), expect: "compiles" },
  { name: "setHeading 1 on a heading line", input: "== he‸llo", cmd: heading(1), expect: "compiles" },
  { name: "setHeading 3 on a heading line", input: "= he‸llo", cmd: heading(3), expect: "compiles" },
  { name: "setHeading 2 over several lines", input: "‹one\ntwo›", cmd: heading(2), expect: "compiles" },

  // toggleList on and off.
  { name: "toggleList - on", input: "‹one\ntwo›", cmd: list("-"), expect: "compiles" },
  { name: "toggleList - off", input: "‹- one\n- two›", cmd: list("-"), expect: "compiles" },
  { name: "toggleList + on", input: "‹one\ntwo›", cmd: list("+"), expect: "compiles" },
  { name: "toggleList + off", input: "‹+ one\n+ two›", cmd: list("+"), expect: "compiles" },
  { name: "toggleList - converts a + list", input: "‹+ one\n+ two›", cmd: list("-"), expect: "compiles" },

  // toggleRaw.
  { name: "toggleRaw inline wrap", input: "a ‹bc› d", cmd: toggleRaw, expect: "compiles" },
  { name: "toggleRaw inline unwrap", input: "a `‹bc›` d", cmd: toggleRaw, expect: "compiles" },
  { name: "toggleRaw multi-line fence", input: "‹a\nb›", cmd: toggleRaw, expect: "compiles" },
  { name: "toggleRaw multi-line unfence", input: "```\n‹a\nb›\n```", cmd: toggleRaw, expect: "compiles" },

  { name: "heading 6", input: "a‸ b", cmd: heading(6), expect: "compiles" },
  // setFont wrap, replace and rule.
  { name: "setFont wraps a selection", input: "a ‹bc› d", cmd: font, expect: "compiles" },
  { name: "setFont adds a rule at a cursor", input: "= T\na b‸c d", cmd: font, expect: "compiles" },
  { name: "setFont inside a code block", input: "#let a = {\n  ‸1\n}", cmd: font, expect: "compiles" },
  // setTextColour wrap and replace.
  { name: "setTextColour wraps a selection", input: "a ‹bc› d", cmd: colour("red"), expect: "compiles" },
  { name: "setTextColour wraps the word at a cursor", input: "a b‸c d", cmd: colour("blue"), expect: "compiles" },
  { name: "setTextColour replaces a colour", input: "#text(fill: red)[‹bc›]", cmd: colour("green"), expect: "compiles" },
  { name: "setTextColour replaces a colour at a cursor", input: "#text(fill: red)[b‸c]", cmd: colour("purple"), expect: "compiles" },

  // insertReference.
  { name: "insertReference after a space", input: FIGURE + "see ‸", cmd: ref("box"), expect: "compiles" },
  { name: "insertReference inside a word", input: FIGURE + "hel‸lo", cmd: ref("box"), expect: "compiles" },
  { name: "insertReference right after a typed @", input: FIGURE + "see @‸", cmd: ref("box"), expect: "compiles" },
  { name: "insertReference replacing a selection", input: FIGURE + "see ‹this› now", cmd: ref("box"), expect: "compiles" },

  // I-A: bold next to "/" never makes a comment.
  { name: "bold, and/‹or›", input: "Pay and/‹or› cash.\n\n= Next", cmd: bold, expect: "compiles" },
  { name: "bold, ‹and›/or", input: "Pay ‹and›/or cash.", cmd: bold, expect: "compiles" },
  { name: "bold, /‹usr›/bin", input: "see /‹usr›/bin now", cmd: bold, expect: "compiles" },
  { name: "bold, cursor in and/o‸r", input: "Pay and/o‸r cash.", cmd: bold, expect: "compiles" },
  { name: "bold, ‹/usr/bin›", input: "see ‹/usr/bin› now", cmd: bold, expect: "compiles" },
  { name: "bold, ‹src/›", input: "see ‹src/› now", cmd: bold, expect: "compiles" },
  { name: "bold, empty pair after km/", input: "5 km/‸ now", cmd: bold, expect: "compiles" },
  { name: "italic, and/‹or›", input: "Pay and/‹or› cash.", cmd: italic, expect: "compiles" },

  // I-B: function wrappers followed by .x, ( or [.
  { name: "underline, ‹config›.yaml", input: "edit ‹config›.yaml now", cmd: underline, expect: "compiles" },
  { name: "underline, cursor in e.g.", input: "e‸.g. this", cmd: underline, expect: "compiles" },
  { name: "underline, Node.‹js›", input: "use Node.‹js› here", cmd: underline, expect: "compiles" },
  { name: "highlight, ‹init›()", input: "call ‹init›() first", cmd: highlight, expect: "compiles" },
  { name: "underline, ‹item›[0]", input: "read ‹item›[0] here", cmd: underline, expect: "compiles" },
  { name: "bold, ‹config›.yaml", input: "edit ‹config›.yaml now", cmd: bold, expect: "compiles" },
  { name: "bold, ‹init›()", input: "call ‹init›() first", cmd: bold, expect: "compiles" },
  { name: "bold, ‹item›[0]", input: "read ‹item›[0] here", cmd: bold, expect: "compiles" },
  { name: "bold, my‹var›.name", input: "my‹var›.name", cmd: bold, expect: "compiles" },
  { name: "colour, ‹user›(s)", input: "the ‹user›(s) here", cmd: colour("red"), expect: "compiles" },
  { name: "colour, cursor in con‸fig.yaml", input: "con‸fig.yaml", cmd: colour("blue"), expect: "compiles" },

  // I-C: colour goes through the same validation.
  { name: "colour, cursor in foo_b‸ar", input: "a foo_b‸ar b", cmd: colour("red"), expect: "compiles" },
  { name: "colour, foo_‹bar› is refused", input: "a foo_‹bar› b", cmd: colour("red"), expect: "refused" },
  { name: "colour, cursor in 2‸*3 is refused", input: "a 2‸*3 b", cmd: colour("red"), expect: "refused" },
  { name: "colour, a #emph[‹b] c› is refused", input: "a #emph[‹b] c›", cmd: colour("red"), expect: "refused" },

  // M-1: bold and italic toggle off next to punctuation.
  { name: "bold off before a danda", input: "यह *कि‸ताब*। है", cmd: bold, expect: "compiles" },
  { name: "bold off before an em dash", input: "a *wo‸rd*— next", cmd: bold, expect: "compiles" },
  { name: "bold off before an ellipsis", input: "a *wo‸rd*… next", cmd: bold, expect: "compiles" },
  { name: "bold off before a percent sign", input: "*5‸0*% off", cmd: bold, expect: "compiles" },
  { name: "bold off before a hyphen", input: "a *wo‸rd*-based", cmd: bold, expect: "compiles" },
  { name: "italic off before an em dash", input: "a _wo‸rd_— next", cmd: italic, expect: "compiles" },

  // M-7: the bar's own function form toggles off.
  { name: "bold off on #strong[‹x›];", input: "a #strong[‹x›]; b", cmd: bold, expect: "compiles" },
  { name: "bold off on #strong[x‸]", input: "a #strong[x‸] b", cmd: bold, expect: "compiles" },
  { name: "bold off on my#strong[v‸ar];name", input: "my#strong[v‸ar];name", cmd: bold, expect: "compiles" },
  { name: "italic off on #emph[‹x›];", input: "a #emph[‹x›]; b", cmd: italic, expect: "compiles" },

  // M-3: line commands and wraps on bullets and headings.
  { name: "setHeading 1 on two bullets", input: "‹- a\n- b›", cmd: heading(1), expect: "either" },
  { name: "setHeading 2 on a heading and a bullet", input: "‹= a\n- b›", cmd: heading(2), expect: "either" },
  { name: "setHeading 0 on a bullet and a heading", input: "‹- a\n= b›", cmd: heading(0), expect: "either" },
  { name: "toggleList - on a bullet and a heading", input: "‹- a\n= b›", cmd: list("-"), expect: "either" },
  { name: "toggleList + on two headings", input: "‹= a\n= b›", cmd: list("+"), expect: "either" },
  { name: "toggleList - on mixed lines", input: "‹- a\n\n= b\n+ c›", cmd: list("-"), expect: "either" },
  { name: "setHeading 1 on mixed lines", input: "‹- a\n\n= b\n+ c›", cmd: heading(1), expect: "either" },
  { name: "bold on two bullets (D-058(a))", input: "‹- a\n- b›", cmd: bold, expect: "compiles" },
  { name: "italic on two bullets (D-058(a))", input: "‹- a\n- b›", cmd: italic, expect: "compiles" },
  { name: "bold on a heading line with its marker (D-052(a))", input: "‹= Intro›", cmd: bold, expect: "compiles" },
  { name: "bold on a term line with its marker (not a D-052(a) marker)", input: "‹/ Term: def›", cmd: bold, expect: "refused" },

  // D-044: real failures from the first fuzz run.
  { name: "subscript keeps the ; after a word", input: "= नमस्ते‸snake_case_word;", cmd: subscript, expect: "either" },
  { name: "italic in an @ref takes the whole reference (D-058(f))", input: FIGURE + "see @bo‸x here", cmd: italic, expect: "compiles" },
  {
    name: "insertReference over part of #emph[e]; is refused",
    input: FIGURE + "a #em‹ph[e];› b",
    cmd: ref("box"),
    expect: "refused",
  },
  { name: "math on snake_case_word is refused", input: ", snake_case‸_word", cmd: math, expect: "refused" },
  { name: "math on foo_bar is refused", input: "typst foo‸_bar usr", cmd: math, expect: "refused" },
  { name: "math on x wraps", input: "a ‸x b", cmd: math, expect: "compiles" },
  { name: "bold splitting a grapheme is refused", input: "नमस्त‹े›", cmd: bold, expect: "refused" },

  // X-02 (D-048): the third review's classes.
  ...[bold, italic, underline, colour("red")].map(
    (cmd, i): Case => ({
      name: `triple-clicked paragraph, ${["bold", "italic", "underline", "red"][i]!}`,
      input: "‹First paragraph.\n›\nSecond paragraph.",
      cmd,
      expect: "compiles",
    }),
  ),
  { name: "bold on a blank line is refused", input: "a\n\n‸\n\nb", cmd: bold, expect: "refused" },
  { name: "bold across two bullets wraps each (D-058(a))", input: "- it‹em one\n- item› two", cmd: bold, expect: "compiles" },
  { name: "bold across two headings wraps each (D-058(a))", input: "= Ab‹c\n= De›f", cmd: bold, expect: "compiles" },
  { name: "bold over a #set line skips it (D-058(a))", input: "‹#set text(size: 20pt)\nBig› text here.", cmd: bold, expect: "compiles" },
  { name: "underline over a #show line skips it (D-058(a))", input: '‹#show "XX": "YY"\nXX›', cmd: underline, expect: "compiles" },
  {
    name: "bold on a heading with its label",
    input: '#set heading(numbering: "1.")\n= ‹Introduction <intro>›\nSee @intro.',
    cmd: bold,
    expect: "compiles",
  },
  {
    name: "red on a heading with its label",
    input: '#set heading(numbering: "1.")\n= ‹Introduction <intro>›\nSee @intro.',
    cmd: colour("red"),
    expect: "compiles",
  },
  {
    name: "setHeading 0 on a labelled, referenced heading is refused",
    input: '#set heading(numbering: "1.")\n= Intro‸ <intro>\n\nSee @intro.',
    cmd: heading(0),
    expect: "refused",
  },
  { name: "bold on a triple-clicked list item (D-052(a))", input: "‹- buy milk\n›- eggs", cmd: bold, expect: "compiles" },
  { name: "toggleList on a #set line is refused", input: "#set text(red)‸\n\nb", cmd: list("-"), expect: "refused" },

  // Y-02 (D-053, I-5): content blocks are block containers.
  {
    name: "bold across two bullets inside #[…] wraps each (D-058(a))",
    input: "#[\n#set text(size: 9pt)\n- Buy mi‹lk\n- Call› the bank\n- Pay rent\n]",
    cmd: bold,
    expect: "compiles",
  },
  { name: "red across numbered items inside #[…] wraps each (D-058(a))", input: "#[\n+ First st‹ep\n+ Second› step\n]", cmd: colour("red"), expect: "compiles" },
  { name: "bold across headings inside #[…] wraps each (D-058(a))", input: "#[\n= Ab‹c\n= De›f\n]", cmd: bold, expect: "compiles" },
  {
    name: "Normal text on a heading inside #[…] joining a paragraph is refused",
    input: "#[\n#set text(size: 9pt)\n= Not‸es\nSome body text.\n]",
    cmd: heading(0),
    expect: "refused",
  },
  { name: "Normal text on a heading inside #[…] before a blank line", input: "#[\n= Not‸es\n\nSome body text.\n]", cmd: heading(0), expect: "compiles" },
  { name: "numbered list off on a nested item inside #[…] is refused", input: "#[\n+ one\n  + ne‸sted\n+ two\n]", cmd: list("+"), expect: "refused" },
  { name: "bold on a whole #text(fill: red)[- a\\n- b] is refused", input: "‹#text(fill: red)[- a\n- b]›", cmd: bold, expect: "refused" },
  { name: "bold on a word in #text(fill: red)[- a\\n- b]", input: "#text(fill: red)[- ‹a›\n- b]", cmd: bold, expect: "compiles" },
  { name: "bold on a triple-clicked item in #text(fill: red)[…]", input: "#text(fill: red)[\n‹- a\n›- b\n]", cmd: bold, expect: "compiles" },
  { name: "bold on a word in a bullet inside #[…]", input: "#[\n- Buy ‹milk›\n]", cmd: bold, expect: "compiles" },

  // Y-02 (D-054(a)): quotes and element show rules no longer refuse.
  { name: "bold on team in team's", input: "the ‹team›'s plan", cmd: bold, expect: "compiles" },
  { name: "bold on a word inside double quotes", input: 'a "‹customer› retention" plan', cmd: bold, expect: "compiles" },
  { name: "bold on a word inside single quotes", input: "say '‹hello›' now", cmd: bold, expect: "compiles" },
  { name: "bold on don in don't", input: "I ‹don›'t know", cmd: bold, expect: "compiles" },
  { name: "italic under #show emph: strong", input: "#show emph: strong\n\nwo‸rd", cmd: italic, expect: "compiles" },
];

describe("format commands compile with the real Typst compiler (D-036)", () => {
  it("has at least 45 cases", () => {
    expect(cases.length + TYPST_COLOURS.length).toBeGreaterThanOrEqual(45);
  });

  for (const c of cases) {
    it(
      `${c.name} (${c.expect})`,
      async () => {
        const state = make(c.input);
        if (!c.inputWarns) {
          const before = await diagnose(state.doc.toString());
          expect(before, `the input document must compile cleanly:\n${before}`).toBe("");
        }
        const spec = c.cmd(state);
        if (c.expect === "null") {
          expect(spec).toBeNull();
          return;
        }
        if (c.expect === "refused") {
          expect(spec).toMatchObject({ refused: true });
          return;
        }
        expect(spec).not.toBeNull();
        if (isRefusal(spec)) {
          expect(c.expect, `refused: ${spec.reason}`).toBe("either");
          return;
        }
        const after = state.update(spec!).state.doc.toString();
        const diag = await diagnose(after);
        expect(diag, `output ${JSON.stringify(after)} must compile cleanly:\n${diag}`).toBe("");
      },
      20_000,
    );
  }

  for (const name of TYPST_COLOURS) {
    it(
      `setTextColour ${name} compiles (compiles)`,
      async () => {
        const state = make("a ‹bc› d");
        const spec = setTextColour(state, name);
        if (spec === null || isRefusal(spec)) throw new Error(`expected a spec, got ${JSON.stringify(spec)}`);
        const after = state.update(spec).state.doc.toString();
        const diag = await diagnose(after);
        expect(diag, `output ${JSON.stringify(after)} must compile cleanly:\n${diag}`).toBe("");
      },
      20_000,
    );
  }

  it(
    "findLabels sees the label of a figure that compiles",
    async () => {
      const doc = FIGURE + "see @box";
      expect(await diagnose(doc)).toBe("");
      expect(findLabels(doc)).toEqual(["box"]);
    },
    20_000,
  );
});
