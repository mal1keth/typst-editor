import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCookie } from "../../src/auth.js";
import { createGuest, createProject, createUser, openDb, type Db } from "../../src/db.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";

type Col = [name: string, type: string, notnull: number, dflt: string | null, pk: number];

const DT = "datetime('now')";
const PK: Col = ["id", "TEXT", 0, null, 1];

const COLUMNS: Record<string, Col[]> = {
  users: [
    PK,
    ["auth_provider", "TEXT", 1, "'github'", 0],
    ["auth_provider_id", "TEXT", 1, null, 0],
    ["email", "TEXT", 0, null, 0],
    ["github_id", "INTEGER", 0, null, 0],
    ["github_login", "TEXT", 0, null, 0],
    ["display_name", "TEXT", 1, null, 0],
    ["avatar_url", "TEXT", 0, null, 0],
    ["github_access_token", "TEXT", 0, null, 0],
    ["password_hash", "TEXT", 0, null, 0],
    ["created_at", "TEXT", 0, DT, 0],
    ["updated_at", "TEXT", 0, DT, 0],
    ["last_seen_at", "TEXT", 0, null, 0],
  ],
  projects: [
    PK,
    ["name", "TEXT", 1, null, 0],
    ["owner_id", "TEXT", 1, null, 0],
    ["main_file", "TEXT", 1, "'main.typ'", 0],
    ["github_repo_full_name", "TEXT", 0, null, 0],
    ["github_branch", "TEXT", 0, "'main'", 0],
    ["github_last_sync_sha", "TEXT", 0, null, 0],
    ["created_at", "TEXT", 0, DT, 0],
    ["updated_at", "TEXT", 0, DT, 0],
    ["is_template", "INTEGER", 1, "0", 0],
    ["template_slug", "TEXT", 0, null, 0],
    ["template_category", "TEXT", 0, null, 0],
    ["template_description", "TEXT", 0, null, 0],
    ["template_order", "INTEGER", 0, null, 0],
    ["template_updated", "TEXT", 0, null, 0],
    ["copied_from_template", "TEXT", 0, null, 0],
  ],
  project_files: [
    PK,
    ["project_id", "TEXT", 1, null, 0],
    ["path", "TEXT", 1, null, 0],
    ["is_directory", "INTEGER", 0, "0", 0],
    ["size_bytes", "INTEGER", 0, null, 0],
    ["last_modified", "TEXT", 0, DT, 0],
  ],
  share_links: [
    PK,
    ["project_id", "TEXT", 1, null, 0],
    ["token", "TEXT", 1, null, 0],
    ["permission", "TEXT", 1, "'read'", 0],
    ["created_by", "TEXT", 1, null, 0],
    ["expires_at", "TEXT", 0, null, 0],
    ["max_uses", "INTEGER", 0, null, 0],
    ["use_count", "INTEGER", 0, "0", 0],
    ["is_active", "INTEGER", 0, "1", 0],
    ["created_at", "TEXT", 0, DT, 0],
  ],
  collaborators: [
    PK,
    ["project_id", "TEXT", 1, null, 0],
    ["user_id", "TEXT", 1, null, 0],
    ["permission", "TEXT", 1, "'read'", 0],
    ["added_via_share_link", "TEXT", 0, null, 0],
    ["created_at", "TEXT", 0, DT, 0],
  ],
  edit_history: [
    PK,
    ["project_id", "TEXT", 1, null, 0],
    ["user_id", "TEXT", 0, null, 0],
    ["source", "TEXT", 1, "'edit'", 0],
    ["summary", "TEXT", 0, null, 0],
    ["group_id", "TEXT", 1, null, 0],
    ["created_at", "TEXT", 0, DT, 0],
    ["last_edit_at", "TEXT", 0, null, 0],
  ],
  edit_history_files: [
    PK,
    ["history_id", "TEXT", 1, null, 0],
    ["file_path", "TEXT", 1, null, 0],
    ["diff_type", "TEXT", 1, "'modify'", 0],
    ["unified_diff", "TEXT", 0, null, 0],
    ["before_id", "INTEGER", 0, null, 0],
    ["after_id", "INTEGER", 0, null, 0],
  ],
};

