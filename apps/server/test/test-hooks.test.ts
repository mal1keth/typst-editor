import { describe, it, expect, afterEach, beforeAll, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import app from "../src/app.js";
import { db, schema } from "../src/db/index.js";
import { envInt, envUrl } from "../src/lib/env.js";
import {
  _resetThumbnailsForTests,
  _thumbnailsIdleForTests,
  scheduleThumbnail,
  thumbnailFile,
} from "../src/lib/thumbnails.js";
import { createProject, createUser } from "./helpers.js";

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

describe("THUMBNAIL_DEBOUNCE_MS", () => {
  let tmp = "";
  let owner = "";
  let slugN = 0;

  beforeAll(async () => {
    owner = await createUser("Debounce owner");
  });

  afterEach(() => {
    _resetThumbnailsForTests();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    tmp = "";
  });

  /** A template project plus a fake Typst binary; returns the slug and the render marker file. */
  async function setup(): Promise<{ slug: string; marker: string }> {
    tmp = mkdtempSync(join(tmpdir(), "debounce-"));
    const marker = join(tmp, "rendered");
    const bin = join(tmp, "typst");
    writeFileSync(
      bin,
      `#!/usr/bin/env node\nconst fs = require("fs");\nfs.writeFileSync(${JSON.stringify(marker)}, "x");\nfs.writeFileSync(process.argv[process.argv.length - 1], "fake png");\n`,
    );
    chmodSync(bin, 0o755);
    vi.stubEnv("TYPST_BIN", bin);
    vi.stubEnv("TYPST_FONT_DIR", join(tmp, "fonts"));
    await db.delete(schema.projectFiles);
    await db.delete(schema.projects);
    const slug = `debounce-${++slugN}`;
    await createProject(owner, { "main.typ": "= Hello" }, {
      name: "Debounce",
      isTemplate: true,
      templateSlug: slug,
      templateCategory: "legal",
      templateDescription: "",
      templateOrder: 1,
      templateUpdated: "2026-12",
    });
    return { slug, marker };
  }

  it("uses the env value as the default delay", async () => {
    const { slug, marker } = await setup();
    vi.stubEnv("THUMBNAIL_DEBOUNCE_MS", "250");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    scheduleThumbnail(slug);
    vi.advanceTimersByTime(249);
    await _thumbnailsIdleForTests();
    expect(existsSync(marker)).toBe(false);
    vi.advanceTimersByTime(1);
    await _thumbnailsIdleForTests();
    expect(existsSync(marker)).toBe(true);
    expect(existsSync(thumbnailFile(slug))).toBe(true);
  });

  it("defaults to 30 000 ms when unset", async () => {
    const { slug, marker } = await setup();
    vi.stubEnv("THUMBNAIL_DEBOUNCE_MS", undefined);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    scheduleThumbnail(slug);
    vi.advanceTimersByTime(29_999);
    await _thumbnailsIdleForTests();
    expect(existsSync(marker)).toBe(false);
    vi.advanceTimersByTime(1);
    await _thumbnailsIdleForTests();
    expect(existsSync(marker)).toBe(true);
  });
});
