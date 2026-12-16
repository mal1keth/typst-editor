import { Hono, type Context } from "hono";
import { setCookie, getCookie, deleteCookie } from "hono/cookie";
import { nanoid } from "nanoid";
import { db, schema } from "../db/index.js";
import { eq, and } from "drizzle-orm";
import { timingSafeEqual } from "node:crypto";
import { signToken, signConnectToken, verifyConnectToken } from "../lib/jwt.js";
import { setAuthCookie } from "../lib/auth-cookie.js";
import { envUrl } from "../lib/env.js";
import { claimFromRequest, clearClaimedCookie } from "../lib/claim.js";
import { createGuestUser, issueGuestSession } from "../lib/guest.js";
import { handOverTemplates, isTemplateOwnerLogin } from "../lib/templates.js";
import { findSessionUser, requireAuth, type SessionUser } from "../middleware/auth.js";
import { forbidGuest } from "../middleware/guest.js";
import { requireSameOrigin } from "../middleware/same-origin.js";
import {
  guestCreateLimitResponse,
  hitGuestCreateLimit,
  loginRateLimit,
  registerRateLimit,
  setPasswordRateLimit,
} from "../middleware/rate-limit.js";
import {
  hashPassword,
  verifyPassword,
  validatePasswordStrength,
} from "../lib/password.js";

const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID || "";
const GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET || "";
const BASE_URL = process.env.BASE_URL || "http://localhost:5173";

const auth = new Hono();

async function upsertUser(opts: {
  authProvider: string;
  authProviderId: string;
  email?: string | null;
  githubId?: number | null;
  githubLogin?: string | null;
  displayName: string;
  avatarUrl?: string | null;
  githubAccessToken?: string | null;
}): Promise<string> {
  const existing = await db.query.users.findFirst({
    where: and(
      eq(schema.users.authProvider, opts.authProvider),
      eq(schema.users.authProviderId, opts.authProviderId)
    ),
  });

  if (existing) {
    await db
      .update(schema.users)
      .set({
        displayName: opts.displayName,
        avatarUrl: opts.avatarUrl,
        email: opts.email,
        githubLogin: opts.githubLogin,
        githubAccessToken: opts.githubAccessToken,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(schema.users.id, existing.id));
    return existing.id;
  }

  const userId = nanoid();
  await db.insert(schema.users).values({
    id: userId,
    authProvider: opts.authProvider,
    authProviderId: opts.authProviderId,
    email: opts.email,
    githubId: opts.githubId,
    githubLogin: opts.githubLogin,
    displayName: opts.displayName,
    avatarUrl: opts.avatarUrl,
    githubAccessToken: opts.githubAccessToken,
  });
  return userId;
}

// --- Email/Password Auth ---

// Same-origin first: a refused cross-site request is not charged to the rate
// limit. A login CSRF would also move the visitor's guest documents into the
// attacker's account (claimFromRequest).
auth.post("/register", requireSameOrigin, registerRateLimit, async (c) => {
  const body = await c.req.json<{
    email: string;
    password: string;
    displayName: string;
  }>();

  if (!body.email?.trim() || !body.password || !body.displayName?.trim()) {
    return c.json(
      { error: "Email, password, and display name are required" },
      400
    );
  }

  const email = body.email.trim().toLowerCase();
  const displayName = body.displayName.trim();

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return c.json({ error: "Invalid email format" }, 400);
  }

  const pwError = validatePasswordStrength(body.password);
  if (pwError) {
    return c.json({ error: pwError }, 400);
  }

  // Check if email already exists for email auth
  const existing = await db.query.users.findFirst({
    where: and(
      eq(schema.users.authProvider, "email"),
      eq(schema.users.email, email)
    ),
  });

  if (existing) {
    return c.json(
      { error: "An account with this email already exists" },
      409
    );
  }

  const hashedPw = await hashPassword(body.password);
  const userId = nanoid();

  await db.insert(schema.users).values({
    id: userId,
    authProvider: "email",
    authProviderId: email,
    email,
    displayName,
    passwordHash: hashedPw,
  });

  await claimFromRequest(c, userId);
  const jwt = await signToken({ userId });
  setAuthCookie(c, jwt);
  return c.json({ ok: true, userId }, 201);
});

