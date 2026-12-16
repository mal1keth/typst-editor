import type { Context } from "hono";
import { nanoid } from "nanoid";
import { count, eq } from "drizzle-orm";
import { db, schema } from "../db/index.js";
import { GUEST_TOKEN_TTL, signToken } from "./jwt.js";
import { setAuthCookie } from "./auth-cookie.js";

export const GUEST_PROJECT_LIMIT = 20;
export const GUEST_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const GUEST_MAX_PROJECT_BYTES = 20 * 1024 * 1024;
export const GUEST_MAX_IDLE_DAYS = 30;

/** Shown when a guest's write would put a file over GUEST_MAX_FILE_BYTES. */
export const GUEST_FILE_TOO_LARGE = "File too large. Sign in to upload larger files.";
/** Shown when a guest's write would put a project over GUEST_MAX_PROJECT_BYTES. */
export const GUEST_DOCUMENT_TOO_LARGE = "Document too large. Sign in to store larger documents.";

/** 403 body for a guest who already owns GUEST_PROJECT_LIMIT projects. */
export const GUEST_LIMIT_ERROR = {
  error: "Sign in to create more documents",
  code: "guest_limit",
} as const;

/** Whether this guest already owns GUEST_PROJECT_LIMIT projects. */
export async function guestAtProjectLimit(userId: string): Promise<boolean> {
  const [{ owned }] = await db
    .select({ owned: count() })
    .from(schema.projects)
    .where(eq(schema.projects.ownerId, userId));
  return owned >= GUEST_PROJECT_LIMIT;
}

/** Create a guest account (a real users row) and return its id. */
export async function createGuestUser(): Promise<string> {
  const id = nanoid();
  await db.insert(schema.users).values({
    id,
    authProvider: "guest",
    authProviderId: nanoid(),
    displayName: "Guest",
  });
  return id;
}

/** Sign a guest session token and set it as the auth cookie. */
export async function issueGuestSession(c: Context, userId: string): Promise<void> {
  const jwt = await signToken({ userId }, { expiresIn: GUEST_TOKEN_TTL });
  setAuthCookie(c, jwt, { guest: true });
}
