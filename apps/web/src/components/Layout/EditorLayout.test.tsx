// @vitest-environment jsdom
/* eslint-disable @typescript-eslint/no-explicit-any -- the stubs take whatever props EditorLayout passes */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The latest props of each child that is stubbed out below, by name. */
const child = vi.hoisted(() => ({}) as Record<string, any>);
const collab = vi.hoisted(() => ({
  owns: false,
  saved: true,
  released: 0,
  setups: 0,
  /** The callbacks EditorLayout gave the last collaboration. */
  on: {} as Record<string, (...args: any[]) => void>,
}));

vi.mock("@/components/Editor/EditorPanel", () => ({
  EditorPanel: (props: any) => {
    props.handleRef.current = { notePresyncSave: child.notePresyncSave, insertText: child.insertText };
    child.editor = props;
    return <textarea readOnly value={props.initialContent} />;
  },
}));
// The language needs wasm, which does not load under jsdom.
vi.mock("@/components/Editor/editorTheme", () => ({ paperTheme: [], paperHighlight: [], typstLanguage: () => [] }));
vi.mock("@/components/Preview/PreviewPanel", () => ({ PreviewPanel: () => null }));
vi.mock("@/components/FileTree/FileTree", () => ({ FileTree: (props: any) => ((child.tree = props), null) }));
vi.mock("@/components/GitHub/GitHubPanel", () => ({ GitHubPanel: (props: any) => ((child.github = props), null) }));
vi.mock("@/components/Layout/Toolbar", () => ({
  Toolbar: (props: any) => {
    child.toolbar = props;
    return <p id="status">{props.autoPullStatus}</p>;
  },
}));
vi.mock("./ExportDialog", () => ({ ExportDialog: (props: any) => ((child.export = props), null) }));
vi.mock("@/components/History/HistoryView", () => ({ HistoryView: (props: any) => ((child.history = props), null) }));
vi.mock("@/components/Share/ShareDialog", () => ({ ShareDialog: (props: any) => ((child.share = props), null) }));
vi.mock("@/lib/textHash", () => ({ textHash: async (text: string) => `hash of ${text}` }));
vi.mock("@/lib/download", () => ({
  downloadText: (...args: any[]) => child.downloadText(...args),
  downloadBlob: (...args: any[]) => child.downloadBlob(...args),
}));
vi.mock("@/hooks/useTypstCompiler", () => ({
  TYPST_VERSION: "0.14",
  makePdf: (...args: any[]) => child.makePdf(...args),
  resetWorker: () => child.resetWorker(),
  useTypstCompiler: () => ({
    error: null,
    compiling: false,
    diagnostics: [],
    clearDiagnostics: () => {},
    pages: [],
    doc: child.doc,
    triggerCompile: () => child.compile(),
    held: child.held,
    compileNow: () => child.compileNow(),
    jumpFromClick: async () => null,
    locateCursor: async () => [],
    textAt: () => null,
    fonts: child.fonts,
  }),
}));
vi.mock("@/lib/collaboration/yjs-setup", () => ({
  UNLOAD_MESSAGE: "unsaved",
  setupCollaboration: (...a: any[]) => {
    collab.setups++;
    collab.on = { text: a[3], status: a[4], users: a[5], tooLarge: a[7], remote: a[8], restored: a[9], unmerged: a[10] };
    return {};
  },
  collaborationOwnsFile: (c: unknown) => c !== null && collab.owns,
  collaborationDiskHash: () => null,
  textSource: () => ({ synced: () => collab.owns, onSync: () => () => {}, onComments: () => () => {} }),
  whenProjectSaved: async () => collab.saved,
  releaseCollaboration: () => void collab.released++,
  flushCollaboration: () => {},
  discardCollaborations: () => {},
  getCollabNotices: () => child.notices,
  subscribeCollabNotices: () => () => {},
}));

import { api, ApiError, type ProjectWithFiles } from "@/lib/api";
import { useProjectStore } from "@/stores/projectStore";
import { editorExtensions } from "@/components/Editor/editorExtensions";
import { EditorLayout } from "./EditorLayout";

let root: Root;
let host: HTMLElement;

