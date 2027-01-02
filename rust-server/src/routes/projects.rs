//! Project CRUD and file routes (routes/projects.ts:105-571). History routes are R-11's.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{OriginalUri, Path, RawQuery, State};
use axum::http::header::{self, HeaderValue};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{json, Value};
use tokio::sync::OwnedMutexGuard;

use crate::auth::session::{authorize, require_auth};
use crate::db::models::{get_project, Permission, ProjectRow, PROJECT_COLUMNS};
use crate::error::AppError;
use crate::guests::{guest_at_project_limit, guest_limit_error, guest_write_limit_error, project_owner_is_guest};
use crate::history::{file_changes, kept_text, not_kept, record_edit, DiffType, EditSource, FileChange, RecordEdit};
use crate::http::json::{field, js_trim, opt_str, truthy, JsonBody};
use crate::line_endings::{apply_eol, detect_eol, normalize_eol};
use crate::new_project::{create_with_files, NewProject};
use crate::quota;
use crate::routes::file_ops::{exists_conflict, parent_blocked, upsert_file_row};
use crate::routes::project_read::{all_files_body, file_not_found, file_response, project_with_files};
use crate::security::content_disposition::content_disposition;
use crate::security::paths::{decode_path_tail, resolve_project_path};
use crate::state::AppState;
use crate::storage::{blocking, Storage};
use crate::time::now_iso;
use crate::ws::canonical_path;
use crate::ws::persist::text_hash;

/// Name as a Typst string literal: `\` and `"` escaped, other control characters written as
/// `\u{..}`, so it cannot end the string or run markup.
fn typst_string(text: &str) -> String {
    let mut out = String::from("\"");
    for c in text.chars() {
        match c {
            '\\' | '"' => {
                out.push('\\');
                out.push(c);
            }
            '\u{0}'..='\u{1f}' | '\u{7f}' | '\u{2028}' | '\u{2029}' => {
                out.push_str(&format!("\\u{{{:x}}}", c as u32));
            }
            _ => out.push(c),
        }
    }
    out.push('"');
    out
}

/// The text of a new blank document (routes/projects.ts:37-81).
pub fn starter_document(name: &str) -> String {
    STARTER_TEMPLATE.replace("@@TITLE@@", &typst_string(name))
}

const STARTER_TEMPLATE: &str = r####"#set document(title: @@TITLE@@)
#set page(paper: "a4", margin: 1in, numbering: "1", footer-descent: 30pt - 10pt * 0.683)
#set text(font: ("New Computer Modern", "Libertinus Serif"), size: 10pt, number-type: "lining", fill: black, lang: "en", region: "IN", hyphenate: true, overhang: false)
#set par(justify: true, leading: (1.2 - 0.683) * 1em, spacing: (1.2 - 0.683) * 1em, first-line-indent: 1.5em)
#set block(spacing: 1.2em)
#set heading(numbering: "1.1")
// LaTeX heading sizes, line heights and spacing: (size, line, above, below).
#let sizes = ((14.4pt, 18pt, 15.07pt, 9.9pt), (12pt, 14pt, 13.99pt, 6.46pt), (10pt, 12pt, 13.99pt, 6.46pt))
#show heading: it => {
  let (size, line, above, below) = sizes.at(calc.min(it.level, 3) - 1)
  block(above: above + line - size * 0.683, below: below + 12pt - 10pt * 0.683, sticky: true, {
    set text(size: size, weight: "bold", hyphenate: false)
    set par(justify: false, first-line-indent: 0pt, leading: line - size * 0.683)
    if it.numbering != none { counter(heading).display(it.numbering); h(1em) }
    it.body
  })
}

// The title, set like the templates' title-block.
#v(52pt - 17.28pt * 0.683)
#align(center, block(below: 15pt + 12pt - 10pt * 0.683, {
  set par(justify: false, first-line-indent: 0pt, leading: 22pt - 17.28pt * 0.683)
  text(size: 17.28pt, @@TITLE@@)
}))

= Introduction

Start writing here.
"####;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/projects", get(list_projects).post(create_project))
        .route("/api/projects/{project_id}", get(get_one).patch(patch_project).delete(delete_project))
        .route("/api/projects/{project_id}/files-all", get(files_all))
        .route("/api/projects/{project_id}/files", axum::routing::post(create_file))
        .route("/api/projects/{project_id}/files/", get(get_file).put(put_file).delete(delete_file))
        .route("/api/projects/{project_id}/files/{*path}", get(get_file).put(put_file).delete(delete_file))
        .route("/api/projects/{project_id}/download/", get(download))
        .route("/api/projects/{project_id}/download/{*path}", get(download))
}

pub(crate) fn bad(msg: impl std::fmt::Display) -> AppError {
    AppError::json(StatusCode::BAD_REQUEST, msg)
}

