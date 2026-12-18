import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import {
  createGuest,
  createProject,
  createShareLink,
  createUser,
  openDb,
  projectDir,
  type Db,
} from "../../src/db.js";
import { request, type Res } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";

const MiB = 1048576;
const FILE_CAP = 5 * MiB;
const PROJECT_CAP = 20 * MiB;
const FORBIDDEN = { error: "Sign in to use this feature", code: "guest_forbidden" };

let server: TestServer;
let db: Db;
let otherOwner: string;
let ipCounter = 0;

beforeAll(async () => {
  server = await startServer();
  db = openDb(server);
  otherOwner = createUser(db, "Other", { authProvider: "local" });
});

afterAll(async () => {
  db?.close();
  await stopAll();
});

interface Actor {
  cookie: string;
  projectId: string;
  shareId: string;
  joinToken: string;
}

async function makeActor(kind: "guest" | "user"): Promise<Actor> {
  const userId = kind === "guest" ? createGuest(db) : createUser(db, "Real", { authProvider: "local" });
  const projectId = createProject(server, db, userId, { "main.typ": "= Hello" });
  const row = db
    .prepare("SELECT id FROM share_links WHERE token = ?")
    .get(createShareLink(db, projectId, userId)) as { id: string };
  const joinToken = createShareLink(
    db,
    createProject(server, db, otherOwner, { "main.typ": "= Hello" }),
    otherOwner,
  );
  return { cookie: await authCookie(userId), projectId, shareId: row.id, joinToken };
}

interface Route {
  name: string;
  method: string;
  path: (a: Actor) => string;
  body?: unknown;
}

const guardedRoutes: Route[] = [
  { name: "POST share create", method: "POST", path: (a) => `/api/projects/${a.projectId}/shares`, body: {} },
  { name: "GET share list", method: "GET", path: (a) => `/api/projects/${a.projectId}/shares` },
  {
    name: "DELETE share revoke",
    method: "DELETE",
    path: (a) => `/api/projects/${a.projectId}/shares/${a.shareId}`,
  },
  { name: "POST share join", method: "POST", path: (a) => `/api/shares/${a.joinToken}/join` },
  { name: "GET github repos", method: "GET", path: () => "/api/github/repos" },
  {
    name: "POST github link",
    method: "POST",
    path: (a) => `/api/github/projects/${a.projectId}/github/link`,
    body: { repoFullName: "o/r" },
  },
  {
    name: "POST github unlink",
    method: "POST",
    path: (a) => `/api/github/projects/${a.projectId}/github/unlink`,
  },
  {
    name: "POST github pull",
    method: "POST",
    path: (a) => `/api/github/projects/${a.projectId}/github/pull`,
  },
  {
    name: "POST github push",
    method: "POST",
    path: (a) => `/api/github/projects/${a.projectId}/github/push`,
    body: { commitMessage: "msg" },
  },
  {
    name: "GET github status",
    method: "GET",
    path: (a) => `/api/github/projects/${a.projectId}/github/status`,
  },
  {
    name: "POST github auto-pull",
    method: "POST",
    path: (a) => `/api/github/projects/${a.projectId}/github/auto-pull`,
  },
  { name: "GET github repo check", method: "GET", path: () => "/api/github/repos/o/r/check" },
  { name: "POST github import", method: "POST", path: () => "/api/github/import", body: { repoFullName: "o/r" } },
  { name: "GET auth connect-github", method: "GET", path: () => "/api/auth/connect-github" },
  {
    name: "POST auth set-password",
    method: "POST",
    path: () => "/api/auth/set-password",
    body: { password: "a-Strong-passw0rd!" },
  },
];

function send(actor: Actor, route: Route): Promise<Res> {
  ipCounter += 1;
  return request(server, route.method, route.path(actor), {
    cookie: actor.cookie,
    ...(route.body !== undefined ? { json: route.body } : {}),
    headers: { "x-real-ip": `198.18.9.${ipCounter}` },
  });
}

function bodyCode(res: Res): string | undefined {
  try {
    return (JSON.parse(res.text) as { code?: string }).code;
  } catch {
    return undefined;
  }
}