const editorText = () => host.querySelector("textarea")!.value;
const status = () => host.querySelector("#status")!.textContent;
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const type = (text: string) => act(async () => child.editor.onChange(text, true));
/** The classes of the notice with the text. */
const notice = (text: string) => [...host.querySelectorAll('[role="status"]')].find((n) => n.textContent!.includes(text))!.className;
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === text);
const press = (text: string) => act(async () => button(text)!.click());
const files = (...paths: string[]) => paths.map((path) => ({ path, isDirectory: false })) as ProjectWithFiles["files"];

async function open(pull: object = { pulled: false }, onPull = async () => {}) {
  vi.spyOn(api.github, "autoPull").mockImplementation(async () => {
    await onPull();
    return pull as never;
  });
  await act(async () => {
    root.render(
      <MemoryRouter>
        <EditorLayout projectId="p" onBack={() => {}} />
      </MemoryRouter>,
    );
    await vi.advanceTimersByTimeAsync(0);
  });
  await wait(0);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never;
  window.alert = vi.fn();
  useProjectStore.setState(useProjectStore.getInitialState(), true);
  Object.assign(collab, { owns: false, saved: true, released: 0 });
  Object.assign(child, { doc: null, export: undefined, fonts: { families: [], problems: [] }, notices: [], notePresyncSave: vi.fn(), insertText: vi.fn(), downloadText: vi.fn(), downloadBlob: vi.fn(), makePdf: vi.fn(), compile: vi.fn(), compileNow: vi.fn(), resetWorker: vi.fn(), held: false });
  vi.spyOn(api.projects, "get").mockResolvedValue({
    id: "p",
    name: "Doc",
    mainFile: "main.typ",
    githubRepoFullName: "o/r",
    files: files("main.typ", "b.typ"),
  } as never);
  vi.spyOn(api.files, "get").mockResolvedValue({ content: "disk" } as never);
  vi.spyOn(api.files, "put").mockResolvedValue({ ok: true } as never);
  vi.spyOn(api.comments, "list").mockResolvedValue({ threads: [], admin: false });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  localStorage.clear();
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("has comments for those who may edit only, and shows them although the file pane is folded", async () => {
  collab.owns = true;
  await open();
  await act(async () => child.toolbar.onToggleFilePane());
  await act(async () => child.toolbar.onComments());
  expect(host.querySelector('[aria-label="Comments"]')).not.toBeNull();
  await act(async () => child.toolbar.onGitHub());
  expect(host.querySelector('[aria-label="Comments"]')).toBeNull();

  vi.mocked(api.comments.list).mockClear();
  vi.spyOn(api.shared, "project").mockResolvedValue({ id: "p", name: "Doc", mainFile: "main.typ", files: files("main.typ"), permission: "read" } as never);
  vi.spyOn(api.shared, "fileGet").mockResolvedValue({ content: "disk" } as never);
  await act(async () => root.render(<MemoryRouter><EditorLayout projectId="p" shareToken="view" onBack={() => {}} /></MemoryRouter>));
  await wait(0);
  expect(child.toolbar.onComments).toBeUndefined();
  expect(child.editor.comments).toBeUndefined();
  expect(api.comments.list).not.toHaveBeenCalled();
});

it("says which fonts can't be used, until it is dismissed", async () => {
  child.fonts = { families: [], problems: ["a.ttf can't be read"] };
  await open();
  expect(host.textContent).toContain("a.ttf can't be read");
  await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "Dismiss")!.click());
  expect(host.textContent).not.toContain("a.ttf");
});

it.each([{ ctrlKey: true }, { metaKey: true }])("compiles once on %o and Enter in the editor, and leaves the text alone", async (mod) => {
  await open();
  child.compileNow.mockClear();
  const view = new EditorView({ doc: "one\ntwo", extensions: editorExtensions({ readOnly: false }), parent: document.body });
  const key = new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true, cancelable: true, ...mod });
  await act(async () => void view.contentDOM.dispatchEvent(key));
  expect([view.state.doc.toString(), key.defaultPrevented]).toEqual(["one\ntwo", true]);
  expect(child.compileNow).toHaveBeenCalledTimes(1);
  view.destroy();
});

