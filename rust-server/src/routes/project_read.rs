//! Read helpers shared by the owner routes (projects.rs), the share routes and the template
//! routes (routes/project-read.ts and the VFS list of routes/projects.ts:240-285).

use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine;
use serde_json::{json, Value};

use crate::db::models::{FileEntry, ProjectRow};
use crate::error::AppError;
use crate::security::paths::decode_path_tail;
use crate::state::AppState;
use crate::storage::Storage;

/// Binary extensions the Typst compiler can use (images, fonts). PDFs are skipped entirely.
const VFS_BINARY_EXTS: [&str; 9] = [".png", ".jpg", ".jpeg", ".gif", ".svg", ".ttf", ".otf", ".woff", ".woff2"];
const VFS_MAX_BINARY_BYTES: u64 = 5 * 1024 * 1024;

/// Extensions served as raw bytes by the file routes.
const BINARY_EXTS: [&str; 10] =
    [".png", ".jpg", ".jpeg", ".gif", ".pdf", ".svg", ".ttf", ".otf", ".woff", ".woff2"];

fn has_ext(path: &str, exts: &[&str]) -> bool {
    let lower = path.to_lowercase();
    exts.iter().any(|e| lower.ends_with(e))
}

/// D-309: whether `path` has a binary extension (`BINARY_EXTS`, case-insensitive): the file
/// routes serve it as raw bytes and sockets never open it as text.
pub fn is_binary_path(path: &str) -> bool {
    has_ext(path, &BINARY_EXTS)
}

/// Body of `…/project`: the project row and its file list.
pub fn project_with_files(state: &AppState, row: &ProjectRow) -> Result<Value, AppError> {
    let files = state.storage.list_files(&row.id)?;
    let mut v = serde_json::to_value(row).map_err(AppError::internal)?;
    let files = serde_json::to_value(files).map_err(AppError::internal)?;
    if let Value::Object(m) = &mut v {
        m.insert("files".into(), files);
    }
    Ok(v)
}

/// Body of `…/files-all`: every file the compiler needs.
/// Saves the project's dirty documents first (§2.6), so the disk holds their text.
pub async fn all_files_body(state: &AppState, project_id: &str) -> Result<Value, AppError> {
    state.collab.flush_project(project_id).await;
    let (st, id) = (state.clone(), project_id.to_owned());
    tokio::task::spawn_blocking(move || {
        let files = st.storage.list_files(&id)?;
        Ok(json!({ "files": build_vfs_file_list(&st.storage, &id, &files)? }))
    })
    .await
    .map_err(AppError::internal)?
}

/// The files-all list for the compiler VFS mount.
pub fn build_vfs_file_list(
    storage: &Storage,
    project_id: &str,
    files: &[FileEntry],
) -> Result<Vec<Value>, AppError> {
    let mut out = Vec::new();
    for file in files {
        if file.is_directory || has_ext(&file.path, &[".pdf"]) {
            continue;
        }
        if has_ext(&file.path, &VFS_BINARY_EXTS) {
            if file.size_bytes > VFS_MAX_BINARY_BYTES {
                continue;
            }
            if let Some(bytes) = storage.read_bytes(project_id, &file.path)? {
                let content = base64::engine::general_purpose::STANDARD.encode(bytes);
                out.push(json!({ "path": file.path, "content": content, "binary": true }));
            }
        } else if let Some(content) = storage.read_text(project_id, &file.path)? {
            out.push(json!({ "path": file.path, "content": content, "binary": false }));
        }
    }
    Ok(out)
}

/// Answer for `…/files/<encodedPath>`: raw bytes for binary files, `{ path, content }` for text,
/// 404 when missing, 400 for malformed encoding or an unsafe path.
/// A text file whose document is open and dirty answers with the document's text (§2.6).
pub async fn file_response(state: &AppState, project_id: &str, encoded_tail: &str) -> Response {
    match file_response_inner(state, project_id, encoded_tail).await {
        Ok(r) => r,
        Err(e) => e.into_response(),
    }
}

async fn file_response_inner(state: &AppState, project_id: &str, encoded_tail: &str) -> Result<Response, AppError> {
    let file_path = decode_path_tail(encoded_tail)?;
    if file_path.is_empty() {
        return Err(AppError::json(StatusCode::BAD_REQUEST, "File path required"));
    }
    if !has_ext(&file_path, &BINARY_EXTS) {
        if let Some(content) = state.collab.live_text(project_id, &file_path).await {
            return Ok(Json(json!({ "path": file_path, "content": content })).into_response());
        }
    }
    let (st, id) = (state.clone(), project_id.to_owned());
    tokio::task::spawn_blocking(move || read_file_response(&st, &id, &file_path))
        .await
        .map_err(AppError::internal)?
}

fn read_file_response(state: &AppState, project_id: &str, file_path: &str) -> Result<Response, AppError> {
    let file_path = file_path.to_owned();
    if has_ext(&file_path, &BINARY_EXTS) {
        let Some(bytes) = state.storage.read_bytes(project_id, &file_path)? else {
            return Err(AppError::json(StatusCode::NOT_FOUND, "File not found"));
        };
        let mut res = bytes.into_response();
        res.headers_mut()
            .insert(header::CONTENT_TYPE, HeaderValue::from_static("application/octet-stream"));
        return Ok(res);
    }
    let Some(content) = state.storage.read_text(project_id, &file_path)? else {
        return Err(AppError::json(StatusCode::NOT_FOUND, "File not found"));
    };
    Ok(Json(json!({ "path": file_path, "content": content })).into_response())
}