describe("guest-forbidden routes", () => {
  it.each(guardedRoutes.map((r) => [r.name, r] as const))("%s", async (_name, route) => {
    const guest = await makeActor("guest");
    const guestRes = await send(guest, route);
    expect(guestRes.status).toBe(403);
    expect(guestRes.json()).toEqual(FORBIDDEN);

    const user = await makeActor("user");
    const userRes = await send(user, route);
    expect(userRes.status).not.toBe(403);
    expect(bodyCode(userRes)).not.toBe("guest_forbidden");
  });
});

function createProjectRequest(cookie: string): Promise<Res> {
  return request(server, "POST", "/api/projects", { cookie, json: { name: "Doc" } });
}

describe("guest project limit", () => {
  it("lets a guest create up to the limit and refuses the next one", async () => {
    const g = createGuest(db);
    const cookie = await authCookie(g);
    for (let i = 0; i < 19; i++) createProject(server, db, g, { "main.typ": "= Hello" });

    const last = await createProjectRequest(cookie);
    expect(last.status).toBe(201);

    const over = await createProjectRequest(cookie);
    expect(over.status).toBe(403);
    expect(over.json()).toEqual({
      error: "Sign in to create more documents",
      code: "guest_limit",
    });
    const row = db.prepare("SELECT count(*) AS n FROM projects WHERE owner_id = ?").get(g) as {
      n: number;
    };
    expect(row.n).toBe(20);
  });

  it("does not limit real users", async () => {
    const user = createUser(db, "Real", { authProvider: "local" });
    for (let i = 0; i < 20; i++) createProject(server, db, user, { "main.typ": "= Hello" });
    const res = await createProjectRequest(await authCookie(user));
    expect(res.status).toBe(201);
  });
});

type Writer = (cookie: string, projectId: string, path: string, content: string) => Promise<Res>;

const putFile: Writer = (cookie, P, path, content) =>
  request(server, "PUT", `/api/projects/${P}/files/${path}`, { cookie, json: { content } });

const postFile: Writer = (cookie, P, path, content) =>
  request(server, "POST", `/api/projects/${P}/files`, { cookie, json: { path, content } });

const writers: [string, Writer][] = [
  ["PUT", putFile],
  ["POST", postFile],
];

function onDisk(P: string, path: string): boolean {
  return existsSync(join(projectDir(server, P), path));
}

function fill(P: string): void {
  const dir = join(projectDir(server, P), "big");
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 4; i++) writeFileSync(join(dir, `${i}.txt`), Buffer.alloc(FILE_CAP, "x"));
}

function dirBytes(P: string): number {
  const walk = (dir: string): number => {
    if (!existsSync(dir)) return 0;
    let sum = 0;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      sum += entry.isDirectory() ? walk(p) : statSync(p).size;
    }
    return sum;
  };
  return walk(projectDir(server, P));
}

