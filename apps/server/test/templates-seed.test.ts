import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { and, eq } from "drizzle-orm";
import app from "../src/app.js";
import { db, schema } from "../src/db/index.js";
import {
  findTemplate,
  handOverTemplates,
  isValidTemplateSlug,
  listTemplates,
  resolveTemplateOwnerId,
  seedTemplates,
} from "../src/lib/templates.js";
import { readProjectFile, readProjectFileBinary, writeProjectFile } from "../src/lib/storage.js";
import { createProject, createUser } from "./helpers.js";

// Seeding schedules a thumbnail render per new template; these tests never run
// the compiler (test/thumbnails.test.ts covers rendering).
vi.mock("../src/lib/thumbnails.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/thumbnails.js")>()),
  scheduleThumbnail: vi.fn(),
}));

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures/templates");

let tmp: string;
let warn: ReturnType<typeof vi.spyOn>;

/** A writable copy of the fixtures, so a test can change a template on disk. */
function fixtureCopy(): string {
  const dir = join(tmp, "templates");
  cpSync(FIXTURES, dir, { recursive: true });
  return dir;
}

async function templateRow(slug: string) {
  return db.query.projects.findFirst({ where: eq(schema.projects.templateSlug, slug) });
}

async function systemUser() {
  return db.query.users.findFirst({
    where: and(eq(schema.users.authProvider, "system"), eq(schema.users.authProviderId, "templates")),
  });
}

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "templates-seed-"));
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await db.delete(schema.projectFiles);
  await db.delete(schema.projects);
  await db.delete(schema.users);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  warn.mockRestore();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("isValidTemplateSlug", () => {
  it("accepts lowercase kebab-case slugs up to 64 characters", () => {
    for (const s of ["gst-tax-invoice", "nda", "a1-b2", "x".repeat(64)]) {
      expect(isValidTemplateSlug(s)).toBe(true);
    }
  });

  it("rejects other shapes and category names", () => {
    for (const s of ["", "Bad_Slug", "-a", "a-", "a--b", "a b", "../x", "x".repeat(65), "accounting", "legal", "internal"]) {
      expect(isValidTemplateSlug(s)).toBe(false);
    }
  });
});

