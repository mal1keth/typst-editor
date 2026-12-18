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

// Auth
export const api = {
  auth: {
    me: () => request<User>("/auth/me"),
    /** Start a guest session; a caller already signed in keeps theirs. */
    guest: () => request<User>("/auth/guest", { method: "POST" }),
    logout: () => request<{ ok: boolean }>("/auth/logout", { method: "POST" }),
    register: (email: string, password: string, displayName: string) =>
      request<{ ok: boolean; userId: string }>("/auth/register", {
        method: "POST",
        body: JSON.stringify({ email, password, displayName }),
      }),
    login: (email: string, password: string) =>
      request<{ ok: boolean }>("/auth/login", {
        method: "POST",
        body: JSON.stringify({ email, password }),
      }),
    setPassword: (password: string, currentPassword?: string) =>
      request<{ ok: boolean }>("/auth/set-password", {
        method: "POST",
        body: JSON.stringify({ password, currentPassword }),
      }),
  },
  projects: {
    list: () =>
      request<{ owned: ProjectWithRole[]; collaborated: ProjectWithRole[] }>(
        "/projects"
      ),
    create: (name: string) =>
      request<Project>("/projects", {
        method: "POST",
        body: JSON.stringify({ name }),
      }),
    get: (id: string) => request<ProjectWithFiles>(`/projects/${id}`),
    /** `isTemplate` shows or hides a template project in the gallery (owner only). */
    update: (id: string, data: { name?: string; mainFile?: string; isTemplate?: boolean }) =>
      request<Project>(`/projects/${id}`, {
        method: "PATCH",
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      request<{ ok: boolean }>(`/projects/${id}`, { method: "DELETE" }),
    /** Create a project from a .zip archive (the raw bytes are the request body). */
    importZip: (file: Blob, name?: string) =>
      request<Project>(
        `/projects/import-zip${name ? `?name=${encodeURIComponent(name)}` : ""}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/zip" },
          body: file,
        }
      ),
    /** Download every file of a project as a .zip. */
    downloadZip: (projectId: string): void => {
      const a = document.createElement("a");
      a.href = `${BASE}/projects/${projectId}/zip`;
      a.download = "";
      a.click();
    },
  },
  files: {
    get: (projectId: string, path: string) =>
      request<{ path: string; content: string }>(
        `/projects/${projectId}/files/${encodeFilePath(path)}`
      ),
    put: (projectId: string, path: string, content: string, baseHash?: string) =>
      request<{ ok: boolean }>(`/projects/${projectId}/files/${encodeFilePath(path)}`, {
        method: "PUT",
        body: JSON.stringify(baseHash === undefined ? { content } : { content, baseHash }),
      }),
    create: (
      projectId: string,
      path: string,
      content?: string,
      isDirectory?: boolean
    ) =>
      request<{ ok: boolean }>(`/projects/${projectId}/files`, {
        method: "POST",
        body: JSON.stringify({ path, content, isDirectory }),
      }),
    delete: (projectId: string, path: string) =>
      request<{ ok: boolean }>(`/projects/${projectId}/files/${encodeFilePath(path)}`, {
        method: "DELETE",
      }),
    /** Upload raw bytes to a path; a 409 means the file exists (retry with `overwrite`). */
    upload: async (
      projectId: string,
      path: string,
      data: Blob,
      opts?: { overwrite?: boolean }
    ): Promise<{ ok: boolean; path: string; size: number }> => {
      const res = await fetch(
        `${BASE}/projects/${projectId}/upload/${encodeFilePath(path)}${opts?.overwrite ? "?overwrite=1" : ""}`,
        {
          method: "PUT",
          credentials: "include",
          headers: { "Content-Type": "application/octet-stream" },
          body: data,
        }
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new ApiError(
          err.error || `Request failed: ${res.status}`,
          res.status,
          typeof err.code === "string" ? err.code : undefined,
        );
      }
      return res.json();
    },
    /** Move or rename a file or folder. */
    move: (projectId: string, from: string, to: string) =>
      request<{ ok: boolean; from: string; to: string; mainFile: string }>(
        `/projects/${projectId}/move`,
        { method: "POST", body: JSON.stringify({ from, to }) }
      ),
    /** Copy a file; the server picks a free "copy" name when `to` is omitted. */
    duplicate: (projectId: string, from: string, to?: string) =>
      request<{ ok: boolean; path: string }>(`/projects/${projectId}/duplicate`, {
        method: "POST",
        body: JSON.stringify(to === undefined ? { from } : { from, to }),
      }),
    download: (projectId: string, path: string) => {
      const url = `${BASE}/projects/${projectId}/download/${encodeFilePath(path)}`;
      const a = document.createElement("a");
      a.href = url;
      a.download = path.split("/").pop() || path;
      a.click();
    },
  },
  github: {
    repos: () => request<GithubRepo[]>("/github/repos"),
    link: (projectId: string, repoFullName: string, branch?: string) =>
      request<{ ok: boolean }>(`/github/projects/${projectId}/github/link`, {
        method: "POST",
        body: JSON.stringify({ repoFullName, branch }),
      }),
    unlink: (projectId: string) =>
      request<{ ok: boolean }>(`/github/projects/${projectId}/github/unlink`, {
        method: "POST",
      }),
    pullPreview: (projectId: string) =>
      request<GithubPullPreview>(`/github/projects/${projectId}/github/pull/preview`),
    pull: (projectId: string, expect?: { remoteSha?: string; local?: string }) =>
      request<{ ok: boolean; commitSha: string; fileCount: number }>(
        `/github/projects/${projectId}/github/pull`,
        {
          method: "POST",
          ...(expect && (expect.remoteSha || expect.local !== undefined)
            ? {
                body: JSON.stringify({
                  ...(expect.remoteSha ? { expectRemoteSha: expect.remoteSha } : {}),
                  ...(expect.local !== undefined ? { expectLocal: expect.local } : {}),
                }),
              }
            : {}),
        }
      ),
    push: (
      projectId: string,
      commitMessage: string,
      opts?: { newBranch: string; openPullRequest: boolean }
    ) =>
      request<GithubPushResult>(
        `/github/projects/${projectId}/github/push`,
        { method: "POST", body: JSON.stringify({ commitMessage, ...opts }) }
      ),
    status: (projectId: string) =>
      request<GithubStatus>(`/github/projects/${projectId}/github/status`),
    autoPull: (projectId: string) =>
      request<GithubAutoPullResult>(
        `/github/projects/${projectId}/github/auto-pull`,
        { method: "POST" }
      ),
    checkRepo: (owner: string, repo: string) =>
      request<{
        hasTypFiles: boolean;
        typFiles: string[];
        defaultBranch: string;
        totalFiles: number;
      }>(`/github/repos/${owner}/${repo}/check`),
    import: (repoFullName: string, branch?: string, projectName?: string) =>
      request<{
        ok: boolean;
        projectId: string;
        projectName: string;
        fileCount: number;
        typFileCount: number;
        mainFile: string;
      }>("/github/import", {
        method: "POST",
        body: JSON.stringify({ repoFullName, branch, projectName }),
      }),
  },
  shares: {
    create: (
      projectId: string,
      permission: "read" | "write",
      expiresAt?: string
    ) =>
      request<ShareLink>(`/projects/${projectId}/shares`, {
        method: "POST",
        body: JSON.stringify({ permission, expiresAt }),
      }),
    list: (projectId: string) =>
      request<ShareLink[]>(`/projects/${projectId}/shares`),
    revoke: (projectId: string, shareId: string) =>
      request<{ ok: boolean }>(`/projects/${projectId}/shares/${shareId}`, {
        method: "DELETE",
      }),
    resolve: (token: string) =>
      request<{
        projectId: string;
        projectName: string;
        permission: string;
        joinRequired?: boolean;
      }>(
        `/shares/${token}`
      ),
    join: (token: string) =>
      request<{ projectId: string; permission: string }>(
        `/shares/${token}/join`,
        { method: "POST" }
      ),
  },
  collaborators: {
    list: (projectId: string) =>
      request<Collaborator[]>(`/projects/${projectId}/collaborators`),
    remove: (projectId: string, userId: string) =>
      request<{ ok: boolean; joinedViaLink?: string | null; linkStillActive?: boolean }>(
        `/projects/${projectId}/collaborators/${encodeURIComponent(userId)}`,
        { method: "DELETE" }
      ),
  },
  history: {
    list: (projectId: string, limit = 50, offset = 0) =>
      request<HistoryGroup[]>(
        `/projects/${projectId}/history?limit=${limit}&offset=${offset}`
      ),
    group: (projectId: string, groupId: string) =>
      request<HistoryGroupDetail>(
        `/projects/${projectId}/history/group/${groupId}`
      ),
    forFile: (projectId: string, filePath: string, limit = 20) =>
      request<HistoryFileEntry[]>(
        `/projects/${projectId}/history/file/${encodeFilePath(filePath)}?limit=${limit}`
      ),
  },
  // Anonymous access via share token (no auth required)
  shared: {
    project: (token: string) =>
      request<ProjectWithFiles & { permission: string }>(
        `/shared/${token}/project`
      ),
    filesAll: (token: string) =>
      request<{ files: Array<{ path: string; content: string; binary: boolean }> }>(
        `/shared/${token}/files-all`
      ),
    fileGet: (token: string, path: string) =>
      request<{ path: string; content: string }>(
        `/shared/${token}/files/${encodeFilePath(path)}`
      ),
  },
  // Public templates (no auth required); read routes mirror `shared`.
  templates: {
    list: () => request<{ templates: TemplateSummary[] }>("/templates"),
    project: (slug: string) =>
      request<ProjectWithFiles & { permission: string; template: TemplateSummary }>(
        `/templates/${encodeURIComponent(slug)}/project`
      ),
    filesAll: (slug: string) =>
      request<{ files: Array<{ path: string; content: string; binary: boolean }> }>(
        `/templates/${encodeURIComponent(slug)}/files-all`
      ),
    fileGet: (slug: string, path: string) =>
      request<{ path: string; content: string }>(
        `/templates/${encodeURIComponent(slug)}/files/${encodeFilePath(path)}`
      ),
    /** Copy into the caller's account, creating a guest session if needed. */
    copy: (slug: string) =>
      request<{ projectId: string }>(
        `/templates/${encodeURIComponent(slug)}/copy`,
        { method: "POST" }
      ),
  },
};

// Types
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
  localToken?: string;
  unpushed: { path: string; action: "update" | "delete" }[];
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

export interface Collaborator {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  githubLogin: string | null;
  permission: "read" | "write" | "admin";
  addedViaShareLink: string | null;
  createdAt: string;
}

export interface HistoryGroup {
  groupId: string;
  userId: string | null;
  displayName: string;
  avatarUrl: string | null;
  source: "edit" | "github_pull" | "file_create" | "file_delete";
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
  }>;
}

export interface HistoryFileEntry {
  groupId: string;
  userId: string | null;
  displayName: string;
  avatarUrl: string | null;
  source: string;
  diffType: string;
  unifiedDiff: string | null;
  createdAt: string;
}
