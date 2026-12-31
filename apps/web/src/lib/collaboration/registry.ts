import type * as Y from "yjs";
import type { Cursors } from "./cursors";
import { hasUnsavedNoticeText, removeNotices, subscribeCollabNotices } from "./notices";

export interface PresenceUser {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  anonymous?: boolean;
}

export interface CollabState {
  /**
   * The document and its text. Both are replaced when the server's copy was
   * rebuilt (after a restart, or after it dropped an idle document), so read
   * them from this object when needed rather than keeping them.
   */
  doc: Y.Doc;
  ytext: Y.Text;
  ws: WebSocket | null;
  connected: boolean;
  peerCount: number;
  destroy: () => void;
}

/** What the unload prompt says (D-201). */
export const UNLOAD_MESSAGE = "Some edits are not saved yet.";

/** The server's answer to a recovery request (D-202). */
export type RecoveryReply = { text: string } | { gone: true } | { error: string };

/** What the functions below reach inside a collaboration. */
export interface Controls {
  /** Whether a sync has been handled and the collaboration is not destroyed. */
  synced(): boolean;
  /** See textSource. */
  onSync(listener: () => void): () => void;
  onComments(listener: (thread: number | null) => void): () => void;
  lineage(): string | null;
  cursors: Cursors;
  saves(): boolean;
  /** D-302: see collaborationOwnsFile. */
  owns(): boolean;
  /** D-321: see collaborationDiskHash. */
  diskHash(): { hash: string; at: number } | null;
  flush(): void;
  whenSaved(timeoutMs: number): Promise<boolean>;
  /** Unsaved local changes that a destroy would lose. */
  unsaved(): boolean;
  /** Unsaved changes, whether or not the server already holds them. */
  needsSave(): boolean;
  projectId: string;
  filePath: string;
  /** Increments and returns the drain generation. */
  nextDrainGen(): number;
  drainGen(): number;
  isDestroyed(): boolean;
  /** Turns every UI callback into a no-op (the collaboration keeps running). */
  detach(): void;
  /** Installs new UI callbacks on a draining collaboration. */
  attach(newUi: Ui, initialContent: string): void;
  /** See fileKey. */
  key: string;
  /** Sends a recovery request on the synced open socket; see requestRecoveryText. */
  recovery(op: "get" | "discard", at: number): Promise<RecoveryReply>;
}

/** The UI callbacks of one collaboration, swapped on detach and attach. */
export interface Ui {
  onRemoteUpdate: (content: string) => void;
  onConnectionChange: (connected: boolean, peerCount: number) => void;
  onPresenceChange?: (users: PresenceUser[]) => void;
  onTooLarge?: (reason: string) => void;
  onTooLargeToMerge?: (text: string) => void;
  onReplaced?: (content: string) => void;
  onRestoredOver?: () => void;
}

/** Names a collaboration's file, as opened by an account or through a share link. */
export function fileKey(projectId: string, filePath: string, shareToken: string | null | undefined): string {
  return `${projectId}\n${filePath}\n${shareToken ?? ""}`;
}

export const controls = new WeakMap<CollabState, Controls>();
// Every collaboration not yet destroyed, attached or draining.
const live = new Set<CollabState>();
// Collaborations released with unsaved changes, still trying to save them.
const draining = new Map<string, CollabState>();

