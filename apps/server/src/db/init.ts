import { db } from "./index.js";

/**
 * Create tables if they don't exist and run in-code migrations.
 * Idempotent; called once at server start (and by the test setup).
 */
export function initDb(): void {
  const sqlite = (db as any).$client;
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      auth_provider TEXT NOT NULL DEFAULT 'github',
      auth_provider_id TEXT NOT NULL,
      email TEXT,
      github_id INTEGER,
      github_login TEXT,
      display_name TEXT NOT NULL,
      avatar_url TEXT,
      github_access_token TEXT,
      password_hash TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    -- Add password_hash column if it doesn't exist (migration for existing DBs)
    -- SQLite doesn't have IF NOT EXISTS for ALTER TABLE, so we handle this in code below

    CREATE UNIQUE INDEX IF NOT EXISTS users_provider_idx ON users(auth_provider, auth_provider_id);

    CREATE TABLE IF NOT EXISTS projects (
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

    CREATE INDEX IF NOT EXISTS projects_owner_idx ON projects(owner_id);

    CREATE TABLE IF NOT EXISTS project_files (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      is_directory INTEGER DEFAULT 0,
      size_bytes INTEGER,
      last_modified TEXT DEFAULT (datetime('now'))
    );

    CREATE UNIQUE INDEX IF NOT EXISTS files_project_path_idx ON project_files(project_id, path);

    CREATE TABLE IF NOT EXISTS share_links (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      token TEXT NOT NULL UNIQUE,
      permission TEXT NOT NULL DEFAULT 'read',
      created_by TEXT NOT NULL REFERENCES users(id),
      expires_at TEXT,
      max_uses INTEGER,
      use_count INTEGER DEFAULT 0,
      is_active INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS collaborators (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id),
      permission TEXT NOT NULL DEFAULT 'read',
      added_via_share_link TEXT REFERENCES share_links(id),
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE UNIQUE INDEX IF NOT EXISTS collab_project_user_idx ON collaborators(project_id, user_id);

    CREATE TABLE IF NOT EXISTS edit_history (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      user_id TEXT REFERENCES users(id),
      source TEXT NOT NULL DEFAULT 'edit',
      summary TEXT,
      group_id TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS edit_history_project_idx ON edit_history(project_id, created_at);

    CREATE TABLE IF NOT EXISTS edit_history_files (
      id TEXT PRIMARY KEY,
      history_id TEXT NOT NULL REFERENCES edit_history(id) ON DELETE CASCADE,
      file_path TEXT NOT NULL,
      diff_type TEXT NOT NULL DEFAULT 'modify',
      unified_diff TEXT
    );

    CREATE INDEX IF NOT EXISTS edit_history_files_idx ON edit_history_files(history_id);
  `);

  // Migration: add password_hash column to existing databases
  try {
    sqlite.exec(`ALTER TABLE users ADD COLUMN password_hash TEXT`);
  } catch {
    // Column already exists
  }
}
