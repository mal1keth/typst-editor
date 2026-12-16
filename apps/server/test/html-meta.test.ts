import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import app, { pageMetaHandler, setupStaticServing } from "../src/app.js";
import { injectMeta, metaForPath } from "../src/lib/html-meta.js";
import { db } from "../src/db/index.js";
import { createProject, createUser } from "./helpers.js";

const GALLERY = {
  title: "Business document templates for India · Typst Editor",
  description:
    "GST invoices, NDAs, offer letters and policies for Indian businesses. Edit in your browser and download the PDF. No account needed.",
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

let owner: string;
let tmp: string;

beforeAll(async () => {
  owner = await createUser("Template owner");
  await createProject(owner, undefined, {
    name: "Mutual NDA",
    isTemplate: true,
    templateSlug: "mutual-nda",
    templateCategory: "legal",
    templateDescription: "A two-way non-disclosure agreement under Indian law.",
    templateOrder: 1,
    templateUpdated: "2026-12",
  });
  await createProject(owner, undefined, {
    name: "Hidden one",
    isTemplate: false,
    templateSlug: "hidden-one",
    templateCategory: "internal",
    templateDescription: "Not in the gallery.",
    templateOrder: 2,
    templateUpdated: "2026-12",
  });
  await createProject(owner, undefined, {
    name: `Tom & Jerry's <b>"best"</b>`,
    isTemplate: true,
    templateSlug: "tricky-name",
    templateCategory: "accounting",
    templateDescription: `Quotes " and <tags> & $& too`,
    templateOrder: 3,
    templateUpdated: "2026-12",
  });
  tmp = mkdtempSync(join(tmpdir(), "html-meta-test-"));
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("metaForPath", () => {
  it("gives the gallery title for / and /templates", async () => {
    for (const path of ["/", "/templates", "/templates/", "/?ref=x", "/templates?q=1"]) {
      expect(await metaForPath(path)).toEqual(GALLERY);
    }
  });

  it("gives a category title for each category", async () => {
    const accounting = await metaForPath("/templates/accounting");
    expect(accounting?.title).toBe("Accounting templates · Typst Editor");
    expect((await metaForPath("/templates/legal"))?.title).toBe("Legal templates · Typst Editor");
    expect((await metaForPath("/templates/internal/"))?.title).toBe("Internal templates · Typst Editor");
    expect((await metaForPath("/templates/legal?x=1"))?.title).toBe("Legal templates · Typst Editor");
    for (const category of ["accounting", "legal", "internal", "personal"]) {
      const meta = await metaForPath(`/templates/${category}`);
      expect(meta?.description).toMatch(/\S/);
      expect(meta?.description).not.toBe(GALLERY.description);
    }
  });

  it("gives a visible template its name and description", async () => {
    const expected = {
      title: "Mutual NDA template · Typst Editor",
      description: "A two-way non-disclosure agreement under Indian law.",
    };
    expect(await metaForPath("/templates/mutual-nda")).toEqual(expected);
    expect(await metaForPath("/templates/mutual-nda/")).toEqual(expected);
    expect(await metaForPath("/templates/mutual-nda?utm=1")).toEqual(expected);
  });

  it("returns null for unknown or hidden templates and other paths", async () => {
    for (const path of [
      "/templates/no-such-template",
      "/templates/hidden-one",
      "/templates/Not_A_Slug",
      "/templates/mutual-nda/extra",
      "/project/abc",
      "/login",
      "/api/templates",
      "/templatesx",
    ]) {
      expect(await metaForPath(path)).toBeNull();
    }
  });
});

describe("injectMeta", () => {
  it("replaces the title and adds a description", () => {
    const out = injectMeta(INDEX_HTML, { title: "A · B", description: "Some words." });
    expect(out).toContain("<title>A · B</title>");
    expect(out).not.toContain("<title>Typst Editor</title>");
    expect(out.match(/<meta name="description" content="Some words." \/>/g)).toHaveLength(1);
    // Placed inside <head>.
    expect(out.indexOf('name="description"')).toBeLessThan(out.indexOf("</head>"));
  });

  it("replaces an existing description instead of adding a second", () => {
    const once = injectMeta(INDEX_HTML, { title: "One", description: "First" });
    const twice = injectMeta(once, { title: "Two", description: "Second" });
    expect(twice.match(/name="description"/g)).toHaveLength(1);
    expect(twice).toContain('content="Second"');
    expect(twice).toContain("<title>Two</title>");
  });

  it("escapes &, <, > and quotes, and does not expand $ patterns", () => {
    const out = injectMeta(INDEX_HTML, {
      title: `Tom & Jerry's <b>"best"</b> $&`,
      description: `Say "hi" <script>alert(1)</script> & $1`,
    });
    expect(out).toContain("<title>Tom &amp; Jerry's &lt;b&gt;&quot;best&quot;&lt;/b&gt; $&amp;</title>");
    expect(out).toContain(
      'content="Say &quot;hi&quot; &lt;script&gt;alert(1)&lt;/script&gt; &amp; $1"',
    );
    expect(out).not.toContain("<script>alert(1)</script>");
  });

  it("leaves HTML without a <title> or </head> unchanged", () => {
    const meta = { title: "T", description: "D" };
    const noTitle = "<html><head></head><body></body></html>";
    const noHead = "<title>X</title><body></body>";
    expect(injectMeta(noTitle, meta)).toBe(noTitle);
    expect(injectMeta(noHead, meta)).toBe(noHead);
  });
});

/** A tiny app: the page handler for gallery paths, then a stand-in SPA fallback. */
function pageApp(indexHtmlPath: string) {
  const page = new Hono();
  const handler = pageMetaHandler(indexHtmlPath);
  page.get("/", handler);
  page.get("/templates", handler);
  page.get("/templates/*", handler);
  page.get("*", (c) => c.text("fallback"));
  return page;
}

describe("pageMetaHandler", () => {
  let indexPath: string;

  beforeAll(() => {
    indexPath = join(tmp, "handler-index.html");
    writeFileSync(indexPath, INDEX_HTML);
  });

  it("serves index.html with the page's title and description", async () => {
    const page = pageApp(indexPath);

    const home = await page.request("/");
    expect(home.status).toBe(200);
    expect(home.headers.get("content-type")).toMatch(/^text\/html/);
    const homeHtml = await home.text();
    expect(homeHtml).toContain(`<title>${GALLERY.title}</title>`);
    expect(homeHtml).toContain('<div id="root"></div>');

    const legal = await (await page.request("/templates/legal")).text();
    expect(legal).toContain("<title>Legal templates · Typst Editor</title>");

    const nda = await (await page.request("/templates/mutual-nda")).text();
    expect(nda).toContain("<title>Mutual NDA template · Typst Editor</title>");
    expect(nda).toContain('content="A two-way non-disclosure agreement under Indian law."');

    const tricky = await (await page.request("/templates/tricky-name")).text();
    expect(tricky).toContain(
      "<title>Tom &amp; Jerry's &lt;b&gt;&quot;best&quot;&lt;/b&gt; template · Typst Editor</title>",
    );
    expect(tricky).toContain('content="Quotes &quot; and &lt;tags&gt; &amp; $&amp; too"');
  });

  it("falls through for paths without metadata", async () => {
    const page = pageApp(indexPath);
    for (const path of ["/templates/hidden-one", "/templates/no-such-template", "/templates/a/b"]) {
      const res = await page.request(path);
      expect(await res.text()).toBe("fallback");
    }
  });

  it("reads index.html once and caches it", async () => {
    const path = join(tmp, "cached-index.html");
    writeFileSync(path, INDEX_HTML);
    const page = pageApp(path);
    expect(await (await page.request("/")).text()).toContain(GALLERY.title);

    writeFileSync(path, "<html><head><title>Changed</title></head></html>");
    const again = await (await page.request("/templates")).text();
    expect(again).toContain('<div id="root"></div>');
  });

  it("falls through instead of failing when index.html cannot be read", async () => {
    const page = pageApp(join(tmp, "missing", "index.html"));
    const res = await page.request("/");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("fallback");
  });
});

describe("setupStaticServing", () => {
  const previousEnv = process.env.NODE_ENV;

  beforeAll(() => {
    const dist = join(tmp, "dist");
    mkdirSync(join(dist, "assets"), { recursive: true });
    writeFileSync(join(dist, "index.html"), INDEX_HTML);
    writeFileSync(join(dist, "assets", "app.js"), "console.log('app');");
    process.env.NODE_ENV = "production";
    setupStaticServing(dist);
  });

  afterAll(() => {
    process.env.NODE_ENV = previousEnv;
  });

  it("serves gallery pages with their metadata", async () => {
    const home = await app.request("/");
    expect(home.status).toBe(200);
    expect(home.headers.get("content-type")).toMatch(/^text\/html/);
    expect(await home.text()).toContain(`<title>${GALLERY.title}</title>`);

    const gallery = await app.request("/templates");
    expect(await gallery.text()).toContain(`<title>${GALLERY.title}</title>`);

    const nda = await app.request("/templates/mutual-nda");
    expect(await nda.text()).toContain("<title>Mutual NDA template · Typst Editor</title>");
  });

  it("keeps the default title for hidden or unknown templates", async () => {
    for (const path of ["/templates/hidden-one", "/templates/no-such-template"]) {
      const res = await app.request(path);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("<title>Typst Editor</title>");
    }
  });

  it("keeps static files, the SPA fallback and the API working", async () => {
    const asset = await app.request("/assets/app.js");
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe("console.log('app');");

    const spa = await app.request("/project/abc");
    expect(spa.status).toBe(200);
    const spaHtml = await spa.text();
    expect(spaHtml).toContain("<title>Typst Editor</title>");
    expect(spaHtml).not.toContain('name="description"');

    const api = await app.request("/api/health");
    expect(await api.json()).toEqual({ ok: true });
  });
  it("serves the plain index.html when the page metadata lookup fails", async () => {
    const findFirst = vi
      .spyOn(db.query.projects, "findFirst")
      .mockRejectedValue(new Error("database is locked"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await app.request("/templates/mutual-nda");
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(INDEX_HTML);
      expect(findFirst).toHaveBeenCalled();
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      findFirst.mockRestore();
      error.mockRestore();
    }
  });
});
