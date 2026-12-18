// Rust-only (D-025, D-076 amended, D-084): a real SIGTERM against the server binary while a GitHub
// pull holds the project guard. The unsaved edits go to a recovery file outside the project tree,
// the live file is left alone, the process exits 0, and the recovery file is logged. Row 2 covers a
// document that is already unloading (GC) when SIGTERM arrives (N2). Node v2 has no shutdown save.
import { afterAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";
import { authCookie } from "../../src/auth.js";
import { createProject, createUser, openDb, projectDir } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import { connect, docText, syncDoc, updateFrame, type WsConn } from "../../src/ws.js";

const conns: WsConn[] = [];
const fakes: Server[] = [];

afterAll(async () => {
  for (const c of conns) c.terminate();
  await stopAll();
  for (const f of fakes) {
    f.closeAllConnections();
    f.close();
  }
});

/** Answers the ref lookup; every other request hangs (the pull then holds the project guard). */
async function hangingGithub(seen: string[]): Promise<string> {
  const fake = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (req.url?.includes("/git/ref/")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ref: "refs/heads/main", object: { sha: "a".repeat(40), type: "commit" } }));
      return;
    }
    // never answered
  });
  fakes.push(fake);
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  const addr = fake.address();
  if (!addr || typeof addr === "string") throw new Error("no port");
  return `http://127.0.0.1:${addr.port}`;
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

/** The recovery files (`*.typ`) under DATA_DIR/recovery. */
function recoveryFiles(server: TestServer): string[] {
  return walk(join(server.dataDir, "recovery")).filter((f) => f.endsWith(".typ"));
}

/**
 * A server whose GitHub pull hangs, a project linked to a repo, and a dirty document of it
 * ("= Hello\nunsaved line", never saved) edited while the pull holds the project guard.
 */
async function dirtyUnderAHeldGuard(gcMs: string, name: string) {
  const seen: string[] = [];
  const api = await hangingGithub(seen);
  const server = await startServer({
    env: { GITHUB_API_URL: api, YJS_SAVE_DEBOUNCE_MS: "600000", YJS_GC_MS: gcMs },
  });
  const db = openDb(server);
  const user = createUser(db, name);
  db.prepare("UPDATE users SET github_access_token = ? WHERE id = ?").run(`gho_${name}`, user);
  const projectId = createProject(server, db, user, { "main.typ": "= Hello" }, {
    name,
    githubRepoFullName: `octo/${name}`,
    githubBranch: "main",
  });
  db.close();
  const cookie = await authCookie(user);
  const writer = connect(server, projectId, "main.typ", { cookie });
  conns.push(writer);
  const doc = syncDoc(await writer.next("sync", { ms: 15_000 }));
  const watcher = connect(server, projectId, "main.typ", { cookie });
  conns.push(watcher);
  await watcher.next("sync", { ms: 15_000 });
  // The pull takes the guard, then hangs on GitHub. It flushes the open documents right after
  // taking the guard (D-301), so the edit below is made once the pull is past that flush: its first
  // request after the ref lookup (the tree) comes after the flush.
  void request(server, "POST", `/api/github/projects/${projectId}/github/pull`, { cookie }).catch(() => {});
  const t0 = Date.now();
  while (!seen.some((s) => !s.includes("/git/ref/"))) {
    if (Date.now() - t0 > 10_000) throw new Error(`the pull never got past the ref: ${seen.join(", ")}`);
    await new Promise((r) => setTimeout(r, 50));
  }

  const before = Y.encodeStateVector(doc);
  doc.getText("content").insert(docText(doc).length, "\nunsaved line");
  writer.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before)));
  await watcher.next("update", { ms: 5000 });
  return { server, projectId, writer, watcher, cookie };
}

describe.skipIf(TARGET !== "rust")("SIGTERM with the project guard held by a GitHub pull", () => {
  it("writes a recovery file, leaves the live file alone, and the next start logs it", async () => {
    const { server, projectId, writer, cookie } = await dirtyUnderAHeldGuard("600000", "Rec1");
    const livePath = join(projectDir(server, projectId), "main.typ");
    const liveBefore = readFileSync(livePath);
    const exit = await server.stop("SIGTERM");
    await writer.closed;
    expect(exit.code).toBe(0);
    expect(Buffer.compare(liveBefore, readFileSync(livePath))).toBe(0);
    const files = recoveryFiles(server);
    expect(files.length).toBe(1);
    expect(readFileSync(files[0], "utf8")).toBe("= Hello\nunsaved line");

    // The next start on the same data dir logs the recovery file.
    const again = await startServer({ dataDir: server.dataDir, env: { YJS_SAVE_DEBOUNCE_MS: "600000" } });
    await new Promise((r) => setTimeout(r, 500));
    expect(again.output()).toMatch(/recovery file/);

    // D-202: the owner is told in the sync, can fetch the text, and discards it.
    const stamp = /\.(\d+)\.typ$/.exec(files[0]);
    expect(stamp).not.toBeNull();
    const at = Number(stamp![1]);
    const owner = connect(again, projectId, "main.typ", { cookie });
    conns.push(owner);
    const sync = await owner.next("sync", { ms: 15_000 });
    expect(sync.recovery).toEqual([at]);
    owner.sendRaw(JSON.stringify({ type: "recovery", op: "get", at }));
    const got = await owner.next("recovery", { ms: 5000 });
    expect(got).toMatchObject({ type: "recovery", at, text: "= Hello\nunsaved line" });
    const mark = owner.messages.length;
    owner.sendRaw(JSON.stringify({ type: "recovery", op: "discard", at }));
    const gone = await owner.next("recovery", { after: mark, ms: 5000 });
    expect(gone).toMatchObject({ type: "recovery", at, gone: true });
    expect(recoveryFiles(again)).toEqual([]);
    expect(walk(join(again.dataDir, "recovery")).filter((f) => !f.endsWith("/"))).toEqual([]);
    const second = connect(again, projectId, "main.typ", { cookie });
    conns.push(second);
    expect((await second.next("sync", { ms: 15_000 })).recovery).toBeUndefined();
    await again.stop("SIGTERM");
  }, 120_000);

  it("a dirty document already in its GC unload when SIGTERM arrives (N2)", async () => {
    const { server, projectId, writer, watcher } = await dirtyUnderAHeldGuard("1500", "Rec2");
    // Every tab closes; the GC (1.5 s) starts the unload, whose final save waits for the guard.
    writer.terminate();
    watcher.terminate();
    await new Promise((r) => setTimeout(r, 2500));
    const livePath = join(projectDir(server, projectId), "main.typ");
    const liveBefore = readFileSync(livePath);
    const exit = await server.stop("SIGTERM");
    expect(exit.code).toBe(0);
    expect(Buffer.compare(liveBefore, readFileSync(livePath))).toBe(0);
    const files = recoveryFiles(server);
    expect(files.length).toBe(1);
    expect(readFileSync(files[0], "utf8")).toBe("= Hello\nunsaved line");
    expect(server.output()).toMatch(/recovery file/);
  }, 120_000);
});