describe("EditorLayout: Download PDF", () => {
  it("saves the PDF with the typed text, then compiles the preview again, also when it failed", async () => {
    await open();
    await type("typed");
    const pdf = new Blob(["%PDF-1.7"]);
    child.compile.mockClear();
    child.makePdf.mockImplementation(async () => (expect(child.compile).not.toHaveBeenCalled(), pdf));
    await act(async () => child.toolbar.onExportPdf());
    expect(child.makePdf.mock.calls[0].slice(0, 4)).toEqual(["p", "main.typ", "main.typ", "typed"]);
    expect(child.downloadBlob).toHaveBeenCalledWith(pdf, "doc.pdf");
    expect(child.compile).toHaveBeenCalledTimes(1);

    child.makePdf.mockRejectedValue(new Error("offline"));
    await act(async () => child.toolbar.onExportPdf());
    expect(notice("PDF export failed: offline")).toContain("border-danger");
    expect(child.compile).toHaveBeenCalledTimes(2);
    expect(child.downloadBlob).toHaveBeenCalledTimes(1);
    expect(child.resetWorker).not.toHaveBeenCalled();
  });

  it("gets a new compiler after a failure while the preview waits for a click, which only a click ends", async () => {
    child.held = true;
    await open();
    child.makePdf.mockRejectedValue(new Error("crashed"));
    await act(async () => child.toolbar.onExportPdf());
    expect(child.resetWorker).toHaveBeenCalledTimes(1);
    expect(child.compileNow).not.toHaveBeenCalled();
    child.toolbar.onCompile();
    expect(child.compileNow).toHaveBeenCalledTimes(1);
  });

  it("says when it was made offline; a PDF for the link may not be", async () => {
    await open();
    const pdf = new Blob(["%PDF-1.7"]);
    child.makePdf.mockImplementation(async (...args: any[]) => (args[5]?.(), pdf));
    await act(async () => child.toolbar.onShare());
    expect(await child.share.makePdf()).toBe(pdf);
    // The whole document, without a standard.
    expect(child.makePdf.mock.calls[0].slice(5)).toEqual([undefined, undefined]);
    expect(host.textContent).not.toContain("Offline:");

    await act(async () => child.toolbar.onExportPdf());
    expect(child.downloadBlob).toHaveBeenCalledWith(pdf, "doc.pdf");
    expect(notice("Offline: recent changes in other files may be missing")).toContain("border-warning");
  });
});

it("EditorLayout: the export dialog's choices reach the PDF", async () => {
  child.doc = { pages: [{}] };
  await open();
  await act(async () => child.toolbar.onExport());
  await vi.waitFor(() => act(async () => expect(child.export).toBeDefined()));
  const pdf = new Blob(["%PDF-1.7"]);
  child.makePdf.mockResolvedValue(pdf);
  const options = { pages: "2", standard: "a-2u" };
  await act(async () => expect(await child.export.makePdf(options)).toBe(pdf));
  expect(child.makePdf.mock.lastCall[6]).toEqual(options);
});

describe("EditorLayout: saving", () => {
  it("marks a file modified until its text is the saved one again, and saves 1.5 s after typing", async () => {
    await open();
    await type("disk+");
    expect([...child.tree.modifiedFiles]).toEqual(["main.typ"]);
    await type("disk");
    expect([...child.tree.modifiedFiles]).toEqual([]);
    await type("new");
    await wait(1499);
    expect(api.files.put).not.toHaveBeenCalled();
    await wait(1);
    expect(vi.mocked(api.files.put).mock.calls).toEqual([["p", "main.typ", "new", "hash of disk"]]);
    expect(child.notePresyncSave).toHaveBeenCalledWith("new");
  });

  it("leaves the save to a collaboration that owns the file", async () => {
    await open();
    collab.owns = true;
    await type("new");
    await wait(5000);
    expect(api.files.put).not.toHaveBeenCalled();
  });

  it("drops a pending save when the server's text replaces this tab's", async () => {
    await open();
    await type("mine");
    await act(async () => collab.on.remote!("theirs"));
    expect([...child.tree.modifiedFiles]).toEqual([]);
    await wait(5000);
    expect(api.files.put).not.toHaveBeenCalled();
  });

  it("saves the previous file, and releases its collaboration once, when another is opened", async () => {
    await open();
    await type("mine");
    await act(async () => child.tree.onSelectFile("b.typ"));
    await wait(0);
    expect(vi.mocked(api.files.put).mock.calls.map((c) => c.slice(1, 3))).toEqual([["main.typ", "mine"]]);
    expect(child.tree.activeFilePath).toBe("b.typ");
    expect(collab.released).toBe(1);
    await wait(5000);
    expect(api.files.put).toHaveBeenCalledTimes(1);
  });
});

