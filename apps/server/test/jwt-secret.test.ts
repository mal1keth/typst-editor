import { describe, it, expect } from "vitest";
import { resolveJwtSecret } from "../src/lib/jwt.js";

describe("resolveJwtSecret", () => {
  const prod = (JWT_SECRET?: string) => ({ NODE_ENV: "production", JWT_SECRET });

  it("throws in production when JWT_SECRET is missing", () => {
    expect(() => resolveJwtSecret(prod())).toThrow(/JWT_SECRET/);
  });

  it("throws in production when JWT_SECRET is empty or blank", () => {
    expect(() => resolveJwtSecret(prod(""))).toThrow(/JWT_SECRET/);
    expect(() => resolveJwtSecret(prod("   "))).toThrow(/JWT_SECRET/);
  });

  for (const known of ["dev-secret-change-in-production", "change-me-in-production"]) {
    it(`throws in production when JWT_SECRET is the known default "${known}"`, () => {
      expect(() => resolveJwtSecret(prod(known))).toThrow(/JWT_SECRET/);
    });
  }

  it("accepts a real secret in production", () => {
    expect(resolveJwtSecret(prod("a-long-random-production-secret"))).toBe(
      "a-long-random-production-secret"
    );
  });

  it("falls back to the dev secret outside production", () => {
    expect(resolveJwtSecret({ NODE_ENV: "development" })).toBe(
      "dev-secret-change-in-production"
    );
    expect(resolveJwtSecret({})).toBe("dev-secret-change-in-production");
  });

  it("uses JWT_SECRET outside production when set", () => {
    expect(resolveJwtSecret({ NODE_ENV: "development", JWT_SECRET: "x" })).toBe("x");
  });
});
