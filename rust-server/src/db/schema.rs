//! The database schema: apps/server/src/db/init.ts statement for statement.
//! Additive and idempotent; never drops or renames anything (the live volume).

use rusqlite::Connection;

/// Add a column unless the table already has it. SQLite has no
/// `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, so check PRAGMA table_info.
fn add_column_if_missing(conn: &Connection, table: &str, column: &str, ddl: &str) -> rusqlite::Result<()> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let names = stmt.query_map([], |row| row.get::<_, String>(1))?.collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);
    if names.iter().any(|n| n == column) {
        return Ok(());
    }
    conn.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {ddl}"))
}

/// Bring any database (fresh or created by an older version) to the current shape.
pub fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "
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
  ",
    )?;

    // Columns added after the first release, for databases created before them.
    add_column_if_missing(conn, "users", "password_hash", "TEXT")?;
    add_column_if_missing(conn, "users", "last_seen_at", "TEXT")?;

    add_column_if_missing(conn, "projects", "is_template", "INTEGER NOT NULL DEFAULT 0")?;
    add_column_if_missing(conn, "projects", "template_slug", "TEXT")?;
    add_column_if_missing(conn, "projects", "template_category", "TEXT")?;
    add_column_if_missing(conn, "projects", "template_description", "TEXT")?;
    add_column_if_missing(conn, "projects", "template_order", "INTEGER")?;
    add_column_if_missing(conn, "projects", "template_updated", "TEXT")?;
    add_column_if_missing(conn, "projects", "copied_from_template", "TEXT")?;

    // Indexes on added columns must come after the columns exist.
    conn.execute_batch("CREATE UNIQUE INDEX IF NOT EXISTS projects_template_slug_idx ON projects(template_slug)")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The DDL of rust-server/src/db/schema.rs at a4bf284 (the pre-rewrite server).
    const OLD_DDL: &str = "
        CREATE TABLE users (
            id TEXT PRIMARY KEY, auth_provider TEXT NOT NULL DEFAULT 'github',
            auth_provider_id TEXT NOT NULL, email TEXT, github_id INTEGER, github_login TEXT,
            display_name TEXT NOT NULL, avatar_url TEXT, github_access_token TEXT, password_hash TEXT,
            created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
        );
        CREATE UNIQUE INDEX users_provider_idx ON users(auth_provider, auth_provider_id);
        CREATE TABLE projects (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id),
            main_file TEXT NOT NULL DEFAULT 'main.typ', github_repo_full_name TEXT,
            github_branch TEXT DEFAULT 'main', github_last_sync_sha TEXT,
            created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
        );
        CREATE INDEX projects_owner_idx ON projects(owner_id);
        CREATE TABLE project_files (
            id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            path TEXT NOT NULL, is_directory INTEGER DEFAULT 0, size_bytes INTEGER,
            last_modified TEXT DEFAULT (datetime('now'))
        );
        CREATE UNIQUE INDEX files_project_path_idx ON project_files(project_id, path);
        CREATE TABLE share_links (
            id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            token TEXT NOT NULL UNIQUE, permission TEXT NOT NULL DEFAULT 'read',
            created_by TEXT NOT NULL REFERENCES users(id), expires_at TEXT, max_uses INTEGER,
            use_count INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1,
            created_at TEXT DEFAULT (datetime('now'))
        );
        CREATE TABLE collaborators (
            id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            user_id TEXT NOT NULL REFERENCES users(id), permission TEXT NOT NULL DEFAULT 'read',
            added_via_share_link TEXT REFERENCES share_links(id),
            created_at TEXT DEFAULT (datetime('now'))
        );
        CREATE UNIQUE INDEX collab_project_user_idx ON collaborators(project_id, user_id);
    ";

    fn objects(conn: &Connection) -> Vec<(String, String, Option<String>)> {
        let mut stmt = conn
            .prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
            .unwrap();
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    }

    fn columns(conn: &Connection, table: &str) -> Vec<String> {
        let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})")).unwrap();
        stmt.query_map([], |r| r.get::<_, String>(1)).unwrap().collect::<Result<Vec<_>, _>>().unwrap()
    }

    #[test]
    fn migrate_twice_is_a_no_op() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let first = objects(&conn);
        migrate(&conn).unwrap();
        assert_eq!(objects(&conn), first);
        let tables: Vec<_> = first.iter().filter(|o| o.0 == "table").map(|o| o.1.as_str()).collect();
        assert_eq!(
            tables,
            ["collaborators", "edit_history", "edit_history_files", "project_files", "projects", "share_links", "users"]
        );
        assert!(first.iter().any(|o| o.1 == "projects_template_slug_idx"));
    }

    #[test]
    fn old_database_gains_columns_and_indexes() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(OLD_DDL).unwrap();
        conn.execute_batch(
            "INSERT INTO users (id, auth_provider_id, display_name) VALUES ('u1', 'p', 'Ann');
             INSERT INTO projects (id, name, owner_id) VALUES ('p1', 'Doc', 'u1');",
        )
        .unwrap();
        migrate(&conn).unwrap();
        assert!(columns(&conn, "users").contains(&"last_seen_at".to_string()));
        let projects = columns(&conn, "projects");
        for c in [
            "is_template", "template_slug", "template_category", "template_description",
            "template_order", "template_updated", "copied_from_template",
        ] {
            assert!(projects.contains(&c.to_string()), "missing {c}");
        }
        let names: Vec<_> = objects(&conn).into_iter().map(|o| o.1).collect();
        for n in ["projects_template_slug_idx", "edit_history_project_idx", "edit_history_files_idx", "edit_history_files"] {
            assert!(names.contains(&n.to_string()), "missing {n}");
        }
        let (name, is_tpl): (String, i64) = conn
            .query_row("SELECT name, is_template FROM projects WHERE id='p1'", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!((name.as_str(), is_tpl), ("Doc", 0));
        migrate(&conn).unwrap();
    }

    #[test]
    fn open_creates_layout_and_enables_foreign_keys() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("nested").join("data");
        let db = crate::db::open(&data).unwrap();
        assert!(data.join("db.sqlite").is_file());
        assert!(data.join("projects").is_dir());
        let (fk, mode, sync): (i64, String, i64) = db
            .call_blocking(|c| {
                let fk = c.query_row("PRAGMA foreign_keys", [], |r| r.get(0))?;
                let mode = c.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
                let sync = c.query_row("PRAGMA synchronous", [], |r| r.get(0))?;
                Ok((fk, mode, sync))
            })
            .unwrap();
        assert_eq!((fk, mode.as_str(), sync), (1, "wal", 1));
        // Reopening an existing database works and keeps it intact.
        drop(db);
        crate::db::open(&data).unwrap();
    }
}
