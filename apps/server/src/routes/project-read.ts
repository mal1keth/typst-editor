import type { Context } from "hono";
import type { schema } from "../db/index.js";
import {
  listProjectFiles,
  readProjectFile,
  readProjectFileBinary,
} from "../lib/storage.js";
import { buildVfsFileList } from "./projects.js";

/**
 * Response bodies for read-only project access without an account: share
 * links (/api/shared/:token/…) and public templates (/api/templates/:slug/…).
 * The caller decides which project may be read; these only build the answer.
 */

type ProjectRow = typeof schema.projects.$inferSelect;

/** Body of `…/project`: the project row and its file list. */
export function projectWithFiles(project: ProjectRow) {
  return { ...project, files: listProjectFiles(project.id) };
}

/** Body of `…/files-all`: every file the compiler needs. */
export function allFilesBody(projectId: string) {
  return { files: buildVfsFileList(projectId, listProjectFiles(projectId)) };
}

const BINARY_EXTS = [".png", ".jpg", ".jpeg", ".gif", ".pdf", ".svg", ".ttf", ".otf", ".woff", ".woff2"];

/**
 * Answer for `…/files/<encodedPath>` (the URL-encoded part after `files/`):
 * raw bytes for binary files, `{ path, content }` for text, 404 when missing.
 * Malformed percent-encoding is a 400; unsafe paths throw InvalidPathError
 * (also 400).
 */
export function fileResponse(c: Context, projectId: string, encodedPath: string): Response {
  let filePath: string;
  try {
    filePath = decodeURIComponent(encodedPath);
  } catch {
    return c.json({ error: "Invalid path" }, 400);
  }
  if (!filePath) return c.json({ error: "File path required" }, 400);

  const isBinary = BINARY_EXTS.some((ext) => filePath.toLowerCase().endsWith(ext));
  if (isBinary) {
    const content = readProjectFileBinary(projectId, filePath);
    if (content === null) return c.json({ error: "File not found" }, 404);
    return new Response(new Uint8Array(content), {
      headers: { "Content-Type": "application/octet-stream" },
    });
  }

  const content = readProjectFile(projectId, filePath);
  if (content === null) return c.json({ error: "File not found" }, 404);
  return c.json({ path: filePath, content });
}
