//! Edit history routes (routes/projects.ts:573-746).

use std::collections::HashMap;

use axum::extract::{OriginalUri, Path, Query, State};
use axum::http::HeaderMap;
use axum::routing::{get, post};
use axum::{Json, Router};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

use crate::auth::session::authorize;
use crate::db::models::Permission;
use crate::error::AppError;
use crate::history::group_files;
use crate::routes::projects::{project_id_from_uri, raw_tail, revert_file};
use crate::security::paths::decode_path_tail;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/projects/{project_id}/history", get(list_history))
        .route("/api/projects/{project_id}/history/group/{group_id}", get(group_detail))
        .route("/api/projects/{project_id}/history/file/{*path}", get(file_history))
        .route("/api/projects/{project_id}/history/file/", get(file_history))
        .route("/api/projects/{project_id}/history/revert", post(revert_file))
}

/// JS `parseInt(s)` for base 10: leading whitespace, optional sign, digits; None is NaN.
/// Values beyond i64 saturate (SQLite then rejects or clamps them like Node's binding would).
fn parse_int(s: &str) -> Option<i128> {
    let t = s.trim_start_matches(|c: char| crate::http::json::is_js_space(c));
    let (neg, rest) = match t.as_bytes().first() {
        Some(b'-') => (true, &t[1..]),
        Some(b'+') => (false, &t[1..]),
        _ => (false, t),
    };
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    let mut v: i128 = 0;
    for d in digits.bytes() {
        v = v.saturating_mul(10).saturating_add((d - b'0') as i128);
        if v > 1 << 100 {
            break;
        }
    }
    Some(if neg { -v } else { v })
}

/// Node binds the number to `LIMIT ?`/`OFFSET ?`: NaN or a value outside the int64 range
/// makes SQLite answer "datatype mismatch" (a 500).
fn sql_int(v: Option<i128>) -> Result<i64, AppError> {
    match v {
        Some(v) if v >= i64::MIN as i128 && v <= i64::MAX as i128 => Ok(v as i64),
        _ => Err(AppError::internal("datatype mismatch")),
    }
}

fn int_param(q: &HashMap<String, String>, name: &str, default: i128, max: i128) -> Result<i64, AppError> {
    let value = match q.get(name) {
        Some(s) if !s.is_empty() => parse_int(s),
        _ => Some(default),
    };
    sql_int(value.map(|v| v.min(max)))
}

/// The author shown for an entry. An entry has no user only when the edit came through a share link: without an
/// account, or by a guest deleted since (D-507).
pub(crate) fn author(user_id: &Option<String>, display_name: Option<String>) -> String {
    let nameless = if user_id.is_some() { "Unknown" } else { "Someone with the share link" };
    display_name.filter(|name| !name.is_empty()).unwrap_or_else(|| nameless.to_string())
}

/// The names of those who typed in a group (in its file `path`, when given) besides its author (D-550).
fn others(c: &Connection, group_id: &str, path: Option<&str>) -> rusqlite::Result<Vec<String>> {
    c.prepare_cached(
        "SELECT e.user_id, u.display_name FROM edit_history h JOIN edit_history_editors e ON e.history_id = h.id \
         LEFT JOIN users u ON u.id = e.user_id WHERE h.group_id = ?1 AND e.user_id IS NOT h.user_id \
         AND (?2 IS NULL OR EXISTS (SELECT 1 FROM edit_history_files WHERE history_id = h.id AND file_path = ?2)) \
         GROUP BY e.user_id ORDER BY MIN(e.rowid)",
    )?
    .query_map(params![group_id, path], |r| Ok(author(&r.get(0)?, r.get(1)?)))?
    .collect()
}

