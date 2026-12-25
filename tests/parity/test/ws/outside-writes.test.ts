// Outside writes reach the live document (D-300, D-301). A PUT, a file creation and a GitHub pull
// (manual or auto) flush the open documents of the path under the project guard, write the disk, then
// reload those documents from it: every open tab receives an incremental update to the written text, and
// no document writes its pre-write text back. The raw sockets here speak protocol v2; the web client
// rows speak v3.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createProject, projectDir, type Db } from "../../src/db.js";
import { startGithubMock, type GithubMock } from "../../src/github-mock.js";
import { historyDiffs } from "../../src/history.js";
import { request } from "../../src/http.js";
import { type TestServer } from "../../src/server.js";
import { closeClients, edit, loadWebClient, openClient, shim, type Client } from "../../src/web-client.js";
import { SLOW, startWorld, timerEnv } from "../../src/world.js";
import { connect, docText, insertAndSend, serverText, syncDoc, until, type WsConn } from "../../src/ws.js";
import { connectV3 } from "../../src/ws3.js";
import { FakeGithub, gitBlobSha } from "../github/fake-github.js";

const FILE_DELETED = { code: 1008, reason: "This file was deleted" };

let mock: GithubMock;
let fake: FakeGithub;
let server: TestServer;
let db: Db;
let owner: string;
let cookie: string;

beforeAll(async () => {
  mock = await startGithubMock();
  fake = new FakeGithub(mock);
  // A document stays dirty until something flushes or drops it.
  ({ server, db, ownerId: owner, cookie } = await startWorld({ env: { ...timerEnv(SLOW), GITHUB_API_URL: mock.apiUrl } }));
  db.prepare("UPDATE users SET github_access_token = 'gho_outside_writes' WHERE id = ?").run(owner);
}, 90_000);

/** An open tab: its socket and the Y.Doc it keeps in step with what the server sent. */
interface Tab {
  conn: WsConn;
  doc: Y.Doc;
  seen: number;
}

async function open(projectId: string, file = "main.typ"): Promise<Tab> {
  const conn = connect(server, projectId, file, { cookie });
  const sync = await conn.next("sync", { ms: 10_000 });
  return { conn, doc: syncDoc(sync), seen: conn.messages.indexOf(sync) + 1 };
}

/** Applies the updates the tab received since the last call; returns its text. */
function catchUp(t: Tab): string {
  for (; t.seen < t.conn.messages.length; t.seen++) {
    const m = t.conn.messages[t.seen];
    if (m?.type === "update") Y.applyUpdate(t.doc, new Uint8Array(m.data ?? []));
  }
  return docText(t.doc);
}

/** Inserts `text` at 0 in the tab's doc and waits until the server holds the result. */
async function type(projectId: string, t: Tab, text: string, seq: number, file = "main.typ"): Promise<void> {
  insertAndSend(t.conn, t.doc, 0, text, { seq });
  const want = docText(t.doc);
  await until(async () => (await serverText(server, projectId, file, { cookie })) === want, `server holds ${want}`);
}

const disk = (projectId: string, file = "main.typ") => readFileSync(join(projectDir(server, projectId), file), "utf8");
const put = (projectId: string, content: string, file = "main.typ") =>
  request(server, "PUT", `/api/projects/${projectId}/files/${file}`, { cookie, json: { content } });
const download = (projectId: string, file = "main.typ") =>
  request(server, "GET", `/api/projects/${projectId}/download/${file}`, { cookie });

/** A project with `files`, linked to a GitHub repository that has these commits. `synced`: it last pulled the first. */
function linked(repo: string, commits: Record<string, string>[], files: Record<string, string>, synced = false): string {
  fake.addRepo(repo);
  const [first] = commits.map((c) => fake.commit(repo, "main", c));
  const github = { githubRepoFullName: repo, githubBranch: "main", githubLastSyncSha: synced ? first : undefined };
  return createProject(server, db, owner, files, { name: repo, ...github });
}
/** POSTs a project's `pull` or `auto-pull`. */
const pull = (projectId: string, how = "pull") =>
  request(server, "POST", `/api/github/projects/${projectId}/github/${how}`, { cookie });

