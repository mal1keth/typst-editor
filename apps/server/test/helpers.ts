import { nanoid } from "nanoid";
import { db, schema } from "../src/db/index.js";
import { signToken } from "../src/lib/jwt.js";
import { ensureProjectDir, writeProjectFile } from "../src/lib/storage.js";

export async function createUser(
  displayName = "User",
  opts: { authProvider?: string; githubLogin?: string } = {},
): Promise<string> {
  const id = nanoid();
  await db.insert(schema.users).values({
    id,
    authProvider: opts.authProvider ?? "local",
    authProviderId: id,
    displayName,
    githubLogin: opts.githubLogin ?? null,
  });
  return id;
}

export async function createGuest(): Promise<string> {
  const id = nanoid();
  await db.insert(schema.users).values({
    id,
    authProvider: "guest",
    authProviderId: nanoid(),
    displayName: "Guest",
  });
  return id;
}

export async function createProject(
  ownerId: string,
  files: Record<string, string> = { "main.typ": "= Hello" },
  opts: Partial<{
    name: string;
    isTemplate: boolean;
    templateSlug: string;
    templateCategory: string;
    templateDescription: string;
    templateOrder: number;
    templateUpdated: string;
  }> = {},
): Promise<string> {
  const id = nanoid();
  await db.insert(schema.projects).values({ ...opts, id, name: opts.name ?? "P", ownerId });
  ensureProjectDir(id);
  for (const [path, content] of Object.entries(files)) {
    writeProjectFile(id, path, content);
  }
  return id;
}

export async function addCollaborator(
  projectId: string,
  userId: string,
  permission: "read" | "write" | "admin",
): Promise<void> {
  await db.insert(schema.collaborators).values({
    id: nanoid(),
    projectId,
    userId,
    permission,
  });
}

export async function createShareLink(
  projectId: string,
  createdBy: string,
  opts: {
    permission?: "read" | "write";
    isActive?: boolean;
    expiresAt?: string | null;
    maxUses?: number | null;
    useCount?: number;
  } = {},
): Promise<string> {
  const token = nanoid(32);
  await db.insert(schema.shareLinks).values({
    id: nanoid(),
    projectId,
    token,
    permission: opts.permission ?? "read",
    createdBy,
    isActive: opts.isActive ?? true,
    expiresAt: opts.expiresAt ?? null,
    maxUses: opts.maxUses ?? null,
    useCount: opts.useCount ?? 0,
  });
  return token;
}

export async function tokenFor(userId: string): Promise<string> {
  return signToken({ userId });
}

export async function authCookie(userId: string): Promise<string> {
  return `token=${await tokenFor(userId)}`;
}
