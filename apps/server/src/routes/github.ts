import { Hono } from "hono";
import { Octokit } from "octokit";
import { db, schema } from "../db/index.js";
import { eq, and } from "drizzle-orm";
import { requireAuth } from "../middleware/auth.js";
import { forbidGuest } from "../middleware/guest.js";
import { requireProjectAccess } from "../middleware/permissions.js";
import {
  writeProjectFile,
  readProjectFile,
  deleteProjectFile,
  listProjectFiles,
  readProjectFileBinary,
  ensureProjectDir,
  deleteProjectDir,
} from "../lib/storage.js";
import { envUrl } from "../lib/env.js";
import { recordEdit, type FileChange } from "../lib/history.js";
import { notifyProjectChanged } from "../lib/thumbnails.js";
import { flushProjectDocs } from "../ws/yjs-server.js";
import { nanoid } from "nanoid";

const github = new Hono();

github.use("*", requireAuth);
// Guests cannot link GitHub; reject before any outbound GitHub call.
github.use("*", forbidGuest);

// Run async tasks with limited concurrency
async function concurrentMap<T, R>(
  items: T[],
  fn: (item: T) => Promise<R>,
  concurrency = 5,
): Promise<R[]> {
  const results: R[] = [];
  let i = 0;
  async function next(): Promise<void> {
    const idx = i++;
    if (idx >= items.length) return;
    results[idx] = await fn(items[idx]);
    await next();
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => next()));
  return results;
}

function getOctokit(token: string) {
  return new Octokit({ auth: token, baseUrl: envUrl("GITHUB_API_URL", "https://api.github.com") });
}

async function getUserToken(userId: string): Promise<string | null> {
  const user = await db.query.users.findFirst({
    where: eq(schema.users.id, userId),
    columns: { githubAccessToken: true },
  });
  return user?.githubAccessToken || null;
}

const TEXT_EXTS = [".typ", ".txt", ".md", ".bib", ".csv", ".json", ".yaml", ".yml", ".toml", ".xml", ".html", ".css", ".js", ".ts"];

// Full import: clears all file records and downloads everything.
async function fullImportRepoFiles(
  octokit: Octokit,
  owner: string,
  repo: string,
  commitSha: string,
  projectId: string,
): Promise<{ fileCount: number; fileChanges: FileChange[] }> {
  const { data: tree } = await octokit.rest.git.getTree({
    owner, repo, tree_sha: commitSha, recursive: "true",
  });

  // Wipe project directory to remove orphaned files from previous imports
  deleteProjectDir(projectId);
  ensureProjectDir(projectId);

  await db
    .delete(schema.projectFiles)
    .where(eq(schema.projectFiles.projectId, projectId));

  const fileChanges: FileChange[] = [];

  const blobs = tree.tree.filter((item) => item.type === "blob" && item.path && item.sha);
  const dirs = tree.tree.filter((item) => item.type === "tree" && item.path);

  // Download blobs in parallel (concurrency-limited)
  await concurrentMap(blobs, async (item) => {
    const isText = TEXT_EXTS.some((ext) => item.path!.toLowerCase().endsWith(ext));
    const oldContent = isText ? readProjectFile(projectId, item.path!) : null;

    const { data: blob } = await octokit.rest.git.getBlob({
      owner, repo, file_sha: item.sha!,
    });
    const content = Buffer.from(blob.content, "base64");
    writeProjectFile(projectId, item.path!, content);

    if (isText) {
      const newContent = content.toString("utf-8");
      if (oldContent !== newContent) {
        fileChanges.push({
          path: item.path!,
          diffType: oldContent != null ? "modify" : "create",
          oldContent, newContent,
        });
      }
    }

    await db.insert(schema.projectFiles).values({
      id: nanoid(), projectId, path: item.path!,
      isDirectory: false, sizeBytes: content.length,
    });
  });

  for (const dir of dirs) {
    await db.insert(schema.projectFiles).values({
      id: nanoid(), projectId, path: dir.path!,
      isDirectory: true, sizeBytes: 0,
    });
  }

  return { fileCount: blobs.length, fileChanges };
}

