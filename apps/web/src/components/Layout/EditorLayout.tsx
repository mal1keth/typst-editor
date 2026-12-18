import { useEffect, useCallback, useLayoutEffect, useRef, useState, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { Panel, PanelGroup } from "react-resizable-panels";
import { Link, useSearchParams } from "react-router";
import { EditorPanel, type EditorHandle } from "@/components/Editor/EditorPanel";
import { CompilerOutputPanel } from "@/components/Editor/CompilerOutputPanel";
import { PreviewPanel } from "@/components/Preview/PreviewPanel";
import { FileTree } from "@/components/FileTree/FileTree";
import { GitHubPanel } from "@/components/GitHub/GitHubPanel";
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
import { Notice } from "@/components/ui/Notice";
import { CollabNoticeView } from "@/components/Collab/CollabNoticeView";
import { downloadText } from "@/components/Collab/download";
import { setInlineFile } from "@/components/Collab/inlineFile";
import { getCollabNotices, subscribeCollabNotices } from "@/lib/collaboration/yjs-setup";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { useProjectStore } from "@/stores/projectStore";
import { useAuthStore } from "@/stores/authStore";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { pdfFileName } from "@/lib/fileName";
import { useSourceJump } from "@/hooks/useSourceJump";
import { useTypstCompiler, exportPdf, TYPST_VERSION } from "@/hooks/useTypstCompiler";
import { api, ApiError } from "@/lib/api";
import { textHash } from "@/lib/textHash";
import { isBinaryPath, pastedImageName } from "@/lib/fileKinds";
import { BinaryFileView } from "@/components/Editor/BinaryFileView";
import { chooseBaseHash, noteStale, type HttpBase } from "@/lib/httpBase";
import { perf } from "@/lib/perf";
import { normalizeLineEndings } from "@/lib/lineEndings";
import { instantOpenMode } from "@/lib/openVerifier";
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
  /** False until the document has compiled once (the export reuses that state). */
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

/** Shown for close code 1009 when the server sent no reason. */
const DOC_TOO_LARGE_GUEST = "This document is too large to sync. Sign in to store larger documents.";
const DOC_TOO_LARGE_USER = "This document is too large to sync.";

/** How long a GitHub push waits for the collaboration to save this tab's edits. */
const PUSH_SAVE_TIMEOUT_MS = 10_000;
const PUSH_NOT_SAVED = "Your latest edits are not saved yet, so nothing was pushed. Try again in a moment.";

/** A Notice drawn as a full-width one-line bar under the toolbar. */
const noticeBar = "shrink-0 rounded-none border-x-0 border-t-0 sm:px-4";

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
  const [showShare, setShowShare] = useState(false);
  const [connected, setConnected] = useState(false);
  const [presenceUsers, setPresenceUsers] = useState<PresenceUser[]>([]);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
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
  const handleSyncLost = useCallback(() => setSyncLost(true), []);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const collabRef = useRef<CollabState | null>(null);
  // The mounted editor's handle (tells it about HTTP saves of its text).
  const editorHandleRef = useRef<EditorHandle | null>(null);
  // The collaboration of the file being opened, for the editor to bind to.
  const [collabEntry, setCollabEntry] = useState<{ projectId: string; path: string; collab: CollabState } | null>(null);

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
    collab:
      collabEntry && collabEntry.projectId === projectId && collabEntry.path === activeFilePath
        ? collabEntry.collab
        : null,
    mode: instantOpenMode({ readOnly, shareToken, templateSlug }),
    openFileInstant,
    fetchFileText: (_pid, p) => useProjectStore.getState().fetchFileText(p),
    onMismatch: (path, serverText) => onMismatchRef.current(path, serverText),
  });
  instantClearRef.current = instant.clear;

  // Stable initial content — only recomputes when switching files or resetting.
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
  }, [activeFilePath, editorResetKey]);

  // A remounted editor is bound afresh, so a lost-sync notice no longer applies.
  useEffect(() => {
    setSyncLost(false);
  }, [editorResetKey]);

  const activeBinary = !!activeFilePath && isBinaryPath(activeFilePath);
  const loadKey = `${projectId}|${shareToken ?? ""}|${templateSlug ?? ""}`;
  const { error, compiling, diagnostics, clearDiagnostics, pages, doc, triggerCompile, jumpFromClick, locateCursor, textAt } =
    useTypstCompiler(
      projectId,
      activeBinary ? null : activeFilePath,
      contentRef,
      allFiles,
      currentProject?.mainFile,
      shareToken,
      templateSlug,
      !loadingProject && loadedKey === loadKey,
    );

  // Persist compile mode
  useEffect(() => {
    localStorage.setItem('typst-compile-mode', compileMode);
  }, [compileMode]);

  // Keyboard shortcut: Ctrl+Enter / Cmd+Enter -> compile
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        triggerCompile();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [triggerCompile]);

  const [autoPullStatus, setAutoPullStatus] = useState<string | null>(null);

  // Clear modification tracking — called after pull or project reload
  const resetModifiedState = useCallback(() => {
    setModifiedFiles(new Set());
    savedContentRef.current.clear();
  }, []);

  useEffect(() => {
    loadProject(projectId, shareToken, templateSlug);
  }, [projectId, shareToken, templateSlug, loadProject]);

  // Auto-pull from GitHub if project is linked and remote has new commits
  useEffect(() => {
    if (shareToken || templateSlug || !currentProject?.githubRepoFullName) return;

    let cancelled = false;

    (async () => {
      try {
        const result = await api.github.autoPull(projectId);
        if (cancelled) return;

        if (result.pulled && (result.fileCount ?? 0) > 0) {
          // Cancel pending save to prevent stale content overwriting pulled files
          if (saveTimerRef.current) {
            clearTimeout(saveTimerRef.current);
            saveTimerRef.current = null;
          }
          setAutoPullStatus(`Pulled ${result.fileCount} files from GitHub`);
          resetModifiedState();
          instantClearRef.current();
          // Reload the project to pick up new files
          await loadProject(projectId);
          // Force editor remount so it picks up freshly pulled content
          // (without this, the editor keeps old content and auto-save writes it back)
          setEditorResetKey((k) => k + 1);
          // Clear the status after a few seconds
          setTimeout(() => {
            if (!cancelled) setAutoPullStatus(null);
          }, 4000);
        } else if (result.reason === "diverged") {
          const conflicts = result.conflicts ?? [];
          const k = conflicts.length;
          setAutoPullStatus(
            `GitHub and this project both changed ${k} file${k === 1 ? "" : "s"}: ${conflicts.join(", ")}. Nothing was pulled: push to a new branch or pull from the GitHub panel.`
          );
          setTimeout(() => {
            if (!cancelled) setAutoPullStatus(null);
          }, 15000);
        } else if (result.reason === "error") {
          setAutoPullStatus(`Auto-pull from GitHub failed${result.error ? ": " + result.error : ""}`);
          setTimeout(() => {
            if (!cancelled) setAutoPullStatus(null);
          }, 8000);
        } else if (result.reason === "never-synced") {
          setAutoPullStatus("Not pulled from GitHub yet: open the GitHub panel to pull");
          setTimeout(() => {
            if (!cancelled) setAutoPullStatus(null);
          }, 8000);
        }
      } catch {
        // Silent failure — auto-pull is best-effort
      }
    })();

    return () => { cancelled = true; };
  }, [projectId, currentProject?.githubRepoFullName, shareToken, templateSlug, loadProject, resetModifiedState]);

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
      const run = async () => {
        if (staleRef.current.has(path)) {
          noteStale(staleNoticeIdsRef.current, projectId, path, content);
          return;
        }
        const entry = httpBaseRef.current.get(path);
        // The collaboration the editor has for this same path, if any (D-321).
        const c = useProjectStore.getState().activeFilePath === path ? collabRef.current : null;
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
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
      // Save whatever is in contentRef right now
      const path = useProjectStore.getState().activeFilePath;
      const content = contentRef.current;
      if (path && content !== null && !readOnly && !shareToken) {
        setActiveFileContent(content);
        if (!collaborationOwnsFile(collabRef.current)) {
          saveDirect(path, content);
        }
      }
    }
  }, [saveDirect, setActiveFileContent, readOnly, shareToken]);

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
      setUnmergedTexts([]);
      setTooLargeToMerge(false);
    }
    // Templates are read once over HTTP; they never open a websocket.
    if (!activeFilePath || !currentProject || templateSlug) return;

    // Flush any pending save from the previous file
    flushSave();
    // A binary file is previewed: no collaboration is started for it.
    if (isBinaryPath(activeFilePath)) {
      if (collabRef.current) {
        releaseCollaboration(collabRef.current);
        collabRef.current = null;
      }
      return;
    }
    setDocTooLarge(null);
    setRestoredOverPath(null);
    setSyncLost(false);
    setUnmergedTexts([]);
    setTooLargeToMerge(false);

    if (collabRef.current) {
      // Unsaved edits keep saving in the background.
      releaseCollaboration(collabRef.current);
      collabRef.current = null;
    }

    const collab = setupCollaboration(
      projectId,
      activeFilePath,
      contentRef.current || "",
      (content) => {
        contentRef.current = content;
        setActiveFileContent(content);
      },
      (conn) => {
        setConnected(conn);
      },
      (users) => {
        setPresenceUsers(users);
      },
      shareToken,
      // The guest-limit close carries its own reason; ws's frame-size close
      // has none ("" here; the text is chosen when shown).
      (reason) => setDocTooLarge(reason),
      // The text changed under this tab while it was away: edits made
      // elsewhere were merged with this tab's, or (with nothing unsaved
      // here) the server's newer text replaced it. The editor binding
      // already shows it. A pending HTTP save would write the older text
      // over it, so it is dropped; the server saves the new text itself.
      (content) => {
        if (saveTimerRef.current) {
          clearTimeout(saveTimerRef.current);
          saveTimerRef.current = null;
        }
        contentRef.current = content;
        setActiveFileContent(content);
        setModifiedFiles((prev) => {
          if (!prev.has(activeFilePath)) return prev;
          const next = new Set(prev);
          next.delete(activeFilePath);
          return next;
        });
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
  }, [projectId, activeFilePath, shareToken, templateSlug]); // eslint-disable-line react-hooks/exhaustive-deps

  const noteActivityRef = useRef<() => void>(() => {});
  const handleChange = useCallback(
    (content: string, local: boolean) => {
      contentRef.current = content;
      if (local) noteActivityRef.current();

      if (compileMode === 'live') {
        triggerCompile();
      }

      // Track modification state
      if (activeFilePath) {
        const saved = savedContentRef.current.get(activeFilePath);
        const isModified = saved !== content;
        setModifiedFiles((prev) => {
          const has = prev.has(activeFilePath);
          if (isModified && !has) {
            const next = new Set(prev);
            next.add(activeFilePath);
            return next;
          }
          if (!isModified && has) {
            const next = new Set(prev);
            next.delete(activeFilePath);
            return next;
          }
          return prev;
        });
      }

      // Debounced HTTP save. Skip for read-only and for share-token sessions —
      // share writers persist through the Yjs WebSocket, and the HTTP route
      // requires real auth which they don't have. Skipped too while the
      // collaboration owns the file (checked when the timer fires): the HTTP
      // save runs only when the file has no collaboration or its collaboration
      // stopped for good (D-302).
      if (local && !readOnly && !shareToken) {
        const arm = () => {
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        saveTimerRef.current = setTimeout(() => {
          if (activeFilePath) {
            // Read the latest text now, not the one captured at the keystroke.
            const content = contentRef.current;
            if (content === null) return;
            setActiveFileContent(content);
            const collab = collabRef.current;
            if (collaborationOwnsFile(collab)) {
              // D-320.5: not synced yet; try again once the grace may have ended.
              if (collab && !textSource(collab).synced()) arm();
              return;
            }
            saveDirect(activeFilePath, content);
          }
        }, 1500);
        };
        arm();
      }
    },
    [activeFilePath, saveDirect, setActiveFileContent, triggerCompile, compileMode, readOnly, shareToken]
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

  const handleShare = useCallback(() => setShowShare(true), []);
  const handleToggleGitHub = useCallback(() => setShowGitHub(prev => !prev), []);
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
    async (from: string, to: string) => {
      try {
        flushSave();
        const active = useProjectStore.getState().activeFilePath;
        if (collabRef.current && active && (active === from || active.startsWith(from + "/"))) {
          flushCollaboration(collabRef.current);
        }
        await moveFile(from, to);
      } catch (err) {
        window.alert(err instanceof Error ? err.message : String(err));
      }
    },
    [moveFile, flushSave]
  );
  const handleDuplicateFile = useCallback(
    async (path: string) => {
      try {
        await duplicateFile(path);
      } catch (err) {
        window.alert(err instanceof Error ? err.message : String(err));
      }
    },
    [duplicateFile]
  );
  const handleUploadFiles = useCallback(
    async (dir: string, files: File[]) => {
      try {
        await uploadFiles(dir, files);
      } catch (err) {
        window.alert(err instanceof Error ? err.message : String(err));
      }
    },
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
      try {
        for (const file of files) {
          let uploaded: string | null = null;
          for (let n = 1; n <= 20; n++) {
            const name = pastedImageName(now, file.type, n);
            if (!name) break;
            try {
              await api.files.upload(projectId, `${dir}images/${name}`, file);
              uploaded = name;
              break;
            } catch (err) {
              if (err instanceof ApiError && err.status === 409) continue;
              throw err;
            }
          }
          if (!uploaded) continue;
          const text = `#image("images/${uploaded}")\n`;
          editorHandleRef.current?.insertText(at, text);
          at += text.length;
        }
      } catch (err) {
        window.alert(err instanceof Error ? err.message : String(err));
      }
      await useProjectStore.getState().refreshFiles();
    },
    [projectId]
  );

  // Reset a file to its last saved version
  const handleResetFile = useCallback(
    async (path: string) => {
      if (!currentProject) return;
      try {
        const data = await api.files.get(currentProject.id, path);
        const text = normalizeLineEndings(data.content);
        savedContentRef.current.set(path, text);
        setModifiedFiles((prev) => {
          if (!prev.has(path)) return prev;
          const next = new Set(prev);
          next.delete(path);
          return next;
        });
        // If it's the active file, update content and force editor remount
        instant.forget(path);
        if (path === activeFilePath) {
          setActiveFileContent(text);
          contentRef.current = text;
          setEditorResetKey((k) => k + 1);
        }
      } catch {
        // Ignore errors
      }
    },
    [currentProject, activeFilePath, setActiveFileContent, instant]
  );

  const handleExportPdf = useCallback(async () => {
    if (!currentProject) return;
    setExportingPdf(true);
    setExportError(null);
    try {
      await exportPdf(
        projectId,
        currentProject.mainFile,
        pdfFileName(currentProject.name),
        activeBinary ? null : activeFilePath,
        contentRef.current,
        { shareToken, templateSlug },
      );
    } catch (e: any) {
      setExportError(`PDF export failed: ${e.message}`);
    } finally {
      setExportingPdf(false);
    }
  }, [currentProject, projectId, activeFilePath, activeBinary, shareToken, templateSlug]);

  const isGuestOrAnonymous = useAuthStore((s) => !s.user || s.user.isGuest);
  const narrow = useMediaQuery(NARROW_QUERY);
  const sourceJump = useSourceJump({ jumpFromClick, locateCursor, allFiles, activeFilePath, handleOpenFile, narrow, showHistory });
  noteActivityRef.current = sourceJump.noteEditorActivity;
  const reapplyRef = useRef(sourceJump.reapply);
  reapplyRef.current = sourceJump.reapply;
  onMismatchRef.current = (path, serverText) => {
    useProjectStore.getState().setActiveFileContent(serverText);
    contentRef.current = serverText;
    setEditorResetKey((k) => k + 1);
    reapplyRef.current(path);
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
  const hideCode = narrow && mobileView !== "code";
  const hidePreview = narrow && mobileView !== "preview";

  // The Errors button. On phones the output panel lives in the code pane, so
  // show that pane (and the panel) instead of toggling something hidden.
  const handleErrorsButton = useCallback(() => {
    if (narrow && (mobileView !== "code" || !showCompilerOutput)) {
      setMobileView("code");
      setShowCompilerOutput(true);
      return;
    }
    handleToggleCompilerOutput();
  }, [narrow, mobileView, showCompilerOutput, setMobileView, handleToggleCompilerOutput]);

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

  const headerTools: EditorHeaderTools = {
    exportPdf: handleExportPdf,
    exportingPdf,
    canExport: !!doc,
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

  return (
    <div className="flex h-screen flex-col bg-ground text-ink">
      {header ? header(headerTools) : <Toolbar
        projectName={currentProject.name}
        githubLinked={!!currentProject.githubRepoFullName}
        errorCount={error ? 1 : 0}
        showingCompilerOutput={showCompilerOutput}
        showingHistory={showHistory}
        showingGitHub={showGitHub}
        compileMode={compileMode}
        // Live recompiles show nothing in the toolbar; only Manual's Compile button spins.
        compiling={compileMode === "manual" && compiling}
        readOnly={readOnly}
        isShared={!!shareToken}
        autoPullStatus={autoPullStatus}
        onBack={onBack}
        onShare={handleShare}
        onExportPdf={handleExportPdf}
        onDownloadZip={!shareToken && !templateSlug ? () => api.projects.downloadZip(projectId) : undefined}
        exportingPdf={exportingPdf}
        onGitHub={handleToggleGitHub}
        onCompilerOutput={handleErrorsButton}
        onCompileModeChange={setCompileMode}
        onCompile={triggerCompile}
        onHistory={!readOnly ? handleToggleHistory : undefined}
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
              <Link to="/login" className="rounded-control font-medium text-accent underline underline-offset-2">
                Sign in
              </Link>
            </>
          )}
        </Notice>
      )}
      {exportError && (
        <Notice tone="danger" className={noticeBar}>
          <span className="whitespace-pre-wrap">{exportError}</span>{" "}
          <button
            type="button"
            onClick={() => setExportError(null)}
            className="rounded-control font-medium text-accent underline underline-offset-2"
          >
            Dismiss
          </button>
        </Notice>
      )}
      {restoredOverPath !== null && restoredOverPath === activeFilePath && (
        <Notice tone="warning" className={noticeBar}>
          {shareToken
            ? "Your offline changes replaced a newer version of this file. The project's owner can find the newer version in History."
            : "Your offline changes replaced a newer version of this file. The newer version is kept in the project's History."}{" "}
          {!readOnly && !shareToken && (
            <>
              <button
                type="button"
                onClick={handleShowFileHistory}
                className="rounded-control font-medium text-accent underline underline-offset-2"
              >
                Show History
              </button>{" "}
            </>
          )}
          <button
            type="button"
            onClick={() => setRestoredOverPath(null)}
            className="rounded-control font-medium text-accent underline underline-offset-2"
          >
            Dismiss
          </button>
        </Notice>
      )}
      {syncLost && (
        <Notice tone="warning" className={noticeBar}>
          This editor lost sync with your collaborators and was made read-only. Reload the page to keep editing.{" "}
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="rounded-control font-medium text-accent underline underline-offset-2"
          >
            Reload
          </button>
        </Notice>
      )}
      {unmergedTexts.length > 0 && (
        <Notice tone="warning" className={noticeBar}>
          {tooLargeToMerge
            ? "This change was too large to merge live. Download your version to keep it, then reload to see the shared document."
            : "Some of your edits could not be merged with the shared version, so the shared version was kept."}{" "}
          <button
            type="button"
            onClick={() => {
              unmergedTexts.forEach((text, i) => {
                downloadText(activeFilePath ?? "file", text, i === 0 ? "yours" : `yours-${i + 1}`);
              });
            }}
            className="rounded-control font-medium text-accent underline underline-offset-2"
          >
            Download your version
          </button>{" "}
          <button
            type="button"
            onClick={() => {
              setUnmergedTexts([]);
              setTooLargeToMerge(false);
                    }}
            className="rounded-control font-medium text-accent underline underline-offset-2"
          >
            Dismiss
          </button>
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
      {narrow && activeFilePath && !showHistory && (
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
                <div className="flex-1 overflow-hidden">
                  {showGitHub && !readOnly ? (
                    <GitHubPanel
                      projectId={projectId}
                      onClose={() => setShowGitHub(false)}
                      onBeforePush={async () => {
                        // Flush editor content to disk so push reads up-to-date files
                        if (saveTimerRef.current) {
                          clearTimeout(saveTimerRef.current);
                          saveTimerRef.current = null;
                        }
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
                        if (collaborationOwnsFile(collabRef.current)) {
                          if (path && content !== null) setActiveFileContent(content);
                        } else if (path && content !== null && !readOnly) {
                          setActiveFileContent(content);
                          editorHandleRef.current?.notePresyncSave(content);
                          await httpSave(path, content);
                        }
                        if (!(await whenProjectSaved(projectId, PUSH_SAVE_TIMEOUT_MS))) {
                          throw new Error(PUSH_NOT_SAVED);
                        }
                      }}
                      onPullComplete={async () => {
                        // Cancel any pending debounced save to prevent stale
                        // local content from overwriting freshly pulled files
                        if (saveTimerRef.current) {
                          clearTimeout(saveTimerRef.current);
                          saveTimerRef.current = null;
                        }
                        resetModifiedState();
                        instant.clear();
                        await loadProject(projectId);
                        // Force editor remount so it picks up freshly pulled content
                        // (without this, the editor keeps old content and auto-save writes it back)
                        setEditorResetKey((k) => k + 1);
                      }}
                    />
                  ) : (
                    <FileTree
                      files={currentProject.files}
                      activeFilePath={showHistory ? historySelectedFile : activeFilePath}
                      mainFile={currentProject.mainFile}
                      modifiedFiles={currentProject.githubRepoFullName ? modifiedFiles : undefined}
                      onSelectFile={showHistory ? (path: string) => setHistorySelectedFile(path) : handleOpenFile}
                      onDoubleClickFile={showHistory ? (path: string) => setHistoryFileFilter(path) : undefined}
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
                        onSetMainFile: updateMainFile,
                      })}
                    />
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2 border-t border-hairline px-3 py-1.5 text-[13px] leading-5 text-muted">
                  <div className="flex min-w-0 items-center gap-2">
                    <div className="flex min-w-0 flex-col">
                      <span className="text-subtle">Typst {TYPST_VERSION.label}</span>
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
            <ResizeHandle orientation="vertical" label="Resize file tree" />
          </>
        )}

        {/* Main content area: History view OR Editor + Preview */}
        {showHistory ? (
          <Panel id="history-view" order={2} defaultSize={mainSize}>
            <HistoryView
              projectId={projectId}
              selectedFile={historySelectedFile}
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
              className={cx("p-2", !narrow && "pr-0", hideCode && "hidden")}
            >
              <PanelGroup direction="vertical" autoSaveId="editor-vertical">
                <Panel id="editor-code" order={1} defaultSize={showCompilerOutput ? 70 : 100} minSize={30}>
                  {activeBinary ? (
                    <BinaryFileView
                      key={activeFilePath}
                      path={activeFilePath}
                      projectId={projectId}
                      shareToken={shareToken}
                      templateSlug={templateSlug}
                      canDownload={!shareToken && !templateSlug}
                      onDownload={() => handleDownloadFile(activeFilePath)}
                    />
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
                    collab={
                      collabEntry && collabEntry.projectId === projectId && collabEntry.path === activeFilePath
                        ? collabEntry.collab
                        : null
                    }
                    collabExpected={!templateSlug}
                    handleRef={editorHandleRef}
                    jumpTo={sourceJump.jumpTo}
                    onJumpApplied={sourceJump.onJumpApplied}
                    onCursorActivity={sourceJump.onCursorActivity}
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
              hidden={narrow}
              variant="gutter"
            />
            <Panel
              id="preview"
              order={3}
              defaultSize={mainSize - editorSize}
              minSize={20}
              className={cx("p-2", !narrow && "pl-0", hidePreview && "hidden")}
            >
              <PreviewPanel
                error={error}
                compiling={compiling}
                pages={pages}
                doc={doc}
                onPageClick={sourceJump.onPageClick}
                textAt={sourceJump.onPageClick ? textAt : undefined}
                reveal={sourceJump.reveal}
              />
            </Panel>
          </>
        ) : (
          <Panel id="editor" order={2} defaultSize={mainSize} className="p-2">
            <div className="flex h-full items-center justify-center rounded-card border border-hairline bg-surface text-[13px] text-subtle">
              Select a file to edit
            </div>
          </Panel>
        )}
      </PanelGroup>
      </main>

      {showShare && !readOnly && (
        <ShareDialog
          projectId={projectId}
          onClose={() => setShowShare(false)}
        />
      )}
    </div>
  );
}
