import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { browserErrors, cborData, plugin, squarePdf } from "../../src/browser-compiler.js";
import { addCollaborator, createProject, createUser, openDb, projectDir, type Db } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, type TestServer } from "../../src/server.js";

const PNG10 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
const MIB = 1024 * 1024;

interface Entry {
  path: string;
  content: string;
  binary: boolean;
}
const byPath = (a: Entry, b: Entry): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

let server: TestServer;
let db: Db;
let owner: string;
let V: string;

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
  owner = createUser(db, "Owner");
  V = createProject(
    server,
    db,
    owner,
    {
      "main.typ": "= Hi\n",
      "refs.bib": "@book{x}\n",
      "img/logo.png": PNG10,
      "IMG2.PNG": PNG10,
      "pic.svg": "<svg/>",
      "font.TTC": Buffer.from([0x74, 0xff]),
      "font.woff2": Buffer.from([0, 1, 2, 3]),
      "doc.pdf": Buffer.from([0x25, 0x50, 0x44, 0x46]),
      "photo.webp": Buffer.from([0x52, 0xff]),
      "blob.dat": Buffer.from([0x66, 0xff, 0x67]),
      "big.png": Buffer.alloc(5 * MIB + 1, 1),
      "edge.png": Buffer.alloc(5 * MIB, 2),
      "edge.otf": Buffer.alloc(10 * MIB, 2),
      "large.TTC": Buffer.alloc(10 * MIB + 1, 1),
    },
    { name: "VFS" },
  );
  mkdirSync(join(projectDir(server, V), "empty"));
});

describe("files-all", () => {
  it("files-all lists every file the compiler needs", async () => {
    const res = await request(server, "GET", `/api/projects/${V}/files-all`, {
      cookie: await authCookie(owner),
    });
    expect(res.status).toBe(200);
    const { files, ...rest } = res.json<{ files: Entry[] }>();
    expect(rest).toEqual({ tooLarge: ["big.png", "large.TTC"], maxBinaryBytes: 5 * MIB, maxFontBytes: 10 * MIB });
    const edge = files.find((f) => f.path === "edge.png");
    if (!edge) throw new Error("edge.png missing");
    expect(edge.content === Buffer.alloc(5 * MIB, 2).toString("base64")).toBe(true);
    expect(edge.binary).toBe(true);
    for (const f of files) if (f.content.length > MIB) f.content = "EDGE";
    const version = expect.any(String);
    expect([...files].sort(byPath)).toEqual([
      { path: "IMG2.PNG", content: PNG10.toString("base64"), binary: true, version },
      { path: "blob.dat", content: "f�g", binary: false },
      { path: "doc.pdf", content: "JVBERg==", binary: true, version },
      { path: "edge.otf", content: "EDGE", binary: true, version },
      { path: "edge.png", content: "EDGE", binary: true, version },
      { path: "font.TTC", content: "dP8=", binary: true, version },
      { path: "font.woff2", content: "AAECAw==", binary: true, version },
      { path: "img/logo.png", content: PNG10.toString("base64"), binary: true, version },
      { path: "main.typ", content: "= Hi\n", binary: false },
      { path: "photo.webp", content: "Uv8=", binary: true, version },
      { path: "pic.svg", content: "PHN2Zy8+", binary: true, version },
      { path: "refs.bib", content: "@book{x}\n", binary: false },
    ]);
  });

  it("the browser's compiler gets the images it can read", async () => {
    const webp = Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64");
    const main = '#image("a.pdf")\n#image("a.webp")\n';
    const I = createProject(server, db, owner, { "main.typ": main, "a.pdf": squarePdf(), "a.webp": webp }, { name: "I" });
    expect(await browserErrors(server, I, await authCookie(owner))).toEqual([]);
  });

  it("and plugins and CBOR data", async () => {
    const main = '#assert.eq(cbor("a.cbor"), (255, 1))\n#assert.eq(plugin("a.wasm").f(), bytes((255,)))\n';
    const I = createProject(server, db, owner, { "main.typ": main, "a.cbor": cborData, "a.wasm": plugin }, { name: "P" });
    expect(await browserErrors(server, I, await authCookie(owner))).toEqual([]);
  });

  it("a file left out as too large gives the error that the app rewords", async () => {
    const big = { "main.typ": '#image("big.png")', "big.png": Buffer.alloc(5 * MIB + 1, 1) };
    const I = createProject(server, db, owner, big, { name: "Big" });
    const [error] = await browserErrors(server, I, await authCookie(owner));
    expect(error).toMatch(/^\/main\.typ:1:8: error: failed to load file \(access denied\)/);
  });

  it("files-all of a project with no files is empty", async () => {
    const N = createProject(server, db, owner, {}, { name: "None" });
    const res = await request(server, "GET", `/api/projects/${N}/files-all`, {
      cookie: await authCookie(owner),
    });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ files: [], tooLarge: [], maxBinaryBytes: 5 * MIB, maxFontBytes: 10 * MIB });
  });
});

