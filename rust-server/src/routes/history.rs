//! Edit history routes (routes/projects.ts:573-746).

use std::collections::HashMap;

use axum::extract::{OriginalUri, Path, Query, State};
use axum::http::HeaderMap;
use axum::routing::get;
use axum::{Json, Router};
use rusqlite::params;
use serde_json::{json, Value};

use crate::auth::session::{require_auth, require_project_access};
use crate::db::models::Permission;
use crate::error::AppError;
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

fn limit_param(q: &HashMap<String, String>, default: &str, max: i128) -> Result<i64, AppError> {
    let raw = match q.get("limit") {
        Some(s) if !s.is_empty() => s.as_str(),
        _ => default,
    };
    sql_int(parse_int(raw).map(|v| v.min(max)))
}

async fn list_history(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, AppError> {
    let s = require_auth(&state, &headers).await?;
    require_project_access(&state, &s, &project_id, Permission::Read).await?;
    let limit = limit_param(&q, "50", 200)?;
    let offset_raw = match q.get("offset") {
        Some(s) if !s.is_empty() => s.as_str(),
        _ => "0",
    };
    let offset = sql_int(parse_int(offset_raw))?;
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
            #[allow(clippy::type_complexity)]
            let rows: Vec<(String, Option<String>, String, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>)> =
                stmt.query_map(params![project_id, limit, offset], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?))
                })?
                .collect::<Result<_, _>>()?;
            let mut files_stmt = c.prepare(
                "SELECT DISTINCT ehf.file_path, ehf.diff_type
                 FROM edit_history_files ehf
                 INNER JOIN edit_history eh ON ehf.history_id = eh.id
                 WHERE eh.group_id = ?1",
            )?;
            let mut groups = Vec::with_capacity(rows.len());
            for (group_id, user_id, source, summary, first, last, display_name, avatar_url) in rows {
                let files: Vec<Value> = files_stmt
                    .query_map([&group_id], |r| {
                        Ok(json!({ "path": r.get::<_, String>(0)?, "diffType": r.get::<_, String>(1)? }))
                    })?
                    .collect::<Result<_, _>>()?;
                let display = display_name.filter(|d| !d.is_empty()).unwrap_or_else(|| "Unknown".to_string());
                groups.push(json!({
                    "groupId": group_id,
                    "userId": user_id,
                    "displayName": display,
                    "avatarUrl": avatar_url,
                    "source": source,
                    "summary": summary,
                    "changedFiles": files,
                    "createdAt": first,
                    "lastEditAt": last,
                }));
            }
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
    let s = require_auth(&state, &headers).await?;
    require_project_access(&state, &s, &project_id, Permission::Read).await?;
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
    // The wildcard tail is decoded by hand (D-027), so the id comes from the raw path too:
    // axum's Path extractor would reject a malformed tail with its own text.
    let project_id = uri
        .0
        .path()
        .strip_prefix("/api/projects/")
        .and_then(|r| r.split('/').next())
        .map(|seg| percent_encoding::percent_decode_str(seg).decode_utf8_lossy().into_owned())
        .unwrap_or_default();
    let s = require_auth(&state, &headers).await?;
    require_project_access(&state, &s, &project_id, Permission::Read).await?;
    let prefix = format!("/api/projects/{project_id}/history/file/");
    let raw = uri.0.path().strip_prefix(prefix.as_str()).unwrap_or("");
    let file_path = decode_path_tail(raw)?;
    let limit = limit_param(&q, "20", 100)?;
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
                    let display: Option<String> = r.get(6)?;
                    Ok(json!({
                        "groupId": r.get::<_, String>(0)?,
                        "userId": r.get::<_, Option<String>>(1)?,
                        "displayName": display.filter(|d| !d.is_empty()).unwrap_or_else(|| "Unknown".to_string()),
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
