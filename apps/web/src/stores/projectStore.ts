import { create } from "zustand";
import { isBinaryPath } from "@/lib/fileKinds";
import { normalizeLineEndings } from "@/lib/lineEndings";
import { discardCollaborations } from "@/lib/collaboration/yjs-setup";
import {
  api,
  ApiError,
  type Project,
  type ProjectWithFiles,
  type ProjectWithRole,
} from "@/lib/api";
import { perf } from "@/lib/perf";

interface ProjectState {
  // Project list
  ownedProjects: ProjectWithRole[];
  collabProjects: ProjectWithRole[];
  loadingList: boolean;
  /** The last loadProjects failed; the lists hold what was loaded before. */
  listError: boolean;

  // Current project
  currentProject: ProjectWithFiles | null;
  /** Key (id|shareToken|templateSlug) of the load that produced currentProject; null while loading. */
  loadedKey: string | null;
  activeFilePath: string | null;
  /** Null until the active file's text has arrived. */
  activeFileContent: string | null;
  /** How often loading the active file's text has failed since it was opened. */
  openFailures: number;
  loadingProject: boolean;
  /** Why the last loadProject failed (an ApiError for HTTP errors), else null. */
  loadError: unknown;

  // Share token for anonymous access
  shareToken: string | null;
  // Public template opened read-only (no account, no websocket)
  templateSlug: string | null;
  readOnly: boolean;

  // Actions
  loadProjects: () => Promise<void>;
  createProject: (name: string) => Promise<Project>;
  deleteProject: (id: string) => Promise<void>;
  loadProject: (id: string, shareToken?: string, templateSlug?: string) => Promise<void>;
  /** Makes a file the active one, then loads its text; called again for the same file, it tries a failed load again. */
  openFile: (path: string) => Promise<void>;
  openSeq: number;
  fetchFileText: (path: string) => Promise<string>;
  openFileInstant: (path: string, content: string) => void;
  saveFile: (path: string, content: string, baseHash?: string) => Promise<void>;
  createFile: (path: string, content?: string, isDirectory?: boolean) => Promise<void>;
  deleteFile: (path: string) => Promise<void>;
  /** Re-read the project's file list and main file, leaving the active file alone. */
  refreshFiles: () => Promise<void>;
  /** Upload files into a folder ("" for the root); asks before replacing on a 409. */
  uploadFiles: (dir: string, files: File[]) => Promise<void>;
  /** Move or rename a file or folder; reopens the active file at its new path. */
  moveFile: (from: string, to: string) => Promise<void>;
  /** Copy a file under a server-chosen free name. */
  duplicateFile: (from: string) => Promise<void>;
  setActiveFileContent: (content: string) => void;
  updateMainFile: (mainFile: string) => Promise<void>;
}

/** Reads a project as this visitor may: as a template, through a share link, or as its member. */
function fetchProject(
  id: string,
  shareToken: string | null,
  templateSlug: string | null,
): Promise<ProjectWithFiles & { permission?: string }> {
  if (templateSlug) return api.templates.project(templateSlug);
  if (shareToken) return api.shared.project(shareToken);
  return api.projects.get(id);
}