describe("download", () => {
  it("download returns raw bytes as an attachment", async () => {
    const cases: [string, Buffer, string][] = [
      ["main.typ", Buffer.from("= Hi\n"), `attachment; filename="main.typ"; filename*=UTF-8''main.typ`],
      ["img/logo.png", PNG10, `attachment; filename="logo.png"; filename*=UTF-8''logo.png`],
      ["doc.pdf", Buffer.from([0x25, 0x50, 0x44, 0x46]), `attachment; filename="doc.pdf"; filename*=UTF-8''doc.pdf`],
    ];
    for (const [urlPath, bytes, disposition] of cases) {
      const res = await request(server, "GET", `/api/projects/${V}/download/${urlPath}`, {
        cookie: await authCookie(owner),
      });
      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toBe("application/octet-stream");
      expect(res.headers["content-disposition"]).toBe(disposition);
      expect(res.body.equals(bytes)).toBe(true);
    }
  });

  it("download encodes awkward names", async () => {
    const files: Record<string, string> = {
      "naïve résumé (v2).typ": "n",
      "日本.typ": "j",
      'a"b.typ': "q",
      "it's*.typ": "s",
    };
    const D = createProject(server, db, owner, files, { name: "Names" });
    const cases: [string, string, string][] = [
      [
        "naïve résumé (v2).typ",
        `attachment; filename="na_ve r_sum_ (v2).typ"; filename*=UTF-8''na%C3%AFve%20r%C3%A9sum%C3%A9%20%28v2%29.typ`,
        "n",
      ],
      [
        "日本.typ",
        `attachment; filename="__.typ"; filename*=UTF-8''%E6%97%A5%E6%9C%AC.typ`,
        "j",
      ],
      ['a"b.typ', `attachment; filename="ab.typ"; filename*=UTF-8''a%22b.typ`, "q"],
      ["it's*.typ", `attachment; filename="it's*.typ"; filename*=UTF-8''it%27s%2A.typ`, "s"],
    ];
    for (const [name, disposition, body] of cases) {
      const res = await request(server, "GET", `/api/projects/${D}/download/` + encodeURIComponent(name), {
        cookie: await authCookie(owner),
      });
      expect(res.status).toBe(200);
      expect(res.headers["content-disposition"]).toBe(disposition);
      expect(res.text).toBe(body);
    }
  });

  it("download of a missing file is 404", async () => {
    const res = await request(server, "GET", `/api/projects/${V}/download/nope.typ`, {
      cookie: await authCookie(owner),
    });
    expect(res.status).toBe(404);
    expect(res.json()).toEqual({ error: "File not found" });
  });
});

describe("access", () => {
  it("a read collaborator can use both routes", async () => {
    const rd = createUser(db, "Reader");
    addCollaborator(db, V, rd, "read");
    const cookie = await authCookie(rd);
    const a = await request(server, "GET", `/api/projects/${V}/files-all`, { cookie });
    expect(a.status).toBe(200);
    const b = await request(server, "GET", `/api/projects/${V}/download/main.typ`, { cookie });
    expect(b.status).toBe(200);
  });
});
