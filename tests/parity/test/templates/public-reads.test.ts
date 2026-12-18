import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProject, createUser, openDb, projectDir, type Db } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

const GONE = { error: "This template is no longer available" };
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80]);
const MAIN = '#import "lib.typ": *\n= Invoice';

let server: TestServer;
let db: Db;
let owner: string;
let n = 0;

interface Made {
  id: string;
  slug: string;
  name: string;
  n: number;
}

function makeTemplate(
  files: Record<string, string | Buffer> = { "main.typ": MAIN, "lib.typ": "#let x = 1" },
  isTemplate = true,
): Made {
  n++;
  const slug = "tpl-" + n;
  const name = "Template " + n;
  const id = createProject(server, db, owner, files, {
    name,
    isTemplate,
    templateSlug: slug,
    templateCategory: "legal",
    templateDescription: "Description " + n,
    templateOrder: n,
    templateUpdated: "2026-12",
  });
  for (const [path, content] of Object.entries(files)) {
    db.prepare(
      "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) VALUES (?, ?, ?, 0, ?)",
    ).run(randomUUID(), id, path, Buffer.byteLength(content));
  }
  return { id, slug, name, n };
}

function summary(t: Made): Record<string, unknown> {
  return {
    slug: t.slug,
    name: t.name,
    category: "legal",
    description: "Description " + t.n,
    order: t.n,
    updated: "2026-12",
    thumbnailUrl: "/api/templates/" + t.slug + "/thumbnail.png",
  };
}

interface FileEntry {
  path: string;
  isDirectory: boolean;
  sizeBytes: number;
}

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
  owner = createUser(db, "Template owner");
}, 120_000);

afterAll(async () => {
  db.close();
  await stopAll();
});

describe("public template reads", () => {
  it("lists templates without a cookie", async () => {
    const visible = makeTemplate();
    const hidden = makeTemplate(undefined, false);
    const res = await request(server, "GET", "/api/templates");
    expect(res.status).toBe(200);
    const body = res.json<{ templates: Array<{ slug: string }> }>();
    expect(Object.keys(body)).toEqual(["templates"]);
    const slugs = body.templates.map((t) => t.slug);
    expect(slugs).toContain(visible.slug);
    expect(slugs).not.toContain(hidden.slug);
    expect(body.templates.find((t) => t.slug === visible.slug)).toEqual(summary(visible));
  });

  it("serves a template's files without a cookie, and 404s a non-template project's slug or a hidden template", async () => {
    const t = makeTemplate();
    const logo = join(projectDir(server, t.id), "images/logo.png");
    mkdirSync(dirname(logo), { recursive: true });
    writeFileSync(logo, PNG_BYTES);
    db.prepare(
      "UPDATE projects SET github_repo_full_name='owner/private-repo', github_branch='draft', github_last_sync_sha='abc123' WHERE id=?",
    ).run(t.id);
    const base = "/api/templates/" + t.slug;

    // (a)
    const a = await request(server, "GET", base + "/project");
    expect(a.status).toBe(200);
    const ab = a.json<Record<string, unknown> & { files: FileEntry[] }>();
    expect(Object.keys(ab).sort()).toEqual([
      "copiedFromTemplate",
      "createdAt",
      "files",
      "githubBranch",
      "githubLastSyncSha",
      "githubRepoFullName",
      "id",
      "isTemplate",
      "mainFile",
      "name",
      "ownerId",
      "permission",
      "template",
      "templateCategory",
      "templateDescription",
      "templateOrder",
      "templateSlug",
      "templateUpdated",
      "updatedAt",
    ]);
    expect(ab["id"]).toBe(t.id);
    expect(ab["name"]).toBe(t.name);
    expect(ab["mainFile"]).toBe("main.typ");
    expect(ab["permission"]).toBe("read");
    expect(ab["isTemplate"]).toBe(true);
    expect(ab["templateSlug"]).toBe(t.slug);
    expect(ab["copiedFromTemplate"]).toBeNull();
    expect(ab["ownerId"]).toBeNull();
    expect(ab["githubRepoFullName"]).toBeNull();
    expect(ab["githubBranch"]).toBeNull();
    expect(ab["githubLastSyncSha"]).toBeNull();
    expect(a.text).not.toContain(owner);
    expect(a.text).not.toContain("private-repo");
    const files = [...ab.files].sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
    expect(files).toEqual([
      { path: "images", isDirectory: true, sizeBytes: 0 },
      { path: "images/logo.png", isDirectory: false, sizeBytes: 12 },
      { path: "lib.typ", isDirectory: false, sizeBytes: 10 },
      { path: "main.typ", isDirectory: false, sizeBytes: Buffer.byteLength(MAIN) },
    ]);
    expect(ab["template"]).toEqual(summary(t));

    // (b)
    const b = await request(server, "GET", base + "/files-all");
    expect(b.status).toBe(200);
    const bf = b.json<{ files: Array<{ path: string; content: string; binary: boolean }> }>().files;
    expect(bf).toHaveLength(3);
    const byPath = new Map(bf.map((f) => [f.path, f]));
    expect(byPath.get("main.typ")).toEqual({ path: "main.typ", content: MAIN, binary: false });
    expect(byPath.get("lib.typ")).toEqual({ path: "lib.typ", content: "#let x = 1", binary: false });
    expect(byPath.get("images/logo.png")).toEqual({
      path: "images/logo.png",
      content: PNG_BYTES.toString("base64"),
      binary: true,
    });

    // (c)
    const c1 = await request(server, "GET", base + "/files/main.typ");
    expect(c1.status).toBe(200);
    expect(c1.json()).toEqual({ path: "main.typ", content: MAIN });
    const c2 = await request(server, "GET", base + "/files/images/logo.png");
    expect(c2.status).toBe(200);
    expect(c2.headers["content-type"]).toMatch(/^application\/octet-stream/);
    expect(c2.body.equals(PNG_BYTES)).toBe(true);
    const c3 = await request(server, "GET", base + "/files/missing.typ");
    expect(c3.status).toBe(404);
    expect(c3.json()).toEqual({ error: "File not found" });
    const c4 = await request(server, "GET", base + "/files/..%2F..%2Fdb.sqlite");
    expect(c4.status).toBe(400);
    expect(c4.json()).toEqual({ error: "Invalid path" });
    for (const bad of ["bad%E0%A4%A.typ", "%zz.typ", "50%.typ"]) {
      const r = await request(server, "GET", base + "/files/" + bad);
      expect(r.status).toBe(400);
      expect(r.json()).toEqual({ error: "Invalid path" });
    }

    // (d)
    const plain = createProject(server, db, owner, { "main.typ": "secret" });
    const h = makeTemplate(undefined, false);
    for (const slug of [plain, h.slug, "no-such-template", "legal"]) {
      for (const sub of ["project", "files-all", "files/main.typ"]) {
        const r = await request(server, "GET", `/api/templates/${slug}/${sub}`);
        expect(r.status).toBe(404);
        expect(r.json()).toEqual(GONE);
      }
    }
  });
});

