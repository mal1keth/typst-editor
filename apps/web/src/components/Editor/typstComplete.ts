import {
  acceptCompletion,
  autocompletion,
  completionStatus,
  moveCompletionSelection,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import { Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { isTypstImagePath } from "@/lib/fileKinds";
import { findLabels } from "@/lib/references";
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
const LABEL = /(?<![\p{L}\p{N}_\\])@([\p{L}\p{M}\p{N}_\-.:]*)$/u;
// A name being introduced, or a field, is none of the listed functions.
const NAMES = /^(Params|Destructuring|ImportItem.*|RenamedImportItem)$/;
const NOT_A_FUNCTION = /(\b(let|for|as)\s+|[^.]\.)$/;

function relativePath(from: string, to: string): string {
  const a = from.split("/").slice(0, -1);
  const b = to.split("/");
  let same = 0;
  while (same < a.length && same < b.length - 1 && a[same] === b[same]) same++;
  return "../".repeat(a.length - same) + b.slice(same).join("/");
}

function fits(path: string, active: string, call: string): boolean {
  if (call === "image") return isTypstImagePath(path);
  if (call === "bibliography") return /\.(bib|ya?ml)$/i.test(path);
  return /\.typ$/i.test(path) && path !== active;
}

/** Completions at the cursor, or null; null everywhere in plain text, comments and raw blocks. */
export function typstCompletions({ state, pos }: CompletionContext, { paths, active }: ProjectPaths): CompletionResult | null {
  const node = syntaxTree(state).resolveInner(pos, -1);
  const line = state.doc.lineAt(pos);
  const before = state.sliceDoc(line.from, pos);

  // An unclosed string is an Error node in code, and plain markup after "#include".
  const file = FILE_ARG.exec(before);
  const inMarkup = node.parent?.name === "Markup" && !node.name.endsWith("Comment");
  if (file && (/^(Str|Error)$/.test(node.name) || (file[1] && inMarkup))) {
    // The rest of the path, when the cursor is inside a finished one.
    const rest = /^[^\s",()]*(?=")/.exec(state.sliceDoc(pos, line.to))?.[0] ?? "";
    const options = paths.filter((p) => fits(p, active, file[2]!)).map((p) => ({ label: relativePath(active, p) }));
    return { from: pos - file[3]!.length, to: pos + rest.length, options, validFor: /^[^"]*$/ };
  }

  const label = /^(RefMarker|Text)$/.test(node.name) && LABEL.exec(before);
  if (label) {
    const options = findLabels(state.doc.toString()).map((l) => ({ label: l }));
    return { from: pos - label[1]!.length, options, validFor: /^[\p{L}\p{M}\p{N}_\-.:]*$/u };
  }

  if (node.name !== "Ident" || !node.parent || NAMES.test(node.parent.name)) return null;
  if (NOT_A_FUNCTION.test(state.sliceDoc(Math.max(0, node.from - 20), node.from))) return null;
  // The key of an argument that already has its value.
  if (node.parent.name === "Named" && node.parent.from === node.from) return null;
  const callee = node.parent.name === "Args" && node.parent.parent?.getChild("Ident");
  const args = (callee && TYPST_FUNCTIONS.get(state.sliceDoc(callee.from, callee.to))) || [];
  return {
    from: node.from,
    options: [...args.map((a) => ({ label: a, detail: "argument", apply: `${a}: `, boost: 1 })), ...CODE],
    validFor: /^[\w-]*$/,
  };
}

/** Tab takes the first completion, or the one chosen with the arrows. `project` is null while the editor is locked. */
export function typstComplete(project: () => ProjectPaths | null): Extension {
  return [
    autocompletion({
      override: [
        (context) => {
          const files = project();
          return files && typstCompletions(context, files);
        },
      ],
      icons: false,
      // Enter stays a new line until something is chosen, so it never rewrites a name typed in full.
      selectOnOpen: false,
      // Otherwise a quick Tab indents the line instead.
      interactionDelay: 0,
    }),
    Prec.highest(
      keymap.of([
        {
          key: "Tab",
          run: (view) => {
            if (completionStatus(view.state) !== "active") return false;
            return acceptCompletion(view) || (moveCompletionSelection(true)(view) && acceptCompletion(view));
          },
        },
      ]),
    ),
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
