import { existsSync, lstatSync, readdirSync, readFileSync } from "fs";
import { join, resolve } from "path";
import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { z } from "zod";
import { db, schema } from "../db/index.js";
import {
  assertSafeRelativePath,
  copyProjectDir,
  createProjectDirectory,
  deleteProjectDir,
  ensureProjectDir,
  writeProjectFile,
} from "./storage.js";
import { registerTemplateProject, scheduleThumbnail } from "./thumbnails.js";

export const TEMPLATE_CATEGORIES = ["accounting", "legal", "internal", "personal"] as const;
export type TemplateCategory = (typeof TEMPLATE_CATEGORIES)[number];

/** The contents of `templates/<slug>/template.json`. */
export interface TemplateManifest {
  name: string;
  category: TemplateCategory;
  description: string;
  order: number;
  mainFile?: string;
  updated: string;
}

export interface TemplateSummary {
  slug: string;
  name: string;
  category: TemplateCategory;
  description: string;
  order: number;
  updated: string;
  thumbnailUrl: string;
}

export type Project = typeof schema.projects.$inferSelect;
type ProjectRow = Project;

/** Thrown by copyTemplate when the slug names no visible template. */
export class TemplateNotFoundError extends Error {
  constructor(slug: string) {
    super(`Template ${slug} not found`);
    this.name = "TemplateNotFoundError";
  }
}

const MANIFEST_FILE = "template.json";
const DEFAULT_MAIN_FILE = "main.typ";
const SYSTEM_PROVIDER = "system";
const SYSTEM_PROVIDER_ID = "templates";
const SYSTEM_DISPLAY_NAME = "Templates";

const manifestSchema: z.ZodType<TemplateManifest> = z.object({
  name: z.string().min(1),
  category: z.enum(TEMPLATE_CATEGORIES),
  description: z.string(),
  order: z.number().int(),
  mainFile: z
    .string()
    .refine((p) => {
      try {
        assertSafeRelativePath(p);
        return true;
      } catch {
        return false;
      }
    }, "mainFile must be a safe relative path")
    .optional(),
  updated: z.string().regex(/^\d{4}-\d{2}$/, "updated must be YYYY-MM"),
});

const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_SLUG_LENGTH = 64;

export function isValidTemplateSlug(s: string): boolean {
  return (
    s.length <= MAX_SLUG_LENGTH &&
    SLUG_RE.test(s) &&
    !(TEMPLATE_CATEGORIES as readonly string[]).includes(s)
  );
}

async function findSystemUser() {
  return db.query.users.findFirst({
    where: and(
      eq(schema.users.authProvider, SYSTEM_PROVIDER),
      eq(schema.users.authProviderId, SYSTEM_PROVIDER_ID),
    ),
  });
}

/**
 * Whether `githubLogin` is TEMPLATE_OWNER_GITHUB_LOGIN. GitHub logins are
 * case-insensitive, so the comparison is too.
 */
export function isTemplateOwnerLogin(githubLogin: string): boolean {
  const ownerLogin = process.env.TEMPLATE_OWNER_GITHUB_LOGIN;
  return !!ownerLogin && githubLogin.toLowerCase() === ownerLogin.toLowerCase();
}

/**
 * The user who owns newly seeded templates: the user whose GitHub login is
 * TEMPLATE_OWNER_GITHUB_LOGIN (in any case), or, until that user exists, the
 * system user "Templates" (created on first use).
 */
export async function resolveTemplateOwnerId(): Promise<string> {
  const ownerLogin = process.env.TEMPLATE_OWNER_GITHUB_LOGIN;
  if (ownerLogin) {
    const owner = await db.query.users.findFirst({
      where: sql`lower(${schema.users.githubLogin}) = ${ownerLogin.toLowerCase()}`,
    });
    if (owner) return owner.id;
  }

  const existing = await findSystemUser();
  if (existing) return existing.id;

  const id = nanoid();
  await db.insert(schema.users).values({
    id,
    authProvider: SYSTEM_PROVIDER,
    authProviderId: SYSTEM_PROVIDER_ID,
    displayName: SYSTEM_DISPLAY_NAME,
  });
  return id;
}