describe("listTemplates and findTemplate", () => {
  it("listTemplates hides templates with isTemplate = 0 and sorts by order, then slug", async () => {
    const base = { templateCategory: "legal", templateDescription: "D", templateUpdated: "2026-12" };
    const mk = (name: string, slug: string, order: number, isTemplate = true): string =>
      createProject(server, db, owner, undefined, {
        ...base,
        name,
        templateSlug: slug,
        templateOrder: order,
        isTemplate,
      });
    mk("Third", "list-third", 3);
    mk("First", "list-first", 1);
    mk("Hidden", "list-hidden", 0, false);
    mk("Tie B", "list-tie-b", 2);
    mk("Tie A", "list-tie-a", 2);
    createProject(server, db, owner, undefined, { name: "Ordinary" });
    const res = await request(server, "GET", "/api/templates");
    expect(res.status).toBe(200);
    const list = res
      .json<{ templates: Array<{ slug: string }> }>()
      .templates.filter((t) => t.slug.startsWith("list-"));
    expect(list.map((t) => t.slug)).toEqual(["list-first", "list-tie-a", "list-tie-b", "list-third"]);
    expect(list[0]).toEqual({
      slug: "list-first",
      name: "First",
      category: "legal",
      description: "D",
      order: 1,
      updated: "2026-12",
      thumbnailUrl: "/api/templates/list-first/thumbnail.png",
    });
  });

  it("findTemplate returns the row for a visible template and null otherwise", async () => {
    const visible = createProject(server, db, owner, undefined, {
      isTemplate: true,
      templateSlug: "shown",
      templateCategory: "internal",
    });
    createProject(server, db, owner, undefined, {
      isTemplate: false,
      templateSlug: "gone",
      templateCategory: "internal",
    });
    const ok = await request(server, "GET", "/api/templates/shown/project");
    expect(ok.status).toBe(200);
    expect(ok.json<{ id: string }>().id).toBe(visible);
    for (const slug of ["gone", "nope"]) {
      const r = await request(server, "GET", `/api/templates/${slug}/project`);
      expect(r.status).toBe(404);
      expect(r.json()).toEqual(GONE);
    }
  });
});

describe("isValidTemplateSlug", () => {
  it("accepts lowercase kebab-case slugs up to 64 characters", async () => {
    for (const s of ["gst-tax-invoice", "nda", "a1-b2", "x".repeat(64)]) {
      createProject(server, db, owner, { "main.typ": "= x" }, {
        name: s,
        isTemplate: true,
        templateSlug: s,
        templateCategory: "legal",
      });
      const r = await request(server, "GET", "/api/templates/" + s + "/project");
      expect(r.status).toBe(200);
      expect(r.json<{ template: { slug: string } }>().template.slug).toBe(s);
    }
  });

  it("rejects other shapes and category names", async () => {
    for (const s of ["Bad_Slug", "-a", "a-", "a--b", "a b", "x".repeat(65), "accounting", "legal", "internal", "personal"]) {
      createProject(server, db, owner, { "main.typ": "= x" }, {
        name: s,
        isTemplate: true,
        templateSlug: s,
        templateCategory: "legal",
      });
      for (const sub of ["project", "files/main.typ"]) {
        const r = await request(server, "GET", "/api/templates/" + encodeURIComponent(s) + "/" + sub);
        expect(r.status).toBe(404);
        expect(r.json()).toEqual(GONE);
      }
    }
  });
});
