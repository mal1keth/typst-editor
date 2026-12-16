import { describe, it, expect, afterEach } from "vitest";
import app from "../src/app.js";
import { envInt, envUrl } from "../src/lib/env.js";

const VARS = ["TEST_HOOK_INT", "TEST_HOOK_URL", "GITHUB_OAUTH_URL"];
const saved: Record<string, string | undefined> = {};
for (const v of VARS) saved[v] = process.env[v];

afterEach(() => {
  for (const v of VARS) {
    if (saved[v] === undefined) delete process.env[v];
    else process.env[v] = saved[v];
  }
});

describe("envInt", () => {
  it("falls back when unset", () => {
    delete process.env.TEST_HOOK_INT;
    expect(envInt("TEST_HOOK_INT", 9)).toBe(9);
  });
  it("parses valid integers", () => {
    process.env.TEST_HOOK_INT = "250";
    expect(envInt("TEST_HOOK_INT", 9)).toBe(250);
    process.env.TEST_HOOK_INT = " 7 ";
    expect(envInt("TEST_HOOK_INT", 9)).toBe(7);
  });
  it("falls back on invalid values", () => {
    for (const bad of ["-1", "1.5", "abc", ""]) {
      process.env.TEST_HOOK_INT = bad;
      expect(envInt("TEST_HOOK_INT", 9)).toBe(9);
    }
  });
});

describe("envUrl", () => {
  it("falls back when unset or empty", () => {
    delete process.env.TEST_HOOK_URL;
    expect(envUrl("TEST_HOOK_URL", "https://x.test")).toBe("https://x.test");
    process.env.TEST_HOOK_URL = "";
    expect(envUrl("TEST_HOOK_URL", "https://x.test")).toBe("https://x.test");
  });
  it("strips trailing slashes", () => {
    process.env.TEST_HOOK_URL = "http://127.0.0.1:9/";
    expect(envUrl("TEST_HOOK_URL", "https://x.test")).toBe("http://127.0.0.1:9");
  });
});

describe("GITHUB_OAUTH_URL", () => {
  it("is used for the login redirect", async () => {
    process.env.GITHUB_OAUTH_URL = "http://127.0.0.1:9";
    const res = await app.request("/api/auth/github");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toMatch(/^http:\/\/127\.0\.0\.1:9\/login\/oauth\/authorize\?/);
  });
});
