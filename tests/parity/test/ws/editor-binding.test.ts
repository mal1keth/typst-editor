// Real CodeMirror editors, bound with the web app's editor binding
// (apps/web/src/lib/collaboration/editor-binding.ts) to the real web client (yjs-setup.ts),
// against the parity server: the editors, the shared texts and the disk must converge. The page
// is a jsdom document (src/web-client.ts loadEditorStack).
// - A crash loses the documents' states too (D-512; ws/restart.test.ts keeps them): the server process
//   SIGKILLed (down) and a new one started on the same port and data
//   dir (up); documents in memory go with the process, the files stay.
// - The disk is read from the project directory; "changed elsewhere" is a write into it.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { authCookie } from "../../src/auth.js";
import { createProject, createShareLink, createUser, openDb, projectDir, type Db } from "../../src/db.js";
import { forgetDocuments, startServer, stopAll, type TestServer } from "../../src/server.js";
import {
  closeClients,
  full,
  loadEditorStack,
  shim,
  withCookie,
  type CMView,
  type EditorBindingHandle,
  type EditorStack,
  type FullCollab,
  type TextSource,
} from "../../src/web-client.js";

const FILE = "main.typ";
const INITIAL = "Hello world";
interface Timers {
  saveMs: number;
  gcMs: number;
}
const FAST: Timers = { saveMs: 200, gcMs: 200 };
const SLOW: Timers = { saveMs: 60_000, gcMs: 60_000 };
const RECONNECT_WAIT_MS = 5000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Waits until `check` passes; throws after `ms`. */
async function until(check: () => boolean, label: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
    await sleep(20);
  }
}

/** Waits until `check` passes or `ms` runs out, so the assertion after it reports what it saw. */
async function settle(check: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await sleep(20);
}

let stack: EditorStack;
let client: EditorStack["client"];
let cm: EditorStack["cm"];

// ── The server side ───────────────────────────────────────────────────

interface Running {
  server: TestServer;
  db: Db;
  ownerId: string;
  ownerCookie: string;
}
const runs: Running[] = [];
/** The server of the running test. */
let current: Running;

const timerEnv = (t: Timers): Record<string, string> => ({
  YJS_SAVE_DEBOUNCE_MS: String(t.saveMs),
  YJS_GC_MS: String(t.gcMs),
});

/** Starts a server with these timers, with an owner. */
async function startWith(timers: Timers): Promise<Running> {
  const server = await startServer({ env: timerEnv(timers) });
  const db = openDb(server);
  const ownerId = createUser(db, "Owner");
  const r = { server, db, ownerId, ownerCookie: await authCookie(ownerId) };
  runs.push(r);
  current = r;
  stack.pointAt(server);
  return r;
}

/** A crash of the machine: the server is killed; its documents (unsaved changes included) are lost. */
async function down(r: Running): Promise<void> {
  await r.server.stop("SIGKILL");
  forgetDocuments(r.server);
}

/** The server comes back on the same port and data dir, with these timers. */
async function up(r: Running, timers: Timers): Promise<void> {
  r.server = await startServer({
    dataDir: r.server.dataDir,
    port: r.server.port,
    env: { ...r.server.env, ...timerEnv(timers) },
  });
}

const filePath = (projectId: string) => join(projectDir(current.server, projectId), FILE);

function disk(projectId: string): string | null {
  try {
    return readFileSync(filePath(projectId), "utf8");
  } catch {
    return null;
  }
}

function writeProjectFile(projectId: string, file: string, text: string): void {
  writeFileSync(join(projectDir(current.server, projectId), file), text);
}

// ── Editors ───────────────────────────────────────────────────────────

interface Editor {
  collab: FullCollab;
  view: CMView;
  binding: EditorBindingHandle | null;
  replaced: string[];
  destroyed: boolean;
  text(): string;
  /** Types at `at`; a function is given the editor's text at dispatch time and returns the position. */
  type(at: number | ((doc: string) => number), text: string): void;
  del(from: number, to: number): void;
  cursor(): number;
  select(from: number, to: number): void;
  undo(): void;
  /** The file is synced and the editor is showing the shared text. */
  synced(): boolean;
  /** Releases the file as the app does. */
  release(): void;
}

