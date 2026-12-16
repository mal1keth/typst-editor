import * as Y from "yjs";
import {
  Annotation,
  ChangeSet,
  Compartment,
  Prec,
  StateEffect,
  EditorState,
  StateField,
  Text,
  Transaction,
} from "@codemirror/state";
import type { AnnotationType, Extension, TransactionSpec } from "@codemirror/state";
import { diff } from "@codemirror/merge";
import { EditorView, ViewPlugin, keymap } from "@codemirror/view";
import type { ViewUpdate } from "@codemirror/view";
import { history, historyKeymap, isolateHistory } from "@codemirror/commands";
import { yCollab, yUndoManagerKeymap, ySyncAnnotation, ySyncFacet } from "y-codemirror.next";

/** The shared text a bound editor mirrors. */
export interface TextSource {
  /** The shared text right now; a sync may replace it with a new Y.Text. */
  text(): Y.Text;
  /** Whether a sync has been handled, so text() holds the server's text. */
  synced(): boolean;
  /** Calls `listener` synchronously after each handled sync; returns an unsubscribe. */
  onSync(listener: () => void): () => void;
}

/** D-016: callbacks of a binding. */
export interface BindOptions {
  /** Called once if the binding fails for good (the editor is then read-only). */
  onError?: (error: unknown) => void;
  /** Called with the editor's pre-sync text when the server's text replaced it and does not contain it (D-019). */
  onUnmerged?: (text: string) => void;
}

export interface EditorBinding {
  /** Unbinds: unsubscribes, destroys the UndoManager, puts CodeMirror history back. Idempotent; safe after view.destroy(). */
  destroy(): void;
}

// D-001: one compartment for every editor; unbound it holds CodeMirror's own history.
const collabCompartment = new Compartment();

// D-016: holds the read-only facets once a binding has failed.
const failCompartment = new Compartment();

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

// D-022: > 0 while one of this module's UndoManagers runs undo() or redo() (the dispatch is synchronous).
let ownUndoDepth = 0;

function wrapUndoManager(um: Y.UndoManager): void {
  const undoOrig = um.undo.bind(um);
  const redoOrig = um.redo.bind(um);
  um.undo = () => {
    ownUndoDepth++;
    try {
      return undoOrig();
    } finally {
      ownUndoDepth--;
    }
  };
  um.redo = () => {
    ownUndoDepth++;
    try {
      return redoOrig();
    } finally {
      ownUndoDepth--;
    }
  };
}

function boundExtension(ytext: Y.Text, um: Y.UndoManager, onLocalChange: () => void): Extension {
  // D-001: this order.
  return [
    isolatePlugin(um, "before"),
    yCollab(ytext, null, { undoManager: um }),
    isolatePlugin(um, "after"),
    keymap.of(yUndoManagerKeymap),
    // D-025: ySync may have crashed and stopped writing; check after local edits too.
    EditorView.updateListener.of((update) => {
      if (update.docChanged && isLocalUpdate(update)) onLocalChange();
    }),
  ];
}

// D-002: bridges CodeMirror's isolateHistory annotation to the UndoManager.
// A NEW plugin per call, so no instance is shared between bindings.
function isolatePlugin(um: Y.UndoManager, when: "before" | "after") {
  return ViewPlugin.define(() => ({
    update(u) {
      for (const tr of u.transactions) {
        const iso = tr.annotation(isolateHistory);
        // D-020: a paste or a drop is its own undo step.
        if (iso === "full" || iso === when || tr.isUserEvent("input.paste") || tr.isUserEvent("input.drop")) {
          um.stopCapturing();
          return;
        }
      }
    },
  }));
}

/** An editor that may be bound needs these extensions. */
export function collabEditorExtension(): Extension {
  // D-018: CodeMirror's default line splitting (pasted "\r\n" and "\r" become line breaks).
  // failCompartment comes first so its read-only facets win over the editor's own.
  return [failCompartment.of([]), presyncField, collabCompartment.of(unboundExtension())];
}

/** D-020: true iff no transaction of `update` came from the Y.Text (a remote change) or from the binding itself. */
export function isLocalUpdate(update: ViewUpdate): boolean {
  if (ownUndoDepth > 0) return true; // D-022
  return !update.transactions.some(
    (tr) => tr.annotation(ySyncAnnotation) !== undefined || tr.annotation(bindAnnotation) === true,
  );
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
  return ChangeSet.of(specs, from.length);
}

/** D-005: the editor's text `text` was just sent in an HTTP save before the first sync. */
export function notePresyncSave(view: EditorView, text: string): void {
  if (view.state.field(presyncField, false) == null) return;
  if (view.state.doc.toString() !== text) return;
  view.dispatch({ effects: presyncSaved.of(null) });
}