describe("guest file and project size limits", () => {
  it.each(writers)("%s: refuses a guest file over 5 MB and writes nothing", async (_m, write) => {
    const guest = createGuest(db);
    const P = createProject(server, db, guest, {});
    const res = await write(await authCookie(guest), P, "big.txt", "x".repeat(FILE_CAP + 1));
    expect(res.status).toBe(413);
    expect(res.json()).toEqual({
      error: "File too large. Sign in to upload larger files.",
      code: "guest_file_limit",
    });
    expect(onDisk(P, "big.txt")).toBe(false);
  });

  it.each(writers)("%s: accepts a guest file of exactly 5 MB", async (_m, write) => {
    const guest = createGuest(db);
    const P = createProject(server, db, guest, {});
    const res = await write(await authCookie(guest), P, "big.txt", "x".repeat(FILE_CAP));
    expect(res.status).toBeLessThan(300);
  });

  it("measures the decoded UTF-8 bytes, not characters", async () => {
    const guest = createGuest(db);
    const P = createProject(server, db, guest, {});
    const content = "é".repeat(FILE_CAP / 2) + "x";
    const res = await putFile(await authCookie(guest), P, "accents.txt", content);
    expect(res.status).toBe(413);
    expect(res.json<{ code?: string }>().code).toBe("guest_file_limit");
  });

  it.each(writers)("%s: refuses a guest write that takes the project past 20 MB", async (_m, write) => {
    const guest = createGuest(db);
    const P = createProject(server, db, guest, {});
    fill(P);
    expect(dirBytes(P)).toBe(PROJECT_CAP);

    const res = await write(await authCookie(guest), P, "one-more.txt", "x");
    expect(res.status).toBe(413);
    expect(res.json()).toEqual({
      error: "Document too large. Sign in to store larger documents.",
      code: "guest_project_limit",
    });
    expect(onDisk(P, "one-more.txt")).toBe(false);
  });

  it("counts a replaced file's old size out of the project total", async () => {
    const guest = createGuest(db);
    const P = createProject(server, db, guest, {});
    fill(P);
    const cookie = await authCookie(guest);

    if (TARGET === "rust") {
      // D-443.3, D-444.4: on Rust a replacement also records history, and a text write's growth counts the file
      // and its history entry, so a replacement may be refused 413 with the guest code while the files stay under
      // 20 MB. Only that contract is asserted, not the exact byte at which it flips.
      const rustOk = (res: Res) => {
        if (res.status === 413) expect(bodyCode(res)).toBe("guest_project_limit");
        else expect(res.status).toBe(200);
      };
      rustOk(await putFile(cookie, P, "big/0.txt", "y".repeat(FILE_CAP)));
      rustOk(await putFile(cookie, P, "big/0.txt", "y".repeat(FILE_CAP - 1)));
      rustOk(await putFile(cookie, P, "extra.txt", "a"));
      expect(dirBytes(P)).toBeLessThanOrEqual(PROJECT_CAP);
      return;
    }

    const same = await putFile(cookie, P, "big/0.txt", "y".repeat(FILE_CAP));
    expect(same.status).toBe(200);
    const smaller = await putFile(cookie, P, "big/0.txt", "y".repeat(FILE_CAP - 1));
    expect(smaller.status).toBe(200);

    const twoBytes = await putFile(cookie, P, "extra.txt", "ab");
    expect(twoBytes.status).toBe(413);
    expect(bodyCode(twoBytes)).toBe("guest_project_limit");

    const oneByte = await putFile(cookie, P, "extra.txt", "a");
    expect(oneByte.status).toBe(200);
    expect(dirBytes(P)).toBe(PROJECT_CAP);
  });

  it.each(writers)("%s: real users are unaffected at the same sizes", async (_m, write) => {
    const user = createUser(db, "Real", { authProvider: "local" });
    const P = createProject(server, db, user, {});
    const cookie = await authCookie(user);

    const big = await write(cookie, P, "big.txt", "x".repeat(FILE_CAP + 1));
    expect(big.status).toBeLessThan(300);

    fill(P);
    const more = await write(cookie, P, "one-more.txt", "x");
    expect(more.status).toBeLessThan(300);
  });
});

describe("projectDirSize", () => {
  it("sums file sizes recursively and is 0 for a missing project", async () => {
    const g1 = createGuest(db);
    const P = createProject(server, db, g1, { "a.txt": "abc", "d/e/f.txt": "hello" });
    const dir = join(projectDir(server, P), "big");
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 3; i++) writeFileSync(join(dir, `${i}.txt`), Buffer.alloc(FILE_CAP, "x"));
    const cookie = await authCookie(g1);

    const last = await putFile(cookie, P, "last.txt", "x".repeat(FILE_CAP - 8));
    expect(last.status).toBe(200);
    const one = await putFile(cookie, P, "one.txt", "x");
    expect(one.status).toBe(413);
    expect(bodyCode(one)).toBe("guest_project_limit");

    const g2 = createGuest(db);
    const Q = createProject(server, db, g2, {});
    rmSync(projectDir(server, Q), { recursive: true, force: true });
    const missing = await putFile(await authCookie(g2), Q, "big.txt", "x".repeat(FILE_CAP));
    expect(missing.status).toBe(200);
  });
});
