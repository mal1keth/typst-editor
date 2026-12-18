import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { createProject, openDb, projectDir, type Db } from "../../src/db.js";
import { writeFakeTypst } from "../../src/fake-typst.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

type EnvKey =
  | "TYPST_PACKAGE_PATH"
  | "TYPST_PACKAGE_CACHE_PATH"
  | "HTTPS_PROXY"
  | "HTTP_PROXY"
  | "ALL_PROXY"
  | "NO_PROXY"
  | "https_proxy"
  | "http_proxy"
  | "all_proxy"
  | "no_proxy";

interface Call {
  pid: number;
  cwd: string;
  args: string[];
  env: Record<EnvKey, string | null>;
  packagePathEntries: string[] | null;
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const GONE = { error: "This template is no longer available" };
const MISSING = { error: "Thumbnail not found" };

let T: string;
let L: string;
let CUR: string;
let FONTS: string;
let THUMBS: string;
let server: TestServer;
let db: Db;
let cookie: string;
let ownerId: string;
let png: string;
let failBin: string;
let over: string;
let exact: string;
let hang: string;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - start > timeoutMs) throw new Error("timed out: " + label);
    await sleep(100);
  }
}

function useTypst(src: string): void {
  copyFileSync(src, CUR + ".tmp");
  chmodSync(CUR + ".tmp", 0o755);
  renameSync(CUR + ".tmp", CUR);
}

function readCalls(file: string): Call[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf-8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as Call);
}

function realpathOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function idOf(slug: string): string {
  const row = db.prepare("SELECT id FROM projects WHERE template_slug = ?").get(slug) as
    | { id: string }
    | undefined;
  if (!row) throw new Error("no template " + slug);
  return row.id;
}

function callsFor(slug: string): Call[] {
  const dir = realpathSync(projectDir(server, idOf(slug)));
  return readCalls(L).filter((c) => c.args.length >= 14 && realpathOr(c.args[2]) === dir);
}

function regularFiles(): string[] {
  if (!existsSync(THUMBS)) return [];
  return readdirSync(THUMBS)
    .filter((n) => lstatSync(join(THUMBS, n)).isFile())
    .sort();
}

async function rerender(slug: string): Promise<void> {
  const id = idOf(slug);
  for (const isTemplate of [false, true]) {
    const res = await request(server, "PATCH", "/api/projects/" + id, { cookie, json: { isTemplate } });
    expect(res.status).toBe(200);
  }
}

async function waitNewCall(slug: string, n0: number): Promise<void> {
  await waitFor(() => callsFor(slug).length === n0 + 1, 10000, "new call for " + slug);
}

async function thumb(slug: string): Promise<{ status: number; body: Buffer; text: string; headers: Record<string, string> }> {
  const res = await request(server, "GET", "/api/templates/" + slug + "/thumbnail.png");
  return { status: res.status, body: res.body, text: res.text, headers: res.headers };
}

function startsWithSig(b: Buffer): boolean {
  return PNG_SIG.every((v, i) => b[i] === v);
}

function writeTemplate(slug: string, order: number, files: Record<string, string>, mainFile?: string): void {
  const dir = join(T, "templates", slug);
  mkdirSync(dir, { recursive: true });
  const manifest: Record<string, unknown> = {
    name: slug,
    category: "legal",
    description: "",
    order,
    updated: "2026-12",
  };
  if (mainFile) manifest.mainFile = mainFile;
  writeFileSync(join(dir, "template.json"), JSON.stringify(manifest));
  for (const [p, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), content);
  }
}

beforeAll(async () => {
  T = mkdtempSync(join(tmpdir(), "parity-k3-"));
  L = join(T, "calls.log");
  const mk = (name: string): string => {
    const d = join(T, name);
    mkdirSync(d, { recursive: true });
    return d;
  };
  png = writeFakeTypst(mk("b-png"), { kind: "png" }, { argvLog: L });
  failBin = writeFakeTypst(mk("b-fail"), { kind: "fail", stderr: "error: unknown variable: oops" }, { argvLog: L });
  over = writeFakeTypst(mk("b-over"), { kind: "oversize", bytes: 2 * 1024 * 1024 + 1 }, { argvLog: L });
  exact = writeFakeTypst(mk("b-exact"), { kind: "oversize", bytes: 2 * 1024 * 1024 }, { argvLog: L });
  hang = writeFakeTypst(mk("b-hang"), { kind: "hang" }, { argvLog: L });
  CUR = join(T, "typst");
  useTypst(png);
  FONTS = mk("fonts");

  writeTemplate("args-tpl", 1, { "doc/main.typ": "= Hi\n", "lib.typ": "" }, "doc/main.typ");
  writeTemplate("pkg-main", 2, { "main.typ": '#import "@preview/x:0.1.0": *\n= Hi\n' });
  writeTemplate("pkg-sub", 3, {
    "main.typ": '#include "parts/body.typ"\n',
    "parts/body.typ": '#import "@preview/x:0.1.0": thing\n',
  });
  writeTemplate("big-scan", 4, {
    "main.typ": "= Hi\n",
    "big.typ": "// " + "x".repeat(1024 * 1024) + '\n#import "@preview/x:0.1.0": *\n',
    "notes.txt": '#import "@preview/x:0.1.0"\n',
  });
  writeTemplate("swap-tpl", 5, { "main.typ": "= Swap\n" });

  server = await startServer({
    env: {
      TEMPLATES_DIR: join(T, "templates"),
      TYPST_BIN: CUR,
      TYPST_FONT_DIR: FONTS,
      THUMBNAIL_TIMEOUT_MS: "3000",
      NO_PROXY: "*",
      no_proxy: "*",
    },
  });
  db = openDb(server);
  for (const s of ["args-tpl", "big-scan", "swap-tpl"]) {
    await waitFor(async () => (await thumb(s)).status === 200, 15000, "initial thumbnail " + s);
  }
  await sleep(1000);
  const row = db.prepare("SELECT owner_id FROM projects WHERE template_slug = ?").get("swap-tpl") as {
    owner_id: string;
  };
  ownerId = row.owner_id;
  cookie = await authCookie(ownerId);
  THUMBS = join(server.dataDir, "thumbnails");
});

