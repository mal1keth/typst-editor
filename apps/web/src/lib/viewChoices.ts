import { storedChoice } from "./storedChoice";

const offOn = [
  { value: "off", label: "Off" },
  { value: "on", label: "On" },
] as const;

/** What the More menu's View section sets, remembered in this browser. */
export const panesChoice = storedChoice("typst-panes", "both", [
  { value: "code", label: "Code" },
  { value: "both", label: "Both" },
  { value: "preview", label: "Preview" },
]);
export const textSizeChoice = storedChoice("typst-text-size", "13", [
  { value: "12", label: "12" },
  { value: "13", label: "13" },
  { value: "15", label: "15" },
  { value: "18", label: "18" },
]);
export const wrapChoice = storedChoice("typst-wrap", "off", offOn);
export const spellCheckChoice = storedChoice("typst-spell-check", "off", offOn);
export const vimChoice = storedChoice("typst-vim", "off", offOn);