describe("PUT reaches the open document (D-300/D-301)", () => {
  it("a clean synced document takes the PUT text, on disk and after a download", async () => {
    const p = createProject(server, db, owner, { "main.typ": "base" });
    const tab = await open(p);
    const after = tab.conn.messages.length;
    expect((await put(p, "put text")).status).toBe(200);
    await tab.conn.next("update", { after, ms: 5000 });
    await until(() => catchUp(tab) === "put text", "the tab holds the PUT text");
    expect(disk(p)).toBe("put text");
    expect((await download(p)).text).toBe("put text");
    expect(disk(p)).toBe("put text");
  });

  it("a dirty document is flushed into history first, then replaced by the PUT text", async () => {
    const p = createProject(server, db, owner, { "main.typ": "base" });
    const tab = await open(p);
    await type(p, tab, "LIVE ", 1);
    expect((await put(p, "put text")).status).toBe(200);
    expect(disk(p)).toBe("put text");
    // The PUT's own entry is there when it answers; the flush's may come later.
    expect(historyDiffs(db, p, "edit").join("\n")).toContain("-LIVE base");
    await until(() => catchUp(tab) === "put text", "the tab holds the PUT text");
    expect(await serverText(server, p, "main.typ", { cookie })).toBe("put text");
    await until(() => historyDiffs(db, p, "edit").length >= 2, "two edit history entries");
    const diffs = historyDiffs(db, p, "edit");
    expect(diffs.some((d) => d.includes("+LIVE base"))).toBe(true);
    expect(diffs.some((d) => d.includes("-LIVE base") && d.includes("+put text"))).toBe(true);
    expect((await download(p)).text).toBe("put text");
    expect(disk(p)).toBe("put text");
  });

  it("a second tab converges too, and typing on it lands in the new text", async () => {
    const p = createProject(server, db, owner, { "main.typ": "base" });
    const first = await open(p);
    const second = await open(p);
    expect((await put(p, "put text")).status).toBe(200);
    await until(() => catchUp(first) === "put text", "the first tab holds the PUT text");
    await until(() => catchUp(second) === "put text", "the second tab holds the PUT text");
    await type(p, second, "X", 1);
    expect(await serverText(server, p, "main.typ", { cookie })).toBe("Xput text");
  });

  it("a CRLF file PUT with LF content keeps CRLF on disk and the tab's text is LF", async () => {
    const p = createProject(server, db, owner, { "main.typ": "a\r\nb\r\n" });
    const tab = await open(p);
    expect(catchUp(tab)).toBe("a\nb\n");
    expect((await put(p, "x\ny\n")).status).toBe(200);
    await until(() => catchUp(tab) === "x\ny\n", "the tab holds the LF text");
    expect(disk(p)).toBe("x\r\ny\r\n");
  });
});

describe("creating a file reaches a tab open on the missing path (D-301)", () => {
  it("the tab's document ends with the created content", async () => {
    const p = createProject(server, db, owner, { "main.typ": "base" });
    const tab = await open(p, "new.typ");
    expect(catchUp(tab)).toBe("");
    const res = await request(server, "POST", `/api/projects/${p}/files`, {
      cookie,
      json: { path: "new.typ", content: "created" },
    });
    expect(res.status).toBe(201);
    await until(() => catchUp(tab) === "created", "the tab holds the created content");
    expect(disk(p, "new.typ")).toBe("created");
  });
});

