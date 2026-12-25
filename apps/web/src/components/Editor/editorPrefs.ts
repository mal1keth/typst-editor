import { Compartment, Prec, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import { spellCheckChoice, textSizeChoice, vimChoice, wrapChoice } from "@/lib/viewChoices";

const compartment = new Compartment();
let vim: Extension = [];
// Without the package the choice goes back to off, so the menu shows what the keys do.
const loadVim = () => import("./vim").then((m) => void (vim = m.vimMode), () => vimChoice.set("off"));
// Early: keys typed before Vim is there go into the text.
if (vimChoice.get() === "on") void loadVim();

const current = (readOnly: boolean): Extension => [
  // A read-only editor has no use for it, and its keys would hide Mod-F.
  Prec.highest(vimChoice.get() === "on" && !readOnly ? vim : []),
  EditorView.editorAttributes.of({ style: `font-size: ${textSizeChoice.get()}px` }),
  EditorView.contentAttributes.of({ spellcheck: spellCheckChoice.get() === "on" ? "true" : "false" }),
  wrapChoice.get() === "on" ? EditorView.lineWrapping : [],
];

/** The editor's part of the View choices: applied at the start and again whenever one changes. */
export function editorPrefs(readOnly: boolean): Extension {
  return [
    compartment.of(current(readOnly)),
    ViewPlugin.define((view) => {
      let destroyed = false;
      const apply = () => {
        if (!destroyed) view.dispatch({ effects: compartment.reconfigure(current(readOnly)) });
      };
      const applyVim = () => (vimChoice.get() === "on" ? void loadVim().then(apply) : apply());
      const stops = [textSizeChoice, wrapChoice, spellCheckChoice].map((c) => c.subscribe(apply));
      stops.push(vimChoice.subscribe(applyVim));
      if (vimChoice.get() === "on") applyVim();
      return {
        destroy() {
          destroyed = true;
          stops.forEach((stop) => stop());
        },
      };
    }),
  ];
}
