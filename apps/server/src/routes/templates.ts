import { readFile } from "node:fs/promises";
import { Hono, type Context } from "hono";
import { eq } from "drizzle-orm";
import { db, schema } from "../db/index.js";
import {
  createGuestUser,
  GUEST_LIMIT_ERROR,
  guestAtProjectLimit,
  issueGuestSession,
} from "../lib/guest.js";
import {
  copyTemplate,
  findTemplate,
  isValidTemplateSlug,
  listTemplates,
  TemplateNotFoundError,
  toTemplateSummary,
} from "../lib/templates.js";
import { thumbnailFile } from "../lib/thumbnails.js";
import { findSessionUser } from "../middleware/auth.js";
import { guestCreateLimitResponse, hitGuestCreateLimit } from "../middleware/rate-limit.js";
import { requireSameOrigin } from "../middleware/same-origin.js";
import { allFilesBody, fileResponse, projectWithFiles } from "./project-read.js";

/**
 * Public template routes, mounted at /api/templates. None require a session:
 * logged-out visitors browse and read templates here, and copying one gives
 * them a guest account. The read routes answer in the same shapes as the
 * share-link routes (/api/shared/:token/…) so the client reuses that code.
 */
const templates = new Hono();

const GONE = { error: "This template is no longer available" };

/** The visible template named by the :slug param, or null. */
async function templateFor(c: Context) {
  const slug = c.req.param("slug");
  if (!slug || !isValidTemplateSlug(slug)) return null;
  return findTemplate(slug);
}

templates.get("/", async (c) => {
  return c.json({ templates: await listTemplates() });
});

templates.get("/:slug/project", async (c) => {
  const template = await templateFor(c);
  if (!template) return c.json(GONE, 404);
  return c.json({
    ...projectWithFiles(template),
    // Same shape as the share route, without the owner's private fields.
    ownerId: null,
    githubRepoFullName: null,
    githubBranch: null,
    githubLastSyncSha: null,
    permission: "read" as const,
    template: toTemplateSummary(template),
  });
});

templates.get("/:slug/files-all", async (c) => {
  const template = await templateFor(c);
  if (!template) return c.json(GONE, 404);
  return c.json(allFilesBody(template.id));
});

templates.get("/:slug/files/*", async (c) => {
  const template = await templateFor(c);
  if (!template) return c.json(GONE, 404);
  return fileResponse(c, template.id, c.req.path.replace(/^\/api\/templates\/[^/]+\/files\//, ""));
});

/** The cached PNG of the template's first page (rendered by lib/thumbnails.ts). */
templates.get("/:slug/thumbnail.png", async (c) => {
  const template = await templateFor(c);
  if (!template) return c.json(GONE, 404);
  let png: Buffer;
  try {
    png = await readFile(thumbnailFile(template.templateSlug!));
  } catch {
    return c.json({ error: "Thumbnail not found" }, 404);
  }
  return c.body(new Uint8Array(png), 200, {
    "Content-Type": "image/png",
    "Cache-Control": "public, max-age=300",
  });
});

/**
 * Copy a template into the caller's account. A caller without a usable
 * session (none, invalid, or for a deleted user) gets a new guest account;
 * its cookie is set only once the copy exists, and the guest is removed
 * again if the copy fails, so no orphan guest is left behind.
 */
templates.post("/:slug/copy", requireSameOrigin, async (c) => {
  const template = await templateFor(c);
  if (!template) return c.json(GONE, 404);
  const slug = template.templateSlug!;

  const session = await findSessionUser(c);
  if (session) {
    if (session.isGuest && (await guestAtProjectLimit(session.userId))) {
      return c.json(GUEST_LIMIT_ERROR, 403);
    }
    try {
      const project = await copyTemplate(slug, session.userId);
      return c.json({ projectId: project.id }, 201);
    } catch (err) {
      if (err instanceof TemplateNotFoundError) return c.json(GONE, 404);
      throw err;
    }
  }

  const limit = hitGuestCreateLimit(c);
  if (!limit.ok) return guestCreateLimitResponse(c, limit.retryAfterSec);

  const guestId = await createGuestUser();
  let projectId: string;
  try {
    projectId = (await copyTemplate(slug, guestId)).id;
  } catch (err) {
    // Nothing references the new guest yet (copyTemplate cleans up after itself).
    await db.delete(schema.users).where(eq(schema.users.id, guestId));
    if (err instanceof TemplateNotFoundError) return c.json(GONE, 404);
    throw err;
  }
  await issueGuestSession(c, guestId);
  return c.json({ projectId }, 201);
});

export default templates;
