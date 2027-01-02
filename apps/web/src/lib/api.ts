import { downloadUrl } from "./download";

const BASE = "/api";

// Encode file path for URL: encode each segment separately to preserve slashes
export function encodeFilePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/** A failed API request: the server's message, HTTP status and error code. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  /** Set on a 403 from a capped share link: it can only be used by joining. */
  readonly joinRequired: boolean;

  constructor(message: string, status: number, code?: string, joinRequired = false) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.joinRequired = joinRequired;
  }
}

async function request<T>(
  path: string,
  options?: RequestInit
): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...(options?.headers || {}),
    },
    ...options,
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new ApiError(
      err.error || `Request failed: ${res.status}`,
      res.status,
      typeof err.code === "string" ? err.code : undefined,
      err.joinRequired === true,
    );
  }

  return res.json();
}

/** A request with a method and, when there is one, a JSON body. */
const send = <T>(method: string, path: string, body?: object) =>
  request<T>(path, { method, body: body && JSON.stringify(body) });

const filePath = (projectId: string, path: string) =>
  `/projects/${projectId}/files/${encodeFilePath(path)}`;
const githubPath = (projectId: string, action: string) =>
  `/github/projects/${projectId}/github/${action}`;
function commentsPath(projectId: string, shareToken: string | undefined, rest = "", thread: number | null = null) {
  const query = new URLSearchParams({ ...(shareToken && { shareToken }), ...(thread !== null && { thread: String(thread) }) });
  return `/projects/${projectId}/comments${rest}?${query}`;
}
export type LatexImport = Project & { report: string[] };

const templatePath = (slug: string, rest: string) => `/templates/${encodeURIComponent(slug)}/${rest}`;