/** A whenSaved call waiting for the server to save local changes up to `seq`. */
export interface SaveWaiter {
  seq: number;
  resolve: (saved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Whether the collaboration's Yjs save is the only writer of the file from
 * this tab, so the tab must not also save it over HTTP: from the first sync
 * until the collaboration stops for good (closed with 1008 or 1009, or
 * destroyed). A transient drop does not hand writing back to HTTP: the
 * editor's text lacks other writers' edits, so writing it would drop them,
 * and this tab's own edits are restored when it reconnects.
 */
export function collaborationSaves(state: CollabState | null): boolean {
  return state !== null && (controls.get(state)?.saves() ?? false);
}

/** D-321: the server's disk hash this collaboration last learned (its sync or a `saved` ack) and when, or null. */
export function collaborationDiskHash(state: CollabState | null): { hash: string; at: number } | null {
  return state === null ? null : (controls.get(state)?.diskHash() ?? null);
}

/**
 * D-302: whether the collaboration is, or will be once it syncs, the only writer of its file from this tab:
 * from its creation until it stops for good (closed 1008 or 1009) or is destroyed. A tab that stopped after
 * repeated cost refusals still owns it (its edits are kept for the next reconnect).
 * D-320: a collaboration that has not synced within PRESYNC_OWN_MS of its creation no longer owns it, so a
 * socket that never syncs falls back to conditional HTTP saves; once synced it owns the file across drops.
 */
export function collaborationOwnsFile(state: CollabState | null): boolean {
  return state !== null && (controls.get(state)?.owns() ?? false);
}

/**
 * What the editor binding (editor-binding.ts) reads: the collaboration's
 * current Y.Text (a rebuild replaces it), whether it has synced, and a
 * callback after each handled sync (which returns an unsubscribe function), and
 * the cursors in the file. For the comments: the lineage of the text, and a
 * callback when the server says that a thread (null: any) changed.
 */
export function textSource(state: CollabState): {
  text(): Y.Text;
  synced(): boolean;
  onSync(listener: () => void): () => void;
  onComments(listener: (thread: number | null) => void): () => void;
  lineage(): string | null;
  cursors: Cursors | undefined;
} {
  return {
    text: () => state.ytext,
    synced: () => controls.get(state)?.synced() ?? false,
    onSync: (listener) => controls.get(state)?.onSync(listener) ?? (() => {}),
    onComments: (listener) => controls.get(state)?.onComments(listener) ?? (() => {}),
    lineage: () => controls.get(state)?.lineage() ?? null,
    cursors: controls.get(state)?.cursors,
  };
}

/**
 * Sends a local change still waiting for the send debounce now, if the
 * socket has synced, is open and no restore awaits its answer. Otherwise the
 * next sync sends it.
 */
export function flushCollaboration(state: CollabState): void {
  controls.get(state)?.flush();
}

/**
 * Sends any pending change, then resolves true once every local change made
 * before the call is on disk (the server acknowledged it); at once if there
 * is none. Resolves false after `timeoutMs`, or if the collaboration stops
 * for good or is destroyed first.
 */
export function whenSaved(state: CollabState, timeoutMs: number): Promise<boolean> {
  return controls.get(state)?.whenSaved(timeoutMs) ?? Promise.resolve(false);
}

/**
 * Whether the collaboration holds changes the server might not have (edits
 * it holds are written by its own save even if the tab goes). False for a
 * tab that cannot write, and once it has stopped or been destroyed. Before
 * the first sync the HTTP save covers an account's edits, while a share-link
 * writer's typing before its first sync lives only in the editor until then
 * (the editor binding rebases it onto the server's text at the first sync).
 */
export function hasUnsavedChanges(state: CollabState): boolean {
  return controls.get(state)?.unsaved() ?? false;
}

/**
 * Resolves true once every live collaboration of the project (attached or
 * draining) has had its changes saved; false if one times out.
 */
export async function whenProjectSaved(projectId: string, timeoutMs: number): Promise<boolean> {
  const pending = [...live].filter((s) => {
    const c = controls.get(s);
    return c?.projectId === projectId && c.needsSave();
  });
  const results = await Promise.all(pending.map((s) => whenSaved(s, timeoutMs)));
  return results.every(Boolean);
}

/** The paths and texts of the project's files that were left with changes not saved yet. */
export function unsavedTexts(projectId: string): [string, string][] {
  return [...draining.values()].flatMap((state) => {
    const c = controls.get(state)!;
    return c.projectId === projectId && c.needsSave() ? [[c.filePath, state.ytext.toString()] as [string, string]] : [];
  });
}

/**
 * Destroys live collaborations (attached or draining): all with no
 * arguments, a project's with `projectId`, or one file and anything under it
 * with `path`.
 */
export function discardCollaborations(projectId?: string, path?: string): void {
  const matches = (file: { projectId: string; filePath: string }) =>
    projectId === undefined ||
    (file.projectId === projectId &&
      (path === undefined || file.filePath === path || file.filePath.startsWith(path + "/")));
  for (const state of [...live]) {
    const c = controls.get(state);
    if (c && matches(c)) state.destroy();
  }
  removeNotices(matches);
}

/**
 * Whether any collaboration, attached or draining, has unsaved changes, or a
 * notice holds text the user has not downloaded.
 */
export function anyUnsavedChanges(): boolean {
  return [...live].some(hasUnsavedChanges) || hasUnsavedNoticeText();
}

function recovery(
  op: "get" | "discard",
  projectId: string,
  filePath: string,
  shareToken: string | null,
  at: number,
): Promise<RecoveryReply> {
  const key = fileKey(projectId, filePath, shareToken);
  const state = [...live].find((s) => controls.get(s)?.key === key);
  return state ? controls.get(state)!.recovery(op, at) : Promise.resolve({ error: "offline" });
}

/**
 * Asks the server for the text of its recovery file written at `at` (D-202).
 * Resolves `{ error: "offline" }` when there is no collaboration for the file
 * or its socket is not the synced open one, and `{ error: "busy" }` while
 * another request of the collaboration is pending.
 */
export function requestRecoveryText(
  projectId: string,
  filePath: string,
  shareToken: string | null,
  at: number,
): Promise<RecoveryReply> {
  return recovery("get", projectId, filePath, shareToken, at);
}

/** Asks the server to delete its recovery file written at `at`. See requestRecoveryText. */
export function discardRecovery(
  projectId: string,
  filePath: string,
  shareToken: string | null,
  at: number,
): Promise<RecoveryReply> {
  return recovery("discard", projectId, filePath, shareToken, at);
}

// What the editor calls when it leaves a file. Edits made while the
// socket was down live only in the collaboration, so one with unsaved changes
// keeps running (detached from the UI) until the server has saved them, or
// until the same file is opened again and takes it over.
export function releaseCollaboration(state: CollabState): void {
  const c = controls.get(state);
  if (!c || c.isDestroyed() || draining.get(c.key) === state) return;
  flushCollaboration(state);
  if (!c.needsSave()) {
    state.destroy();
    return;
  }
  c.detach();
  draining.set(c.key, state);
  void drain(state, c, c.nextDrainGen());
}

// How often the drain loop rechecks for unsaved changes.
const DRAIN_CHECK_MS = 5000;

async function drain(state: CollabState, c: Controls, gen: number): Promise<void> {
  while (gen === c.drainGen()) {
    await whenSaved(state, DRAIN_CHECK_MS);
    if (gen !== c.drainGen()) return;
    if (!c.needsSave()) {
      state.destroy();
      return;
    }
  }
}

function onBeforeUnload(event: BeforeUnloadEvent): string | undefined {
  for (const state of [...live]) flushCollaboration(state);
  if (anyUnsavedChanges()) {
    event.preventDefault();
    event.returnValue = UNLOAD_MESSAGE;
    return UNLOAD_MESSAGE;
  }
  return undefined;
}

let unloadGuardInstalled = false;

/** Installs the beforeunload handler while a collaboration lives or a notice holds text. */
export function refreshUnloadGuard() {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  const want = live.size > 0 || hasUnsavedNoticeText();
  if (want === unloadGuardInstalled) return;
  if (want) {
    unloadGuardInstalled = true;
    window.addEventListener("beforeunload", onBeforeUnload);
  } else if (typeof window.removeEventListener === "function") {
    unloadGuardInstalled = false;
    window.removeEventListener("beforeunload", onBeforeUnload);
  }
}

subscribeCollabNotices(refreshUnloadGuard);

/** Starts tracking a new collaboration: its controls, and the live set. */
export function register(state: CollabState, c: Controls): void {
  live.add(state);
  controls.set(state, c);
  refreshUnloadGuard();
}

/** Stops tracking a destroyed collaboration. */
export function unregister(state: CollabState): void {
  live.delete(state);
  const key = controls.get(state)!.key;
  if (draining.get(key) === state) draining.delete(key);
  refreshUnloadGuard();
}

/** Removes and returns the draining collaboration for `key`, if any. */
export function takeDraining(key: string): CollabState | undefined {
  const existing = draining.get(key);
  if (existing) draining.delete(key);
  return existing;
}
