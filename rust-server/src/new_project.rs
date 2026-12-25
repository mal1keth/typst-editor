//! The rows of a new project, inserted under the project limits.

use rusqlite::{params, Connection, TransactionBehavior};

use crate::db::models::{get_project, ProjectRow};
use crate::db::users::{count_projects, is_guest};
use crate::error::AppError;
use crate::guests::{at_project_limit, guest_limit_error};
use crate::history::forget_project_history_bytes;
use crate::quota::Refusal;
use crate::state::AppState;
use crate::storage::{blocking, Storage};

/// A `project_files` row: path, whether it is a folder, size in bytes.
pub type FileRow = (String, bool, Option<i64>);

pub struct NewProject {
    pub id: String,
    pub name: String,
    pub owner_id: String,
    pub main_file: String,
    pub copied_from_template: Option<String>,
    pub files: Vec<FileRow>,
}

/// Inserts the project and its file rows. The limits are checked in the same IMMEDIATE transaction
/// (D-043, D-444.9).
pub async fn insert_project(state: &AppState, guest: bool, new: NewProject) -> Result<ProjectRow, AppError> {
    let max_projects = state.storage.quota().max_projects();
    state
        .db
        .call(move |conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            check_project_limits(&tx, &new.owner_id, guest, max_projects)?;
            tx.execute(
                "INSERT INTO projects (id, name, owner_id, main_file, copied_from_template) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![new.id, new.name, new.owner_id, new.main_file, new.copied_from_template],
            )?;
            insert_file_rows(&tx, &new.id, &new.files)?;
            let project = get_project(&tx, &new.id)?;
            tx.commit()?;
            project.ok_or_else(|| AppError::internal("the new project vanished"))
        })
        .await
}

/// Inserts the project and writes its files with `write`; a project whose files fail is taken back. The lock
/// is taken before the project is in the list, so deleting it waits for the files. All of it runs on its own
/// task: a client that goes away leaves no half-made project.
pub async fn create_with_files(
    state: &AppState,
    guest: bool,
    new: NewProject,
    write: impl FnOnce(&Storage, &str) -> Result<(), AppError> + Send + 'static,
) -> Result<ProjectRow, AppError> {
    let state = state.clone();
    let created = tokio::spawn(async move {
        let id = new.id.clone();
        let _guard = state.project_locks.lock(&id).await;
        let project = insert_project(&state, guest, new).await?;
        let (storage, i) = (state.storage.clone(), id.clone());
        let written = blocking(move || {
            storage.ensure_project_dir(&i)?;
            write(&storage, &i)
        });
        if let Err(e) = written.await {
            remove_new_project(&state, id).await;
            return Err(e);
        }
        Ok(project)
    });
    created.await.map_err(AppError::internal)?
}

pub fn insert_file_rows(conn: &Connection, project_id: &str, rows: &[FileRow]) -> rusqlite::Result<()> {
    for (path, is_dir, size) in rows {
        conn.execute(
            "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![nanoid::nanoid!(), project_id, path, is_dir, size],
        )?;
    }
    Ok(())
}

/// The cap of a guest, or `limit` projects (0 = off, templates not counted) for a registered account. Run it
/// in the transaction that inserts the project.
pub fn check_project_limits(conn: &Connection, owner_id: &str, guest: bool, limit: u64) -> Result<(), AppError> {
    if guest {
        return if at_project_limit(conn, owner_id)? { Err(guest_limit_error()) } else { Ok(()) };
    }
    if limit == 0 || is_guest(conn, owner_id)? == Some(true) || count_projects(conn, owner_id)? < limit {
        return Ok(());
    }
    Err(Refusal::ProjectLimit { limit }.into())
}

/// Takes back a project whose files could not be written. Best effort. The caller holds the project's
/// lock, so no save of an open document is half-way.
pub async fn remove_new_project(state: &AppState, id: String) {
    if let Err(e) = state.db.execute("DELETE FROM projects WHERE id = ?1", [id.clone()]).await {
        tracing::warn!("Could not remove the row of new project {id}: {e}");
    }
    let (storage, ids) = (state.storage.clone(), [id.clone()]);
    let _ = tokio::task::spawn_blocking(move || storage.remove_project_dirs(&ids)).await;
    // The project was in the list until now: a document opened meanwhile must not save its folder back.
    state.collab.discard(&id, None).await;
    forget_project_history_bytes(&id);
}
