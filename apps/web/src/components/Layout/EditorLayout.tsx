import { useEffect, useCallback, useLayoutEffect, useRef, useState, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { Panel, PanelGroup } from "react-resizable-panels";
import { Link, useSearchParams } from "react-router";
import { EditorPanel, type EditorHandle } from "@/components/Editor/EditorPanel";
import { CompilerOutputPanel } from "@/components/Editor/CompilerOutputPanel";
import { PopupWindow } from "@/components/Preview/PopupWindow";
import { PreviewPanel, type PreviewView } from "@/components/Preview/PreviewPanel";
import { FileTree } from "@/components/FileTree/FileTree";
import { OutlinePanel } from "@/components/Outline/OutlinePanel";
import { NO_SEARCH, SearchPanel } from "@/components/Search/SearchPanel";
import { GitHubPanel } from "@/components/GitHub/GitHubPanel";
import { CommentsPanel } from "@/components/Comments/CommentsPanel";
import type { CommentPlace, CommentsInEditor } from "@/components/Editor/commentMarks";
import { useComments } from "@/hooks/useComments";
import { ShareDialog } from "@/components/Share/ShareDialog";
import { HistoryView } from "@/components/History/HistoryView";
import { Toolbar } from "@/components/Layout/Toolbar";
import { ResizeHandle } from "@/components/Layout/ResizeHandle";
import {
  FILE_PANE_ID,
  FILE_PANE_TOGGLE_ID,
  installFilePaneShortcut,
  readFilePaneCollapsed,
  writeFilePaneCollapsed,
} from "@/components/Layout/filePane";
import { cx } from "@/components/ui/cx";
import { Notice, NoticeButton, noticeActionClasses } from "@/components/ui/Notice";
import { CollabNoticeView } from "@/components/Collab/CollabNoticeView";
import { downloadText } from "@/lib/download";
import { setInlineFile } from "@/components/Collab/inlineFile";
import { discardCollaborations, getCollabNotices, subscribeCollabNotices } from "@/lib/collaboration/yjs-setup";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { useProjectStore } from "@/stores/projectStore";
import { useAuthStore } from "@/stores/authStore";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { downloadBlob } from "@/lib/download";
import { pdfFileName } from "@/lib/fileName";
import { useSourceJump } from "@/hooks/useSourceJump";
import { useTypstCompiler, makePdf, resetWorker, TYPST_VERSION } from "@/hooks/useTypstCompiler";
import type { PdfOptions } from "@/workers/exportPdf";
import { api, ApiError } from "@/lib/api";
import { textHash } from "@/lib/textHash";
import { isBinaryPath, pastedImageName } from "@/lib/fileKinds";
import { BinaryFileView } from "@/components/Editor/BinaryFileView";
import { chooseBaseHash, noteStale, type HttpBase } from "@/lib/httpBase";
import { perf } from "@/lib/perf";
import { panesChoice } from "@/lib/viewChoices";
import { filesAllUrl } from "@/workers/filesPrefetch";
import { normalizeLineEndings } from "@/lib/lineEndings";
import { instantOpenMode } from "@/lib/openVerifier";
import { retryLater } from "@/lib/retryLater";
import { useInstantOpen } from "@/hooks/useInstantOpen";
import {
  setupCollaboration,
  collaborationDiskHash,
  collaborationOwnsFile,
  textSource,
  whenProjectSaved,
  releaseCollaboration,
  UNLOAD_MESSAGE,
  flushCollaboration,
  type CollabState,
  type PresenceUser,
} from "@/lib/collaboration/yjs-setup";

/** What a custom header (the `header` prop) can do with the open document. */
export interface EditorHeaderTools {
  /** Download the compiled PDF through the editor's own export path. */
  exportPdf: () => void;
  exportingPdf: boolean;
  /** False until the document has compiled once. */
  canExport: boolean;
  /** Compile errors right now, and the compiler output panel's toggle. */
  errorCount: number;
  showingErrors: boolean;
  toggleErrors: () => void;
  /** The file pane's state and its toggle (render a FilePaneToggle with them). */
  filePaneCollapsed: boolean;
  toggleFilePane: () => void;
}

/** Below 768 px one pane shows at a time, chosen with ?view=code|preview. */
const NARROW_QUERY = "(max-width: 767.98px)";
type MobileView = "code" | "preview";

const mobileViews = [
  { value: "code", label: "Code" },
  { value: "preview", label: "Preview" },
] as const;

/** The width of the hidden pane goes to the one shown, not to the file pane. */
const ONLY_PANE = "grow-[85]!";
const filePaneTabs = [
  { value: "files", label: "Files" },
  { value: "outline", label: "Outline" },
  { value: "search", label: "Search" },
] as const;

/** Shown for close code 1009 when the server sent no reason. */
const DOC_TOO_LARGE_GUEST = "This document is too large to sync. Sign in to store larger documents.";
const DOC_TOO_LARGE_USER = "This document is too large to sync.";

/** How long a GitHub push waits for the collaboration to save this tab's edits. */
const PUSH_SAVE_TIMEOUT_MS = 10_000;
const PUSH_NOT_SAVED = "Your latest edits are not saved yet, so nothing was pushed. Try again in a moment.";

/** The code pane without an editor: a line of text in the middle. */
const emptyPane =
  "flex h-full items-center justify-center rounded-card border border-hairline bg-surface p-4 text-center text-[13px] text-subtle";

/** A Notice drawn as a full-width one-line bar under the toolbar. */
const noticeBar = "shrink-0 rounded-none border-x-0 border-t-0 sm:px-4";

/** `paths` with `path` added or taken out; the same set when nothing changes. */
function withModified(paths: Set<string>, path: string, modified: boolean): Set<string> {
  if (paths.has(path) === modified) return paths;
  const next = new Set(paths);
  if (modified) next.add(path);
  else next.delete(path);
  return next;
}

/** Runs a file action the user asked for and shows why it failed. */
async function alertOnError(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (err) {
    window.alert(err instanceof Error ? err.message : String(err));
  }
}

interface Props {
  projectId: string;
  shareToken?: string;
  /**
   * Open the public template with this slug, read-only: files load over
   * HTTP from /api/templates/<slug>/…, no websocket opens and no
   * authenticated endpoint is called. `projectId` is then only a key.
   */
  templateSlug?: string;
  /**
   * "template": sidebar collapsed, code 40 % and preview 60 %, preview first
   * on phones. Used for the template page and for copies of templates.
   */
  layout?: "default" | "template";
  /** Rendered in place of the toolbar (and while the project loads). */
  header?: (tools: EditorHeaderTools) => ReactNode;
  /** One-line bar under the toolbar, e.g. the guest bar. */
  notice?: ReactNode;
  onBack: () => void;
}

export function EditorLayout({
  projectId,
  shareToken,
  templateSlug,
  layout = "default",
  header,
  notice,
  onBack,
}: Props) {
  const {
    currentProject,
    loadedKey,
    activeFilePath,
    activeFileContent,
    openFailures,
    loadingProject,
    readOnly,
    loadProject,
    openFile,
    openFileInstant,
    saveFile,
    createFile,
    deleteFile,
    moveFile,
    duplicateFile,
    uploadFiles,
    setActiveFileContent,
    updateMainFile,
  } = useProjectStore();

  const [showGitHub, setShowGitHub] = useState(false);
  const [showComments, setShowComments] = useState(false);
  const [showShare, setShowShare] = useState(false);
  const [connected, setConnected] = useState(false);
  const [presenceUsers, setPresenceUsers] = useState<PresenceUser[]>([]);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [exportNote, setExportNote] = useState<{ tone: "warning" | "danger"; text: string } | null>(null);
  /** The export dialog while it is open. Its script loads when it is first asked for. */
  const [ExportDialog, setExportDialog] = useState<typeof import("./ExportDialog").ExportDialog | null>(null);
  const openExport = useCallback(() => {
    import("./ExportDialog").then(
      (m) => setExportDialog(() => m.ExportDialog),
      () => setExportNote({ tone: "danger", text: "Could not open the export dialog. Check your connection, then reload the page." }),
    );
  }, []);
  const [seenFontProblems, setSeenFontProblems] = useState("");
  // The server's reason, possibly "", once it closed the document for being
  // too large (code 1009); null otherwise.
  const [docTooLarge, setDocTooLarge] = useState<string | null>(null);
  // The file whose offline edits, restored on reconnect, replaced a newer
  // version (kept in History); null if none.
  const [restoredOverPath, setRestoredOverPath] = useState<string | null>(null);
  // The editor's binding failed and the editor was made read-only.
  const [syncLost, setSyncLost] = useState(false);
  // This tab's text when its pre-connect edits could not be merged; null if none.
  const [unmergedTexts, setUnmergedTexts] = useState<string[]>([]);
  // Set when the tab's text is offered because the server refused it as too
  // large to merge live (D-120), instead of the pre-connect merge failure.
  const [tooLargeToMerge, setTooLargeToMerge] = useState(false);
  const dismissUnmerged = useCallback(() => {
    setUnmergedTexts([]);
    setTooLargeToMerge(false);
  }, []);
  const handleSyncLost = useCallback(() => setSyncLost(true), []);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Drops the pending HTTP save; false when there was none. */
  const cancelPendingSave = useCallback((): boolean => {
    if (!saveTimerRef.current) return false;
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    return true;
  }, []);
  const collabRef = useRef<CollabState | null>(null);
  // The mounted editor's handle (tells it about HTTP saves of its text).
  const editorHandleRef = useRef<EditorHandle | null>(null);
  // The collaboration of the file being opened, for the editor to bind to.
  const [collabEntry, setCollabEntry] = useState<{ projectId: string; path: string; collab: CollabState } | null>(null);
  const activeCollab =
    collabEntry && collabEntry.projectId === projectId && collabEntry.path === activeFilePath ? collabEntry.collab : null;

  const [showCompilerOutput, setShowCompilerOutput] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [historyFileFilter, setHistoryFileFilter] = useState<string | null>(null);
  const [historySelectedFile, setHistorySelectedFile] = useState<string | null>(null);
  // Templates and phones start collapsed; otherwise the browser's last choice.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => layout === "template" || window.matchMedia(NARROW_QUERY).matches || (readFilePaneCollapsed() ?? false),
  );
  // A copy of a template is known only once it loads: collapse then. Done
  // during render (not in an effect) so the panels never mount, or paint,
  // with the sidebar open.
  const [collapsedForLayout, setCollapsedForLayout] = useState(layout);
  if (collapsedForLayout !== layout) {
    setCollapsedForLayout(layout);
    if (layout === "template") setSidebarCollapsed(true);
  }
  const [compileMode, setCompileMode] = useState<'live' | 'manual'>(() =>
    (localStorage.getItem('typst-compile-mode') as 'live' | 'manual') || 'manual'
  );

  const allFiles = currentProject?.files || [];

  // Content ref — always has the latest file content, updated by handleChange.
  // Read by the compile hook without triggering re-renders.
  const contentRef = useRef<string | null>(null);
  // The text the active file was opened with (D-302 beforeunload guard).
  const openedTextRef = useRef<string | null>(null);
  // D-320: the text this tab's HTTP saves build on (opened text, then each saved text).
  const httpBaseRef = useRef<Map<string, HttpBase>>(new Map());
  // D-320.4: the path whose HTTP saves a 409 "stale" stopped, until it is opened again.
  const staleRef = useRef<Set<string>>(new Set());
  // D-321: the "httpStale" notice posted for each path (see noteStale).
  const staleNoticeIdsRef = useRef<Map<string, number>>(new Map());
  // HTTP saves run one at a time, so each builds on the previous one's text.
  const httpSaveChainRef = useRef<Promise<void>>(Promise.resolve());
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;

  // Track modified (unsaved) files — stores path → saved content for comparison
  const [modifiedFiles, setModifiedFiles] = useState<Set<string>>(new Set());
  const savedContentRef = useRef<Map<string, string>>(new Map());
  // Incremented to force editor remount (e.g. after file reset)
  const [editorResetKey, setEditorResetKey] = useState(0);

  // Files opened from compiled text are read-only until checked (D-043).
  const onMismatchRef = useRef<(path: string, serverText: string) => void>(() => {});
  const instantClearRef = useRef<() => void>(() => {});
  const instant = useInstantOpen({
    projectId,
    activeFilePath,
    collab: activeCollab,
    mode: instantOpenMode({ readOnly, shareToken, templateSlug }),
    openFileInstant,
    fetchFileText: (_pid, p) => useProjectStore.getState().fetchFileText(p),
    onMismatch: (path, serverText) => onMismatchRef.current(path, serverText),
  });
  instantClearRef.current = instant.clear;

  const textLoaded = activeFileContent !== null;
  useEffect(() => {
    if (activeFilePath && !textLoaded && openFailures) return retryLater(openFailures, () => void openFile(activeFilePath));
  }, [activeFilePath, textLoaded, openFailures, openFile]);

  // Stable initial content — only recomputes when switching files, once their text is there, or resetting.
  const editorInitialContent = useMemo(() => {
    const content = useProjectStore.getState().activeFileContent;
    contentRef.current = content;
    openedTextRef.current = content;
    const openedPath = useProjectStore.getState().activeFilePath;
    if (openedPath !== null) {
      // Reopening a file clears its stale flag and restarts its HTTP base (D-320).
      staleRef.current.delete(openedPath);
      if (content !== null) httpBaseRef.current.set(openedPath, { text: content, at: Date.now() });
    }
    // Store the saved version for modification detection
    if (activeFilePath && content !== null) {
      savedContentRef.current.set(activeFilePath, content);
    }
    return content || "";
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeFilePath, textLoaded, editorResetKey]);

  // A remounted editor is bound afresh, so a lost-sync notice no longer applies.
  useEffect(() => {
    setSyncLost(false);
  }, [editorResetKey]);

  const activeBinary = !!activeFilePath && isBinaryPath(activeFilePath);
  const loadKey = `${projectId}|${shareToken ?? ""}|${templateSlug ?? ""}`;
  const { error, compiling, retrying, diagnostics, clearDiagnostics, pages, doc, triggerCompile, held, compileNow, jumpFromClick, locateCursor, textAt, otherReferences, fonts } =
    useTypstCompiler(
      projectId,
      activeBinary ? null : activeFilePath,
      contentRef,
      allFiles,
      currentProject?.mainFile,
      shareToken,
      templateSlug,
      !loadingProject && loadedKey === loadKey,
      textLoaded || !activeFilePath || openFailures > 0,
    );
  const fontProblems = fonts.problems.join("\n");

  // Persist compile mode
  useEffect(() => {
    localStorage.setItem('typst-compile-mode', compileMode);
  }, [compileMode]);

  // Keyboard shortcut: Ctrl+Enter / Cmd+Enter -> compile
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        compileNow();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [compileNow]);

  const [autoPullStatus, setAutoPullStatus] = useState<{ text: string; ms: number } | null>(null);

  // Shows the project as a pull left it on the server. A pending save would
  // write the older text back over the pulled files, and so would the editor
  // if it were not remounted.
  const reloadPulledProject = useCallback(async () => {
    cancelPendingSave();
    setModifiedFiles(new Set());
    savedContentRef.current.clear();
    instantClearRef.current();
    await loadProject(projectId);
    setEditorResetKey((k) => k + 1);
  }, [cancelPendingSave, loadProject, projectId]);

  useEffect(() => {
    loadProject(projectId, shareToken, templateSlug);
  }, [projectId, shareToken, templateSlug, loadProject]);

  useEffect(() => {
    if (!autoPullStatus) return;
    const timer = setTimeout(() => setAutoPullStatus(null), autoPullStatus.ms);
    return () => clearTimeout(timer);
  }, [autoPullStatus]);

  // Pulls new commits once from the repository the project is linked to when it
  // opens, and once more when it is linked to another one. Showing a pull reloads
  // the project, which must neither end this pull nor start the next.
  const linkedRepo = currentProject?.githubRepoFullName;
  const autoPulledRepoRef = useRef<string | null>(null);
  useEffect(() => {
    if (shareToken || templateSlug || !linkedRepo || autoPulledRepoRef.current === linkedRepo) return;
    // The first render still has the project that was open before this one.
    if (useProjectStore.getState().currentProject?.githubRepoFullName !== linkedRepo) return;
    autoPulledRepoRef.current = linkedRepo;

    (async () => {
      try {
        const result = await api.github.autoPull(projectId);
        if (autoPulledRepoRef.current !== linkedRepo) return;

        if (result.pulled && (result.fileCount ?? 0) > 0) {
          await reloadPulledProject();
          setAutoPullStatus({ text: `Pulled ${result.fileCount} files from GitHub`, ms: 4000 });
        } else if (result.reason === "diverged") {
          const conflicts = result.conflicts ?? [];
          const k = conflicts.length;
          setAutoPullStatus({
            text: `GitHub and this project both changed ${k} file${k === 1 ? "" : "s"}: ${conflicts.join(", ")}. Nothing was pulled: push to a new branch or pull from the GitHub panel.`,
            ms: 15000,
          });
        } else if (result.reason === "error") {
          setAutoPullStatus({ text: `Auto-pull from GitHub failed${result.error ? ": " + result.error : ""}`, ms: 8000 });
        } else if (result.reason === "never-synced") {
          setAutoPullStatus({ text: "Not pulled from GitHub yet: open the GitHub panel to pull", ms: 8000 });
        }
      } catch {
        // Silent failure — auto-pull is best-effort
      }
    })();
  }, [projectId, linkedRepo, shareToken, templateSlug, reloadPulledProject]);

  // A pull that answers after the editor closed must not load its project again.
  useEffect(
    () => () => {
      autoPulledRepoRef.current = null;
    },
    [],
  );

  // D-302, D-320: warn before closing a tab whose edits are in neither a synced
  // collaboration nor an HTTP save: typing before the first sync, or after it
  // when HTTP saves are pending or were refused as stale. Reads refs only; the
  // collaboration's own guard (yjs-setup) covers a synced collaboration.
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (readOnlyRef.current) return;
      const path = useProjectStore.getState().activeFilePath;
      const content = contentRef.current;
      if (!path || content === null) return;
      const collab = collabRef.current;
      const owned = collab !== null && collaborationOwnsFile(collab);
      if (owned && textSource(collab).synced()) return;
      const base = owned ? openedTextRef.current : (httpBaseRef.current.get(path)?.text ?? openedTextRef.current);
      if (content === base) return;
      event.preventDefault();
      event.returnValue = UNLOAD_MESSAGE;
      return UNLOAD_MESSAGE;
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      if (typeof window.removeEventListener === "function") window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, []);

  // D-320: an HTTP save of a text file, conditional on the text this tab's saves
  // of that path build on; saves run one at a time, so each builds on the last.
  const httpSave = useCallback(
    (path: string, content: string): Promise<void> => {
      // The collaboration the editor has for this same path, if any (D-321); by the time the save runs another file may be open.
      const c = useProjectStore.getState().activeFilePath === path ? collabRef.current : null;
      const run = async () => {
        if (staleRef.current.has(path)) {
          noteStale(staleNoticeIdsRef.current, projectId, path, content);
          return;
        }
        const entry = httpBaseRef.current.get(path);
        const baseHash = await chooseBaseHash(entry, collaborationDiskHash(c), textHash);
        try {
          await saveFile(path, content, baseHash);
          httpBaseRef.current.set(path, { text: content, at: Date.now() });
        } catch (err) {
          if (err instanceof ApiError && err.status === 409 && err.code === "stale") {
            staleRef.current.add(path);
            noteStale(staleNoticeIdsRef.current, projectId, path, content);
            return;
          }
          throw err;
        }
      };
      const result = httpSaveChainRef.current.then(run);
      httpSaveChainRef.current = result.catch(() => {});
      return result;
    },
    [saveFile, projectId],
  );

  // Save a file's text over HTTP (conditionally, D-320).
  const saveDirect = useCallback((path: string, content: string) => {
    if (path !== useProjectStore.getState().activeFilePath) {
      void httpSave(path, content).catch(() => {});
      return;
    }
    // Before the first sync this HTTP save is the only writer; telling
    // the editor lets it rebase typing made after this save, not
    // before it, onto the server's text (no doubling).
    editorHandleRef.current?.notePresyncSave(content);
    const span = perf?.begin("tp:http-save");
    const saving = httpSave(path, content);
    span?.endWhenSettled(saving, { bytes: content.length });
    void saving.catch(() => {});
  }, [httpSave]);

  // Flush pending save immediately (called before file switch / history
  // toggle). Not over HTTP while a collaboration owns the file (D-302; see
  // handleChange).
  const flushSave = useCallback(() => {
    if (!cancelPendingSave()) return;
    // Save whatever is in contentRef right now
    const path = useProjectStore.getState().activeFilePath;
    const content = contentRef.current;
    if (path && content !== null && !readOnly && !shareToken) {
      setActiveFileContent(content);
      if (!collaborationOwnsFile(collabRef.current)) saveDirect(path, content);
    }
  }, [cancelPendingSave, saveDirect, setActiveFileContent, readOnly, shareToken]);

  const collabNotices = useSyncExternalStore(subscribeCollabNotices, getCollabNotices);

  useEffect(() => {
    if (!activeFilePath || templateSlug) return;
    setInlineFile({ projectId, filePath: activeFilePath });
    return () => setInlineFile(null);
  }, [projectId, activeFilePath, templateSlug]);

  // Set up collaboration whenever a file is open. Share-link sessions
  // pass the token so the server can grant the link's permission; without
  // it, anonymous viewers wouldn't see live edits and write-link users
  // couldn't push their changes upstream.
  useEffect(() => {
    // With no active file there is nothing to be notified about.
    if (!activeFilePath) {
      setSyncLost(false);
      dismissUnmerged();
    }
    // Templates are read once over HTTP; they never open a websocket.
    if (!activeFilePath || !currentProject || templateSlug) return;

    // Flush any pending save from the previous file
    flushSave();
    if (collabRef.current) {
      // Unsaved edits keep saving in the background.
      releaseCollaboration(collabRef.current);
      collabRef.current = null;
    }
    // A binary file is previewed: no collaboration is started for it.
    if (isBinaryPath(activeFilePath)) return;
    setDocTooLarge(null);
    setRestoredOverPath(null);
    setSyncLost(false);
    dismissUnmerged();
    if (!textLoaded) return;

    const collab = setupCollaboration(
      projectId,
      activeFilePath,
      contentRef.current || "",
      (content) => {
        contentRef.current = content;
        setActiveFileContent(content);
      },
      setConnected,
      setPresenceUsers,
      shareToken,
      // The guest-limit close carries its own reason; ws's frame-size close
      // has none ("" here; the text is chosen when shown).
      setDocTooLarge,
      // The text changed under this tab while it was away: edits made
      // elsewhere were merged with this tab's, or (with nothing unsaved
      // here) the server's newer text replaced it. The editor binding
      // already shows it. A pending HTTP save would write the older text
      // over it, so it is dropped; the server saves the new text itself.
      (content) => {
        cancelPendingSave();
        contentRef.current = content;
        setActiveFileContent(content);
        setModifiedFiles((prev) => withModified(prev, activeFilePath, false));
      },
      // This tab's offline edits replaced a newer version on reconnect; the
      // server kept that version in History. Say so; the editor already
      // shows this tab's text.
      () => setRestoredOverPath(activeFilePath),
      // The server refused this tab's large change as too costly to merge
      // live and the tab stopped reconnecting: offer its text for download.
      (text) => {
        setUnmergedTexts((prev) => [...prev, text]);
        setTooLargeToMerge(true);
      },
    );

    collabRef.current = collab;
    setCollabEntry({ projectId, path: activeFilePath, collab });

    return () => {
      releaseCollaboration(collab);
      setCollabEntry((cur) => (cur?.collab === collab ? null : cur));
      if (collabRef.current === collab) {
        collabRef.current = null;
      }
    };
  }, [projectId, activeFilePath, textLoaded, shareToken, templateSlug]); // eslint-disable-line react-hooks/exhaustive-deps

  const noteActivityRef = useRef<() => void>(() => {});
  const handleChange = useCallback(
    (content: string, local: boolean) => {
      contentRef.current = content;
      if (local) noteActivityRef.current();

      if (compileMode === 'live') {
        triggerCompile();
      }

      if (activeFilePath) {
        const modified = savedContentRef.current.get(activeFilePath) !== content;
        setModifiedFiles((prev) => withModified(prev, activeFilePath, modified));
      }

      // Debounced HTTP save. Skip for read-only and for share-token sessions —
      // share writers persist through the Yjs WebSocket, and the HTTP route
      // requires real auth which they don't have. Skipped too while the
      // collaboration owns the file (checked when the timer fires): the HTTP
      // save runs only when the file has no collaboration or its collaboration
      // stopped for good (D-302).
      if (local && !readOnly && !shareToken) {
        const arm = () => {
          cancelPendingSave();
          saveTimerRef.current = setTimeout(() => {
            // Read the latest text now, not the one captured at the keystroke.
            const content = contentRef.current;
            if (!activeFilePath || content === null) return;
            setActiveFileContent(content);
            const collab = collabRef.current;
            if (collaborationOwnsFile(collab)) {
              // D-320.5: not synced yet; try again once the grace may have ended.
              if (collab && !textSource(collab).synced()) arm();
              return;
            }
            saveDirect(activeFilePath, content);
          }, 1500);
        };
        arm();
      }
    },
    [activeFilePath, cancelPendingSave, saveDirect, setActiveFileContent, triggerCompile, compileMode, readOnly, shareToken]
  );

  const handleOpenFile = useCallback((path: string, compiledText?: string) => {
    flushSave();
    if (compiledText !== undefined && useProjectStore.getState().currentProject) {
      instant.openInstant(path, compiledText);
    } else if (path === activeFilePath && !instant.isVerified(path)) {
      return;
    } else {
      instant.forget(path);
      openFile(path);
    }
  }, [flushSave, openFile, instant, activeFilePath]);

  const handleRestored = useCallback((path: string, created: boolean) => {
    void useProjectStore.getState().refreshFiles();
    if (!created || path !== activeFilePath) return;
    // Somebody else deleted the file while it was open here, which ended its connection: open it anew.
    cancelPendingSave();
    discardCollaborations(projectId, path);
    useProjectStore.setState({ activeFilePath: null, activeFileContent: null });
    void openFile(path);
  }, [activeFilePath, cancelPendingSave, openFile, projectId]);

  const handleShare = useCallback(() => setShowShare(true), []);
  // The panel is in the file pane: with that folded, it isn't shown yet.
  const handleToggleGitHub = useCallback(() => {
    setShowComments(false);
    setShowGitHub(prev => sidebarCollapsed || !prev);
    setSidebarCollapsed(false);
  }, [sidebarCollapsed]);
  const handleToggleComments = useCallback(() => {
    setShowGitHub(false);
    setShowComments(prev => sidebarCollapsed || !prev);
    setSidebarCollapsed(false);
  }, [sidebarCollapsed]);
  const handleToggleCompilerOutput = useCallback(() => setShowCompilerOutput(prev => !prev), []);
  const handleToggleHistory = useCallback(() => {
    flushSave();
    setShowHistory(prev => !prev);
  }, [flushSave]);
  // From the restored-over notice: the file's history, newest first, shows
  // the version the restore replaced.
  const handleShowFileHistory = useCallback(() => {
    flushSave();
    setHistoryFileFilter(activeFilePath);
    setHistorySelectedFile(activeFilePath);
    setShowHistory(true);
  }, [flushSave, activeFilePath]);
  const handleCreateFile = useCallback(
    (path: string, isDir?: boolean) => createFile(path, isDir ? undefined : "", isDir),
    [createFile]
  );

  const handleMoveFile = useCallback(
    (from: string, to: string) =>
      alertOnError(() => {
        flushSave();
        const active = useProjectStore.getState().activeFilePath;
        if (collabRef.current && active && (active === from || active.startsWith(from + "/"))) {
          flushCollaboration(collabRef.current);
        }
        return moveFile(from, to);
      }),
    [moveFile, flushSave]
  );
  const handleDuplicateFile = useCallback(
    (path: string) => alertOnError(() => duplicateFile(path)),
    [duplicateFile]
  );
  const handleUploadFiles = useCallback(
    (dir: string, files: File[]) => alertOnError(() => uploadFiles(dir, files)),
    [uploadFiles]
  );

  const handleDownloadFile = useCallback(
    (path: string) => api.files.download(projectId, path),
    [projectId]
  );

  // Pasted or dropped images are uploaded next to the active file and linked at the cursor.
  const handlePasteFiles = useCallback(
    async (files: File[], pos: number) => {
      const active = useProjectStore.getState().activeFilePath;
      if (!active) return;
      const slash = active.lastIndexOf("/");
      const dir = slash < 0 ? "" : active.slice(0, slash + 1);
      const now = new Date();
      let at = pos;
      await alertOnError(async () => {
        for (const file of files) {
          for (let n = 1; n <= 20; n++) {
            const name = pastedImageName(now, file.type, n);
            if (!name) break;
            try {
              await api.files.upload(projectId, `${dir}images/${name}`, file);
            } catch (err) {
              if (err instanceof ApiError && err.status === 409) continue;
              throw err;
            }
            const text = `#image("images/${name}")\n`;
            editorHandleRef.current?.insertText(at, text);
            at += text.length;
            break;
          }
        }
      });
      await useProjectStore.getState().refreshFiles();
    },
    [projectId]
  );

  const remountEditorWith = useCallback((text: string) => {
    setActiveFileContent(text);
    contentRef.current = text;
    setEditorResetKey((k) => k + 1);
  }, [setActiveFileContent]);

  // Reset a file to its last saved version
  const handleResetFile = useCallback(
    async (path: string) => {
      if (!currentProject) return;
      try {
        const data = await api.files.get(currentProject.id, path);
        const text = normalizeLineEndings(data.content);
        savedContentRef.current.set(path, text);
        setModifiedFiles((prev) => withModified(prev, path, false));
        instant.forget(path);
        const now = useProjectStore.getState();
        if (now.currentProject?.id === currentProject.id && now.activeFilePath === path) remountEditorWith(text);
      } catch {
        // Ignore errors
      }
    },
    [currentProject, remountEditorWith, instant]
  );

  // The PDF clears what clicks in the preview need; the compile after it brings that back and shows what is in the PDF.
  // Only with `onOffline` may it be made from old files; a published PDF never is.
  const currentPdf = useCallback(
    (onOffline?: () => void, options?: PdfOptions) =>
      makePdf(
        projectId,
        currentProject?.mainFile ?? "",
        activeBinary ? null : activeFilePath,
        contentRef.current,
        { shareToken, templateSlug },
        onOffline,
        options,
      ).catch((e) => {
        // The compile below replaces a crashed compiler, but not while the preview waits for a click.
        if (held) resetWorker();
        throw e;
      }).finally(triggerCompile),
    [currentProject, projectId, activeFilePath, activeBinary, shareToken, templateSlug, triggerCompile, held],
  );

  const pdfToKeep = useCallback(
    (options?: PdfOptions) => {
      setExportNote(null);
      return currentPdf(() => setExportNote({ tone: "warning", text: "Offline: recent changes in other files may be missing" }), options);
    },
    [currentPdf],
  );

  const handleExportPdf = useCallback(async () => {
    if (!currentProject) return;
    setExportingPdf(true);
    try {
      const pdf = await pdfToKeep();
      downloadBlob(pdf, pdfFileName(currentProject.name));
    } catch (e: any) {
      setExportNote({ tone: "danger", text: `PDF export failed: ${e.message}` });
    } finally {
      setExportingPdf(false);
    }
  }, [currentProject, pdfToKeep]);

  const isGuestOrAnonymous = useAuthStore((s) => !s.user || s.user.isGuest);
  const narrow = useMediaQuery(NARROW_QUERY);
  // The window the preview is in while it has one of its own.
  const [popup, setPopup] = useState<Window | null>(null);
  const previewView = useRef<PreviewView>({ zoom: 1 });
  const openPopup = useCallback(() => {
    const opened = window.open("", "", "popup,width=800,height=1000");
    setPopup(opened);
    setExportNote(opened ? null : { tone: "danger", text: "The browser blocked the preview's window. Allow pop-ups for this site, then try again." });
  }, []);
  const closePopup = useCallback(() => setPopup(null), []);
  useEffect(() => {
    if (!popup) return;
    const close = () => popup.close();
    // A choice of panes takes the preview back.
    const stop = panesChoice.subscribe(close);
    window.addEventListener("pagehide", close);
    return () => {
      stop();
      window.removeEventListener("pagehide", close);
      close();
    };
  }, [popup]);
  const sourceJump = useSourceJump({ jumpFromClick, locateCursor, allFiles, activeFilePath, handleOpenFile, narrow: narrow && !popup, showHistory });
  noteActivityRef.current = sourceJump.noteEditorActivity;
  onMismatchRef.current = (path, serverText) => {
    remountEditorWith(serverText);
    sourceJump.reapply(path);
  };
  const [searchParams, setSearchParams] = useSearchParams();
  const viewParam = searchParams.get("view");
  const mobileView: MobileView =
    viewParam === "code" || viewParam === "preview"
      ? viewParam
      : layout === "template" ? "preview" : "code";
  const setMobileView = useCallback(
    (view: MobileView) =>
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set("view", view);
          return next;
        },
        { replace: true },
      ),
    [setSearchParams],
  );
  // Narrow windows hide the other pane with CSS rather than unmounting it:
  // the code editor keeps its state and the panel group keeps its panels.
  // An open file pane takes the whole width there.
  const filePaneOnly = narrow && !sidebarCollapsed;
  // Wide windows do the same for the View menu's Panes; a custom header has no such menu.
  const storedPanes = useSyncExternalStore(panesChoice.subscribe, panesChoice.get);
  const panes = popup ? "code" : narrow ? mobileView : header ? "both" : storedPanes;
  const hideCode = filePaneOnly || panes === "preview";
  const hidePreview = filePaneOnly || panes === "code";
  const showCode = useCallback(() => {
    if (narrow) {
      setSidebarCollapsed(true);
      setMobileView("code");
    } else if (hideCode) panesChoice.set("both");
  }, [narrow, hideCode, setMobileView]);
  // The panel can't take the focus before its pane is visible.
  const [findWanted, setFindWanted] = useState(false);
  const handleFind = useCallback(() => {
    showCode();
    setFindWanted(true);
  }, [showCode]);
  useEffect(() => {
    if (!findWanted || hideCode) return;
    setFindWanted(false);
    editorHandleRef.current?.openFind();
  }, [findWanted, hideCode]);

  // The Errors button. The output panel lives in the code pane, so show that
  // pane (and the panel) instead of toggling something hidden.
  const handleErrorsButton = useCallback(() => {
    if (hideCode) {
      showCode();
      setShowCompilerOutput(true);
      return;
    }
    handleToggleCompilerOutput();
  }, [hideCode, showCode, handleToggleCompilerOutput]);

  // The file pane toggle (header button and shortcut). Reads the state from a
  // ref, so a second toggle before the re-render still flips it back. Only a
  // toggle in the default layout on a wide window is remembered.
  const sidebarCollapsedRef = useRef(sidebarCollapsed);
  sidebarCollapsedRef.current = sidebarCollapsed;
  const refocusToggleRef = useRef(false);
  const rememberFilePane = layout === "default" && !narrow;
  const toggleFilePane = useCallback(() => {
    const next = !sidebarCollapsedRef.current;
    sidebarCollapsedRef.current = next;
    if (next && document.getElementById(FILE_PANE_ID)?.contains(document.activeElement)) {
      refocusToggleRef.current = true;
    }
    setSidebarCollapsed(next);
    if (rememberFilePane) writeFilePaneCollapsed(next);
  }, [rememberFilePane]);
  useEffect(() => installFilePaneShortcut(window, toggleFilePane), [toggleFilePane]);
  // Focus that was in the pane would fall to <body> when it unmounts: move it
  // to the toggle instead. Opening the pane never moves focus.
  useLayoutEffect(() => {
    if (!sidebarCollapsed || !refocusToggleRef.current) return;
    refocusToggleRef.current = false;
    document.getElementById(FILE_PANE_TOGGLE_ID)?.focus();
  }, [sidebarCollapsed]);

  const [filePaneTab, setFilePaneTab] = useState<"files" | "outline" | "search">("files");
  const [searchTerms, setSearchTerms] = useState(NO_SEARCH);
  const liveSource = useCallback(() => ({ text: contentRef.current, cursor: editorHandleRef.current?.cursor() ?? 0 }), []);
  const closeNarrowPane = () => {
    if (!narrow) return;
    refocusToggleRef.current = true;
    setSidebarCollapsed(true);
  };
  useEffect(() => {
    if (narrow && showHistory) setSidebarCollapsed(true);
  }, [narrow, showHistory]);
  const { showInPreview } = sourceJump;
  const handleShowInPreview = useCallback(
    (offset: number, getText: () => string) => {
      if (!popup) {
        if (narrow) setMobileView("preview");
        else if (hidePreview) panesChoice.set("both");
      }
      showInPreview(offset, getText);
    },
    [popup, narrow, hidePreview, setMobileView, showInPreview],
  );

  const mayEdit = !readOnly && !templateSlug && loadedKey === loadKey;
  const comments = useComments(projectId, shareToken, mayEdit, activeCollab);
  const mayComment = mayEdit && !comments.denied;
  const { threads, move: onMoved } = comments;
  const [selectedThread, setSelectedThread] = useState<number | null>(null);
  const [reveal, setReveal] = useState<CommentsInEditor["reveal"]>(null);
  const [draft, setDraft] = useState<(CommentPlace & { path: string }) | null>(null);
  const [placed, setPlaced] = useState<number[] | null>(null);
  const onPlaced = useCallback((ids: number[] | null) => setPlaced((now) => (String(now) === String(ids) ? now : ids)), []);
  const fileThreads = useMemo(() => threads.filter((t) => t.path === activeFilePath), [threads, activeFilePath]);
  /** The selection gets a new comment; otherwise the list opens, at the thread the cursor is in. */
  const onComment = useCallback(() => {
    const path = useProjectStore.getState().activeFilePath;
    const { place, thread } = editorHandleRef.current?.commentTarget() ?? { place: null, thread: null };
    if (place && path) setDraft({ ...place, path });
    setSelectedThread(thread);
    setShowGitHub(false);
    setShowComments(true);
    setSidebarCollapsed(false);
    // Once it is there.
    if (thread !== null) setTimeout(() => document.querySelector<HTMLElement>(`[data-thread="${thread}"]`)?.focus());
  }, []);
  const commentsInEditor = useMemo(
    () =>
      mayComment
        ? {
            threads: fileThreads,
            selected: showComments ? selectedThread : null,
            reveal,
            onRevealed: () => setReveal(null),
            onPick: setSelectedThread,
            onComment,
            onPlaced,
            onMoved,
          }
        : undefined,
    [mayComment, fileThreads, showComments, selectedThread, reveal, onComment, onPlaced, onMoved],
  );

  const goToSource = (path: string, offset: number, compiledText: string) => {
    closeNarrowPane();
    if (narrow) setMobileView("code");
    sourceJump.jumpToSource({ path, offset, compiledText, focus: !narrow });
    sourceJump.onCursorActivity?.(offset, () => compiledText, path);
  };
  const selectFile = (path: string) => {
    closeNarrowPane();
    if (showHistory) return setHistorySelectedFile(path);
    showCode();
    handleOpenFile(path);
  };

  const headerTools: EditorHeaderTools = {
    exportPdf: handleExportPdf,
    exportingPdf,
    canExport: !!doc || held,
    errorCount: error ? 1 : 0,
    showingErrors: showCompilerOutput,
    toggleErrors: handleErrorsButton,
    filePaneCollapsed: sidebarCollapsed,
    toggleFilePane,
  };

  if (loadingProject || !currentProject) {
    if (header) {
      return (
        <div className="flex h-screen flex-col bg-ground">
          {header({ ...headerTools, canExport: false })}
          <main id="main" tabIndex={-1} className="flex flex-1 items-center justify-center bg-well text-subtle outline-none">
            <p role="status">Loading…</p>
          </main>
        </div>
      );
    }
    return (
      <main className="flex h-screen items-center justify-center bg-ground text-subtle">
        <p role="status">Loading…</p>
      </main>
    );
  }

  const isTemplateLayout = layout === "template";
  // Default panel sizes (used until the user resizes) add up to 100 % in
  // every combination of panels, so the library never has to normalise.
  const sidebarSize = 15;
  const mainSize = sidebarCollapsed ? 100 : 100 - sidebarSize;
  const editorSize = mainSize * (isTemplateLayout ? 0.4 : 0.5);

  const preview = (
    <PreviewPanel
      view={previewView}
      error={error}
      compiling={compiling}
      retrying={retrying}
      onCompile={held ? compileNow : undefined}
      pages={pages}
      doc={doc}
      onPageClick={
        popup && filePaneOnly
          ? (...click) => {
              closeNarrowPane();
              sourceJump.onPageClick?.(...click);
            }
          : hideCode ? undefined : sourceJump.onPageClick
      }
      textAt={(popup || !hideCode) && sourceJump.onPageClick ? textAt : undefined}
      reveal={sourceJump.reveal}
      onPopOut={narrow || popup ? undefined : openPopup}
    />
  );

  return (
    <div className="flex h-screen flex-col bg-ground text-ink">
      {popup && (
        <PopupWindow popup={popup} title={currentProject.name} onClose={closePopup}>
          {preview}
        </PopupWindow>
      )}
      {header ? header(headerTools) : <Toolbar
        projectName={currentProject.name}
        githubLinked={!!currentProject.githubRepoFullName}
        errorCount={error ? 1 : 0}
        showingCompilerOutput={showCompilerOutput}
        showingHistory={showHistory}
        showingGitHub={showGitHub && !sidebarCollapsed}
        compileMode={compileMode}
        // Live recompiles show nothing in the toolbar; only Manual's Compile button spins.
        compiling={compileMode === "manual" && compiling}
        readOnly={readOnly}
        isShared={!!shareToken}
        autoPullStatus={autoPullStatus?.text}
        onBack={onBack}
        onShare={handleShare}
        onExportPdf={handleExportPdf}
        onExport={doc ? openExport : undefined}
        onDownloadZip={!shareToken && !templateSlug ? () => api.projects.downloadZip(projectId) : undefined}
        exportingPdf={exportingPdf}
        onGitHub={handleToggleGitHub}
        onCompilerOutput={handleErrorsButton}
        onCompileModeChange={setCompileMode}
        onCompile={compileNow}
        onHistory={!readOnly ? handleToggleHistory : undefined}
        onComments={mayComment ? handleToggleComments : undefined}
        showingComments={showComments && !sidebarCollapsed}
        openComments={threads.filter((t) => !t.resolved).length}
        onFind={activeFilePath && !activeBinary && !showHistory ? handleFind : undefined}
        filePaneCollapsed={sidebarCollapsed}
        onToggleFilePane={toggleFilePane}
      />}

      {notice}
      {instant.notice && (
        <Notice className={noticeBar}>
          Loading the latest version of this file. You can edit it in a moment.
        </Notice>
      )}
      {currentProject.isTemplate && !readOnly && (
        <Notice className={noticeBar}>
          Public template. Edits go live for everyone who opens it from now on.
        </Notice>
      )}
      {docTooLarge !== null && (
        <Notice tone="warning" className={noticeBar}>
          {docTooLarge || (isGuestOrAnonymous ? DOC_TOO_LARGE_GUEST : DOC_TOO_LARGE_USER)}
          {isGuestOrAnonymous && (
            <>
              {" "}
              <Link to="/login" className={noticeActionClasses}>
                Sign in
              </Link>
            </>
          )}
        </Notice>
      )}
      {exportNote && (
        <Notice tone={exportNote.tone} className={noticeBar}>
          <span className="whitespace-pre-wrap">{exportNote.text}</span>{" "}
          <NoticeButton onClick={() => setExportNote(null)}>
            Dismiss
          </NoticeButton>
        </Notice>
      )}
      {!readOnly && fontProblems && fontProblems !== seenFontProblems && (
        <Notice tone="warning" className={noticeBar}>
          <span className="whitespace-pre-wrap">{fontProblems}</span>{" "}
          <NoticeButton onClick={() => setSeenFontProblems(fontProblems)}>
            Dismiss
          </NoticeButton>
        </Notice>
      )}
      {restoredOverPath !== null && restoredOverPath === activeFilePath && (
        <Notice tone="warning" className={noticeBar}>
          {shareToken
            ? "Your offline changes replaced a newer version of this file. The project's owner can find the newer version in History."
            : "Your offline changes replaced a newer version of this file. The newer version is kept in the project's History."}{" "}
          {!readOnly && !shareToken && (
            <>
              <NoticeButton onClick={handleShowFileHistory}>
                Show History
              </NoticeButton>{" "}
            </>
          )}
          <NoticeButton onClick={() => setRestoredOverPath(null)}>
            Dismiss
          </NoticeButton>
        </Notice>
      )}
      {syncLost && (
        <Notice tone="warning" className={noticeBar}>
          This editor lost sync with your collaborators and was made read-only. Reload the page to keep editing.{" "}
          <NoticeButton onClick={() => window.location.reload()}>
            Reload
          </NoticeButton>
        </Notice>
      )}
      {unmergedTexts.length > 0 && (
        <Notice tone="warning" className={noticeBar}>
          {tooLargeToMerge
            ? "This change was too large to merge live. Download your version to keep it, then reload to see the shared document."
            : "Some of your edits could not be merged with the shared version, so the shared version was kept."}{" "}
          <NoticeButton
            onClick={() => {
              unmergedTexts.forEach((text, i) => {
                downloadText(activeFilePath ?? "file", text, i === 0 ? "yours" : `yours-${i + 1}`);
              });
            }}
          >
            Download your version
          </NoticeButton>{" "}
          <NoticeButton onClick={dismissUnmerged}>
            Dismiss
          </NoticeButton>
        </Notice>
      )}
      {collabNotices
        .filter((n) => n.projectId === projectId && n.filePath === activeFilePath)
        .map((n) => (
          <CollabNoticeView
            key={n.id}
            notice={n}
            inline
            className={noticeBar}
            onShowHistory={!readOnly && !shareToken ? handleShowFileHistory : undefined}
          />
        ))}
      {narrow && !popup && !filePaneOnly && activeFilePath && !showHistory && (
        <div className="flex shrink-0 border-b border-hairline bg-ground px-3 py-2">
          <SegmentedControl
            label="View"
            options={mobileViews}
            value={mobileView}
            onChange={setMobileView}
            className="w-full"
          />
        </div>
      )}

      <main id="main" tabIndex={-1} className="flex min-h-0 flex-1 outline-none">
      <PanelGroup
        direction="horizontal"
        className="flex-1 overflow-hidden"
        autoSaveId={isTemplateLayout ? "editor-layout-template" : "editor-layout"}
      >
        {/* Sidebar */}
        {!sidebarCollapsed && (
          <>
            <Panel id="sidebar" order={1} defaultSize={sidebarSize} minSize={10} maxSize={30}>
              <div id={FILE_PANE_ID} className="flex h-full flex-col bg-ground">
                {!showHistory && !((showGitHub && !readOnly) || (showComments && mayComment)) && (
                  <SegmentedControl
                    label="Side panel"
                    options={filePaneTabs}
                    value={filePaneTab}
                    onChange={setFilePaneTab}
                    className="mx-2 mt-2 shrink-0 [&_label]:px-0"
                  />
                )}
                <div className="flex-1 overflow-hidden">
                  {showGitHub && !readOnly ? (
                    <GitHubPanel
                      projectId={projectId}
                      onClose={() => setShowGitHub(false)}
                      onBeforePush={async () => {
                        // Flush editor content to disk so push reads up-to-date files
                        cancelPendingSave();
                        const path = useProjectStore.getState().activeFilePath;
                        const content = contentRef.current;
                        // A collaboration that owns the file writes it itself
                        // (see handleChange), so skip the HTTP save: it runs
                        // only without a collaboration or after one stopped
                        // for good (D-302).
                        // Either way, wait for every collaboration of the
                        // project, including files left with unsaved edits.
                        // A throw is shown by the panel and stops the push
                        // from sending older files.
                        if (path && content !== null) {
                          setActiveFileContent(content);
                          if (!collaborationOwnsFile(collabRef.current)) {
                            editorHandleRef.current?.notePresyncSave(content);
                            await httpSave(path, content);
                          }
                        }
                        if (!(await whenProjectSaved(projectId, PUSH_SAVE_TIMEOUT_MS))) {
                          throw new Error(PUSH_NOT_SAVED);
                        }
                      }}
                      onPullComplete={reloadPulledProject}
                    />
                  ) : showComments && mayComment ? (
                    <CommentsPanel
                      projectId={projectId}
                      shareToken={shareToken}
                      comments={comments}
                      activeFilePath={activeFilePath}
                      paths={allFiles.filter((f) => !f.isDirectory).map((f) => f.path)}
                      placed={placed}
                      selected={selectedThread}
                      onSelect={setSelectedThread}
                      onShow={(thread) => {
                        setSelectedThread(thread.id);
                        setShowHistory(false);
                        closeNarrowPane();
                        showCode();
                        if (thread.path !== activeFilePath) handleOpenFile(thread.path);
                        setReveal({ id: thread.id, focus: !narrow });
                      }}
                      draft={draft}
                      onDraftEnd={() => setDraft(null)}
                      onClose={() => {
                        setShowComments(false);
                        closeNarrowPane();
                      }}
                    />
                  ) : filePaneTab === "outline" && !showHistory ? (
                    <OutlinePanel
                      filesUrl={filesAllUrl(projectId, shareToken, templateSlug)}
                      files={currentProject.files}
                      mainFile={currentProject.mainFile}
                      activeFilePath={activeFilePath}
                      live={liveSource}
                      onJump={goToSource}
                    />
                  ) : filePaneTab === "search" && !showHistory ? (
                    <SearchPanel
                      terms={searchTerms}
                      onTerms={setSearchTerms}
                      filesUrl={filesAllUrl(projectId, shareToken, templateSlug)}
                      files={currentProject.files}
                      activeFilePath={activeFilePath}
                      live={liveSource}
                      onJump={(...match) => {
                        showCode();
                        goToSource(...match);
                      }}
                    />
                  ) : (
                    <FileTree
                      files={currentProject.files}
                      activeFilePath={showHistory ? historySelectedFile : activeFilePath}
                      mainFile={currentProject.mainFile}
                      modifiedFiles={currentProject.githubRepoFullName ? modifiedFiles : undefined}
                      onSelectFile={selectFile}
                      onDoubleClickFile={showHistory ? setHistoryFileFilter : undefined}
                      onDownloadFile={templateSlug ? undefined : handleDownloadFile}
                      onResetFile={currentProject.githubRepoFullName ? handleResetFile : undefined}
                      {...(!readOnly && !shareToken && {
                        onCreateFile: handleCreateFile,
                        onDeleteFile: (path: string) => {
                          instant.forget(path);
                          return deleteFile(path);
                        },
                        onMoveFile: (from: string, to: string) => {
                          instant.forget(from);
                          return handleMoveFile(from, to);
                        },
                        onDuplicateFile: handleDuplicateFile,
                        onUploadFiles: handleUploadFiles,
                        onSetMainFile: (path: string) => alertOnError(() => updateMainFile(path)),
                      })}
                    />
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2 border-t border-hairline px-3 py-1.5 text-[13px] leading-5 text-muted">
                  <div className="flex min-w-0 items-center gap-2">
                    <div className="flex min-w-0 flex-col">
                      <span className="text-subtle">Typst {TYPST_VERSION}</span>
                      {readOnly ? (
                        <span className="font-medium text-warning">Read-only</span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5">
                          <span
                            aria-hidden="true"
                            className={`size-2 rounded-full ${connected ? "bg-success" : "bg-subtle"}`}
                          />
                          {connected ? "Connected" : "Offline"}
                        </span>
                      )}
                    </div>
                    {/* Presence avatars */}
                    {presenceUsers.length > 1 && (
                      <ul aria-label="People here" className="flex -space-x-1.5">
                        {presenceUsers.map((u) => (
                          <li
                            key={u.userId}
                            className="group relative"
                          >
                            {u.avatarUrl ? (
                              <img
                                src={u.avatarUrl}
                                alt={u.displayName}
                                className="size-7 rounded-full border border-hairline object-cover"
                              />
                            ) : (
                              <span
                                role="img"
                                aria-label={u.displayName}
                                className="flex size-7 items-center justify-center rounded-full border border-hairline bg-raised text-[13px] font-medium text-muted"
                              >
                                {u.anonymous ? "A" : u.displayName.charAt(0).toUpperCase()}
                              </span>
                            )}
                            <span
                              aria-hidden="true"
                              className="pointer-events-none absolute bottom-full left-1/2 z-50 mb-1.5 -translate-x-1/2 whitespace-nowrap rounded-control border border-raised-edge bg-raised px-2 py-1 text-[13px] text-ink opacity-0 shadow-raised transition-opacity duration-150 ease-ui group-hover:opacity-100"
                            >
                              {u.displayName}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              </div>
            </Panel>
            <ResizeHandle orientation="vertical" label="Resize file tree" hidden={narrow} />
          </>
        )}

        {/* Main content area: History view OR Editor + Preview */}
        {showHistory ? (
          <Panel id="history-view" order={2} defaultSize={mainSize} className={cx(filePaneOnly && "hidden")}>
            <HistoryView
              projectId={projectId}
              selectedFile={historySelectedFile}
              onSelectFile={setHistorySelectedFile}
              onRestored={handleRestored}
              fileFilter={historyFileFilter}
              onClearFileFilter={() => setHistoryFileFilter(null)}
              onClose={() => { setShowHistory(false); setHistoryFileFilter(null); setHistorySelectedFile(null); }}
            />
          </Panel>
        ) : activeFilePath ? (
          <>
            <Panel
              id="editor"
              order={2}
              defaultSize={editorSize}
              minSize={20}
              className={cx("p-2", !hidePreview && "pr-0", hideCode && "hidden", hidePreview && ONLY_PANE)}
            >
              <PanelGroup direction="vertical" autoSaveId="editor-vertical">
                <Panel id="editor-code" order={1} defaultSize={showCompilerOutput ? 70 : 100} minSize={30}>
                  {activeBinary ? (
                    <BinaryFileView
                      // The size: a file replaced by another version is loaded again.
                      key={`${activeFilePath}:${currentProject.files.find((f) => f.path === activeFilePath)?.sizeBytes}`}
                      path={activeFilePath}
                      projectId={projectId}
                      shareToken={shareToken}
                      templateSlug={templateSlug}
                      canDownload={!shareToken && !templateSlug}
                      onDownload={() => handleDownloadFile(activeFilePath)}
                    />
                  ) : !textLoaded ? (
                    <div role="status" className={emptyPane}>
                      {openFailures ? `${activeFilePath} could not be loaded. Trying again…` : `Loading ${activeFilePath}…`}
                    </div>
                  ) : (
                  <EditorPanel
                    key={`${activeFilePath}:${editorResetKey}`}
                    initialContent={editorInitialContent}
                    onChange={handleChange}
                    onSyncLost={handleSyncLost}
                    onUnmergedEdits={(text) => setUnmergedTexts((prev) => [...prev, text])}
                    readOnly={readOnly}
                    locked={instant.locked}
                    onLockedInput={instant.noteLockedInput}
                    collab={activeCollab}
                    collabExpected={!templateSlug}
                    handleRef={editorHandleRef}
                    jumpTo={sourceJump.jumpTo}
                    onJumpApplied={sourceJump.onJumpApplied}
                    onCursorActivity={sourceJump.onCursorActivity}
                    onShowInPreview={handleShowInPreview}
                    otherReferences={otherReferences}
                    projectFonts={fonts.families}
                    comments={commentsInEditor}
                    onPasteFiles={!readOnly && !shareToken && !templateSlug ? handlePasteFiles : undefined}
                  />
                  )}
                </Panel>
                {showCompilerOutput && (
                  <>
                    <ResizeHandle orientation="horizontal" label="Resize compiler output" variant="gutter" />
                    <Panel id="compiler-output" order={2} defaultSize={30} minSize={15}>
                      <div className="h-full overflow-hidden rounded-card border border-hairline bg-surface">
                        <CompilerOutputPanel
                          diagnostics={diagnostics}
                          currentError={error}
                          onClear={clearDiagnostics}
                          onClose={() => setShowCompilerOutput(false)}
                        />
                      </div>
                    </Panel>
                  </>
                )}
              </PanelGroup>
            </Panel>
            <ResizeHandle
              orientation="vertical"
              label="Resize code and preview"
              hidden={hideCode || hidePreview}
              variant="gutter"
            />
            <Panel
              id="preview"
              order={3}
              defaultSize={mainSize - editorSize}
              minSize={20}
              className={cx("p-2", !hideCode && "pl-0", hidePreview && "hidden", hideCode && ONLY_PANE)}
            >
              {!popup && preview}
            </Panel>
          </>
        ) : (
          <Panel id="editor" order={2} defaultSize={mainSize} className={cx("p-2", filePaneOnly && "hidden")}>
            <div className={emptyPane}>
              Select a file to edit
            </div>
          </Panel>
        )}
      </PanelGroup>
      </main>

      {ExportDialog && doc && (
        <ExportDialog
          doc={doc}
          name={pdfFileName(currentProject.name).replace(/\.pdf$/, "")}
          makePdf={pdfToKeep}
          onClose={() => setExportDialog(null)}
        />
      )}
      {showShare && !readOnly && (
        <ShareDialog
          projectId={projectId}
          makePdf={() => currentPdf()}
          onClose={() => setShowShare(false)}
        />
      )}
    </div>
  );
}