/** What CodeMirror shows for `s`: every "\r" is one line break, so one "\n" of the same length. */
function mirror(s: string): string {
  return s.includes("\r") ? s.replace(/\r/g, "\n") : s;
}

/**
 * D-026 (amended): deletes the "\r" of every "\r\n" pair, in one transaction from the end. A lone "\r" stays:
 * CodeMirror shows it as one line break of the same length. Only deletes, so clients doing it at once never double anything.
 */
function normalizeYText(ytext: Y.Text, origin: unknown): boolean {
  const doc = ytext.doc;
  if (!doc) return false;
  const s = ytext.toString();
  if (!s.includes("\r\n")) return false;
  doc.transact(() => {
    for (let i = s.length - 2; i >= 0; i--) {
      if (s.charCodeAt(i) === 13 && s.charCodeAt(i + 1) === 10) ytext.delete(i, 1);
    }
  }, origin);
  return true;
}

/** D-026: for each "\r\n" lying inside one inserted string of `event`, relative positions of its "\r" and its "\n". */
function crlfPairsIn(ytext: Y.Text, event: Y.YTextEvent): [Y.RelativePosition, Y.RelativePosition][] {
  const out: [Y.RelativePosition, Y.RelativePosition][] = [];
  let idx = 0;
  for (const d of event.delta) {
    if (d.retain !== undefined) {
      idx += d.retain;
    } else if (d.insert !== undefined) {
      if (typeof d.insert !== "string") {
        idx += 1;
        continue;
      }
      const str = d.insert;
      let k = str.indexOf("\r\n");
      while (k >= 0) {
        out.push([
          Y.createRelativePositionFromTypeIndex(ytext, idx + k),
          Y.createRelativePositionFromTypeIndex(ytext, idx + k + 1),
        ]);
        k = str.indexOf("\r\n", k + 2);
      }
      idx += str.length;
    }
  }
  return out;
}

// D-016: a second divergence within this long after a forced rebind fails the binding.
const REBIND_WINDOW_MS = 10_000;
const COMPARE_DEBOUNCE_MS = 1000;

