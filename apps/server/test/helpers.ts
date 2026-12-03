import { nanoid } from "nanoid";
import { db, schema } from "../src/db/index.js";
import { signToken } from "../src/lib/jwt.js";
import { ensureProjectDir, writeProjectFile } from "../src/lib/storage.js";

export async function createUser(displayName = "User"): Promise<string> {
  const id = nanoid();
  await db.insert(schema.users).values({
    id,
    authProvider: "local",
    authProviderId: id,
    displayName,
  });
  return id;
}

export async function createProject(
  ownerId: string,
  files: Record<string, string> = { "main.typ": "= Hello" },
): Promise<string> {
  const id = nanoid();
  await db.insert(schema.projects).values({ id, name: "P", ownerId });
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
