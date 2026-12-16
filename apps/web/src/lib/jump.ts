import { Annotation } from "@codemirror/state";

export type JumpTarget =
  | { kind: "file"; path: string; offset: number; compiledText: string }
  | { kind: "url"; url: string }
  | { kind: "position"; page: number; x: number; y: number };

export interface PreviewPosition {
  page: number;
  x: number;
  y: number;
}

/** Marks editor transactions made by a jump (so they are not treated as user navigation). */
export const jumpAnnotation = Annotation.define<boolean>();