export const api = {
  auth: {
    me: () => request<User>("/auth/me"),
    /** Start a guest session; a caller already signed in keeps theirs. */
    guest: () => send<User>("POST", "/auth/guest"),
    logout: () => send<Ok>("POST", "/auth/logout"),
    register: (email: string, password: string, displayName: string) =>
      send<Ok & { userId: string }>("POST", "/auth/register", { email, password, displayName }),
    login: (email: string, password: string) => send<Ok>("POST", "/auth/login", { email, password }),
    setPassword: (password: string, currentPassword?: string) =>
      send<Ok>("POST", "/auth/set-password", { password, currentPassword }),
  },
  projects: {
    list: () => request<{ owned: ProjectWithRole[]; collaborated: ProjectWithRole[] }>("/projects"),
    create: (name: string) => send<Project>("POST", "/projects", { name }),
    get: (id: string) => request<ProjectWithFiles>(`/projects/${id}`),
    /** `isTemplate` shows or hides a template project in the gallery (owner only). */
    update: (id: string, data: { name?: string; mainFile?: string; isTemplate?: boolean }) =>
      send<Project>("PATCH", `/projects/${id}`, data),
    delete: (id: string) => send<Ok>("DELETE", `/projects/${id}`),
    /** Create a project from a .zip archive (the raw bytes are the request body). */
    importZip: (file: Blob, name?: string) =>
      request<Project>(`/projects/import-zip${name ? `?name=${encodeURIComponent(name)}` : ""}`, {
        method: "POST",
        headers: { "Content-Type": "application/zip" },
        body: file,
      }),
    /** Create a project from a .tex file or a .zip of a LaTeX project. `report` lists what wasn't converted, or was changed. */
    importLatex: (file: Blob, name?: string) =>
      request<LatexImport>(`/projects/import-latex${name ? `?name=${encodeURIComponent(name)}` : ""}`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: file,
      }),
    /** Download every file of a project as a .zip, named by the server. */
    downloadZip: (projectId: string) => downloadUrl(`${BASE}/projects/${projectId}/zip`, ""),
  },
  files: {
    get: (projectId: string, path: string) => request<FileText>(filePath(projectId, path)),
    put: (projectId: string, path: string, content: string, baseHash?: string) =>
      send<Ok>("PUT", filePath(projectId, path), { content, baseHash }),
    create: (projectId: string, path: string, content?: string, isDirectory?: boolean) =>
      send<Ok>("POST", `/projects/${projectId}/files`, { path, content, isDirectory }),
    delete: (projectId: string, path: string) => send<Ok>("DELETE", filePath(projectId, path)),
    /** Upload raw bytes to a path; a 409 means the file exists (retry with `overwrite`). */
    upload: (projectId: string, path: string, data: Blob, opts?: { overwrite?: boolean }) =>
      request<Ok & { path: string; size: number }>(
        `/projects/${projectId}/upload/${encodeFilePath(path)}${opts?.overwrite ? "?overwrite=1" : ""}`,
        { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: data },
      ),
    /** Move or rename a file or folder. */
    move: (projectId: string, from: string, to: string) =>
      send<Ok & { from: string; to: string; mainFile: string }>("POST", `/projects/${projectId}/move`, { from, to }),
    /** Copy a file; the server picks a free "copy" name. */
    duplicate: (projectId: string, from: string) =>
      send<Ok & { path: string }>("POST", `/projects/${projectId}/duplicate`, { from }),
    download: (projectId: string, path: string) =>
      downloadUrl(`${BASE}/projects/${projectId}/download/${encodeFilePath(path)}`, path.split("/").pop() || path),
  },
  github: {
    /** 100 a page, from 1; fewer on the last. */
    repos: (page: number) => request<GithubRepo[]>(`/github/repos?page=${page}`),
    branches: (repoFullName: string, page: number) =>
      request<string[]>(`/github/repos/${encodeFilePath(repoFullName)}/branches?page=${page}`),
    link: (projectId: string, repoFullName: string, branch: string) =>
      send<Ok>("POST", githubPath(projectId, "link"), { repoFullName, branch }),
    unlink: (projectId: string) => send<Ok>("POST", githubPath(projectId, "unlink")),
    /** `branch`: the one to switch to; without it, the project's own. */
    pullPreview: (projectId: string, branch?: string) =>
      request<GithubPullPreview>(
        githubPath(projectId, "pull/preview") + (branch ? `?branch=${encodeURIComponent(branch)}` : ""),
      ),
    /** Pulls what `seen` showed; the server refuses when either side changed since. */
    pull: (projectId: string, seen: GithubPullPreview, branch?: string) =>
      send<Ok & { commitSha: string; fileCount: number }>("POST", githubPath(projectId, "pull"), {
        expectRemoteSha: seen.remoteSha,
        expectLocal: seen.localToken,
        branch,
      }),
    pushPreview: (projectId: string) => request<GithubPushPreview>(githubPath(projectId, "push/preview")),
    /** `branch`: the project's, as shown; the server refuses when it is another by now. */
    push: (
      projectId: string,
      branch: string,
      commitMessage: string,
      opts?: { newBranch: string; openPullRequest: boolean },
    ) => send<GithubPushResult>("POST", githubPath(projectId, "push"), { branch, commitMessage, ...opts }),
    status: (projectId: string) => request<GithubStatus>(githubPath(projectId, "status")),
    autoPull: (projectId: string) => send<GithubAutoPullResult>("POST", githubPath(projectId, "auto-pull")),
    checkRepo: (repoFullName: string, branch: string) =>
      request<{ hasTypFiles: boolean; typFiles: string[]; defaultBranch: string; totalFiles: number }>(
        `/github/repos/${encodeFilePath(repoFullName)}/check?branch=${encodeURIComponent(branch)}`,
      ),
    /** Starts an import. The project is in the list once `imports` no longer has it. */
    import: (repoFullName: string, branch: string, projectName: string) =>
      send<Ok & { projectId: string; projectName: string }>("POST", "/github/import", { repoFullName, branch, projectName }),
    /** The imports that run or failed, newest first. */
    imports: () => request<GithubImport[]>("/github/imports"),
    dismissImport: (id: string) => send<Ok>("DELETE", `/github/imports/${id}`),
  },
  shares: {
    create: (projectId: string, permission: "read" | "write") =>
      send<ShareLink>("POST", `/projects/${projectId}/shares`, { permission }),
    list: (projectId: string) => request<ShareLink[]>(`/projects/${projectId}/shares`),
    revoke: (projectId: string, shareId: string) =>
      send<Ok>("DELETE", `/projects/${projectId}/shares/${shareId}`),
    resolve: (token: string) =>
      request<{ projectId: string; projectName: string; permission: string; joinRequired?: boolean }>(
        `/shares/${token}`,
      ),
    join: (token: string) => send<{ projectId: string; permission: string }>("POST", `/shares/${token}/join`),
  },
  /** The public link that shows only the stored PDF; null when there is none. */
  pdfLink: {
    get: (projectId: string) => request<PdfLink | null>(`/projects/${projectId}/pdf-link`),
    /** Store `pdf` as what the link shows: POST makes the link, PUT fails if it was removed meanwhile. */
    store: (projectId: string, method: "POST" | "PUT", pdf: Blob) =>
      request<PdfLink>(`/projects/${projectId}/pdf-link`, {
        method,
        headers: { "Content-Type": "application/pdf" },
        body: pdf,
      }),
    remove: (projectId: string) => send<Ok>("DELETE", `/projects/${projectId}/pdf-link`),
  },
  collaborators: {
    list: (projectId: string) => request<Collaborator[]>(`/projects/${projectId}/collaborators`),
    remove: (projectId: string, userId: string) =>
      send<Ok & { joinedViaLink?: string | null; linkStillActive?: boolean }>(
        "DELETE",
        `/projects/${projectId}/collaborators/${encodeURIComponent(userId)}`,
      ),
  },
  history: {
    list: (projectId: string) =>
      request<HistoryGroup[]>(`/projects/${projectId}/history?limit=200`),
    /** What a group did to one file. */
    group: (projectId: string, groupId: string, path: string) =>
      request<HistoryGroupDetail>(`/projects/${projectId}/history/group/${groupId}?path=${encodeURIComponent(path)}`),
    forFile: (projectId: string, path: string) =>
      request<HistoryFileEntry[]>(`/projects/${projectId}/history/file/${encodeFilePath(path)}?limit=100`),
    /** Puts an old text back into its file; `groupId` is the new entry, null when nothing changed. `created`: the file was gone. */
    revert: (projectId: string, path: string, text: string) =>
      request<{ groupId: string | null; created: boolean }>(`/projects/${projectId}/history/revert`, {
        method: "POST",
        body: JSON.stringify({ path, text }),
      }),
  },
  // For everyone who may edit, through a write link too. Each answer has the threads it is about.
  comments: {
    /** All threads, or only `thread`: none, if it is gone. */
    list: (projectId: string, shareToken: string | undefined, thread: number | null) =>
      request<Comments>(commentsPath(projectId, shareToken, "", thread)),
    start: (projectId: string, shareToken: string | undefined, comment: { path: string; anchor: CommentAnchor; words: CommentWords; body: string }) =>
      send<Comments>("POST", commentsPath(projectId, shareToken), comment),
    reply: (projectId: string, shareToken: string | undefined, thread: number, body: string) =>
      send<Comments>("POST", commentsPath(projectId, shareToken), { thread, body }),
    /** `seen`: the thread's last comment when the person resolved it; a newer one refuses that (409). */
    change: (
      projectId: string,
      shareToken: string | undefined,
      comment: number,
      change: { body: string } | { resolved: boolean; seen: number } | { anchor: CommentAnchor; words: CommentWords },
    ) => send<Comments>("PATCH", commentsPath(projectId, shareToken, `/${comment}`), change),
    delete: (projectId: string, shareToken: string | undefined, comment: number) =>
      send<Comments>("DELETE", commentsPath(projectId, shareToken, `/${comment}`)),
  },
  // Anonymous access via share token (no auth required)
  shared: {
    project: (token: string) =>
      request<ProjectWithFiles & { permission: string }>(`/shared/${token}/project`),
    fileGet: (token: string, path: string) =>
      request<FileText>(`/shared/${token}/files/${encodeFilePath(path)}`),
  },
  // Public templates (no auth required); read routes mirror `shared`.
  templates: {
    list: () => request<{ templates: TemplateSummary[] }>("/templates"),
    project: (slug: string) =>
      request<ProjectWithFiles & { permission: string; template: TemplateSummary }>(templatePath(slug, "project")),
    fileGet: (slug: string, path: string) =>
      request<FileText>(templatePath(slug, `files/${encodeFilePath(path)}`)),
    /** Copy into the caller's account, creating a guest session if needed. */
    copy: (slug: string) => send<{ projectId: string }>("POST", templatePath(slug, "copy")),
  },
};

