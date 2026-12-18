// Zip export and import (D-312, D-313). Rust-only: Node v2 has neither route, so every row skips on Node (D-303).
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { mkdirSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { authCookie } from "../../src/auth.js";
import {
  addCollaborator,
  createGuest,
  createProject,
  createUser,
  openDb,
  projectDir,
  type Db,
} from "../../src/db.js";
import { request, type Res } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import { connect, serverText, syncDoc, until, updateFrame, type WsConn } from "../../src/ws.js";
import { makeZip, readZip, type ZipEntry } from "../../src/zip.js";

const MIB = 1024 * 1024;
const PNG10 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);

let server: TestServer;
let db: Db;
let owner: string;
let cookie: string;
const conns: WsConn[] = [];

beforeAll(async () => {
  if (TARGET === "node") return;
  server = await startServer({ env: { YJS_SAVE_DEBOUNCE_MS: "60000", YJS_GC_MS: "60000" } });
  db = openDb(server);
  owner = createUser(db, "Owner");
  cookie = await authCookie(owner);
}, 90_000);

afterAll(async () => {
  for (const c of conns) c.terminate();
  db?.close();
  if (TARGET !== "node") await stopAll();
});

const projectCount = (): number => (db.prepare("SELECT count(*) AS n FROM projects").get() as { n: number }).n;
const dirCount = (): number => readdirSync(join(server.dataDir, "projects")).length;

function importZip(
  body: Buffer | string,
  opts: { query?: string; cookie?: string; type?: string | null; headers?: Record<string, string> } = {},
): Promise<Res> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.type !== null) headers["content-type"] = opts.type ?? "application/zip";
  return request(server, "POST", `/api/projects/import-zip${opts.query ?? ""}`, {
    cookie: opts.cookie ?? cookie,
    headers,
    body,
  });
}

interface ProjectJson {
  id: string;
  name: string;
  mainFile: string;
  files: { path: string; isDirectory: boolean; sizeBytes: number }[];
}

async function projectOf(id: string, c: string = cookie): Promise<ProjectJson> {
  const res = await request(server, "GET", `/api/projects/${id}`, { cookie: c });
  expect(res.status).toBe(200);
  return res.json<ProjectJson>();
}

const onDisk = (id: string, path: string): Buffer => readFileSync(join(projectDir(server, id), path));

describe.skipIf(TARGET === "node")("zip export (D-312)", () => {
  it("exports every file with its bytes and every folder", async () => {
    const id = createProject(
      server,
      db,
      owner,
      { "main.typ": "= Hi\n", "img/logo.png": PNG10, "deep/er/note.txt": "n", "ünï.typ": "u" },
      { name: "Export me" },
    );
    mkdirSync(join(projectDir(server, id), "empty"));
    const res = await request(server, "GET", `/api/projects/${id}/zip`, { cookie });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/zip");
    const z = readZip(res.body);
    expect([...z.keys()].sort()).toEqual(
      ["deep/", "deep/er/", "deep/er/note.txt", "empty/", "img/", "img/logo.png", "main.typ", "ünï.typ"].sort(),
    );
    expect(z.get("main.typ")?.toString()).toBe("= Hi\n");
    expect(z.get("img/logo.png")?.equals(PNG10)).toBe(true);
    expect(z.get("ünï.typ")?.toString()).toBe("u");
    expect(z.get("empty/")).toBeNull();
    expect([...z.keys()]).toEqual([...z.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  });

  it("names the download after the sanitized project name", async () => {
    const cases: [string, string][] = [
      ["My essay", `attachment; filename="My essay.zip"; filename*=UTF-8''My%20essay.zip`],
      ["a/b:c", `attachment; filename="a_b_c.zip"; filename*=UTF-8''a_b_c.zip`],
      ["日本", `attachment; filename="__.zip"; filename*=UTF-8''__.zip`],
    ];
    for (const [name, disposition] of cases) {
      const id = createProject(server, db, owner, { "main.typ": "x" }, { name });
      const res = await request(server, "GET", `/api/projects/${id}/zip`, { cookie });
      expect(res.status).toBe(200);
      expect([name, res.headers["content-disposition"]]).toEqual([name, disposition]);
    }
  });

  it("puts a dirty open document's live text in the archive", async () => {
    const id = createProject(server, db, owner, { "main.typ": "base" });
    const conn = connect(server, id, "main.typ", { cookie });
    conns.push(conn);
    const doc = syncDoc(await conn.next("sync", { ms: 10_000 }));
    const before = Y.encodeStateVector(doc);
    doc.getText("content").insert(0, "LIVE ");
    conn.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before), { seq: 1 }));
    await until(async () => (await serverText(server, id, "main.typ", { cookie })).includes("LIVE"), "server holds text");
    const res = await request(server, "GET", `/api/projects/${id}/zip`, { cookie });
    expect(res.status).toBe(200);
    expect(readZip(res.body).get("main.typ")?.toString()).toBe("LIVE base");
  });

  it("lets a viewer export and refuses a stranger and an anonymous caller", async () => {
    const id = createProject(server, db, owner, { "main.typ": "= V" });
    const viewer = createUser(db, "Viewer");
    addCollaborator(db, id, viewer, "read");
    const stranger = createUser(db, "Stranger");
    const ok = await request(server, "GET", `/api/projects/${id}/zip`, { cookie: await authCookie(viewer) });
    expect(ok.status).toBe(200);
    expect(readZip(ok.body).get("main.typ")?.toString()).toBe("= V");
    const status = await request(server, "GET", `/api/projects/${id}/download/main.typ`, {
      cookie: await authCookie(stranger),
    });
    const no = await request(server, "GET", `/api/projects/${id}/zip`, { cookie: await authCookie(stranger) });
    expect(no.status).toBe(status.status);
    expect(no.json()).toEqual(status.json());
    expect((await request(server, "GET", `/api/projects/${id}/zip`)).status).toBe(401);
  });
});