/// The project id from the raw path. axum's Path extractor rejects a malformed wildcard tail with its own
/// text (400 "Invalid URL"); the routes with a tail need D-027's 400 {"error":"Invalid path"}.
pub(crate) fn project_id_from_uri(uri: &OriginalUri) -> String {
    uri.0
        .path()
        .strip_prefix("/api/projects/")
        .and_then(|r| r.split('/').next())
        .map(|seg| percent_encoding::percent_decode_str(seg).decode_utf8_lossy().into_owned())
        .unwrap_or_default()
}

/// The raw tail of the request path after `/api/projects/<id>/<kind>/`.
pub(crate) fn raw_tail<'a>(uri: &'a OriginalUri, id: &str, kind: &str) -> &'a str {
    let prefix = format!("/api/projects/{id}/{kind}/");
    uri.0.path().strip_prefix(prefix.as_str()).unwrap_or("")
}

/// Decoded, non-empty file path from the request path.
pub(crate) fn file_path_from(uri: &OriginalUri, id: &str, kind: &str) -> Result<String, AppError> {
    let p = decode_path_tail(raw_tail(uri, id, kind))?;
    if p.is_empty() {
        return Err(bad("File path required"));
    }
    Ok(p)
}

/// D-444.5: at most 32 segments and 1024 bytes.
pub(crate) fn check_path_length(path: &str) -> Result<(), AppError> {
    if path.len() > 1024 || path.split('/').filter(|s| !s.is_empty()).count() > 32 {
        return Err(bad("Path too long"));
    }
    Ok(())
}

pub(crate) fn project_value(row: &ProjectRow) -> Result<Value, AppError> {
    serde_json::to_value(row).map_err(AppError::internal)
}

pub(crate) async fn load_project(state: &AppState, id: &str) -> Result<ProjectRow, AppError> {
    let id = id.to_owned();
    let row = state.db.call(move |c| Ok(get_project(c, &id)?)).await?;
    row.ok_or_else(AppError::project_not_found)
}

/// Record a history entry (into `group`, else as `record_edit` groups it); a failure is logged and ignored (Node: best effort).
pub(crate) async fn record(state: &AppState, project_id: &str, user_id: &str, source: EditSource, group: Option<String>, change: FileChange) {
    let edit = RecordEdit {
        project_id: project_id.to_owned(),
        user_id: Some(user_id.to_owned()),
        others: Vec::new(),
        source,
        files: vec![change],
        summary: None,
        new_group: false,
    };
    if let Err(e) = record_edit(&state.db, edit, group).await {
        tracing::warn!("Could not record edit history for {project_id}: {e}");
    }
}

fn placeholders(n: usize) -> String {
    vec!["?"; n].join(",")
}