interface Ok {
  ok: boolean;
}

interface FileText {
  path: string;
  content: string;
}

export interface User {
  id: string;
  authProvider: string;
  email: string | null;
  githubLogin: string | null;
  githubId: number | null;
  displayName: string;
  avatarUrl: string | null;
  createdAt: string;
  hasPassword: boolean;
  hasGithub: boolean;
  isGuest: boolean;
}

export interface Project {
  id: string;
  name: string;
  ownerId: string;
  mainFile: string;
  githubRepoFullName: string | null;
  githubBranch: string | null;
  githubLastSyncSha: string | null;
  isTemplate: boolean;
  templateSlug: string | null;
  copiedFromTemplate: string | null;
  createdAt: string;
  updatedAt: string;
}

export type TemplateCategory = "accounting" | "legal" | "internal" | "personal";

export interface TemplateSummary {
  slug: string;
  name: string;
  category: TemplateCategory;
  description: string;
  order: number;
  /** Year and month of the last content update, e.g. "2026-12". */
  updated: string;
  thumbnailUrl: string;
}

export interface ProjectWithRole extends Project {
  role: "owner" | "read" | "write" | "admin";
  /** Name of the template this was copied from (hidden or not); null if none or gone. */
  copiedFromTemplateName: string | null;
}

export interface FileEntry {
  path: string;
  isDirectory: boolean;
  sizeBytes: number;
}