describe("EditorLayout: a file that can't be loaded", () => {
  const offline = () => vi.mocked(api.files.get).mockRejectedValue(new TypeError("Load failed"));

  it("is never shown, saved, sent live or exported as an empty text", async () => {
    offline();
    collab.setups = 0;
    await open();
    expect(host.querySelector("textarea")).toBeNull();
    expect(collab.setups).toBe(0);
    await act(async () => child.toolbar.onGitHub());
    await act(async () => child.github.onBeforePush());
    await act(async () => child.toolbar.onExportPdf());
    expect(child.makePdf.mock.calls[0][3]).toBeNull();
    await act(async () => child.tree.onSelectFile("b.typ"));
    await wait(60_000);
    expect(api.files.put).not.toHaveBeenCalled();
  });

  it("is marked as open at once, and tried again by itself until its text is there", async () => {
    let load!: (file: object) => void;
    vi.mocked(api.files.get).mockReturnValueOnce(new Promise((resolve) => (load = resolve)) as never);
    await open();
    expect(child.tree.activeFilePath).toBe("main.typ");
    expect(host.textContent).toContain("Loading main.typ…");
    expect(host.textContent).not.toContain("Select a file");
    load({ content: "disk" });
    await wait(0);
    expect(editorText()).toBe("disk");

    offline();
    await act(async () => child.tree.onSelectFile("b.typ"));
    await wait(0);
    expect(host.textContent).toContain("b.typ could not be loaded. Trying again…");
    await wait(2000);
    expect(api.files.get).toHaveBeenCalledTimes(3);
    vi.mocked(api.files.get).mockResolvedValue({ content: "b" } as never);
    await wait(3999);
    expect(host.querySelector("textarea")).toBeNull();
    await wait(1);
    expect(editorText()).toBe("b");
    await type("b+");
    await wait(1500);
    expect(vi.mocked(api.files.put).mock.calls).toEqual([["p", "b.typ", "b+", "hash of b"]]);
  });

  it("never gets the text of a file that was reset just before it was opened", async () => {
    await open();
    let reset!: (file: object) => void;
    vi.mocked(api.files.get).mockReturnValueOnce(new Promise((resolve) => (reset = resolve)) as never);
    await act(async () => void child.tree.onResetFile("main.typ"));
    offline();
    await act(async () => child.tree.onSelectFile("b.typ"));
    await act(async () => reset({ content: "main" }));
    expect(host.querySelector("textarea")).toBeNull();
    expect(host.textContent).toContain("b.typ could not be loaded");
  });

  it("is tried at once when online again, and no more once the editor is closed", async () => {
    offline();
    await open();
    await act(async () => void window.dispatchEvent(new Event("online")));
    expect(api.files.get).toHaveBeenCalledTimes(2);
    await act(async () => root.render(null));
    await wait(60_000);
    expect(api.files.get).toHaveBeenCalledTimes(2);
  });
});