async fn list_history(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, AppError> {
    authorize(&state, &headers, &project_id, Permission::Read).await?;
    let limit = int_param(&q, "limit", 50, 200)?;
    let offset = int_param(&q, "offset", 0, i128::MAX)?;
    let out = state
        .db
        .call(move |c| {
            let mut stmt = c.prepare(
                "SELECT
                   h.group_id,
                   h.user_id,
                   h.source,
                   h.summary,
                   MIN(h.created_at) as first_edit_at,
                   MAX(COALESCE(h.last_edit_at, h.created_at)) as last_edit_at,
                   u.display_name,
                   u.avatar_url
                 FROM edit_history h
                 LEFT JOIN users u ON h.user_id = u.id
                 WHERE h.project_id = ?1
                 GROUP BY h.group_id
                 ORDER BY last_edit_at DESC, MAX(h.rowid) DESC
                 LIMIT ?2 OFFSET ?3",
            )?;
            let mut files_stmt = c.prepare(
                "SELECT ehf.file_path, MIN(ehf.diff_type)
                 FROM edit_history_files ehf
                 INNER JOIN edit_history eh ON ehf.history_id = eh.id
                 WHERE eh.group_id = ?1
                 GROUP BY ehf.file_path",
            )?;
            let groups = stmt
                .query_map(params![project_id, limit, offset], |r| {
                    let group_id: String = r.get(0)?;
                    let files: Vec<Value> = files_stmt
                        .query_map([&group_id], |f| {
                            Ok(json!({ "path": f.get::<_, String>(0)?, "diffType": f.get::<_, String>(1)? }))
                        })?
                        .collect::<Result<_, _>>()?;
                    Ok(json!({
                        "groupId": group_id,
                        "userId": r.get::<_, Option<String>>(1)?,
                        "displayName": author(&r.get(1)?, r.get(6)?),
                        "others": others(c, &group_id, None)?,
                        "avatarUrl": r.get::<_, Option<String>>(7)?,
                        "source": r.get::<_, String>(2)?,
                        "summary": r.get::<_, Option<String>>(3)?,
                        "changedFiles": files,
                        "createdAt": r.get::<_, Option<String>>(4)?,
                        "lastEditAt": r.get::<_, Option<String>>(5)?,
                    }))
                })?
                .collect::<Result<_, _>>()?;
            Ok(Value::Array(groups))
        })
        .await?;
    Ok(Json(out))
}

async fn group_detail(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((project_id, group_id)): Path<(String, String)>,
    Query(mut q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, AppError> {
    authorize(&state, &headers, &project_id, Permission::Read).await?;
    let files = group_files(&state.db, project_id, group_id.clone(), q.remove("path")).await?;
    let entries: Vec<Value> = files
        .into_iter()
        .map(|f| {
            json!({
                "filePath": f.path, "diffType": f.diff_type, "unifiedDiff": f.diff, "tooLarge": f.too_large,
                "before": f.before, "after": f.after, "interrupted": f.interrupted,
            })
        })
        .collect();
    Ok(Json(json!({ "groupId": group_id, "entries": entries })))
}

async fn file_history(
    State(state): State<AppState>,
    headers: HeaderMap,
    uri: OriginalUri,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, AppError> {
    let project_id = project_id_from_uri(&uri);
    authorize(&state, &headers, &project_id, Permission::Read).await?;
    let file_path = decode_path_tail(raw_tail(&uri, &project_id, "history/file"))?;
    let limit = int_param(&q, "limit", 20, 100)?;
    let out = state
        .db
        .call(move |c| {
            let mut stmt = c.prepare(
                "SELECT
                   eh.group_id,
                   eh.user_id,
                   eh.source,
                   MAX(COALESCE(eh.last_edit_at, eh.created_at)) as last_edit_at,
                   MIN(ehf.diff_type),
                   u.display_name,
                   u.avatar_url
                 FROM edit_history_files ehf
                 INNER JOIN edit_history eh ON ehf.history_id = eh.id
                 LEFT JOIN users u ON eh.user_id = u.id
                 WHERE eh.project_id = ?1 AND ehf.file_path = ?2
                 GROUP BY eh.group_id
                 ORDER BY last_edit_at DESC, MAX(eh.rowid) DESC
                 LIMIT ?3",
            )?;
            let rows: Vec<Value> = stmt
                .query_map(params![project_id, file_path, limit], |r| {
                    let group_id: String = r.get(0)?;
                    Ok(json!({
                        "others": others(c, &group_id, Some(&file_path))?,
                        "groupId": group_id,
                        "userId": r.get::<_, Option<String>>(1)?,
                        "displayName": author(&r.get(1)?, r.get(5)?),
                        "avatarUrl": r.get::<_, Option<String>>(6)?,
                        "source": r.get::<_, String>(2)?,
                        "diffType": r.get::<_, String>(4)?,
                        "createdAt": r.get::<_, Option<String>>(3)?,
                    }))
                })?
                .collect::<Result<_, _>>()?;
            Ok(Value::Array(rows))
        })
        .await?;
    Ok(Json(out))
}
