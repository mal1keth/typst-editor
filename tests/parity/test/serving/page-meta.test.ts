import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProject, createUser, openDb, type Db } from "../../src/db.js";
import { request, type Res } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

interface Meta {
  title: string;
  description: string;
}

const GALLERY: Meta = {
  title: "Business document templates for India · Typst Editor",
  description:
    "GST invoices, NDAs, offer letters and policies for Indian businesses. Edit in your browser and download the PDF. No account needed.",
};
const ACCOUNTING: Meta = {
  title: "Accounting templates · Typst Editor",
  description:
    "GST tax invoices, quotations, receipts and expense claims for Indian businesses. Edit in your browser and download the PDF. No account needed.",
};
const LEGAL: Meta = {
  title: "Legal templates · Typst Editor",
  description:
    "NDAs, consultancy agreements, offer letters, privacy policies and terms of use for Indian businesses. Edit in your browser and download the PDF. No account needed.",
};
const INTERNAL: Meta = {
  title: "Internal templates · Typst Editor",
  description:
    "Employee handbooks, onboarding checklists, meeting minutes, SOPs and leave policies. Edit in your browser and download the PDF. No account needed.",
};
const PERSONAL: Meta = {
  title: "Personal templates · Typst Editor",
  description:
    "Resumes, certificates, posters, invitations, menus, newsletters, slides and worksheets in colour. Edit in your browser and download the PDF. No account needed.",
};
const NDA: Meta = {
  title: "Mutual NDA template · Typst Editor",
  description: "A two-way non-disclosure agreement under Indian law.",
};

// The shape of the built apps/web/dist/index.html.
const INDEX_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
    <title>Typst Editor</title>
    <script type="module" crossorigin src="/assets/index-abc.js"></script>
  </head>
  <body class="bg-gray-950 text-gray-100">
    <div id="root"></div>
  </body>
</html>
`;

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// The injectMeta algorithm (html-meta.ts).
function expected(meta: Meta, html: string = INDEX_HTML): string {
  const title = "<title>" + esc(meta.title) + "</title>";
  const desc = '<meta name="description" content="' + esc(meta.description) + '" />';
  const w = html.replace(/<title>[\s\S]*?<\/title>/i, () => title);
  const re = /<meta\s+name=["']description["'][^>]*>/i;
  return re.test(w) ? w.replace(re, () => desc) : w.replace(/<\/head>/i, () => "  " + desc + "\n  </head>");
}

const T = mkdtempSync(join(tmpdir(), "parity-k3-"));

function web(name: string, files: Record<string, string>): string {
  const dir = join(T, name);
  mkdirSync(dir, { recursive: true });
  for (const [p, content] of Object.entries(files)) {
    const full = join(dir, p);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

function start(dist: string): Promise<TestServer> {
  return startServer({ production: true, env: { WEB_DIST: dist } });
}

function page(s: TestServer, path: string): Promise<Res> {
  return request(s, "GET", path);
}

function expectHtml(res: Res, text: string): void {
  expect(res.status).toBe(200);
  expect(res.headers["content-type"]).toMatch(/^text\/html/i);
  expect(res.text).toBe(text);
}

function expectHtmlHead(res: Res, label?: string): void {
  expect(res.status, label).toBe(200);
  expect(res.headers["content-type"], label).toMatch(/^text\/html/i);
}

let S: TestServer;
let S_DESC: TestServer;
let S_NOTITLE: TestServer;
let S_NOHEAD: TestServer;
let S_CACHE: TestServer;
let S_NOINDEX: TestServer;
let db: Db;
let cacheIndex: string;

beforeAll(async () => {
  const descHtml = INDEX_HTML.replace(
    "<title>Typst Editor</title>\n",
    '<title>Typst Editor</title>\n    <meta name="description" content="Old words" />\n',
  );
  const dMain = web("main", { "index.html": INDEX_HTML, "assets/app.js": "console.log('app');" });
  const dDesc = web("desc", { "index.html": descHtml });
  const dNoTitle = web("notitle", { "index.html": "<html><head></head><body></body></html>" });
  const dNoHead = web("nohead", { "index.html": "<title>X</title><body></body>" });
  const dCache = web("cache", { "index.html": INDEX_HTML });
  const dNoIndex = web("noindex", { "assets/app.js": "console.log('app');" });
  cacheIndex = join(dCache, "index.html");

  [S, S_DESC, S_NOTITLE, S_NOHEAD, S_CACHE, S_NOINDEX] = await Promise.all([
    start(dMain),
    start(dDesc),
    start(dNoTitle),
    start(dNoHead),
    start(dCache),
    start(dNoIndex),
  ]);

  db = openDb(S);
  const owner = createUser(db, "Template owner");
  createProject(S, db, owner, undefined, {
    name: "Mutual NDA",
    isTemplate: true,
    templateSlug: "mutual-nda",
    templateCategory: "legal",
    templateDescription: "A two-way non-disclosure agreement under Indian law.",
    templateOrder: 1,
    templateUpdated: "2026-12",
  });
  createProject(S, db, owner, undefined, {
    name: "Hidden one",
    isTemplate: false,
    templateSlug: "hidden-one",
    templateCategory: "internal",
    templateDescription: "Not in the gallery.",
    templateOrder: 2,
  });
  createProject(S, db, owner, undefined, {
    name: `Tom & Jerry's <b>"best"</b>`,
    isTemplate: true,
    templateSlug: "tricky-name",
    templateCategory: "accounting",
    templateDescription: "Quotes \" and <tags> & $& too",
    templateOrder: 3,
  });
  createProject(S, db, owner, undefined, {
    name: "Empty desc",
    isTemplate: true,
    templateSlug: "empty-desc",
    templateCategory: "accounting",
    templateDescription: "",
    templateOrder: 4,
  });
});

