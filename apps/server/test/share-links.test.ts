import { describe, it, expect, beforeAll } from "vitest";
import { eq } from "drizzle-orm";
import app from "../src/app.js";
import { db, schema } from "../src/db/index.js";
import {
  addCollaborator,
  authCookie,
  createProject,
  createShareLink,
  createUser,
} from "./helpers.js";

let projectA: string;
let projectB: string;
let adminA: string; // admin collaborator on A, no access to B
let cookieA: string;

beforeAll(async () => {
  const ownerA = await createUser("OwnerA");
  const ownerB = await createUser("OwnerB");
  projectA = await createProject(ownerA);
  projectB = await createProject(ownerB);
  adminA = await createUser("AdminA");
  await addCollaborator(projectA, adminA, "admin");
  cookieA = await authCookie(adminA);
});

async function linkByToken(token: string) {
  return db.query.shareLinks.findFirst({ where: eq(schema.shareLinks.token, token) });
}

function createLink(body: string | undefined, projectId = projectA) {
  return app.request(`/api/projects/${projectId}/shares`, {
    method: "POST",
    headers: {
      Cookie: cookieA,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body,
  });
}

describe("revoking share links", () => {
  it("an admin of project A cannot revoke a link belonging to project B", async () => {
    const ownerB = (await db.query.projects.findFirst({
      where: eq(schema.projects.id, projectB),
    }))!.ownerId;
    const tokenB = await createShareLink(projectB, ownerB);
    const linkB = (await linkByToken(tokenB))!;

    const res = await app.request(`/api/projects/${projectA}/shares/${linkB.id}`, {
      method: "DELETE",
      headers: { Cookie: cookieA },
    });
    expect(res.status).toBe(404);
    expect((await res.json()) as object).toHaveProperty("error");
    expect((await linkByToken(tokenB))!.isActive).toBe(true);
  });

  it("returns 404 for an unknown link ID", async () => {
    const res = await app.request(`/api/projects/${projectA}/shares/does-not-exist`, {
      method: "DELETE",
      headers: { Cookie: cookieA },
    });
    expect(res.status).toBe(404);
  });

  it("revokes a link of the project in the URL", async () => {
    const tokenA = await createShareLink(projectA, adminA);
    const linkA = (await linkByToken(tokenA))!;
    const res = await app.request(`/api/projects/${projectA}/shares/${linkA.id}`, {
      method: "DELETE",
      headers: { Cookie: cookieA },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect((await linkByToken(tokenA))!.isActive).toBe(false);
  });
});

describe("creating share links: validation", () => {
  const future = () => new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const past = new Date(Date.now() - 60 * 1000).toISOString();

  const invalid: Array<[string, string]> = [
    ["permission admin", JSON.stringify({ permission: "admin" })],
    ["permission owner", JSON.stringify({ permission: "owner" })],
    ["permission number", JSON.stringify({ permission: 1 })],
    ["past expiresAt", JSON.stringify({ expiresAt: past })],
    ["garbage expiresAt", JSON.stringify({ expiresAt: "not a date" })],
    ["date-only expiresAt", JSON.stringify({ expiresAt: "2999-01-01" })],
    ["maxUses 0", JSON.stringify({ maxUses: 0 })],
    ["maxUses -1", JSON.stringify({ maxUses: -1 })],
    ["maxUses 1.5", JSON.stringify({ maxUses: 1.5 })],
    ['maxUses "3"', JSON.stringify({ maxUses: "3" })],
    ["unknown key", JSON.stringify({ permission: "read", isActive: false })],
    ["array body", JSON.stringify([])],
    ["malformed JSON", "{not json"],
  ];

  for (const [name, body] of invalid) {
    it(`rejects ${name} with 400 JSON and creates nothing`, async () => {
      const before = (await db.query.shareLinks.findMany({
        where: eq(schema.shareLinks.projectId, projectA),
      })).length;
      const res = await createLink(body);
      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).toMatch(/application\/json/);
      expect(typeof ((await res.json()) as { error?: unknown }).error).toBe("string");
      const after = (await db.query.shareLinks.findMany({
        where: eq(schema.shareLinks.projectId, projectA),
      })).length;
      expect(after).toBe(before);
    });
  }

  it("accepts an absent body with read permission by default", async () => {
    const res = await createLink(undefined);
    expect(res.status).toBe(201);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.permission).toBe("read");
    expect(json.expiresAt).toBeNull();
    expect(json.maxUses).toBeNull();
  });

  it("accepts an empty JSON object", async () => {
    const res = await createLink("{}");
    expect(res.status).toBe(201);
    expect(((await res.json()) as { permission: string }).permission).toBe("read");
  });

  it("accepts write permission with a future expiry and maxUses, normalising the date", async () => {
    const expires = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    // Offset form, normalised to UTC ISO on storage.
    const withOffset = expires.toISOString().replace("Z", "+00:00");
    const res = await createLink(
      JSON.stringify({ permission: "write", expiresAt: withOffset, maxUses: 5 })
    );
    expect(res.status).toBe(201);
    const json = (await res.json()) as { token: string; expiresAt: string; maxUses: number; permission: string };
    expect(json.permission).toBe("write");
    expect(json.maxUses).toBe(5);
    expect(json.expiresAt).toBe(expires.toISOString());
    const stored = (await linkByToken(json.token))!;
    expect(stored.expiresAt).toBe(expires.toISOString());
    expect(stored.permission).toBe("write");
  });

  it("accepts read permission with only a future expiry", async () => {
    const res = await createLink(JSON.stringify({ permission: "read", expiresAt: future() }));
    expect(res.status).toBe(201);
  });

  it("accepts null expiresAt / maxUses as 'no limit'", async () => {
    const res = await createLink(JSON.stringify({ expiresAt: null, maxUses: null }));
    expect(res.status).toBe(201);
  });
});
