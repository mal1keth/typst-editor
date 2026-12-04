import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import app from "../src/app.js";
import { db, schema } from "../src/db/index.js";
import { resolveProjectPath } from "../src/lib/storage.js";
import { seedTemplates } from "../src/lib/templates.js";
import {
  _resetThumbnailsForTests,
  _thumbnailsIdleForTests,
  MAX_THUMBNAIL_BYTES,
  notifyProjectChanged,
  registerTemplateProject,
  renderThumbnail,
  scheduleThumbnail,
  startThumbnails,
  thumbnailFile,
} from "../src/lib/thumbnails.js";
import { authCookie, createProject, createUser } from "./helpers.js";

// execFile still runs for real; the spy only lets tests read its options.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures/templates");

/**
 * A stand-in for the Typst CLI: appends `{cwd, args, env}` as one JSON line to
 * $FAKE_TYPST_LOG (env: the package directories it was given, what those
 * held, and its proxy variables), then either fails like a compile error (when $FAKE_TYPST_FAIL is
 * set) or writes to its last argument: a few bytes, or $FAKE_TYPST_BIG bytes.
 */
const FAKE_TYPST = `#!/usr/bin/env node
const fs = require("fs");
const dirState = (dir) => (dir && fs.existsSync(dir) ? fs.readdirSync(dir) : null);
const env = {
  packagePath: process.env.TYPST_PACKAGE_PATH ?? null,
  packageCachePath: process.env.TYPST_PACKAGE_CACHE_PATH ?? null,
  packagePathEntries: dirState(process.env.TYPST_PACKAGE_PATH),
  proxy: Object.fromEntries(
    ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "all_proxy", "no_proxy"]
      .map((name) => [name, process.env[name] ?? null]),
  ),
};
fs.appendFileSync(process.env.FAKE_TYPST_LOG, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2), env }) + "\\n");
if (process.env.FAKE_TYPST_FAIL) {
  process.stderr.write("error: unknown variable: oops\\n  ┌─ main.typ:1:2\\n" + "x".repeat(5000) + "\\n");
  process.exit(1);
}
const out = process.argv[process.argv.length - 1];
if (process.env.FAKE_TYPST_BIG) fs.writeFileSync(out, Buffer.alloc(Number(process.env.FAKE_TYPST_BIG)));
else fs.writeFileSync(out, "fake png");
`;

let tmp: string;
let logFile: string;
let fakeBin: string;
let owner: string;
let warn: ReturnType<typeof vi.spyOn>;
let n = 0;

interface Call {
  cwd: string;
  args: string[];
  env: {
    packagePath: string | null;
    packageCachePath: string | null;
    packagePathEntries: string[] | null;
    proxy: Record<string, string | null>;
  };
}

function calls(): Call[] {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf-8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Call);
}

async function makeTemplate(
  opts: { isTemplate?: boolean; files?: Record<string, string> } = {},
): Promise<{ id: string; slug: string }> {
  const slug = `thumb-${++n}`;
  const id = await createProject(owner, opts.files ?? { "main.typ": "= Hello" }, {
    name: `Thumb ${n}`,
    isTemplate: opts.isTemplate ?? true,
    templateSlug: slug,
    templateCategory: "legal",
    templateDescription: "",
    templateOrder: n,
    templateUpdated: "2026-12",
  });
  return { id, slug };
}

/** The thumbnails directory's entries, apart from the empty Typst package directory. */
function thumbnailsDirEntries(): string[] {
  const dir = dirname(thumbnailFile("any"));
  return existsSync(dir) ? readdirSync(dir).filter((e) => e !== ".typst-packages").sort() : [];
}

beforeAll(async () => {
  owner = await createUser("Template owner");
});

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "thumbnails-"));
  logFile = join(tmp, "calls.log");
  fakeBin = join(tmp, "typst");
  writeFileSync(fakeBin, FAKE_TYPST);
  chmodSync(fakeBin, 0o755);
  vi.stubEnv("TYPST_BIN", fakeBin);
  vi.stubEnv("TYPST_FONT_DIR", join(tmp, "fonts"));
  vi.stubEnv("FAKE_TYPST_LOG", logFile);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  rmSync(dirname(thumbnailFile("any")), { recursive: true, force: true });
  await db.delete(schema.projectFiles);
  await db.delete(schema.projects);
});

afterEach(() => {
  _resetThumbnailsForTests();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  warn.mockRestore();
  rmSync(tmp, { recursive: true, force: true });
});