describe("seedTemplates", () => {
  it("seeds each valid directory once and is idempotent", async () => {
    const first = await seedTemplates(FIXTURES);
    expect(first.created.sort()).toEqual(["alpha-doc", "beta-doc"]);
    expect(first.skipped).toEqual([]);

    const alpha = await templateRow("alpha-doc");
    expect(alpha).toMatchObject({
      name: "Alpha document",
      isTemplate: true,
      templateCategory: "accounting",
      templateDescription: "Fixture with a lib file and an image.",
      templateOrder: 2,
      templateUpdated: "2026-12",
      mainFile: "main.typ",
      copiedFromTemplate: null,
    });
    expect(readProjectFile(alpha!.id, "lib.typ")).toBe('#let greet = "hi"\n');
    // The manifest is metadata, not a project file.
    expect(readProjectFile(alpha!.id, "template.json")).toBeNull();

    const files = await db.query.projectFiles.findMany({
      where: eq(schema.projectFiles.projectId, alpha!.id),
    });
    expect(files.map((f) => [f.path, f.isDirectory]).sort()).toEqual([
      ["images", true],
      ["images/logo.png", false],
      ["lib.typ", false],
      ["main.typ", false],
    ]);
    const png = files.find((f) => f.path === "images/logo.png")!;
    expect(png.sizeBytes).toBe(readFileSync(join(FIXTURES, "alpha-doc/images/logo.png")).length);

    const beta = await templateRow("beta-doc");
    expect(beta?.mainFile).toBe("doc.typ");

    const second = await seedTemplates(FIXTURES);
    expect(second.created).toEqual([]);
    expect(second.skipped.sort()).toEqual(["alpha-doc", "beta-doc"]);
    const all = await db.query.projects.findMany();
    expect(all).toHaveLength(2);
  });

  it("does not overwrite a template edited after seeding", async () => {
    const dir = fixtureCopy();
    await seedTemplates(dir);
    const alpha = await templateRow("alpha-doc");

    // The owner edits the template in the app; the repo copy changes too.
    writeProjectFile(alpha!.id, "main.typ", "= Edited in the app\n");
    writeFileSync(join(dir, "alpha-doc/main.typ"), "= Changed in the repo\n");
    writeFileSync(
      join(dir, "alpha-doc/template.json"),
      JSON.stringify({ name: "Renamed", category: "legal", description: "New.", order: 7, updated: "2027-01" }),
    );

    const result = await seedTemplates(dir);
    expect(result.skipped).toContain("alpha-doc");
    expect(readProjectFile(alpha!.id, "main.typ")).toBe("= Edited in the app\n");
    expect(await templateRow("alpha-doc")).toEqual(alpha);
  });

  it("never modifies a project whose slug exists, even when it is hidden", async () => {
    const owner = await createUser("Owner");
    const hidden = await createProject(owner, { "main.typ": "= Mine" }, {
      isTemplate: false,
      templateSlug: "alpha-doc",
    });
    const result = await seedTemplates(FIXTURES);
    expect(result.skipped).toContain("alpha-doc");
    const row = await templateRow("alpha-doc");
    expect(row?.id).toBe(hidden);
    expect(row?.isTemplate).toBe(false);
    expect(readProjectFile(hidden, "main.typ")).toBe("= Mine");
  });

  it("skips _shared, dotfiles and invalid slugs (e.g. 'legal', 'Bad_Slug'), reporting them", async () => {
    const result = await seedTemplates(FIXTURES);
    expect(result.invalid).toEqual(expect.arrayContaining(["legal", "Bad_Slug"]));
    const reported = [...result.created, ...result.skipped, ...result.invalid];
    for (const ignored of ["_shared", ".hidden", "README.md"]) {
      expect(reported).not.toContain(ignored);
    }
    const slugs = (await db.query.projects.findMany()).map((p) => p.templateSlug).sort();
    expect(slugs).toEqual(["alpha-doc", "beta-doc"]);
    expect(warn).toHaveBeenCalled();
  });

  it("reports an invalid manifest without throwing", async () => {
    const result = await seedTemplates(FIXTURES);
    // Unknown category, malformed JSON, and a mainFile that does not exist.
    expect(result.invalid).toEqual(expect.arrayContaining(["broken-manifest", "bad-json", "no-main"]));
    expect(result.invalid.sort()).toEqual(["Bad_Slug", "bad-json", "broken-manifest", "legal", "no-main"]);
    for (const slug of ["broken-manifest", "bad-json", "no-main"]) {
      expect(await templateRow(slug)).toBeUndefined();
    }
  });

  it("a directory without template.json is invalid", async () => {
    const dir = join(tmp, "templates");
    mkdirSync(join(dir, "no-manifest"), { recursive: true });
    writeFileSync(join(dir, "no-manifest/main.typ"), "= x\n");
    const result = await seedTemplates(dir);
    expect(result).toEqual({ created: [], skipped: [], invalid: ["no-manifest"] });
  });

  it("logs and reports a missing directory without throwing", async () => {
    const missing = join(tmp, "does-not-exist");
    const result = await seedTemplates(missing);
    expect(result).toEqual({ created: [], skipped: [], invalid: [missing] });
    expect(warn).toHaveBeenCalled();
  });

  it("uses TEMPLATES_DIR when no directory is given", async () => {
    vi.stubEnv("TEMPLATES_DIR", FIXTURES);
    const result = await seedTemplates();
    expect(result.created.sort()).toEqual(["alpha-doc", "beta-doc"]);
  });

  it("copies binary files byte-exact", async () => {
    await seedTemplates(FIXTURES);
    const alpha = await templateRow("alpha-doc");
    const original = readFileSync(join(FIXTURES, "alpha-doc/images/logo.png"));
    const copied = readProjectFileBinary(alpha!.id, "images/logo.png");
    expect(copied).not.toBeNull();
    expect(Buffer.compare(copied!, original)).toBe(0);
  });
});

