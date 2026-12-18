import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { addCollaborator, createProject, createUser, openDb, projectDir, type Db } from "../../src/db.js";
import { writeFakeTypst } from "../../src/fake-typst.js";
import { request, type Res } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

const GONE = { error: "This template is no longer available" };
const NOT_A_TEMPLATE = { error: "Not a template" };
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

interface Call {
  pid: number;
  cwd: string;
  args: string[];
  env: Record<string, string | null>;
  packagePathEntries: string[] | null;
}

let T: string;
let L: string;
let server: TestServer;
let db: Db;
let owner: string;
let n = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return;
    if (Date.now() >= deadline) throw new Error("timed out: " + label);
    await sleep(100);
  }
}

function readCalls(log: string): Call[] {
  let text: string;
  try {
    text = readFileSync(log, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Call);
}

function realpathOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function callsFor(projectId: string): Call[] {
  const dir = realpathSync(projectDir(server, projectId));
  return readCalls(L).filter((c) => c.args.length >= 14 && realpathOr(c.args[2] ?? "") === dir);
}

function makeTemplate(isTemplate = true): { id: string; slug: string; name: string } {
  const slug = "toggle-" + ++n;
  const name = "Toggle " + n;
  const id = createProject(
    server,
    db,
    owner,
    { "main.typ": "= Hello", "alt.typ": "= Alt" },
    {
      name,
      isTemplate,
      templateSlug: slug,
      templateCategory: "legal",
      templateDescription: "Description " + n,
      templateOrder: n,
      templateUpdated: "2026-12",
    },
  );
  return { id, slug, name };
}

async function patch(projectId: string, userId: string, body: unknown): Promise<Res> {
  return request(server, "PATCH", "/api/projects/" + projectId, {
    cookie: await authCookie(userId),
    json: body,
  });
}

async function listedSlugs(): Promise<string[]> {
  const res = await request(server, "GET", "/api/templates");
  return res.json<{ templates: { slug: string }[] }>().templates.map((t) => t.slug);
}

async function copyAs(slug: string, userId: string): Promise<Res> {
  return request(server, "POST", "/api/templates/" + slug + "/copy", {
    cookie: await authCookie(userId),
    headers: { "x-real-ip": "10.9.0.1" },
  });
}

interface ProjectRow {
  is_template: number;
  name: string;
}

function row(id: string): ProjectRow {
  return db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as ProjectRow;
}

beforeAll(async () => {
  T = mkdtempSync(join(tmpdir(), "parity-k3-"));
  L = join(T, "calls.log");
  const pngDir = join(T, "png");
  mkdirSync(pngDir, { recursive: true });
  const png = writeFakeTypst(pngDir, { kind: "png" }, { argvLog: L });
  server = await startServer({ env: { TYPST_BIN: png } });
  db = openDb(server);
  owner = createUser(db, "Template owner");
});

afterAll(async () => {
  db.close();
  await stopAll();
  rmSync(T, { recursive: true, force: true });
});

describe("PATCH /api/projects/:projectId isTemplate", () => {
  it("lets the owner hide a template from the gallery", async () => {
    const { id, slug } = makeTemplate();
    expect(await listedSlugs()).toContain(slug);

    const res = await patch(id, owner, { isTemplate: false });
    expect(res.status).toBe(200);
    expect(res.json<{ isTemplate: boolean }>().isTemplate).toBe(false);

    expect(await listedSlugs()).not.toContain(slug);
    const page = await request(server, "GET", "/api/templates/" + slug + "/project");
    expect(page.status).toBe(404);
    expect(page.json()).toEqual(GONE);
    const copy = await copyAs(slug, createUser(db, "Visitor"));
    expect(copy.status).toBe(404);
    expect(copy.json()).toEqual(GONE);

    expect(row(id).is_template).toBe(0);
  });

  it("lets the owner show a hidden template again and schedules its thumbnail", async () => {
    const t = makeTemplate(false);
    expect(await listedSlugs()).not.toContain(t.slug);
    const before = await request(server, "GET", "/api/templates/" + t.slug + "/thumbnail.png");
    expect(before.status).toBe(404);

    const res = await patch(t.id, owner, { isTemplate: true });
    expect(res.status).toBe(200);

    expect(await listedSlugs()).toContain(t.slug);
    expect((await copyAs(t.slug, createUser(db, "Visitor"))).status).toBe(201);

    let thumb: Res | undefined;
    await waitFor(
      async () => {
        thumb = await request(server, "GET", "/api/templates/" + t.slug + "/thumbnail.png");
        return thumb.status === 200;
      },
      10000,
      "thumbnail rendered",
    );
    expect([...(thumb as Res).body.subarray(0, 8)]).toEqual(PNG_SIG);

    await sleep(500);
    expect(callsFor(t.id).length).toBe(1);
  });

  it("refuses anyone but the owner, even an admin collaborator", async () => {
    const { id, slug } = makeTemplate();
    const admin = createUser(db, "Admin");
    addCollaborator(db, id, admin, "admin");
    const stranger = createUser(db, "Stranger");

    for (const userId of [admin, stranger]) {
      const res = await patch(id, userId, { isTemplate: false });
      expect(res.status).toBe(403);
      expect(res.json()).toEqual({ error: "Owner access required" });
    }

    expect(row(id).is_template).toBe(1);
    expect(await listedSlugs()).toContain(slug);
  });

  it("refuses a project that is not a template", async () => {
    const plain = createProject(server, db, owner, { "main.typ": "= Hello" });

    for (const v of [true, false]) {
      const res = await patch(plain, owner, { isTemplate: v });
      expect(res.status).toBe(400);
      expect(res.json()).toEqual(NOT_A_TEMPLATE);
    }

    expect(row(plain).is_template).toBe(0);
    await sleep(1000);
    expect(callsFor(plain)).toEqual([]);
  });

  it("rejects a non-boolean isTemplate without changing anything", async () => {
    const { id, slug } = makeTemplate();
    const name = "Toggle " + n;

    for (const v of ["false", 0, null]) {
      const res = await patch(id, owner, { name: "Renamed", isTemplate: v });
      expect(res.status).toBe(400);
      expect(res.json()).toEqual({ error: "isTemplate must be true or false" });
    }

    const after = row(id);
    expect(after.is_template).toBe(1);
    expect(after.name).toBe(name);
    expect(await listedSlugs()).toContain(slug);
  });

  it("leaves the registry alone when isTemplate is not sent", async () => {
    const { id, slug } = makeTemplate();

    const res = await patch(id, owner, { name: "Renamed" });
    expect(res.status).toBe(200);
    expect(row(id).name).toBe("Renamed");

    await sleep(1000);
    expect(callsFor(id)).toEqual([]);
    const thumb = await request(server, "GET", "/api/templates/" + slug + "/thumbnail.png");
    expect(thumb.status).toBe(404);
  });
});

describe("GET /api/projects copiedFromTemplateName", () => {
  interface Listed {
    id: string;
    copiedFromTemplate: string | null;
    copiedFromTemplateName: string | null;
  }

  async function listAs(userId: string): Promise<Listed[]> {
    const res = await request(server, "GET", "/api/projects", { cookie: await authCookie(userId) });
    expect(res.status).toBe(200);
    const body = res.json<{ owned: Listed[]; collaborated: Listed[] }>();
    return [...body.owned, ...body.collaborated];
  }

  it("names the template of a copy, also after the template is hidden", async () => {
    const t = makeTemplate();
    const visitor = createUser(db, "Visitor");
    const copy = await copyAs(t.slug, visitor);
    expect(copy.status).toBe(201);
    const { projectId } = copy.json<{ projectId: string }>();

    expect((await patch(t.id, owner, { isTemplate: false })).status).toBe(200);

    const listed = (await listAs(visitor)).find((p) => p.id === projectId);
    expect(listed).toBeDefined();
    expect(listed?.copiedFromTemplate).toBe(t.slug);
    expect(listed?.copiedFromTemplateName).toBe(row(t.id).name);
  });

  it("is null for a project not copied from a template", async () => {
    const user = createUser(db, "Plain");
    const p = createProject(server, db, user);
    const listed = (await listAs(user)).find((e) => e.id === p);
    expect(listed).toBeDefined();
    expect(listed?.copiedFromTemplate).toBeNull();
    expect(listed?.copiedFromTemplateName).toBeNull();
  });

  it("is null once the template's row is gone", async () => {
    const t = makeTemplate();
    const visitor = createUser(db, "Visitor");
    const { projectId } = (await copyAs(t.slug, visitor)).json<{ projectId: string }>();
    db.prepare("DELETE FROM projects WHERE id = ?").run(t.id);

    const listed = (await listAs(visitor)).find((p) => p.id === projectId);
    expect(listed).toBeDefined();
    expect(listed?.copiedFromTemplate).toBe(t.slug);
    expect(listed?.copiedFromTemplateName).toBeNull();
  });
});
