//! Implemented by R-11.

pub mod diff;

use crate::db::Db;
use crate::error::AppError;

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
}

pub async fn record_edit(_db: &Db, _edit: RecordEdit) -> Result<(), AppError> {
    Ok(())
}