describe("outside writes reach the web client (protocol v3)", () => {
  beforeAll(async () => {
    await loadWebClient();
  });
  afterEach(() => {
    closeClients();
    shim.reset();
  });

  const textOf = (c: Client) => c.collab.ytext.toString();
  async function openWeb(projectId: string): Promise<Client> {
    const c = openClient(server, projectId, { cookie });
    await until(() => c.collab.connected && textOf(c) === disk(projectId), "the tab is synced");
    return c;
  }
  /** Every tab, the server and the disk (after a download, which saves) hold `want`. */
  async function allHold(projectId: string, tabs: Client[], want: string): Promise<void> {
    for (const t of tabs) await until(() => textOf(t) === want, `a tab holds ${want}`);
    await until(async () => (await serverText(server, projectId, "main.typ", { cookie })) === want, `server: ${want}`);
    expect((await download(projectId)).text).toBe(want);
    expect(disk(projectId)).toBe(want);
  }

  const outsideWrites: { name: string; run: (repo: string, content: string) => Promise<[string, () => Promise<void>]> }[] = [
    {
      name: "PUT",
      run: async (_repo, content) => {
        const p = createProject(server, db, owner, { "main.typ": "one two three" });
        return [p, async () => expect((await put(p, content)).status).toBe(200)];
      },
    },
    {
      name: "GitHub pull",
      run: async (repo, content) => {
        const p = linked(repo, [{ "main.typ": content }], { "main.typ": "one two three" });
        return [p, async () => expect((await pull(p)).status).toBe(200)];
      },
    },
  ];

  for (const [n, { name, run }] of outsideWrites.entries()) {
    it(`${name}: two web clients, a v2 tab and a bare v3 socket get the new text, and typing afterwards keeps tabs, server and disk equal`, async () => {
      const [p, write] = await run(`octo/ow-web-${n}`, "a new text");
      const first = await openWeb(p);
      const second = await openWeb(p);
      const v2 = await open(p);
      const v3 = connectV3(server, p, "main.typ", { cookie });
      await v3.next("sync");
      await write();
      await v3.next("update"); // connectV3 fails the run when text comes as JSON
      for (const t of [first, second]) await until(() => textOf(t) === "a new text", "the tab shows the new text");
      await until(() => catchUp(v2) === "a new text", "the v2 tab shows the new text");
      edit(first.collab, 0, 1, "Quite a");
      await allHold(p, [first, second], "Quite a new text");
      edit(second.collab, 16, 16, "!");
      await allHold(p, [first, second], "Quite a new text!");
      await until(() => catchUp(v2) === "Quite a new text!", "the v2 tab follows");
      expect(first.replaced).toEqual([]);
    });

    it(`${name}: a second outside write right after the first leaves the tab with the second text`, async () => {
      const [p, write] = await run(`octo/ow-web-twice-${n}`, "a new text");
      const tab = await openWeb(p);
      await write();
      expect((await put(p, "one second text")).status).toBe(200);
      await allHold(p, [tab], "one second text");
      edit(tab.collab, 15, 15, "!");
      await allHold(p, [tab], "one second text!");
    });

    it(`${name}: an edit the tab had not sent yet survives the write, once`, async () => {
      const [p, write] = await run(`octo/ow-web-unsent-${n}`, "ONE two three");
      const tab = await openWeb(p);
      // Holds the client's frames back, so the write reaches the server first.
      const socket = tab.collab.ws!;
      const send = socket.send.bind(socket);
      const waiting: Parameters<typeof send>[] = [];
      socket.send = (...args) => void waiting.push(args);
      edit(tab.collab, 13, 13, " four");
      await until(() => waiting.length > 0, "the tab tried to send its edit");
      await write();
      await until(() => textOf(tab) === "ONE two three four", "the tab merged the write with its edit");
      socket.send = send;
      for (const args of waiting) send(...args);
      await allHold(p, [tab], "ONE two three four");
    });
  }
});

describe("GitHub pulls reach the open documents (D-301)", () => {
  it("a pull over a dirty document: the tab and the disk hold the remote text", async () => {
    const p = linked("octo/ow-pull", [{ "main.typ": "= Remote\n" }], { "main.typ": "base" });
    const tab = await open(p);
    await type(p, tab, "LOCAL ", 1);
    const res = await pull(p);
    expect(res.status).toBe(200);
    await until(() => catchUp(tab) === "= Remote\n", "the tab holds the remote text");
    expect(disk(p)).toBe("= Remote\n");
    expect((await download(p)).text).toBe("= Remote\n");
    expect(disk(p)).toBe("= Remote\n");
    await until(() => historyDiffs(db, p, "github_pull").length > 0, "a github_pull entry");
    expect(historyDiffs(db, p, "edit").join("\n")).toContain("LOCAL base");
  });

  it("an incremental auto-pull that deletes an open file closes its tab and the file stays absent", async () => {
    const both = { "main.typ": "m\n", "old.typ": "old\n" };
    const p = linked("octo/ow-auto", [both, { "main.typ": "m\n" }], both, true);
    const tab = await open(p, "old.typ");
    const res = await pull(p, "auto-pull");
    expect(res.status).toBe(200);
    expect(res.json<{ pulled: boolean }>().pulled).toBe(true);
    expect(await tab.conn.closed).toEqual(FILE_DELETED);
    expect((await request(server, "GET", `/api/projects/${p}/files-all`, { cookie })).status).toBe(200);
    expect(existsSync(join(projectDir(server, p), "old.typ"))).toBe(false);
  });
});