async fn list_projects(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, AppError> {
    let s = require_auth(&state, &headers).await?;
    let uid = s.user_id.clone();
    let (owned, collabs, collaborated, names) = state
        .db
        .call(move |c| {
            let owned = c
                .prepare(&format!("SELECT {PROJECT_COLUMNS} FROM projects WHERE owner_id = ?1"))?
                .query_map([&uid], ProjectRow::from_row)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let collabs = c
                .prepare("SELECT project_id, permission FROM collaborators WHERE user_id = ?1")?
                .query_map([&uid], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let mut collaborated: Vec<ProjectRow> = Vec::new();
            if !collabs.is_empty() {
                let sql = format!(
                    "SELECT {PROJECT_COLUMNS} FROM projects WHERE id IN ({})",
                    placeholders(collabs.len())
                );
                collaborated = c
                    .prepare(&sql)?
                    .query_map(rusqlite::params_from_iter(collabs.iter().map(|x| &x.0)), ProjectRow::from_row)?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
            }
            let slugs: HashSet<&String> = owned
                .iter()
                .chain(&collaborated)
                .filter_map(|p| p.copied_from_template.as_ref())
                .filter(|slug| !slug.is_empty())
                .collect();
            let mut names: HashMap<String, String> = HashMap::new();
            if !slugs.is_empty() {
                let sql = format!(
                    "SELECT template_slug, name FROM projects WHERE template_slug IN ({})",
                    placeholders(slugs.len())
                );
                names = c
                    .prepare(&sql)?
                    .query_map(rusqlite::params_from_iter(slugs), |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<rusqlite::Result<_>>()?;
            }
            Ok((owned, collabs, collaborated, names))
        })
        .await?;
    let decorate = |p: &ProjectRow, role: &str| -> Result<Value, AppError> {
        let mut v = project_value(p)?;
        v["copiedFromTemplateName"] = json!(p.copied_from_template.as_ref().and_then(|slug| names.get(slug)));
        v["role"] = json!(role);
        Ok(v)
    };
    let owned: Vec<Value> = owned.iter().map(|p| decorate(p, "owner")).collect::<Result<_, _>>()?;
    let collaborated: Vec<Value> = collaborated
        .iter()
        .map(|p| {
            let role = collabs.iter().find(|c| c.0 == p.id).map_or("read", |c| c.1.as_str());
            decorate(p, role)
        })
        .collect::<Result<_, _>>()?;
    Ok(Json(json!({ "owned": owned, "collaborated": collaborated })))
}

async fn create_project(
    State(state): State<AppState>,
    headers: HeaderMap,
    JsonBody(body): JsonBody,
) -> Result<(StatusCode, Json<Value>), AppError> {
    let s = require_auth(&state, &headers).await?;
    if s.is_guest && guest_at_project_limit(&state.db, &s.user_id).await? {
        return Err(guest_limit_error());
    }
    quota::ensure(quota::check_project_count(&state.db, &state.storage, &s.user_id, 1).await?)?;
    let name = match opt_str(&body, "name")?.map(js_trim) {
        Some(n) if !n.is_empty() => n.to_owned(),
        _ => return Err(bad("Name is required")),
    };
    let main_file = match field(&body, "mainFile")? {
        v if !truthy(v) => "main.typ".to_owned(),
        Some(Value::String(f)) => f.clone(),
        Some(_) => return Err(AppError::internal("TypeError: mainFile is not a string")),
        None => unreachable!(),
    };
    let id = nanoid::nanoid!();
    // Validate before the insert (D-031 b): no orphan row for an unsafe mainFile.
    resolve_project_path(state.storage.projects_dir(), &id, Some(&main_file))?;
    // D-440: the starter document counts against the account quota and the free-disk guard.
    let starter = starter_document(&name);
    quota::ensure(quota::check_owner_write(&state.db, &state.storage, &s.user_id, starter.len() as u64, 0).await?)?;
    let new = NewProject {
        id,
        name,
        owner_id: s.user_id,
        main_file: main_file.clone(),
        copied_from_template: None,
        files: vec![(main_file.clone(), false, Some(0))],
    };
    let project =
        create_with_files(&state, s.is_guest, new, move |st, id| st.write_file(id, &main_file, starter.as_bytes())).await?;
    Ok((StatusCode::CREATED, Json(project_value(&project)?)))
}

async fn get_one(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    authorize(&state, &headers, &id, Permission::Read).await?;
    let project = load_project(&state, &id).await?;
    Ok(Json(project_with_files(&state, project).await?))
}

async fn patch_project(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    JsonBody(body): JsonBody,
) -> Result<Json<Value>, AppError> {
    authorize(&state, &headers, &id, Permission::Owner).await?;
    let project = load_project(&state, &id).await?;
    let slug = project.template_slug.clone().filter(|s| !s.is_empty());

    let visibility = match field(&body, "isTemplate")? {
        None => None,
        Some(Value::Bool(b)) => {
            if slug.is_none() {
                return Err(bad("Not a template"));
            }
            Some(*b)
        }
        Some(_) => return Err(bad("isTemplate must be true or false")),
    };
    let name = match field(&body, "name")? {
        v if !truthy(v) => None,
        Some(Value::String(n)) => Some(js_trim(n).to_owned()),
        _ => return Err(AppError::internal("TypeError: name.trim is not a function")),
    };
    let main_file = match field(&body, "mainFile")? {
        v if !truthy(v) => None,
        Some(Value::String(f)) => Some(f.clone()),
        _ => return Err(AppError::internal("TypeError: mainFile is not a string")),
    };
    if name.is_some() || main_file.is_some() || visibility.is_some() {
        state
            .db
            .execute(
                "UPDATE projects SET name = COALESCE(?1, name), main_file = COALESCE(?2, main_file), \
                 is_template = COALESCE(?3, is_template), updated_at = ?4 WHERE id = ?5",
                (name, main_file.clone(), visibility, now_iso(), id.clone()),
            )
            .await?;
    }
    if main_file.is_some() {
        state.thumbnails.notify_project_changed(&id);
    }
    if let (Some(visible), Some(slug)) = (visibility, slug.as_deref()) {
        if visible {
            state.thumbnails.register_template_project(&id, slug);
            state.thumbnails.schedule(slug, Duration::ZERO);
        } else {
            state.thumbnails.unregister_template_project(&id);
        }
    }
    let updated = load_project(&state, &id).await?;
    Ok(Json(project_value(&updated)?))
}

async fn delete_project(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    authorize(&state, &headers, &id, Permission::Owner).await?;
    let guard = state.project_locks.lock(&id).await;
    let (db, st, i) = (state.db.clone(), state.storage.clone(), id.clone());
    // One task that holds the guard: a client that leaves cannot stop it half-way, with the row gone and the files kept.
    let _guard = blocking(move || {
        db.call_blocking(|c| {
            let tx = c.transaction()?;
            // D-500: seeding must not bring a deleted template back.
            tx.execute(
                "INSERT OR IGNORE INTO deleted_templates (slug) \
                 SELECT template_slug FROM projects WHERE id = ?1 AND template_slug IS NOT NULL",
                [&i],
            )?;
            tx.execute("DELETE FROM projects WHERE id = ?1", [&i])?;
            Ok(tx.commit()?)
        })?;
        if let Err(e) = st.delete_pdf(&i) {
            tracing::warn!("Could not remove the PDF of deleted project {i}: {e}");
        }
        st.delete_project_dir(&i)?;
        // D-085.4: its recovery files go with it; a failure is logged, never the request's.
        if let Err(e) = st.delete_recovery_dir(&i) {
            tracing::warn!("Could not remove the recovery files of deleted project {i}: {e}");
        }
        Ok(guard)
    })
    .await?;
    // The directory is gone: no open document may save it back (§2.6).
    state.collab.discard(&id, None).await;
    // D-447.5: a new project with this id must not read the old project's cached history bytes.
    crate::history::forget_project_history_bytes(&id);
    Ok(Json(json!({ "ok": true })))
}

async fn files_all(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    query: RawQuery,
) -> Result<Json<Value>, AppError> {
    authorize(&state, &headers, &id, Permission::Read).await?;
    Ok(Json(all_files_body(&state, &id, query).await?))
}

async fn get_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    uri: OriginalUri,
) -> Result<Response, AppError> {
    let id = project_id_from_uri(&uri);
    authorize(&state, &headers, &id, Permission::Read).await?;
    file_response(&state, &id, raw_tail(&uri, &id, "files")).await
}

/// The string `content`, or "" when absent/null/falsy as `body.content || ""` would be.
/// A truthy non-string is a 400 (D-432; Node throws, 500).
fn content_or_empty(v: Option<&Value>) -> Result<String, AppError> {
    match v {
        v if !truthy(v) => Ok(String::new()),
        Some(Value::String(s)) => Ok(s.clone()),
        _ => Err(bad("Content must be a string")),
    }
}

/// D-434: the guest caps follow the project's owner, as the WebSocket save does (Node: the requester).
async fn check_guest_caps(state: &AppState, id: &str, path: &str, bytes: usize) -> Result<(), AppError> {
    if !project_owner_is_guest(&state.db, id).await? {
        return Ok(());
    }
    let over = state
        .storage
        .with_path(id, path, move |st, id, path| guest_write_limit_error(st, id, path, bytes as u64))
        .await?;
    over.map_or(Ok(()), Err)
}

/// Writes `content` to the file and tells the thumbnails and the open documents (D-300), once the account
/// quota and the free-disk guard allow it (D-440; the replaced file's bytes count out).
async fn write_text(
    state: &AppState,
    guard: &Arc<OwnedMutexGuard<()>>,
    id: &str,
    path: &str,
    content: &str,
) -> Result<(), AppError> {
    let existing = state.storage.with_path(id, path, Storage::file_size).await?;
    let (is_new, replaced, size) = (existing.is_none(), existing.unwrap_or(0), content.len() as u64);
    let new_dirs = if is_new { state.storage.missing_parents(id, path)? } else { 0 };
    let added = quota::write_cost(path, size, replaced, is_new, new_dirs);
    let file_added = quota::file_cost(size, is_new, new_dirs);
    quota::ensure(quota::check_project_write_file(&state.db, &state.storage, id, added, replaced, file_added).await?)?;
    let text = content.to_owned();
    state.storage.with_path(id, path, move |st, id, path| st.write_file(id, path, text.as_bytes())).await?;
    state.thumbnails.notify_project_changed(id);
    state.collab.reload_locked(guard, id, Some(path)).await;
    Ok(())
}

async fn put_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    uri: OriginalUri,
    JsonBody(body): JsonBody,
) -> Result<Json<Value>, AppError> {
    let id = project_id_from_uri(&uri);
    let s = authorize(&state, &headers, &id, Permission::Write).await?;
    let file_path = file_path_from(&uri, &id, "files")?;
    check_path_length(&file_path)?;
    // D-301: one guard for the flush, the write and the reload (shared with the flush, D-095).
    let guard = state.lock_project(&id).await?;
    let before_flush = state.storage.with_path(&id, &file_path, Storage::read_text).await?;
    // Unsaved edits reach the disk and history first, so the disk copy below is current.
    state.collab.flush_locked(&guard, &id, Some(&file_path)).await;
    let content = field(&body, "content")?;
    // Read after the flush: it holds the open document's text.
    let old = state.storage.with_path(&id, &file_path, Storage::read_text).await?;
    // D-320.3: a conditional save; an absent or non-string baseHash is unconditional.
    if let Some(Value::String(base)) = field(&body, "baseHash")? {
        if text_hash(&normalize_eol(old.as_deref().unwrap_or(""))) != *base {
            return Err(AppError::json_code(
                StatusCode::CONFLICT,
                "This file changed since this tab loaded it",
                "stale",
            ));
        }
    }
    // N9 (D-903, D-909): a string body keeps the line endings of the file it replaces, i.e. the
    // disk copy's style (the live text below is always "\n").
    let eol = detect_eol(old.as_deref().unwrap_or(""));
    // D-432: absent, null or any non-string content is a 400 (Node throws, 500).
    let not_text = || bad("Content must be a string");
    let content = match content {
        // Refused after the guest caps, whose 413 comes first.
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(apply_eol(text, eol).into_owned()),
        Some(_) => return Err(not_text()),
    };
    check_guest_caps(&state, &id, &file_path, content.as_ref().map_or(0, String::len)).await?;
    let content = content.ok_or_else(not_text)?;
    write_text(&state, &guard, &id, &file_path, &content).await?;

    if old.as_deref() != Some(content.as_str()) {
        // Typing that this save replaces stays in the history as the end of its own group (D-504.3).
        let group = (old != before_flush).then(|| nanoid::nanoid!());
        let diff_type = if old.is_some() { DiffType::Modify } else { DiffType::Create };
        let change = FileChange {
            path: file_path.clone(),
            diff_type,
            old_content: old,
            new_content: Some(content.clone()),
        };
        record(&state, &id, &s.user_id, EditSource::Edit, group, change).await;
    }

    state
        .db
        .execute(
            "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) VALUES (?1, ?2, ?3, 0, ?4) \
             ON CONFLICT(project_id, path) DO UPDATE SET size_bytes = excluded.size_bytes, last_modified = ?5",
            (nanoid::nanoid!(), id, file_path.clone(), content.len() as i64, now_iso()),
        )
        .await?;
    Ok(Json(json!({ "ok": true, "path": file_path })))
}

/// Puts a text of the history back into its file (D-505): a save like any other, with an entry of its own, so
/// it is undone by putting the text before it back. `groupId` is null when the file already has the text.
pub(crate) async fn revert_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    JsonBody(body): JsonBody,
) -> Result<Json<Value>, AppError> {
    let s = authorize(&state, &headers, &id, Permission::Write).await?;
    let (Some(path), Some(text)) = (opt_str(&body, "path")?, opt_str(&body, "text")?) else {
        return Err(bad("Path and text are required"));
    };
    check_path_length(path)?;
    let guard = state.lock_project(&id).await?;
    // The unsaved typing this replaces goes to the disk and the history first.
    state.collab.flush_locked(&guard, &id, Some(path)).await;
    let taken = state
        .storage
        .with_path(&id, path, |st, id, path| {
            let full = st.file_path(id, path)?;
            if full.is_dir() || parent_blocked(&st.project_dir(id)?, &full) {
                return Ok(true);
            }
            // Bytes that are not text are in no history: a restore over them could not be undone.
            Ok(st.read_bytes(id, path)?.is_some_and(|bytes| String::from_utf8(bytes).is_err()))
        })
        .await?;
    if taken {
        let msg = "Something else has this file's name or its folder's name now. Rename that first, then restore the file.";
        return Err(AppError::json_code(StatusCode::CONFLICT, msg, "exists"));
    }
    let Some(kept) = kept_text(&state.db, &id, text).await? else {
        return Err(AppError::json(StatusCode::NOT_FOUND, "This version is no longer in the history"));
    };
    let old = state.storage.with_path(&id, path, Storage::read_text).await?;
    if old.as_deref().map(normalize_eol).as_ref() == Some(&kept) {
        return Ok(Json(json!({ "groupId": null, "created": false })));
    }
    let content = apply_eol(&kept, detect_eol(old.as_deref().unwrap_or(""))).into_owned();
    check_guest_caps(&state, &id, path, content.len()).await?;
    let group = nanoid::nanoid!();
    write_text(&state, &guard, &id, path, &content).await?;
    let size = content.len() as i64;
    let created = old.is_none();
    let diff_type = if created { DiffType::Create } else { DiffType::Modify };
    let change = FileChange { path: path.to_owned(), diff_type, old_content: old, new_content: Some(content) };
    record(&state, &id, &s.user_id, EditSource::Revert, Some(group.clone()), change).await;
    upsert_file_row(&state, &id, path, size).await?;
    Ok(Json(json!({ "groupId": group, "created": created })))
}

