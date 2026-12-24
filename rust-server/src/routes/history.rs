//! Edit history routes (routes/projects.ts:573-746).

use std::collections::HashMap;

use axum::extract::{OriginalUri, Path, Query, State};
use axum::http::HeaderMap;
use axum::routing::get;
use axum::{Json, Router};
use rusqlite::params;
use serde_json::{json, Value};

use crate::auth::session::authorize;
use crate::db::models::Permission;
use crate::error::AppError;
use crate::routes::projects::{project_id_from_uri, raw_tail};
use crate::security::paths::decode_path_tail;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/projects/{project_id}/history", get(list_history))
        .route("/api/projects/{project_id}/history/group/{group_id}", get(group_detail))
        .route("/api/projects/{project_id}/history/file/{*path}", get(file_history))
        .route("/api/projects/{project_id}/history/file/", get(file_history))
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

/// The author shown for an entry: "Unknown" without a name.
fn author(display_name: Option<String>) -> String {
    display_name.filter(|name| !name.is_empty()).unwrap_or_else(|| "Unknown".to_string())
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
                   MAX(h.created_at) as last_edit_at,
                   u.display_name,
                   u.avatar_url
                 FROM edit_history h
                 LEFT JOIN users u ON h.user_id = u.id
                 WHERE h.project_id = ?1
                 GROUP BY h.group_id
                 ORDER BY MAX(h.created_at) DESC
                 LIMIT ?2 OFFSET ?3",
            )?;
            let mut files_stmt = c.prepare(
                "SELECT DISTINCT ehf.file_path, ehf.diff_type
                 FROM edit_history_files ehf
                 INNER JOIN edit_history eh ON ehf.history_id = eh.id
                 WHERE eh.group_id = ?1",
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
                        "displayName": author(r.get(6)?),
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
) -> Result<Json<Value>, AppError> {
    authorize(&state, &headers, &project_id, Permission::Read).await?;
    let gid = group_id.clone();
    let entries = state
        .db
        .call(move |c| {
            let mut stmt = c.prepare(
                "SELECT ehf.file_path, ehf.diff_type, ehf.unified_diff
                 FROM edit_history_files ehf
                 INNER JOIN edit_history eh ON ehf.history_id = eh.id
                 WHERE eh.project_id = ?1 AND eh.group_id = ?2
                   AND eh.created_at = (
                     SELECT MAX(eh2.created_at)
                     FROM edit_history eh2
                     INNER JOIN edit_history_files ehf2 ON ehf2.history_id = eh2.id
                     WHERE eh2.project_id = ?1 AND eh2.group_id = ?2
                       AND ehf2.file_path = ehf.file_path
                   )
                 GROUP BY ehf.file_path
                 ORDER BY ehf.file_path",
            )?;
            let rows: Vec<Value> = stmt
                .query_map(params![project_id, gid], |r| {
                    Ok(json!({
                        "filePath": r.get::<_, String>(0)?,
                        "diffType": r.get::<_, String>(1)?,
                        "unifiedDiff": r.get::<_, Option<String>>(2)?,
                    }))
                })?
                .collect::<Result<_, _>>()?;
            Ok(rows)
        })
        .await?;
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
                   MAX(eh.created_at) as created_at,
                   ehf.diff_type,
                   ehf.unified_diff,
                   u.display_name,
                   u.avatar_url
                 FROM edit_history_files ehf
                 INNER JOIN edit_history eh ON ehf.history_id = eh.id
                 LEFT JOIN users u ON eh.user_id = u.id
                 WHERE eh.project_id = ?1 AND ehf.file_path = ?2
                 GROUP BY eh.group_id
                 ORDER BY created_at DESC
                 LIMIT ?3",
            )?;
            let rows: Vec<Value> = stmt
                .query_map(params![project_id, file_path, limit], |r| {
                    Ok(json!({
                        "groupId": r.get::<_, String>(0)?,
                        "userId": r.get::<_, Option<String>>(1)?,
                        "displayName": author(r.get(6)?),
                        "avatarUrl": r.get::<_, Option<String>>(7)?,
                        "source": r.get::<_, String>(2)?,
                        "diffType": r.get::<_, String>(4)?,
                        "unifiedDiff": r.get::<_, Option<String>>(5)?,
                        "createdAt": r.get::<_, Option<String>>(3)?,
                    }))
                })?
                .collect::<Result<_, _>>()?;
            Ok(Value::Array(rows))
        })
        .await?;
    Ok(Json(out))
}
