//! Project CRUD and file routes (routes/projects.ts:105-571). History routes are R-11's.

use std::time::Duration;

use axum::extract::{OriginalUri, Path, State};
use axum::http::header::{self, HeaderValue};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

use crate::auth::session::{require_auth, require_project_access};
use crate::db::models::{get_project, Permission, ProjectRow, PROJECT_COLUMNS};
use crate::error::AppError;
use crate::guests::{guest_at_project_limit, GUEST_PROJECT_LIMIT, guest_limit_error, guest_write_limit_error, project_owner_is_guest};
use crate::history::{record_edit, DiffType, EditSource, FileChange, RecordEdit};
use crate::http::json::{field, js_trim, opt_str, truthy, JsonBody};
use crate::line_endings::{apply_eol, detect_eol, normalize_eol};
use crate::routes::project_read::{all_files_body, file_response, project_with_files};
use crate::security::content_disposition::content_disposition;
use crate::security::paths::{decode_path_tail, resolve_project_path};
use crate::state::AppState;
use crate::ws::persist::text_hash;
use crate::time::now_iso;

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

pub(crate) async fn blocking<R: Send + 'static>(
    f: impl FnOnce() -> Result<R, AppError> + Send + 'static,
) -> Result<R, AppError> {
    tokio::task::spawn_blocking(f).await.map_err(AppError::internal)?
}

pub(crate) fn bad(msg: &str) -> AppError {
    AppError::json(StatusCode::BAD_REQUEST, msg)
}

// SWARM-PATCH(R-11): axum's Path extractor rejects a malformed wildcard tail with its own text
// (400 "Invalid URL"); the file routes need D-027's 400 {"error":"Invalid path"}, so the id is
// read from the raw path here.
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
fn check_path_length(path: &str) -> Result<(), AppError> {
    if path.len() > 1024 || path.split('/').filter(|s| !s.is_empty()).count() > 32 {
        return Err(bad("Path too long"));
    }
    Ok(())
}

/// How many of the folders above `path` (inside the project) do not exist yet.
fn missing_parent_dirs(state: &AppState, id: &str, path: &str) -> Result<u64, AppError> {
    let root = state.storage.projects_dir().join(id);
    let full = resolve_project_path(state.storage.projects_dir(), id, Some(path))?;
    let mut n = 0;
    let mut cur = full.parent();
    while let Some(d) = cur {
        if d == root || !d.starts_with(&root) || d.exists() {
            break;
        }
        n += 1;
        cur = d.parent();
    }
    Ok(n)
}

pub(crate) fn project_value(row: &ProjectRow) -> Result<Value, AppError> {
    serde_json::to_value(row).map_err(AppError::internal)
}

