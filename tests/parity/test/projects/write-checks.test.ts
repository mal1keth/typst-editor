import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";

const FILE_CAP = 5 * 1024 * 1024;
const NOT_STRING = { error: "Content must be a string" };
const FILE_LIMIT = { error: "File too large. Sign in to upload larger files.", code: "guest_file_limit" };

let server: TestServer;
let db: Db;

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
});

afterAll(async () => {
  db?.close();
  await stopAll();
});

function onDisk(P: string, path: string): boolean {
  return existsSync(join(projectDir(server, P), path));
}

async function actors(): Promise<[string, string][]> {
  const u = createUser(db, "Real", { authProvider: "local" });
  const g = createGuest(db);
  const P = createProject(server, db, u, { "main.typ": "= P" });
  const GP = createProject(server, db, g, { "main.typ": "= G" });
  return [
    [await authCookie(u), P],
    [await authCookie(g), GP],
  ];
}

// Followups bug 8: Node throws a TypeError (500); Rust answers 400 and writes nothing (D-432).
describe("file writes with a non-string content", () => {
  it("PUT: anything but a string", async () => {
    let i = 0;
    for (const [cookie, project] of await actors()) {
      for (const body of [{}, { content: null }, { content: 42 }, { content: true }, { content: ["a"] }, { content: { a: 1 } }]) {
        const path = `bad-${i++}.typ`;
        const res = await request(server, "PUT", `/api/projects/${project}/files/${path}`, { cookie, json: body });
        const label = JSON.stringify(body);
        if (TARGET === "node") {
          expect(res.status, label).toBe(500);
        } else {
          expect(res.status, label).toBe(400);
          expect(res.json(), label).toEqual(NOT_STRING);
          expect(onDisk(project, path), label).toBe(false);
        }
      }
    }
  });

  it("POST: a truthy non-string", async () => {
    let i = 0;
    for (const [cookie, project] of await actors()) {
      const bodies: Record<string, unknown>[] = [42, true, ["a"], { a: 1 }].map((content) => ({
        path: `bad-${i++}.typ`,
        content,
      }));
      bodies.push({ path: `dir-${i++}`, isDirectory: true, content: 42 });
      for (const body of bodies) {
        const res = await request(server, "POST", `/api/projects/${project}/files`, { cookie, json: body });
        const label = JSON.stringify(body);
        if (TARGET === "node") {
          expect(res.status, label).toBe(500);
        } else {
          expect(res.status, label).toBe(400);
          expect(res.json(), label).toEqual(NOT_STRING);
          expect(onDisk(project, body.path as string), label).toBe(false);
        }
      }
    }
  });

  it("POST: falsy content is an empty file on both", async () => {
    let i = 0;
    for (const [cookie, project] of await actors()) {
      const bodies: Record<string, unknown>[] = [null, 0, false, ""].map((content) => ({
        path: `empty-${i++}.typ`,
        content,
      }));
      bodies.push({ path: `empty-${i++}.typ` });
      for (const body of bodies) {
        const res = await request(server, "POST", `/api/projects/${project}/files`, { cookie, json: body });
        const label = JSON.stringify(body);
        expect(res.status, label).toBe(201);
        expect(readFileSync(join(projectDir(server, project), body.path as string), "utf8"), label).toBe("");
      }
    }
  });
});

// Followups 2b: Node applies the guest caps when the requester is a guest; Rust when the project's owner is, as the WebSocket save does on both (D-434).
describe("guest caps follow the project's owner", () => {
  it("a guest collaborator writing to a real user's project", async () => {
    const owner = createUser(db, "Owner", { authProvider: "local" });
    const guest = createGuest(db);
    const P = createProject(server, db, owner, { "main.typ": "= P" });
    addCollaborator(db, P, guest, "write");
    const res = await request(server, "PUT", `/api/projects/${P}/files/big.txt`, {
      cookie: await authCookie(guest),
      json: { content: "x".repeat(FILE_CAP + 1) },
    });
    if (TARGET === "node") {
      expect(res.status).toBe(413);
      expect(res.json()).toEqual(FILE_LIMIT);
    } else {
      expect(res.status).toBe(200);
      expect(onDisk(P, "big.txt")).toBe(true);
    }
  });

  it("a real collaborator writing to a guest's project", async () => {
    const owner = createGuest(db);
    const real = createUser(db, "Real", { authProvider: "local" });
    const GP = createProject(server, db, owner, { "main.typ": "= G" });
    addCollaborator(db, GP, real, "write");
    const cookie = await authCookie(real);
    const content = "x".repeat(FILE_CAP + 1);
    const put = await request(server, "PUT", `/api/projects/${GP}/files/big.txt`, { cookie, json: { content } });
    const post = await request(server, "POST", `/api/projects/${GP}/files`, {
      cookie,
      json: { path: "big2.txt", content },
    });
    if (TARGET === "node") {
      expect(put.status).toBe(200);
      expect(post.status).toBe(201);
    } else {
      expect(put.status).toBe(413);
      expect(put.json()).toEqual(FILE_LIMIT);
      expect(post.status).toBe(413);
      expect(post.json()).toEqual(FILE_LIMIT);
      expect(onDisk(GP, "big.txt")).toBe(false);
      expect(onDisk(GP, "big2.txt")).toBe(false);
    }
  });
});