type Idx = [table: string, name: string, unique: number, columns: string];
const INDEXES: Idx[] = [
  ["users", "users_provider_idx", 1, "auth_provider,auth_provider_id"],
  ["projects", "projects_owner_idx", 0, "owner_id"],
  ["projects", "projects_template_slug_idx", 1, "template_slug"],
  ["project_files", "files_project_path_idx", 1, "project_id,path"],
  ["collaborators", "collab_project_user_idx", 1, "project_id,user_id"],
  ["edit_history", "edit_history_project_idx", 0, "project_id,created_at"],
  ["edit_history_files", "edit_history_files_idx", 0, "history_id"],
];

type Fk = [from: string, table: string, to: string, onDelete: string];
const FOREIGN_KEYS: Record<string, Fk[]> = {
  users: [],
  projects: [["owner_id", "users", "id", "NO ACTION"]],
  project_files: [["project_id", "projects", "id", "CASCADE"]],
  share_links: [
    ["created_by", "users", "id", "NO ACTION"],
    ["project_id", "projects", "id", "CASCADE"],
  ],
  collaborators: [
    ["added_via_share_link", "share_links", "id", "NO ACTION"],
    ["project_id", "projects", "id", "CASCADE"],
    ["user_id", "users", "id", "NO ACTION"],
  ],
  edit_history: [
    ["project_id", "projects", "id", "CASCADE"],
    ["user_id", "users", "id", "NO ACTION"],
  ],
  edit_history_files: [
    ["after_id", "history_texts", "id", "NO ACTION"],
    ["before_id", "history_texts", "id", "NO ACTION"],
    ["history_id", "edit_history", "id", "CASCADE"],
  ],
};

const byName = (a: Col, b: Col): number => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