afterAll(async () => {
  db?.close();
  await stopAll();
  rmSync(T, { recursive: true, force: true });
});

describe("renderThumbnail", () => {
  it("renders with the expected arguments and caches the PNG", async () => {
    const calls = callsFor("args-tpl");
    expect(calls).toHaveLength(1);
    const c = calls[0];
    const dir = realpathSync(projectDir(server, idOf("args-tpl")));
    expect(realpathSync(c.cwd)).toBe(dir);
    expect(c.args).toEqual([
      "compile",
      "--root",
      c.args[2],
      "--font-path",
      c.args[4],
      "--ignore-system-fonts",
      "--format",
      "png",
      "--pages",
      "1",
      "--ppi",
      "50",
      "doc/main.typ",
      c.args[13],
    ]);
    expect(realpathSync(c.args[2])).toBe(dir);
    expect(realpathSync(c.args[4])).toBe(realpathSync(FONTS));
    const tmp = c.args[13];
    expect(realpathSync(dirname(tmp))).toBe(realpathSync(THUMBS));
    expect(basename(tmp)).not.toBe("args-tpl.png");
    expect(basename(tmp)).toMatch(/^\..+\.tmp\.png$/);

    const res = await thumb("args-tpl");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
    expect(res.headers["cache-control"]).toBe("public, max-age=300");
    expect(res.body.equals(readFileSync(join(THUMBS, "args-tpl.png")))).toBe(true);
    expect(startsWithSig(res.body)).toBe(true);
    expect(regularFiles().filter((n) => n.endsWith(".tmp.png"))).toEqual([]);
  });

  it("renders each new template once at start-up", () => {
    for (const s of ["args-tpl", "big-scan", "swap-tpl"]) {
      expect(callsFor(s)).toHaveLength(1);
    }
  });

  it("blocks Typst package loading: both package paths point at one existing, empty directory", async () => {
    const pk = join(THUMBS, ".typst-packages", "preview", "x", "0.1.0");
    mkdirSync(pk, { recursive: true });
    writeFileSync(join(pk, "lib.typ"), "#let x = 1");
    const n0 = callsFor("swap-tpl").length;
    await rerender("swap-tpl");
    await waitNewCall("swap-tpl", n0);
    const calls = callsFor("swap-tpl");
    const c = calls[calls.length - 1];
    expect(typeof c.env.TYPST_PACKAGE_PATH).toBe("string");
    expect(c.env.TYPST_PACKAGE_PATH).not.toBe("");
    expect(c.env.TYPST_PACKAGE_CACHE_PATH).toBe(c.env.TYPST_PACKAGE_PATH);
    expect(c.packagePathEntries).toEqual([]);
  });

  it("denies the child network access through proxy variables", () => {
    const c = callsFor("args-tpl")[0];
    const deny = "http://127.0.0.1:9";
    expect(c.env.HTTPS_PROXY).toBe(deny);
    expect(c.env.HTTP_PROXY).toBe(deny);
    expect(c.env.ALL_PROXY).toBe(deny);
    expect(c.env.https_proxy).toBe(deny);
    expect(c.env.http_proxy).toBe(deny);
    expect(c.env.all_proxy).toBe(deny);
    expect(c.env.NO_PROXY).toBe("");
    expect(c.env.no_proxy).toBe("");
  });

  for (const [where, slug] of [
    ["main.typ", "pkg-main"],
    ["an included .typ in a subfolder", "pkg-sub"],
  ] as const) {
    it("a package import in " + where + " fails the render without running the compiler", async () => {
      expect(callsFor(slug)).toEqual([]);
      const first = await thumb(slug);
      expect(first.status).toBe(404);
      expect(JSON.parse(first.text)).toEqual(MISSING);
      mkdirSync(THUMBS, { recursive: true });
      writeFileSync(join(THUMBS, slug + ".png"), "previous png");
      await rerender(slug);
      await sleep(1500);
      expect(callsFor(slug)).toEqual([]);
      const after = await thumb(slug);
      expect(after.status).toBe(200);
      expect(after.text).toBe("previous png");
    });
  }

  it("does not scan .typ files over 1 MB or other file types", async () => {
    expect(callsFor("big-scan")).toHaveLength(1);
    expect((await thumb("big-scan")).status).toBe(200);
  });

  it("returns false when the compiler exits non-zero, keeping the previous PNG", async () => {
    useTypst(failBin);
    writeFileSync(join(THUMBS, "swap-tpl.png"), "previous png");
    const before = regularFiles();
    const n0 = callsFor("swap-tpl").length;
    await rerender("swap-tpl");
    await waitNewCall("swap-tpl", n0);
    await sleep(1000);
    const res = await thumb("swap-tpl");
    expect(res.status).toBe(200);
    expect(res.text).toBe("previous png");
    expect(regularFiles()).toEqual(before);
  });

  it("rejects an output over MAX_THUMBNAIL_BYTES (2 MiB), keeping the previous PNG", async () => {
    useTypst(over);
    writeFileSync(join(THUMBS, "swap-tpl.png"), "previous png");
    const before = regularFiles();
    const n0 = callsFor("swap-tpl").length;
    await rerender("swap-tpl");
    await waitNewCall("swap-tpl", n0);
    await sleep(1000);
    const res = await thumb("swap-tpl");
    expect(res.status).toBe(200);
    expect(res.text).toBe("previous png");
    expect(regularFiles()).toEqual(before);
  });

  it("accepts an output of exactly MAX_THUMBNAIL_BYTES", async () => {
    useTypst(exact);
    await rerender("swap-tpl");
    await waitFor(async () => (await thumb("swap-tpl")).body.length === 2097152, 10000, "exact-size PNG");
  });

  it("kills the compiler after THUMBNAIL_TIMEOUT_MS even when it ignores SIGTERM, keeping the previous PNG", async () => {
    useTypst(hang);
    writeFileSync(join(THUMBS, "swap-tpl.png"), "previous png");
    const before = regularFiles();
    const n0 = callsFor("swap-tpl").length;
    await rerender("swap-tpl");
    await waitNewCall("swap-tpl", n0);
    const calls = callsFor("swap-tpl");
    const pid = calls[calls.length - 1].pid;
    await sleep(500);
    expect(() => process.kill(pid, 0)).not.toThrow();
    await waitFor(
      () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      },
      12000,
      "killed",
    );
    const res = await thumb("swap-tpl");
    expect(res.text).toBe("previous png");
    expect(regularFiles()).toEqual(before);

    useTypst(png);
    await rerender("swap-tpl");
    await waitFor(async () => startsWithSig((await thumb("swap-tpl")).body), 10000, "queue not stuck");
  });

  it("returns false and leaves no file when the binary is missing", async () => {
    rmSync(CUR);
    rmSync(join(THUMBS, "swap-tpl.png"), { force: true });
    const n0 = readCalls(L).length;
    await rerender("swap-tpl");
    await sleep(2000);
    const res = await thumb("swap-tpl");
    expect(res.status).toBe(404);
    expect(JSON.parse(res.text)).toEqual(MISSING);
    expect(readCalls(L).length).toBe(n0);
    const files = regularFiles();
    expect(files).not.toContain("swap-tpl.png");
    expect(files.filter((n) => n.endsWith(".tmp.png"))).toEqual([]);
    const health = await request(server, "GET", "/api/health");
    expect(health.status).toBe(200);
    useTypst(png);
  });
});