auth.post("/login", requireSameOrigin, loginRateLimit, async (c) => {
  const body = await c.req.json<{ email: string; password: string }>();

  if (!body.email?.trim() || !body.password) {
    return c.json({ error: "Email and password are required" }, 400);
  }

  const email = body.email.trim().toLowerCase();

  // Look up by email across all providers (so GitHub users with passwords can also login)
  const user = await db.query.users.findFirst({
    where: eq(schema.users.email, email),
  });

  if (!user || !user.passwordHash) {
    return c.json({ error: "Invalid email or password" }, 401);
  }

  const valid = await verifyPassword(body.password, user.passwordHash);
  if (!valid) {
    return c.json({ error: "Invalid email or password" }, 401);
  }

  await claimFromRequest(c, user.id);
  const jwt = await signToken({
    userId: user.id,
    githubLogin: user.githubLogin || undefined,
  });
  setAuthCookie(c, jwt);
  return c.json({ ok: true });
});

auth.post("/set-password", setPasswordRateLimit, requireAuth, forbidGuest, async (c) => {
  const { userId } = c.get("user");
  const body = await c.req.json<{
    password: string;
    currentPassword?: string;
  }>();

  const user = await db.query.users.findFirst({
    where: eq(schema.users.id, userId),
  });

  if (!user) return c.json({ error: "User not found" }, 404);

  // If user already has a password, require current password
  if (user.passwordHash) {
    if (!body.currentPassword) {
      return c.json({ error: "Current password required" }, 400);
    }
    const valid = await verifyPassword(body.currentPassword, user.passwordHash);
    if (!valid) {
      return c.json({ error: "Current password is incorrect" }, 401);
    }
  }

  const pwError = validatePasswordStrength(body.password);
  if (pwError) return c.json({ error: pwError }, 400);

  const hashedPw = await hashPassword(body.password);

  await db
    .update(schema.users)
    .set({
      passwordHash: hashedPw,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(schema.users.id, userId));

  return c.json({ ok: true });
});

// --- GitHub OAuth ---

const OAUTH_STATE_COOKIE = "oauth_state";
// Holds a signed, short-lived connect token (see signConnectToken).
const CONNECT_COOKIE = "connect_github";
// Pre-fix cookie that held a bare user ID. Never trusted; a request that
// still carries it is rejected by the callback.
const LEGACY_CONNECT_COOKIE = "connect_github_user_id";
const OAUTH_COOKIE_MAX_AGE = 600;

function setOAuthCookie(c: Context, name: string, value: string) {
  setCookie(c, name, value, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "Lax",
    maxAge: OAUTH_COOKIE_MAX_AGE,
    path: "/",
  });
}

