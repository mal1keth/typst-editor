//! Read helpers shared by the owner routes (projects.rs), the share routes and the template
//! routes (routes/project-read.ts and the VFS list of routes/projects.ts:240-285).

use axum::extract::{OriginalUri, RawQuery};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine;
use serde_json::{json, Value};

use crate::db::models::ProjectRow;
use crate::error::AppError;
use crate::security::body_limit::MAX_REQUEST_BODY_BYTES;
use crate::security::paths::decode_path_tail;
use crate::state::AppState;
use crate::storage::{blocking, Storage};

/// Largest binary file the compiler is given.
const VFS_MAX_BINARY_BYTES: u64 = 5 * 1024 * 1024;

/// Largest font it is given: as large as an upload can be, since fonts for Chinese or Japanese often are over 5 MB.
const VFS_MAX_FONT_BYTES: u64 = MAX_REQUEST_BODY_BYTES as u64;
const FONT_EXTS: [&str; 5] = [".ttf", ".otf", ".ttc", ".woff", ".woff2"];

/// Extensions of the images, fonts, plugins and CBOR data Typst reads. The file routes serve them as raw bytes.
const BINARY_EXTS: [&str; 14] =
    [".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf", ".svg", ".ttf", ".otf", ".ttc", ".woff", ".woff2", ".wasm", ".cbor"];

pub(crate) fn file_not_found() -> AppError {
    AppError::json(StatusCode::NOT_FOUND, "File not found")
}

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
pub async fn project_with_files(state: &AppState, row: ProjectRow) -> Result<Value, AppError> {
    let mut v = serde_json::to_value(&row).map_err(AppError::internal)?;
    let storage = state.storage.clone();
    let files = blocking(move || storage.list_files(&row.id)).await?;
    v["files"] = serde_json::to_value(files).map_err(AppError::internal)?;
    Ok(v)
}

/// `project_with_files` for people outside the project: the owner's private fields are blanked (D-430).
pub async fn public_project(state: &AppState, row: ProjectRow, permission: &str) -> Result<Value, AppError> {
    let mut v = project_with_files(state, row).await?;
    for private in ["ownerId", "githubRepoFullName", "githubBranch", "githubLastSyncSha"] {
        v[private] = Value::Null;
    }
    v["permission"] = json!(permission);
    Ok(v)
}

/// The name and the still encoded file path of `<prefix><name>/files/<path>`. The raw path is split here
/// because axum's Path extractor would reject an undecodable tail itself (D-027).
pub fn name_and_file_tail<'a>(uri: &'a OriginalUri, prefix: &str) -> (String, &'a str) {
    uri.0
        .path()
        .strip_prefix(prefix)
        .and_then(|rest| rest.split_once('/'))
        .map(|(name, rest)| (name.to_owned(), rest.strip_prefix("files/").unwrap_or("")))
        .unwrap_or_default()
}

/// Body of `…/files-all`: every file the compiler needs, and the paths of the binary files left out as too large.
/// Each binary file has a version, which is another one once the file is; with `?binaries=listed` it comes without its
/// content, for a page that asks the file route for those it doesn't have (D-513).
/// Saves the project's dirty documents first (§2.6), so the disk holds their text.
pub async fn all_files_body(state: &AppState, project_id: &str, RawQuery(query): RawQuery) -> Result<Value, AppError> {
    let listed = query.as_deref() == Some("binaries=listed");
    state.collab.flush_project(project_id).await;
    let (st, id) = (state.storage.clone(), project_id.to_owned());
    blocking(move || {
        let (mut files, mut too_large) = (Vec::new(), Vec::new());
        for file in st.list_files(&id)?.into_iter().filter(|f| !f.is_directory) {
            if !is_binary_path(&file.path) {
                if let Some(content) = st.read_text(&id, &file.path)? {
                    files.push(json!({ "path": file.path, "content": content, "binary": false }));
                }
            } else if file.size_bytes > if has_ext(&file.path, &FONT_EXTS) { VFS_MAX_FONT_BYTES } else { VFS_MAX_BINARY_BYTES } {
                too_large.push(file.path);
            } else if let Some(version) = st.file_version(&id, &file.path)? {
                let mut entry = json!({ "path": file.path, "version": version, "binary": true });
                if !listed {
                    let Some(bytes) = st.read_bytes(&id, &file.path)? else { continue };
                    entry["content"] = base64::engine::general_purpose::STANDARD.encode(bytes).into();
                }
                files.push(entry);
            }
        }
        Ok(json!({ "files": files, "tooLarge": too_large, "maxBinaryBytes": VFS_MAX_BINARY_BYTES, "maxFontBytes": VFS_MAX_FONT_BYTES }))
    })
    .await
}

/// Answer for `…/files/<encodedPath>`: raw bytes for binary files, `{ path, content }` for text,
/// 404 when missing, 400 for malformed encoding or an unsafe path.
/// A text file whose document is open and dirty answers with the document's text (§2.6).
pub async fn file_response(state: &AppState, project_id: &str, encoded_tail: &str) -> Result<Response, AppError> {
    let file_path = decode_path_tail(encoded_tail)?;
    if file_path.is_empty() {
        return Err(AppError::json(StatusCode::BAD_REQUEST, "File path required"));
    }
    if is_binary_path(&file_path) {
        let bytes = state.storage.with_path(project_id, &file_path, Storage::read_bytes).await?;
        let content_type = [(header::CONTENT_TYPE, "application/octet-stream")];
        return Ok((content_type, bytes.ok_or_else(file_not_found)?).into_response());
    }
    let content = match state.collab.live_text(project_id, &file_path).await {
        Some(live) => live,
        None => {
            let saved = state.storage.with_path(project_id, &file_path, Storage::read_text).await?;
            saved.ok_or_else(file_not_found)?
        }
    };
    Ok(Json(json!({ "path": file_path, "content": content })).into_response())
}
