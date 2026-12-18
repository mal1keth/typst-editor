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
  activeFileContent: string | null;
  loadingProject: boolean;
  /** Why the last loadProject failed (an ApiError for HTTP errors), else null. */
  loadError: unknown;
  savingFile: boolean;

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
  loadingProject: false,
  loadError: null,
  savingFile: false,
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

  createProject: async (name: string) => {
    const project = await api.projects.create(name);
    await get().loadProjects();
    return project;
  },

  deleteProject: async (id: string) => {
    await api.projects.delete(id);
    await get().loadProjects();
  },

  loadProject: async (id: string, shareToken?: string, templateSlug?: string) => {
    set({
      loadingProject: true,
      loadError: null,
      currentProject: null,
      loadedKey: null,
      activeFilePath: null,
      activeFileContent: null,
      shareToken: shareToken || null,
      templateSlug: templateSlug || null,
      // Default to read-only for share sessions until we learn the link's
      // permission; templates are always read-only.
      readOnly: !!shareToken || !!templateSlug,
    });
    try {
      let project: ProjectWithFiles;
      let readOnly = false;
      const load = perf?.begin("tp:project-load");
      if (templateSlug) {
        project = await api.templates.project(templateSlug);
        readOnly = true;
      } else if (shareToken) {
        const shared = await api.shared.project(shareToken);
        project = shared;
        readOnly = shared.permission !== "write";
      } else {
        project = await api.projects.get(id);
      }
      load?.end();
      set({
        currentProject: project,
        loadedKey: `${id}|${shareToken ?? ""}|${templateSlug ?? ""}`,
        loadingProject: false,
        readOnly,
      });

      // Auto-open the main file
      if (project.mainFile) {
        await get().openFile(project.mainFile);
      }
    } catch (err) {
      set({ loadingProject: false, loadError: err });
    }
  },

  fetchFileText: async (path: string) => {
    const { currentProject, shareToken, templateSlug } = get();
    if (!currentProject) throw new Error("no project");
    let data: { content: string };
    const fetchFile = perf?.begin("tp:open-file");
    if (templateSlug) {
      data = await api.templates.fileGet(templateSlug, path);
    } else if (shareToken) {
      data = await api.shared.fileGet(shareToken, path);
    } else {
      data = await api.files.get(currentProject.id, path);
    }
    fetchFile?.end({ path, bytes: data.content.length });
    return normalizeLineEndings(data.content);
  },

  openFileInstant: (path: string, content: string) => {
    if (!get().currentProject) return;
    set({ openSeq: get().openSeq + 1 });
    set({ activeFilePath: path, activeFileContent: normalizeLineEndings(content) });
  },

  openFile: async (path: string) => {
    if (!get().currentProject) return;
    const seq = get().openSeq + 1;
    set({ openSeq: seq });
    // Binary files are previewed, never fetched as text or edited (D-311).
    if (isBinaryPath(path)) {
      set({ activeFilePath: path, activeFileContent: "" });
      return;
    }

    try {
      const content = await get().fetchFileText(path);
      if (get().openSeq !== seq) return;
      set({ activeFilePath: path, activeFileContent: content });
    } catch {
      if (get().openSeq !== seq) return;
      set({ activeFilePath: path, activeFileContent: "" });
    }
  },

  saveFile: async (path: string, content: string, baseHash?: string) => {
    const { currentProject, readOnly } = get();
    if (!currentProject || readOnly) return;

    set({ savingFile: true });
    try {
      await api.files.put(currentProject.id, path, content, baseHash);
    } finally {
      set({ savingFile: false });
    }
  },

  createFile: async (path: string, content?: string, isDirectory?: boolean) => {
    const { currentProject, refreshFiles, readOnly } = get();
    if (!currentProject || readOnly) return;

    await api.files.create(currentProject.id, path, content, isDirectory);
    await refreshFiles();
  },

  refreshFiles: async () => {
    const { currentProject, shareToken, templateSlug } = get();
    if (!currentProject) return;
    const id = currentProject.id;

    let project: ProjectWithFiles;
    if (templateSlug) project = await api.templates.project(templateSlug);
    else if (shareToken) project = await api.shared.project(shareToken);
    else project = await api.projects.get(id);

    // Ignore the answer if another project was opened meanwhile.
    const now = get().currentProject;
    if (!now || now.id !== id) return;
    set({
      currentProject: { ...now, files: project.files, mainFile: project.mainFile },
    });
  },

  uploadFiles: async (dir: string, files: File[]) => {
    const { currentProject, readOnly, refreshFiles } = get();
    if (!currentProject || readOnly) return;
    const id = currentProject.id;

    try {
      for (const file of files) {
        const path = dir ? `${dir}/${file.name}` : file.name;
        try {
          await api.files.upload(id, path, file);
        } catch (err) {
          if (err instanceof ApiError && err.status === 409) {
            if (window.confirm(`Replace ${path}?`)) {
              await api.files.upload(id, path, file, { overwrite: true });
            }
          } else {
            throw err;
          }
        }
      }
    } finally {
      await refreshFiles();
    }
  },

  moveFile: async (from: string, to: string) => {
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

  duplicateFile: async (from: string) => {
    const { currentProject, readOnly, refreshFiles } = get();
    if (!currentProject || readOnly) return;

    await api.files.duplicate(currentProject.id, from);
    await refreshFiles();
  },

  deleteFile: async (path: string) => {
    const { currentProject, readOnly, activeFilePath } = get();
    if (!currentProject || readOnly) return;

    await api.files.delete(currentProject.id, path);
    // A collaboration left saving in the background would recreate the deleted file.
    discardCollaborations(currentProject.id, path);
    // Update locally instead of full reload
    const files = currentProject.files.filter((f) => f.path !== path && !f.path.startsWith(path + "/"));
    set({
      currentProject: { ...currentProject, files },
      ...(activeFilePath === path ? { activeFilePath: null, activeFileContent: null } : {}),
    });
  },

  setActiveFileContent: (content: string) => {
    set({ activeFileContent: content });
  },

  updateMainFile: async (mainFile: string) => {
    const { currentProject, readOnly } = get();
    if (!currentProject || readOnly) return;

    await api.projects.update(currentProject.id, { mainFile });
    set({
      currentProject: { ...currentProject, mainFile },
    });
  },
}));
