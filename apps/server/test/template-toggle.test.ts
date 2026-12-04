import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import app from "../src/app.js";
import { db, schema } from "../src/db/index.js";
import * as thumbnails from "../src/lib/thumbnails.js";
import { addCollaborator, authCookie, createProject, createUser } from "./helpers.js";

// Record thumbnail registry calls instead of rendering with the Typst CLI.
vi.mock("../src/lib/thumbnails.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/thumbnails.js")>()),
  registerTemplateProject: vi.fn(),
  unregisterTemplateProject: vi.fn(),
  scheduleThumbnail: vi.fn(),
  notifyProjectChanged: vi.fn(),
}));

const GONE = { error: "This template is no longer available" };
const NOT_A_TEMPLATE = { error: "Not a template" };

let owner: string;
let n = 0;

async function makeTemplate(isTemplate = true): Promise<{ id: string; slug: string }> {
  const slug = `toggle-${++n}`;
  const id = await createProject(
    owner,
    { "main.typ": "= Hello", "alt.typ": "= Alt" },
    {
      name: `Toggle ${n}`,
      isTemplate,
      templateSlug: slug,
      templateCategory: "legal",
      templateDescription: `Description ${n}`,
      templateOrder: n,
      templateUpdated: "2026-12",
    },
  );
  return { id, slug };
}

