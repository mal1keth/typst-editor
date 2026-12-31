//! The database schema, as numbered migrations recorded in `schema_version` (D-400).
//! Every migration follows D-401 (written while Node was the rollback, which ignored the table; since the Node
//! server's retirement, D-229, the rollback is a previously published image, and relaxing these rules is the owner's call):
//! - it only adds (CREATE TABLE, CREATE INDEX on new objects, ADD COLUMN); never DROP or RENAME;
//! - a column added to a Node table is nullable or has a constant DEFAULT; no triggers;
//! - Rust treats rows Node wrote in between (NULL columns, missing rows) as valid.
//!
//! Migration 1 `baseline` is apps/server/src/db/init.ts statement for statement and must
//! stay idempotent. Never edit an applied migration: add a new one.

use rusqlite::Connection;

/// One numbered, additive schema step.
#[derive(Clone, Copy)]
pub struct Migration {
    pub version: u32,
    pub name: &'static str,
    pub up: fn(&Connection) -> rusqlite::Result<()>,
}

/// Versions are exactly 1, 2, 3, ... in order (checked by a unit test).
pub const MIGRATIONS: &[Migration] = &[
    Migration { version: 1, name: "baseline", up: baseline },
    Migration { version: 2, name: "collaborator_removals", up: collaborator_removals },
    Migration { version: 3, name: "deleted_templates", up: deleted_templates },
    Migration { version: 4, name: "pdf_links", up: pdf_links },
    Migration { version: 5, name: "history_texts", up: history_texts },
    Migration { version: 6, name: "comments", up: comments },
    Migration { version: 7, name: "github_imports", up: github_imports },
    Migration { version: 8, name: "history_editors", up: history_editors },
];

const VERSION_DDL: &str = "CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (datetime('now')))";

/// The version of the last migration (0 if there are none).
pub fn latest() -> u32 {
    MIGRATIONS.last().map_or(0, |m| m.version)
}

/// The highest applied version; 0 when `schema_version` is missing or empty.
pub fn current_version(conn: &Connection) -> rusqlite::Result<u32> {
    let exists: i64 =
        conn.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'", [], |r| r.get(0))?;
    if exists == 0 {
        return Ok(0);
    }
    conn.query_row("SELECT COALESCE(MAX(version), 0) FROM schema_version", [], |r| r.get(0))
}

/// Refuse a database whose recorded name for a version differs from this binary's migration of
/// that version (two branches shipped different migrations under one number). Versions this
/// binary does not know are left alone (D-400.4).
fn check_recorded_names(conn: &Connection, migrations: &[Migration]) -> rusqlite::Result<()> {
    let mut stmt = conn.prepare("SELECT version, name FROM schema_version")?;
    let recorded = stmt.query_map([], |r| Ok((r.get::<_, u32>(0)?, r.get::<_, String>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
    for (v, recorded_name) in recorded {
        if let Some(m) = migrations.iter().find(|m| m.version == v) {
            if m.name != recorded_name {
                let msg = format!("schema version {v} is recorded as \"{recorded_name}\" but this server's migration {v} is \"{}\"", m.name);
                tracing::error!(version = v, recorded = %recorded_name, name = m.name, "{msg}");
                return Err(rusqlite::Error::InvalidParameterName(msg));
            }
        }
    }
    Ok(())
}

/// Apply every migration not yet recorded, each in its own BEGIN IMMEDIATE transaction.
pub fn run(conn: &Connection, migrations: &[Migration]) -> rusqlite::Result<()> {
    let mut from: Option<u32> = None;
    let mut to = 0;
    for m in migrations {
        let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
        tx.execute_batch(VERSION_DDL)?;
        check_recorded_names(&tx, migrations)?;
        let current = current_version(&tx)?;
        if m.version <= current {
            tx.commit()?;
            continue;
        }
        let step = (|| -> rusqlite::Result<()> {
            (m.up)(&tx)?;
            tx.execute("INSERT INTO schema_version (version, name) VALUES (?1, ?2)", rusqlite::params![m.version, m.name])?;
            tx.commit()
        })();
        if let Err(e) = step {
            tracing::error!(version = m.version, name = m.name, error = %e, "schema migration failed; rolled back");
            return Err(e);
        }
        from.get_or_insert(current);
        to = m.version;
    }
    if let Some(from) = from {
        tracing::info!(from, to, "schema migrated");
    }
    let db_version = current_version(conn)?;
    let server_version = migrations.last().map_or(0, |m| m.version);
    if db_version > server_version {
        tracing::warn!(db_version, server_version, "the database schema is newer than this server; continuing (migrations are additive, D-401)");
    }
    Ok(())
}

/// Bring the database to the latest version (fresh or created by Node or an older Rust).
pub fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    run(conn, MIGRATIONS)
}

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

/// Migration 1: the pre-D-400 schema (init.ts), idempotent on any database.
fn baseline(conn: &Connection) -> rusqlite::Result<()> {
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

/// Migration 2 (D-407): who was removed from a project and when, so a removal sticks.
/// No foreign key on `user_id`, so Node's user deletes never fail.
fn collaborator_removals(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS collaborator_removals (project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, user_id TEXT NOT NULL, removed_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (project_id, user_id))",
    )
}

/// Migration 3 (D-500): slugs of deleted templates, which seeding must not create again.
fn deleted_templates(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS deleted_templates (slug TEXT PRIMARY KEY)")
}

/// Migration 4 (D-501): the one public PDF link of a project.
fn pdf_links(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS pdf_links (project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, token TEXT NOT NULL UNIQUE, updated_at TEXT NOT NULL)",
    )
}

/// D-523: imports that run or failed; `id` is the project's to be.
fn github_imports(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE github_imports (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, \
         name TEXT NOT NULL, repo TEXT NOT NULL, error TEXT)",
    )
}

