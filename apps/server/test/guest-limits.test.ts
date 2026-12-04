import { describe, it, expect, beforeAll } from "vitest";
import { eq } from "drizzle-orm";
import app from "../src/app.js";
import { db, schema } from "../src/db/index.js";
import {
  GUEST_MAX_FILE_BYTES,
  GUEST_MAX_PROJECT_BYTES,
  GUEST_PROJECT_LIMIT,
} from "../src/lib/guest.js";
import {
  projectDirSize,
  readProjectFileBinary,
  writeProjectFile,
} from "../src/lib/storage.js";
import { authCookie, createGuest, createProject, createShareLink, createUser } from "./helpers.js";

const JSON_HEADERS = { "Content-Type": "application/json" };

interface Actor {
  cookie: string;
  projectId: string; // a project the actor owns
  shareId: string; // a link on that project
  joinToken: string; // a link on someone else's project
}

async function makeActor(kind: "guest" | "user", otherOwner: string): Promise<Actor> {
  const userId = kind === "guest" ? await createGuest() : await createUser("Real");
  const projectId = await createProject(userId);
  const shareToken = await createShareLink(projectId, userId);
  const link = await db.query.shareLinks.findFirst({
    where: eq(schema.shareLinks.token, shareToken),
  });
  const otherProject = await createProject(otherOwner);
  return {
    cookie: await authCookie(userId),
    projectId,
    shareId: link!.id,
    joinToken: await createShareLink(otherProject, otherOwner),
  };
}

type Route = {
  name: string;
  request: (a: Actor) => [string, RequestInit];
};

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: JSON_HEADERS,
  body: JSON.stringify(body),
});

const guardedRoutes: Route[] = [
  { name: "POST share create", request: (a) => [`/api/projects/${a.projectId}/shares`, json("POST", {})] },
  { name: "GET share list", request: (a) => [`/api/projects/${a.projectId}/shares`, { method: "GET" }] },
  {
    name: "DELETE share revoke",
    request: (a) => [`/api/projects/${a.projectId}/shares/${a.shareId}`, { method: "DELETE" }],
  },
  { name: "POST share join", request: (a) => [`/api/shares/${a.joinToken}/join`, { method: "POST" }] },
  { name: "GET github repos", request: () => ["/api/github/repos", { method: "GET" }] },
  {
    name: "POST github link",
    request: (a) => [
      `/api/github/projects/${a.projectId}/github/link`,
      json("POST", { repoFullName: "o/r" }),
    ],
  },
  {
    name: "POST github unlink",
    request: (a) => [`/api/github/projects/${a.projectId}/github/unlink`, { method: "POST" }],
  },
  {
    name: "POST github pull",
    request: (a) => [`/api/github/projects/${a.projectId}/github/pull`, { method: "POST" }],
  },
  {
    name: "POST github push",
    request: (a) => [
      `/api/github/projects/${a.projectId}/github/push`,
      json("POST", { commitMessage: "msg" }),
    ],
  },
  {
    name: "GET github status",
    request: (a) => [`/api/github/projects/${a.projectId}/github/status`, { method: "GET" }],
  },
  {
    name: "POST github auto-pull",
    request: (a) => [`/api/github/projects/${a.projectId}/github/auto-pull`, { method: "POST" }],
  },
  { name: "GET github repo check", request: () => ["/api/github/repos/o/r/check", { method: "GET" }] },
  { name: "POST github import", request: () => ["/api/github/import", json("POST", { repoFullName: "o/r" })] },
  { name: "GET auth connect-github", request: () => ["/api/auth/connect-github", { method: "GET" }] },
  {
    name: "POST auth set-password",
    request: () => ["/api/auth/set-password", json("POST", { password: "a-Strong-passw0rd!" })],
  },
];

async function send(actor: Actor, route: Route) {
  const [path, init] = route.request(actor);
  const headers = { ...(init.headers as Record<string, string>), Cookie: actor.cookie };
  return app.request(path, { ...init, headers });
}

async function bodyCode(res: Response): Promise<string | undefined> {
  const text = await res.text();
  try {
    return (JSON.parse(text) as { code?: string }).code;
  } catch {
    return undefined;
  }
}

describe("guest-forbidden routes", () => {
  let otherOwner: string;

  beforeAll(async () => {
    otherOwner = await createUser("Other");
  });

  it.each(guardedRoutes.map((r) => [r.name, r] as const))("%s", async (_name, route) => {
    // Fresh actors per route so one route's side effects (e.g. revoke) cannot
    // change another's outcome.
    const guest = await makeActor("guest", otherOwner);
    const guestRes = await send(guest, route);
    expect(guestRes.status).toBe(403);
    expect(await guestRes.json()).toEqual({
      error: "Sign in to use this feature",
      code: "guest_forbidden",
    });

    const user = await makeActor("user", otherOwner);
    const userRes = await send(user, route);
    expect(userRes.status).not.toBe(403);
    expect(await bodyCode(userRes)).not.toBe("guest_forbidden");
  });
});

function createProjectRequest(cookie: string) {
  return app.request("/api/projects", {
    method: "POST",
    headers: { ...JSON_HEADERS, Cookie: cookie },
    body: JSON.stringify({ name: "Doc" }),
  });
}