async fn create_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    JsonBody(body): JsonBody,
) -> Result<(StatusCode, Json<Value>), AppError> {
    let s = authorize(&state, &headers, &id, Permission::Write).await?;
    let file_path = match opt_str(&body, "path")?.map(js_trim) {
        Some(p) if !p.is_empty() => p.to_owned(),
        _ => return Err(bad("Path is required")),
    };
    check_path_length(&file_path)?;
    // D-301: the reload below runs under this guard.
    let guard = state.lock_project(&id).await?;
    // D-315.1, D-308: a dirty open document reaches the disk and history first; then anything at
    // the path (file or folder) is a 409 before anything is written (creating never overwrites).
    state.collab.flush_locked(&guard, &id, Some(&file_path)).await;
    let taken = state
        .storage
        .with_path(&id, &file_path, |st, id, path| {
            let full = st.file_path(id, path)?;
            // D-317.2: a regular file where a parent folder is needed is the same 409.
            Ok(full.exists() || parent_blocked(&st.project_dir(id)?, &full))
        })
        .await?;
    if taken {
        return Err(exists_conflict());
    }
    let is_dir = truthy(field(&body, "isDirectory")?);
    let content_field = field(&body, "content")?;
    let size = if truthy(content_field) { content_or_empty(content_field)?.len() as i64 } else { 0 };

    if is_dir {
        let new_dirs = state.storage.missing_parents(&id, &file_path)?;
        let added = quota::write_cost(&file_path, 0, 0, true, new_dirs);
        quota::ensure(quota::check_project_write(&state.db, &state.storage, &id, added, 0).await?)?;
        state.storage.with_path(&id, &file_path, Storage::create_dir).await?;
    } else {
        let content = content_or_empty(content_field)?;
        check_guest_caps(&state, &id, &file_path, content.len()).await?;
        write_text(&state, &guard, &id, &file_path, &content).await?;
        let change = FileChange {
            path: file_path.clone(),
            diff_type: DiffType::Create,
            old_content: None,
            new_content: Some(content),
        };
        record(&state, &id, &s.user_id, EditSource::FileCreate, None, change).await;
    }

    state
        .db
        .execute(
            "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) VALUES (?1, ?2, ?3, ?4, ?5)",
            (nanoid::nanoid!(), id, file_path.clone(), is_dir, size),
        )
        .await?;
    Ok((StatusCode::CREATED, Json(json!({ "ok": true, "path": file_path }))))
}

