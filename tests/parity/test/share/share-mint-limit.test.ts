import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { createProject, createUser, openDb, type Db } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";

// D-107 (Rust only): share-link minting is limited to 60 per hour per account.
describe.skipIf(TARGET === "node")("share link mint limit", () => {
  let server: TestServer;
  let db: Db;

  beforeAll(async () => {
    server = await startServer();
    db = openDb(server);
  });
  afterAll(async () => {
    db.close();
    await stopAll();
  });

  it("allows 60 mints from one account and refuses the 61st with 429", async () => {
    const owner = createUser(db, "Minter");
    const other = createUser(db, "Other");
    const project = createProject(server, db, owner);
    const otherProject = createProject(server, db, other);
    const cookie = await authCookie(owner);
    const mint = (c: string, p: string, json: unknown = {}) =>
      request(server, "POST", `/api/projects/${p}/shares`, { cookie: c, json });

    // invalid requests do not count
    for (let i = 0; i < 5; i++) expect((await mint(cookie, project, { permission: "x" })).status).toBe(400);
    for (let i = 0; i < 60; i++) expect((await mint(cookie, project)).status).toBe(201);

    const over = await mint(cookie, project);
    expect(over.status).toBe(429);
    expect(Number(over.headers["retry-after"])).toBeGreaterThan(0);
    expect(over.json()).toEqual({ error: "Too many share links created. Try again later." });

    expect((await mint(await authCookie(other), otherProject)).status).toBe(201);
  });
});