/** Moves every template the system user owns to `userId`. Returns how many moved. */
export async function handOverTemplates(userId: string): Promise<number> {
  const system = await findSystemUser();
  if (!system || system.id === userId) return 0;
  const result = await db
    .update(schema.projects)
    .set({ ownerId: userId, updatedAt: new Date().toISOString() })
    .where(and(eq(schema.projects.ownerId, system.id), isNotNull(schema.projects.templateSlug)))
    .run();
  return result.changes;
}

function readManifest(templateDir: string): TemplateManifest | string {
  const manifestPath = join(templateDir, MANIFEST_FILE);
  if (!existsSync(manifestPath)) return `missing ${MANIFEST_FILE}`;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestPath, "utf-8"));
  } catch (err) {
    return `${MANIFEST_FILE} is not valid JSON (${(err as Error).message})`;
  }
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) {
    return parsed.error.issues.map((i) => `${i.path.join(".") || MANIFEST_FILE}: ${i.message}`).join("; ");
  }
  return parsed.data;
}

/**
 * Lists a template directory's regular files and directories as project-
 * relative paths. Skips dotfiles (e.g. .DS_Store), symlinks and the root
 * template.json.
 */
function collectTemplateEntries(templateDir: string): { files: string[]; dirs: string[] } {
  const files: string[] = [];
  const dirs: string[] = [];
  function walk(dir: string, prefix: string) {
    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith(".")) continue;
      if (!prefix && name === MANIFEST_FILE) continue;
      const rel = prefix ? `${prefix}/${name}` : name;
      const stat = lstatSync(join(dir, name));
      if (stat.isDirectory()) {
        dirs.push(rel);
        walk(join(dir, name), rel);
      } else if (stat.isFile()) {
        files.push(rel);
      }
    }
  }
  walk(templateDir, "");
  return { files, dirs };
}

/**
 * Creates one template project from its directory and returns its ID.
 * Cleans up its files on failure.
 */
function createTemplateProject(
  slug: string,
  templateDir: string,
  manifest: TemplateManifest,
  ownerId: string,
): string {
  const mainFile = manifest.mainFile ?? DEFAULT_MAIN_FILE;
  const { files, dirs } = collectTemplateEntries(templateDir);
  if (!files.includes(mainFile)) {
    throw new Error(`main file ${mainFile} not found`);
  }

  const projectId = nanoid();
  try {
    ensureProjectDir(projectId);
    for (const dir of dirs) createProjectDirectory(projectId, dir);
    const fileRows = files.map((path) => {
      const content = readFileSync(join(templateDir, path));
      writeProjectFile(projectId, path, content);
      return { path, isDirectory: false, sizeBytes: content.length };
    });
    const dirRows = dirs.map((path) => ({ path, isDirectory: true, sizeBytes: 0 }));

    db.transaction((tx) => {
      tx.insert(schema.projects)
        .values({
          id: projectId,
          name: manifest.name,
          ownerId,
          mainFile,
          isTemplate: true,
          templateSlug: slug,
          templateCategory: manifest.category,
          templateDescription: manifest.description,
          templateOrder: manifest.order,
          templateUpdated: manifest.updated,
        })
        .run();
      for (const row of [...fileRows, ...dirRows]) {
        tx.insert(schema.projectFiles).values({ id: nanoid(), projectId, ...row }).run();
      }
    });
  } catch (err) {
    deleteProjectDir(projectId);
    throw err;
  }
  return projectId;
}

/**
 * Creates a template project for each `<dir>/<slug>/` not yet in the DB.
 * Never modifies a project whose slug already exists (the owner may have
 * edited it in the app). Entries starting with "_" or "." and plain files are
 * ignored. Problems are logged and reported in `invalid`, never thrown.
 * Each new template's thumbnail is rendered in the background.
 */
