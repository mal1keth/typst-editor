import * as Y from "yjs";
import {
  Annotation,
  ChangeSet,
  Compartment,
  StateEffect,
  EditorState,
  StateField,
  Transaction,
} from "@codemirror/state";
import type { AnnotationType, Extension, Text } from "@codemirror/state";
import { diff } from "@codemirror/merge";
import { EditorView, ViewPlugin, keymap } from "@codemirror/view";
import { history, historyKeymap, isolateHistory } from "@codemirror/commands";
import { yCollab, yUndoManagerKeymap } from "y-codemirror.next";

/** The shared text a bound editor mirrors. */
export interface TextSource {
  /** The shared text right now; a sync may replace it with a new Y.Text. */
  text(): Y.Text;
  /** Whether a sync has been handled, so text() holds the server's text. */
  synced(): boolean;
  /** Calls `listener` synchronously after each handled sync; returns an unsubscribe. */
  onSync(listener: () => void): () => void;
}

export interface EditorBinding {
  /** Unbinds: unsubscribes, destroys the UndoManager, puts CodeMirror history back. Idempotent; safe after view.destroy(). */
  destroy(): void;
}

// D-001: one compartment for every editor; unbound it holds CodeMirror's own history.
const collabCompartment = new Compartment();

// D-005: origin of the one transaction that writes pre-sync typing into the Y.Text.
// Not a tracked origin of the UndoManager.
const BIND_ORIGIN = { bind: true };

/** Marks the transactions the binding dispatches to set the editor's text (not user edits). */
export const bindAnnotation: AnnotationType<boolean> = Annotation.define<boolean>();

// D-005: the pre-sync tracker.
interface Candidate {
  text: Text;
  changes: ChangeSet;
}
interface Presync {
  candidates: Candidate[];
}
const presyncEnd = StateEffect.define<null>();
const presyncSaved = StateEffect.define<null>();
const MAX_CANDIDATES = 8;

const presyncField = StateField.define<Presync | null>({
  create(state) {
    return {
      candidates: [{ text: state.doc, changes: ChangeSet.empty(state.doc.length) }],
    };
  },
  update(value, tr) {
    if (value === null) return null;
    if (tr.effects.some((e) => e.is(presyncEnd))) return null;
    let candidates = value.candidates;
    if (tr.docChanged) {
      candidates = candidates.map((c) => ({
        text: c.text,
        changes: c.changes.compose(tr.changes),
      }));
    }
    if (tr.effects.some((e) => e.is(presyncSaved))) {
      candidates = [
        ...candidates,
        { text: tr.state.doc, changes: ChangeSet.empty(tr.state.doc.length) },
      ];
      if (candidates.length > MAX_CANDIDATES) {
        // Keep candidates[0], drop the oldest of the rest.
        candidates = [candidates[0], ...candidates.slice(2)];
      }
    }
    return candidates === value.candidates ? value : { candidates };
  },
});

function unboundExtension(): Extension {
  return [history(), keymap.of(historyKeymap)];
}

function boundExtension(ytext: Y.Text, um: Y.UndoManager): Extension {
  // D-001: this order.
  return [
    isolatePlugin(um, "before"),
    yCollab(ytext, null, { undoManager: um }),
    isolatePlugin(um, "after"),
    keymap.of(yUndoManagerKeymap),
  ];
}

// D-002: bridges CodeMirror's isolateHistory annotation to the UndoManager.
// A NEW plugin per call, so no instance is shared between bindings.
function isolatePlugin(um: Y.UndoManager, when: "before" | "after") {
  return ViewPlugin.define(() => ({
    update(u) {
      for (const tr of u.transactions) {
        const iso = tr.annotation(isolateHistory);
        if (iso === "full" || iso === when) {
          um.stopCapturing();
          return;
        }
      }
    },
  }));
}

/** An editor that may be bound needs these extensions. */
export function collabEditorExtension(): Extension {
  // D-010: "\n" is the only line separator.
  return [EditorState.lineSeparator.of("\n"), presyncField, collabCompartment.of(unboundExtension())];
}

// D-013: diff() output with every boundary moved off the inside of a surrogate pair.
function diffRanges(
  from: string,
  to: string,
): { fromA: number; toA: number; fromB: number; toB: number }[] {
  const out: { fromA: number; toA: number; fromB: number; toB: number }[] = [];
  for (const c of diff(from, to, { timeout: 200 })) {
    let { fromA, toA, fromB, toB } = c;
    while (fromA > 0 && isHigh(from.charCodeAt(fromA - 1))) {
      fromA--;
      fromB--;
    }
    while (toA < from.length && isLow(from.charCodeAt(toA))) {
      toA++;
      toB++;
    }
    const prev = out[out.length - 1];
    if (prev && fromA <= prev.toA) {
      prev.toA = Math.max(prev.toA, toA);
      prev.toB = toB;
    } else {
      out.push({ fromA, toA, fromB, toB });
    }
  }
  return out;
}