/// D-504: a history group's texts, each stored once per project. Existing entries keep their diffs and have no texts.
fn history_texts(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE history_texts (
           id INTEGER PRIMARY KEY,
           project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
           hash BLOB NOT NULL,
           data BLOB NOT NULL,
           UNIQUE (project_id, hash)
         );
         ALTER TABLE edit_history ADD COLUMN last_edit_at TEXT;
         ALTER TABLE edit_history_files ADD COLUMN before_id INTEGER REFERENCES history_texts(id);
         ALTER TABLE edit_history_files ADD COLUMN after_id INTEGER REFERENCES history_texts(id);
         CREATE INDEX edit_history_group_idx ON edit_history(group_id);
         CREATE INDEX edit_history_files_before_idx ON edit_history_files(before_id) WHERE before_id IS NOT NULL;
         CREATE INDEX edit_history_files_after_idx ON edit_history_files(after_id) WHERE after_id IS NOT NULL;",
    )
}

/// D-540: comments on text. A row without `thread_id` starts a thread and says where that stands. Ids are never
/// used again, so a tab that is behind can't reply to another thread than the one it shows.
fn comments(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE comments (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
           thread_id INTEGER REFERENCES comments(id) ON DELETE CASCADE,
           user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
           body TEXT NOT NULL,
           created_at TEXT NOT NULL,
           edited_at TEXT,
           path TEXT,
           anchor TEXT,
           words TEXT,
           resolved_at TEXT
         );
         CREATE INDEX comments_project_idx ON comments(project_id);
         CREATE INDEX comments_thread_idx ON comments(thread_id);
         CREATE INDEX comments_user_idx ON comments(user_id);",
    )
}