const editors: Editor[] = [];

function openEditor(
  projectId: string,
  opts: { initial?: string; shareToken?: string; cookie?: string; readOnly?: boolean } = {},
): Editor {
  const replaced: string[] = [];
  const cookie = opts.shareToken === undefined ? (opts.cookie ?? current.ownerCookie) : "";
  const collab = full(
    withCookie(cookie, () =>
      client.setupCollaboration(
        projectId,
        FILE,
        "",
        () => {},
        () => {},
        undefined,
        opts.shareToken,
        undefined,
        (text) => replaced.push(text),
      ),
    ),
  );
  const view = new cm.EditorView({
    state: cm.EditorState.create({
      doc: opts.initial ?? INITIAL,
      // The app's own extension list: the Typst language is loaded.
      extensions: stack.editorExtensions({ readOnly: opts.readOnly ?? false }),
    }),
    parent: (stack.document as { body: unknown }).body,
  });
  const source: TextSource = client.textSource(collab);
  const bound = stack.binding.bindEditor(view, source);
  const editor: Editor = {
    collab,
    view,
    binding: bound,
    replaced,
    destroyed: false,
    text: () => view.state.doc.toString(),
    type(at, text) {
      const from = typeof at === "function" ? at(view.state.doc.toString()) : at;
      view.dispatch({
        changes: { from, insert: text },
        selection: { anchor: from + text.length },
        userEvent: "input.type",
      });
    },
    del(from, to) {
      view.dispatch({ changes: { from, to }, userEvent: "delete.backward" });
    },
    cursor: () => view.state.selection.main.head,
    select(from, to) {
      view.dispatch({ selection: { anchor: from, head: to } });
    },
    undo() {
      cm.runScopeHandlers(
        view,
        stack.keyboardEvent({ key: "z", code: "KeyZ", ctrlKey: true, bubbles: true, cancelable: true }),
        "editor",
      );
    },
    synced: () => source.synced(),
    release() {
      bound.destroy();
      view.destroy();
      client.releaseCollaboration(collab);
      editor.destroyed = true;
    },
  };
  editors.push(editor);
  return editor;
}

/** Every editor shows the same text, and each equals its own Y.Text. */
function converged(list: Editor[]): boolean {
  const first = list[0].text();
  return list.every((e) => e.text() === first && e.collab.ytext.toString() === first);
}

const texts = (list: Editor[]) => list.map((e) => ({ editor: e.text(), ytext: e.collab.ytext.toString() }));

/** A server with an owner, a project with these files, and editors on it (one per `opts`), synced. */
async function begin(
  files: Record<string, string>,
  delays: Timers,
  ...opts: Array<Parameters<typeof openEditor>[1]>
): Promise<{ r: Running; projectId: string; list: Editor[] }> {
  const r = await startWith(delays);
  const projectId = createProject(r.server, r.db, r.ownerId, files);
  const list = opts.map((o) => openEditor(projectId, o));
  await until(() => list.every((e) => e.synced()), "first sync");
  return { r, projectId, list };
}

beforeAll(async () => {
  stack = await loadEditorStack();
  client = stack.client;
  cm = stack.cm;
});

afterEach(async () => {
  for (const e of editors.splice(0)) {
    if (e.destroyed) continue;
    e.binding?.destroy();
    e.view.destroy();
    e.collab.destroy();
  }
  closeClients();
  client?.discardCollaborations();
  client?.clearCollabNotices();
  shim.reset();
  for (const r of runs.splice(0)) {
    r.db.close();
    await r.server.stop();
  }
});

afterAll(async () => {
  await stopAll();
});