afterAll(async () => {
  db?.close();
  await stopAll();
  rmSync(T, { recursive: true, force: true });
});

describe("metaForPath", () => {
  it("gives the gallery title for / and /templates", async () => {
    for (const p of ["/", "/templates", "/templates/", "/?ref=x", "/templates?q=1"]) {
      expectHtml(await page(S, p), expected(GALLERY));
    }
  });

  it("gives a category title for each category", async () => {
    expectHtml(await page(S, "/templates/accounting"), expected(ACCOUNTING));
    expectHtml(await page(S, "/templates/legal"), expected(LEGAL));
    expectHtml(await page(S, "/templates/legal?x=1"), expected(LEGAL));
    expectHtml(await page(S, "/templates/internal/"), expected(INTERNAL));
    expectHtml(await page(S, "/templates/personal"), expected(PERSONAL));
  });

  it("gives a visible template its name and description", async () => {
    for (const p of ["/templates/mutual-nda", "/templates/mutual-nda/", "/templates/mutual-nda?utm=1"]) {
      expectHtml(await page(S, p), expected(NDA));
    }
    expectHtml(
      await page(S, "/templates/empty-desc"),
      expected({ title: "Empty desc template · Typst Editor", description: GALLERY.description }),
    );
  });

  it("returns null for unknown or hidden templates and other paths", async () => {
    const paths = [
      "/templates/no-such-template",
      "/templates/hidden-one",
      "/templates/Not_A_Slug",
      "/templates/MUTUAL-NDA",
      "/templates/mutual-nda/extra",
      "/project/abc",
      "/login",
      "/templatesx",
    ];
    for (const p of paths) {
      const res = await page(S, p);
      expectHtmlHead(res, p);
      expect(res.text, p).toBe(INDEX_HTML);
    }
    const api = await page(S, "/api/templates");
    expect(api.status).toBe(200);
    expect(api.headers["content-type"]).toMatch(/^application\/json/i);
    expect(Array.isArray(api.json<{ templates: unknown }>().templates)).toBe(true);
  });
});

