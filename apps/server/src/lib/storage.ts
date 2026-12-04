import { mkdirSync, writeFileSync, readFileSync, unlinkSync, existsSync, readdirSync, statSync, rmSync, cpSync } from "fs";
import { join, dirname, resolve, sep } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
/** The server's data directory (DATA_DIR, read once at import). */
export const dataDir = resolve(process.env.DATA_DIR || join(__dirname, "../../data"));
const projectsDir = resolve(dataDir, "projects");
mkdirSync(projectsDir, { recursive: true });

/** Thrown when a project ID or file path is unsafe. Routes map it to HTTP 400. */
export class InvalidPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidPathError";
  }
}

/** nanoid alphabet; project IDs are generated with nanoid(). */
const PROJECT_ID_RE = /^[A-Za-z0-9_-]+$/;
export const MAX_PROJECT_ID_LENGTH = 64;

export function isValidProjectId(projectId: unknown): projectId is string {
  return (
    typeof projectId === "string" &&
    projectId.length > 0 &&
    projectId.length <= MAX_PROJECT_ID_LENGTH &&
    PROJECT_ID_RE.test(projectId)
  );
}

/**
 * Throws InvalidPathError unless `filePath` is a safe project-relative path:
 * non-empty, no NUL byte, not absolute (leading / or \\, or a drive prefix),
 * and no ".." segment (split on both / and \\). Never rewrites the path.
 */
export function assertSafeRelativePath(filePath: unknown): asserts filePath is string {
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw new InvalidPathError("File path is required");
  }
  if (filePath.includes("\0")) {
    throw new InvalidPathError("File path contains a NUL byte");
  }
  if (/^[/\\]/.test(filePath) || /^[A-Za-z]:/.test(filePath)) {
    throw new InvalidPathError("File path must be relative");
  }
  if (filePath.split(/[/\\]/).some((segment) => segment === "..")) {
    throw new InvalidPathError("File path must not contain '..' segments");
  }
}

/**
 * The single place that turns a project ID (and optional project-relative
 * file path) into an absolute filesystem path. Every storage function goes
 * through here.
 *
 * - Without `filePath`: returns the project's directory.
 * - With `filePath`: returns the file's absolute path, which must lie strictly
 *   inside the project directory (the directory itself is not a file).
 *
 * Throws InvalidPathError on anything unsafe; it never rewrites input.
 */
export function resolveProjectPath(projectId: string, filePath?: string): string {
  if (!isValidProjectId(projectId)) {
    throw new InvalidPathError("Invalid project ID");
  }
  const projectDir = resolve(projectsDir, projectId);
  if (dirname(projectDir) !== projectsDir) {
    throw new InvalidPathError("Invalid project ID");
  }
  if (filePath === undefined) return projectDir;

  assertSafeRelativePath(filePath);
  const fullPath = resolve(projectDir, filePath);
  if (!fullPath.startsWith(projectDir + sep)) {
    throw new InvalidPathError("File path escapes the project directory");
  }
  return fullPath;
}

export function ensureProjectDir(projectId: string): void {
  mkdirSync(resolveProjectPath(projectId), { recursive: true });
}

export function writeProjectFile(
  projectId: string,
  filePath: string,
  content: string | Buffer
): void {
  const fullPath = resolveProjectPath(projectId, filePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
}

export function readProjectFile(
  projectId: string,
  filePath: string
): string | null {
  const fullPath = resolveProjectPath(projectId, filePath);
  if (!existsSync(fullPath)) return null;
  return readFileSync(fullPath, "utf-8");
}

/** Size in bytes of the regular file at `filePath`, or null if there is none. */
export function projectFileSize(projectId: string, filePath: string): number | null {
  const stat = statSync(resolveProjectPath(projectId, filePath), { throwIfNoEntry: false });
  return stat?.isFile() ? stat.size : null;
}

export function readProjectFileBinary(
  projectId: string,
  filePath: string
): Buffer | null {
  const fullPath = resolveProjectPath(projectId, filePath);
  if (!existsSync(fullPath)) return null;
  return readFileSync(fullPath);
}

export function deleteProjectFile(
  projectId: string,
  filePath: string
): boolean {
  const fullPath = resolveProjectPath(projectId, filePath);
  if (!existsSync(fullPath)) return false;
  const stat = statSync(fullPath);
  if (stat.isDirectory()) {
    rmSync(fullPath, { recursive: true });
  } else {
    unlinkSync(fullPath);
  }
  return true;
}

/** Create a directory (and parents) inside a project. */
export function createProjectDirectory(projectId: string, dirPath: string): void {
  mkdirSync(resolveProjectPath(projectId, dirPath), { recursive: true });
}

export function deleteProjectDir(projectId: string): void {
  const dir = resolveProjectPath(projectId);
  if (existsSync(dir)) {
    rmSync(dir, { recursive: true });
  }
}

/**
 * Copy a project's whole directory tree to a new project ID, byte for byte.
 * The source must exist and the target must not: this never merges into or
 * overwrites an existing project.
 */
export function copyProjectDir(fromId: string, toId: string): void {
  const from = resolveProjectPath(fromId);
  const to = resolveProjectPath(toId);
  if (!existsSync(from)) {
    throw new Error(`Project directory ${fromId} does not exist`);
  }
  if (existsSync(to)) {
    throw new Error(`Project directory ${toId} already exists`);
  }
  cpSync(from, to, { recursive: true, errorOnExist: true, force: false });
}

export interface FileEntry {
  path: string;
  isDirectory: boolean;
  sizeBytes: number;
}

export function listProjectFiles(projectId: string): FileEntry[] {
  const dir = resolveProjectPath(projectId);
  if (!existsSync(dir)) return [];

  const entries: FileEntry[] = [];

  function walk(currentDir: string, prefix: string) {
    const items = readdirSync(currentDir);
    for (const item of items) {
      const fullPath = join(currentDir, item);
      const relativePath = prefix ? `${prefix}/${item}` : item;
      const stat = statSync(fullPath);
      entries.push({
        path: relativePath,
        isDirectory: stat.isDirectory(),
        sizeBytes: stat.isDirectory() ? 0 : stat.size,
      });
      if (stat.isDirectory()) {
        walk(fullPath, relativePath);
      }
    }
  }

  walk(dir, "");
  return entries;
}

/** Total size in bytes of every file in a project, recursively. 0 if the project has no directory. */
export function projectDirSize(projectId: string): number {
  return listProjectFiles(projectId).reduce((total, entry) => total + entry.sizeBytes, 0);
}
