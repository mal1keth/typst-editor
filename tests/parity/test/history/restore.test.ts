// D-505: a text of the history goes back into its file as a save like any other, with an entry of its own.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { authCookie } from "../../src/auth.js";
import { addCollaborator, createGuest, createProject, createShareLink, createUser, projectDir } from "../../src/db.js";
import { historyRows } from "../../src/history.js";
import { request } from "../../src/http.js";
import { disk, SLOW, startWorld, timerEnv, type World } from "../../src/world.js";
import { connect, docText, insertAndSend, serverText, syncDoc, until } from "../../src/ws.js";

let w: World;
beforeAll(async () => {
  // A document stays dirty until something flushes it.
  w = await startWorld({ env: { ...timerEnv(SLOW), ACCOUNT_QUOTA_MB: "20" } });
}, 90_000);

const call = (method: string, path: string, json?: unknown, cookie = w.cookie) => request(w.server, method, `/api/projects/${path}`, { cookie, json });
const project = (files: Record<string, string> = {}, owner = w.ownerId) => createProject(w.server, w.db, owner, files);
const put = async (p: string, content: string, file = "main.typ") => expect((await call("PUT", `${p}/files/${file}`, { content })).status).toBe(200);

interface Entry {
  filePath: string;
  unifiedDiff: string | null;
  before: string | null;
  after: string | null;
  interrupted: boolean;
}
/** The file's newest entry in the history, as the panel reads it. */
async function newest(p: string, file = "main.typ"): Promise<Entry & { groupId: string; source: string }> {
  const [first] = (await call("GET", `${p}/history/file/${file}`)).json<{ groupId: string; source: string }[]>();
  const detail = (await call("GET", `${p}/history/group/${first!.groupId}?path=${file}`)).json<{ entries: Entry[] }>();
  return { ...first!, ...detail.entries[0]! };
}
const revert = (p: string, text: string | null, file = "main.typ", cookie = w.cookie) => call("POST", `${p}/history/revert`, { path: file, text }, cookie);
const texts = (p: string) => historyRows(w.db, p).map((r) => [r.source, r.before, r.after]);

