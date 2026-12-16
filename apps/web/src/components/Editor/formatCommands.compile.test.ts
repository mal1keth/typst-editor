import { EditorSelection, EditorState } from "@codemirror/state";
import type { SelectionRange } from "@codemirror/state";
import { createTypstCompiler, initOptions } from "@myriaddreamin/typst.ts";
import { beforeAll, describe, expect, it } from "vitest";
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
  toggleFunction,
  toggleList,
  toggleMarkup,
  toggleRaw,
  underline,
} from "./formatCommands";
import type { FormatFn } from "./formatCommands";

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

/** Compiles `body` under the header; returns the diagnostics' text ("" when clean). */
async function diagnose(body: string): Promise<string> {
  await compiler.reset();
  compiler.addSource("/main.typ", HEADER + body);
  const res = await compiler.compile({ mainFilePath: "/main.typ", format: 1, diagnostics: "full" });
  // The four Noto Sans files have no math table, so typst.ts reports "no font
  // could be found" for every equation. That is the test set-up, not the
  // command's output, so it is filtered out; every other diagnostic fails.
  const diags = (res.diagnostics ?? []).filter((d) => d.message !== "no font could be found");
  if (diags.length > 0) {
    return diags
      .map((d) => `${d.severity ?? ""} ${d.path ?? ""}${d.range ? ` ${d.range}` : ""}: ${d.message ?? JSON.stringify(d)}`)
      .join("\n");
  }
  if (!res.result || res.result.length === 0) {
    // With only the equation font error, no PDF is produced: that is expected.
    return (res.diagnostics ?? []).length > 0 ? "" : "no compile result";
  }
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
  expect: "compiles" | "null";
}

const FIGURE = "#figure(rect(), caption: [A box]) <box>\n\n";
const ref =
  (label: string): FormatFn =>
  (s) =>
    insertReference(s, label);
const heading =
  (level: 0 | 1 | 2 | 3): FormatFn =>
  (s) =>
    setHeading(s, level);
const list =
  (marker: "-" | "+"): FormatFn =>
  (s) =>
    toggleList(s, marker);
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
  { name: "toggleMarkup with * wraps", input: "a ‹bc› d", cmd: (s) => toggleMarkup(s, "*", "*"), expect: "compiles" },
  { name: "toggleFunction with emph wraps", input: "a ‹bc› d", cmd: (s) => toggleFunction(s, "emph"), expect: "compiles" },

  // D-033 and PR review examples.
  { name: "bold, foo_b‸ar", input: "foo_b‸ar", cmd: bold, expect: "compiles" },
  { name: "italic, my_‹var›_name is refused", input: "my_‹var›_name", cmd: italic, expect: "null" },
  { name: "bold, my_‹var›_name is refused", input: "my_‹var›_name", cmd: bold, expect: "null" },
  { name: "bold, ‹*Note:* see the *appendix*›", input: "‹*Note:* see the *appendix*›", cmd: bold, expect: "compiles" },
  { name: "math, ‹$a$ and $b$› is refused", input: "‹$a$ and $b$›", cmd: math, expect: "null" },
  { name: "math, $(a)$‹ and ›$(b)$ is refused", input: "$(a)$‹ and ›$(b)$", cmd: math, expect: "null" },
  { name: "bold, 2*‸*3 is refused", input: "2*‸*3", cmd: bold, expect: "null" },
  { name: "math, $a$‸$b$ is refused", input: "$a$‸$b$", cmd: math, expect: "null" },
  { name: "bold, foo ‹*b›ar* baz is refused", input: "foo ‹*b›ar* baz", cmd: bold, expect: "null" },
  { name: "bold, _b‸ar_", input: "_b‸ar_", cmd: bold, expect: "compiles" },
  { name: "bold, two paragraphs", input: "‹one two\n\nthree four›", cmd: bold, expect: "compiles" },
  { name: "italic, two paragraphs", input: "‹one two\n\nthree four›", cmd: italic, expect: "compiles" },
  { name: "math, two paragraphs is refused", input: "‹one two\n\nthree four›", cmd: math, expect: "null" },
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
        const before = await diagnose(state.doc.toString());
        expect(before, `the input document must compile cleanly:\n${before}`).toBe("");
        const spec = c.cmd(state);
        if (c.expect === "null") {
          expect(spec).toBeNull();
          return;
        }
        expect(spec).not.toBeNull();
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
        expect(spec).not.toBeNull();
        const after = state.update(spec!).state.doc.toString();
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