describe("thumbnailFile", () => {
  it("is <DATA_DIR>/thumbnails/<slug>.png", () => {
    expect(thumbnailFile("gst-invoice")).toBe(
      resolve(process.env.DATA_DIR!, "thumbnails", "gst-invoice.png"),
    );
  });

  it("refuses an invalid slug", () => {
    for (const slug of ["../x", "a/b", "", "Bad", "legal"]) {
      expect(() => thumbnailFile(slug)).toThrow();
    }
  });
});

describe("renderThumbnail", () => {
  it("renders with the expected arguments and caches the PNG", async () => {
    const { id, slug } = await makeTemplate({ files: { "doc/main.typ": "= Hi", "lib.typ": "" } });
    await db.update(schema.projects).set({ mainFile: "doc/main.typ" });

    expect(await renderThumbnail(slug)).toBe(true);

    const [call, ...rest] = calls();
    expect(rest).toEqual([]);
    const projectDir = resolveProjectPath(id);
    expect(realpathSync(call.cwd)).toBe(realpathSync(projectDir));
    const tmpOut = call.args[call.args.length - 1];
    expect(call.args).toEqual([
      "compile",
      "--root",
      projectDir,
      "--font-path",
      join(tmp, "fonts"),
      "--ignore-system-fonts",
      "--format",
      "png",
      "--pages",
      "1",
      "--ppi",
      "50",
      "doc/main.typ",
      tmpOut,
    ]);
    // Rendered next to the final file, then renamed into place.
    expect(dirname(tmpOut)).toBe(dirname(thumbnailFile(slug)));
    expect(tmpOut).not.toBe(thumbnailFile(slug));
    expect(readFileSync(thumbnailFile(slug), "utf-8")).toBe("fake png");
    expect(thumbnailsDirEntries()).toEqual([`${slug}.png`]);
  });

  it("defaults the font directory to ../web/public/fonts/typst", async () => {
    vi.stubEnv("TYPST_FONT_DIR", undefined);
    const { slug } = await makeTemplate();
    expect(await renderThumbnail(slug)).toBe(true);
    expect(calls()[0].args[4]).toBe(resolve(process.cwd(), "../web/public/fonts/typst"));
  });

  it("returns false and leaves no file when the binary is missing", async () => {
    vi.stubEnv("TYPST_BIN", join(tmp, "no-such-typst"));
    const { slug } = await makeTemplate();

    expect(await renderThumbnail(slug)).toBe(false);
    expect(await renderThumbnail(slug)).toBe(false);

    expect(existsSync(thumbnailFile(slug))).toBe(false);
    expect(thumbnailsDirEntries()).toEqual([]);
    // Logged once per process, not once per render.
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("returns false when the compiler exits non-zero, keeping the previous PNG", async () => {
    const { slug } = await makeTemplate();
    mkdirSync(dirname(thumbnailFile(slug)), { recursive: true });
    writeFileSync(thumbnailFile(slug), "previous png");
    vi.stubEnv("FAKE_TYPST_FAIL", "1");

    expect(await renderThumbnail(slug)).toBe(false);

    expect(calls()).toHaveLength(1);
    expect(readFileSync(thumbnailFile(slug), "utf-8")).toBe("previous png");
    expect(thumbnailsDirEntries()).toEqual([`${slug}.png`]);
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0][0]);
    expect(message).toContain(slug);
    expect(message).toContain("unknown variable: oops");
    expect(message.length).toBeLessThan(600);
  });

  it("returns false without running the compiler for an unknown, hidden or invalid slug", async () => {
    const hidden = await makeTemplate({ isTemplate: false });
    expect(await renderThumbnail("no-such-template")).toBe(false);
    expect(await renderThumbnail(hidden.slug)).toBe(false);
    expect(await renderThumbnail("../etc")).toBe(false);
    expect(calls()).toEqual([]);
    expect(thumbnailsDirEntries()).toEqual([]);
  });

  it("blocks Typst package loading: both package paths point at one existing, empty directory", async () => {
    const { slug } = await makeTemplate();
    const packageDir = join(dirname(thumbnailFile(slug)), ".typst-packages");
    // Left over from an earlier render: removed before the child runs.
    mkdirSync(join(packageDir, "preview", "x", "0.1.0"), { recursive: true });
    writeFileSync(join(packageDir, "preview", "x", "0.1.0", "lib.typ"), "#let x = 1");

    expect(await renderThumbnail(slug)).toBe(true);

    const { env } = calls()[0];
    expect(env.packagePath).toBe(packageDir);
    expect(env.packageCachePath).toBe(packageDir);
    expect(env.packagePathEntries).toEqual([]);
  });

  it("denies the child network access through proxy variables", async () => {
    const { slug } = await makeTemplate();
    vi.stubEnv("NO_PROXY", "*");
    vi.stubEnv("no_proxy", "*");
    expect(await renderThumbnail(slug)).toBe(true);

    const closedPort = "http://127.0.0.1:9";
    expect(calls()[0].env.proxy).toEqual({
      HTTPS_PROXY: closedPort,
      HTTP_PROXY: closedPort,
      ALL_PROXY: closedPort,
      https_proxy: closedPort,
      http_proxy: closedPort,
      all_proxy: closedPort,
      NO_PROXY: "",
      no_proxy: "",
    });
  });

  it("runs the compiler with a 20 s timeout and SIGKILL", async () => {
    const { slug } = await makeTemplate();
    vi.mocked(execFile).mockClear();
    expect(await renderThumbnail(slug)).toBe(true);

    expect(execFile).toHaveBeenCalledTimes(1);
    const options = vi.mocked(execFile).mock.calls[0][2] as { timeout?: number; killSignal?: string };
    expect(options.timeout).toBe(20_000);
    expect(options.killSignal).toBe("SIGKILL");
  });

  const packageImports: Array<[string, Record<string, string>]> = [
    ["main.typ", { "main.typ": '#import "@preview/x:0.1.0": *\n= Hi' }],
    [
      "an included .typ in a subfolder",
      { "main.typ": '#include "parts/body.typ"', "parts/body.typ": '#import "@preview/x:0.1.0": thing' },
    ],
  ];
  for (const [where, files] of packageImports) {
    it(`a package import in ${where} fails the render without running the compiler`, async () => {
      const { slug } = await makeTemplate({ files });
      mkdirSync(dirname(thumbnailFile(slug)), { recursive: true });
      writeFileSync(thumbnailFile(slug), "previous png");
      vi.mocked(execFile).mockClear();

      expect(await renderThumbnail(slug)).toBe(false);

      expect(execFile).not.toHaveBeenCalled();
      expect(calls()).toEqual([]);
      expect(readFileSync(thumbnailFile(slug), "utf-8")).toBe("previous png");
      expect(thumbnailsDirEntries()).toEqual([`${slug}.png`]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain("template imports a Typst package");
    });
  }

  it("does not scan .typ files over 1 MB or other file types", async () => {
    const big = `// ${"x".repeat(1024 * 1024)}\n#import "@preview/x:0.1.0": *`;
    const { slug } = await makeTemplate({
      files: { "main.typ": "= Hi", "big.typ": big, "notes.txt": '#import "@preview/x:0.1.0"' },
    });
    expect(await renderThumbnail(slug)).toBe(true);
    expect(calls()).toHaveLength(1);
  });

  it("MAX_THUMBNAIL_BYTES is 2 MiB", () => {
    expect(MAX_THUMBNAIL_BYTES).toBe(2 * 1024 * 1024);
  });

  it("rejects an output over MAX_THUMBNAIL_BYTES, keeping the previous PNG", async () => {
    const { slug } = await makeTemplate();
    mkdirSync(dirname(thumbnailFile(slug)), { recursive: true });
    writeFileSync(thumbnailFile(slug), "previous png");
    vi.stubEnv("FAKE_TYPST_BIG", String(MAX_THUMBNAIL_BYTES + 1));

    expect(await renderThumbnail(slug)).toBe(false);

    expect(calls()).toHaveLength(1);
    expect(readFileSync(thumbnailFile(slug), "utf-8")).toBe("previous png");
    expect(thumbnailsDirEntries()).toEqual([`${slug}.png`]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain(slug);
  });

  it("accepts an output of exactly MAX_THUMBNAIL_BYTES", async () => {
    const { slug } = await makeTemplate();
    vi.stubEnv("FAKE_TYPST_BIG", String(MAX_THUMBNAIL_BYTES));
    expect(await renderThumbnail(slug)).toBe(true);
    expect(readFileSync(thumbnailFile(slug)).length).toBe(MAX_THUMBNAIL_BYTES);
  });
});

describe("GET /api/templates/:slug/thumbnail.png", () => {
  it("thumbnail route: 200 image/png when cached, 404 otherwise", async () => {
    const { slug } = await makeTemplate();
    const url = `/api/templates/${slug}/thumbnail.png`;

    expect((await app.request(url)).status).toBe(404);

    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    mkdirSync(dirname(thumbnailFile(slug)), { recursive: true });
    writeFileSync(thumbnailFile(slug), png);

    const res = await app.request(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(Buffer.compare(Buffer.from(await res.arrayBuffer()), png)).toBe(0);
  });

  it("is 404 for unknown, hidden and invalid slugs, even with a PNG on disk", async () => {
    const hidden = await makeTemplate({ isTemplate: false });
    mkdirSync(dirname(thumbnailFile(hidden.slug)), { recursive: true });
    writeFileSync(thumbnailFile(hidden.slug), "png");
    writeFileSync(thumbnailFile("orphan"), "png");

    for (const slug of [hidden.slug, "orphan", "legal", "Bad", "..%2Fthumbnails%2Forphan"]) {
      const res = await app.request(`/api/templates/${slug}/thumbnail.png`);
      expect(res.status).toBe(404);
    }
  });
});

describe("scheduling", () => {
  it("scheduleThumbnail coalesces repeated calls into one render", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { slug } = await makeTemplate();

    scheduleThumbnail(slug);
    vi.advanceTimersByTime(20_000);
    scheduleThumbnail(slug);
    scheduleThumbnail(slug);
    vi.advanceTimersByTime(29_999);
    await _thumbnailsIdleForTests();
    expect(calls()).toEqual([]);

    vi.advanceTimersByTime(1);
    await _thumbnailsIdleForTests();
    expect(calls()).toHaveLength(1);
    expect(existsSync(thumbnailFile(slug))).toBe(true);
  });

  it("debounces each slug separately", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const a = await makeTemplate();
    const b = await makeTemplate();

    scheduleThumbnail(a.slug, 1000);
    scheduleThumbnail(b.slug, 1000);
    vi.advanceTimersByTime(1000);
    await _thumbnailsIdleForTests();

    expect(existsSync(thumbnailFile(a.slug))).toBe(true);
    expect(existsSync(thumbnailFile(b.slug))).toBe(true);
  });

  it("notifyProjectChanged ignores non-template projects", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const template = await makeTemplate();
    const plain = await createProject(owner);
    registerTemplateProject(template.id, template.slug);

    notifyProjectChanged(plain);
    expect(vi.getTimerCount()).toBe(0);

    notifyProjectChanged(template.id);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(30_000);
    await _thumbnailsIdleForTests();
    expect(calls()).toHaveLength(1);
    expect(existsSync(thumbnailFile(template.slug))).toBe(true);
  });

  it("re-renders a template after its owner saves a file through the API", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const template = await makeTemplate();
    registerTemplateProject(template.id, template.slug);

    const res = await app.request(`/api/projects/${template.id}/files/main.typ`, {
      method: "PUT",
      headers: { Cookie: await authCookie(owner), "Content-Type": "application/json" },
      body: JSON.stringify({ content: "= Changed" }),
    });
    expect(res.status).toBe(200);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(30_000);
    await _thumbnailsIdleForTests();
    expect(calls()).toHaveLength(1);
  });
});

