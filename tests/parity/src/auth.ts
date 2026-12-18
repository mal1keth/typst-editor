import { SignJWT } from "jose";

export const TEST_JWT_SECRET = "parity-test-secret-7f3c9a1e5b2d4c6a8e0f1a2b3c4d5e6f";

export async function tokenFor(
  userId: string,
  opts: { expiresIn?: string | number; extra?: Record<string, unknown>; secret?: string } = {},
): Promise<string> {
  return new SignJWT({ userId, ...opts.extra })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(opts.expiresIn ?? "7d")
    .sign(new TextEncoder().encode(opts.secret ?? TEST_JWT_SECRET));
}

export async function authCookie(userId: string): Promise<string> {
  return `token=${await tokenFor(userId)}`;
}
