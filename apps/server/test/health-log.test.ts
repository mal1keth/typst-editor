import { describe, it, expect, vi, afterEach } from "vitest";

// hono's logger() captures console.log when it is created, so the spy must be
// installed before the app module is (re)imported.
async function loadApp() {
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.resetModules();
  const { default: app } = await import("../src/app.js");
  return { app, lines: () => spy.mock.calls.map((c) => c.join(" ")) };
}

describe("request logging", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not log /api/health", async () => {
    const { app, lines } = await loadApp();
    const res = await app.request("/api/health");
    expect(res.status).toBe(200);
    expect(lines().some((l) => l.includes("/api/health"))).toBe(false);
  });

  it("still logs other requests", async () => {
    const { app, lines } = await loadApp();
    await app.request("/api/does-not-exist");
    expect(lines().some((l) => l.includes("/api/does-not-exist"))).toBe(true);
  });
});
