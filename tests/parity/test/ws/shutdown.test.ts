// What open sockets and documents see when the server is stopped with SIGTERM (D-025): every socket gets 1001 "Server shutting down", dirty documents are
// written before the process exits, and the listener takes no new sockets.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { authCookie } from "../../src/auth.js";
import { createProject, createUser, openDb, projectDir } from "../../src/db.js";
import { startServer, type TestServer } from "../../src/server.js";
import { connect, docText, syncDoc, type WsConn, insertAndSend } from "../../src/ws.js";

const SHUTTING_DOWN = "Server shutting down";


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
  return connect(server, projectId, "main.typ", { cookie });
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
  insertAndSend(writer, doc, docText(doc).length, text);
  await watcher.next("update", { ms: 5000 });
  return [writer, watcher];
}

describe("SIGTERM (D-025)", () => {
  it(
    "an open document's unsaved edits are written before the process exits",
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

  it(
    "every open socket is closed 1001 'Server shutting down'",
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

  it("a server whose output nobody reads any more still saves and stops (D-552)", async () => {
    const server = await slowSaver();
    const { projectId, cookie } = await world(server);
    await editUnsaved(server, projectId, cookie, "z");
    server.closeOutput();
    expect((await server.stop("SIGTERM")).code).toBe(0);
    expect(disk(server, projectId)).toBe("= Helloz");
  }, 60_000);

  it("once SIGTERM has closed the open sockets, a new socket gets no document", async () => {
    const server = await slowSaver();
    const { projectId, cookie } = await world(server);
    const [writer] = await editUnsaved(server, projectId, cookie, "y");
    const stopped = server.stop("SIGTERM");
    const first = await writer.closed;
    expect(first.code).toBe(1001);
    const late = open(server, projectId, cookie);
    const closed = await late.closed;
    expect(late.count("sync")).toBe(0);
    // A refused connection (1006) once the listener is gone; 1001 if the upgrade was taken during shutdown.
    expect([1001, 1006]).toContain(closed.code);
    await stopped;
  }, 60_000);
});
