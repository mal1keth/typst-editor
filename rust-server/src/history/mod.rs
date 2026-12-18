//! Implemented by R-11.

pub mod diff;

use crate::db::Db;
use crate::error::AppError;
use crate::line_endings::normalize_eol;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditSource {
    Edit,
    GithubPull,
    FileCreate,
    FileDelete,
}

impl EditSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            EditSource::Edit => "edit",
            EditSource::GithubPull => "github_pull",
            EditSource::FileCreate => "file_create",
            EditSource::FileDelete => "file_delete",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiffType {
    Create,
    Modify,
    Delete,
}

#[derive(Debug, Clone)]
pub struct FileChange {
    pub path: String,
    pub diff_type: DiffType,
    pub old_content: Option<String>,
    pub new_content: Option<String>,
}

#[derive(Debug, Clone)]
pub struct RecordEdit {
    pub project_id: String,
    pub user_id: Option<String>,
    pub source: EditSource,
    pub files: Vec<FileChange>,
    pub summary: Option<String>,
    /// Start a group of its own even for an edit by a user with one in the last 5 minutes (D-039).
    pub new_group: bool,
}

const GROUP_WINDOW_MS: i64 = 5 * 60 * 1000;

impl DiffType {
    fn as_str(&self) -> &'static str {
        match self {
            DiffType::Create => "create",
            DiffType::Modify => "modify",
            DiffType::Delete => "delete",
        }
    }
}

fn unified_diff(f: &FileChange) -> Option<String> {
    match (f.diff_type, &f.old_content, &f.new_content) {
        (DiffType::Modify, Some(o), Some(n)) => Some(diff::create_patch(&f.path, o, n)),
        (DiffType::Create, _, Some(n)) => Some(diff::create_patch(&f.path, "", n)),
        (DiffType::Delete, Some(o), _) => Some(diff::create_patch(&f.path, o, "")),
        _ => None,
    }
}

/// history.ts `recordEdit` (N9, D-904): both sides normalised to "\n"; a modify whose sides are
/// then equal is dropped.
fn normalize_files(files: Vec<FileChange>) -> Vec<FileChange> {
    files
        .into_iter()
        .map(|f| FileChange {
            old_content: f.old_content.map(|c| normalize_eol(&c)),
            new_content: f.new_content.map(|c| normalize_eol(&c)),
            ..f
        })
        .filter(|f| !(f.diff_type == DiffType::Modify && f.old_content == f.new_content))
        .collect()
}

/// Record an edit history entry with unified diffs (lib/history.ts recordEdit).
///
/// The entry and its file rows are committed in one transaction (CI-2): committed one statement
/// at a time, another connection (the parity harness, an sqlite3 shell) could read an entry
/// whose diff was not there yet, for as long as the next commit took. With synchronous=FULL each
/// of those commits waits for an fsync, which on Linux takes milliseconds. Node commits them one
/// by one too, but with no fsync between (better-sqlite3 runs WAL at synchronous=NORMAL), so its
/// gap is a fraction of a millisecond.
pub async fn record_edit(db: &Db, edit: RecordEdit) -> Result<(), AppError> {
    record_edit_with(db, edit, None).await
}

/// D-204: records exactly as `record_edit` does, but into `group_id` with no group lookup.
pub async fn record_edit_in_group(db: &Db, edit: RecordEdit, group_id: String) -> Result<(), AppError> {
    record_edit_with(db, edit, Some(group_id)).await
}