// Incremental pull: compares old and new trees, only downloads changed files.
// Local changes to files not modified on remote are preserved (rebase-like).
// If a file changed both locally and remotely, remote wins (overwrite).
async function incrementalPull(
  octokit: Octokit,
  owner: string,
  repo: string,
  oldCommitSha: string,
  newCommitSha: string,
  projectId: string,
): Promise<{ fileCount: number; fileChanges: FileChange[] }> {
  // Get both trees
  const [{ data: newTree }, { data: oldTree }] = await Promise.all([
    octokit.rest.git.getTree({ owner, repo, tree_sha: newCommitSha, recursive: "true" }),
    octokit.rest.git.getTree({ owner, repo, tree_sha: oldCommitSha, recursive: "true" }),
  ]);

  ensureProjectDir(projectId);

  // Build old tree blob index: path → sha
  const oldBlobs = new Map<string, string>();
  for (const item of oldTree.tree) {
    if (item.type === "blob" && item.path && item.sha) {
      oldBlobs.set(item.path, item.sha);
    }
  }

  // Find files changed or added on remote
  const changedBlobs = newTree.tree.filter((item) => {
    if (item.type !== "blob" || !item.path || !item.sha) return false;
    return oldBlobs.get(item.path) !== item.sha; // new or modified
  });

  // Find files deleted on remote
  const newPaths = new Set(
    newTree.tree.filter((i) => i.type === "blob" && i.path).map((i) => i.path!)
  );
  const deletedPaths = [...oldBlobs.keys()].filter((p) => !newPaths.has(p));

  const fileChanges: FileChange[] = [];

  // Download changed/new files in parallel (concurrency-limited)
  await concurrentMap(changedBlobs, async (item) => {
    const isText = TEXT_EXTS.some((ext) => item.path!.toLowerCase().endsWith(ext));
    const oldContent = isText ? readProjectFile(projectId, item.path!) : null;

    const { data: blob } = await octokit.rest.git.getBlob({
      owner, repo, file_sha: item.sha!,
    });
    const content = Buffer.from(blob.content, "base64");
    writeProjectFile(projectId, item.path!, content);

    if (isText) {
      const newContent = content.toString("utf-8");
      if (oldContent !== newContent) {
        fileChanges.push({
          path: item.path!,
          diffType: oldContent != null ? "modify" : "create",
          oldContent, newContent,
        });
      }
    }

    // Upsert file record
    const existing = await db.query.projectFiles.findFirst({
      where: and(
        eq(schema.projectFiles.projectId, projectId),
        eq(schema.projectFiles.path, item.path!),
      ),
    });
    if (existing) {
      await db.update(schema.projectFiles)
        .set({ sizeBytes: content.length })
        .where(eq(schema.projectFiles.id, existing.id));
    } else {
      await db.insert(schema.projectFiles).values({
        id: nanoid(), projectId, path: item.path!,
        isDirectory: false, sizeBytes: content.length,
      });
    }
  });

  // Handle new directories
  const newDirs = newTree.tree.filter((i) => i.type === "tree" && i.path);
  for (const dir of newDirs) {
    const existing = await db.query.projectFiles.findFirst({
      where: and(
        eq(schema.projectFiles.projectId, projectId),
        eq(schema.projectFiles.path, dir.path!),
      ),
    });
    if (!existing) {
      await db.insert(schema.projectFiles).values({
        id: nanoid(), projectId, path: dir.path!,
        isDirectory: true, sizeBytes: 0,
      });
    }
  }

  // Delete files removed on remote
  for (const delPath of deletedPaths) {
    const oldContent = readProjectFile(projectId, delPath);
    deleteProjectFile(projectId, delPath);
    if (oldContent != null) {
      fileChanges.push({
        path: delPath, diffType: "delete", oldContent, newContent: null,
      });
    }
    await db.delete(schema.projectFiles).where(
      and(
        eq(schema.projectFiles.projectId, projectId),
        eq(schema.projectFiles.path, delPath),
      )
    );
  }

  // Clean orphaned disk files not in the remote git tree.
  // This handles files that were previously imported but are no longer tracked
  // (e.g. from a past full import that left stale files on disk).
  const remotePaths = new Set(
    newTree.tree.filter((i) => i.type === "blob" && i.path).map((i) => i.path!)
  );
  const diskFiles = listProjectFiles(projectId);
  for (const file of diskFiles) {
    if (file.isDirectory) continue;
    if (!remotePaths.has(file.path)) {
      deleteProjectFile(projectId, file.path);
      await db.delete(schema.projectFiles).where(
        and(
          eq(schema.projectFiles.projectId, projectId),
          eq(schema.projectFiles.path, file.path),
        )
      );
    }
  }

  return { fileCount: changedBlobs.length + deletedPaths.length, fileChanges };
}