async fn delete_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    uri: OriginalUri,
) -> Result<Json<Value>, AppError> {
    let id = project_id_from_uri(&uri);
    let s = authorize(&state, &headers, &id, Permission::Write).await?;
    let file_path = file_path_from(&uri, &id, "files")?;
    // Shared with the flush (D-095): a save never outlives it unguarded.
    let _guard = state.lock_project(&id).await?;
    // Save unsaved edits first so history gets the final text (§2.6).
    state.collab.flush_locked(&_guard, &id, Some(&file_path)).await;
    // A folder is removed recursively (D-009 K2-BUG-2). What goes is recorded first (D-511.1).
    let (is_dir, (files, skipped)) = state
        .storage
        .with_path(&id, &file_path, |st, id, path| {
            if !st.file_path(id, path)?.is_dir() {
                let old_content = st.read_text(id, path)?;
                let change = FileChange { path: path.to_owned(), diff_type: DiffType::Delete, old_content, new_content: None };
                return Ok((false, (vec![change], 0)));
            }
            let below = format!("{}/", canonical_path(path));
            let files = st.list_files(id).unwrap_or_else(|e| {
                tracing::warn!("Could not record the deleted folder of {id}: {e}");
                Vec::new()
            });
            let files = files.into_iter().filter(|f| !f.is_directory && f.path.starts_with(&below));
            Ok((true, file_changes(st, id, files.map(|f| (f.path, None)).collect())))
        })
        .await?;
    let summary = not_kept(is_dir.then(|| format!("Deleted the folder {file_path}")), skipped);
    let edit = RecordEdit {
        project_id: id.clone(),
        user_id: Some(s.user_id),
        others: Vec::new(),
        source: EditSource::FileDelete,
        files,
        summary,
        new_group: false,
    };
    if let Err(e) = record_edit(&state.db, edit, None).await {
        tracing::warn!("Could not record edit history for {id}: {e}");
    }
    state.storage.with_path(&id, &file_path, Storage::delete).await?;
    // Drop the open documents without saving, so no save writes the file back (§2.6).
    state.collab.discard(&id, Some(&file_path)).await;
    state.thumbnails.notify_project_changed(&id);
    if is_dir {
        let below = format!("{}/", file_path.trim_end_matches('/'));
        let sql = "DELETE FROM project_files WHERE project_id = ?1 AND (path = ?2 OR substr(path, 1, length(?3)) = ?3)";
        state.db.execute(sql, (id, file_path, below)).await?;
    } else {
        state.db.execute("DELETE FROM project_files WHERE project_id = ?1 AND path = ?2", (id, file_path)).await?;
    }
    Ok(Json(json!({ "ok": true })))
}