export interface ProjectWithFiles extends Project {
  files: FileEntry[];
}

export interface GithubRepo {
  fullName: string;
  name: string;
  owner: string;
  private: boolean;
  defaultBranch: string;
}

export interface GithubPullPreview {
  remoteSha: string;
  localSha: string | null;
  localToken: string;
  unpushed: { path: string; action: "update" | "delete" }[];
}

/** `id` is the project's once it is done; `error` is null while it runs. */
export interface GithubImport {
  id: string;
  name: string;
  repo: string;
  error: string | null;
}

/** What a push would send. `unifiedDiff` is null for a file that isn't text, is too large or isn't among the first 100. */
export interface GithubPushPreview {
  files: { path: string; diffType: "create" | "modify" | "delete"; unifiedDiff: string | null; tooLarge: boolean }[];
  /** Files too large for GitHub. */
  skipped: string[];
}

export interface GithubPushResult {
  ok: boolean;
  commitSha: string;
  changedFiles: number;
  deletedFiles: number;
  skippedFiles?: string[];
  branch?: string;
  pullRequestUrl?: string;
  pullRequestNumber?: number;
  pullRequestError?: string;
}

export interface GithubAutoPullResult {
  pulled: boolean;
  // "never-synced" | "diverged" (nothing pulled: both sides changed files) | "error" | ...
  reason?: string;
  commitSha?: string;
  fileCount?: number;
  error?: string;
  conflicts?: string[];
}

export interface GithubStatus {
  linked: boolean;
  repoFullName?: string;
  branch?: string;
  localSha?: string;
  remoteSha?: string;
  inSync?: boolean;
  error?: string;
}

export interface ShareLink {
  id: string;
  projectId: string;
  token: string;
  permission: "read" | "write";
  createdBy: string;
  expiresAt: string | null;
  maxUses: number | null;
  useCount: number;
  isActive: boolean;
  createdAt: string;
}

export interface PdfLink {
  token: string;
  updatedAt: string;
}

export interface Collaborator {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  githubLogin: string | null;
  permission: "read" | "write" | "admin";
  addedViaShareLink: string | null;
  createdAt: string;
}

/** The Yjs ids of a passage's first and last character, in the document of this lineage (D-540). */
export interface CommentAnchor {
  lineage: string;
  start: [client: number, clock: number];
  end: [client: number, clock: number];
}
export type CommentWords = [before: string, words: string, after: string];

export interface CommentThread {
  id: number;
  path: string;
  anchor: CommentAnchor;
  words: CommentWords;
  resolved: boolean;
  /** The first has the thread's id. */
  comments: { id: number; author: string; mine: boolean; body: string; createdAt: string; edited: boolean }[];
}

export interface Comments {
  threads: CommentThread[];
  /** May delete what others wrote. */
  admin: boolean;
}

export interface HistoryGroup {
  groupId: string;
  userId: string | null;
  displayName: string;
  /** Who typed in it besides `displayName`; an older server doesn't say. */
  others?: string[];
  avatarUrl: string | null;
  source: "edit" | "github_pull" | "file_create" | "file_delete" | "revert";
  summary: string | null;
  changedFiles: Array<{ path: string; diffType: string }>;
  createdAt: string;
  lastEditAt: string;
}

export interface HistoryGroupDetail {
  groupId: string;
  entries: Array<{
    filePath: string;
    diffType: string;
    unifiedDiff: string | null;
    /** The diff leaves out changes too large to show. */
    tooLarge: boolean;
    /** The texts before and after the change, for `history.revert`; null when they are not kept. */
    before: string | null;
    after: string | null;
    /** Something else changed the file in between: `before` is the text before the last part of the change. */
    interrupted: boolean;
  }>;
}

export interface HistoryFileEntry {
  groupId: string;
  userId: string | null;
  displayName: string;
  /** Who typed in it besides `displayName`; an older server doesn't say. */
  others?: string[];
  avatarUrl: string | null;
  source: string;
  diffType: string;
  createdAt: string;
}
