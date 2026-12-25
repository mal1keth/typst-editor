import { EditorSelection, EditorState } from "@codemirror/state";
import { expect, it, vi } from "vitest";
import * as commands from "./formatCommands";
import type * as Validate from "./formatValidate";
import type { EditInfo, Validation } from "./formatValidate";
import { chance, command, genCommand, genDoc, genSelection, int, lineCommand, lineDoc, lineSelection, seed } from "@/test/formatFuzz";
import type { Cmd, Sel } from "@/test/formatFuzz";
import { realisticReport, wordsOf } from "@/test/format";

/**
 * D-055: the sliced validator (validateEdit) and the whole-document validator
 * (validateEditFull) must decide identically on every candidate the commands
 * produce for the D-043 and render fuzz generators' documents and selections,
 * and slicing must bound the validator's time per bold click on a 550,000-character
 * document (D-056: the time inside validateEdit; whole-click times are printed only).
 *
 * The commands' calls to validateEdit go through a wrapper that runs both
 * validators (or only one, for the timing test) and records every difference.
 */

type Mode = "compare" | "sliced" | "full";
interface Difference {
  before: string;
  after: string;
  info: EditInfo;
  full: Validation;
  sliced: Validation;
  region: { from: number; to: number } | null;
}
const h = vi.hoisted(() => ({
  mode: "compare" as Mode,
  candidates: 0,
  sliced: 0,
  reasonDiffs: [] as string[],
  validatorMs: 0,
  differences: [] as Difference[],
}));

vi.mock("./formatValidate", async (importOriginal) => {
  const actual = await importOriginal<typeof Validate>();
  const validateEdit = (before: string, after: string, info: EditInfo): Validation => {
    if (h.mode !== "compare") {
      const t0 = performance.now();
      const v = h.mode === "sliced" ? actual.validateEdit(before, after, info) : actual.validateEditFull(before, after, info);
      h.validatorMs += performance.now() - t0;
      return v;
    }
    const full = actual.validateEditFull(before, after, info);
    const sliced = actual.validateEdit(before, after, info);
    const region = actual.sliceRegion(before, after, info);
    h.candidates++;
    if (region) h.sliced++;
    if (full.ok !== sliced.ok) h.differences.push({ before, after, info, full, sliced, region });
    else if (!full.ok && !sliced.ok && full.reason !== sliced.reason) h.reasonDiffs.push(`${full.reason} | ${sliced.reason}`);
    return full;
  };
  return { ...actual, validateEdit };
});

seed(20261218);

function isSpec(r: unknown): r is Parameters<EditorState["update"]>[0] {
  return typeof r === "object" && r !== null && (r as { refused?: unknown }).refused !== true;
}

/** Runs one command; on a spec, returns the document after it (for chained clicks). */
function click(doc: string, s: Pick<Sel, "anchor" | "head">, cmd: Cmd, errors: string[]): string | null {
  const state = EditorState.create({ doc, selection: EditorSelection.single(s.anchor, s.head) });
  let result: unknown;
  try {
    result = cmd.run(state);
  } catch (e) {
    errors.push(`${cmd.name} at ${s.anchor}..${s.head} threw ${String(e)} on ${JSON.stringify(doc)}`);
    return null;
  }
  if (!isSpec(result)) return null;
  return state.update(result).state.doc.toString();
}

const COMMANDS_PER_GENERATOR = 4000;
const MIN_CANDIDATES = 5000;

function describe(d: Difference): string {
  return [
    `document: ${JSON.stringify(d.before)}`,
    `after:    ${JSON.stringify(d.after)}`,
    `edit:     ${JSON.stringify(d.info)}`,
    `region:   ${JSON.stringify(d.region)}`,
    `whole-document: ${JSON.stringify(d.full)}`,
    `sliced:         ${JSON.stringify(d.sliced)}`,
  ].join("\n  ");
}

