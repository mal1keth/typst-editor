import { EditorSelection, EditorState } from "@codemirror/state";
import type { TransactionSpec } from "@codemirror/state";
import { beforeAll, expect, it } from "vitest";
import { lineCommand, lineDoc, lineSelection, seed } from "@/test/formatFuzz";
import { diagnose as diagnoseWith, loadCompiler } from "@/test/typstCompiler";
import { isRefusal } from "./formatResult";
import type { FormatResult } from "./formatResult";
import { collectComments, leaves, parseTypst } from "./typstSyntax";

/**
 * D-043: seeded fuzz test. Random documents, selections and commands; every
 * spec a command returns must compile cleanly and keep the visible text.
 * Results are treated generically: null, { refused: true } or a spec.
 */

seed(20261216);
const CASES = 2500;

let compiler: Awaited<ReturnType<typeof loadCompiler>>;
beforeAll(async () => {
  compiler = await loadCompiler();
}, 60_000);
const diagnose = (body: string): Promise<string> => diagnoseWith(compiler, body, { toTheEnd: false });

/** D-045 (b): formatting commands also keep the whole-document visible text. Maths, raw and references do not. */
const KEEPS_TEXT = /^(?!math|toggleRaw|insertReference|toggleMarkup\("\$")/;

const VISIBLE = new Set(["Text", "SmartQuote", "Shorthand", "Escape", "MathText", "MathIdent", "RawTrimmed", "Link", "Ref"]);
/** D-058(d): `bold(`, `italic(`, `underline(` in maths is formatting, not text. */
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
      let doc = lineDoc();
      for (let tries = 0; ; tries++) {
        if ((await diagnose(doc)) === "") break;
        doc = lineDoc();
        if (tries > 1000) throw new Error("cannot generate a clean document");
      }
      // Several selection/command pairs per document keep generation cheap.
      for (let k = 0; k < 3 && cases < CASES; k++) {
        const index = cases++;
        const sel = lineSelection(doc);
        const cmd = lineCommand();
        const reference = cmd.base === "insertReference";
        // insertReference needs a labelled figure in the document; the selection stays in the original text.
        const caseDoc = reference ? `${doc}\n\n#figure(rect(), caption: [A box]) <box>\n` : doc;
        if (reference && (await diagnose(caseDoc)) !== "") {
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
        if (isRefusal(result as FormatResult)) {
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
        if (KEEPS_TEXT.test(cmd.name)) {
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
