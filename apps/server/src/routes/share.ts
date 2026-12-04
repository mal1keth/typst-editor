import { Hono } from "hono";
import { nanoid } from "nanoid";
import { randomBytes } from "crypto";
import { z } from "zod";
import { db, schema } from "../db/index.js";
import { eq, and } from "drizzle-orm";
import { requireAuth } from "../middleware/auth.js";
import { forbidGuest } from "../middleware/guest.js";
import { requireProjectAccess } from "../middleware/permissions.js";
import {
  listProjectFiles,
  readProjectFile,
  readProjectFileBinary,
} from "../lib/storage.js";
import { buildVfsFileList } from "./projects.js";

const share = new Hono();

// Body of POST /projects/:projectId/shares. Unknown keys are rejected so a
// typo (e.g. "maxuses") cannot silently create an unlimited link.
const createShareLinkSchema = z
  .object({
    permission: z.enum(["read", "write"]).default("read"),
    expiresAt: z
      .string()
      .datetime({ offset: true, message: "must be an ISO 8601 date-time" })
      .refine((s) => new Date(s).getTime() > Date.now(), "must be in the future")
      .transform((s) => new Date(s).toISOString())
      .nullish(),
    maxUses: z.number().int().positive().nullish(),
  })
  .strict();

// Helper: validate share token and return link if valid
async function validateShareToken(token: string) {
  const link = await db.query.shareLinks.findFirst({
    where: eq(schema.shareLinks.token, token),
  });

  if (!link || !link.isActive) return null;
  if (link.expiresAt && new Date(link.expiresAt) < new Date()) return null;
  if (link.maxUses && link.useCount! >= link.maxUses) return null;

  return link;
}

// Create share link (requires admin/owner)
share.post(
  "/projects/:projectId/shares",
  requireAuth,
  forbidGuest,
  requireProjectAccess("admin"),
  async (c) => {
    const projectId = c.req.param("projectId");
    const { userId } = c.get("user");

    const raw = await c.req.text();
    let input: unknown = {};
    if (raw.trim()) {
      try {
        input = JSON.parse(raw);
      } catch {
        return c.json({ error: "Malformed JSON body" }, 400);
      }
    }
    const parsed = createShareLinkSchema.safeParse(input);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue.path.length ? `${issue.path.join(".")}: ` : "";
      return c.json({ error: `Invalid share link: ${where}${issue.message}` }, 400);
    }
    const body = parsed.data;

    const token = randomBytes(32).toString("base64url");

    const shareLink = {
      id: nanoid(),
      projectId,
      token,
      permission: body.permission,
      createdBy: userId,
      expiresAt: body.expiresAt ?? null,
      maxUses: body.maxUses ?? null,
    };

    await db.insert(schema.shareLinks).values(shareLink);

    return c.json(shareLink, 201);
  }
);

// List share links for a project
share.get(
  "/projects/:projectId/shares",
  requireAuth,
  forbidGuest,
  requireProjectAccess("admin"),
  async (c) => {
    const projectId = c.req.param("projectId");
    const links = await db.query.shareLinks.findMany({
      where: eq(schema.shareLinks.projectId, projectId),
    });
    return c.json(links);
  }
);

// Delete (revoke) share link
share.delete(
  "/projects/:projectId/shares/:shareId",
  requireAuth,
  forbidGuest,
  requireProjectAccess("admin"),
  async (c) => {
    const projectId = c.req.param("projectId");
    const shareId = c.req.param("shareId");
    // Scope to the project in the URL: requireProjectAccess only checked the
    // caller's rights on that project, not on the link's own project.
    const result = await db
      .update(schema.shareLinks)
      .set({ isActive: false })
      .where(
        and(
          eq(schema.shareLinks.id, shareId),
          eq(schema.shareLinks.projectId, projectId)
        )
      )
      .run();
    if (result.changes === 0) {
      return c.json({ error: "Share link not found" }, 404);
    }
    return c.json({ ok: true });
  }
);

// Resolve share token (no auth required)
share.get("/shares/:token", async (c) => {
  const token = c.req.param("token");
  const link = await validateShareToken(token);

  if (!link) {
    return c.json({ error: "Invalid or expired share link" }, 404);
  }

  const project = await db.query.projects.findFirst({
    where: eq(schema.projects.id, link.projectId),
    columns: { id: true, name: true },
  });

  return c.json({
    projectId: link.projectId,
    projectName: project?.name,
    permission: link.permission,
  });
});

// Join project via share token (authenticated users become collaborators)
share.post("/shares/:token/join", requireAuth, forbidGuest, async (c) => {
  const token = c.req.param("token");
  const { userId } = c.get("user");

  const link = await validateShareToken(token);
  if (!link) {
    return c.json({ error: "Invalid or expired share link" }, 404);
  }

  // Check if already a collaborator
  const existing = await db.query.collaborators.findFirst({
    where: and(
      eq(schema.collaborators.projectId, link.projectId),
      eq(schema.collaborators.userId, userId)
    ),
  });

  if (!existing) {
    await db.insert(schema.collaborators).values({
      id: nanoid(),
      projectId: link.projectId,
      userId,
      permission: link.permission,
      addedViaShareLink: link.id,
    });
  } else {
    // Upgrade permission if the link grants more than they currently have.
    // Without this, a user added as a read collaborator would stay read-only
    // even after clicking a write link.
    const rank: Record<string, number> = { read: 1, write: 2, admin: 3 };
    if (rank[link.permission] > rank[existing.permission]) {
      await db
        .update(schema.collaborators)
        .set({ permission: link.permission })
        .where(eq(schema.collaborators.id, existing.id));
    }
  }

  // Increment use count
  await db
    .update(schema.shareLinks)
    .set({ useCount: (link.useCount || 0) + 1 })
    .where(eq(schema.shareLinks.id, link.id));

  return c.json({ projectId: link.projectId, permission: link.permission });
});

// ── Anonymous access via share token (no auth required) ──────────────

// Get project with file list via share token
share.get("/shared/:token/project", async (c) => {
  const link = await validateShareToken(c.req.param("token"));
  if (!link) return c.json({ error: "Invalid share link" }, 404);

  const project = await db.query.projects.findFirst({
    where: eq(schema.projects.id, link.projectId),
  });
  if (!project) return c.json({ error: "Project not found" }, 404);

  const files = listProjectFiles(link.projectId);
  return c.json({ ...project, files, permission: link.permission });
});

// Get all file contents via share token (for compiler VFS)
share.get("/shared/:token/files-all", async (c) => {
  const link = await validateShareToken(c.req.param("token"));
  if (!link) return c.json({ error: "Invalid share link" }, 404);

  const projectId = link.projectId;
  const files = listProjectFiles(projectId);
  return c.json({ files: buildVfsFileList(projectId, files) });
});

// Get individual file via share token
share.get("/shared/:token/files/*", async (c) => {
  const link = await validateShareToken(c.req.param("token"));
  if (!link) return c.json({ error: "Invalid share link" }, 404);

  const projectId = link.projectId;
  const filePath = decodeURIComponent(
    c.req.path.replace(/^\/api\/shared\/[^/]+\/files\//, "")
  );

  if (!filePath) return c.json({ error: "File path required" }, 400);

  const binaryExts = [".png", ".jpg", ".jpeg", ".gif", ".pdf", ".svg", ".ttf", ".otf", ".woff", ".woff2"];
  const isBinary = binaryExts.some((ext) => filePath.toLowerCase().endsWith(ext));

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
});

export default share;
