import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createProject, createUser, openDb, projectDir, type Db } from "../../src/db.js";
import { writeFakeTypst } from "../../src/fake-typst.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { REPO_ROOT, TARGET } from "../../src/target.js";

interface FakeTypstCall {
  pid: number;
  cwd: string;
  args: string[];
  env: Record<string, string | null>;
  packagePathEntries: string[] | null;
}

interface TemplateEntry {
  manifest: Record<string, unknown>;
  files: Record<string, string>;
}

const T = mkdtempSync(join(tmpdir(), "parity-k3-"));
const dbs: Db[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(
  fn: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > deadline) throw new Error("timed out: " + label);
    await sleep(100);
  }
}

function readCalls(log: string): FakeTypstCall[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf-8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as FakeTypstCall);
}

function realpathOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function callsFor(s: TestServer, log: string, projectId: string): FakeTypstCall[] {
  const dir = realpathSync(projectDir(s, projectId));
  return readCalls(log).filter((c) => c.args.length >= 14 && realpathOr(c.args[2] ?? "") === dir);
}

function regularFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => lstatSync(join(dir, n)).isFile())
    .sort();
}

function tdir(name: string, entries: Record<string, TemplateEntry>): string {
  const root = join(T, name);
  for (const [slug, e] of Object.entries(entries)) {
    const d = join(root, slug);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "template.json"), JSON.stringify(e.manifest));
    for (const [f, c] of Object.entries(e.files)) writeFileSync(join(d, f), c);
  }
  mkdirSync(root, { recursive: true });
  return root;
}

function bin(name: string, log: string): string {
  const d = join(T, name);
  mkdirSync(d, { recursive: true });
  return writeFakeTypst(d, { kind: "png" }, { argvLog: log });
}

async function thumbStatus(s: TestServer, slug: string): Promise<number> {
  return (await request(s, "GET", `/api/templates/${slug}/thumbnail.png`)).status;
}

afterAll(async () => {
  for (const d of dbs) d.close();
  await stopAll();
  rmSync(T, { recursive: true, force: true });
});