// List user's repos
github.get("/repos", async (c) => {
  const { userId } = c.get("user");
  const token = await getUserToken(userId);
  if (!token) return c.json({ error: "GitHub not connected" }, 400);

  const octokit = getOctokit(token);
  const { data } = await octokit.rest.repos.listForAuthenticatedUser({
    sort: "updated",
    per_page: 50,
  });

  return c.json(
    data.map((r) => ({
      fullName: r.full_name,
      name: r.name,
      owner: r.owner.login,
      private: r.private,
      defaultBranch: r.default_branch,
    }))
  );
});

// Link project to GitHub repo
github.post(
  "/projects/:projectId/github/link",
  requireProjectAccess("owner"),
  async (c) => {
    const projectId = c.req.param("projectId");
    const { userId } = c.get("user");
    const body = await c.req.json<{
      repoFullName: string;
      branch?: string;
    }>();

    const token = await getUserToken(userId);
    if (!token) return c.json({ error: "GitHub not connected" }, 400);

    const [owner, repo] = body.repoFullName.split("/");
    const branch = body.branch || "main";

    // Verify repo access
    const octokit = getOctokit(token);
    try {
      await octokit.rest.repos.get({ owner, repo });
    } catch {
      return c.json({ error: "Cannot access repository" }, 403);
    }

    await db
      .update(schema.projects)
      .set({
        githubRepoFullName: body.repoFullName,
        githubBranch: branch,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(schema.projects.id, projectId));

    return c.json({ ok: true, repoFullName: body.repoFullName, branch });
  }
);

// Unlink project from GitHub
github.post(
  "/projects/:projectId/github/unlink",
  requireProjectAccess("owner"),
  async (c) => {
    const projectId = c.req.param("projectId");

    await db
      .update(schema.projects)
      .set({
        githubRepoFullName: null,
        githubBranch: null,
        githubLastSyncSha: null,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(schema.projects.id, projectId));

    return c.json({ ok: true });
  }
);

// Pull from GitHub
github.post(
  "/projects/:projectId/github/pull",
  requireProjectAccess("write"),
  async (c) => {
    const projectId = c.req.param("projectId");
    const { userId } = c.get("user");

    const project = await db.query.projects.findFirst({
      where: eq(schema.projects.id, projectId),
    });

    if (!project?.githubRepoFullName) {
      return c.json({ error: "Project not linked to GitHub" }, 400);
    }

    const token = await getUserToken(userId);
    if (!token) return c.json({ error: "GitHub not connected" }, 400);

    const [owner, repo] = project.githubRepoFullName.split("/");
    const branch = project.githubBranch || "main";
    const octokit = getOctokit(token);

    // Get latest commit
    const { data: ref } = await octokit.rest.git.getRef({
      owner,
      repo,
      ref: `heads/${branch}`,
    });
    const commitSha = ref.object.sha;

    // Always do a full import on manual pull: wipe the project directory and
    // re-download all files from the remote tree.  This guarantees the local
    // disk matches the remote exactly, cleaning up any stale/orphaned files
    // that incremental pull would miss (it only downloads files whose SHA
    // changed between two commits, not files whose local copy is wrong).
    const { fileCount, fileChanges } = await fullImportRepoFiles(
      octokit, owner, repo, commitSha, projectId,
    );
    notifyProjectChanged(projectId);

    if (fileChanges.length > 0) {
      recordEdit({
        projectId,
        userId,
        source: "github_pull",
        files: fileChanges,
        summary: `Pulled ${fileCount} changed files from GitHub`,
      }).catch(() => {});
    }

    await db
      .update(schema.projects)
      .set({
        githubLastSyncSha: commitSha,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(schema.projects.id, projectId));

    return c.json({
      ok: true,
      commitSha,
      fileCount,
    });
  }
);

// Push to GitHub
github.post(
  "/projects/:projectId/github/push",
  requireProjectAccess("write"),
  async (c) => {
    const projectId = c.req.param("projectId");
    const { userId } = c.get("user");
    const body = await c.req.json<{ commitMessage: string }>();

    if (!body.commitMessage?.trim()) {
      return c.json({ error: "Commit message required" }, 400);
    }

    const project = await db.query.projects.findFirst({
      where: eq(schema.projects.id, projectId),
    });

    if (!project?.githubRepoFullName) {
      return c.json({ error: "Project not linked to GitHub" }, 400);
    }

    // The push reads files from disk: save open documents first.
    flushProjectDocs(projectId);

    const token = await getUserToken(userId);
    if (!token) return c.json({ error: "GitHub not connected" }, 400);

    const [owner, repo] = project.githubRepoFullName.split("/");
    const branch = project.githubBranch || "main";
    const octokit = getOctokit(token);

    try {
      // Get current HEAD
      const { data: ref } = await octokit.rest.git.getRef({
        owner,
        repo,
        ref: `heads/${branch}`,
      });
      const parentSha = ref.object.sha;

      // Check for conflicts
      if (
        project.githubLastSyncSha &&
        project.githubLastSyncSha !== parentSha
      ) {
        return c.json(
          {
            error: "Remote has new commits. Pull first.",
            localSha: project.githubLastSyncSha,
            remoteSha: parentSha,
          },
          409
        );
      }

      // ---- Diff local files against the remote tree ----
      // Fetch the full tree of the parent commit so we can skip unchanged files.
      const { data: parentCommit } = await octokit.rest.git.getCommit({
        owner, repo, commit_sha: parentSha,
      });
      const { data: remoteTree } = await octokit.rest.git.getTree({
        owner, repo, tree_sha: parentCommit.tree.sha, recursive: "1",
      });

      // Build a map of remote path → blob sha for quick lookup
      const remoteBlobs = new Map<string, string>();
      for (const item of remoteTree.tree) {
        if (item.type === "blob" && item.path && item.sha) {
          remoteBlobs.set(item.path, item.sha);
        }
      }

      // Compute local git blob SHA without uploading (sha1 of "blob <size>\0<content>")
      const { createHash } = await import("crypto");
      function gitBlobSha(buf: Buffer): string {
        const header = `blob ${buf.length}\0`;
        return createHash("sha1").update(header).update(buf).digest("hex");
      }

      // GitHub API rejects blobs over ~100 MB; skip files above 50 MB to be safe.
      const PUSH_MAX_FILE_BYTES = 50 * 1024 * 1024;
      const localFiles = listProjectFiles(projectId).filter((f) => !f.isDirectory);
      const skipped: string[] = [];

      // Determine which files are new or modified
      const changedFiles: typeof localFiles = [];
      const localPaths = new Set<string>();
      for (const file of localFiles) {
        localPaths.add(file.path);
        if (file.sizeBytes > PUSH_MAX_FILE_BYTES) {
          skipped.push(file.path);
          continue;
        }
        const content = readProjectFileBinary(projectId, file.path);
        if (!content) continue;
        const localSha = gitBlobSha(content);
        if (remoteBlobs.get(file.path) === localSha) continue; // unchanged
        changedFiles.push(file);
      }

      // Detect deleted files (present in remote but not locally)
      const deletedPaths: string[] = [];
      for (const remotePath of remoteBlobs.keys()) {
        if (!localPaths.has(remotePath)) deletedPaths.push(remotePath);
      }

      if (changedFiles.length === 0 && deletedPaths.length === 0) {
        return c.json({ error: "Nothing to push — all files match remote." }, 400);
      }

      // Upload only changed/new files as blobs
      const treeEntries: Array<{
        path: string;
        mode: "100644";
        type: "blob";
        sha: string | null;
      }> = [];

      const blobEntries = await concurrentMap(changedFiles, async (file) => {
        const content = readProjectFileBinary(projectId, file.path);
        if (!content) return null;

        const { data: blob } = await octokit.rest.git.createBlob({
          owner, repo,
          content: content.toString("base64"),
          encoding: "base64",
        });

        return {
          path: file.path,
          mode: "100644" as const,
          type: "blob" as const,
          sha: blob.sha,
        };
      });

      for (const entry of blobEntries) {
        if (entry) treeEntries.push(entry);
      }

      // Mark deleted files with sha: null to remove them from the tree
      for (const dp of deletedPaths) {
        treeEntries.push({
          path: dp,
          mode: "100644",
          type: "blob",
          sha: null,
        });
      }

      // Create tree (base_tree ensures unchanged files carry over)
      const { data: tree } = await octokit.rest.git.createTree({
        owner, repo,
        tree: treeEntries,
        base_tree: parentCommit.tree.sha,
      });

      // Create commit
      const { data: commit } = await octokit.rest.git.createCommit({
        owner, repo,
        message: body.commitMessage.trim(),
        tree: tree.sha,
        parents: [parentSha],
      });

      // Update ref
      await octokit.rest.git.updateRef({
        owner, repo,
        ref: `heads/${branch}`,
        sha: commit.sha,
      });

      // Update local sync sha
      await db
        .update(schema.projects)
        .set({
          githubLastSyncSha: commit.sha,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(schema.projects.id, projectId));

      return c.json({
        ok: true,
        commitSha: commit.sha,
        changedFiles: changedFiles.length,
        deletedFiles: deletedPaths.length,
        ...(skipped.length > 0 && { skippedFiles: skipped }),
      });
    } catch (err) {
      // Octokit request errors carry GitHub's own message in response.data.
      const e = err as { message?: string; response?: { data?: { message?: string } } } | null;
      const msg = e?.response?.data?.message || e?.message || String(e);
      return c.json({ error: `Push failed: ${msg}` }, 500);
    }
  }
);

// Get sync status
github.get(
  "/projects/:projectId/github/status",
  requireProjectAccess("read"),
  async (c) => {
    const projectId = c.req.param("projectId");
    const { userId } = c.get("user");

    const project = await db.query.projects.findFirst({
      where: eq(schema.projects.id, projectId),
    });

    if (!project?.githubRepoFullName) {
      return c.json({ linked: false });
    }

    const token = await getUserToken(userId);
    if (!token) return c.json({ error: "GitHub not connected" }, 400);

    const [owner, repo] = project.githubRepoFullName.split("/");
    const branch = project.githubBranch || "main";
    const octokit = getOctokit(token);

    try {
      const { data: ref } = await octokit.rest.git.getRef({
        owner,
        repo,
        ref: `heads/${branch}`,
      });

      const remoteSha = ref.object.sha;
      const localSha = project.githubLastSyncSha;

      return c.json({
        linked: true,
        repoFullName: project.githubRepoFullName,
        branch,
        localSha,
        remoteSha,
        inSync: localSha === remoteSha,
      });
    } catch {
      return c.json({
        linked: true,
        repoFullName: project.githubRepoFullName,
        branch,
        error: "Cannot reach repository",
      });
    }
  }
);

// Auto-pull: check if remote has new commits and pull if so.
// Returns { pulled: false } if already in sync or not linked,
// { pulled: true, commitSha, fileCount } on successful auto-pull.
github.post(
  "/projects/:projectId/github/auto-pull",
  requireProjectAccess("write"),
  async (c) => {
    const projectId = c.req.param("projectId");
    const { userId } = c.get("user");

    const project = await db.query.projects.findFirst({
      where: eq(schema.projects.id, projectId),
    });

    if (!project?.githubRepoFullName) {
      return c.json({ pulled: false, reason: "not-linked" });
    }

    const token = await getUserToken(userId);
    if (!token) {
      return c.json({ pulled: false, reason: "no-github-token" });
    }

    const [owner, repo] = project.githubRepoFullName.split("/");
    const branch = project.githubBranch || "main";
    const octokit = getOctokit(token);

    try {
      const { data: ref } = await octokit.rest.git.getRef({
        owner,
        repo,
        ref: `heads/${branch}`,
      });

      const remoteSha = ref.object.sha;
      const localSha = project.githubLastSyncSha;

      if (localSha === remoteSha) {
        return c.json({ pulled: false, reason: "in-sync" });
      }

      // Incremental pull — only download changed files, preserve local edits
      const { fileCount, fileChanges } = localSha
        ? await incrementalPull(octokit, owner, repo, localSha, remoteSha, projectId)
        : await fullImportRepoFiles(octokit, owner, repo, remoteSha, projectId);
      notifyProjectChanged(projectId);

      if (fileChanges.length > 0) {
        recordEdit({
          projectId,
          userId,
          source: "github_pull",
          files: fileChanges,
          summary: `Auto-pulled ${fileCount} changed files from GitHub`,
        }).catch(() => {});
      }

      await db
        .update(schema.projects)
        .set({
          githubLastSyncSha: remoteSha,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(schema.projects.id, projectId));

      return c.json({ pulled: true, commitSha: remoteSha, fileCount });
    } catch (err) {
      const e = err as { message?: string } | null;
      return c.json({ pulled: false, reason: "error", error: e?.message || String(e) });
    }
  }
);

// Check repo for .typ files
github.get("/repos/:owner/:repo/check", async (c) => {
  const { userId } = c.get("user");
  const owner = c.req.param("owner")!;
  const repo = c.req.param("repo")!;

  const token = await getUserToken(userId);
  if (!token) return c.json({ error: "GitHub not connected" }, 400);

  const octokit = getOctokit(token);

  try {
    const { data: repoData } = await octokit.rest.repos.get({ owner, repo });
    const { data: ref } = await octokit.rest.git.getRef({
      owner,
      repo,
      ref: `heads/${repoData.default_branch}`,
    });
    const { data: tree } = await octokit.rest.git.getTree({
      owner,
      repo,
      tree_sha: ref.object.sha,
      recursive: "true",
    });

    const typFiles = tree.tree
      .filter((item) => item.type === "blob" && item.path?.endsWith(".typ"))
      .map((item) => item.path);

    return c.json({
      hasTypFiles: typFiles.length > 0,
      typFiles,
      defaultBranch: repoData.default_branch,
      totalFiles: tree.tree.filter((i) => i.type === "blob").length,
    });
  } catch {
    return c.json({ error: "Cannot access repository" }, 403);
  }
});

// Import GitHub repo as a new project
github.post("/import", async (c) => {
  const { userId } = c.get("user");
  const body = await c.req.json<{
    repoFullName: string;
    branch?: string;
    projectName?: string;
  }>();

  if (!body.repoFullName) {
    return c.json({ error: "Repository full name is required" }, 400);
  }

  const token = await getUserToken(userId);
  if (!token) return c.json({ error: "GitHub not connected" }, 400);

  const [owner, repo] = body.repoFullName.split("/");
  const octokit = getOctokit(token);

  // Verify repo access and get default branch
  let repoData;
  try {
    const { data } = await octokit.rest.repos.get({ owner, repo });
    repoData = data;
  } catch {
    return c.json({ error: "Cannot access repository" }, 403);
  }

  const actualBranch = body.branch || repoData.default_branch || "main";

  // Get commit SHA for the branch
  const { data: ref } = await octokit.rest.git.getRef({
    owner,
    repo,
    ref: `heads/${actualBranch}`,
  });
  const commitSha = ref.object.sha;

  // Check for .typ files to determine mainFile
  const { data: treeData } = await octokit.rest.git.getTree({
    owner,
    repo,
    tree_sha: commitSha,
    recursive: "true",
  });

  const typFiles = treeData.tree.filter(
    (item) => item.type === "blob" && item.path?.endsWith(".typ")
  );

  let mainFile = "main.typ";
  if (typFiles.length > 0) {
    const hasMainTyp = typFiles.some((f) => f.path === "main.typ");
    if (!hasMainTyp) {
      mainFile = typFiles[0].path!;
    }
  }

  // Create project
  const projectId = nanoid();
  const projectName = body.projectName || repo;

  await db.insert(schema.projects).values({
    id: projectId,
    name: projectName,
    ownerId: userId,
    mainFile,
    githubRepoFullName: body.repoFullName,
    githubBranch: actualBranch,
  });

  // Download all files
  const { fileCount } = await fullImportRepoFiles(octokit, owner, repo, commitSha, projectId);
  // No history for initial import — it's the baseline

  // Update sync SHA
  await db
    .update(schema.projects)
    .set({ githubLastSyncSha: commitSha })
    .where(eq(schema.projects.id, projectId));

  return c.json(
    {
      ok: true,
      projectId,
      projectName,
      fileCount,
      typFileCount: typFiles.length,
      mainFile,
    },
    201
  );
});

export default github;
