import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "../src/db/index.js";
import { initDb, migrateDb } from "../src/db/init.js";
import { createUser, createGuest, createProject } from "./helpers.js";

const sqlite = db.$client;

const columnsOf = (handle: Database.Database, table: string): string[] =>
  (handle.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

describe("schema: guests and templates", () => {
  it("initDb is idempotent", () => {
    initDb();
    initDb();
  });

  it("adds template and guest columns", () => {
    const cols = (t: string) => columnsOf(sqlite, t);
    expect(cols("users")).toContain("last_seen_at");
    expect(cols("projects")).toEqual(
      expect.arrayContaining([
        "is_template",
        "template_slug",
        "template_category",
        "template_description",
        "template_order",
        "template_updated",
        "copied_from_template",
      ]),
    );
  });

  it("template_slug is unique", async () => {
    const u = await createUser();
    await createProject(u, undefined, { isTemplate: true, templateSlug: "x" });
    await expect(
      createProject(u, undefined, { isTemplate: true, templateSlug: "x" }),
    ).rejects.toThrow(/UNIQUE constraint failed: projects.template_slug/);
  });

  it("allows many non-template projects (null slug)", async () => {
    const u = await createUser();
    await createProject(u);
    await createProject(u);
  });

  it("createGuest makes a guest user", async () => {
    const id = await createGuest();
    const row = sqlite
      .prepare(`SELECT auth_provider, auth_provider_id, display_name FROM users WHERE id = ?`)
      .get(id) as { auth_provider: string; auth_provider_id: string; display_name: string };
    expect(row.auth_provider).toBe("guest");
    expect(row.auth_provider_id).toBeTruthy();
    expect(row.display_name).toBe("Guest");
  });

  it("upgrades a pre-existing DB", () => {
    const dir = mkdtempSync(join(tmpdir(), "typst-editor-old-db-"));
    const old = new Database(join(dir, "db.sqlite"));
    try {
      // Shape of users/projects before password_hash and the template/guest columns.
      old.exec(`
        CREATE TABLE users (
          id TEXT PRIMARY KEY,
          auth_provider TEXT NOT NULL DEFAULT 'github',
          auth_provider_id TEXT NOT NULL,
          email TEXT,
          github_id INTEGER,
          github_login TEXT,
          display_name TEXT NOT NULL,
          avatar_url TEXT,
          github_access_token TEXT,
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        );
        CREATE TABLE projects (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          owner_id TEXT NOT NULL REFERENCES users(id),
          main_file TEXT NOT NULL DEFAULT 'main.typ',
          github_repo_full_name TEXT,
          github_branch TEXT DEFAULT 'main',
          github_last_sync_sha TEXT,
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        );
        INSERT INTO users (id, auth_provider, auth_provider_id, display_name)
          VALUES ('u1', 'github', '42', 'Old user');
        INSERT INTO projects (id, name, owner_id) VALUES ('p1', 'Old project', 'u1');
      `);

      migrateDb(old);
      migrateDb(old); // idempotent against an upgraded DB too

      expect(columnsOf(old, "users")).toEqual(
        expect.arrayContaining(["password_hash", "last_seen_at"]),
      );
      const project = old
        .prepare(`SELECT name, owner_id, is_template, template_slug FROM projects WHERE id = 'p1'`)
        .get() as Record<string, unknown>;
      expect(project).toEqual({
        name: "Old project",
        owner_id: "u1",
        is_template: 0,
        template_slug: null,
      });
      const user = old.prepare(`SELECT display_name FROM users WHERE id = 'u1'`).get() as {
        display_name: string;
      };
      expect(user.display_name).toBe("Old user");
      const indexes = (old.prepare(`PRAGMA index_list(projects)`).all() as { name: string }[]).map(
        (i) => i.name,
      );
      expect(indexes).toContain("projects_template_slug_idx");
    } finally {
      old.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
