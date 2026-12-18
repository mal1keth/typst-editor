import { afterAll, describe, expect, it } from "vitest";
import { TEST_JWT_SECRET, tokenFor } from "../../src/auth.js";
import { createUser, openDb } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type StartOptions } from "../../src/server.js";

afterAll(async () => {
  await stopAll();
});

const DEV_SECRET = "dev-secret-change-in-production";

async function refuses(env: Record<string, string | undefined>): Promise<void> {
  const s = await startServer({ production: true, waitForReady: false, env });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("server did not exit within 20 s")), 20000);
  });
  try {
    const exit = await Promise.race([s.exited, timeout]);
    expect(exit.signal).toBeNull();
    expect(exit.code).not.toBeNull();
    expect(exit.code).not.toBe(0);
    expect(s.output()).toMatch(/JWT_SECRET/);
  } finally {
    clearTimeout(timer);
    await s.stop();
  }
}

async function accepts(opts: StartOptions, goodSecret: string, badSecret: string): Promise<void> {
  const s = await startServer(opts);
  const db = openDb(s);
  try {
    const u = createUser(db, "U", { authProvider: "local" });
    const good = await request(s, "GET", "/api/auth/me", {
      cookie: "token=" + (await tokenFor(u, { secret: goodSecret })),
    });
    expect(good.status).toBe(200);
    expect(good.json<{ id: string }>().id).toBe(u);
    const bad = await request(s, "GET", "/api/auth/me", {
      cookie: "token=" + (await tokenFor(u, { secret: badSecret })),
    });
    expect(bad.status).toBe(401);
    expect(bad.json()).toEqual({ error: "Invalid token" });
  } finally {
    db.close();
    await s.stop();
  }
}

describe("resolveJwtSecret", () => {
  it("throws in production when JWT_SECRET is missing", async () => {
    await refuses({ JWT_SECRET: undefined });
  }, 60000);

  it("throws in production when JWT_SECRET is empty or blank", async () => {
    await refuses({ JWT_SECRET: "" });
    await refuses({ JWT_SECRET: "   " });
  }, 60000);

  for (const known of ["dev-secret-change-in-production", "change-me-in-production"]) {
    it(`throws in production when JWT_SECRET is the known default "${known}"`, async () => {
      await refuses({ JWT_SECRET: known });
    }, 60000);
  }

  it("throws in production when JWT_SECRET is a known default padded with spaces", async () => {
    await refuses({ JWT_SECRET: "  change-me-in-production  " });
  }, 60000);

  it("accepts a real secret in production", async () => {
    await accepts(
      { production: true, env: { JWT_SECRET: "a-long-random-production-secret" } },
      "a-long-random-production-secret",
      TEST_JWT_SECRET,
    );
  }, 60000);

  it("falls back to the dev secret outside production", async () => {
    await accepts({ env: { JWT_SECRET: undefined } }, DEV_SECRET, TEST_JWT_SECRET);
    await accepts({ env: { JWT_SECRET: "" } }, DEV_SECRET, TEST_JWT_SECRET);
  }, 60000);

  it("uses JWT_SECRET outside production when set", async () => {
    await accepts({ env: { JWT_SECRET: "x" } }, "x", DEV_SECRET);
  }, 60000);
});
