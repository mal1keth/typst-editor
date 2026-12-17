// Parity: what open sockets and documents see when the server is stopped with SIGTERM (plan §2.7, D-025).
// Node v2 installs no signal handler: SIGTERM kills it at once, so its sockets drop (1006) and unsaved edits
// are lost. Rust shuts down gracefully: every socket gets 1001 "Server shutting down", dirty documents are
// written before the process exits, and the listener takes no new sockets. The rows Node lacks are
// Rust-only (D-025); "a new socket after SIGTERM gets no document" holds on both.
import { afterAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";
import { authCookie } from "../../src/auth.js";
import { createProject, createUser, openDb, projectDir } from "../../src/db.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import { connect, docText, syncDoc, updateFrame, type WsConn } from "../../src/ws.js";

const SHUTTING_DOWN = "Server shutting down";

const conns: WsConn[] = [];

afterAll(async () => {
  for (const c of conns) c.terminate();
  await stopAll();
});

/** A server whose documents would not save or unload on their own during a test. */
function slowSaver(): Promise<TestServer> {
  return startServer({ env: { YJS_SAVE_DEBOUNCE_MS: "600000", YJS_GC_MS: "600000" } });
}

/** A real user's project with main.typ = "= Hello", and that user's cookie. */
async function world(server: TestServer): Promise<{ projectId: string; cookie: string }> {
  const db = openDb(server);
  try {
    const user = createUser(db);
    const projectId = createProject(server, db, user, { "main.typ": "= Hello" });
    return { projectId, cookie: await authCookie(user) };
  } finally {
    db.close();
  }
}

function open(server: TestServer, projectId: string, cookie: string): WsConn {
  const c = connect(server, projectId, "main.typ", { cookie });
  conns.push(c);
  return c;
}

function disk(server: TestServer, projectId: string): string {
  return readFileSync(join(projectDir(server, projectId), "main.typ"), "utf8");
}

/** Appends `text` in a socket's copy of the document and waits until a second socket sees it relayed. */
async function editUnsaved(server: TestServer, projectId: string, cookie: string, text: string): Promise<WsConn[]> {
  const writer = open(server, projectId, cookie);
  const doc = syncDoc(await writer.next("sync", { ms: 15_000 }));
  const watcher = open(server, projectId, cookie);
  await watcher.next("sync", { ms: 15_000 });
  const before = Y.encodeStateVector(doc);
  doc.getText("content").insert(docText(doc).length, text);
  writer.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before)));
  await watcher.next("update", { ms: 5000 });
  return [writer, watcher];
}

describe("SIGTERM (plan §2.7, D-025)", () => {
  it.skipIf(TARGET === "node")(
    "Rust-only (D-025): an open document's unsaved edits are written before the process exits",
    async () => {
      const server = await slowSaver();
      const { projectId, cookie } = await world(server);
      await editUnsaved(server, projectId, cookie, "\nunsaved line");
      expect(disk(server, projectId)).toBe("= Hello");
      const exit = await server.stop("SIGTERM");
      expect(exit.code).toBe(0);
      expect(disk(server, projectId)).toBe("= Hello\nunsaved line");
    },
    60_000,
  );

  it.skipIf(TARGET === "node")(
    "Rust-only (D-025): every open socket is closed 1001 'Server shutting down'",
    async () => {
      const server = await slowSaver();
      const { projectId, cookie } = await world(server);
      const socks = await editUnsaved(server, projectId, cookie, "x");
      const idle = open(server, projectId, cookie);
      await idle.next("sync", { ms: 15_000 });
      const stopped = server.stop("SIGTERM");
      for (const c of [...socks, idle]) {
        expect(await c.closed).toEqual({ code: 1001, reason: SHUTTING_DOWN });
      }
      await stopped;
    },
    60_000,
  );

  it("once SIGTERM has closed the open sockets, a new socket gets no document", async () => {
    const server = await slowSaver();
    const { projectId, cookie } = await world(server);
    const [writer] = await editUnsaved(server, projectId, cookie, "y");
    const stopped = server.stop("SIGTERM");
    const first = await writer.closed;
    // Node dies at once (the kernel drops the socket); Rust is still flushing when it says 1001.
    expect(first.code).toBe(TARGET === "node" ? 1006 : 1001);
    const late = open(server, projectId, cookie);
    const closed = await late.closed;
    expect(late.count("sync")).toBe(0);
    // A refused connection (1006) once the listener is gone; 1001 if the upgrade was taken during shutdown.
    expect([1001, 1006]).toContain(closed.code);
    await stopped;
  }, 60_000);
});