describe("GET /api/templates/:slug/thumbnail.png", () => {
  it("thumbnail route: 200 image/png when cached, 404 otherwise", async () => {
    createProject(server, db, ownerId, { "main.typ": "= R" }, {
      isTemplate: true,
      templateSlug: "route-thumb",
      templateCategory: "legal",
    });
    const first = await thumb("route-thumb");
    expect(first.status).toBe(404);
    expect(JSON.parse(first.text)).toEqual(MISSING);
    mkdirSync(THUMBS, { recursive: true });
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    writeFileSync(join(THUMBS, "route-thumb.png"), bytes);
    const res = await thumb("route-thumb");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
    expect(res.headers["cache-control"]).toBe("public, max-age=300");
    expect(res.body.equals(bytes)).toBe(true);
  });

  it("is 404 for unknown, hidden and invalid slugs, even with a PNG on disk", async () => {
    createProject(server, db, ownerId, { "main.typ": "= H" }, {
      isTemplate: false,
      templateSlug: "hidden-thumb",
      templateCategory: "legal",
    });
    mkdirSync(THUMBS, { recursive: true });
    writeFileSync(join(THUMBS, "hidden-thumb.png"), "png");
    writeFileSync(join(THUMBS, "orphan.png"), "png");
    for (const s of ["hidden-thumb", "orphan", "legal", "Bad"]) {
      const res = await thumb(s);
      expect(res.status).toBe(404);
      expect(JSON.parse(res.text)).toEqual(GONE);
    }
    const raw = await request(server, "GET", "/api/templates/..%2Fthumbnails%2Forphan/thumbnail.png");
    expect(raw.status).toBe(404);
  });
});
