import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProject, createUser, openDb, projectDir, type Db } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";

const T = mkdtempSync(join(tmpdir(), "parity-k3-"));
const LOGO = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAE0lEQVR4nGP4z8DAwAAh/v//DwAg7gX7B6WHCAAAAABJRU5ErkJggg==",
  "base64",
);
const ALPHA_MAIN = '#import "lib.typ": *\n= Alpha\n#image("images/logo.png")\n';
const OTHER = {
  name: "Should not seed",
  category: "internal",
  description: "Valid manifest, ignored or invalid directory name.",
  order: 9,
  updated: "2026-12",
};

function put(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function writeFixtures(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const manifest = (name: string, value: unknown): void =>
    put(join(dir, name, "template.json"), JSON.stringify(value));
  const main = (name: string): void => put(join(dir, name, "main.typ"), "= x\n");

  manifest("alpha-doc", {
    name: "Alpha document",
    category: "personal",
    description: "Fixture with a lib file and an image.",
    order: 2,
    updated: "2026-12",
  });
  put(join(dir, "alpha-doc", "main.typ"), ALPHA_MAIN);
  put(join(dir, "alpha-doc", "lib.typ"), '#let greet = "hi"\n');
  put(join(dir, "alpha-doc", "images", "logo.png"), LOGO);
  put(join(dir, "alpha-doc", ".DS_Store"), "junk");
  put(join(T, "outside.typ"), "= outside\n");
  symlinkSync(join(T, "outside.typ"), join(dir, "alpha-doc", "link.typ"));

  manifest("beta-doc", {
    name: "Beta document",
    category: "legal",
    description: "Fixture with a custom main file.",
    order: 1,
    mainFile: "doc.typ",
    updated: "2026-11",
  });
  put(join(dir, "beta-doc", "doc.typ"), "= Beta\n");

  put(join(dir, "_shared", "lib.typ"), "#let shared = 1\n");
  put(join(dir, "README.md"), "not a template\n");
  for (const d of [".hidden", "legal", "Bad_Slug"]) {
    manifest(d, OTHER);
    main(d);
  }

  manifest("broken-manifest", {
    name: "Broken",
    category: "marketing",
    description: "Unknown category.",
    order: 3,
    updated: "2026-12",
  });
  main("broken-manifest");

  put(join(dir, "bad-json", "template.json"), '{ "name": "Bad JSON",\n');
  main("bad-json");

  manifest("no-main", {
    name: "No main",
    category: "internal",
    description: "Manifest names a main file that is missing.",
    order: 4,
    updated: "2026-12",
  });

  put(join(dir, "no-manifest", "main.typ"), "= x\n");

  manifest("unsafe-main", { ...OTHER, mainFile: "../escape.typ" });
  main("unsafe-main");
  manifest("bad-updated", { ...OTHER, updated: "2026/12" });
  main("bad-updated");
  manifest("bad-order", { ...OTHER, order: 1.5 });
  main("bad-order");
  return dir;
}

type Row = Record<string, unknown>;

function tplRows(db: Db): Row[] {
  return db
    .prepare("SELECT * FROM projects WHERE template_slug IS NOT NULL ORDER BY template_slug")
    .all() as Row[];
}

function tplRow(db: Db, slug: string): Row | undefined {
  return db.prepare("SELECT * FROM projects WHERE template_slug = ?").get(slug) as Row | undefined;
}

function systemUsers(db: Db): Row[] {
  return db
    .prepare("SELECT * FROM users WHERE auth_provider = 'system' AND auth_provider_id = 'templates'")
    .all() as Row[];
}

function filesOf(db: Db, id: string): Row[] {
  return db
    .prepare(
      "SELECT path, is_directory, size_bytes FROM project_files WHERE project_id = ? ORDER BY path",
    )
    .all(id) as Row[];
}

function countProjects(db: Db): number {
  const r = db.prepare("SELECT COUNT(*) AS n FROM projects").get() as { n: number };
  return r.n;
}

const dbs: Db[] = [];
function open(s: TestServer): Db {
  const db = openDb(s);
  dbs.push(db);
  return db;
}

async function restart(
  s: TestServer,
  db: Db,
  env: Record<string, string | undefined>,
): Promise<{ s: TestServer; db: Db }> {
  db.close();
  await s.stop();
  const next = await startServer({ dataDir: s.dataDir, env });
  return { s: next, db: open(next) };
}

afterAll(async () => {
  for (const db of dbs) if (db.open) db.close();
  await stopAll();
  rmSync(T, { recursive: true, force: true });
});

describe("seedTemplates", () => {
  let F: string;
  let s: TestServer;
  let db: Db;

  beforeAll(async () => {
    F = writeFixtures(join(T, "a"));
    s = await startServer({ env: { TEMPLATES_DIR: F } });
    db = open(s);
  });

  function alphaId(): string {
    return tplRow(db, "alpha-doc")?.id as string;
  }

  it("seeds each valid directory once", () => {
    expect(tplRows(db).map((r) => r.template_slug)).toEqual(["alpha-doc", "beta-doc"]);
    expect(countProjects(db)).toBe(2);
    const alpha = tplRow(db, "alpha-doc");
    expect(alpha).toMatchObject({
      name: "Alpha document",
      is_template: 1,
      template_category: "personal",
      template_description: "Fixture with a lib file and an image.",
      template_order: 2,
      template_updated: "2026-12",
      main_file: "main.typ",
      copied_from_template: null,
    });
    const beta = tplRow(db, "beta-doc");
    expect(beta).toMatchObject({
      name: "Beta document",
      is_template: 1,
      template_category: "legal",
      template_order: 1,
      template_updated: "2026-11",
      main_file: "doc.typ",
    });
    expect(readFileSync(join(projectDir(s, alphaId()), "lib.typ"), "utf8")).toBe(
      '#let greet = "hi"\n',
    );
    expect(filesOf(db, alphaId())).toEqual([
      { path: "images", is_directory: 1, size_bytes: 0 },
      { path: "images/logo.png", is_directory: 0, size_bytes: 76 },
      { path: "lib.typ", is_directory: 0, size_bytes: 18 },
      { path: "main.typ", is_directory: 0, size_bytes: Buffer.byteLength(ALPHA_MAIN) },
    ]);
    expect(filesOf(db, beta?.id as string)).toEqual([
      { path: "doc.typ", is_directory: 0, size_bytes: 7 },
    ]);
    const users = systemUsers(db);
    expect(users).toHaveLength(1);
    expect(users[0]?.display_name).toBe("Templates");
    expect(alpha?.owner_id).toBe(users[0]?.id);
    expect(beta?.owner_id).toBe(users[0]?.id);
  });

  it("skips _shared, dotfiles, plain files, symlinks and invalid slugs", () => {
    const dir = projectDir(s, alphaId());
    for (const p of ["template.json", ".DS_Store", "link.typ"]) {
      expect(() => lstatSync(join(dir, p))).toThrow();
    }
    const paths = filesOf(db, alphaId()).map((f) => f.path);
    for (const p of ["template.json", ".DS_Store", "link.typ"]) expect(paths).not.toContain(p);
    expect(countProjects(db)).toBe(2);
  });

  it("reports an invalid manifest without throwing", async () => {
    for (const slug of [
      "broken-manifest",
      "bad-json",
      "no-main",
      "no-manifest",
      "unsafe-main",
      "bad-updated",
      "bad-order",
    ]) {
      expect(tplRow(db, slug)).toBeUndefined();
    }
    expect((await request(s, "GET", "/api/health")).status).toBe(200);
  });

  it("copies binary files byte-exact", () => {
    const got = readFileSync(join(projectDir(s, alphaId()), "images", "logo.png"));
    expect(got.equals(LOGO)).toBe(true);
  });

  it("lists the seeded templates in order", async () => {
    const res = await request(s, "GET", "/api/templates");
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({
      templates: [
        {
          slug: "beta-doc",
          name: "Beta document",
          category: "legal",
          description: "Fixture with a custom main file.",
          order: 1,
          updated: "2026-11",
          thumbnailUrl: "/api/templates/beta-doc/thumbnail.png",
        },
        {
          slug: "alpha-doc",
          name: "Alpha document",
          category: "personal",
          description: "Fixture with a lib file and an image.",
          order: 2,
          updated: "2026-12",
          thumbnailUrl: "/api/templates/alpha-doc/thumbnail.png",
        },
      ],
    });
  });

  it("is idempotent across restarts", async () => {
    const before = tplRows(db);
    ({ s, db } = await restart(s, db, { TEMPLATES_DIR: F }));
    expect(tplRows(db)).toEqual(before);
    expect(systemUsers(db)).toHaveLength(1);
    expect(countProjects(db)).toBe(2);
  });
});

describe("existing slugs", () => {
  it("does not overwrite a template edited after seeding", async () => {
    const F2 = writeFixtures(join(T, "b"));
    let s2 = await startServer({ env: { TEMPLATES_DIR: F2 } });
    let db2 = open(s2);
    const before = tplRow(db2, "alpha-doc");
    expect(before).toBeDefined();
    writeFileSync(join(projectDir(s2, before?.id as string), "main.typ"), "= Edited in the app\n");
    writeFileSync(join(F2, "alpha-doc", "main.typ"), "= Changed in the repo\n");
    writeFileSync(
      join(F2, "alpha-doc", "template.json"),
      JSON.stringify({
        name: "Renamed",
        category: "legal",
        description: "New.",
        order: 7,
        updated: "2027-01",
      }),
    );
    ({ s: s2, db: db2 } = await restart(s2, db2, { TEMPLATES_DIR: F2 }));
    expect(tplRow(db2, "alpha-doc")).toEqual(before);
    expect(
      readFileSync(join(projectDir(s2, before?.id as string), "main.typ"), "utf8"),
    ).toBe("= Edited in the app\n");
  });

  it("never modifies a project whose slug exists, even when it is hidden", async () => {
    let s0 = await startServer();
    let db0 = open(s0);
    const o = createUser(db0, "Owner");
    const hidden = createProject(s0, db0, o, { "main.typ": "= Mine" }, {
      isTemplate: false,
      templateSlug: "alpha-doc",
    });
    ({ s: s0, db: db0 } = await restart(s0, db0, { TEMPLATES_DIR: writeFixtures(join(T, "c")) }));
    expect(tplRow(db0, "alpha-doc")).toMatchObject({ id: hidden, is_template: 0, owner_id: o });
    expect(readFileSync(join(projectDir(s0, hidden), "main.typ"), "utf8")).toBe("= Mine");
    expect(tplRow(db0, "beta-doc")).toBeDefined();
  });

  it("a missing templates directory is not an error", async () => {
    const s3 = await startServer({ env: { TEMPLATES_DIR: join(T, "does-not-exist") } });
    const db3 = open(s3);
    const res = await request(s3, "GET", "/api/templates");
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ templates: [] });
    expect(countProjects(db3)).toBe(0);
  });
});