function clearOAuthCookies(c: Context) {
  deleteCookie(c, OAUTH_STATE_COOKIE, { path: "/" });
  deleteCookie(c, CONNECT_COOKIE, { path: "/" });
  deleteCookie(c, LEGACY_CONNECT_COOKIE, { path: "/" });
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

auth.get("/github", (c) => {
  // Clear stale connect cookies to prevent accidental linking
  deleteCookie(c, CONNECT_COOKIE, { path: "/" });
  deleteCookie(c, LEGACY_CONNECT_COOKIE, { path: "/" });

  const state = nanoid();
  setOAuthCookie(c, OAUTH_STATE_COOKIE, state);

  const params = new URLSearchParams({
    client_id: GITHUB_CLIENT_ID,
    redirect_uri: `${BASE_URL}/api/auth/github/callback`,
    scope: "repo user:email",
    state,
  });

  return c.redirect(`${envUrl("GITHUB_OAUTH_URL", "https://github.com")}/login/oauth/authorize?${params}`);
});

// Connect GitHub to existing account (authenticated user)
auth.get("/connect-github", requireAuth, forbidGuest, async (c) => {
  const { userId } = c.get("user");

  const state = nanoid();
  deleteCookie(c, LEGACY_CONNECT_COOKIE, { path: "/" });
  setOAuthCookie(c, CONNECT_COOKIE, await signConnectToken(userId, state));
  setOAuthCookie(c, OAUTH_STATE_COOKIE, state);

  const params = new URLSearchParams({
    client_id: GITHUB_CLIENT_ID,
    redirect_uri: `${BASE_URL}/api/auth/github/callback`,
    scope: "repo user:email",
    state,
  });

  return c.redirect(`${envUrl("GITHUB_OAUTH_URL", "https://github.com")}/login/oauth/authorize?${params}`);
});

/**
 * When the configured template owner signs in with GitHub, templates still
 * held by the system user move to them. A failure here never blocks sign-in.
 */
async function handOverTemplatesIfOwner(userId: string, githubLogin: string): Promise<void> {
  if (!isTemplateOwnerLogin(githubLogin)) return;
  try {
    const moved = await handOverTemplates(userId);
    if (moved > 0) console.log(`Templates: handed ${moved} template(s) to ${githubLogin}`);
  } catch (err) {
    console.error("Templates: hand-over failed", err);
  }
}

auth.get("/github/callback", async (c) => {
  const code = c.req.query("code");
  const state = c.req.query("state");

  if (!code || !state) {
    clearOAuthCookies(c);
    return c.json({ error: "Missing code or state" }, 400);
  }

  // CSRF protection: the state must match the one we issued to this browser.
  // Checked before the code is exchanged, so a bad request never reaches GitHub.
  const expectedState = getCookie(c, OAUTH_STATE_COOKIE);
  if (!expectedState || !safeEqual(state, expectedState)) {
    clearOAuthCookies(c);
    return c.json({ error: "Invalid OAuth state" }, 400);
  }

  // Connect-GitHub flow: the cookie must be a valid connect token bound to
  // this same state. Anything else present in a connect cookie is an invalid
  // request, never a silent fall-through to a normal login.
  let connectUserId: string | null = null;
  const connectCookie = getCookie(c, CONNECT_COOKIE);
  const legacyConnectCookie = getCookie(c, LEGACY_CONNECT_COOKIE);
  if (legacyConnectCookie !== undefined) {
    clearOAuthCookies(c);
    return c.json({ error: "Invalid connect request" }, 400);
  }
  if (connectCookie !== undefined) {
    const connect = await verifyConnectToken(connectCookie);
    if (!connect || !safeEqual(connect.state, state)) {
      clearOAuthCookies(c);
      return c.json({ error: "Invalid connect request" }, 400);
    }
    connectUserId = connect.userId;
  }

  // State is single-use.
  clearOAuthCookies(c);

  const tokenRes = await fetch(
    `${envUrl("GITHUB_OAUTH_URL", "https://github.com")}/login/oauth/access_token`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        client_id: GITHUB_CLIENT_ID,
        client_secret: GITHUB_CLIENT_SECRET,
        code,
      }),
    }
  );

  const tokenData = (await tokenRes.json()) as {
    access_token?: string;
    error?: string;
  };
  if (!tokenData.access_token) {
    return c.json({ error: "Failed to get access token" }, 400);
  }

  const userRes = await fetch(`${envUrl("GITHUB_API_URL", "https://api.github.com")}/user`, {
    headers: { Authorization: `Bearer ${tokenData.access_token}` },
  });
  const githubUser = (await userRes.json()) as {
    id: number;
    login: string;
    name: string | null;
    avatar_url: string;
    email: string | null;
  };

  // "Connect GitHub to existing account" flow (verified above)
  if (connectUserId) {
    // Check if this GitHub account is already linked to a different user
    const existingGithubUser = await db.query.users.findFirst({
      where: and(
        eq(schema.users.authProvider, "github"),
        eq(schema.users.authProviderId, String(githubUser.id))
      ),
    });

    if (existingGithubUser && existingGithubUser.id !== connectUserId) {
      return c.redirect("/?error=github_already_linked");
    }

    // Update existing user with GitHub credentials
    await db
      .update(schema.users)
      .set({
        githubId: githubUser.id,
        githubLogin: githubUser.login,
        githubAccessToken: tokenData.access_token,
        avatarUrl: githubUser.avatar_url,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(schema.users.id, connectUserId));

    await handOverTemplatesIfOwner(connectUserId, githubUser.login);
    await claimFromRequest(c, connectUserId);

    const jwt = await signToken({
      userId: connectUserId,
      githubLogin: githubUser.login,
    });
    setAuthCookie(c, jwt);
    return c.redirect("/?github_connected=true");
  }

  // Normal OAuth login flow
  const userId = await upsertUser({
    authProvider: "github",
    authProviderId: String(githubUser.id),
    email: githubUser.email,
    githubId: githubUser.id,
    githubLogin: githubUser.login,
    displayName: githubUser.name || githubUser.login,
    avatarUrl: githubUser.avatar_url,
    githubAccessToken: tokenData.access_token,
  });

  await handOverTemplatesIfOwner(userId, githubUser.login);
  await claimFromRequest(c, userId);

  const jwt = await signToken({ userId, githubLogin: githubUser.login });
  setAuthCookie(c, jwt);
  return c.redirect("/");
});

