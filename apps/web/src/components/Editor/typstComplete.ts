import {
  autocompletion,
  closeCompletion,
  selectedCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import { Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { isImagePath } from "@/lib/fileKinds";
import { findLabels } from "./formatCommands";
import { TYPST_FUNCTIONS } from "./typstFunctions";

export interface ProjectPaths {
  paths: readonly string[];
  /** The open file, which completed paths are relative to. */
  active: string;
}

const CODE: readonly Completion[] = [
  ...[...TYPST_FUNCTIONS.keys()].map((label) => ({ label, type: "function" })),
  ...["let", "set", "show", "if", "else", "for", "while", "include", "import", "return", "context", "none", "auto", "true", "false"].map(
    (label) => ({ label, type: "keyword" }),
  ),
];

const FILE_ARG = /(#?)\b(include|import|image|bibliography)[\s(]+"([^"]*)$/;
const LABEL = /(?<![\p{L}\p{N}_])@([\p{L}\p{M}\p{N}_\-.:]*)$/u;
/** A name being introduced, or a field: none of the listed functions. */
const NOT_A_FUNCTION = /(\b(let|for|as)\s+|[^.]\.)$/;

function relativePath(from: string, to: string): string {
  const a = from.split("/").slice(0, -1);
  const b = to.split("/");
  let same = 0;
  while (same < a.length && same < b.length - 1 && a[same] === b[same]) same++;
  return "../".repeat(a.length - same) + b.slice(same).join("/");
}

function fits(path: string, active: string, call: string): boolean {
  if (call === "image") return isImagePath(path);
  if (call === "bibliography") return /\.(bib|ya?ml)$/i.test(path);
  return /\.typ$/i.test(path) && path !== active;
}

/** Completions at the cursor, or null; null everywhere in plain text, comments and raw blocks. */
export function typstCompletions(context: CompletionContext, project: () => ProjectPaths): CompletionResult | null {
  const { state, pos } = context;
  const node = syntaxTree(state).resolveInner(pos, -1);
  const before = state.sliceDoc(state.doc.lineAt(pos).from, pos);

  // An unclosed string is an Error node in code, and plain markup after "#include".
  const file = FILE_ARG.exec(before);
  const inMarkup = node.parent?.name === "Markup" && !node.name.endsWith("Comment");
  if (file && (/^(Str|Error)$/.test(node.name) || (file[1] && inMarkup))) {
    const { paths, active } = project();
    const options = paths.filter((p) => fits(p, active, file[2]!)).map((p) => ({ label: relativePath(active, p) }));
    return { from: pos - file[3]!.length, options, validFor: /^[^"]*$/ };
  }

  const label = /^(RefMarker|Text)$/.test(node.name) && LABEL.exec(before);
  if (label) {
    const options = findLabels(state.doc.toString()).map((l) => ({ label: l }));
    return { from: pos - label[1]!.length, options, validFor: /^[\p{L}\p{M}\p{N}_\-.:]*$/u };
  }

  if (node.name !== "Ident" || !node.parent || node.parent.name === "Params") return null;
  if (NOT_A_FUNCTION.test(state.sliceDoc(Math.max(0, node.from - 20), node.from))) return null;
  // The key of an argument that already has its value.
  if (node.parent.name === "Named" && node.parent.from === node.from) return null;
  const callee = node.parent.name === "Args" && node.parent.parent?.getChild("Ident");
  const args = (callee && TYPST_FUNCTIONS.get(state.sliceDoc(callee.from, callee.to))) || [];
  // The file's own names, so that Enter after "#date" doesn't turn it into "#datetime".
  const own = new Set([...state.doc.toString().matchAll(/\blet\s+([\p{L}_][\p{L}\p{N}_-]*)/gu)].map((m) => m[1]!));
  return {
    from: node.from,
    options: [
      ...args.map((a) => ({ label: a, detail: "argument", apply: `${a}: `, boost: 1 })),
      ...[...own].map((label) => ({ label, type: "variable" })),
      ...CODE.filter((c) => !own.has(c.label)),
    ],
    validFor: /^[\w-]*$/,
  };
}

export function typstComplete(project: () => ProjectPaths): Extension {
  return [
    // Enter after a name typed in full is a new line.
    Prec.highest(
      keymap.of([
        {
          key: "Enter",
          run: (view) => {
            const label = selectedCompletion(view.state)?.label;
            const { head } = view.state.selection.main;
            if (label && view.state.sliceDoc(head - label.length, head) === label) closeCompletion(view);
            return false;
          },
        },
      ]),
    ),
    autocompletion({ override: [(c) => typstCompletions(c, project)], icons: false }),
    EditorView.theme({
      ".cm-tooltip.cm-tooltip-autocomplete": {
        border: "1px solid var(--raised-edge)",
        borderRadius: "var(--radius-card)",
        backgroundColor: "var(--raised)",
        color: "var(--ink)",
        boxShadow: "var(--shadow-raised)",
        overflow: "hidden",
        "& > ul": { fontFamily: "var(--font-mono)", maxHeight: "15em" },
        "& > ul > li": { padding: "3px 10px" },
        "& > ul > li[aria-selected]": { backgroundColor: "var(--selection)", color: "var(--ink)" },
      },
      ".cm-completionDetail": { fontStyle: "normal", color: "var(--subtle)" },
      "li[aria-selected] .cm-completionDetail": { color: "inherit" },
      "@media (pointer: coarse)": {
        ".cm-tooltip.cm-tooltip-autocomplete > ul > li": { padding: "12px 10px" },
      },
    }),
  ];
}