async fn download(
    State(state): State<AppState>,
    headers: HeaderMap,
    uri: OriginalUri,
) -> Result<Response, AppError> {
    let id = project_id_from_uri(&uri);
    authorize(&state, &headers, &id, Permission::Read).await?;
    let file_path = file_path_from(&uri, &id, "download")?;
    state.collab.flush_project(&id).await;
    let bytes = state.storage.with_path(&id, &file_path, Storage::read_bytes).await?.ok_or_else(file_not_found)?;
    let name = match file_path.rsplit('/').next() {
        Some(n) if !n.is_empty() => n,
        _ => file_path.as_str(),
    };
    let mut res = bytes.into_response();
    res.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/octet-stream"));
    res.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&content_disposition(name)).map_err(AppError::internal)?,
    );
    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NODE_MY_ESSAY: &str = r####"#set document(title: "My essay")
#set page(paper: "a4", margin: 1in, numbering: "1", footer-descent: 30pt - 10pt * 0.683)
#set text(font: ("New Computer Modern", "Libertinus Serif"), size: 10pt, number-type: "lining", fill: black, lang: "en", region: "IN", hyphenate: true, overhang: false)
#set par(justify: true, leading: (1.2 - 0.683) * 1em, spacing: (1.2 - 0.683) * 1em, first-line-indent: 1.5em)
#set block(spacing: 1.2em)
#set heading(numbering: "1.1")
// LaTeX heading sizes, line heights and spacing: (size, line, above, below).
#let sizes = ((14.4pt, 18pt, 15.07pt, 9.9pt), (12pt, 14pt, 13.99pt, 6.46pt), (10pt, 12pt, 13.99pt, 6.46pt))
#show heading: it => {
  let (size, line, above, below) = sizes.at(calc.min(it.level, 3) - 1)
  block(above: above + line - size * 0.683, below: below + 12pt - 10pt * 0.683, sticky: true, {
    set text(size: size, weight: "bold", hyphenate: false)
    set par(justify: false, first-line-indent: 0pt, leading: line - size * 0.683)
    if it.numbering != none { counter(heading).display(it.numbering); h(1em) }
    it.body
  })
}