describe("startup", () => {
  it("seeding renders new templates' thumbnails", async () => {
    const L1 = join(T, "l1.log");
    const png1 = bin("b1", L1);
    const TD = tdir("td1", {
      "alpha-doc": {
        manifest: {
          name: "Alpha",
          category: "accounting",
          description: "",
          order: 1,
          updated: "2026-12",
        },
        files: { "main.typ": "= Alpha\n" },
      },
      "beta-doc": {
        manifest: {
          name: "Beta",
          category: "legal",
          description: "",
          order: 2,
          mainFile: "doc.typ",
          updated: "2026-12",
        },
        files: { "doc.typ": "= Beta\n" },
      },
    });
    const s = await startServer({ env: { TEMPLATES_DIR: TD, TYPST_BIN: png1 } });
    await waitFor(async () => (await thumbStatus(s, "alpha-doc")) === 200, 15000, "alpha thumb");
    await waitFor(async () => (await thumbStatus(s, "beta-doc")) === 200, 15000, "beta thumb");
    await sleep(1000);
    const db = openDb(s);
    dbs.push(db);
    const idOf = (slug: string): string => {
      const row = db.prepare("SELECT id FROM projects WHERE template_slug = ?").get(slug) as
        | { id: string }
        | undefined;
      if (!row) throw new Error("no project for " + slug);
      return row.id;
    };
    const alpha = callsFor(s, L1, idOf("alpha-doc"));
    const beta = callsFor(s, L1, idOf("beta-doc"));
    expect(alpha).toHaveLength(1);
    expect(beta).toHaveLength(1);
    expect(beta[0]?.args[12]).toBe("doc.typ");
  });

  describe("templates already in the DB", () => {
    let s2: TestServer;
    let TH = "";
    let L2 = "";
    let missingId = "";

    it("startThumbnails renders only the missing PNGs of visible templates already in the DB", async () => {
      const s1 = await startServer();
      const db1 = openDb(s1);
      const o = createUser(db1, "Owner");
      const files = { "main.typ": "= x\n" };
      const base = { templateCategory: "legal" };
      createProject(s1, db1, o, files, {
        ...base,
        isTemplate: true,
        templateSlug: "cached-tpl",
      });
      missingId = createProject(s1, db1, o, files, {
        ...base,
        isTemplate: true,
        templateSlug: "missing-tpl",
      });
      createProject(s1, db1, o, files, { ...base, isTemplate: false, templateSlug: "hidden-tpl" });
      createProject(s1, db1, o, files, { ...base, isTemplate: true, templateSlug: "Bad_Slug" });
      createProject(s1, db1, o, files);
      TH = join(s1.dataDir, "thumbnails");
      mkdirSync(TH, { recursive: true });
      writeFileSync(join(TH, "cached-tpl.png"), "cached");
      writeFileSync(join(TH, ".old-doc.abcd1234.tmp.png"), "partial");
      writeFileSync(join(TH, "kept.png"), "kept");
      writeFileSync(join(TH, "notes.tmp.png"), "kept too");
      db1.close();
      await s1.stop();

      L2 = join(T, "l2.log");
      const png2 = bin("b2", L2);
      s2 = await startServer({ dataDir: s1.dataDir, env: { TYPST_BIN: png2 } });
      const db2 = openDb(s2);
      dbs.push(db2);
      await waitFor(
        async () => (await thumbStatus(s2, "missing-tpl")) === 200,
        15000,
        "missing thumb",
      );
      await sleep(1500);
      expect(readCalls(L2)).toHaveLength(1);
      expect(callsFor(s2, L2, missingId)).toHaveLength(1);
      expect(readFileSync(join(TH, "cached-tpl.png"), "utf-8")).toBe("cached");
      expect(existsSync(join(TH, "hidden-tpl.png"))).toBe(false);
      expect(await thumbStatus(s2, "hidden-tpl")).toBe(404);
    });

    it("startThumbnails removes temp files left by an interrupted render", async () => {
      await waitFor(() => !existsSync(join(TH, ".old-doc.abcd1234.tmp.png")), 5000, "temp removed");
      expect(readFileSync(join(TH, "kept.png"), "utf-8")).toBe("kept");
      expect(readFileSync(join(TH, "notes.tmp.png"), "utf-8")).toBe("kept too");
    });
  });

  const oneTemplate = (slug: string): Record<string, TemplateEntry> => ({
    [slug]: {
      manifest: { name: "Font", category: "legal", description: "", order: 1, updated: "2026-12" },
      files: { "main.typ": "= F\n" },
    },
  });

  it("defaults the font directory to ../web/public/fonts/typst (relative to the working directory)", async () => {
    const L4 = join(T, "l4.log");
    const png4 = bin("b4", L4);
    const TD4 = tdir("td4", oneTemplate("font-tpl"));
    await startServer({
      env: { TEMPLATES_DIR: TD4, TYPST_BIN: png4, TYPST_FONT_DIR: undefined },
    });
    await waitFor(() => readCalls(L4).length === 1, 15000, "one render");
    const arg = readCalls(L4)[0]?.args[4] ?? "";
    const cwd = TARGET === "node" ? join(REPO_ROOT, "apps/server") : join(REPO_ROOT, "rust-server");
    expect(isAbsolute(arg)).toBe(true);
    expect(arg).toBe(resolve(realpathSync(cwd), "../web/public/fonts/typst"));
  });

  it("a missing Typst binary does not stop start-up and leaves no file", async () => {
    const TD5 = tdir("td5", oneTemplate("miss-tpl"));
    const s5 = await startServer({
      env: { TEMPLATES_DIR: TD5, TYPST_BIN: join(T, "no-such-typst") },
    });
    await sleep(1500);
    const res = await request(s5, "GET", "/api/templates/miss-tpl/thumbnail.png");
    expect(res.status).toBe(404);
    expect(res.json()).toEqual({ error: "Thumbnail not found" });
    expect(regularFiles(join(s5.dataDir, "thumbnails"))).toEqual([]);
    const list = await request(s5, "GET", "/api/templates");
    expect(list.status).toBe(200);
    expect(
      list.json<{ templates: { slug: string }[] }>().templates.map((t) => t.slug),
    ).toContain("miss-tpl");
  });
});