function isHigh(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLow(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** D-011: ChangeSet over a doc of length from.length turning `from` into `to` (multi-range). */
function diffChanges(from: string, to: string): ChangeSet {
  const specs = diffRanges(from, to).map((c) => ({
    from: c.fromA,
    to: c.toA,
    insert: to.slice(c.fromB, c.toB),
  }));
  if (specs.length === 0) return ChangeSet.empty(from.length);
  // D-010: the "\n" line separator, so "\r" in inserted text stays an ordinary character.
  return ChangeSet.of(specs, from.length, "\n");
}

/** D-011: deleted + inserted length of diffChanges(from, to). */
function diffCost(from: string, to: string): number {
  let cost = 0;
  for (const c of diffRanges(from, to)) cost += c.toA - c.fromA + (c.toB - c.fromB);
  return cost;
}

/** D-005: the editor's text `text` was just sent in an HTTP save before the first sync. */
export function notePresyncSave(view: EditorView, text: string): void {
  if (view.state.field(presyncField, false) == null) return;
  if (view.state.doc.toString() !== text) return;
  view.dispatch({ effects: presyncSaved.of(null) });
}

/** Binds `view` (created with collabEditorExtension()) to `source`; binds at once if synced, else at its first sync. */
export function bindEditor(view: EditorView, source: TextSource): EditorBinding {
  let boundText = null as Y.Text | null;
  let um = null as Y.UndoManager | null;
  let destroyed = false;

  function setEditorText(target: string): void {
    const changes = diffChanges(view.state.doc.toString(), target);
    view.dispatch({
      changes,
      annotations: [bindAnnotation.of(true), Transaction.addToHistory.of(false)],
    });
  }

  function bind(ytext: Y.Text): void {
    if (destroyed || ytext === boundText) return;

    // D-001 step 1: drop the plugin instances bound to the old text.
    view.dispatch({ effects: collabCompartment.reconfigure([]) });
    um?.destroy();
    um = null;
    boundText = null;

    // D-001 step 2: make the editor's text equal the Y.Text's.
    const presync = view.state.field(presyncField, false) ?? null;
    const theirs = ytext.toString();
    if (presync === null) {
      setEditorText(theirs);
    } else if (presync.candidates.every((c) => c.changes.empty)) {
      // D-012: nothing typed in any candidate.
      view.dispatch({
        changes: diffChanges(view.state.doc.toString(), theirs),
        annotations: [bindAnnotation.of(true), Transaction.addToHistory.of(false)],
        effects: presyncEnd.of(null),
      });
    } else {
      // D-005: rebase the typing onto the closest candidate.
      let best = presync.candidates[0];
      let bestCost = diffCost(best.text.toString(), theirs);
      for (const c of presync.candidates.slice(1)) {
        const cost = diffCost(c.text.toString(), theirs);
        if (cost <= bestCost) {
          best = c;
          bestCost = cost;
        }
      }
      const toTheirs = diffChanges(best.text.toString(), theirs);
      const mineOnTheirs = best.changes.map(toTheirs);
      const theirsOnMine = toTheirs.map(best.changes, true);
      if (!mineOnTheirs.empty) {
        let offset = 0;
        ytext.doc!.transact(() => {
          mineOnTheirs.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
            const pos = fromA + offset;
            if (toA > fromA) ytext.delete(pos, toA - fromA);
            if (inserted.length > 0) ytext.insert(pos, inserted.toString());
            offset += inserted.length - (toA - fromA);
          });
        }, BIND_ORIGIN);
      }
      view.dispatch({
        changes: theirsOnMine,
        annotations: [bindAnnotation.of(true), Transaction.addToHistory.of(false)],
        effects: presyncEnd.of(null),
      });
    }

    // D-004: consistency check while still unbound, so nothing is echoed into the Y.Text.
    const expected = ytext.toString();
    if (view.state.doc.toString() !== expected) {
      console.error("editor-binding: editor text differs from the Y.Text after binding; forcing it");
      setEditorText(expected);
    }

    um = new Y.UndoManager(ytext, { trackedOrigins: new Set() }); // D-002: never the default trackedOrigins
    boundText = ytext;

    // D-001 step 3.
    view.dispatch({ effects: collabCompartment.reconfigure(boundExtension(ytext, um)) });
  }

  if (source.synced()) bind(source.text());
  const unsubscribe = source.onSync(() => {
    if (!destroyed && source.synced()) bind(source.text());
  });

  return {
    destroy() {
      if (destroyed) return;
      destroyed = true;
      unsubscribe();
      if (boundText !== null) {
        view.dispatch({ effects: collabCompartment.reconfigure(unboundExtension()) });
      }
      um?.destroy();
      um = null;
      boundText = null;
    },
  };
}
