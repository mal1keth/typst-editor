import { execFile } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { and, eq, isNotNull } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db, schema } from "../db/index.js";
import { dataDir, InvalidPathError, resolveProjectPath } from "./storage.js";
import { findTemplate, isValidTemplateSlug } from "./templates.js";

/**
 * Template thumbnails: a PNG of each visible template's first page, rendered
 * by the Typst CLI into <DATA_DIR>/thumbnails/<slug>.png and served by
 * GET /api/templates/:slug/thumbnail.png. A template is re-rendered (debounced)
 * whenever its project changes; failures keep the previous PNG.
 */

const RENDER_TIMEOUT_MS = 20_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_REASON_LINES = 3;
const MAX_REASON_CHARS = 300;

const thumbnailsDir = resolve(dataDir, "thumbnails");

/** projectId → slug of every template project, so edits can find their template. */
const templateProjects = new Map<string, string>();
/** Pending debounced renders, by slug. */
const timers = new Map<string, NodeJS.Timeout>();
/** Scheduled renders run one at a time, in order. */
let renderQueue: Promise<unknown> = Promise.resolve();
let missingBinaryLogged = false;

/** `<DATA_DIR>/thumbnails/<slug>.png`. Throws InvalidPathError for an invalid slug. */
export function thumbnailFile(slug: string): string {
  if (!isValidTemplateSlug(slug)) throw new InvalidPathError("Invalid template slug");
  return join(thumbnailsDir, `${slug}.png`);
}

/** A failed run of the Typst CLI (as opposed to a failure around it). */
interface ExecError extends Error {
  code?: string | number | null;
  killed?: boolean;
  stderr: string;
  fromTypst: true;
}

function runTypst(bin: string, args: string[], cwd: string): Promise<void> {
  return new Promise((done, fail) => {
    execFile(
      bin,
      args,
      { cwd, timeout: RENDER_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true },
      (err, _stdout, stderr) => {
        if (err) fail(Object.assign(err, { stderr: String(stderr ?? ""), fromTypst: true as const }));
        else done();
      },
    );
  });
}

/** A short, single-line reason for a failed render: the first lines of stderr. */
function failureReason(err: Error | ExecError): string {
  if (!("fromTypst" in err)) return err.message;
  if (err.killed) return `timed out after ${RENDER_TIMEOUT_MS / 1000} s`;
  const lines = (err.stderr ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, MAX_REASON_LINES);
  const reason = lines.length > 0 ? lines.join(" / ") : (err.message.split("\n")[0] ?? "unknown error");
  return reason.length > MAX_REASON_CHARS ? `${reason.slice(0, MAX_REASON_CHARS)}…` : reason;
}

/**
 * Renders the first page of the visible template `slug` to its thumbnail
 * file. Renders to a temp file beside it and renames into place only on
 * success, so a failure keeps the previous PNG and never leaves a partial
 * one. Returns false on any failure (logged; a missing binary only once per
 * process); never throws.
 */
export async function renderThumbnail(slug: string): Promise<boolean> {
  if (!isValidTemplateSlug(slug)) return false;
  let tmpOut: string | null = null;
  const bin = process.env.TYPST_BIN ?? "typst";
  try {
    const template = await findTemplate(slug);
    if (!template) return false;

    const dir = resolveProjectPath(template.id);
    resolveProjectPath(template.id, template.mainFile); // throws unless a safe relative path
    // A missing cwd would also surface as a spawn ENOENT, so rule it out first.
    if (!existsSync(dir)) throw new Error("the project directory is missing");
    const fontDir = process.env.TYPST_FONT_DIR ?? resolve(process.cwd(), "../web/public/fonts/typst");
    const outFile = thumbnailFile(slug);

    mkdirSync(thumbnailsDir, { recursive: true });
    tmpOut = join(thumbnailsDir, `.${slug}.${nanoid(8)}.tmp.png`);

    await runTypst(
      bin,
      [
        "compile",
        "--root",
        dir,
        "--font-path",
        fontDir,
        "--ignore-system-fonts",
        "--format",
        "png",
        "--pages",
        "1",
        "--ppi",
        "50",
        template.mainFile,
        tmpOut,
      ],
      dir,
    );
    if (!existsSync(tmpOut)) throw new Error("the compiler wrote no output");
    renameSync(tmpOut, outFile);
    tmpOut = null;
    return true;
  } catch (err) {
    const e = (err instanceof Error ? err : new Error(String(err))) as Error | ExecError;
    if ("fromTypst" in e && e.code === "ENOENT") {
      if (!missingBinaryLogged) {
        missingBinaryLogged = true;
        console.warn(`Thumbnails: Typst CLI not found (${bin}); template thumbnails will not be rendered`);
      }
    } else {
      console.warn(`Thumbnails: rendering ${slug} failed: ${failureReason(e)}`);
    }
    return false;
  } finally {
    if (tmpOut) rmSync(tmpOut, { force: true });
  }
}

/**
 * Renders `slug` once `delayMs` have passed without another call for the
 * same slug. Renders run one at a time. Timers never keep the process alive.
 */
export function scheduleThumbnail(slug: string, delayMs = 30_000): void {
  const pending = timers.get(slug);
  if (pending) clearTimeout(pending);
  const timer = setTimeout(() => {
    timers.delete(slug);
    renderQueue = renderQueue.then(() => renderThumbnail(slug));
  }, delayMs);
  timer.unref();
  timers.set(slug, timer);
}

export function registerTemplateProject(projectId: string, slug: string): void {
  templateProjects.set(projectId, slug);
}

export function unregisterTemplateProject(projectId: string): void {
  templateProjects.delete(projectId);
}

/** Call after a project's files change: schedules a re-render if it is a template. */
export function notifyProjectChanged(projectId: string): void {
  const slug = templateProjects.get(projectId);
  if (slug) scheduleThumbnail(slug);
}

/**
 * At server start: registers every visible template project in the DB and
 * schedules a render for each whose PNG is missing. Renders happen in the
 * background.
 */
export async function startThumbnails(): Promise<void> {
  const rows = await db.query.projects.findMany({
    where: and(eq(schema.projects.isTemplate, true), isNotNull(schema.projects.templateSlug)),
    columns: { id: true, templateSlug: true },
  });
  for (const { id, templateSlug: slug } of rows) {
    if (!slug || !isValidTemplateSlug(slug)) continue;
    registerTemplateProject(id, slug);
    if (!existsSync(thumbnailFile(slug))) scheduleThumbnail(slug, 0);
  }
}

/** Test only: cancels pending renders and forgets all registered templates. */
export function _resetThumbnailsForTests(): void {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  templateProjects.clear();
  renderQueue = Promise.resolve();
  missingBinaryLogged = false;
}

/** Test only: resolves once every render started so far has finished. */
export function _thumbnailsIdleForTests(): Promise<unknown> {
  return renderQueue;
}