describe("template ownership", () => {
  it("uses the system user until the configured owner exists, then handOverTemplates moves them", async () => {
    vi.stubEnv("TEMPLATE_OWNER_GITHUB_LOGIN", "template-owner");

    await seedTemplates(FIXTURES);
    const sys = await systemUser();
    expect(sys).toMatchObject({ displayName: "Templates" });
    expect(await resolveTemplateOwnerId()).toBe(sys!.id);
    for (const slug of ["alpha-doc", "beta-doc"]) {
      expect((await templateRow(slug))?.ownerId).toBe(sys!.id);
    }

    const owner = await createUser("Owner", { authProvider: "github", githubLogin: "template-owner" });
    expect(await resolveTemplateOwnerId()).toBe(owner);

    expect(await handOverTemplates(owner)).toBe(2);
    for (const slug of ["alpha-doc", "beta-doc"]) {
      expect((await templateRow(slug))?.ownerId).toBe(owner);
    }
    // Nothing left to move; the system user is reused, never duplicated.
    expect(await handOverTemplates(owner)).toBe(0);
    const systemUsers = await db.query.users.findMany({ where: eq(schema.users.authProvider, "system") });
    expect(systemUsers).toHaveLength(1);
  });

  it("matches the configured owner's GitHub login in any case", async () => {
    vi.stubEnv("TEMPLATE_OWNER_GITHUB_LOGIN", "Template-OWNER");
    const owner = await createUser("Owner", { authProvider: "github", githubLogin: "template-owner" });
    expect(await resolveTemplateOwnerId()).toBe(owner);
  });

  it("handOverTemplates leaves other users' projects alone", async () => {
    await seedTemplates(FIXTURES);
    const other = await createUser("Other");
    const theirs = await createProject(other);
    const owner = await createUser("Owner");
    expect(await handOverTemplates(owner)).toBe(2);
    const row = await db.query.projects.findFirst({ where: eq(schema.projects.id, theirs) });
    expect(row?.ownerId).toBe(other);
  });

  it.each([
    ["the same case", "template-owner"],
    ["a different case", "TEMPLATE-Owner"],
  ])("the GitHub callback hands templates over when the configured owner signs in (%s)", async (_, configured) => {
    vi.stubEnv("TEMPLATE_OWNER_GITHUB_LOGIN", configured);
    await seedTemplates(FIXTURES);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith("https://github.com/login/oauth/access_token")) {
          return Response.json({ access_token: "gho_fake_token" });
        }
        if (url.startsWith("https://api.github.com/user")) {
          return Response.json({
            id: 4242,
            login: "template-owner",
            name: null,
            avatar_url: "https://example.invalid/a.png",
            email: null,
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const res = await app.request("/api/auth/github/callback?code=abc&state=st", {
      headers: { Cookie: "oauth_state=st" },
    });
    expect(res.status).toBe(302);

    const owner = await db.query.users.findFirst({ where: eq(schema.users.githubLogin, "template-owner") });
    expect(owner).toBeDefined();
    for (const slug of ["alpha-doc", "beta-doc"]) {
      expect((await templateRow(slug))?.ownerId).toBe(owner!.id);
    }
  });
});

describe("listTemplates and findTemplate", () => {
  it("listTemplates hides templates with isTemplate = 0 and sorts by order", async () => {
    const owner = await createUser("Owner");
    const base = { templateCategory: "legal", templateDescription: "D", templateUpdated: "2026-12" };
    await createProject(owner, undefined, { ...base, name: "Third", isTemplate: true, templateSlug: "third", templateOrder: 3 });
    await createProject(owner, undefined, { ...base, name: "First", isTemplate: true, templateSlug: "first", templateOrder: 1 });
    await createProject(owner, undefined, { ...base, name: "Hidden", isTemplate: false, templateSlug: "hidden", templateOrder: 0 });
    await createProject(owner, undefined, { name: "Ordinary" });

    const list = await listTemplates();
    expect(list.map((t) => t.slug)).toEqual(["first", "third"]);
    expect(list[0]).toEqual({
      slug: "first",
      name: "First",
      category: "legal",
      description: "D",
      order: 1,
      updated: "2026-12",
      thumbnailUrl: "/api/templates/first/thumbnail.png",
    });
  });

  it("findTemplate returns the row for a visible template and null otherwise", async () => {
    const owner = await createUser("Owner");
    const visible = await createProject(owner, undefined, { isTemplate: true, templateSlug: "shown", templateCategory: "internal" });
    await createProject(owner, undefined, { isTemplate: false, templateSlug: "gone", templateCategory: "internal" });

    expect((await findTemplate("shown"))?.id).toBe(visible);
    expect(await findTemplate("gone")).toBeNull();
    expect(await findTemplate("nope")).toBeNull();
  });
});