pub(crate) async fn load_project(state: &AppState, id: &str) -> Result<ProjectRow, AppError> {
    let id = id.to_owned();
    let row = state.db.call(move |c| Ok(get_project(c, &id)?)).await?;
    row.ok_or_else(|| AppError::json(StatusCode::NOT_FOUND, "Project not found"))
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
            let sql = format!("SELECT {PROJECT_COLUMNS} FROM projects WHERE owner_id = ?1");
            let owned = c
                .prepare(&sql)?
                .query_map([&uid], ProjectRow::from_row)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let collabs = c
                .prepare("SELECT project_id, permission FROM collaborators WHERE user_id = ?1")?
                .query_map([&uid], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let mut collaborated = Vec::new();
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
            let mut slugs: Vec<String> = Vec::new();
            for p in owned.iter().chain(collaborated.iter()) {
                if let Some(t) = p.copied_from_template.as_ref().filter(|t| !t.is_empty()) {
                    if !slugs.contains(t) {
                        slugs.push(t.clone());
                    }
                }
            }
            let mut names = std::collections::HashMap::new();
            if !slugs.is_empty() {
                let sql = format!(
                    "SELECT template_slug, name FROM projects WHERE template_slug IN ({})",
                    placeholders(slugs.len())
                );
                let rows = c
                    .prepare(&sql)?
                    .query_map(rusqlite::params_from_iter(slugs.iter()), |r| {
                        Ok((r.get::<_, Option<String>>(0)?, r.get::<_, String>(1)?))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                for (slug, name) in rows {
                    if let Some(slug) = slug.filter(|s| !s.is_empty()) {
                        names.insert(slug, name);
                    }
                }
            }
            Ok((owned, collabs, collaborated, names))
        })
        .await?;
    let decorate = |p: &ProjectRow, role: &str| -> Result<Value, AppError> {
        let mut v = project_value(p)?;
        let tname = p
            .copied_from_template
            .as_ref()
            .filter(|t| !t.is_empty())
            .and_then(|t| names.get(t))
            .map_or(Value::Null, |n| Value::String(n.clone()));
        if let Value::Object(m) = &mut v {
            m.insert("copiedFromTemplateName".into(), tname);
            m.insert("role".into(), Value::String(role.into()));
        }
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
    if let Some(r) = crate::quota::check_project_count(&state.db, &state.storage, &s.user_id, 1).await? {
        return Err(r.into_error());
    }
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
    let starter_bytes = starter_document(&name).len() as u64;
    if let Some(r) = crate::quota::check_owner_write(&state.db, &state.storage, &s.user_id, starter_bytes, 0).await? {
        return Err(r.into_error());
    }
    // D-043: a guest's count check and the INSERT are one IMMEDIATE transaction.
    let (i, n, o, f, guest) = (id.clone(), name.clone(), s.user_id.clone(), main_file.clone(), s.is_guest);
    let max_projects = state.storage.quota().max_projects();
    state
        .db
        .call(move |c| {
            let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            if guest {
                let owned: i64 =
                    tx.query_row("SELECT count(*) FROM projects WHERE owner_id = ?1", [&o], |r| r.get(0))?;
                if owned >= GUEST_PROJECT_LIMIT {
                    return Err(guest_limit_error());
                }
            }
            crate::templates::project_limit_in_tx(&tx, &o, guest, max_projects)?;
            tx.execute(
                "INSERT INTO projects (id, name, owner_id, main_file) VALUES (?1, ?2, ?3, ?4)",
                params![i, n, o, f],
            )?;
            tx.execute(
                "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) VALUES (?1, ?2, ?3, 0, 0)",
                params![nanoid::nanoid!(), i, f],
            )?;
            tx.commit()?;
            Ok(())
        })
        .await?;
    let (st, i, f, text) = (state.storage.clone(), id.clone(), main_file, starter_document(&name));
    let written = blocking(move || {
        st.ensure_project_dir(&i)?;
        st.write_file(&i, &f, text.as_bytes())
    })
    .await;
    if let Err(e) = written {
        let i = id.clone();
        let _ = state
            .db
            .call(move |c| {
                c.execute("DELETE FROM projects WHERE id = ?1", [i])?;
                Ok(())
            })
            .await;
        let st = state.storage.clone();
        let _ = blocking(move || st.delete_project_dir(&id)).await;
        return Err(e);
    }
    let project = load_project(&state, &id).await?;
    Ok((StatusCode::CREATED, Json(project_value(&project)?)))
}

async fn get_one(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let s = require_auth(&state, &headers).await?;
    require_project_access(&state, &s, &id, Permission::Read).await?;
    let project = load_project(&state, &id).await?;
    let st = state.clone();
    Ok(Json(blocking(move || project_with_files(&st, &project)).await?))
}

async fn patch_project(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    JsonBody(body): JsonBody,
) -> Result<Json<Value>, AppError> {
    let s = require_auth(&state, &headers).await?;
    require_project_access(&state, &s, &id, Permission::Owner).await?;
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
        let (i, n, m, v) = (id.clone(), name, main_file.clone(), visibility);
        state
            .db
            .call(move |c| {
                c.execute(
                    "UPDATE projects SET name = COALESCE(?1, name), main_file = COALESCE(?2, main_file), \
                     is_template = COALESCE(?3, is_template), updated_at = ?4 WHERE id = ?5",
                    params![n, m, v, now_iso(), i],
                )?;
                Ok(())
            })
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
    let s = require_auth(&state, &headers).await?;
    require_project_access(&state, &s, &id, Permission::Owner).await?;
    let _guard = state.project_locks.lock(&id).await;
    let i = id.clone();
    state
        .db
        .call(move |c| {
            c.execute("DELETE FROM projects WHERE id = ?1", [i])?;
            Ok(())
        })
        .await?;
    let st = state.storage.clone();
    let dropped = id.clone();
    blocking(move || st.delete_project_dir(&id)).await?;
    // D-085.4: its recovery files go with it; a failure is logged, never the request's.
    let st = state.storage.clone();
    let rid = dropped.clone();
    if let Err(e) = blocking(move || st.delete_recovery_dir(&rid)).await {
        tracing::warn!("Could not remove the recovery files of deleted project {dropped}: {e}");
    }
    // The directory is gone: no open document may save it back (§2.6).
    state.collab.discard(&dropped, None).await;
    // D-447.5: a new project with this id must not read the old project's cached history bytes.
    crate::history::forget_project_history_bytes(&dropped);
    Ok(Json(json!({ "ok": true })))
}

async fn files_all(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let s = require_auth(&state, &headers).await?;
    require_project_access(&state, &s, &id, Permission::Read).await?;
    let st = state.clone();
    Ok(Json(all_files_body(&st, &id).await?))
}

async fn get_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    uri: OriginalUri,
) -> Result<Response, AppError> {
    let id = project_id_from_uri(&uri);
    let s = require_auth(&state, &headers).await?;
    require_project_access(&state, &s, &id, Permission::Read).await?;
    let tail = raw_tail(&uri, &id, "files").to_owned();
    let st = state.clone();
    Ok(file_response(&st, &id, &tail).await)
}

/// Record a history entry; a failure is logged and ignored (Node: best effort).
async fn record(state: &AppState, project_id: &str, user_id: &str, source: EditSource, change: FileChange) {
    let edit = RecordEdit {
        project_id: project_id.to_owned(),
        user_id: Some(user_id.to_owned()),
        source,
        files: vec![change],
        summary: None,
        // SWARM-PATCH(R-11): RecordEdit gained new_group (D-039); false = Node's default
        new_group: false,
    };
    if let Err(e) = record_edit(&state.db, edit).await {
        tracing::warn!("Could not record edit history for {project_id}: {e}");
    }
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

async fn put_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    uri: OriginalUri,
    JsonBody(body): JsonBody,
) -> Result<Json<Value>, AppError> {
    let id = project_id_from_uri(&uri);
    let s = require_auth(&state, &headers).await?;
    require_project_access(&state, &s, &id, Permission::Write).await?;
    let file_path = file_path_from(&uri, &id, "files")?;
    check_path_length(&file_path)?;
    // D-301: one guard for the flush, the write and the reload (shared with the flush, D-095).
    let guard = std::sync::Arc::new(state.project_locks.lock(&id).await);
    // Unsaved edits reach the disk and history first, so the disk copy below is current.
    state.collab.flush_locked(&guard, &id, Some(&file_path)).await;
    let content = field(&body, "content")?;
    let (st, i, p) = (state.storage.clone(), id.clone(), file_path.clone());
    let disk = blocking(move || st.read_text(&i, &p)).await?;
    // D-320.3: a conditional save; an absent or non-string baseHash is unconditional.
    if let Some(Value::String(base)) = field(&body, "baseHash")? {
        if text_hash(&normalize_eol(disk.as_deref().unwrap_or(""))) != *base {
            return Err(AppError::json_code(
                StatusCode::CONFLICT,
                "This file changed since this tab loaded it",
                "stale",
            ));
        }
    }
    // N9 (D-903, D-909): a string body keeps the line endings of the file it replaces, i.e. the
    // disk copy's style (the live text below is always "\n").
    let eol = detect_eol(disk.as_deref().unwrap_or(""));
    // D-434: the guest caps follow the project's owner, as the WebSocket save does (Node: the requester).
    if project_owner_is_guest(&state.db, &id).await? {
        let bytes = match content {
            None | Some(Value::Null) => 0,
            Some(Value::String(c)) => apply_eol(c, eol).len() as u64,
            Some(_) => return Err(bad("Content must be a string")),
        };
        let (st, i, p) = (state.storage.clone(), id.clone(), file_path.clone());
        if let Some(e) = blocking(move || guest_write_limit_error(&st, &i, &p, bytes)).await? {
            return Err(e);
        }
    }
    // The disk copy, read after the flush (D-301): it holds the open document's text.
    let old = disk;
    // D-432: absent, null or any non-string content is a 400 (Node throws, 500).
    let Some(Value::String(content)) = content else {
        return Err(bad("Content must be a string"));
    };
    let content = apply_eol(content, eol).into_owned();
    // D-440: the account quota and the free-disk guard; the replaced file's bytes count out.
    let (st, i, p) = (state.storage.clone(), id.clone(), file_path.clone());
    let existing = blocking(move || st.file_size(&i, &p)).await?;
    let (is_new, replaced) = (existing.is_none(), existing.unwrap_or(0));
    let new_dirs = if is_new { missing_parent_dirs(&state, &id, &file_path)? } else { 0 };
    let added = crate::quota::write_cost(&file_path, content.len() as u64, replaced, is_new, new_dirs);
    let file_added = crate::quota::file_cost(content.len() as u64, is_new, new_dirs);
    if let Some(r) = crate::quota::check_project_write_file(&state.db, &state.storage, &id, added, replaced, file_added).await? {
        return Err(r.into_error());
    }
    let (st, i, p, c) = (state.storage.clone(), id.clone(), file_path.clone(), content.clone());
    blocking(move || st.write_file(&i, &p, c.as_bytes())).await?;
    state.thumbnails.notify_project_changed(&id);
    // D-300: the open documents of the file take the written text.
    state.collab.reload_locked(&guard, &id, Some(&file_path)).await;

    if old.as_deref() != Some(content.as_str()) {
        let diff_type = if old.is_some() { DiffType::Modify } else { DiffType::Create };
        let change = FileChange {
            path: file_path.clone(),
            diff_type,
            old_content: old,
            new_content: Some(content.clone()),
        };
        record(&state, &id, &s.user_id, EditSource::Edit, change).await;
    }

    let (i, p, size) = (id.clone(), file_path.clone(), content.len() as i64);
    state
        .db
        .call(move |c| {
            let existing: Option<String> = c
                .query_row(
                    "SELECT id FROM project_files WHERE project_id = ?1 AND path = ?2",
                    [&i, &p],
                    |r| r.get(0),
                )
                .optional()?;
            match existing {
                Some(fid) => c.execute(
                    "UPDATE project_files SET size_bytes = ?1, last_modified = ?2 WHERE id = ?3",
                    params![size, now_iso(), fid],
                )?,
                None => c.execute(
                    "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) \
                     VALUES (?1, ?2, ?3, 0, ?4)",
                    params![nanoid::nanoid!(), i, p, size],
                )?,
            };
            Ok(())
        })
        .await?;
    Ok(Json(json!({ "ok": true, "path": file_path })))
}

async fn create_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    JsonBody(body): JsonBody,
) -> Result<(StatusCode, Json<Value>), AppError> {
    let s = require_auth(&state, &headers).await?;
    require_project_access(&state, &s, &id, Permission::Write).await?;
    let file_path = match opt_str(&body, "path")?.map(js_trim) {
        Some(p) if !p.is_empty() => p.to_owned(),
        _ => return Err(bad("Path is required")),
    };
    check_path_length(&file_path)?;
    // D-301: the reload below runs under this guard.
    let guard = std::sync::Arc::new(state.project_locks.lock(&id).await);
    // D-315.1, D-308: a dirty open document reaches the disk and history first; then anything at
    // the path (file or folder) is a 409 before anything is written (creating never overwrites).
    state.collab.flush_locked(&guard, &id, Some(&file_path)).await;
    let (st, i, p) = (state.storage.clone(), id.clone(), file_path.clone());
    let taken = blocking(move || Ok(resolve_project_path(st.projects_dir(), &i, Some(&p))?.exists())).await?;
    let (st, i, p) = (state.storage.clone(), id.clone(), file_path.clone());
    // D-317.2: a regular file where a parent folder is needed is the same 409.
    let blocked = blocking(move || {
        let full = resolve_project_path(st.projects_dir(), &i, Some(&p))?;
        let dir = resolve_project_path(st.projects_dir(), &i, None)?;
        Ok(crate::routes::file_ops::parent_blocked(&dir, &full))
    })
    .await?;
    if taken || blocked {
        return Err(AppError::json_code(
            StatusCode::CONFLICT,
            "A file or folder with that name already exists",
            "exists",
        ));
    }
    let is_dir = truthy(field(&body, "isDirectory")?);
    let content_field = field(&body, "content")?;
    let size = if truthy(content_field) { content_or_empty(content_field)?.len() as i64 } else { 0 };

    if is_dir {
        let new_dirs = missing_parent_dirs(&state, &id, &file_path)?;
        let added = crate::quota::write_cost(&file_path, 0, 0, true, new_dirs);
        if let Some(r) = crate::quota::check_project_write(&state.db, &state.storage, &id, added, 0).await? {
            return Err(r.into_error());
        }
        let (st, i, p) = (state.storage.clone(), id.clone(), file_path.clone());
        blocking(move || st.create_dir(&i, &p)).await?;
    } else {
        let content = content_or_empty(content_field)?;
        // D-434: the guest caps follow the project's owner, as the WebSocket save does (Node: the requester).
        if project_owner_is_guest(&state.db, &id).await? {
            let (st, i, p, n) = (state.storage.clone(), id.clone(), file_path.clone(), content.len() as u64);
            if let Some(e) = blocking(move || guest_write_limit_error(&st, &i, &p, n)).await? {
                return Err(e);
            }
        }
        // D-440: the account quota and the free-disk guard; the replaced file's bytes count out.
        let (st, i, p) = (state.storage.clone(), id.clone(), file_path.clone());
        let existing = blocking(move || st.file_size(&i, &p)).await?;
        let (is_new, replaced) = (existing.is_none(), existing.unwrap_or(0));
        let new_dirs = if is_new { missing_parent_dirs(&state, &id, &file_path)? } else { 0 };
        let added = crate::quota::write_cost(&file_path, content.len() as u64, replaced, is_new, new_dirs);
        let file_added = crate::quota::file_cost(content.len() as u64, is_new, new_dirs);
        if let Some(r) = crate::quota::check_project_write_file(&state.db, &state.storage, &id, added, replaced, file_added).await? {
            return Err(r.into_error());
        }
        let (st, i, p, c) = (state.storage.clone(), id.clone(), file_path.clone(), content.clone());
        blocking(move || st.write_file(&i, &p, c.as_bytes())).await?;
        state.thumbnails.notify_project_changed(&id);
        // D-300: a document open on the missing path takes the created content.
        state.collab.reload_locked(&guard, &id, Some(&file_path)).await;
        let change = FileChange {
            path: file_path.clone(),
            diff_type: DiffType::Create,
            old_content: None,
            new_content: Some(content),
        };
        record(&state, &id, &s.user_id, EditSource::FileCreate, change).await;
    }

    let (i, p) = (id.clone(), file_path.clone());
    state
        .db
        .call(move |c| {
            c.execute(
                "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) \
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![nanoid::nanoid!(), i, p, is_dir, size],
            )?;
            Ok(())
        })
        .await?;
    Ok((StatusCode::CREATED, Json(json!({ "ok": true, "path": file_path }))))
}