async function patch(projectId: string, userId: string, body: unknown) {
  return app.request(`/api/projects/${projectId}`, {
    method: "PATCH",
    headers: { Cookie: await authCookie(userId), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function listedSlugs(): Promise<string[]> {
  const res = await app.request("/api/templates");
  const { templates } = (await res.json()) as { templates: { slug: string }[] };
  return templates.map((t) => t.slug);
}

async function row(id: string) {
  return db.query.projects.findFirst({ where: eq(schema.projects.id, id) });
}

async function copyAs(slug: string, userId: string) {
  return app.request(`/api/templates/${slug}/copy`, {
    method: "POST",
    headers: { Cookie: await authCookie(userId), "X-Real-IP": "10.9.0.1" },
  });
}

beforeAll(async () => {
  owner = await createUser("Template owner");
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("PATCH /api/projects/:projectId isTemplate", () => {
  it("lets the owner hide a template from the gallery", async () => {
    const { id, slug } = await makeTemplate();
    expect(await listedSlugs()).toContain(slug);

    const res = await patch(id, owner, { isTemplate: false });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { isTemplate: boolean }).isTemplate).toBe(false);

    expect(await listedSlugs()).not.toContain(slug);
    const page = await app.request(`/api/templates/${slug}/project`);
    expect(page.status).toBe(404);
    const copy = await copyAs(slug, await createUser("Visitor"));
    expect(copy.status).toBe(404);
    expect(await copy.json()).toEqual(GONE);

    expect(thumbnails.unregisterTemplateProject).toHaveBeenCalledWith(id);
    expect(thumbnails.registerTemplateProject).not.toHaveBeenCalled();
  });

  it("lets the owner show a hidden template again and schedules its thumbnail", async () => {
    const { id, slug } = await makeTemplate(false);
    expect(await listedSlugs()).not.toContain(slug);

    const res = await patch(id, owner, { isTemplate: true });
    expect(res.status).toBe(200);

    expect(await listedSlugs()).toContain(slug);
    expect((await copyAs(slug, await createUser("Visitor"))).status).toBe(201);
    expect(thumbnails.registerTemplateProject).toHaveBeenCalledWith(id, slug);
    expect(thumbnails.scheduleThumbnail).toHaveBeenCalledWith(slug, 0);
    expect(thumbnails.unregisterTemplateProject).not.toHaveBeenCalled();
  });

  it("refuses anyone but the owner, even an admin collaborator", async () => {
    const { id, slug } = await makeTemplate();
    const admin = await createUser("Admin");
    await addCollaborator(id, admin, "admin");
    const stranger = await createUser("Stranger");

    for (const userId of [admin, stranger]) {
      const res = await patch(id, userId, { isTemplate: false });
      expect(res.status).toBe(403);
    }

    expect((await row(id))!.isTemplate).toBe(true);
    expect(await listedSlugs()).toContain(slug);
    expect(thumbnails.unregisterTemplateProject).not.toHaveBeenCalled();
  });

  it("refuses a project that is not a template", async () => {
    const plain = await createProject(owner);

    for (const isTemplate of [true, false]) {
      const res = await patch(plain, owner, { isTemplate });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(NOT_A_TEMPLATE);
    }

    expect((await row(plain))!.isTemplate).toBe(false);
    expect(thumbnails.registerTemplateProject).not.toHaveBeenCalled();
    expect(thumbnails.unregisterTemplateProject).not.toHaveBeenCalled();
  });

  it("rejects a non-boolean isTemplate without changing anything", async () => {
    const { id, slug } = await makeTemplate();

    for (const isTemplate of ["false", 0, null]) {
      const res = await patch(id, owner, { name: "Renamed", isTemplate });
      expect(res.status).toBe(400);
    }

    const after = await row(id);
    expect(after!.isTemplate).toBe(true);
    expect(after!.name).not.toBe("Renamed");
    expect(await listedSlugs()).toContain(slug);
    expect(thumbnails.unregisterTemplateProject).not.toHaveBeenCalled();
  });

  it("leaves the registry alone when isTemplate is not sent", async () => {
    const { id } = await makeTemplate();

    const res = await patch(id, owner, { name: "Renamed" });
    expect(res.status).toBe(200);
    expect((await row(id))!.name).toBe("Renamed");
    expect(thumbnails.registerTemplateProject).not.toHaveBeenCalled();
    expect(thumbnails.unregisterTemplateProject).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/projects/:projectId mainFile", () => {
  it("refreshes the thumbnail when a template's main file changes", async () => {
    const { id } = await makeTemplate();

    const res = await patch(id, owner, { mainFile: "alt.typ" });
    expect(res.status).toBe(200);
    expect((await row(id))!.mainFile).toBe("alt.typ");
    expect(thumbnails.notifyProjectChanged).toHaveBeenCalledWith(id);
  });

  it("does not notify when only the name changes", async () => {
    const { id } = await makeTemplate();

    await patch(id, owner, { name: "Renamed again" });
    expect(thumbnails.notifyProjectChanged).not.toHaveBeenCalled();
  });
});

describe("GET /api/projects copiedFromTemplateName", () => {
  type Listed = { id: string; copiedFromTemplate: string | null; copiedFromTemplateName: string | null };

  async function listAs(userId: string): Promise<Listed[]> {
    const res = await app.request("/api/projects", { headers: { Cookie: await authCookie(userId) } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { owned: Listed[]; collaborated: Listed[] };
    return [...body.owned, ...body.collaborated];
  }

  it("names the template of a copy, also after the template is hidden", async () => {
    const { id, slug } = await makeTemplate();
    const visitor = await createUser("Visitor");
    const copy = await copyAs(slug, visitor);
    expect(copy.status).toBe(201);
    const { projectId } = (await copy.json()) as { projectId: string };

    expect((await patch(id, owner, { isTemplate: false })).status).toBe(200);

    const listed = (await listAs(visitor)).find((p) => p.id === projectId)!;
    expect(listed.copiedFromTemplate).toBe(slug);
    expect(listed.copiedFromTemplateName).toBe((await row(id))!.name);
  });

  it("is null for a project not copied from a template", async () => {
    const user = await createUser("Plain");
    const plain = await createProject(user);
    const listed = (await listAs(user)).find((p) => p.id === plain)!;
    expect(listed.copiedFromTemplate).toBeNull();
    expect(listed.copiedFromTemplateName).toBeNull();
  });

  it("is null once the template's row is gone", async () => {
    const { id, slug } = await makeTemplate();
    const visitor = await createUser("Visitor");
    const { projectId } = (await (await copyAs(slug, visitor)).json()) as { projectId: string };
    await db.delete(schema.projects).where(eq(schema.projects.id, id));

    const listed = (await listAs(visitor)).find((p) => p.id === projectId)!;
    expect(listed.copiedFromTemplate).toBe(slug);
    expect(listed.copiedFromTemplateName).toBeNull();
  });
});
