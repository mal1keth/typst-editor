/* eslint-disable @typescript-eslint/no-unused-vars -- stub until U-03 implements the commands */
import type { EditorState, TransactionSpec } from "@codemirror/state";

export type FormatFn = (state: EditorState) => TransactionSpec | null;
export type TypstColour = "red" | "orange" | "green" | "blue" | "purple" | "gray";

export const TYPST_COLOURS: readonly TypstColour[] = [];

const notImplemented = (): never => {
  throw new Error("not implemented");
};

export function toggleMarkup(_state: EditorState, _open: string, _close: string): TransactionSpec | null {
  return notImplemented();
}

export function toggleFunction(_state: EditorState, _name: string): TransactionSpec | null {
  return notImplemented();
}

export function setTextColour(_state: EditorState, _colour: TypstColour): TransactionSpec | null {
  return notImplemented();
}

export function setHeading(_state: EditorState, _level: 0 | 1 | 2 | 3): TransactionSpec | null {
  return notImplemented();
}

export function toggleList(_state: EditorState, _marker: "-" | "+"): TransactionSpec | null {
  return notImplemented();
}

export function toggleRaw(_state: EditorState): TransactionSpec | null {
  return notImplemented();
}

export function insertReference(_state: EditorState, _label: string | null): TransactionSpec | null {
  return notImplemented();
}

export function findLabels(_text: string): string[] {
  return notImplemented();
}

export const bold: FormatFn = () => notImplemented();
export const italic: FormatFn = () => notImplemented();
export const underline: FormatFn = () => notImplemented();
export const strike: FormatFn = () => notImplemented();
export const highlight: FormatFn = () => notImplemented();
export const superscript: FormatFn = () => notImplemented();
export const subscript: FormatFn = () => notImplemented();
export const smallCaps: FormatFn = () => notImplemented();
export const math: FormatFn = () => notImplemented();