async fn delete_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    uri: OriginalUri,
) -> Result<Json<Value>, AppError> {
    let id = project_id_from_uri(&uri);
    let s = require_auth(&state, &headers).await?;
    require_project_access(&state, &s, &id, Permission::Write).await?;
    let file_path = file_path_from(&uri, &id, "files")?;
    // Shared with the flush (D-095): a save never outlives it unguarded.
    let _guard = std::sync::Arc::new(state.project_locks.lock(&id).await);
    // Save unsaved edits first so history gets the final text (§2.6).
    state.collab.flush_locked(&_guard, &id, Some(&file_path)).await;
    // A folder is removed recursively (D-009 K2-BUG-2); Node answers 500 reading it as text.
    let (st, i, p) = (state.storage.clone(), id.clone(), file_path.clone());
    let (is_dir, old) = blocking(move || {
        let full = resolve_project_path(st.projects_dir(), &i, Some(&p))?;
        if full.is_dir() {
            return Ok((true, None));
        }
        Ok((false, st.read_text(&i, &p)?))
    })
    .await?;
    let (st, i, p) = (state.storage.clone(), id.clone(), file_path.clone());
    blocking(move || st.delete(&i, &p).map(|_| ())).await?;
    // Drop the open documents without saving, so no save writes the file back (§2.6).
    state.collab.discard(&id, Some(&file_path)).await;
    state.thumbnails.notify_project_changed(&id);
    if !is_dir {
        let change = FileChange {
            path: file_path.clone(),
            diff_type: DiffType::Delete,
            old_content: old,
            new_content: None,
        };
        record(&state, &id, &s.user_id, EditSource::FileDelete, change).await;
    }
    let (i, p) = (id.clone(), file_path.clone());
    state
        .db
        .call(move |c| {
            if is_dir {
                let prefix = format!("{}/", p.trim_end_matches('/'));
                c.execute(
                    "DELETE FROM project_files WHERE project_id = ?1 AND \
                     (path = ?2 OR substr(path, 1, length(?3)) = ?3)",
                    params![i, p, prefix],
                )?;
            } else {
                c.execute("DELETE FROM project_files WHERE project_id = ?1 AND path = ?2", params![i, p])?;
            }
            Ok(())
        })
        .await?;
    Ok(Json(json!({ "ok": true })))
}