describe("startup", () => {
  it("seeding registers new templates and renders their thumbnails", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { created } = await seedTemplates(FIXTURES);
    expect(created.sort()).toEqual(["alpha-doc", "beta-doc"]);

    await vi.runOnlyPendingTimersAsync();
    await _thumbnailsIdleForTests();
    expect(existsSync(thumbnailFile("alpha-doc"))).toBe(true);
    expect(existsSync(thumbnailFile("beta-doc"))).toBe(true);

    // Registered: an edit schedules a re-render.
    const alpha = await db.query.projects.findFirst({
      where: (p, { eq }) => eq(p.templateSlug, "alpha-doc"),
    });
    notifyProjectChanged(alpha!.id);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("startThumbnails registers every template in the DB and renders only missing PNGs", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const cached = await makeTemplate();
    const missing = await makeTemplate();
    const hidden = await makeTemplate({ isTemplate: false });
    const plain = await createProject(owner);
    mkdirSync(dirname(thumbnailFile(cached.slug)), { recursive: true });
    writeFileSync(thumbnailFile(cached.slug), "cached");

    await startThumbnails();
    await vi.runOnlyPendingTimersAsync();
    await _thumbnailsIdleForTests();

    expect(calls()).toHaveLength(1);
    expect(existsSync(thumbnailFile(missing.slug))).toBe(true);
    expect(readFileSync(thumbnailFile(cached.slug), "utf-8")).toBe("cached");
    expect(existsSync(thumbnailFile(hidden.slug))).toBe(false);

    notifyProjectChanged(cached.id);
    notifyProjectChanged(hidden.id);
    notifyProjectChanged(plain);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("startThumbnails removes temp files left by an interrupted render", async () => {
    const dir = dirname(thumbnailFile("any"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".old-doc.abcd1234.tmp.png"), "partial");
    writeFileSync(join(dir, "kept.png"), "kept");

    await startThumbnails();

    expect(thumbnailsDirEntries()).toEqual(["kept.png"]);
  });
});