export async function seedTemplates(
  dir: string = process.env.TEMPLATES_DIR ?? resolve(process.cwd(), "../../templates"),
): Promise<{ created: string[]; skipped: string[]; invalid: string[] }> {
  const created: string[] = [];
  const skipped: string[] = [];
  const invalid: string[] = [];

  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) {
    console.warn(`Templates: directory ${dir} not found; no templates seeded`);
    invalid.push(dir);
    return { created, skipped, invalid };
  }

  let ownerId: string | undefined;

  for (const slug of readdirSync(dir).sort()) {
    if (slug.startsWith("_") || slug.startsWith(".")) continue;
    const templateDir = join(dir, slug);
    if (!lstatSync(templateDir).isDirectory()) continue;

    if (!isValidTemplateSlug(slug)) {
      console.warn(`Templates: skipping ${slug}: not a valid template slug`);
      invalid.push(slug);
      continue;
    }

    const existing = await db.query.projects.findFirst({
      where: eq(schema.projects.templateSlug, slug),
      columns: { id: true },
    });
    if (existing) {
      skipped.push(slug);
      continue;
    }

    const manifest = readManifest(templateDir);
    if (typeof manifest === "string") {
      console.warn(`Templates: skipping ${slug}: ${manifest}`);
      invalid.push(slug);
      continue;
    }

    try {
      ownerId ??= await resolveTemplateOwnerId();
      const projectId = createTemplateProject(slug, templateDir, manifest, ownerId);
      registerTemplateProject(projectId, slug);
      scheduleThumbnail(slug, 0);
      created.push(slug);
    } catch (err) {
      console.warn(`Templates: skipping ${slug}: ${(err as Error).message}`);
      invalid.push(slug);
    }
  }

  return { created, skipped, invalid };
}

/** The public summary of a template project row. */
export function toTemplateSummary(row: ProjectRow): TemplateSummary {
  const slug = row.templateSlug ?? "";
  return {
    slug,
    name: row.name,
    category: row.templateCategory as TemplateCategory,
    description: row.templateDescription ?? "",
    order: row.templateOrder ?? 0,
    updated: row.templateUpdated ?? "",
    thumbnailUrl: `/api/templates/${slug}/thumbnail.png`,
  };
}

/** Visible templates (`isTemplate = 1`), ordered by `templateOrder`. */
export async function listTemplates(): Promise<TemplateSummary[]> {
  const rows = await db.query.projects.findMany({
    where: and(eq(schema.projects.isTemplate, true), isNotNull(schema.projects.templateSlug)),
    orderBy: [asc(schema.projects.templateOrder), asc(schema.projects.templateSlug)],
  });
  return rows.map(toTemplateSummary);
}

/** The template project with this slug, or null if there is none or it is hidden. */
export async function findTemplate(slug: string): Promise<ProjectRow | null> {
  const row = await db.query.projects.findFirst({
    where: eq(schema.projects.templateSlug, slug),
  });
  return row && row.isTemplate ? row : null;
}

/**
 * Copies the visible template `slug` into a new project owned by `ownerId`:
 * named after the template, `copiedFromTemplate = slug`, not a template
 * itself, same main file, its directory copied byte for byte and its
 * `project_files` rows duplicated. Throws TemplateNotFoundError when the
 * template is unknown or hidden. Leaves nothing behind on failure.
 */
export async function copyTemplate(slug: string, ownerId: string): Promise<Project> {
  const template = await findTemplate(slug);
  if (!template) throw new TemplateNotFoundError(slug);

  const fileRows = await db.query.projectFiles.findMany({
    where: eq(schema.projectFiles.projectId, template.id),
  });

  const projectId = nanoid();
  try {
    copyProjectDir(template.id, projectId);
    db.transaction((tx) => {
      tx.insert(schema.projects)
        .values({
          id: projectId,
          name: template.name,
          ownerId,
          mainFile: template.mainFile,
          copiedFromTemplate: slug,
        })
        .run();
      for (const row of fileRows) {
        tx.insert(schema.projectFiles)
          .values({
            id: nanoid(),
            projectId,
            path: row.path,
            isDirectory: row.isDirectory,
            sizeBytes: row.sizeBytes,
          })
          .run();
      }
    });
  } catch (err) {
    deleteProjectDir(projectId);
    throw err;
  }

  const project = await db.query.projects.findFirst({
    where: eq(schema.projects.id, projectId),
  });
  return project!;
}
