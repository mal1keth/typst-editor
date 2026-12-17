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
pub async fn record_edit(db: &Db, mut edit: RecordEdit) -> Result<(), AppError> {
    // D-904: diff text with normalised line endings; drop EOL-only modifies.
    edit.files = normalize_files(std::mem::take(&mut edit.files));
    if edit.files.is_empty() {
        return Ok(());
    }
    // Diffs can be huge: compute them before taking the DB mutex.
    let diffs: Vec<Option<String>> = edit.files.iter().map(unified_diff).collect();
    db.call(move |conn| {
        let mut group_id: Option<String> = None;
        if edit.source == EditSource::Edit && !edit.new_group {
            if let Some(uid) = edit.user_id.as_deref() {
                let recent: Option<(String, Option<String>)> = conn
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
        conn.execute(
            "INSERT INTO edit_history (id, project_id, user_id, source, summary, group_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![history_id, edit.project_id, edit.user_id, edit.source.as_str(), summary, group_id],
        )?;
        for (f, diff) in edit.files.iter().zip(diffs.iter()) {
            conn.execute(
                "INSERT INTO edit_history_files (id, history_id, file_path, diff_type, unified_diff) VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![nanoid::nanoid!(), history_id, f.path, f.diff_type.as_str(), diff],
            )?;
        }
        Ok(())
    })
    .await
}