/* Google OAuth - temporarily disabled
auth.get("/google", (c) => { ... });
auth.get("/google/callback", async (c) => { ... });
*/

// --- Common ---

// Same-origin only: a cross-site form could otherwise sign a guest out, and a
// guest has no way back to their documents.
auth.post("/logout", requireSameOrigin, (c) => {
  deleteCookie(c, "token");
  clearClaimedCookie(c);
  return c.json({ ok: true });
});

// Dev-only: quick login without OAuth
auth.get("/dev-login", async (c) => {
  if (process.env.NODE_ENV === "production") {
    return c.json({ error: "Not available" }, 404);
  }

  const userId = await upsertUser({
    authProvider: "dev",
    authProviderId: "1",
    displayName: "Dev User",
    githubLogin: "dev-user",
    githubId: 1,
  });

  const jwt = await signToken({ userId, githubLogin: "dev-user" });
  setAuthCookie(c, jwt);
  return c.redirect("/");
});

// A guest session slides: once its token is over a day old, /me issues a
// fresh 30-day one, so a guest who keeps coming back stays signed in.
const GUEST_REISSUE_AFTER_S = 24 * 60 * 60;

async function slideGuestSession(c: Context, session: SessionUser): Promise<void> {
  const { userId, isGuest, iat } = session;
  if (isGuest && (iat === undefined || Date.now() / 1000 - iat > GUEST_REISSUE_AFTER_S)) {
    await issueGuestSession(c, userId);
  }
}

/** The body of GET /me (also returned by POST /guest), or null if the user is gone. */
async function meBody(userId: string, isGuest: boolean) {
  const user = await db.query.users.findFirst({
    where: eq(schema.users.id, userId),
    columns: {
      id: true,
      authProvider: true,
      email: true,
      githubLogin: true,
      githubId: true,
      displayName: true,
      avatarUrl: true,
      passwordHash: true,
      createdAt: true,
    },
  });
  if (!user) return null;

  const { passwordHash, ...rest } = user;
  return {
    ...rest,
    hasPassword: !!passwordHash,
    hasGithub: !!user.githubLogin,
    isGuest,
  };
}

auth.get("/me", requireAuth, async (c) => {
  const session = c.get("user");
  const body = await meBody(session.userId, session.isGuest);
  if (!body) {
    return c.json({ error: "User not found" }, 404);
  }
  await slideGuestSession(c, session);
  return c.json(body);
});

// Start a guest session ("Start with a blank document"). A caller who is
// already signed in (guest or not) keeps their session.
auth.post("/guest", requireSameOrigin, async (c) => {
  const session = await findSessionUser(c);
  if (session) {
    const body = await meBody(session.userId, session.isGuest);
    if (body) {
      await slideGuestSession(c, session);
      return c.json(body, 200);
    }
  }

  const limit = hitGuestCreateLimit(c);
  if (!limit.ok) return guestCreateLimitResponse(c, limit.retryAfterSec);

  const guestId = await createGuestUser();
  await issueGuestSession(c, guestId);
  return c.json(await meBody(guestId, true), 201);
});

export default auth;
