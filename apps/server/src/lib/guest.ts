import type { Context } from "hono";
import { nanoid } from "nanoid";
import { db, schema } from "../db/index.js";
import { GUEST_TOKEN_TTL, signToken } from "./jwt.js";
import { setAuthCookie } from "./auth-cookie.js";

export const GUEST_PROJECT_LIMIT = 20;
export const GUEST_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const GUEST_MAX_PROJECT_BYTES = 20 * 1024 * 1024;
export const GUEST_MAX_IDLE_DAYS = 30;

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
