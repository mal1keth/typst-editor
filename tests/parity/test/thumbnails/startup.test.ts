import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createProject, createUser, openDb } from "../../src/db.js";
import { callsFor, readCalls, writeFakeTypst } from "../../src/fake-typst.js";
import { request } from "../../src/http.js";
import { scratchDir, startServer, type TestServer } from "../../src/server.js";
import { REPO_ROOT } from "../../src/target.js";
import { sleep } from "../../src/util.js";
import { until } from "../../src/ws.js";

interface TemplateEntry {
  manifest: Record<string, unknown>;
  files: Record<string, string>;
}

const T = scratchDir("parity-k3-");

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
    await until(async () => (await thumbStatus(s, "alpha-doc")) === 200, "alpha thumb", 15000);
    await until(async () => (await thumbStatus(s, "beta-doc")) === 200, "beta thumb", 15000);
    await sleep(1000);
    const db = openDb(s);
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
      await until(
        async () => (await thumbStatus(s2, "missing-tpl")) === 200,
        "missing thumb", 15000,
      );
      await sleep(1500);
      expect(readCalls(L2)).toHaveLength(1);
      expect(callsFor(s2, L2, missingId)).toHaveLength(1);
      expect(readFileSync(join(TH, "cached-tpl.png"), "utf-8")).toBe("cached");
      expect(existsSync(join(TH, "hidden-tpl.png"))).toBe(false);
      expect(await thumbStatus(s2, "hidden-tpl")).toBe(404);
    });

    it("startThumbnails removes temp files left by an interrupted render", async () => {
      await until(() => !existsSync(join(TH, ".old-doc.abcd1234.tmp.png")), "temp removed", 5000);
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
    await until(() => readCalls(L4).length === 1, "one render", 15000);
    const arg = readCalls(L4)[0]?.args[4] ?? "";
    const cwd = join(REPO_ROOT, "rust-server");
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
