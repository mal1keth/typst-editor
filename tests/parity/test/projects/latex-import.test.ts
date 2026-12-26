// LaTeX import (docs/latex-import.md). The checks it shares with the zip import are in zip.test.ts.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { browserErrors, squarePdf } from "../../src/browser-compiler.js";
import { createGuest, createUser, openDb, projectDir, type Db } from "../../src/db.js";
import { request, type Res } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { makeZip } from "../../src/zip.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

let server: TestServer;
let db: Db;
let cookie: string;

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
  cookie = await authCookie(createUser(db, "Owner"));
}, 90_000);

afterAll(async () => {
  db?.close();
  await stopAll();
});

const projectCount = (): number => (db.prepare("SELECT count(*) AS n FROM projects").get() as { n: number }).n;

function importLatex(body: Buffer | string, query = "", headers: Record<string, string> = {}, as = cookie): Promise<Res> {
  return request(server, "POST", `/api/projects/import-latex${query}`, {
    cookie: as,
    headers: { "content-type": "application/octet-stream", ...headers },
    body,
  });
}

interface Imported {
  id: string;
  name: string;
  mainFile: string;
  report: string[];
}

const doc = (body: string) => `\\documentclass{article}\n\\title{On $x$ and y}\n\\begin{document}\n\\maketitle\n${body}\n\\end{document}\n`;

