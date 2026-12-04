import { SignJWT, jwtVerify } from "jose";

const DEV_FALLBACK_SECRET = "dev-secret-change-in-production";
// Placeholder values that have shipped in this repo; never valid in production.
const KNOWN_DEFAULT_SECRETS = new Set([DEV_FALLBACK_SECRET, "change-me-in-production"]);

/**
 * Decide which JWT secret to use. In production a real JWT_SECRET is
 * required: missing, blank, or a known placeholder value throws, so the
 * server refuses to start rather than sign tokens with a public secret.
 */
export function resolveJwtSecret(env: {
  NODE_ENV?: string;
  JWT_SECRET?: string;
}): string {
  const value = env.JWT_SECRET;
  if (env.NODE_ENV === "production") {
    if (!value || !value.trim()) {
      throw new Error(
        "JWT_SECRET must be set to a strong random value when NODE_ENV=production"
      );
    }
    if (KNOWN_DEFAULT_SECRETS.has(value.trim())) {
      throw new Error(
        "JWT_SECRET is set to a known placeholder value; set a strong random secret when NODE_ENV=production"
      );
    }
    return value;
  }
  return value || DEV_FALLBACK_SECRET;
}

const secret = new TextEncoder().encode(resolveJwtSecret(process.env));

export interface JWTPayload {
  userId: string;
  githubLogin?: string;
  /** Issued-at (seconds). Present on verified tokens; set by signToken itself. */
  iat?: number;
}

/** Lifetime of a guest session token (the cookie slides; see issueGuestSession). */
export const GUEST_TOKEN_TTL = "30d";

/** Purpose claim carried by connect-GitHub tokens (never by session tokens). */
const CONNECT_GITHUB_PURPOSE = "connect-github";
const CONNECT_TOKEN_TTL = "10m";

export async function signToken(
  payload: JWTPayload,
  opts: { expiresIn?: string } = {}
): Promise<string> {
  return new SignJWT(payload as unknown as Record<string, unknown>)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(opts.expiresIn ?? "7d")
    .sign(secret);
}

/** Verify a session token. Tokens issued for any other purpose are rejected. */
export async function verifyToken(token: string): Promise<JWTPayload | null> {
  try {
    const { payload } = await jwtVerify(token, secret, { algorithms: ["HS256"] });
    if (payload.purpose !== undefined) return null;
    if (typeof payload.userId !== "string" || !payload.userId) return null;
    return payload as unknown as JWTPayload;
  } catch {
    return null;
  }
}

/**
 * Short-lived token proving that `userId` started a connect-GitHub flow with
 * the given OAuth `state`. Stored in a cookie between /connect-github and the
 * OAuth callback.
 */
export async function signConnectToken(userId: string, state: string): Promise<string> {
  return new SignJWT({ userId, state, purpose: CONNECT_GITHUB_PURPOSE })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(CONNECT_TOKEN_TTL)
    .sign(secret);
}

export async function verifyConnectToken(
  token: string
): Promise<{ userId: string; state: string } | null> {
  try {
    const { payload } = await jwtVerify(token, secret, { algorithms: ["HS256"] });
    if (payload.purpose !== CONNECT_GITHUB_PURPOSE) return null;
    if (typeof payload.userId !== "string" || !payload.userId) return null;
    if (typeof payload.state !== "string" || !payload.state) return null;
    return { userId: payload.userId, state: payload.state };
  } catch {
    return null;
  }
}