describe.skipIf(TARGET === "node")("zip import (D-313)", () => {
  for (const method of ["store", "deflate"] as const) {
    it(`turns a ${method} zip into a project with the same bytes`, async () => {
      const text = "= Hello\n".repeat(50);
      const zip = makeZip(
        [
          { name: "main.typ", data: text },
          { name: "img/logo.png", data: PNG10 },
          { name: "empty-dir/", dir: true },
          { name: "a/b/c.txt", data: "c" },
        ],
        { method },
      );
      const res = await importZip(zip, { query: "?name=Mine" });
      expect(res.status).toBe(201);
      const created = res.json<{ id: string; name: string; mainFile: string; ownerId: string }>();
      expect(created.name).toBe("Mine");
      expect(created.mainFile).toBe("main.typ");
      expect(created.ownerId).toBe(owner);
      const p = await projectOf(created.id);
      expect(p.files.map((f) => f.path).sort()).toEqual(["a", "a/b", "a/b/c.txt", "img", "img/logo.png", "main.typ"]);
      expect(onDisk(created.id, "main.typ").toString()).toBe(text);
      expect(onDisk(created.id, "img/logo.png").equals(PNG10)).toBe(true);
      expect(onDisk(created.id, "a/b/c.txt").toString()).toBe("c");
      const rows = db
        .prepare("SELECT path, is_directory, size_bytes FROM project_files WHERE project_id = ? ORDER BY path")
        .all(created.id);
      expect(rows).toEqual([
        { path: "a", is_directory: 1, size_bytes: 0 },
        { path: "a/b", is_directory: 1, size_bytes: 0 },
        { path: "a/b/c.txt", is_directory: 0, size_bytes: 1 },
        { path: "img", is_directory: 1, size_bytes: 0 },
        { path: "img/logo.png", is_directory: 0, size_bytes: 10 },
        { path: "main.typ", is_directory: 0, size_bytes: text.length },
      ]);
    });
  }

  it("strips a single top folder and names the project after it; ?name wins", async () => {
    const zip = makeZip([
      { name: "Thesis/", dir: true },
      { name: "Thesis/main.typ", data: "= T" },
      { name: "Thesis/ch/one.typ", data: "1" },
    ]);
    const res = await importZip(zip);
    expect(res.status).toBe(201);
    const a = res.json<{ id: string; name: string; mainFile: string }>();
    expect([a.name, a.mainFile]).toEqual(["Thesis", "main.typ"]);
    expect((await projectOf(a.id)).files.map((f) => f.path).sort()).toEqual(["ch", "ch/one.typ", "main.typ"]);
    const named = await importZip(zip, { query: `?name=${encodeURIComponent("  Other  ")}` });
    expect(named.json<{ name: string }>().name).toBe("Other");
    const blank = await importZip(zip, { query: "?name=%20%20" });
    expect(blank.json<{ name: string }>().name).toBe("Thesis");
    const plain = await importZip(makeZip([{ name: "main.typ", data: "x" }, { name: "b.txt", data: "y" }]));
    expect(plain.json<{ name: string }>().name).toBe("Imported project");
    const two = await importZip(makeZip([{ name: "a/main.typ", data: "x" }, { name: "b/c.txt", data: "y" }]));
    const tp = await projectOf(two.json<{ id: string }>().id);
    expect(tp.name).toBe("Imported project");
    expect(tp.files.map((f) => f.path).sort()).toEqual(["a", "a/main.typ", "b", "b/c.txt"]);
  });

  it("picks main.typ at the root, else the shallowest .typ by byte order", async () => {
    const cases: [ZipEntry[], string][] = [
      [[{ name: "z/deep/x.typ", data: "1" }, { name: "main.typ", data: "2" }, { name: "a.typ", data: "3" }], "main.typ"],
      [[{ name: "d/deep/x.typ", data: "1" }, { name: "e/b.typ", data: "2" }, { name: "d/a.typ", data: "3" }], "d/a.typ"],
      [[{ name: "b.typ", data: "1" }, { name: "B.typ", data: "2" }, { name: "x.txt", data: "3" }], "B.typ"],
    ];
    for (const [entries, main] of cases) {
      const res = await importZip(makeZip(entries));
      expect(res.status).toBe(201);
      expect(res.json<{ mainFile: string }>().mainFile).toBe(main);
    }
    const none = await importZip(makeZip([{ name: "a.txt", data: "1" }]));
    expect([none.status, none.json()]).toEqual([400, { error: "The archive has no .typ file" }]);
    const empty = await importZip(makeZip([{ name: "only/", dir: true }]));
    expect([empty.status, empty.json()]).toEqual([400, { error: "The archive has no files" }]);
  });

  it("refuses traversal names and leaves no project row or directory", async () => {
    const before = [projectCount(), dirCount()];
    for (const name of ["../x.typ", "/x.typ", "C:/x.typ", "a/../b.typ"]) {
      const res = await importZip(makeZip([{ name: "main.typ", data: "ok" }, { name, data: "bad" }]));
      expect([name, res.status, res.json()]).toEqual([name, 400, { error: `Invalid path in archive: ${name}` }]);
    }
    const dup = await importZip(makeZip([{ name: "a.typ", data: "1" }, { name: "a.typ", data: "2" }]));
    expect([dup.status, dup.json()]).toEqual([400, { error: "Duplicate path in archive: a.typ" }]);
    const clash = await importZip(makeZip([{ name: "a", data: "1" }, { name: "a/b.typ", data: "2" }]));
    expect([clash.status, clash.json()]).toEqual([400, { error: "Duplicate path in archive: a" }]);
    expect([projectCount(), dirCount()]).toEqual(before);
  });

  it("skips symlink entries, __MACOSX and .DS_Store", async () => {
    const res = await importZip(
      makeZip([
        { name: "main.typ", data: "= x" },
        { name: "link.typ", data: "/etc/passwd", mode: 0o120777 },
        { name: "__MACOSX/._main.typ", data: "junk" },
        { name: "sub/.DS_Store", data: "junk" },
        { name: ".DS_Store", data: "junk" },
        { name: "sub/keep.txt", data: "k" },
      ]),
    );
    expect(res.status).toBe(201);
    const p = await projectOf(res.json<{ id: string }>().id);
    expect(p.files.map((f) => f.path).sort()).toEqual(["main.typ", "sub", "sub/keep.txt"]);
  });

  it("refuses what is not a zip, the wrong content type and a cross-site request", async () => {
    const before = [projectCount(), dirCount()];
    const junk = await importZip("this is not a zip archive");
    expect([junk.status, junk.json()]).toEqual([400, { error: "Not a zip archive" }]);
    const wrong = await importZip(makeZip([{ name: "main.typ", data: "x" }]), { type: "text/plain" });
    expect([wrong.status, wrong.json()]).toEqual([415, { error: "Expected a zip archive" }]);
    const none = await importZip(makeZip([{ name: "main.typ", data: "x" }]), { type: null });
    expect(none.status).toBe(415);
    for (const type of ["application/x-zip-compressed", "application/octet-stream"]) {
      expect((await importZip(makeZip([{ name: "main.typ", data: "x" }]), { type })).status).toBe(201);
    }
    const cross = await importZip(makeZip([{ name: "main.typ", data: "x" }]), {
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect([cross.status, cross.json()]).toEqual([403, { error: "Cross-site request refused" }]);
    expect((await request(server, "POST", "/api/projects/import-zip", { headers: { "content-type": "application/zip" }, body: "x" })).status).toBe(401);
    expect(projectCount()).toBe(before[0]! + 2);
  });

  it("answers 413 for too many entries", async () => {
    const entries: ZipEntry[] = Array.from({ length: 2001 }, (_, i) => ({ name: `f${i}.txt`, data: "" }));
    const before = projectCount();
    const res = await importZip(makeZip(entries, { method: "store" }));
    expect([res.status, res.json()]).toEqual([413, { error: "Too many files in the archive" }]);
    expect(projectCount()).toBe(before);
  });

  it("refuses a deflate bomb by its decompressed size", async () => {
    const zip = makeZip([{ name: "main.typ", data: "x" }, { name: "big.bin", data: Buffer.alloc(30 * MIB) }]);
    expect(zip.length).toBeLessThan(MIB);
    const before = projectCount();
    const res = await importZip(zip);
    expect(res.status).toBe(413);
    expect(projectCount()).toBe(before);
  });

  it("holds a guest to the guest file size and leaves no project", async () => {
    const g = createGuest(db);
    const gc = await authCookie(g);
    const zip = makeZip([{ name: "main.typ", data: "x" }, { name: "big.bin", data: Buffer.alloc(5 * MIB + 1, 7) }]);
    const res = await importZip(zip, { cookie: gc });
    expect(res.status).toBe(413);
    expect(res.json<{ code: string }>().code).toBe("guest_file_limit");
    expect((db.prepare("SELECT count(*) AS n FROM projects WHERE owner_id = ?").get(g) as { n: number }).n).toBe(0);
    const ok = await importZip(makeZip([{ name: "main.typ", data: "x" }]), { cookie: gc });
    expect(ok.status).toBe(201);
  });

  it("gives a guest at the project limit the create_project answer", async () => {
    const g = createGuest(db);
    for (let i = 0; i < 20; i++) createProject(server, db, g, { "main.typ": "= Hello" });
    const res = await importZip(makeZip([{ name: "main.typ", data: "x" }]), { cookie: await authCookie(g) });
    expect([res.status, res.json()]).toEqual([403, { error: "Sign in to create more documents", code: "guest_limit" }]);
    expect((db.prepare("SELECT count(*) AS n FROM projects WHERE owner_id = ?").get(g) as { n: number }).n).toBe(20);
  });

  it("round-trips: an export of an imported project has the same names and bytes", async () => {
    const files: Record<string, Buffer> = {
      "main.typ": Buffer.from("= RT\n"),
      "img/logo.png": PNG10,
      "deep/er/n.txt": Buffer.from("n"),
    };
    const entries: ZipEntry[] = [
      ...Object.entries(files).map(([name, data]) => ({ name, data })),
      { name: "empty/", dir: true },
    ];
    const created = await importZip(makeZip(entries));
    expect(created.status).toBe(201);
    const id = created.json<{ id: string }>().id;
    const res = await request(server, "GET", `/api/projects/${id}/zip`, { cookie });
    expect(res.status).toBe(200);
    const z = readZip(res.body);
    for (const [name, data] of Object.entries(files)) expect(z.get(name)?.equals(data)).toBe(true);
    expect([...z.keys()].filter((k) => !k.endsWith("/")).sort()).toEqual(Object.keys(files).sort());
    // The empty folder is not kept by the import (folders come from file paths): the dir exists only for files.
    expect(existsSync(join(projectDir(server, id), "empty"))).toBe(false);
  });
});

describe.skipIf(TARGET === "node")("zip export streams from a temp file (D-316)", () => {
  const exportTmp = (): string[] => {
    const dir = join(server.dataDir, ".write-tmp");
    return existsSync(dir) ? readdirSync(dir).filter((n) => n.startsWith("export-") && n.endsWith(".zip")) : [];
  };

  it("round-trips a big project, with a Content-Length equal to the body, and leaves no temp file", async () => {
    const big = Buffer.alloc(6 * MIB);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31 + (i >> 8)) & 0xff;
    const files: Record<string, Buffer | string> = { "main.typ": "= Big\n", "big.bin": big };
    for (let i = 0; i < 300; i++) files[`t/f${i}.txt`] = `file ${i}\n`.repeat(20);
    const id = createProject(server, db, owner, files, { name: "Big export" });
    const res = await request(server, "GET", `/api/projects/${id}/zip`, { cookie });
    expect(res.status).toBe(200);
    expect(res.headers["content-length"]).toBe(String(res.body.length));
    const z = readZip(res.body);
    for (const [name, data] of Object.entries(files)) expect(z.get(name)?.equals(Buffer.from(data))).toBe(true);
    expect(exportTmp()).toEqual([]);
  });

  it("completes two exports started at once with identical entry lists", async () => {
    const files: Record<string, Buffer | string> = { "main.typ": "= Two\n", "a/b.txt": "b" };
    for (let i = 0; i < 50; i++) files[`d/f${i}.txt`] = `x${i}`;
    const id = createProject(server, db, owner, files, { name: "Two at once" });
    // Two different users: one user may run one export at a time (D-323.1).
    const other = createUser(db, "Second exporter");
    addCollaborator(db, id, other, "read");
    const otherCookie = await authCookie(other);
    const [a, b] = await Promise.all([
      request(server, "GET", `/api/projects/${id}/zip`, { cookie }),
      request(server, "GET", `/api/projects/${id}/zip`, { cookie: otherCookie }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect([...readZip(a.body).keys()]).toEqual([...readZip(b.body).keys()]);
    expect(readZip(a.body).size).toBeGreaterThan(50);
    expect(exportTmp()).toEqual([]);
  });
});

describe.skipIf(TARGET === "node")("imports run one at a time (D-318)", () => {
  it("completes three imports started at once with the right files", async () => {
    const mk = (n: number): Buffer =>
      makeZip([
        { name: "main.typ", data: Buffer.from(`= Import ${n}\n`) },
        { name: `d${n}/f.txt`, data: Buffer.from(`file ${n}`) },
      ]);
    const res = await Promise.all([1, 2, 3].map((n) => importZip(mk(n), { query: `?name=Par${n}` })));
    expect(res.map((r) => r.status)).toEqual([201, 201, 201]);
    for (const [i, r] of res.entries()) {
      const id = r.json<{ id: string }>().id;
      const p = await projectOf(id);
      expect(p.name).toBe(`Par${i + 1}`);
      expect(onDisk(id, "main.typ").toString()).toBe(`= Import ${i + 1}\n`);
      expect(onDisk(id, `d${i + 1}/f.txt`).toString()).toBe(`file ${i + 1}`);
    }
  });
});

// Opens an export, reads the headers, then pauses the response and keeps the socket open.
function stalledExport(id: string, c: string): Promise<{ status: number; req: ClientRequest }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${server.baseUrl}/api/projects/${id}/zip`, { headers: { cookie: c } }, (res) => {
      res.pause();
      resolve({ status: res.statusCode ?? 0, req });
    });
    req.on("error", () => undefined);
    req.once("error", reject);
    req.end();
  });
}

describe.skipIf(TARGET === "node")("an export holds its slot until sent (D-323)", () => {
  let bigId: string;
  beforeAll(() => {
    const files: Record<string, Buffer> = { "main.typ": Buffer.from("= Big\n") };
    for (let i = 0; i < 6; i++) files[`blob${i}.bin`] = randomBytes(4 * MIB);
    bigId = createProject(server, db, owner, files, { name: "Stalled export" });
  }, 60_000);

  it("refuses a second export by the same user while the first is unread, then admits one after it is gone", async () => {
    const first = await stalledExport(bigId, cookie);
    expect(first.status).toBe(200);
    const second = await request(server, "GET", `/api/projects/${bigId}/zip`, { cookie });
    expect(second.status).toBe(429);
    expect(second.json()).toEqual({ error: "An export is already in progress." });
    first.req.destroy();
    let status = 0;
    for (let i = 0; i < 40 && status !== 200; i++) {
      status = (await request(server, "GET", `/api/projects/${bigId}/zip`, { cookie })).status;
      if (status !== 200) await new Promise((r) => setTimeout(r, 250));
    }
    expect(status).toBe(200);
  }, 60_000);

  it("lets another user export while the first user's export is stalled", async () => {
    const v = createUser(db, "Other exporter");
    addCollaborator(db, bigId, v, "read");
    const vCookie = await authCookie(v);
    const first = await stalledExport(bigId, cookie);
    try {
      expect(first.status).toBe(200);
      const res = await request(server, "GET", `/api/projects/${bigId}/zip`, { cookie: vCookie });
      expect(res.status).toBe(200);
    } finally {
      first.req.destroy();
    }
  }, 60_000);
});

describe.skipIf(TARGET === "node")("import is budgeted and its name limited (D-323)", () => {
  it("refuses a guest whose write budget is spent and leaves nothing", async () => {
    const g = createGuest(db);
    const gc = await authCookie(g);
    const zeros = (n: number): Buffer =>
      makeZip([
        { name: "main.typ", data: "x" },
        ...[0, 1, 2].map((i) => ({ name: `z${n}-${i}.bin`, data: Buffer.alloc(5 * MIB) })),
      ]);
    const first = await importZip(zeros(1), { cookie: gc });
    expect(first.status).toBe(201);
    const del = await request(server, "DELETE", `/api/projects/${first.json<{ id: string }>().id}`, { cookie: gc });
    expect(del.status).toBeLessThan(300);
    const rows = projectCount();
    const dirs = dirCount();
    const second = await importZip(zeros(2), { cookie: gc });
    expect(second.status).toBe(429);
    expect(second.json<{ code: string }>().code).toBe("write_budget");
    expect(projectCount()).toBe(rows);
    expect(dirCount()).toBe(dirs);
  }, 60_000);

  it("limits ?name= to 200 characters", async () => {
    const zip = makeZip([{ name: "main.typ", data: "x" }]);
    const rows = projectCount();
    const long = await importZip(zip, { query: `?name=${"n".repeat(201)}` });
    expect([long.status, long.json()]).toEqual([400, { error: "Name is too long" }]);
    expect(projectCount()).toBe(rows);
    const ok = await importZip(zip, { query: `?name=${"n".repeat(200)}` });
    expect(ok.status).toBe(201);
  });
});

describe.skipIf(TARGET === "node")("export slots cover only the build; imports pay for what they inflate (D-325)", () => {
  it("exports for a third user while two others' exports are stalled", async () => {
    const mk = async (label: string): Promise<{ id: string; cookie: string }> => {
      const u = createUser(db, label);
      const id = createProject(
        server,
        db,
        u,
        { "main.typ": Buffer.from("= Big\n"), "blob.bin": randomBytes(24 * MIB) },
        { name: label },
      );
      return { id, cookie: await authCookie(u) };
    };
    const [a, b, c] = [await mk("Stalled A"), await mk("Stalled B"), await mk("Exporter C")];
    const stalled = [await stalledExport(a.id, a.cookie), await stalledExport(b.id, b.cookie)];
    try {
      expect(stalled.map((s) => s.status)).toEqual([200, 200]);
      const t0 = Date.now();
      const res = await request(server, "GET", `/api/projects/${c.id}/zip`, { cookie: c.cookie });
      expect(res.status).toBe(200);
      expect(Date.now() - t0).toBeLessThan(10_000);
    } finally {
      for (const s of stalled) s.req.destroy();
    }
  }, 90_000);

  it("charges a guest for what a refused archive inflated", async () => {
    const g = createGuest(db);
    const gc = await authCookie(g);
    const bomb = makeZip([{ name: "z.bin", data: Buffer.alloc(25 * MIB) }]);
    const statuses: number[] = [];
    for (let i = 0; i < 5 && statuses.at(-1) !== 429; i++) {
      const r = await importZip(bomb, { cookie: gc });
      statuses.push(r.status);
      if (r.status === 413) expect(r.json<{ code: string }>().code).toBe("guest_file_limit");
      else expect(r.json<{ code: string }>().code).toBe("write_budget");
    }
    expect(statuses.at(-1)).toBe(429);
  }, 60_000);

  it("still imports a normal archive for a signed-in user", async () => {
    const r = await importZip(makeZip([{ name: "main.typ", data: "= Fine\n" }]));
    expect(r.status).toBe(201);
  });
});

// D-326: a small budget so three 12 MiB exports overflow it; 12 MiB of random bytes do not compress, so
// loopback buffers (up to 4 MiB on Linux) cannot absorb an archive.
describe.skipIf(TARGET === "node")("streaming exports: evict the slowest, per-IP share (D-326)", () => {
  const LIMITS = "budget=26214400,per_ip=16777216,protect_ms=2000,evict_below=131072,window_ms=2000";
  let srv: TestServer;
  let sdb: Db;
  let ipSeq = 0;
  const freshIp = (): string => `10.26.${Math.floor(++ipSeq / 250)}.${(ipSeq % 250) + 1}`;

  beforeAll(async () => {
    if (TARGET === "node") return;
    srv = await startServer({ env: { EXPORT_TEST_LIMITS: LIMITS } });
    sdb = openDb(srv);
  }, 90_000);

  afterAll(() => {
    sdb?.close();
  });

  interface Exporter {
    id: string;
    cookie: string;
    ip: string;
    blob: Buffer;
  }

  const mkExporter = async (label: string, ip: string = freshIp()): Promise<Exporter> => {
    const u = createUser(sdb, label);
    const blob = randomBytes(12 * MIB);
    const id = createProject(srv, sdb, u, { "main.typ": Buffer.from("= Big\n"), "blob.bin": blob }, { name: label });
    return { id, cookie: await authCookie(u), ip, blob };
  };

  interface Opened {
    status: number;
    length: number;
    req: ClientRequest;
    res: IncomingMessage;
  }

  // Opens an export from `ip`, reads the headers and pauses the body.
  const openExport = (e: Exporter): Promise<Opened> =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        `${srv.baseUrl}/api/projects/${e.id}/zip`,
        { headers: { cookie: e.cookie, "x-real-ip": e.ip } },
        (res) => {
          res.pause();
          res.on("error", () => undefined);
          resolve({ status: res.statusCode ?? 0, length: Number(res.headers["content-length"] ?? -1), req, res });
        },
      );
      req.on("error", () => undefined);
      req.once("error", reject);
      req.end();
    });

  // Reads the rest of a body (at about `bytesPerSec` when given) until the connection closes.
  const drain = (o: Opened, bytesPerSec?: number): Promise<Buffer> =>
    new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let got = 0;
      const t0 = Date.now();
      o.res.on("data", (c: Buffer) => {
        chunks.push(c);
        got += c.length;
        if (bytesPerSec === undefined) return;
        const ahead = (got / bytesPerSec) * 1000 - (Date.now() - t0);
        if (ahead > 0) {
          o.res.pause();
          setTimeout(() => o.res.resume(), ahead);
        }
      });
      o.res.once("close", () => resolve(Buffer.concat(chunks)));
      o.res.resume();
    });

  const exportOf = (e: Exporter): Promise<Res> =>
    request(srv, "GET", `/api/projects/${e.id}/zip`, { cookie: e.cookie, headers: { "x-real-ip": e.ip } });

  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  it("evicts stalled exports to serve a new one in full", async () => {
    const [s1, s2, v] = [await mkExporter("Stalled 1"), await mkExporter("Stalled 2"), await mkExporter("Victim V")];
    const stalled = [await openExport(s1), await openExport(s2)];
    try {
      expect(stalled.map((s) => s.status)).toEqual([200, 200]);
      await sleep(3000);
      const t0 = Date.now();
      const res = await exportOf(v);
      expect(res.status).toBe(200);
      expect(Date.now() - t0).toBeLessThan(15_000);
      expect(readZip(res.body).get("blob.bin")?.equals(v.blob)).toBe(true);
      const bodies = await Promise.all(stalled.map((s) => drain(s)));
      const short = bodies.map((b, i) => b.length < stalled[i]!.length);
      expect(short).toContain(true);
    } finally {
      for (const s of stalled) s.req.destroy();
    }
  }, 90_000);

  it("keeps a fast honest reader and evicts the stalled one", async () => {
    const [f, s, n] = [await mkExporter("Fast F"), await mkExporter("Stalled S"), await mkExporter("Newcomer N")];
    const fast = await openExport(f);
    const stalled = await openExport(s);
    try {
      expect([fast.status, stalled.status]).toEqual([200, 200]);
      const fastBody = drain(fast, MIB);
      await sleep(3000);
      const res = await exportOf(n);
      expect(res.status).toBe(200);
      expect(readZip(res.body).get("blob.bin")?.equals(n.blob)).toBe(true);
      const fb = await fastBody;
      expect(fb.length).toBe(fast.length);
      expect(readZip(fb).get("blob.bin")?.equals(f.blob)).toBe(true);
      const sb = await drain(stalled);
      expect(sb.length).toBeLessThan(stalled.length);
    } finally {
      fast.req.destroy();
      stalled.req.destroy();
    }
  }, 90_000);

  it("refuses a second export from the same address and serves it from another", async () => {
    const ip = freshIp();
    const [a, b] = [await mkExporter("Same IP A", ip), await mkExporter("Same IP B", ip)];
    const first = await openExport(a);
    try {
      expect(first.status).toBe(200);
      const refused = await exportOf(b);
      expect([refused.status, refused.json()]).toEqual([
        503,
        { error: "Too many exports from this address. Try again shortly." },
      ]);
      const other = await exportOf({ ...b, ip: freshIp() });
      expect(other.status).toBe(200);
      expect(readZip(other.body).get("blob.bin")?.equals(b.blob)).toBe(true);
    } finally {
      first.req.destroy();
    }
  }, 90_000);
});

describe.skipIf(TARGET === "node")("only moving streams are protected; large builds are rate-limited (D-327)", () => {
  // The 2 MiB/s moving floor stands in for the default 32 KiB/s: loopback socket buffers absorb a
  // never-reader's first MiBs, which would otherwise keep its average above a 32 KiB/s floor.
  const LIMITS =
    "budget=26214400,per_ip=16777216,protect_ms=60000,evict_below=131072,window_ms=2000,grace_ms=2000,moving_floor=2097152,large_bytes=1048576";
  let srv: TestServer;
  let sdb: Db;
  let ipSeq = 0;
  const freshIp = (): string => `10.27.${Math.floor(++ipSeq / 250)}.${(ipSeq % 250) + 1}`;
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  beforeAll(async () => {
    if (TARGET === "node") return;
    srv = await startServer({ env: { EXPORT_TEST_LIMITS: LIMITS } });
    sdb = openDb(srv);
  }, 90_000);

  afterAll(() => {
    sdb?.close();
  });

  interface Exporter {
    id: string;
    cookie: string;
    ip: string;
    blob: Buffer;
  }

  const mkExporter = async (label: string, size: number, ip: string = freshIp()): Promise<Exporter> => {
    const u = createUser(sdb, label);
    const blob = randomBytes(size);
    const id = createProject(srv, sdb, u, { "main.typ": Buffer.from("= Big\n"), "blob.bin": blob }, { name: label });
    return { id, cookie: await authCookie(u), ip, blob };
  };

  const exportOf = (e: Exporter): Promise<Res> =>
    request(srv, "GET", `/api/projects/${e.id}/zip`, { cookie: e.cookie, headers: { "x-real-ip": e.ip } });

  // Opens an export, reads the headers and never reads the body.
  const openExport = (e: Exporter): Promise<{ status: number; req: ClientRequest }> =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        `${srv.baseUrl}/api/projects/${e.id}/zip`,
        { headers: { cookie: e.cookie, "x-real-ip": e.ip } },
        (res) => {
          res.pause();
          res.on("error", () => undefined);
          resolve({ status: res.statusCode ?? 0, req });
        },
      );
      req.on("error", () => undefined);
      req.once("error", reject);
      req.end();
    });

  it("serves a victim while never-reading holders restart inside the protection window", async () => {
    const holders = [await mkExporter("Holder 1", 12 * MIB), await mkExporter("Holder 2", 12 * MIB)];
    const victim = await mkExporter("Victim V", 12 * MIB);
    const open: ClientRequest[] = [];
    // Large builds are limited to 4 per hour per user: each holder (own user, own project, own IP)
    // makes 4 attempts (t = 0, 5, 10, 15 s) then keeps the last one open; the victim makes 4 too
    // (t = 3, 8, 13, 18 s), so nobody meets the limit.
    const holder = async (e: Exporter): Promise<void> => {
      let prev: ClientRequest | undefined;
      for (let i = 0; i < 4; i++) {
        prev?.destroy();
        const o = await openExport(e).catch(() => undefined);
        prev = o?.req;
        if (prev) open.push(prev);
        await sleep(5000);
      }
      await sleep(5000);
    };
    const statuses: number[] = [];
    const victimLoop = async (): Promise<void> => {
      await sleep(3000);
      for (let i = 0; i < 4; i++) {
        const res = await exportOf(victim);
        statuses.push(res.status);
        if (res.status === 200) expect(readZip(res.body).get("blob.bin")?.equals(victim.blob)).toBe(true);
        await sleep(5000);
      }
    };
    try {
      await Promise.all([...holders.map(holder), victimLoop()]);
    } finally {
      for (const r of open) r.destroy();
    }
    expect(statuses).toContain(200);
  }, 120_000);

  it("refuses the 5th large export build in an hour and never charges a small one", async () => {
    const big = await mkExporter("Large builder", 2 * MIB);
    for (let i = 0; i < 4; i++) {
      const ok = await exportOf(big);
      expect(ok.status).toBe(200);
      expect(readZip(ok.body).get("blob.bin")?.equals(big.blob)).toBe(true);
    }
    const refused = await exportOf(big);
    expect(refused.status).toBe(429);
    expect(refused.json()).toEqual({ error: "Too many large exports. Try again later.", code: "export_rate" });
    expect(Number(refused.headers["retry-after"])).toBeGreaterThanOrEqual(1);

    const small = await mkExporter("Small builder", 512 * 1024);
    for (let i = 0; i < 6; i++) {
      const res = await exportOf(small);
      expect(res.status).toBe(200);
    }
  }, 120_000);
});