/** Binds `view` (created with collabEditorExtension()) to `source`; binds at once if synced, else at its first sync. */
export function bindEditor(view: EditorView, source: TextSource, options: BindOptions = {}): EditorBinding {
  let boundText = null as Y.Text | null;
  let um = null as Y.UndoManager | null;
  let destroyed = false;
  let failed = false;
  let lastForced = -Infinity;
  let stopObserving = null as (() => void) | null;
  let scheduleCheck = null as (() => void) | null;
  // D-025: the editor's text before the first bind, while it has not been offered through onUnmerged.
  let pendingMine = null as string | null;
  // N5: true when step 2 of the current bind wrote the pre-sync typing into the Y.Text.
  let wroteToText = false;
  // N5: a local edit happened since the editor was last known equal to the Y.Text.
  let localSinceVerified = false;

  function reportText(text: string): void {
    try {
      options.onUnmerged?.(text);
    } catch (e) {
      console.error(e);
    }
  }

  /** D-025: offers the pre-sync typing once, if `finalText` is not it. */
  function reportPresync(finalText: string | null): void {
    const mine = pendingMine;
    pendingMine = null;
    if (mine === null || mine === finalText) return;
    reportText(mine);
  }

  function dispatchBind(spec: TransactionSpec): void {
    view.dispatch({
      ...spec,
      annotations: [bindAnnotation.of(true), Transaction.addToHistory.of(false)],
    });
  }

  function setEditorText(target: string): void {
    dispatchBind({ changes: diffChanges(view.state.doc.toString(), target) });
  }

  function unobserve(): void {
    stopObserving?.();
    stopObserving = null;
    scheduleCheck = null;
  }

  // D-016: once only, sticky until destroy.
  function fail(error: unknown): void {
    if (failed) return;
    failed = true;
    console.error("editor-binding: the binding failed; the editor is now read-only", error);
    unobserve();
    // D-023: nothing in a failed editor may write to the Y.Text.
    try {
      view.dispatch({ effects: collabCompartment.reconfigure([]) });
    } catch (e) {
      console.error(e);
    }
    try {
      um?.destroy();
    } catch (e) {
      console.error(e);
    }
    um = null;
    boundText = null;
    try {
      view.dispatch({
        effects: failCompartment.reconfigure([
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          // N6: nothing may change a failed editor's text (format bar, keymaps).
          Prec.highest(EditorState.changeFilter.of(() => false)),
        ]),
      });
    } catch (e) {
      console.error(e);
    }
    try {
      options.onError?.(error);
    } catch (e) {
      console.error(e);
    }
    // D-025: the pre-sync typing never reached the Y.Text (unless step 2 wrote it, N5).
    if (wroteToText) pendingMine = null;
    reportPresync(null);
  }

  // D-016: after a successful bind, watch for the editor drifting from the Y.Text.
  function observeDivergence(ytext: Y.Text): void {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let rewriting = false;
    const current = () => !destroyed && !failed && boundText === ytext;
    const diverged = (why: string) => {
      console.error(`editor-binding: editor and Y.Text diverged (${why})`);
      // N5: offer the editor's text only if it holds something the Y.Text lacks.
      const editorText = view.state.doc.toString();
      const shared = mirror(ytext.toString());
      if (
        localSinceVerified &&
        editorText !== shared &&
        diffRanges(editorText, shared).some((r) => r.toA > r.fromA)
      ) {
        reportText(editorText);
      }
      const now = Date.now();
      if (now - lastForced < REBIND_WINDOW_MS) {
        fail(new Error("the editor and the shared text diverged again"));
        return;
      }
      lastForced = now;
      boundText = null;
      bind(source.text());
    };
    // N1: deletes the "\r" of each pair; ySync ignores it (its origin), the UndoManager does not record it.
    const rewrite = (pairs: [Y.RelativePosition, Y.RelativePosition][]) => {
      const doc = ytext.doc;
      if (!doc) return;
      const at: number[] = [];
      for (const [a, b] of pairs) {
        const pa = Y.createAbsolutePositionFromRelativePosition(a, doc);
        const pb = Y.createAbsolutePositionFromRelativePosition(b, doc);
        // Both must still exist, side by side: otherwise another client already rewrote the pair.
        if (pa && pb && pa.type === ytext && pb.type === ytext && pb.index === pa.index + 1) at.push(pa.index);
      }
      if (at.length === 0) return;
      at.sort((x, y) => y - x);
      const conf = view.state.facet(ySyncFacet) ?? BIND_ORIGIN;
      const manager = um;
      const wasTracked = manager?.trackedOrigins.has(conf) ?? false;
      manager?.trackedOrigins.delete(conf);
      rewriting = true;
      try {
        doc.transact(() => {
          for (const i of at) ytext.delete(i, 1);
        }, conf);
      } finally {
        rewriting = false;
          if (wasTracked) manager?.trackedOrigins.add(conf);
      }
    };
    // N3: only the O(1) length check; the whole text is compared once, after the debounce.
    const check = () => {
      if (!current()) return;
      if (view.state.doc.length !== ytext.length) {
        diverged("length");
        return;
      }
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (!current()) return;
        if (view.state.doc.toString() !== mirror(ytext.toString())) diverged("text");
        else localSinceVerified = false;
      }, COMPARE_DEBOUNCE_MS);
    };
    // Pairs found by events whose microtask has not run yet; every deferred check rewrites them first.
    let pending: [Y.RelativePosition, Y.RelativePosition][] = [];
    const settle = () => {
      if (!current()) return false;
      const pairs = pending;
      pending = [];
      if (pairs.length > 0) {
        try {
          rewrite(pairs);
        } catch (e) {
          console.error(e);
        }
      }
      return true;
    };
    const onTextEvent = (event: Y.YTextEvent) => {
      if (!rewriting) {
        try {
          pending.push(...crlfPairsIn(ytext, event));
        } catch (e) {
          console.error(e);
        }
      }
      // Never inside a CodeMirror update: defer.
      queueMicrotask(() => {
        if (settle()) check();
      });
    };
    ytext.observe(onTextEvent);
    scheduleCheck = () =>
      queueMicrotask(() => {
        if (settle()) check();
      });
    stopObserving = () => {
      ytext.unobserve(onTextEvent);
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
  }

  function bind(ytext: Y.Text): void {
    if (destroyed || failed || ytext === boundText) return;

    // D-001 step 1: drop the plugin instances bound to the old text.
    const pf = view.state.field(presyncField, false) ?? null;
    if (pf !== null && !pf.candidates.every((c) => c.changes.empty)) {
      pendingMine = view.state.doc.toString();
    }
    wroteToText = false;
    unobserve();
    try {
      view.dispatch({ effects: collabCompartment.reconfigure([]) });
      um?.destroy();
    } catch (error) {
      um = null;
      fail(error);
      return;
    }
    um = null;
    boundText = null;

    // D-026: a "\r" in the Y.Text is rewritten before the editor takes it.
    try {
      normalizeYText(ytext, BIND_ORIGIN);
    } catch (error) {
      fail(error);
      return;
    }

    // D-001 step 2: make the editor's text equal the Y.Text's.
    let unmerged: boolean;
    try {
      unmerged = syncEditorToText(ytext);
    } catch (error) {
      unmerged = !wroteToText; // N5: typing already in the Y.Text is not lost
      console.error("editor-binding: setting the editor text failed; retrying as one replace", error);
      try {
        const hasField = view.state.field(presyncField, false) != null;
        dispatchBind({
          changes: { from: 0, to: view.state.doc.length, insert: mirror(ytext.toString()) },
          effects: hasField ? [presyncEnd.of(null)] : [],
        });
      } catch (error2) {
        fail(error2);
        return;
      }
    }

    // D-004: consistency check while still unbound, so nothing is echoed into the Y.Text.
    try {
      const expected = mirror(ytext.toString());
      if (view.state.doc.toString() !== expected) {
        console.error("editor-binding: editor text differs from the Y.Text after binding; forcing it");
        setEditorText(expected);
      }
    } catch (error) {
      fail(error);
      return;
    }
    if (view.state.doc.toString() !== mirror(ytext.toString())) {
      fail(new Error("the editor cannot hold the shared text"));
      return;
    }

    um = new Y.UndoManager(ytext, { trackedOrigins: new Set() }); // D-002: never the default trackedOrigins
    wrapUndoManager(um); // D-022

    // D-001 step 3.
    try {
      view.dispatch({ effects: collabCompartment.reconfigure(boundExtension(ytext, um, () => {
      localSinceVerified = true;
      scheduleCheck?.();
    })) });
    } catch (error) {
      um.destroy();
      um = null;
      fail(error);
      return;
    }
    boundText = ytext;
    localSinceVerified = false;
    observeDivergence(ytext);

    // D-025: offer the pre-sync typing if the server's text replaced it.
    if (unmerged) reportPresync(mirror(ytext.toString()));
    pendingMine = null;
  }

  /** Step 2. Returns true if the server's text replaced the editor's pre-sync typing (D-019 step 3). */
  function syncEditorToText(ytext: Y.Text): boolean {
    const presync = view.state.field(presyncField, false) ?? null;
    const theirs = mirror(ytext.toString());
    if (presync === null) {
      setEditorText(theirs);
      return false;
    }
    if (presync.candidates.every((c) => c.changes.empty)) {
      // D-012: nothing typed in any candidate.
      dispatchBind({
        changes: diffChanges(view.state.doc.toString(), theirs),
        effects: presyncEnd.of(null),
      });
      return false;
    }
    const writeToText = (changes: ChangeSet) => {
      if (changes.empty) return;
      wroteToText = true;
      let offset = 0;
      ytext.doc!.transact(() => {
        changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
          const pos = fromA + offset;
          if (toA > fromA) ytext.delete(pos, toA - fromA);
          if (inserted.length > 0) ytext.insert(pos, inserted.toString());
          offset += inserted.length - (toA - fromA);
        });
      }, BIND_ORIGIN);
    };

    // D-019 step 1: a candidate that is exactly the server's text.
    const theirsDoc = Text.of(theirs.split("\n"));
    for (let i = presync.candidates.length - 1; i >= 0; i--) {
      const c = presync.candidates[i];
      if (c.text.eq(theirsDoc)) {
        writeToText(c.changes);
        dispatchBind({ effects: presyncEnd.of(null) });
        return false;
      }
    }
    // D-019 step 2: no save happened, so the server holds none of the typing: 3-way rebase.
    if (presync.candidates.length === 1) {
      const base = presync.candidates[0];
      const toTheirs = diffChanges(base.text.toString(), theirs);
      const mineOnTheirs = base.changes.map(toTheirs);
      const theirsOnMine = toTheirs.map(base.changes, true);
      writeToText(mineOnTheirs);
      dispatchBind({ changes: theirsOnMine, effects: presyncEnd.of(null) });
      return false;
    }
    // D-019 step 3: ambiguous; the editor takes the server's text, never doubling, never silently dropping.
    const mine = view.state.doc.toString();
    dispatchBind({
      changes: diffChanges(mine, theirs),
      effects: presyncEnd.of(null),
    });
    if (theirs === mine) return false;
    console.warn("editor-binding: the typing made before the first sync could not be merged");
    return true;
  }

  if (source.synced()) bind(source.text());
  const unsubscribe = source.onSync(() => {
    if (!destroyed && !failed && source.synced()) bind(source.text());
  });

  return {
    destroy() {
      if (destroyed) return;
      destroyed = true;
      unsubscribe();
      unobserve();
      if (boundText !== null) {
        try {
          view.dispatch({ effects: collabCompartment.reconfigure(unboundExtension()) });
        } catch (e) {
          console.error(e);
        }
      }
      um?.destroy();
      um = null;
      boundText = null;
    },
  };
}