async fn download(
    State(state): State<AppState>,
    headers: HeaderMap,
    uri: OriginalUri,
) -> Result<Response, AppError> {
    let id = project_id_from_uri(&uri);
    let s = require_auth(&state, &headers).await?;
    require_project_access(&state, &s, &id, Permission::Read).await?;
    let file_path = file_path_from(&uri, &id, "download")?;
    state.collab.flush_project(&id).await;
    let (st, i, p) = (state.storage.clone(), id, file_path.clone());
    let Some(bytes) = blocking(move || st.read_bytes(&i, &p)).await? else {
        return Err(AppError::json(StatusCode::NOT_FOUND, "File not found"));
    };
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
    async fn concurrent_puts_chain_their_history_diffs() {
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
        let diffs: Vec<String> = st
            .db
            .call(|c| {
                let mut q = c.prepare("SELECT unified_diff FROM edit_history_files")?;
                let rows = q.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(rows)
            })
            .await
            .unwrap();
        assert_eq!(diffs.len(), 8);
        let pick = |d: &str, sign: char| -> String {
            d.lines()
                .find(|l| l.starts_with(sign) && l[1..].starts_with('v'))
                .map(|l| l[1..].to_owned())
                .unwrap()
        };
        let mut olds: Vec<String> = diffs.iter().map(|d| pick(d, '-')).collect();
        let news: Vec<String> = diffs.iter().map(|d| pick(d, '+')).collect();
        olds.sort();
        olds.dedup();
        assert_eq!(olds.len(), 8, "every diff must start from a different content");
        for o in &olds {
            assert!(o == "v0" || news.contains(o), "{o} is not the result of an earlier write");
        }
        let on_disk = st.storage.read_text("p", "main.typ").unwrap().unwrap();
        assert!(news.contains(&on_disk));
        assert!(!olds.contains(&on_disk), "the last diff must end at the content on disk");
    }
}