it(
  "equivalence: the sliced and whole-document validators decide identically (D-055)",
  () => {
    h.mode = "compare";
    const errors: string[] = [];

    // D-043 generator: documents are lines without blank lines, so several are
    // also joined into one with parbreaks, where slicing applies.
    for (let n = 0; n < COMMANDS_PER_GENERATOR; ) {
      const pieces = chance(0.3) ? 1 : 2 + int(4);
      let doc = Array.from({ length: pieces }, lineDoc).join(chance(0.8) ? "\n\n" : "\n\n\n");
      for (let k = 0; k < 4 && n < COMMANDS_PER_GENERATOR; k++, n++) {
        const cmd = lineCommand();
        const caseDoc = cmd.base === "insertReference" ? `${doc}\n\n#figure(rect(), caption: [A box]) <box>\n` : doc;
        const next = click(caseDoc, lineSelection(doc), cmd, errors);
        if (next !== null && caseDoc === doc && chance(0.5)) doc = next;
      }
    }
    const after43 = h.candidates;

    // Render generator: structured documents with parbreaks and content blocks.
    for (let n = 0; n < COMMANDS_PER_GENERATOR; ) {
      let g = genDoc();
      if (chance(0.3)) {
        const g2 = genDoc();
        const i7 = [...(g.i7 ?? []), ...(g2.i7 ?? [])];
        g = { doc: `${g.doc}\n\n${g2.doc}`, plain: false, labels: [...g.labels, ...g2.labels], i7 };
      }
      for (let k = 0; k < 5 && n < COMMANDS_PER_GENERATOR; k++, n++) {
        const next = click(g.doc, genSelection(g), genCommand(g), errors);
        if (next !== null && chance(0.4)) g = { ...g, doc: next };
      }
    }
    const afterRender = h.candidates;

    // The realistic report: every double-clicked word, as in the render fuzz's metric.
    const report = realisticReport();
    const words = wordsOf(report);
    for (const cmd of [command("bold"), command("italic"), command("underline"), command("setHeading", 2)]) {
      for (const w of words) click(report, { anchor: w.from, head: w.to }, cmd, errors);
    }

    console.log(
      `equivalence: ${h.candidates} candidates compared (D-043 generator ${after43}, render generator ${afterRender - after43}, ` +
        `realistic report ${h.candidates - afterRender}); ${h.sliced} parsed as a slice; ` +
        `${h.differences.length} decision differences; ${h.reasonDiffs.length} refusals with a different reason`,
    );
    // Reasons may differ (the first syntax error of a slice is not the document's first); decisions may not.
    if (h.reasonDiffs.length > 0) console.log(`different reasons (whole | sliced), first 5:\n${h.reasonDiffs.slice(0, 5).join("\n")}`);
    if (h.differences.length > 0) {
      const shown = h.differences.slice(0, 10).map(describe).join("\n");
      throw new Error(`${h.differences.length} of ${h.candidates} candidates decided differently. First ${Math.min(10, h.differences.length)}:\n${shown}`);
    }
    expect(errors).toEqual([]);
    expect(h.candidates).toBeGreaterThanOrEqual(MIN_CANDIDATES);
    expect(h.differences).toHaveLength(0);
  },
  300_000,
);

// ------------------------------------------------------------------ timing

const TIMING_LENGTH = 550_000;
const CLICKS = 20;
const BOUND_MS = 50;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

it(
  "timing: a bold click on one word of a 550,000-character document (D-055)",
  () => {
    const report = realisticReport();
    let doc = report;
    while (doc.length < TIMING_LENGTH) doc += `\n\n${report}`;
    const word = "revenue";
    const at = doc.indexOf(word, doc.length >> 1);
    expect(at).toBeGreaterThan(0);
    const time = (mode: Mode): { median: number; validator: number; result: string } => {
      h.mode = mode;
      const times: number[] = [];
      const validator: number[] = [];
      let result = "";
      // One warm-up click, then the measured ones.
      for (let i = 0; i <= CLICKS; i++) {
        const state = EditorState.create({ doc, selection: EditorSelection.single(at, at + word.length) });
        h.validatorMs = 0;
        const t0 = performance.now();
        const r = commands.bold(state);
        const t = performance.now() - t0;
        if (i > 0) {
          times.push(t);
          validator.push(h.validatorMs);
        }
        result = JSON.stringify(r);
      }
      return { median: median(times), validator: median(validator), result };
    };
    const full = time("full");
    const sliced = time("sliced");
    h.mode = "compare";
    // D-056: the bound applies to the time inside validateEdit per click; whole clicks are printed, not asserted.
    const bound = Math.max(BOUND_MS, 0.25 * full.validator);
    console.log(
      `timing: bold on one word of a ${doc.length}-character document, median of ${CLICKS} clicks: ` +
        `whole-document ${full.median.toFixed(1)} ms, sliced ${sliced.median.toFixed(1)} ms; ` +
        `of which the validator: whole-document ${full.validator.toFixed(1)} ms, sliced ${sliced.validator.toFixed(1)} ms (bound ${bound.toFixed(1)} ms)`,
    );
    expect(sliced.result).toBe(full.result);
    expect(sliced.result).toContain('"changes"');
    expect(sliced.validator).toBeLessThan(bound);
  },
  300_000,
);