// The title, set like the templates' title-block.
#v(52pt - 17.28pt * 0.683)
#align(center, block(below: 15pt + 12pt - 10pt * 0.683, {
  set par(justify: false, first-line-indent: 0pt, leading: 22pt - 17.28pt * 0.683)
  text(size: 17.28pt, "My essay")
}))

= Introduction

Start writing here.
"####;

    #[test]
    fn starter_document_equals_nodes_output() {
        assert_eq!(starter_document("My essay"), NODE_MY_ESSAY);
        let hostile = r##"#panic("x") *bold*"##;
        let lit = r##""#panic(\"x\") *bold*""##;
        assert_eq!(starter_document(hostile), NODE_MY_ESSAY.replace("\"My essay\"", lit));
        let ctl = "a\\b\"c`$<@[]_ \u{1}";
        let lit = r##""a\\b\"c`$<@[]_ \u{1}""##;
        assert_eq!(starter_document(ctl), NODE_MY_ESSAY.replace("\"My essay\"", lit));
        assert_eq!(typst_string("\u{7f}\u{2028}\u{2029}\u{1f}"), "\"\\u{7f}\\u{2028}\\u{2029}\\u{1f}\"");
    }

    // ---- D-043 concurrency tests ----
    use crate::auth::jwt::{sign_session, SESSION_TTL_SECS};
    use crate::config::Config;
    use axum::body::Body;
    use axum::http::Request;
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    fn test_state(dir: &std::path::Path) -> AppState {
        let data = dir.to_string_lossy().into_owned();
        let config = Config::from_lookup(move |k| (k == "DATA_DIR").then(|| data.clone())).unwrap();
        AppState::new(config).unwrap()
    }

    async fn sql(st: &AppState, q: &'static str) {
        st.db.call(move |c| Ok(c.execute_batch(q)?)).await.unwrap();
    }

    async fn send(st: &AppState, method: &str, uri: &str, user: &str, body: String) -> (u16, Value) {
        let token = sign_session(&st.config.jwt_secret, user, None, SESSION_TTL_SECS);
        let req = Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(Body::from(body))
            .unwrap();
        let res = router().with_state(st.clone()).oneshot(req).await.unwrap();
        let status = res.status().as_u16();
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    #[tokio::test]
    async fn a_deleted_template_is_not_seeded_again_but_a_hidden_one_keeps_its_row() {
        let (data, tpl) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        for slug in ["gone", "hidden", "kept"] {
            let dir = tpl.path().join(slug);
            std::fs::create_dir(&dir).unwrap();
            std::fs::write(dir.join("main.typ"), "x").unwrap();
            let manifest = r#"{"name":"N","category":"legal","description":"d","order":1,"updated":"2026-01"}"#;
            std::fs::write(dir.join("template.json"), manifest).unwrap();
        }
        let st = test_state(data.path());
        let seed = || crate::templates::seed::seed_from_dir(&st, tpl.path());
        // (slug, id, owner) of every template project, hidden ones too.
        let rows = || {
            st.db.call(|c| {
                let mut q = c.prepare("SELECT template_slug, id, owner_id FROM projects ORDER BY template_slug")?;
                let rows = q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
                Ok(rows.collect::<rusqlite::Result<Vec<(String, String, String)>>>()?)
            })
        };
        assert_eq!(seed().await.unwrap().created, ["gone", "hidden", "kept"]);
        let before = rows().await.unwrap();
        let (_, gone, owner) = &before[0];
        let hide = json!({ "isTemplate": false }).to_string();
        assert_eq!(send(&st, "PATCH", &format!("/api/projects/{}", before[1].1), owner, hide).await.0, 200);
        assert_eq!(send(&st, "DELETE", &format!("/api/projects/{gone}"), owner, String::new()).await.0, 200);

        assert!(seed().await.unwrap().created.is_empty());
        assert_eq!(rows().await.unwrap(), before[1..]);

        // Removing the row brings it back (D-500).
        sql(&st, "DELETE FROM deleted_templates").await;
        assert_eq!(seed().await.unwrap().created, ["gone"]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_guest_writes_cannot_exceed_the_project_cap() {
        let dir = tempfile::tempdir().unwrap();
        let st = test_state(dir.path());
        sql(&st, "INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('g','guest','g','G'); \
                  INSERT INTO projects (id, name, owner_id, main_file) VALUES ('p','P','g','main.typ')").await;
        st.storage.ensure_project_dir("p").unwrap();
        for n in 0..3 {
            st.storage.write_file("p", &format!("big{n}.txt"), &vec![b'x'; 5 * 1024 * 1024]).unwrap();
        }
        let mb = "a".repeat(1024 * 1024);
        let mut tasks = Vec::new();
        for n in 0..10 {
            let (st, mb) = (st.clone(), mb.clone());
            tasks.push(tokio::spawn(async move {
                let body = json!({ "content": mb }).to_string();
                send(&st, "PUT", &format!("/api/projects/p/files/f{n}.txt"), "g", body).await
            }));
        }
        let (mut ok, mut rejected) = (0, 0);
        for t in tasks {
            let (status, body) = t.await.unwrap();
            match status {
                200 => ok += 1,
                413 => {
                    assert_eq!(body["code"], "guest_project_limit");
                    rejected += 1;
                }
                other => panic!("unexpected status {other}"),
            }
        }
        let total = st.storage.project_dir_size("p").unwrap();
        assert!(total <= crate::guests::GUEST_MAX_PROJECT_BYTES, "total {total} exceeds the cap");
        assert!(ok >= 1, "at least one write must land (ok {ok}, rejected {rejected})");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_creates_at_limit_minus_one_create_exactly_one_project() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().to_string_lossy().into_owned();
        let config = Config::from_lookup(move |k| match k {
            "DATA_DIR" => Some(data.clone()),
            "ACCOUNT_MAX_PROJECTS" => Some("5".to_owned()),
            _ => None,
        })
        .unwrap();
        let st = AppState::new(config).unwrap();
        sql(&st, "INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('r','github','r','R')").await;
        for n in 0..4 {
            let i = format!("pre{n}");
            st.db
                .call(move |c| {
                    c.execute(
                        "INSERT INTO projects (id, name, owner_id, main_file) VALUES (?1, 'P', 'r', 'main.typ')",
                        [i],
                    )?;
                    Ok(())
                })
                .await
                .unwrap();
        }
        let mut tasks = Vec::new();
        for _ in 0..100 {
            let st = st.clone();
            tasks.push(tokio::spawn(async move {
                send(&st, "POST", "/api/projects", "r", json!({ "name": "n" }).to_string()).await
            }));
        }
        let (mut created, mut refused) = (0, 0);
        for t in tasks {
            let (status, body) = t.await.unwrap();
            match status {
                201 => created += 1,
                403 => {
                    assert_eq!(body["code"], "project_limit");
                    refused += 1;
                }
                other => panic!("unexpected status {other}"),
            }
        }
        assert_eq!((created, refused), (1, 99));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_guest_creates_stop_at_the_project_limit() {
        let dir = tempfile::tempdir().unwrap();
        let st = test_state(dir.path());
        sql(&st, "INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('g','guest','g','G')").await;
        for n in 0..19 {
            let i = format!("pre{n}");
            st.db
                .call(move |c| {
                    c.execute(
                        "INSERT INTO projects (id, name, owner_id, main_file) VALUES (?1, 'P', 'g', 'main.typ')",
                        [i],
                    )?;
                    Ok(())
                })
                .await
                .unwrap();
        }
        let mut tasks = Vec::new();
        for _ in 0..10 {
            let st = st.clone();
            tasks.push(tokio::spawn(async move {
                send(&st, "POST", "/api/projects", "g", json!({ "name": "n" }).to_string()).await
            }));
        }
        let (mut created, mut refused) = (0, 0);
        for t in tasks {
            let (status, body) = t.await.unwrap();
            match status {
                201 => created += 1,
                403 => {
                    assert_eq!(body["code"], "guest_limit");
                    refused += 1;
                }
                other => panic!("unexpected status {other}"),
            }
        }
        assert_eq!((created, refused), (1, 9));
        let n: i64 = st
            .db
            .call(|c| Ok(c.query_row("SELECT count(*) FROM projects WHERE owner_id='g'", [], |r| r.get(0))?))
            .await
            .unwrap();
        assert_eq!(n, 20);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_puts_chain_their_history() {
        let dir = tempfile::tempdir().unwrap();
        let st = test_state(dir.path());
        sql(&st, "INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('u','github','u','U'); \
                  INSERT INTO projects (id, name, owner_id, main_file) VALUES ('p','P','u','main.typ')").await;
        st.storage.ensure_project_dir("p").unwrap();
        st.storage.write_file("p", "main.typ", b"v0").unwrap();
        let mut tasks = Vec::new();
        for n in 1..=8 {
            let st = st.clone();
            tasks.push(tokio::spawn(async move {
                send(&st, "PUT", "/api/projects/p/files/main.typ", "u", json!({ "content": format!("v{n}") }).to_string())
                    .await
            }));
        }
        for t in tasks {
            assert_eq!(t.await.unwrap().0, 200);
        }
        // Every save started from the text of the one before it, so they are one entry.
        let on_disk = st.storage.read_text("p", "main.typ").unwrap();
        let kept = st.db.call(|c| Ok(crate::history::kept_texts(c))).await.unwrap();
        assert_eq!(kept, [(Some("v0".into()), on_disk)]);
    }
}