export const useProjectStore = create<ProjectState>((set, get) => ({
  ownedProjects: [],
  collabProjects: [],
  loadingList: false,
  listError: false,
  currentProject: null,
  loadedKey: null,
  activeFilePath: null,
  openSeq: 0,
  activeFileContent: null,
  openFailures: 0,
  loadingProject: false,
  loadError: null,
  shareToken: null,
  templateSlug: null,
  readOnly: false,

  loadProjects: async () => {
    set({ loadingList: true });
    try {
      const data = await api.projects.list();
      set({
        ownedProjects: data.owned,
        collabProjects: data.collaborated,
        loadingList: false,
        listError: false,
      });
    } catch {
      set({ loadingList: false, listError: true });
    }
  },

  createProject: async (name) => {
    const project = await api.projects.create(name);
    await get().loadProjects();
    return project;
  },

  deleteProject: async (id) => {
    await api.projects.delete(id);
    await get().loadProjects();
  },

  loadProject: async (id, shareToken, templateSlug) => {
    set({
      loadingProject: true,
      loadError: null,
      currentProject: null,
      loadedKey: null,
      activeFilePath: null,
      activeFileContent: null,
      openSeq: get().openSeq + 1,
      shareToken: shareToken || null,
      templateSlug: templateSlug || null,
      // Default to read-only for share sessions until we learn the link's
      // permission; templates are always read-only.
      readOnly: !!shareToken || !!templateSlug,
    });
    try {
      const load = perf?.begin("tp:project-load");
      const project = await fetchProject(id, shareToken ?? null, templateSlug ?? null);
      load?.end();
      set({
        currentProject: project,
        loadedKey: `${id}|${shareToken ?? ""}|${templateSlug ?? ""}`,
        loadingProject: false,
        readOnly: !!templateSlug || (!!shareToken && project.permission !== "write"),
      });

      if (project.mainFile) {
        await get().openFile(project.mainFile);
      }
    } catch (err) {
      set({ loadingProject: false, loadError: err });
    }
  },

  fetchFileText: async (path) => {
    const { currentProject, shareToken, templateSlug } = get();
    if (!currentProject) throw new Error("no project");
    const fetchFile = perf?.begin("tp:open-file");
    const { content } = await (templateSlug
      ? api.templates.fileGet(templateSlug, path)
      : shareToken
        ? api.shared.fileGet(shareToken, path)
        : api.files.get(currentProject.id, path));
    fetchFile?.end({ path, bytes: content.length });
    return normalizeLineEndings(content);
  },

  openFileInstant: (path, content) => {
    if (!get().currentProject) return;
    set({
      openSeq: get().openSeq + 1,
      activeFilePath: path,
      activeFileContent: normalizeLineEndings(content),
    });
  },

  openFile: async (path) => {
    const { currentProject, activeFilePath, activeFileContent, openFailures } = get();
    if (!currentProject) return;
    const seq = get().openSeq + 1;
    set({ openSeq: seq });
    const again = path === activeFilePath;
    if (again && activeFileContent !== null) return;
    // Binary files are previewed, never fetched as text or edited (D-311).
    const binary = isBinaryPath(path);
    set({ activeFilePath: path, activeFileContent: binary ? "" : null, openFailures: again ? openFailures : 0 });
    if (binary) return;

    // Never an empty text in place of one that didn't load: it could be saved over the file.
    try {
      const content = await get().fetchFileText(path);
      if (get().openSeq === seq) set({ activeFileContent: content });
    } catch (err) {
      if (get().openSeq !== seq) return;
      if (err instanceof ApiError && err.status === 404) {
        // Deleted, perhaps by somebody else: trying again won't bring it back.
        set({ activeFilePath: null });
        await get().refreshFiles().catch(() => {});
      } else set({ openFailures: get().openFailures + 1 });
    }
  },

  saveFile: async (path, content, baseHash) => {
    const { currentProject, readOnly } = get();
    if (!currentProject || readOnly) return;

    await api.files.put(currentProject.id, path, content, baseHash);
  },

  createFile: async (path, content, isDirectory) => {
    const { currentProject, refreshFiles, readOnly } = get();
    if (!currentProject || readOnly) return;

    await api.files.create(currentProject.id, path, content, isDirectory);
    await refreshFiles();
  },

  refreshFiles: async () => {
    const { currentProject, shareToken, templateSlug } = get();
    if (!currentProject) return;
    const id = currentProject.id;

    const project = await fetchProject(id, shareToken, templateSlug);

    // Ignore the answer if another project was opened meanwhile.
    const now = get().currentProject;
    if (!now || now.id !== id) return;
    set({ currentProject: { ...now, files: project.files, mainFile: project.mainFile } });
  },

  uploadFiles: async (dir, files) => {
    const { currentProject, readOnly, refreshFiles } = get();
    if (!currentProject || readOnly) return;
    const id = currentProject.id;

    try {
      for (const file of files) {
        const path = dir ? `${dir}/${file.name}` : file.name;
        try {
          await api.files.upload(id, path, file);
        } catch (err) {
          if (!(err instanceof ApiError && err.status === 409)) throw err;
          if (window.confirm(`Replace ${path}?`)) {
            await api.files.upload(id, path, file, { overwrite: true });
          }
        }
      }
    } finally {
      await refreshFiles();
    }
  },

  moveFile: async (from, to) => {
    const { currentProject, readOnly } = get();
    if (!currentProject || readOnly) return;
    const id = currentProject.id;

    await api.files.move(id, from, to);
    // A collaboration left saving in the background would recreate the old path.
    discardCollaborations(id, from);
    const active = get().activeFilePath;
    await get().refreshFiles();
    if (active && (active === from || active.startsWith(from + "/"))) {
      await get().openFile(to + active.slice(from.length));
    }
  },

  duplicateFile: async (from) => {
    const { currentProject, readOnly, refreshFiles } = get();
    if (!currentProject || readOnly) return;

    await api.files.duplicate(currentProject.id, from);
    await refreshFiles();
  },

  deleteFile: async (path) => {
    const { currentProject, readOnly } = get();
    if (!currentProject || readOnly) return;

    await api.files.delete(currentProject.id, path);
    // A collaboration left saving in the background would recreate the deleted file.
    discardCollaborations(currentProject.id, path);
    // Update locally instead of full reload
    const files = currentProject.files.filter((f) => f.path !== path && !f.path.startsWith(path + "/"));
    set({
      currentProject: { ...currentProject, files },
      ...(get().activeFilePath === path ? { activeFilePath: null, activeFileContent: null, openSeq: get().openSeq + 1 } : {}),
    });
  },

  setActiveFileContent: (content) => set({ activeFileContent: content }),

  updateMainFile: async (mainFile) => {
    const { currentProject, readOnly } = get();
    if (!currentProject || readOnly) return;

    await api.projects.update(currentProject.id, { mainFile });
    set({ currentProject: { ...currentProject, mainFile } });
  },
}));
