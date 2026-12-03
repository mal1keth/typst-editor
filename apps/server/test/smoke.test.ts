import { describe, it, expect } from "vitest";
import { tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import app from "../src/app.js";
import { db, schema } from "../src/db/index.js";
import { createUser } from "./helpers.js";

describe("test harness", () => {
  it("uses a temp DATA_DIR, never apps/server/data", () => {
    const dir = realpathSync(process.env.DATA_DIR!);
    expect(dir.startsWith(realpathSync(tmpdir()))).toBe(true);
    expect(dir).not.toMatch(/apps[/\\]server[/\\]data/);
  });

  it("has an initialised schema", async () => {
    const id = await createUser();
    const row = await db.query.users.findFirst({
      where: (u, { eq }) => eq(u.id, id),
    });
    expect(row?.id).toBe(id);
    expect(schema.users).toBeDefined();
  });

  it("serves /api/health", async () => {
    const res = await app.request("/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});