function columnNames(db: Db, table: string): string[] {
  return (db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map(
    (c) => c.name,
  );
}

function assertSchema(db: Db): void {
  for (const [table, expected] of Object.entries(COLUMNS)) {
    const rows = db
      .prepare(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${table}')`)
      .all() as { name: string; type: string; notnull: number; dflt_value: string | null; pk: number }[];
    const actual: Col[] = rows.map((r) => [r.name, r.type, r.notnull, r.dflt_value, r.pk]);
    expect(actual.sort(byName), `columns of ${table}`).toEqual([...expected].sort(byName));

    const fks = db
      .prepare(`SELECT "from", "table", "to", on_delete FROM pragma_foreign_key_list('${table}')`)
      .all() as { from: string; table: string; to: string; on_delete: string }[];
    const actualFks: Fk[] = fks
      .map((f): Fk => [f.from, f.table, f.to, f.on_delete])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    expect(actualFks, `foreign keys of ${table}`).toEqual(FOREIGN_KEYS[table]);
  }
  for (const [table, name, unique, columns] of INDEXES) {
    const list = db.prepare(`SELECT name, "unique" FROM pragma_index_list('${table}')`).all() as {
      name: string;
      unique: number;
    }[];
    const found = list.find((i) => i.name === name);
    expect(found, `index ${name} on ${table}`).toBeDefined();
    expect(found?.unique, `index ${name} unique`).toBe(unique);
    const cols = (
      db.prepare(`SELECT name FROM pragma_index_info('${name}') ORDER BY seqno`).all() as {
        name: string;
      }[]
    ).map((c) => c.name);
    expect(cols.join(","), `index ${name} columns`).toBe(columns);
  }
  const shareIdx = db.prepare(`SELECT name, "unique" FROM pragma_index_list('share_links')`).all() as {
    name: string;
    unique: number;
  }[];
  const tokenUnique = shareIdx.some((i) => {
    if (i.unique !== 1) return false;
    const cols = db.prepare(`SELECT name FROM pragma_index_info('${i.name}')`).all() as { name: string }[];
    return cols.length === 1 && cols[0]?.name === "token";
  });
  expect(tokenUnique, "share_links has a unique index on token").toBe(true);
  expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
}

const OLD_SCHEMA_SQL = `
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
`;

const dirs: string[] = [];
let s: TestServer;
let db: Db;

beforeAll(async () => {
  s = await startServer();
  db = openDb(s);
});

afterAll(async () => {
  await stopAll();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("schema: guests and templates", () => {
  it("initDb is idempotent", async () => {
    db.close();
    await s.stop();
    s = await startServer({ dataDir: s.dataDir });
    db = openDb(s);
    assertSchema(db);
  });

  it("adds template and guest columns", () => {
    expect(columnNames(db, "users")).toEqual(expect.arrayContaining(["last_seen_at", "password_hash"]));
    expect(columnNames(db, "projects")).toEqual(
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

  it("template_slug is unique", () => {
    const u = createUser(db);
    createProject(s, db, u, undefined, { isTemplate: true, templateSlug: "x" });
    expect(() => createProject(s, db, u, undefined, { isTemplate: true, templateSlug: "x" })).toThrow(
      /UNIQUE constraint failed: projects.template_slug/,
    );
  });

  it("allows many non-template projects (null slug)", () => {
    const u = createUser(db);
    createProject(s, db, u);
    createProject(s, db, u);
  });

  it("createGuest makes a guest user", () => {
    const id = createGuest(db);
    const row = db
      .prepare("SELECT auth_provider, auth_provider_id, display_name FROM users WHERE id = ?")
      .get(id) as { auth_provider: string; auth_provider_id: string; display_name: string };
    expect(row.auth_provider).toBe("guest");
    expect(row.auth_provider_id).toBeTruthy();
    expect(row.display_name).toBe("Guest");
  });

  it("a fresh database has the same schema", async () => {
    const fresh = await startServer();
    const fdb = openDb(fresh);
    try {
      assertSchema(fdb);
    } finally {
      fdb.close();
    }
  });

  it("upgrades a pre-existing DB", async () => {
    const D = mkdtempSync(join(tmpdir(), "parity-k3-old-"));
    dirs.push(D);
    const old = new Database(join(D, "db.sqlite"));
    old.exec(OLD_SCHEMA_SQL);
    old.close();

    let s7 = await startServer({ dataDir: D });
    let db7 = openDb(s7);
    expect(columnNames(db7, "users")).toEqual(expect.arrayContaining(["password_hash", "last_seen_at"]));
    const project = db7
      .prepare("SELECT name, owner_id, is_template, template_slug FROM projects WHERE id = 'p1'")
      .get();
    expect(project).toEqual({ name: "Old project", owner_id: "u1", is_template: 0, template_slug: null });
    const user = db7.prepare("SELECT display_name FROM users WHERE id = 'u1'").get() as {
      display_name: string;
    };
    expect(user.display_name).toBe("Old user");
    const indexes = (db7.prepare("SELECT name FROM pragma_index_list('projects')").all() as { name: string }[]).map(
      (i) => i.name,
    );
    expect(indexes).toContain("projects_template_slug_idx");
    assertSchema(db7);

    const res = await request(s7, "GET", "/api/projects", { cookie: await authCookie("u1") });
    expect(res.status).toBe(200);
    expect(res.json<{ owned: { id: string }[] }>().owned.map((p) => p.id)).toEqual(["p1"]);

    db7.close();
    await s7.stop();
    s7 = await startServer({ dataDir: D });
    db7 = openDb(s7);
    assertSchema(db7);
    const again = db7
      .prepare("SELECT name, owner_id, is_template, template_slug FROM projects WHERE id = 'p1'")
      .get();
    expect(again).toEqual({ name: "Old project", owner_id: "u1", is_template: 0, template_slug: null });
  });
});
