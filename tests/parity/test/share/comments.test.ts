// D-540: who hears over the socket that a comment changed, and who may read it.
import { beforeAll, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { addCollaborator, createProject, createShareLink, createUser, openDb, type Db } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, type TestServer } from "../../src/server.js";
import { connect, until } from "../../src/ws.js";

let server: TestServer;
let db: Db;
beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
});

it("a new comment reaches the sockets that may edit, and no others", async () => {
  const owner = createUser(db, "Owner");
  const project = createProject(server, db, owner, { "main.typ": "Some text.", "other.typ": "" });
  const reader = createUser(db, "Reader");
  addCollaborator(db, project, reader, "read");
  const link = (permission: "read" | "write") => ({ shareToken: createShareLink(db, project, owner, { permission }) });
  const [view, edit] = [link("read"), link("write")];
  const cookie = await authCookie(owner);

  const writers = [connect(server, project, "main.typ", { cookie }), connect(server, project, "other.typ", edit)];
  const viewers = [connect(server, project, "main.typ", view), connect(server, project, "main.typ", { cookie: await authCookie(reader) })];
  for (const c of [...writers, ...viewers]) await until(() => c.count("sync") === 1, "sync");

  const anchor = { lineage: "L", start: [1, 0], end: [1, 3] };
  const url = `/api/projects/${project}/comments`;
  const res = await request(server, "POST", url, { cookie, json: { path: "main.typ", anchor, words: ["", "Some", " text."], body: "Which?" } });
  expect(res.status).toBe(200);
  for (const c of writers) await until(() => c.count("comments") === 1, "comments");
  // What follows it on the same sockets has come, so it would have too.
  const late = createUser(db, "Late");
  addCollaborator(db, project, late, "write");
  connect(server, project, "main.typ", { cookie: await authCookie(late) });
  await until(() => viewers.every((c) => c.messages.some((m) => m.type === "presence" && JSON.stringify(m).includes("Late"))), "presence");
  expect(viewers.map((c) => c.count("comments"))).toEqual([0, 0]);

  expect((await request(server, "GET", `${url}?shareToken=${edit.shareToken}`)).status).toBe(200);
  expect((await request(server, "GET", `${url}?shareToken=${view.shareToken}`)).status).toBe(403);
});
