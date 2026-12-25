import { EditorSelection, EditorState } from "@codemirror/state";
import type { TransactionSpec } from "@codemirror/state";
import { createTypstCompiler, initOptions } from "@myriaddreamin/typst.ts";
import { beforeAll, expect, it } from "vitest";
import * as commands from "./formatCommands";
import { collectComments, leaves, parseTypst } from "./typstSyntax";

/**
 * D-043: seeded fuzz test. Random documents, selections and commands; every
 * spec a command returns must compile cleanly and keep the visible text.
 * Results are treated generically: null, { refused: true } or a spec.
 */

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
const SEED = 20261216;
const CASES = 2500;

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
    beforeBuild: [initOptions.loadFonts(fonts, { assets: false })],
  });
}, 60_000);

/** Diagnostics text for `body` under the header; "" when clean. */
async function diagnose(body: string): Promise<string> {
  await compiler.reset();
  compiler.addSource("/main.typ", HEADER + body);
  const res = await compiler.compile({ mainFilePath: "/main.typ", format: 1, diagnostics: "full" });
  const diags = (res.diagnostics ?? []).filter((d) => d.message !== "no font could be found");
  if (diags.length > 0) {
    return diags
      .map((d) => `${d.severity ?? ""} ${d.path ?? ""}${d.range ? ` ${d.range}` : ""}: ${d.message ?? JSON.stringify(d)}`)
      .join("\n");
  }
  return "";
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = mulberry32(SEED);
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
const int = (n: number): number => Math.floor(rand() * n);

const FRAGMENTS = [
  "hello", "world", "typst", "editor", "alpha", "beta",
  "नमस्ते", "किताब", "हिन्दी", "भाषा",
  "foo_bar", "snake_case_word", "my_var_2",
  "/", ".", ",", ";", ":", "-", "—", "…", "%", "।",
  "https://x.example/a_b",
  "usr/bin", "config.yaml", "init()", "item[0]",
  "*b*", "_e_", "$x$", "`c`", "#strong[s]", "#emph[e];",
];
const PREFIXES = ["", "", "", "- ", "+ ", "= "];

function genDoc(): string {
  const lines = 1 + int(4);
  const out: string[] = [];
  for (let l = 0; l < lines; l++) {
    const n = 1 + int(6);
    const parts: string[] = [];
    for (let i = 0; i < n; i++) parts.push(pick(FRAGMENTS));
    out.push(pick(PREFIXES) + parts.join(rand() < 0.8 ? " " : ""));
  }
  return out.join("\n");
}

function isSurrogateSplit(doc: string, pos: number): boolean {
  if (pos <= 0 || pos >= doc.length) return false;
  const a = doc.charCodeAt(pos - 1);
  const b = doc.charCodeAt(pos);
  return a >= 0xd800 && a <= 0xdbff && b >= 0xdc00 && b <= 0xdfff;
}

function genSelection(doc: string): { anchor: number; head: number } {
  const pos = (): number => {
    for (;;) {
      const p = int(doc.length + 1);
      if (!isSurrogateSplit(doc, p)) return p;
    }
  };
  if (rand() < 0.4) {
    const p = pos();
    return { anchor: p, head: p };
  }
  const a = pos();
  const b = pos();
  return rand() < 0.5 ? { anchor: Math.min(a, b), head: Math.max(a, b) } : { anchor: Math.max(a, b), head: Math.min(a, b) };
}

type Cmd = { name: string; run: (s: EditorState) => unknown; reference: boolean; inside?: boolean };
/** D-045 (b): formatting commands also keep the whole-document visible text. */
const FORMATTING = new Set(["bold", "italic", "underline", "strike", "highlight", "superscript", "subscript", "smallCaps", "setTextColour", "setFont", "setHeading", "toggleList"]);
const anyCmds = commands as unknown as Record<string, unknown>;
const call = (name: string, ...args: unknown[]) => (s: EditorState) => (anyCmds[name] as (...a: unknown[]) => unknown)(s, ...args);

function genCommand(): Cmd {
  const c = genCommandRaw();
  c.inside =
    FORMATTING.has(c.name.split("(")[0]) ||
    c.name.startsWith("toggleFunction(") ||
    c.name === 'toggleMarkup("*")' ||
    c.name === 'toggleMarkup("_")';
  return c;
}

function genCommandRaw(): Cmd {
  const simple = ["bold", "italic", "underline", "strike", "highlight", "superscript", "subscript", "smallCaps", "math"];
  const kinds = [...simple, "toggleMarkup", "toggleFunction", "setTextColour", "setFont", "setHeading", "toggleList", "toggleRaw", "insertReference"];
  const kind = pick(kinds);
  switch (kind) {
    case "toggleMarkup": {
      const m = pick(["*", "_", "$"]);
      return { name: `toggleMarkup(${JSON.stringify(m)})`, run: call("toggleMarkup", m, m), reference: false };
    }
    case "toggleFunction": {
      const f = pick(["underline", "strike", "highlight", "super", "sub", "smallcaps"]);
      return { name: `toggleFunction(${JSON.stringify(f)})`, run: call("toggleFunction", f), reference: false };
    }
    case "setTextColour": {
      const c = pick(commands.TYPST_COLOURS);
      return { name: `setTextColour(${c})`, run: call("setTextColour", c), reference: false };
    }
    case "setFont":
      return { name: "setFont", run: call("setFont", "Noto Sans"), reference: false };
    case "setHeading": {
      const l = pick([0, 1, 2, 3, 4, 5, 6]);
      return { name: `setHeading(${l})`, run: call("setHeading", l), reference: false };
    }
    case "toggleList": {
      const m = pick(["-", "+"]);
      return { name: `toggleList(${JSON.stringify(m)})`, run: call("toggleList", m), reference: false };
    }
    case "toggleRaw":
      return { name: "toggleRaw", run: call("toggleRaw"), reference: false };
    case "insertReference": {
      const label = pick(["box", "box", null]);
      return { name: `insertReference(${JSON.stringify(label)})`, run: call("insertReference", label), reference: true };
    }
    default:
      return { name: kind, run: (s) => (anyCmds[kind] as (s: EditorState) => unknown)(s), reference: false };
  }
}

const VISIBLE = new Set(["Text", "SmartQuote", "Shorthand", "Escape", "MathText", "MathIdent", "RawTrimmed", "Link", "Ref"]);
/** D-058(d): `bold(`, `italic(`, `underline(` in maths is formatting, not text (SWARM-PATCH(Q-04): oracle follows the new behaviour). */
const isMathStyleCallee = (doc: string, l: { kind: string; from: number; to: number }): boolean =>
  l.kind === "MathIdent" && /^(?:bold|italic|underline)$/.test(doc.slice(l.from, l.to)) && doc[l.to] === "(";
function visibleText(doc: string): string {
  const root = parseTypst(doc);
  const comments = collectComments(root);
  let out = "";
  for (const l of leaves(root)) {
    if (!VISIBLE.has(l.kind) || isMathStyleCallee(doc, l)) continue;
    if (comments.some((c) => c.from <= l.from && l.to <= c.to)) continue;
    out += doc.slice(l.from, l.to);
  }
  return out.replace(/\s+/g, "");
}

/** Per-character visibility of `doc` (D-045): inside a visible leaf, not inside a comment. */
function visibleMask(doc: string): boolean[] {
  const root = parseTypst(doc);
  const comments = collectComments(root);
  const mask: boolean[] = new Array<boolean>(doc.length).fill(false);
  for (const l of leaves(root)) {
    if (!VISIBLE.has(l.kind) || isMathStyleCallee(doc, l)) continue;
    if (comments.some((c) => c.from <= l.from && l.to <= c.to)) continue;
    for (let i = l.from; i < l.to && i < doc.length; i++) mask[i] = true;
  }
  return mask;
}

/** D-045 (a): characters outside the edit span keep identity and visibility. "" when fine. */
function outsideCheck(before: string, after: string): string {
  let p = 0;
  const max = Math.min(before.length, after.length);
  while (p < max && before[p] === after[p]) p++;
  let sfx = 0;
  while (sfx < max - p && before[before.length - 1 - sfx] === after[after.length - 1 - sfx]) sfx++;
  const mb = visibleMask(before);
  const ma = visibleMask(after);
  for (let i = 0; i < p; i++) {
    if (!/\s/.test(before[i]) && mb[i] !== ma[i]) return `outside text: char ${i} ${JSON.stringify(before[i])} visibility ${mb[i]} -> ${ma[i]}`;
  }
  for (let k = 1; k <= sfx; k++) {
    const i = before.length - k;
    const j = after.length - k;
    if (!/\s/.test(before[i]) && mb[i] !== ma[j]) return `outside text: char ${i} ${JSON.stringify(before[i])} visibility ${mb[i]} -> ${ma[j]}`;
  }
  return "";
}

function isRefusal(r: unknown): boolean {
  return typeof r === "object" && r !== null && (r as { refused?: unknown }).refused === true;
}

interface Failure {
  index: number;
  doc: string;
  selection: string;
  command: string;
  output: string;
  diagnostics: string;
}

it(
  "fuzz: every spec compiles cleanly and keeps the visible text",
  async () => {
    const failures: Failure[] = [];
    let cases = 0;
    let specs = 0;
    let nulls = 0;
    let refusals = 0;
    while (cases < CASES) {
      // Draw a document that compiles cleanly; keep the figure label for insertReference.
      let doc = genDoc();
      for (let tries = 0; ; tries++) {
        if ((await diagnose(doc)) === "") break;
        doc = genDoc();
        if (tries > 1000) throw new Error("cannot generate a clean document");
      }
      // Several selection/command pairs per document keep generation cheap.
      for (let k = 0; k < 3 && cases < CASES; k++) {
        const index = cases++;
        const sel = genSelection(doc);
        const cmd = genCommand();
        // insertReference needs a labelled figure in the document; the selection stays in the original text.
        const caseDoc = cmd.reference ? `${doc}\n\n#figure(rect(), caption: [A box]) <box>\n` : doc;
        if (cmd.reference && (await diagnose(caseDoc)) !== "") {
          nulls++;
          continue;
        }
        const state = EditorState.create({ doc: caseDoc, selection: EditorSelection.single(sel.anchor, sel.head) });
        const selection = `${sel.anchor}..${sel.head}`;
        let result: unknown;
        try {
          result = cmd.run(state);
        } catch (e) {
          failures.push({ index, doc: caseDoc, selection, command: cmd.name, output: "(threw)", diagnostics: String(e) });
          continue;
        }
        if (result === null || result === undefined) {
          nulls++;
          continue;
        }
        if (isRefusal(result)) {
          refusals++;
          continue;
        }
        specs++;
        let output: string;
        try {
          output = state.update(result as TransactionSpec).state.doc.toString();
        } catch (e) {
          failures.push({ index, doc: caseDoc, selection, command: cmd.name, output: "(spec did not apply)", diagnostics: String(e) });
          continue;
        }
        const diag = await diagnose(output);
        if (diag !== "") {
          failures.push({ index, doc: caseDoc, selection, command: cmd.name, output, diagnostics: `[oracle: compile] ${diag}` });
          continue;
        }
        const outside = outsideCheck(caseDoc, output);
        if (outside !== "") {
          failures.push({ index, doc: caseDoc, selection, command: cmd.name, output, diagnostics: `[oracle: outside-text (a)] ${outside}` });
          continue;
        }
        if (cmd.inside) {
          const before = visibleText(caseDoc);
          const after = visibleText(output);
          if (before !== after) {
            failures.push({
              index, doc: caseDoc, selection, command: cmd.name, output,
              diagnostics: `[oracle: visible-text (b)] ${JSON.stringify(before)} -> ${JSON.stringify(after)}`,
            });
          }
        }
      }
    }
    console.log(`fuzz cases: ${cases}`);
    console.log(`fuzz spec results: ${specs}`);
    const tally: Record<string, number> = {};
    for (const f of failures) {
      const m = /^\[oracle: ([^\]]+)\]/.exec(f.diagnostics);
      const tag = m ? m[1] : f.output.startsWith("(") ? "threw/apply" : "other";
      tally[tag] = (tally[tag] ?? 0) + 1;
    }
    console.log(`fuzz failures by oracle: ${JSON.stringify(tally)}`);
    console.log(`fuzz null results: ${nulls}, refusals: ${refusals}, failures: ${failures.length}`);
    if (failures.length > 0) {
      const shown = failures
        .slice(0, 20)
        .map(
          (f) =>
            `#${f.index} command=${f.command} selection=${f.selection}\n  doc=${JSON.stringify(f.doc)}\n  output=${JSON.stringify(f.output)}\n  diagnostics=${f.diagnostics}`,
        )
        .join("\n");
      throw new Error(`${failures.length} of ${cases} fuzz cases failed (${specs} specs). First ${Math.min(20, failures.length)}:\n${shown}`);
    }
    expect(failures).toHaveLength(0);
  },
  180_000,
);