// Followups 2b: Node's seeding reports a symlinked TEMPLATES_DIR as not found (lstat) and accepts any
// two-digit month; Rust uses the directory and accepts months 01-12 only (D-433). Node's expectations are kept.
describe("seeding: symlinked directory and month range", () => {
  it("a symlinked TEMPLATES_DIR is used on Rust only", async () => {
    const real = join(T, "linked-real");
    put(join(real, "link-doc", "template.json"), JSON.stringify({ ...OTHER, name: "Linked" }));
    put(join(real, "link-doc", "main.typ"), "= x\n");
    const link = join(T, "linked");
    symlinkSync(real, link);
    const s = await startServer({ env: { TEMPLATES_DIR: link } });
    const slugs = tplRows(open(s)).map((r) => r.template_slug);
    if (TARGET === "node") expect(slugs).toEqual([]);
    else expect(slugs).toEqual(["link-doc"]);
  });

  it("updated must have a month from 01 to 12 on Rust only", async () => {
    const dir = join(T, "months");
    for (const [slug, updated] of [
      ["month-00", "2026-00"],
      ["month-12", "2026-12"],
      ["month-13", "2026-13"],
    ]) {
      put(join(dir, slug, "template.json"), JSON.stringify({ ...OTHER, name: slug, updated }));
      put(join(dir, slug, "main.typ"), "= x\n");
    }
    const s = await startServer({ env: { TEMPLATES_DIR: dir } });
    const slugs = tplRows(open(s)).map((r) => r.template_slug);
    if (TARGET === "node") expect(slugs).toEqual(["month-00", "month-12", "month-13"]);
    else expect(slugs).toEqual(["month-12"]);
  });
});