describe("restoring a file from the history", () => {
  it("puts the text back, tells the open tabs, and is undone by the version before it", async () => {
    const p = project({ "main.typ": "one\n" });
    await put(p, "two\n");
    const change = await newest(p);
    const conn = connect(w.server, p, "main.typ", { cookie: w.cookie });
    const sync = await conn.next("sync", { ms: 10_000 });
    const doc = syncDoc(sync);
    insertAndSend(conn, doc, 0, "typed ", { seq: 1 });
    await until(async () => (await serverText(w.server, p, "main.typ", { cookie: w.cookie })) === "typed two\n", "the typing arrived");

    const res = await revert(p, change.before);
    expect(res.status).toBe(200);
    const restored = await newest(p);
    expect(restored).toMatchObject({ groupId: res.json<{ groupId: string }>().groupId, source: "revert", interrupted: false });
    expect(disk(w, p)).toBe("one\n");
    expect(await serverText(w.server, p, "main.typ", { cookie: w.cookie })).toBe("one\n");
    // The unsaved typing it replaced is in the history, before it.
    expect(texts(p)).toEqual([["edit", "one\n", "typed two\n"], ["revert", "typed two\n", "one\n"]]);

    expect((await revert(p, restored.before)).status).toBe(200);
    expect(disk(w, p)).toBe("typed two\n");
    expect(await serverText(w.server, p, "main.typ", { cookie: w.cookie })).toBe("typed two\n");
    // The tab's own copy follows both.
    for (const m of conn.messages.slice(conn.messages.indexOf(sync) + 1)) if (m.type === "update") Y.applyUpdate(doc, new Uint8Array(m.data ?? []));
    expect(docText(doc)).toBe("typed two\n");
    conn.terminate();
  });

  it("writes and records nothing when the file already has the text", async () => {
    const p = project({ "main.typ": "one\n" });
    await put(p, "two\n");
    const res = await revert(p, (await newest(p)).after);
    expect([res.status, res.json()]).toEqual([200, { groupId: null, created: false }]);
    expect(texts(p)).toHaveLength(1);
    // Neither does a difference in line endings alone.
    writeFileSync(join(projectDir(w.server, p), "main.typ"), "two\r");
    expect((await revert(p, (await newest(p)).after)).json()).toEqual({ groupId: null, created: false });
    expect(disk(w, p)).toBe("two\r");
  });

  it("gives the text before the last part of a group somebody else interrupted, and typing on starts a new group", async () => {
    const p = project({ "main.typ": "0\n" });
    const other = createUser(w.db, "Other");
    addCollaborator(w.db, p, other, "write");
    await put(p, "0 mine\n");
    expect((await call("PUT", `${p}/files/main.typ`, { content: "0 mine theirs\n" }, await authCookie(other))).status).toBe(200);
    await put(p, "0 mine theirs again\n");
    const mine = await newest(p);
    expect(mine.interrupted).toBe(true);
    expect((await revert(p, mine.before)).status).toBe(200);
    expect(disk(w, p)).toBe("0 mine theirs\n");
    await put(p, "0 mine theirs, typed on\n");
    expect(await newest(p)).toMatchObject({ source: "edit", interrupted: false });
    expect(texts(p).at(-1)).toEqual(["edit", "0 mine theirs\n", "0 mine theirs, typed on\n"]);
  });

  it("keeps the line endings the file has now", async () => {
    const p = project({ "main.typ": "one\r\ntwo\r\n" });
    await put(p, "1\n2\n");
    expect((await revert(p, (await newest(p)).before)).status).toBe(200);
    expect(disk(w, p)).toBe("one\r\ntwo\r\n");
  });

  it("brings a deleted file back, with its folder; not over a folder of that name", async () => {
    const p = project();
    await put(p, "kept\n", "notes/a.typ");
    expect((await call("DELETE", `${p}/files/notes%2Fa.typ`)).status).toBe(200);
    const gone = await newest(p, "notes/a.typ");
    expect([gone.source, gone.after]).toEqual(["file_delete", null]);

    const at = join(projectDir(w.server, p), "notes");
    rmSync(at, { recursive: true, force: true });
    mkdirSync(join(at, "a.typ"), { recursive: true });
    const taken = await revert(p, gone.before, "notes/a.typ");
    expect([taken.status, taken.json<{ error: string }>().error]).toEqual([409, expect.stringContaining("Rename that first")]);
    rmSync(at, { recursive: true });
    writeFileSync(at, "a file where the folder was");
    expect((await revert(p, gone.before, "notes/a.typ")).status).toBe(409);
    rmSync(at);
    mkdirSync(at);
    writeFileSync(join(at, "a.typ"), Buffer.from([0xff, 0xfe, 0]));
    expect((await revert(p, gone.before, "notes/a.typ")).status).toBe(409);
    rmSync(at, { recursive: true });

    expect((await revert(p, gone.before, "notes/a.typ")).status).toBe(200);
    expect(disk(w, p, "notes/a.typ")).toBe("kept\n");
    const files = (await call("GET", p)).json<{ files: { path: string }[] }>().files.map((f) => f.path);
    expect(files).toContain("notes/a.typ");
    expect(await newest(p, "notes/a.typ")).toMatchObject({ source: "revert", before: null });
  });

  it("says when the version is gone, and refuses a path outside the project", async () => {
    const p = project({ "main.typ": "one\n" });
    await put(p, "two\n");
    const { before } = await newest(p);
    for (const text of ["00".repeat(32), "not a hash"]) {
      const res = await revert(p, text);
      expect([res.status, res.json()]).toEqual([404, { error: "This version is no longer in the history" }]);
    }
    expect((await revert(p, null)).status).toBe(400);
    expect((await revert(p, before, "../main.typ")).status).toBe(400);
    // Another project's text is not to be had.
    expect((await revert(project({ "main.typ": "x" }), before)).status).toBe(404);
    // Really pruned, as the budget does it.
    w.db.prepare("DELETE FROM edit_history WHERE project_id = ?").run(p);
    w.db.prepare("DELETE FROM history_texts WHERE project_id = ?").run(p);
    expect((await revert(p, before)).status).toBe(404);
    expect(disk(w, p)).toBe("two\n");
  });

  it("is for whoever may write to the project, with an account", async () => {
    const p = project({ "main.typ": "one\n" });
    await put(p, "two\n");
    const { before } = await newest(p);
    const [reader, writer] = [createUser(w.db, "Reader"), createUser(w.db, "Writer")];
    addCollaborator(w.db, p, reader, "read");
    addCollaborator(w.db, p, writer, "write");
    const token = createShareLink(w.db, p, w.ownerId, { permission: "write" });
    expect((await revert(p, before, "main.typ", await authCookie(reader))).status).toBe(403);
    const visitor = await request(w.server, "POST", `/api/projects/${p}/history/revert?token=${token}`, { json: { path: "main.typ", text: before } });
    expect(visitor.status).toBe(401);
    expect(disk(w, p)).toBe("two\n");
    expect((await revert(p, before, "main.typ", await authCookie(writer))).status).toBe(200);
    expect(historyRows(w.db, p).at(-1)).toMatchObject({ source: "revert", userId: writer });
  });

  it("obeys the guest caps and the account quota of a save", async () => {
    const guest = createGuest(w.db);
    const big = "x".repeat(6 * 1024 * 1024);
    const owners = [
      { owner: guest, code: "guest_file_limit" },
      { owner: createUser(w.db, "Full"), code: "quota_exceeded" },
    ];
    for (const { owner, code } of owners) {
      const p = project({ "main.typ": big }, owner);
      if (code === "quota_exceeded") project({ "fill.bin": "y".repeat(16 * 1024 * 1024) }, owner);
      const cookie = await authCookie(owner);
      expect((await call("PUT", `${p}/files/main.typ`, { content: "small\n" }, cookie)).status).toBe(200);
      const text = w.db.prepare("SELECT lower(hex(t.hash)) FROM history_texts t JOIN edit_history_files f ON f.before_id = t.id WHERE t.project_id = ?").pluck().get(p) as string;
      const res = await revert(p, text, "main.typ", cookie);
      expect([res.status, res.json<{ code: string }>().code]).toEqual([413, code]);
      expect(disk(w, p)).toBe("small\n");
    }
  });
});