async fn record_edit_with(db: &Db, mut edit: RecordEdit, forced_group: Option<String>) -> Result<(), AppError> {
    // D-904: diff text with normalised line endings; drop EOL-only modifies.
    edit.files = normalize_files(std::mem::take(&mut edit.files));
    if edit.files.is_empty() {
        return Ok(());
    }
    // Diffs can be huge: compute them before taking the DB mutex.
    let diffs: Vec<Option<String>> = edit.files.iter().map(unified_diff).collect();
    db.call(move |conn| {
        // Immediate: the group lookup and the inserts see and write one state (D-017).
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut group_id: Option<String> = forced_group;
        if group_id.is_none() && edit.source == EditSource::Edit && !edit.new_group {
            if let Some(uid) = edit.user_id.as_deref() {
                let recent: Option<(String, Option<String>)> = tx
                    .query_row(
                        "SELECT group_id, created_at FROM edit_history WHERE project_id = ?1 AND user_id = ?2 AND source = 'edit' ORDER BY created_at DESC LIMIT 1",
                        rusqlite::params![edit.project_id, uid],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .map(Some)
                    .or_else(|e| match e {
                        rusqlite::Error::QueryReturnedNoRows => Ok(None),
                        e => Err(e),
                    })?;
                if let Some((gid, created_at)) = recent {
                    // Node: createdAt! (a NULL would throw); a NULL or unparseable date gives NaN
                    // there, and NaN < window is false, so a new group.
                    let created_at = created_at.unwrap_or_default();
                    let with_z = if created_at.ends_with('Z') { created_at } else { format!("{created_at}Z") };
                    if let Some(t) = crate::time::parse_js_date(&with_z) {
                        let elapsed = crate::time::now_millis() - t.timestamp_millis();
                        if elapsed < GROUP_WINDOW_MS {
                            group_id = Some(gid);
                        }
                    }
                }
            }
        }
        let group_id = group_id.unwrap_or_else(|| nanoid::nanoid!());

        let history_id = nanoid::nanoid!();
        let summary = edit.summary.as_deref().filter(|s| !s.is_empty());
        tx.execute(
            "INSERT INTO edit_history (id, project_id, user_id, source, summary, group_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![history_id, edit.project_id, edit.user_id, edit.source.as_str(), summary, group_id],
        )?;
        for (f, diff) in edit.files.iter().zip(diffs.iter()) {
            tx.execute(
                "INSERT INTO edit_history_files (id, history_id, file_path, diff_type, unified_diff) VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![nanoid::nanoid!(), history_id, f.path, f.diff_type.as_str(), diff],
            )?;
        }
        tx.commit()?;
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn db() -> (tempfile::TempDir, Db) {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::open(dir.path()).unwrap();
        db.call_blocking(|c| {
            c.execute(
                "INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('u', 'local', 'u', 'U')",
                [],
            )?;
            c.execute("INSERT INTO projects (id, name, owner_id) VALUES ('p', 'P', 'u')", [])?;
            Ok(())
        })
        .unwrap();
        (dir, db)
    }

    fn edit(files: Vec<FileChange>) -> RecordEdit {
        RecordEdit {
            project_id: "p".into(),
            user_id: None,
            source: EditSource::Edit,
            files,
            summary: Some("Offline edits restored over newer text".into()),
            new_group: true,
        }
    }

    fn modify(path: &str, old: &str, new: &str) -> FileChange {
        FileChange {
            path: path.into(),
            diff_type: DiffType::Modify,
            old_content: Some(old.into()),
            new_content: Some(new.into()),
        }
    }

    fn counts(conn: &Connection) -> (i64, i64) {
        let n = |sql: &str| conn.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
        (n("SELECT COUNT(*) FROM edit_history"), n("SELECT COUNT(*) FROM edit_history_files"))
    }

    /// CI-2: the entry and its file rows are one transaction, so another connection never sees
    /// an entry without its files: a file row that cannot be written leaves nothing behind.
    #[tokio::test]
    async fn an_entry_and_its_files_are_committed_together() {
        let (dir, db) = db();
        let files = vec![modify("a.typ", "Hello world", "Hello world!"), modify("b.typ", "x", "y")];
        record_edit(&db, edit(files)).await.unwrap();
        let reader = Connection::open(dir.path().join("db.sqlite")).unwrap();
        assert_eq!(counts(&reader), (1, 2));

        // The second file row fails: the entry and the first file row are rolled back.
        db.call_blocking(|c| {
            c.execute_batch(
                "CREATE TEMP TRIGGER fail_b BEFORE INSERT ON edit_history_files WHEN NEW.file_path = 'b.typ' \
                 BEGIN SELECT RAISE(ABORT, 'no'); END;",
            )?;
            Ok(())
        })
        .unwrap();
        let files = vec![modify("a.typ", "1", "2"), modify("b.typ", "3", "4")];
        assert!(record_edit(&db, edit(files)).await.is_err());
        assert_eq!(counts(&reader), (1, 2));
        // The connection is usable afterwards (no transaction left open).
        record_edit(&db, edit(vec![modify("a.typ", "5", "6")])).await.unwrap();
        assert_eq!(counts(&reader), (2, 3));
    }

    /// D-204: a forced group is used as is; `record_edit`'s own grouping is unchanged.
    #[tokio::test]
    async fn record_edit_in_group_forces_the_group() {
        let (_dir, db) = db();
        let groups = |db: &Db| {
            db.call_blocking(|c| {
                let mut st = c.prepare("SELECT group_id FROM edit_history ORDER BY rowid")?;
                let rows = st.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .unwrap()
        };
        record_edit_in_group(&db, edit(vec![modify("a.typ", "1", "2")]), "G".into()).await.unwrap();
        record_edit_in_group(&db, edit(vec![modify("a.typ", "2", "3")]), "G".into()).await.unwrap();
        record_edit(&db, edit(vec![modify("a.typ", "3", "4")])).await.unwrap();
        record_edit(&db, edit(vec![modify("a.typ", "4", "5")])).await.unwrap();
        let g = groups(&db);
        assert_eq!(&g[..2], ["G", "G"]);
        // `new_group` edits still each get their own group.
        assert_ne!(g[2], "G");
        assert_ne!(g[2], g[3]);
        // A user's recent edit still groups as before.
        let mut e = edit(vec![modify("a.typ", "5", "6")]);
        e.user_id = Some("u".into());
        e.new_group = false;
        record_edit(&db, e.clone()).await.unwrap();
        e.files = vec![modify("a.typ", "6", "7")];
        record_edit(&db, e).await.unwrap();
        let g = groups(&db);
        assert_eq!(g[4], g[5]);
    }
}