/// Who typed in an entry besides its user (D-550). An older server ignores the table; its deletes of entries and
/// accounts are followed by the foreign keys.
fn history_editors(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE edit_history_editors (
           history_id TEXT NOT NULL REFERENCES edit_history(id) ON DELETE CASCADE,
           user_id TEXT REFERENCES users(id) ON DELETE SET NULL
         );
         CREATE INDEX edit_history_editors_idx ON edit_history_editors(history_id);
         CREATE INDEX edit_history_editors_user_idx ON edit_history_editors(user_id) WHERE user_id IS NOT NULL;",
    )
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
    fn a_version_recorded_under_another_name_is_refused() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(VERSION_DDL).unwrap();
        conn.execute("INSERT INTO schema_version (version, name) VALUES (1, 'other')", []).unwrap();
        let err = migrate(&conn).unwrap_err().to_string();
        assert!(err.contains("schema version 1 is recorded as \"other\" but this server's migration 1 is \"baseline\""), "{err}");
        let rows: i64 = conn.query_row("SELECT COUNT(*) FROM schema_version", [], |r| r.get(0)).unwrap();
        assert_eq!(rows, 1);
        let tables: i64 = conn.query_row("SELECT COUNT(*) FROM sqlite_master WHERE name = 'users'", [], |r| r.get(0)).unwrap();
        assert_eq!(tables, 0);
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
            [
                "collaborator_removals", "collaborators", "comments", "deleted_templates", "edit_history", "edit_history_editors", "edit_history_files", "github_imports", "history_texts", "pdf_links", "project_files", "projects", "schema_version",
                "share_links", "users"
            ]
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
        assert_eq!(current_version(&conn).unwrap(), latest());
        migrate(&conn).unwrap();
    }

    #[test]
    fn current_version_is_zero_without_the_table() {
        let conn = Connection::open_in_memory().unwrap();
        assert_eq!(current_version(&conn).unwrap(), 0);
    }

    #[test]
    fn migrations_are_numbered_in_order() {
        let versions: Vec<u32> = MIGRATIONS.iter().map(|m| m.version).collect();
        assert_eq!(versions, (1..=MIGRATIONS.len() as u32).collect::<Vec<_>>());
        let mut names: Vec<_> = MIGRATIONS.iter().map(|m| m.name).collect();
        assert!(names.iter().all(|n| !n.is_empty()));
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), MIGRATIONS.len());
        assert_eq!(latest(), MIGRATIONS.last().unwrap().version);
    }

    #[test]
    fn fresh_database_records_every_migration() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let mut stmt = conn.prepare("SELECT version, name FROM schema_version ORDER BY version").unwrap();
        let rows = stmt.query_map([], |r| Ok((r.get::<_, u32>(0)?, r.get::<_, String>(1)?))).unwrap().collect::<Result<Vec<_>, _>>().unwrap();
        let expected: Vec<_> = MIGRATIONS.iter().map(|m| (m.version, m.name.to_string())).collect();
        assert_eq!(rows, expected);
    }

    #[test]
    fn node_created_database_only_gains_rust_tables() {
        let conn = Connection::open_in_memory().unwrap();
        // Same DDL as Node's init.ts.
        baseline(&conn).unwrap();
        let before: Vec<_> = objects(&conn).into_iter().filter(|o| !o.1.starts_with("edit_history")).collect();
        migrate(&conn).unwrap();
        let after: Vec<_> = objects(&conn).into_iter().filter(|o| !["schema_version", "collaborator_removals", "deleted_templates", "pdf_links", "history_texts", "github_imports"].contains(&o.1.as_str()) && !o.1.starts_with("edit_history") && !o.1.starts_with("comments")).collect();
        assert_eq!(after, before);
        assert_eq!(current_version(&conn).unwrap(), latest());
    }

    #[test]
    fn collaborator_removals_exists_on_a_fresh_database_at_version_two() {
        let conn = Connection::open_in_memory().unwrap();
        run(&conn, &MIGRATIONS[..2]).unwrap();
        assert_eq!(columns(&conn, "collaborator_removals"), ["project_id", "user_id", "removed_at"]);
        assert_eq!(current_version(&conn).unwrap(), 2);
    }

    #[test]
    fn migrating_from_version_one_adds_collaborator_removals() {
        let conn = Connection::open_in_memory().unwrap();
        run(&conn, &MIGRATIONS[..1]).unwrap();
        assert_eq!(current_version(&conn).unwrap(), 1);
        assert!(columns(&conn, "collaborator_removals").is_empty());
        run(&conn, &MIGRATIONS[..2]).unwrap();
        assert_eq!(current_version(&conn).unwrap(), 2);
        assert!(!columns(&conn, "collaborator_removals").is_empty());
    }

    #[test]
    fn migrating_from_version_two_adds_deleted_templates() {
        let conn = Connection::open_in_memory().unwrap();
        run(&conn, &MIGRATIONS[..2]).unwrap();
        assert!(columns(&conn, "deleted_templates").is_empty());
        run(&conn, &MIGRATIONS[..3]).unwrap();
        assert_eq!(current_version(&conn).unwrap(), 3);
        assert_eq!(columns(&conn, "deleted_templates"), ["slug"]);
    }

    #[test]
    fn migrating_from_version_three_adds_pdf_links() {
        let conn = Connection::open_in_memory().unwrap();
        run(&conn, &MIGRATIONS[..3]).unwrap();
        assert!(columns(&conn, "pdf_links").is_empty());
        run(&conn, &MIGRATIONS[..4]).unwrap();
        assert_eq!(current_version(&conn).unwrap(), 4);
        assert_eq!(columns(&conn, "pdf_links"), ["project_id", "token", "updated_at"]);
    }

    #[test]
    fn deleting_a_project_cascades_its_removal_rows() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON").unwrap();
        migrate(&conn).unwrap();
        conn.execute_batch(
            "INSERT INTO users (id, auth_provider_id, display_name) VALUES ('u1', 'p', 'Ann');
             INSERT INTO projects (id, name, owner_id) VALUES ('p1', 'Doc', 'u1');
             INSERT INTO collaborator_removals (project_id, user_id) VALUES ('p1', 'gone');",
        )
        .unwrap();
        conn.execute("DELETE FROM projects WHERE id = 'p1'", []).unwrap();
        let n: i64 = conn.query_row("SELECT COUNT(*) FROM collaborator_removals", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 0);
    }

    #[test]
    fn a_failing_migration_rolls_back_and_stops() {
        fn broken(c: &Connection) -> rusqlite::Result<()> {
            c.execute_batch("CREATE TABLE half_done (x INTEGER); SELECT * FROM no_such_table;")
        }
        let conn = Connection::open_in_memory().unwrap();
        let res = run(&conn, &[MIGRATIONS[0], Migration { version: 2, name: "broken", up: broken }]);
        assert!(res.is_err());
        assert_eq!(current_version(&conn).unwrap(), 1);
        let half: i64 = conn.query_row("SELECT COUNT(*) FROM sqlite_master WHERE name = 'half_done'", [], |r| r.get(0)).unwrap();
        assert_eq!(half, 0);
        assert!(run(&conn, &MIGRATIONS[..1]).is_ok());
    }

    #[test]
    fn a_newer_database_is_accepted() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn.execute("INSERT INTO schema_version (version, name) VALUES (?1, 'from-a-newer-server')", [latest() + 5]).unwrap();
        migrate(&conn).unwrap();
        assert_eq!(current_version(&conn).unwrap(), latest() + 5);
    }

    #[test]
    fn concurrent_starts_on_an_old_database_serialise() {
        use std::sync::{Arc, Barrier};
        use std::time::Duration;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db.sqlite");
        {
            let conn = Connection::open(&path).unwrap();
            conn.query_row("PRAGMA journal_mode = WAL", [], |r| r.get::<_, String>(0)).unwrap();
            conn.execute_batch(OLD_DDL).unwrap();
        }
        let barrier = Arc::new(Barrier::new(4));
        let handles: Vec<_> = (0..4)
            .map(|_| {
                let path = path.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    let conn = Connection::open(&path).unwrap();
                    conn.busy_timeout(Duration::from_secs(20)).unwrap();
                    barrier.wait();
                    migrate(&conn)
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap().unwrap();
        }
        let conn = Connection::open(&path).unwrap();
        let projects = columns(&conn, "projects");
        for c in [
            "is_template", "template_slug", "template_category", "template_description",
            "template_order", "template_updated", "copied_from_template",
        ] {
            assert_eq!(projects.iter().filter(|n| n.as_str() == c).count(), 1, "column {c}");
        }
        let n: u32 = conn.query_row("SELECT COUNT(*) FROM schema_version", [], |r| r.get(0)).unwrap();
        assert_eq!(n, latest());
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