describe("LaTeX import", () => {
  it("makes a Typst project from a zip and reports what it could not convert", async () => {
    const res = await importLatex(
      makeZip([
        { name: "paper/main.tex", data: doc("\\input{sec/one}\n\n\\includegraphics{img/dot.png}\\strange") },
        { name: "paper/sec/one.tex", data: "\\section{One}\nText with \\emph{stress}." },
        { name: "paper/img/dot.png", data: PNG },
        { name: "paper/unused.log", data: "x" },
      ]),
    );
    expect(res.status).toBe(201);
    const p = res.json<Imported>();
    expect([p.name, p.mainFile]).toEqual(["On x and y", "main.typ"]);
    expect(p.report).toEqual(["The command `\\strange` (main.tex, line 7)"]);
    const file = (path: string) => readFileSync(join(projectDir(server, p.id), path));
    expect(file("main.typ").toString()).toContain('#include "sec/one.typ"');
    expect(file("sec/one.typ").toString()).toBe('#import "../template.typ": *\n\n= One\n\nText with _stress_.\n');
    expect(file("img/dot.png").equals(PNG)).toBe(true);
    expect(file("import-report.md").toString()).toContain("strange");
    expect(existsSync(join(projectDir(server, p.id), "unused.log"))).toBe(false);
  });

  it("makes a project that the browser's compiler can compile, figures included", async () => {
    const paper = [
      "\\begin{abstract}Short.\\end{abstract}",
      "\\section{Data}\\label{s} See Figure~\\ref{f}, Section~\\ref{s} and \\cite{a}.",
      "\\input{sec/a plot}",
      "\\begin{equation} \\sum_{i=1}^n i = \\frac{n(n+1)}{2} \\end{equation}",
      "\\includegraphics{dot.png}\\bibliography{refs}",
    ];
    const res = await importLatex(
      makeZip([
        { name: "main.tex", data: doc(paper.join("\n")) },
        {
          name: "sec/a plot.tex",
          data: "\\begin{figure}\\includegraphics[width=\\linewidth]{fig/plot}\\caption{A plot of $x^2$.}\\label{f}\\end{figure}",
        },
        { name: "refs.bib", data: "@article{a, title={T}, author={A. Bee}, journal={J}, year=2001}" },
        { name: "fig/plot.pdf", data: squarePdf() },
        { name: "dot.png", data: PNG },
      ]),
    );
    const p = res.json<Imported>();
    expect(p.report).toEqual([]);
    expect(await browserErrors(server, p.id, cookie)).toEqual([]);
  });

  it("names a project without a title after its folder", async () => {
    const data = "\\documentclass{article}\\begin{document}x\\end{document}";
    const res = await importLatex(makeZip([{ name: "thesis/a.tex", data }]));
    expect(res.json<Imported>().name).toBe("thesis");
  });

  it("takes one .tex file, and ?name wins over the title", async () => {
    const res = await importLatex(doc("Hello."), "?name=Mine");
    expect(res.status).toBe(201);
    const p = res.json<Imported>();
    expect([p.name, p.report]).toEqual(["Mine", []]);
  });

  it("takes a shared bibliography far over the file limit and keeps what is cited", async () => {
    const entry = (i: number) =>
      `@InProceedings{C:DoeRoe${i},\n  author = "Jane Doe and\n    Bob Roe",\n  title = "Protocol {N}umber ${i}",\n  pages = "${i}--${i + 9}",\n  crossref = "C03",\n}\n\n`;
    const bib = `${Array.from({ length: 220_000 }, (_, i) => entry(i)).join("")}@Proceedings{C03, title = "Meeting", year = 2003}`;
    expect(bib.length).toBeGreaterThan(26 * 1024 * 1024);
    const zip = makeZip([
      { name: "main.tex", data: doc("\\cite{C:DoeRoe7,C:DoeRoe219999}\\bibliography{shared}") },
      { name: "shared.bib", data: bib },
    ]);
    const res = await importLatex(zip);
    expect(res.status).toBe(201);
    const p = res.json<Imported>();
    expect(p.report).toEqual([]);
    const kept = readFileSync(join(projectDir(server, p.id), "references.bib"), "utf8");
    expect([kept.match(/@/g)?.length, kept.match(/Meeting/g)?.length]).toEqual([2, 2]);

    // Neither the zip import nor a guest gets more room.
    const plain = await request(server, "POST", "/api/projects/import-zip", {
      cookie,
      headers: { "content-type": "application/octet-stream" },
      body: zip,
    });
    const size = Math.ceil(bib.length / 1024 / 1024);
    expect([plain.status, plain.json()]).toEqual([
      413,
      { error: `shared.bib is ${size} MB; files can be up to 25 MB.` },
    ]);
    const guest = await importLatex(zip, "", {}, await authCookie(createGuest(db)));
    expect([guest.status, guest.json<{ code: string }>().code]).toEqual([413, "guest_file_limit"]);
    const over = await importLatex(makeZip([{ name: "r.bib", data: Buffer.alloc(65 * 1024 * 1024, 32) }]));
    expect([over.status, over.json()]).toEqual([413, { error: "r.bib is 65 MB; files can be up to 64 MB." }]);
  });

  it("puts all documents of a zip in one project, and each compiles as its main file", async () => {
    const section = "\\section{Shared}\\label{s}\nIn both, \\ref{s}, \\cite{a}.";
    const refs = "\n\n\\bibliography{refs}";
    const res = await importLatex(
      makeZip([
        { name: "paper/main.tex", data: doc(`\\newcommand{\\who}{long}\\input{shared}\n\n\\input{version}${refs}`) },
        { name: "paper/shared.tex", data: section },
        { name: "paper/version.tex", data: "\\section{The \\who{} version}" },
        { name: "paper/old intro.tex", data: "\\section{Old}\\unknown{x} \\ref{nowhere}" },
        { name: "paper/refs.bib", data: "@book{a, title={A}, author={B C}, year=2000}" },
        { name: "paper/S&P Copy/S&P_Main.tex", data: doc(`\\newcommand{\\who}{short}\\input{shared}\n\n\\input{version}\n\n\\input{own part}\\includegraphics{dot.png}${refs}`) },
        { name: "paper/S&P Copy/own part.tex", data: "\\section{Own}" },
        { name: "paper/dot.png", data: PNG },
        { name: "paper/old/endless.tex", data: doc("\\def\\a{x\\a\\a}\\a") },
      ]),
    );
    const p = res.json<Imported>();
    expect([res.status, p.name, p.mainFile]).toEqual([201, "On x and y", "main.typ"]);
    expect(p.report[0]).toMatch(/Set as main file.*: `S&P Copy\/S&P_Main\.typ`$/);
    const text = (path: string) => readFileSync(join(projectDir(server, p.id), path), "utf8");
    const other = text("S&P Copy/S&P_Main.typ");
    for (const part of ["../shared.typ", "../version-S&P_Main.typ", "own part.typ", "../dot.png", "../references.bib"]) {
      expect(other).toContain(`"${part}"`);
    }
    expect(text("old/endless.tex")).toContain("\\def");
    expect(text("old intro.typ")).toContain("unconverted");
    for (const main of ["main.typ", "S&P Copy/S&P_Main.typ"]) {
      expect(await browserErrors(server, p.id, cookie, main), main).toEqual([]);
    }
  });

  it("refuses what it can't convert and leaves no project", async () => {
    const before = projectCount();
    const none = await importLatex(makeZip([{ name: "notes.txt", data: "hello" }]));
    expect([none.status, none.json()]).toEqual([
      400,
      { error: "No LaTeX document found: no file has \\documentclass" },
    ]);
    const endless = await importLatex(doc("\\def\\a{x\\a\\a}\\a"));
    expect([endless.status, endless.json()]).toEqual([400, { error: "The document's macros expand without end" }]);
    const outside = await importLatex(makeZip([{ name: "main.tex", data: doc("x") }, { name: "../x.tex", data: "x" }]));
    expect(outside.status).toBe(400);
    expect((await importLatex(doc("x"), "", { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect(projectCount()).toBe(before);
  });

  it("holds a guest to the guest limits", async () => {
    const guest = await authCookie(createGuest(db));
    const big = makeZip([
      { name: "main.tex", data: doc("x") },
      { name: "big.png", data: Buffer.alloc(5 * 1024 * 1024 + 1, 7) },
    ]);
    const res = await importLatex(big, "", {}, guest);
    expect([res.status, res.json<{ code: string }>().code]).toEqual([413, "guest_file_limit"]);
    // A small file whose macros write a large one.
    const grows = `\\newcommand\\a{${"\u4e2d".repeat(1000)}}\\begin{abstract}${"\\a ".repeat(2500)}\\end{abstract}`;
    const grown = await importLatex(doc(grows), "", {}, guest);
    expect([grown.status, grown.json<{ code: string }>().code]).toEqual([413, "guest_file_limit"]);
  });
});
