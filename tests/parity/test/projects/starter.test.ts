import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { createUser, openDb, projectDir, type Db } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

let server: TestServer;
let db: Db;
let userId: string;

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
  userId = createUser(db, "starter@example.com");
});

afterAll(async () => {
  db.close();
  await stopAll();
});

async function create(name: string): Promise<string> {
  const res = await request(server, "POST", "/api/projects", {
    cookie: await authCookie(userId),
    json: { name },
  });
  expect(res.status).toBe(201);
  return readFileSync(join(projectDir(server, res.json<{ id: string }>().id), "main.typ"), "utf8");
}

describe("blank document starter", () => {
  it("starts with the LaTeX article look", async () => {
    const text = await create("My essay");
    expect(text).not.toContain("#import");
    expect(text).toContain('paper: "a4", margin: 1in');
    expect(text).toContain('font: ("New Computer Modern", "Libertinus Serif"), size: 10pt');
    // The same text rule as doc-setup in templates/_shared/lib.typ.
    expect(text).toMatch(
      /^#set text\(font: \("New Computer Modern", "Libertinus Serif"\), size: 10pt, number-type: "lining", fill: black, lang: "en", region: "IN", hyphenate: true, overhang: false\)$/m,
    );
    expect(text).toContain("justify: true");
    expect(text).toContain("first-line-indent: 1.5em");
    expect(text).toContain("#set block(spacing: 1.2em)");
    expect(text).toContain("(14.4pt, 18pt, 15.07pt, 9.9pt)");
    expect(text).toContain("(10pt, 12pt, 13.99pt, 6.46pt)");
    expect(text).toContain("calc.min(it.level, 3)");
    expect(text).toContain("footer-descent: 30pt - 10pt * 0.683");
    expect(text).toContain('text(size: 17.28pt, "My essay")');
    expect(text).toMatch(/^= Introduction$/m);
    expect(text).toContain("Start writing here.");
    expect(text).not.toContain("margin: 2cm");
  });

  it("keeps a hostile name inside an escaped string", async () => {
    const name = '#panic("x") *bold*';
    const text = await create(name);
    const literal = '"#panic(\\"x\\") *bold*"';
    expect(text).toContain(`text(size: 17.28pt, ${literal})`);
    // The name appears nowhere else except the same literal in set document.
    expect(text.split(name).length - 1).toBe(0);
    expect(text.split(literal).length - 1).toBe(2);
    expect(text).not.toMatch(/^#panic/m);
  });

  it("escapes backslashes, quotes and control characters", async () => {
    const text = await create('a\\b"c`$<@[]_ \u0001');
    expect(text).toContain('"a\\\\b\\"c`$<@[]_ \\u{1}"');
  });

  it("writes exactly the starter document", async () => {
    const title = '"My essay"';
    expect(await create("My essay")).toEqual(`#set document(title: ${title})
#set page(paper: "a4", margin: 1in, numbering: "1", footer-descent: 30pt - 10pt * 0.683)
#set text(font: ("New Computer Modern", "Libertinus Serif"), size: 10pt, number-type: "lining", fill: black, lang: "en", region: "IN", hyphenate: true, overhang: false)
#set par(justify: true, leading: (1.2 - 0.683) * 1em, spacing: (1.2 - 0.683) * 1em, first-line-indent: 1.5em)
#set block(spacing: 1.2em)
#set heading(numbering: "1.1")
// LaTeX heading sizes, line heights and spacing: (size, line, above, below).
#let sizes = ((14.4pt, 18pt, 15.07pt, 9.9pt), (12pt, 14pt, 13.99pt, 6.46pt), (10pt, 12pt, 13.99pt, 6.46pt))
#show heading: it => {
  let (size, line, above, below) = sizes.at(calc.min(it.level, 3) - 1)
  block(above: above + line - size * 0.683, below: below + 12pt - 10pt * 0.683, sticky: true, {
    set text(size: size, weight: "bold", hyphenate: false)
    set par(justify: false, first-line-indent: 0pt, leading: line - size * 0.683)
    if it.numbering != none { counter(heading).display(it.numbering); h(1em) }
    it.body
  })
}

// The title, set like the templates' title-block.
#v(52pt - 17.28pt * 0.683)
#align(center, block(below: 15pt + 12pt - 10pt * 0.683, {
  set par(justify: false, first-line-indent: 0pt, leading: 22pt - 17.28pt * 0.683)
  text(size: 17.28pt, ${title})
}))

= Introduction

Start writing here.
`);
  });

  it("trims the name for the row and the title", async () => {
    const res = await request(server, "POST", "/api/projects", {
      cookie: await authCookie(userId),
      json: { name: "  Spaced  " },
    });
    expect(res.status).toBe(201);
    const project = res.json<{ id: string; name: string; mainFile: string }>();
    expect(project.name).toBe("Spaced");
    expect(project.mainFile).toBe("main.typ");
    const text = readFileSync(join(projectDir(server, project.id), "main.typ"), "utf8");
    expect(text).toContain('text(size: 17.28pt, "Spaced")');
  });
});