describe("a failed pull leaves the open documents as they were (D-319)", () => {
  /** Fails every request for the blob of `content` until cleared. */
  const failBlob = (content: string) =>
    fake.failOn("GET", new RegExp(`/git/blobs/${gitBlobSha(content)}$`), 500, "blob unavailable");
  const filesAll = async (projectId: string) =>
    (await request(server, "GET", `/api/projects/${projectId}/files-all`, { cookie })).json<{
      files: { path: string; content: string }[];
    }>().files;
  const syncSha = (projectId: string) =>
    (db.prepare("SELECT github_last_sync_sha AS s FROM projects WHERE id = ?").get(projectId) as { s: string | null }).s;
  // Five files sorted before main.typ: its blob is requested only after earlier ones finished.
  const fillers = Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`b${i}.typ`, `= Filler ${i}\n`]));

  it("a full pull failing on an open file's blob keeps the tab's text, on disk and in files-all", async () => {
    const p = linked("octo/ow-fail", [{ "main.typ": "= Remote fail\n", ...fillers }], { "main.typ": "base" });
    const tab = await open(p);
    await type(p, tab, "UNSAVED ", 1);
    const after = tab.conn.messages.length;
    failBlob("= Remote fail\n");
    try {
      const res = await pull(p);
      expect(res.status).toBe(500);
      expect(disk(p)).toBe("UNSAVED base");
    } finally {
      fake.clearFailures();
    }
    expect(tab.conn.ws.readyState).toBe(tab.conn.ws.OPEN);
    expect(tab.conn.messages.slice(after).filter((m) => m.type === "update")).toEqual([]);
    expect(catchUp(tab)).toBe("UNSAVED base");
    expect(await serverText(server, p, "main.typ", { cookie })).toBe("UNSAVED base");
    expect((await filesAll(p)).find((f) => f.path === "main.typ")?.content).toBe("UNSAVED base");
    expect(tab.conn.ws.readyState).toBe(tab.conn.ws.OPEN);
  });

  it("a second open file whose blob was pulled before the failure keeps its live text too", async () => {
    const remote = { "a.typ": "= Remote a\n", "main.typ": "= Remote main\n", ...fillers };
    const p = linked("octo/ow-fail2", [remote], { "main.typ": "base", "a.typ": "a base" });
    const main = await open(p);
    const a = await open(p, "a.typ");
    await type(p, main, "MAIN ", 1);
    await type(p, a, "A ", 1, "a.typ");
    failBlob("= Remote main\n");
    try {
      const res = await pull(p);
      expect(res.status).toBe(500);
      expect(disk(p)).toBe("MAIN base");
      expect(disk(p, "a.typ")).toBe("A a base");
    } finally {
      fake.clearFailures();
    }
    expect(main.conn.ws.readyState).toBe(main.conn.ws.OPEN);
    expect(a.conn.ws.readyState).toBe(a.conn.ws.OPEN);
    expect(catchUp(main)).toBe("MAIN base");
    expect(catchUp(a)).toBe("A a base");
    const files = await filesAll(p);
    expect(files.find((f) => f.path === "main.typ")?.content).toBe("MAIN base");
    expect(files.find((f) => f.path === "a.typ")?.content).toBe("A a base");
  });

  it("a failed auto-pull keeps the open tab's text, writes nothing and keeps the sync sha (D-319, D-415.2)", async () => {
    const local = { "a.typ": "a base", "main.typ": "m\n", "z.typ": "z\n" };
    const remote = { "a.typ": "= Remote a\n", "main.typ": "m\n", "z.typ": "= Remote z\n", ...fillers };
    const p = linked("octo/ow-auto-fail", [local, remote], local, true);
    const syncedTo = syncSha(p);
    expect(syncedTo).toMatch(/^[0-9a-f]{40}$/);
    const tab = await open(p, "main.typ");
    await type(p, tab, "LIVE ", 1, "main.typ");
    const after = tab.conn.messages.length;
    failBlob("= Remote z\n");
    try {
      const res = await pull(p, "auto-pull");
      expect(res.status).toBe(200);
      expect(res.json<{ pulled: boolean; reason: string }>()).toMatchObject({ pulled: false, reason: "error" });
      expect(disk(p, "main.typ")).toBe("LIVE m\n");
      expect(disk(p, "a.typ")).toBe("a base");
    } finally {
      fake.clearFailures();
    }
    expect(tab.conn.ws.readyState).toBe(tab.conn.ws.OPEN);
    expect(tab.conn.messages.slice(after).filter((m) => m.type === "update")).toEqual([]);
    expect(catchUp(tab)).toBe("LIVE m\n");
    expect(syncSha(p)).toBe(syncedTo);
  });
});