describe("injectMeta", () => {
  it("replaces the title and adds a description", async () => {
    const res = await page(S, "/");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/html/i);
    expect(res.text).toContain("<title>" + GALLERY.title + "</title>");
    expect(res.text).not.toContain("<title>Typst Editor</title>");
    expect(res.text.match(/<meta name="description" content="[^"]*" \/>/g)).toHaveLength(1);
    expect(res.text.indexOf('name="description"')).toBeLessThan(res.text.indexOf("</head>"));
  });

  it("replaces an existing description instead of adding a second", async () => {
    const descHtml = INDEX_HTML.replace(
      "<title>Typst Editor</title>\n",
      '<title>Typst Editor</title>\n    <meta name="description" content="Old words" />\n',
    );
    const res = await page(S_DESC, "/");
    expectHtml(res, expected(GALLERY, descHtml));
    expect(res.text.split('name="description"')).toHaveLength(2);
    expect(res.text).toContain('content="' + GALLERY.description + '"');
  });

  it("escapes &, <, > and quotes, and does not expand $ patterns", async () => {
    const res = await page(S, "/templates/tricky-name");
    expectHtmlHead(res);
    expect(res.text).toContain(
      "<title>Tom &amp; Jerry's &lt;b&gt;&quot;best&quot;&lt;/b&gt; template · Typst Editor</title>",
    );
    expect(res.text).toContain('content="Quotes &quot; and &lt;tags&gt; &amp; $&amp; too"');
    expect(res.text).not.toContain('<b>"best"</b>');
  });

  it("leaves HTML without a <title> or </head> unchanged", async () => {
    const a = await page(S_NOTITLE, "/");
    expectHtmlHead(a);
    expect(a.text).toBe("<html><head></head><body></body></html>");
    const b = await page(S_NOHEAD, "/");
    expectHtmlHead(b);
    expect(b.text).toBe("<title>X</title><body></body>");
  });
});

describe("pageMetaHandler", () => {
  it("falls through for paths without metadata", async () => {
    const res = await page(S, "/templates/a/b");
    expectHtmlHead(res);
    expect(res.text).toBe(INDEX_HTML);
  });

  it("reads index.html once and caches it", async () => {
    const first = await page(S_CACHE, "/");
    expectHtmlHead(first);
    expect(first.text).toContain(GALLERY.title);
    writeFileSync(cacheIndex, "<html><head><title>Changed</title></head></html>");
    const second = await page(S_CACHE, "/templates");
    expectHtmlHead(second);
    expect(second.text).toContain('<div id="root"></div>');
    expect(second.text).toContain(GALLERY.title);
  });

  it("falls through instead of failing when index.html cannot be read", async () => {
    expect((await page(S_NOINDEX, "/")).status).toBe(404);
    expect((await page(S_NOINDEX, "/templates")).status).toBe(404);
    const health = await page(S_NOINDEX, "/api/health");
    expect(health.status).toBe(200);
    expect(health.json()).toEqual({ ok: true });
  });
});

describe("setupStaticServing", () => {
  it("keeps static files, the SPA fallback and the API working", async () => {
    const js = await page(S, "/assets/app.js");
    expect(js.status).toBe(200);
    expect(js.text).toBe("console.log('app');");
    const spa = await page(S, "/project/abc");
    expectHtmlHead(spa);
    expect(spa.text).toBe(INDEX_HTML);
    expect(spa.text).not.toContain('name="description"');
    expect((await page(S, "/api/health")).json()).toEqual({ ok: true });
  });

  // Run last: it renames the projects table.
  it("serves the plain index.html when the page metadata lookup fails", async () => {
    db.exec("ALTER TABLE projects RENAME TO projects_parity_renamed");
    try {
      const plain = await page(S, "/templates/mutual-nda");
      expectHtmlHead(plain);
      expect(plain.text).toBe(INDEX_HTML);
      expectHtml(await page(S, "/"), expected(GALLERY));
    } finally {
      db.exec("ALTER TABLE projects_parity_renamed RENAME TO projects");
    }
    expectHtml(await page(S, "/templates/mutual-nda"), expected(NDA));
  });
});