describe("EditorLayout: GitHub", () => {
  it("pulls once when the project opens, shows the pulled text and says so for 4 s", async () => {
    await open({ pulled: true, fileCount: 2 }, async () => {
      vi.mocked(api.github.autoPull).mockResolvedValue({ pulled: false } as never);
      vi.mocked(api.files.get).mockResolvedValue({ content: "pulled" } as never);
    });
    expect(editorText()).toBe("pulled");
    await wait(3999);
    expect(status()).toBe("Pulled 2 files from GitHub");
    await wait(1);
    expect(status()).toBe("");
    expect(api.github.autoPull).toHaveBeenCalledTimes(1);
  });

  it("doesn't pull again when the project reloads, but does when it is linked to another repository", async () => {
    await open();
    await act(async () => child.toolbar.onGitHub());
    await act(async () => child.github.onPullComplete());
    expect(api.projects.get).toHaveBeenCalledTimes(2);
    expect(api.github.autoPull).toHaveBeenCalledTimes(1);
    const { currentProject } = useProjectStore.getState();
    await act(async () =>
      useProjectStore.setState({ currentProject: { ...currentProject!, githubRepoFullName: "o/other" } }),
    );
    expect(api.github.autoPull).toHaveBeenCalledTimes(2);
  });

  it.each(["o/before", "o/r"])("waits for its own project when one linked to %s was open before", async (githubRepoFullName) => {
    const own = await api.projects.get("p");
    let load!: (project: typeof own) => void;
    vi.mocked(api.projects.get).mockReturnValueOnce(new Promise((resolve) => (load = resolve)));
    useProjectStore.setState({ currentProject: { id: "a", githubRepoFullName, files: [] } as never });
    await open();
    expect(api.github.autoPull).not.toHaveBeenCalled();
    load(own);
    await wait(0);
    expect(api.github.autoPull).toHaveBeenCalledTimes(1);
  });

  it("ignores the answer for a repository the project is no longer linked to", async () => {
    let answer = () => {};
    await open({ reason: "never-synced" }, () => new Promise((resolve) => (answer = resolve)));
    vi.mocked(api.github.autoPull).mockResolvedValue({ pulled: false } as never);
    const { currentProject } = useProjectStore.getState();
    await act(async () =>
      useProjectStore.setState({ currentProject: { ...currentProject!, githubRepoFullName: "o/other" } }),
    );
    answer();
    await wait(0);
    expect(status()).toBe("");
  });

  it("leaves the store alone when a pull answers after the editor closed", async () => {
    let answer = () => {};
    await open({ pulled: true, fileCount: 2 }, () => new Promise((resolve) => (answer = resolve)));
    await act(async () => root.render(null));
    answer();
    await wait(0);
    expect(api.projects.get).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ reason: "diverged", conflicts: ["a.typ"] }, 15000, "both changed 1 file: a.typ. Nothing was pulled"],
    [{ reason: "error", error: "no access" }, 8000, "Auto-pull from GitHub failed: no access"],
    [{ reason: "never-synced" }, 8000, "Not pulled from GitHub yet"],
  ])("shows %j for %i ms", async (result, ms, text) => {
    await open(result);
    expect(status()).toContain(text);
    await wait(ms - 1);
    expect(status()).toContain(text);
    await wait(1);
    expect(status()).toBe("");
  });

  it("shows the panel although the file pane is folded, and closes it only when it is shown", async () => {
    await open();
    const { onToggleFilePane } = child.toolbar;
    const tap = () => act(async () => child.toolbar.onGitHub());
    await act(async () => onToggleFilePane());
    await tap();
    expect(child.toolbar).toMatchObject({ filePaneCollapsed: false, showingGitHub: true });
    await act(async () => onToggleFilePane());
    expect(child.toolbar.showingGitHub).toBe(false);
    await tap();
    expect(child.toolbar).toMatchObject({ filePaneCollapsed: false, showingGitHub: true });
    await tap();
    expect(child.toolbar).toMatchObject({ filePaneCollapsed: false, showingGitHub: false });
  });

  it("saves the typed text before a push, once, and stops the push when it can't", async () => {
    await open();
    await act(async () => child.toolbar.onGitHub());
    await type("mine");
    await act(async () => child.github.onBeforePush());
    await wait(5000);
    expect(vi.mocked(api.files.put).mock.calls.map((c) => c[2])).toEqual(["mine"]);
    collab.owns = true;
    collab.saved = false;
    await expect(child.github.onBeforePush()).rejects.toThrow("not saved yet");
    expect(api.files.put).toHaveBeenCalledTimes(1);
  });

  it("drops a pending save and shows the new text after a pull", async () => {
    await open();
    await act(async () => child.toolbar.onGitHub());
    await type("mine");
    vi.mocked(api.files.get).mockResolvedValue({ content: "pulled" } as never);
    await act(async () => child.github.onPullComplete());
    await wait(5000);
    expect(editorText()).toBe("pulled");
    expect(api.files.put).not.toHaveBeenCalled();
    await act(async () => child.github.onClose());
    expect([...child.tree.modifiedFiles]).toEqual([]);
  });
});