describe("guest project limit", () => {
  it("lets a guest create up to the limit and refuses the next one", async () => {
    const guest = await createGuest();
    const cookie = await authCookie(guest);
    for (let i = 0; i < GUEST_PROJECT_LIMIT - 1; i++) await createProject(guest);

    const last = await createProjectRequest(cookie);
    expect(last.status).toBe(201);

    const over = await createProjectRequest(cookie);
    expect(over.status).toBe(403);
    expect(await over.json()).toEqual({
      error: "Sign in to create more documents",
      code: "guest_limit",
    });
    const owned = await db.query.projects.findMany({ where: eq(schema.projects.ownerId, guest) });
    expect(owned).toHaveLength(GUEST_PROJECT_LIMIT);
  });

  it("does not limit real users", async () => {
    const user = await createUser("Real");
    for (let i = 0; i < GUEST_PROJECT_LIMIT; i++) await createProject(user);
    const res = await createProjectRequest(await authCookie(user));
    expect(res.status).toBe(201);
  });
});

function putFile(cookie: string, projectId: string, path: string, content: string) {
  return app.request(`/api/projects/${projectId}/files/${path}`, {
    method: "PUT",
    headers: { ...JSON_HEADERS, Cookie: cookie },
    body: JSON.stringify({ content }),
  });
}

function postFile(cookie: string, projectId: string, path: string, content: string) {
  return app.request(`/api/projects/${projectId}/files`, {
    method: "POST",
    headers: { ...JSON_HEADERS, Cookie: cookie },
    body: JSON.stringify({ path, content }),
  });
}

const writers = [
  ["PUT", putFile],
  ["POST", postFile],
] as const;

/** Fill a project with files totalling exactly the guest project cap. */
function fillToProjectCap(projectId: string) {
  const files = GUEST_MAX_PROJECT_BYTES / GUEST_MAX_FILE_BYTES;
  for (let i = 0; i < files; i++) {
    writeProjectFile(projectId, `big/${i}.txt`, Buffer.alloc(GUEST_MAX_FILE_BYTES, "x"));
  }
}

describe("guest file and project size limits", () => {
  it.each(writers)("%s: refuses a guest file over 5 MB and writes nothing", async (_m, write) => {
    const guest = await createGuest();
    const projectId = await createProject(guest, {});
    const res = await write(
      await authCookie(guest),
      projectId,
      "big.txt",
      "x".repeat(GUEST_MAX_FILE_BYTES + 1),
    );
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      error: "File too large. Sign in to upload larger files.",
      code: "guest_file_limit",
    });
    expect(readProjectFileBinary(projectId, "big.txt")).toBeNull();
  });

  it.each(writers)("%s: accepts a guest file of exactly 5 MB", async (_m, write) => {
    const guest = await createGuest();
    const projectId = await createProject(guest, {});
    const res = await write(
      await authCookie(guest),
      projectId,
      "big.txt",
      "x".repeat(GUEST_MAX_FILE_BYTES),
    );
    expect(res.status).toBeLessThan(300);
  });

  it("measures the decoded UTF-8 bytes, not characters", async () => {
    const guest = await createGuest();
    const projectId = await createProject(guest, {});
    // Half as many characters as the cap, but each is two bytes.
    const content = "é".repeat(GUEST_MAX_FILE_BYTES / 2) + "x";
    const res = await putFile(await authCookie(guest), projectId, "accents.txt", content);
    expect(res.status).toBe(413);
    expect(await bodyCode(res)).toBe("guest_file_limit");
  });

  it.each(writers)("%s: refuses a guest write that takes the project past 20 MB", async (_m, write) => {
    const guest = await createGuest();
    const projectId = await createProject(guest, {});
    fillToProjectCap(projectId);
    expect(projectDirSize(projectId)).toBe(GUEST_MAX_PROJECT_BYTES);

    const res = await write(await authCookie(guest), projectId, "one-more.txt", "x");
    expect(res.status).toBe(413);
    expect(await bodyCode(res)).toBe("guest_project_limit");
    expect(readProjectFileBinary(projectId, "one-more.txt")).toBeNull();
  });

  it("counts a replaced file's old size out of the project total", async () => {
    const guest = await createGuest();
    const projectId = await createProject(guest, {});
    fillToProjectCap(projectId);

    const cookie = await authCookie(guest);
    const same = await putFile(cookie, projectId, "big/0.txt", "y".repeat(GUEST_MAX_FILE_BYTES));
    expect(same.status).toBe(200);
    // Shrink one file by a byte: the project now has exactly one byte free.
    const smaller = await putFile(cookie, projectId, "big/0.txt", "y".repeat(GUEST_MAX_FILE_BYTES - 1));
    expect(smaller.status).toBe(200);

    const twoBytes = await putFile(cookie, projectId, "extra.txt", "ab");
    expect(twoBytes.status).toBe(413);
    expect(await bodyCode(twoBytes)).toBe("guest_project_limit");

    const oneByte = await putFile(cookie, projectId, "extra.txt", "a");
    expect(oneByte.status).toBe(200);
    expect(projectDirSize(projectId)).toBe(GUEST_MAX_PROJECT_BYTES);
  });

  it.each(writers)("%s: real users are unaffected at the same sizes", async (_m, write) => {
    const user = await createUser("Real");
    const projectId = await createProject(user, {});
    const cookie = await authCookie(user);

    const big = await write(cookie, projectId, "big.txt", "x".repeat(GUEST_MAX_FILE_BYTES + 1));
    expect(big.status).toBeLessThan(300);

    fillToProjectCap(projectId);
    const more = await write(cookie, projectId, "one-more.txt", "x");
    expect(more.status).toBeLessThan(300);
  });
});

describe("projectDirSize", () => {
  it("sums file sizes recursively and is 0 for a missing project", async () => {
    const owner = await createUser();
    const projectId = await createProject(owner, { "a.txt": "abc", "d/e/f.txt": "hello" });
    expect(projectDirSize(projectId)).toBe(8);
    expect(projectDirSize("no-such-project")).toBe(0);
  });
});