/** A small seeded generator (LCG) in [0, 1). */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("the editor bound to the shared text", () => {
  it("three editors typing concurrently converge", async () => {
    const { projectId, list } = await begin({ [FILE]: INITIAL }, FAST, {}, {}, {});
    shim.messageDelayMs = 20;

    await Promise.all(
      list.map(async (e, index) => {
        const rand = lcg(1234 + index * 7919);
        for (let i = 0; i < 25; i++) {
          const length = e.text().length;
          if (length > 3 && rand() < 0.3) {
            const n = 1 + Math.floor(rand() * 2);
            const from = Math.floor(rand() * (length - n + 1));
            e.del(from, from + n);
          } else {
            const n = 1 + Math.floor(rand() * 3);
            let letters = "";
            for (let k = 0; k < n; k++) letters += String.fromCharCode(97 + Math.floor(rand() * 26));
            e.type(Math.floor(rand() * (length + 1)), letters);
          }
          await sleep(Math.floor(rand() * 16));
        }
      }),
    );

    await until(() => converged(list) && disk(projectId) === list[0].text(), "convergence and disk", 10_000);
    expect(converged(list)).toBe(true);
    expect(disk(projectId)).toBe(list[0].text());
  }, 60_000);

  it("each sees the other's cursor under its real name, following the text, until its owner goes", async () => {
    const r = await startWith(SLOW);
    const projectId = createProject(r.server, r.db, r.ownerId, { [FILE]: INITIAL });
    const link = createShareLink(r.db, projectId, r.ownerId, { permission: "write" });
    const owner = openEditor(projectId);
    const guest = openEditor(projectId, { shareToken: link });
    const sees = (e: Editor, name: string, anchor: number, head = anchor) =>
      until(
        () => JSON.stringify(stack.drawnCursors(e.view)) === JSON.stringify([{ name, anchor, head }]),
        `${name} at ${anchor}-${head}, not ${JSON.stringify(stack.drawnCursors(e.view))}`,
      );
    await sees(owner, "Guest", 0);
    await sees(guest, "Owner", 0);

    owner.select(6, 11);
    await sees(guest, "Owner", 6, 11);
    guest.type(0, "Oh! ");
    await sees(guest, "Owner", 10, 15);
    await sees(owner, "Guest", 4);

    // A client cannot say who it is.
    const forged = { type: "awareness", selection: { anchor: null, head: null }, name: "Owner", userId: r.ownerId, from: 1 };
    guest.collab.ws!.send(JSON.stringify(forged));
    await sees(owner, "Guest", 15);

    // The late one sees both, though neither moves again; a dropped connection comes back as one cursor.
    const late = openEditor(projectId);
    await until(() => stack.drawnCursors(late.view).length === 2, "the late joiner sees both");
    late.release();
    await sees(owner, "Guest", 15);
    owner.collab.ws!.terminate();
    await until(() => stack.drawnCursors(guest.view).length === 0, "the dropped one's cursor goes");
    await until(() => stack.drawnCursors(guest.view).length === 1, "and comes back", RECONNECT_WAIT_MS);

    guest.release();
    await until(() => owner.synced() && stack.drawnCursors(owner.view).length === 0, "gone with its owner");
    expect(owner.text()).toBe("Oh! " + INITIAL);
  }, 30_000);

  it("a file with CRLF line endings reads and saves with \\n", async () => {
    const crlf = "l1\r\nl2\r\nl3\r\n";
    const lf = "l1\nl2\nl3\n";
    const { projectId, list } = await begin({ [FILE]: crlf }, FAST, { initial: lf }, { initial: lf });
    const [a, b] = list;
    expect(texts(list)).toEqual(texts(list).map(() => ({ editor: lf, ytext: lf })));

    a.type(a.text().indexOf("\n"), "Y");
    a.type(a.text().indexOf("l2"), "X");
    await until(() => b.text() === "l1Y\nXl2\nl3\n", "B shows A's edits");
    b.del(b.text().indexOf("l2") + 2, b.text().indexOf("l2") + 3);

    const expected = "l1Y\nXl2l3\n";
    // N9 (D-065): a save keeps the CRLF style of the file.
    const expectedOnDisk = expected.replace(/\n/g, "\r\n");
    await until(() => converged(list) && disk(projectId) === expectedOnDisk, "convergence and disk", 8000);
    expect(texts(list)).toEqual(texts(list).map(() => ({ editor: expected, ytext: expected })));
    expect(disk(projectId)).toBe(expectedOnDisk);
    // The editors and the shared texts never see a "\r".
    for (const t of texts(list).flatMap((x) => [x.editor, x.ytext])) expect(t).not.toContain("\r");
  }, 30_000);

  it("a stream of multi-change edits converges without errors", async () => {
    const { projectId, list } = await begin({ [FILE]: INITIAL }, FAST, {}, {});
    const [a, b] = list;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      shim.messageDelayMs = 20;
      const rand = lcg(4242);
      for (let i = 0; i < 40; i++) {
        const length = b.text().length;
        const count = 2 + Math.floor(rand() * 2);
        const positions = Array.from({ length: count }, () => Math.floor(rand() * (length + 1))).sort((x, y) => x - y);
        const changes: Array<{ from: number; to?: number; insert?: string }> = [];
        let end = -1;
        for (const at of positions) {
          if (at < end) continue;
          if (at < length && rand() < 0.3) {
            changes.push({ from: at, to: at + 1 });
            end = at + 1;
          } else {
            const n = 1 + Math.floor(rand() * 3);
            let letters = "";
            for (let k = 0; k < n; k++) letters += String.fromCharCode(97 + Math.floor(rand() * 26));
            changes.push({ from: at, insert: letters });
            end = at;
          }
        }
        b.view.dispatch({ changes, userEvent: "input.type" });
        await sleep(Math.floor(rand() * 16));
      }
      await until(() => converged(list) && disk(projectId) === a.text(), "convergence and disk", 15_000);
      expect(converged(list)).toBe(true);
      expect(a.collab.ytext.toString()).toBe(a.text());
      expect(disk(projectId)).toBe(a.text());
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  }, 60_000);

  it("a reconnect merges several separate offline edits", async () => {
    const text = "Hello world, this is a test";
    const { projectId, list } = await begin({ [FILE]: text }, FAST, { initial: text }, { initial: text });
    const [a, b] = list;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      shim.holdNewSockets = true;
      a.collab.ws!.terminate();
      // A types at three separate places while away (right to left, so the offsets hold).
      a.type(a.text().length, "<3>");
      a.type(a.text().indexOf("this"), "<2>");
      a.type(0, "<1>");
      // B types at two other places.
      b.type(b.text().indexOf("a test"), "[2]");
      b.type(b.text().indexOf(","), "[1]");
      await until(() => disk(projectId) === b.text() && b.text().includes("[1]") && b.text().includes("[2]"), "B saved");

      shim.holdNewSockets = false;
      await sleep(100);
      for (const s of shim.sockets) s.release();
      const expected = "<1>Hello world[1], <2>this is [2]a test<3>";
      await until(() => converged(list) && disk(projectId) === expected, "convergence and disk", 15_000);
      expect(texts(list)).toEqual(texts(list).map(() => ({ editor: expected, ytext: expected })));
      expect(disk(projectId)).toBe(expected);
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  }, 60_000);

  it("a remote edit before the cursor keeps the cursor on the same character", async () => {
    const { projectId, list } = await begin({ [FILE]: INITIAL }, FAST, {}, {});
    const [a, b] = list;
    a.select(6, 6);
    b.type(0, "Hi, ");
    await until(() => a.text() === "Hi, Hello world", "A shows B's edit");
    expect(a.view.state.doc.sliceString(a.cursor(), a.cursor() + 1)).toBe("w");

    a.type(a.cursor(), "big ");
    await until(() => converged(list) && disk(projectId) === "Hi, Hello big world", "convergence", 8000);
    expect(texts(list)).toEqual(
      texts(list).map(() => ({ editor: "Hi, Hello big world", ytext: "Hi, Hello big world" })),
    );
    expect(disk(projectId)).toBe("Hi, Hello big world");
  }, 30_000);

  it("a format-bar wrap during concurrent typing stays valid", async () => {
    const { projectId, list } = await begin({ [FILE]: "Hello world, again" }, FAST, { initial: "Hello world, again" }, { initial: "Hello world, again" });
    const [a, b] = list;
    shim.messageDelayMs = 30;

    b.type(8, "X");
    b.type(b.text().length, " and again");
    a.view.dispatch({
      changes: [
        { from: 6, insert: "*" },
        { from: 11, insert: "*" },
      ],
      annotations: cm.isolateHistory.of("full"),
      userEvent: "input.format",
    });

    const expected = "Hello *woXrld*, again and again";
    await until(() => converged(list) && disk(projectId) === expected, "convergence", 10_000);
    expect(a.text()).toBe(expected);
    expect(b.text()).toBe(expected);
    expect(disk(projectId)).toBe(expected);
  }, 30_000);

  it("undo after a remote edit undoes only the local edit", async () => {
    const { projectId, list } = await begin({ [FILE]: INITIAL }, FAST, {}, {});
    const [a, b] = list;
    a.type(0, "A ");
    b.type(b.text().length, " B");
    await until(() => converged(list) && a.text() === "A Hello world B", "both edits seen", 8000);

    a.undo();
    await until(() => converged(list) && disk(projectId) === "Hello world B", "undo", 8000);
    expect(a.text()).toBe("Hello world B");
    expect(b.text()).toBe("Hello world B");
    expect(disk(projectId)).toBe("Hello world B");
  }, 30_000);

  it("a server restart with unsaved edits restores the tab's text, once", async () => {
    const { projectId, r, list } = await begin({ [FILE]: INITIAL }, SLOW, {});
    const [a] = list;
    a.type(11, "!");
    await until(() => !!a.collab.ws && a.collab.ws.log.includes("sent:update"), "edit sent");
    await sleep(100);
    expect(disk(projectId)).toBe(INITIAL);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = a.collab.ws;
      await down(r);
      await up(r, FAST);
      await until(() => !!a.collab.ws && a.collab.ws !== before && a.collab.ws.log.includes("handled:sync"), "resync", RECONNECT_WAIT_MS);
      await until(() => !!a.collab.ws && a.collab.ws.log.includes("handled:restored"), "restore acknowledged");
      await settle(() => disk(projectId) === "Hello world!");

      expect(a.text()).toBe("Hello world!");
      expect(a.collab.ytext.toString()).toBe("Hello world!");
      expect(disk(projectId)).toBe("Hello world!");
      // Counting: the restore is answered and saved, nothing is left unsaved.
      await settle(() => !client.hasUnsavedChanges(a.collab));
      expect(client.hasUnsavedChanges(a.collab)).toBe(false);

      a.type(12, "?");
      const b = openEditor(projectId);
      await until(() => b.synced(), "B's sync");
      const all = [a, b];
      await until(() => converged(all) && disk(projectId) === "Hello world!?", "convergence", 8000);
      expect(a.text()).toBe("Hello world!?");
      expect(b.text()).toBe("Hello world!?");
      expect(disk(projectId)).toBe("Hello world!?");
    } finally {
      warn.mockRestore();
    }
  }, 60_000);

  it("the server's text wins after a restart, and the rebind writes nothing", async () => {
    const { projectId, r, list } = await begin({ [FILE]: INITIAL }, FAST, {});
    const [a] = list;
    const view = a.view;

    const before = a.collab.ws;
    await down(r);
    writeProjectFile(projectId, FILE, "Changed elsewhere");
    await up(r, FAST);
    await until(() => !!a.collab.ws && a.collab.ws !== before && a.collab.ws.log.includes("handled:sync"), "resync", RECONNECT_WAIT_MS);
    await settle(() => a.text() === "Changed elsewhere");

    expect(a.view).toBe(view);
    expect(a.text()).toBe("Changed elsewhere");
    expect(a.collab.ytext.toString()).toBe("Changed elsewhere");
    expect(a.replaced).toContain("Changed elsewhere");
    // Counting: nothing unsaved, and the rebind sent no update.
    expect(client.hasUnsavedChanges(a.collab)).toBe(false);
    expect(client.anyUnsavedChanges()).toBe(false);
    expect(a.collab.ws!.sent.filter((m) => m.type === "update")).toEqual([]);

    a.type(17, "!");
    await settle(() => disk(projectId) === "Changed elsewhere!");
    expect(disk(projectId)).toBe("Changed elsewhere!");
    expect(a.text()).toBe("Changed elsewhere!");
  }, 60_000);

  it("the server's text wins after a restart with a two-hunk difference", async () => {
    const { projectId, r, list } = await begin({ [FILE]: INITIAL }, FAST, {});
    const [a] = list;
    const view = a.view;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const before = a.collab.ws;
      await down(r);
      const changed = "Oh, Hello world and more";
      writeProjectFile(projectId, FILE, changed);
      await up(r, FAST);
      await until(() => !!a.collab.ws && a.collab.ws !== before && a.collab.ws.log.includes("handled:sync"), "resync", RECONNECT_WAIT_MS);
      await settle(() => a.text() === changed);
      expect(a.view).toBe(view);
      expect(a.text()).toBe(changed);
      expect(a.collab.ytext.toString()).toBe(changed);

      a.type(changed.length, "!");
      await settle(() => disk(projectId) === changed + "!");
      expect(disk(projectId)).toBe(changed + "!");
      expect(a.text()).toBe(changed + "!");
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  }, 60_000);

  it("typing before the first sync is kept once", async () => {
    const r = await startWith(FAST);
    const projectId = createProject(r.server, r.db, r.ownerId, { [FILE]: INITIAL });
    shim.holdNewSockets = true;
    const a = openEditor(projectId, { initial: INITIAL });
    await until(() => !!a.collab.ws, "socket");
    shim.holdNewSockets = false;
    a.type(6, "big ");
    expect(a.synced()).toBe(false);
    await sleep(100);
    a.collab.ws!.release();
    await until(() => a.synced(), "sync");

    await until(() => a.text() === "Hello big world" && a.collab.ytext.toString() === "Hello big world", "text", 5000);
    await until(() => disk(projectId) === "Hello big world", "disk", 5000);
    expect(a.text()).toBe("Hello big world");
    expect(a.collab.ytext.toString()).toBe("Hello big world");
    expect(disk(projectId)).toBe("Hello big world");
  }, 30_000);

  it("reconnecting to the same document keeps the editor and its cursor", async () => {
    const { projectId, list } = await begin({ [FILE]: INITIAL }, FAST, {}, {});
    const [a, b] = list;
    const view = a.view;
    a.select(6, 6);

    const before = a.collab.ws!;
    before.terminate();
    b.type(0, "B ");
    await until(() => disk(projectId) === "B Hello world", "saved");
    await until(() => !!a.collab.ws && a.collab.ws !== before && a.collab.ws.log.includes("handled:sync"), "reconnect", RECONNECT_WAIT_MS);
    await settle(() => a.text() === "B Hello world");

    expect(a.view).toBe(view);
    expect(a.text()).toBe("B Hello world");
    expect(a.view.state.doc.sliceString(a.cursor(), a.cursor() + 5)).toBe("world");
  }, 30_000);

  it("a background collaboration is taken over, not duplicated", async () => {
    const { projectId, list } = await begin({ [FILE]: INITIAL }, FAST, {});
    const [a] = list;

    shim.holdNewSockets = true;
    const before = a.collab.ws!;
    before.terminate();
    a.type(11, "!");
    expect(a.text()).toBe("Hello world!");

    // The app lets the file go; the collaboration keeps draining.
    a.release();
    const oldView = a.view;
    const oldText = oldView.state.doc.toString();
    a.collab.ytext.doc!.transact(() => a.collab.ytext.insert(0, ">"));
    a.collab.ytext.doc!.transact(() => a.collab.ytext.delete(0, 1));
    expect(oldView.state.doc.toString()).toBe(oldText);

    // Reopen the file: the same collaboration comes back.
    const again = openEditor(projectId, { initial: INITIAL });
    expect(again.collab).toBe(a.collab);
    expect(again.text()).toBe("Hello world!");
    expect(again.collab.ytext.toString()).toBe("Hello world!");

    // The server comes back (the held sockets are let go).
    shim.holdNewSockets = false;
    await sleep(100);
    for (const s of shim.sockets) s.release();
    await until(() => disk(projectId) === "Hello world!", "disk", 10_000);
    await settle(() => again.text() === "Hello world!" && again.collab.ytext.toString() === "Hello world!");
    expect(again.text()).toBe("Hello world!");
    expect(again.collab.ytext.toString()).toBe("Hello world!");
    expect(disk(projectId)).toBe("Hello world!");
    expect(editors.filter((e) => e.collab === a.collab && !e.destroyed)).toHaveLength(1);
  }, 60_000);

  it("undo after a rebuild does not reach into the replaced doc", async () => {
    const { projectId, r, list } = await begin({ [FILE]: INITIAL }, SLOW, {});
    const [a] = list;
    a.type(11, "!");
    await until(() => !!a.collab.ws && a.collab.ws.log.includes("sent:update"), "edit sent");
    await sleep(100);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = a.collab.ws;
      await down(r);
      await up(r, FAST);
      await until(() => !!a.collab.ws && a.collab.ws !== before && a.collab.ws.log.includes("handled:sync"), "resync", RECONNECT_WAIT_MS);
      await until(() => !!a.collab.ws && a.collab.ws.log.includes("handled:restored"), "restore acknowledged");
      await settle(() => disk(projectId) === "Hello world!");

      a.undo();
      await sleep(300);
      const b = openEditor(projectId);
      await until(() => b.synced(), "B's sync");
      await sleep(300);
      expect(a.text()).toBe("Hello world!");
      expect(a.collab.ytext.toString()).toBe("Hello world!");
      expect(b.text()).toBe("Hello world!");
      expect(disk(projectId)).toBe("Hello world!");
    } finally {
      warn.mockRestore();
    }
  }, 60_000);

  it("read-only share-link viewers follow live and write links type", async () => {
    const r = await startWith(FAST);
    const projectId = createProject(r.server, r.db, r.ownerId, { [FILE]: INITIAL });
    const readLink = createShareLink(r.db, projectId, r.ownerId, { permission: "read" });
    const writeLink = createShareLink(r.db, projectId, r.ownerId, { permission: "write" });
    const list = [{}, { shareToken: readLink, readOnly: true }, { shareToken: writeLink }].map((o) =>
      openEditor(projectId, o),
    );
    await until(() => list.every((e) => e.synced()), "first sync");
    const [owner, viewer, writer] = list;
    expect(viewer.view.state.readOnly).toBe(true);

    owner.type(11, "!");
    await until(() => viewer.text() === "Hello world!", "viewer sees the owner");
    expect(viewer.view.state.readOnly).toBe(true);

    // The writer types after the owner's edit has reached it, at the end of its text as it is then.
    await until(() => writer.text() === "Hello world!", "writer sees the owner");
    writer.type((doc) => doc.length, "?");
    await until(() => converged(list) && disk(projectId) === "Hello world!?", "convergence", 8000);
    expect(owner.text()).toBe("Hello world!?");
    expect(viewer.text()).toBe("Hello world!?");
    expect(viewer.view.state.readOnly).toBe(true);
    expect(disk(projectId)).toBe("Hello world!?");
  }, 30_000);
});