describe("EditorLayout: files", () => {
  it("shows why a move, a copy or an upload failed", async () => {
    await open();
    const fail = (why: string) => vi.fn().mockRejectedValue(new Error(why)) as never;
    vi.spyOn(api.files, "move").mockImplementation(fail("move"));
    vi.spyOn(api.files, "duplicate").mockImplementation(fail("copy"));
    vi.spyOn(api.files, "upload").mockImplementation(fail("upload"));
    await act(async () => child.tree.onMoveFile("b.typ", "c.typ"));
    await act(async () => child.tree.onDuplicateFile("b.typ"));
    await act(async () => child.tree.onUploadFiles("", [new File(["x"], "x.png")]));
    expect(vi.mocked(window.alert).mock.calls).toEqual([["move"], ["copy"], ["upload"]]);
  });

  it("uploads pasted images under free names and links them one after the other", async () => {
    await open();
    const upload = vi
      .spyOn(api.files, "upload")
      .mockRejectedValueOnce(new ApiError("exists", 409))
      .mockResolvedValue({ ok: true } as never);
    const image = () => new File(["x"], "x", { type: "image/png" });
    await act(async () => child.editor.onPasteFiles([image(), image()], 5));
    const names = upload.mock.calls.map((c) => c[1]);
    expect(names).toHaveLength(3);
    expect(names[1]).not.toBe(names[0]);
    const first = `#image("${names[1]}")\n`;
    expect(vi.mocked(child.insertText).mock.calls).toEqual([
      [5, first],
      [5 + first.length, `#image("${names[2]}")\n`],
    ]);
    upload.mockRejectedValue(new Error("too big"));
    await act(async () => child.editor.onPasteFiles([image()], 0));
    expect(window.alert).toHaveBeenCalledWith("too big");
  });

  it("puts a file back to its saved text", async () => {
    await open();
    await type("mine");
    vi.mocked(api.files.get).mockResolvedValue({ content: "saved elsewhere" } as never);
    await act(async () => child.tree.onResetFile("main.typ"));
    expect(editorText()).toBe("saved elsewhere");
    expect([...child.tree.modifiedFiles]).toEqual([]);
  });
});

describe("EditorLayout: notices", () => {
  it("offers the text of edits that could not be merged until dismissed", async () => {
    await open();
    await act(async () => child.editor.onUnmergedEdits("one"));
    expect(host.textContent).toContain("could not be merged with the shared version");
    await act(async () => collab.on.unmerged!("two"));
    expect(host.textContent).toContain("too large to merge live");
    await press("Download your version");
    expect(vi.mocked(child.downloadText).mock.calls).toEqual([
      ["main.typ", "one", "yours"],
      ["main.typ", "two", "yours-2"],
    ]);
    await press("Dismiss");
    expect(button("Download your version")).toBeUndefined();
    await act(async () => child.editor.onUnmergedEdits("three"));
    expect(host.textContent).toContain("could not be merged with the shared version");
  });

  it("says when offline edits replaced a newer version, and opens that file's history", async () => {
    await open();
    await act(async () => collab.on.restored!());
    await press("Show History");
    expect(child.history.fileFilter).toBe("main.typ");
    expect(child.history.selectedFile).toBe("main.typ");
    await press("Dismiss");
    expect(host.textContent).not.toContain("replaced a newer version");
  });

  it("shows the connection, a document too large to sync and a lost sync; opening a file clears the last two", async () => {
    await open();
    expect(host.textContent).toContain("Offline");
    await act(async () => {
      collab.on.status!(true);
      collab.on.tooLarge!("");
      child.editor.onSyncLost();
    });
    expect(host.textContent).toContain("Connected");
    expect(host.textContent).toContain("This document is too large to sync.");
    expect(host.textContent).toContain("lost sync with your collaborators");
    await act(async () => child.tree.onSelectFile("b.typ"));
    await wait(0);
    expect(host.textContent).not.toContain("too large to sync");
    expect(host.textContent).not.toContain("lost sync");
  });
});
