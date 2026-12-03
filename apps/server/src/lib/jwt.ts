import { SignJWT, jwtVerify } from "jose";

const secret = new TextEncoder().encode(
  process.env.JWT_SECRET || "dev-secret-change-in-production"
);

export interface JWTPayload {
  userId: string;
  githubLogin?: string;
}

/** Purpose claim carried by connect-GitHub tokens (never by session tokens). */
const CONNECT_GITHUB_PURPOSE = "connect-github";
const CONNECT_TOKEN_TTL = "10m";

export async function signToken(payload: JWTPayload): Promise<string> {
  return new SignJWT(payload as unknown as Record<string, unknown>)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("7d")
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
