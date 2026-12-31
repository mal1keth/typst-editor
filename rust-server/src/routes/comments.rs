//! Comments on text (D-540): threads on a passage of a file, for everyone who may edit. Where a thread
//! stands is what the browser said; the server checks its form only (apps/web/src/lib/collaboration/comments.ts).

use std::collections::{BTreeMap, HashMap};

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, patch};
use axum::{Json, Router};
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::auth::session::read_session_token;
use crate::db::users::is_guest;
use crate::error::AppError;
use crate::http::json::{js_len, js_trim, JsonBody};
use crate::quota;
use crate::routes::history::author;
use crate::routes::project_read::file_not_found;
use crate::routes::projects::bad;
use crate::security::write_budget::refusal;
use crate::state::AppState;
use crate::time::now_iso;
use crate::ws::authorize::authorize_ws;
use crate::ws::canonical_path;
use crate::ws::types::Permission;

/// In UTF-16 units, as the browser counts.
const MAX_BODY: usize = 2_000;
const MAX_WORDS: usize = 2_000;
const MAX_CONTEXT: usize = 64;
const MAX_PER_PROJECT: i64 = 1_000;
/// So that one link can't use up the project's: guests and visitors without an account are one author together.
const MAX_PER_AUTHOR: i64 = 500;
/// What a row takes besides its texts, about.
const ROW_BYTES: u64 = 300;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/projects/{project_id}/comments", get(list).post(add))
        .route("/api/projects/{project_id}/comments/{comment_id}", patch(change).delete(remove))
}

/// The Yjs ids of a passage's first and last character, in the document of this lineage.
#[derive(Deserialize, Serialize)]
struct Anchor {
    lineage: String,
    start: [u64; 2],
    end: [u64; 2],
}

#[derive(Deserialize)]
#[serde(untagged)]
enum New {
    Reply { thread: i64, body: String },
    Thread { path: String, anchor: Anchor, words: [String; 3], body: String },
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Change {
    Edit { body: String },
    /// `seen`: the last comment of the thread the person had before them.
    Resolve { resolved: bool, seen: i64 },
    /// Where a tab finds the passage now, and how it reads.
    Move { anchor: Anchor, words: [String; 3] },
}

fn parse<T: DeserializeOwned>(body: Value) -> Result<T, AppError> {
    serde_json::from_value(body).map_err(|_| bad("Invalid comment"))
}

fn checked_body(body: &str) -> Result<String, AppError> {
    let body = js_trim(body);
    if body.is_empty() || js_len(body) > MAX_BODY {
        return Err(bad("A comment has 1 to 2,000 characters"));
    }
    Ok(body.to_owned())
}

/// The anchor as it is stored.
fn checked_anchor(a: &Anchor) -> Result<String, AppError> {
    let safe = |id: &[u64; 2]| id.iter().all(|n| *n < 1 << 53);
    if a.lineage.is_empty() || a.lineage.len() > 64 || !safe(&a.start) || !safe(&a.end) {
        return Err(bad("Invalid comment"));
    }
    Ok(json!(a).to_string())
}

/// The words as they are stored: the passage, between what stands before and after it.
fn checked_words(words: &[String; 3]) -> Result<String, AppError> {
    let [before, passage, after] = words;
    if passage.is_empty() || js_len(passage) > MAX_WORDS || js_len(before).max(js_len(after)) > MAX_CONTEXT {
        return Err(bad("Invalid comment"));
    }
    Ok(json!(words).to_string())
}

fn deleted() -> AppError {
    AppError::json(StatusCode::NOT_FOUND, "This comment was deleted")
}

struct Who {
    /// None: a visitor with a write link and no account.
    user: Option<String>,
    guest: bool,
    admin: bool,
    /// Whose write budget is charged.
    budget: String,
}

/// Whoever could open an editing socket, by the same rules; nobody else learns of any comment.
async fn access(state: &AppState, headers: &HeaderMap, id: &str, q: &HashMap<String, String>) -> Result<Who, AppError> {
    let (token, link) = (read_session_token(headers), q.get("shareToken"));
    let projects = state.storage.projects_dir();
    let secret = &state.config.jwt_secret;
    // The rules don't depend on the file.
    let auth = authorize_ws(&state.db, secret, projects, id, "-", token.as_deref(), link.map(String::as_str)).await?;
    let auth = auth
        .filter(|a| a.permission >= Permission::Write)
        .ok_or_else(|| AppError::json(StatusCode::FORBIDDEN, "Access denied"))?;
    let user = auth.user.map(|u| u.user_id);
    let guest = match user.clone() {
        Some(u) => state.db.call(move |c| Ok(is_guest(c, &u)? == Some(true))).await?,
        None => true,
    };
    Ok(Who { budget: user.clone().unwrap_or(auth.identity), user, guest, admin: auth.permission >= Permission::Admin })
}

/// A comment as it is stored.
struct Row {
    id: i64,
    thread: Option<i64>,
    user: Option<String>,
    name: Option<String>,
    body: String,
    created: String,
    edited: bool,
    /// Of a thread's first comment: file, anchor and words.
    place: Option<(String, String, String)>,
    resolved: bool,
}

/// The comments of a project, or only those of `thread` (none, if it is gone), oldest first.
fn load(c: &Connection, id: &str, thread: Option<i64>) -> Result<Vec<Row>, AppError> {
    let mut stmt = c.prepare_cached(
        "SELECT c.id, c.thread_id, c.user_id, u.display_name, c.body, c.created_at, c.edited_at IS NOT NULL, \
         c.path, c.anchor, c.words, c.resolved_at IS NOT NULL \
         FROM comments c LEFT JOIN users u ON u.id = c.user_id \
         WHERE c.project_id = ?1 AND (?2 IS NULL OR c.id = ?2 OR c.thread_id = ?2) ORDER BY c.id",
    )?;
    let rows = stmt.query_map(params![id, thread], |r| {
        let path: Option<String> = r.get(7)?;
        Ok(Row {
            id: r.get(0)?,
            thread: r.get(1)?,
            user: r.get(2)?,
            name: r.get(3)?,
            body: r.get(4)?,
            created: r.get(5)?,
            edited: r.get(6)?,
            place: path.map(|p| Ok::<_, rusqlite::Error>((p, r.get(8)?, r.get(9)?))).transpose()?,
            resolved: r.get(10)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// The answer to `who`, built without holding the database.
fn threads(rows: Vec<Row>, who: &Who) -> Result<Json<Value>, AppError> {
    let mut found: BTreeMap<i64, (Value, Vec<Value>)> = BTreeMap::new();
    for r in rows {
        let body = json!({
            "id": r.id, "author": author(&r.user, r.name), "mine": r.user.is_some() && r.user == who.user,
            "body": r.body, "createdAt": r.created, "edited": r.edited,
        });
        // A thread's first comment has the lowest id.
        if let Some((path, anchor, words)) = r.place {
            let stored = |s: &str| serde_json::from_str::<Value>(s).map_err(AppError::internal);
            let head = json!({ "id": r.id, "path": path, "anchor": stored(&anchor)?, "words": stored(&words)?, "resolved": r.resolved });
            found.insert(r.id, (head, vec![body]));
        } else if let Some(t) = r.thread.and_then(|of| found.get_mut(&of)) {
            t.1.push(body);
        }
    }
    let list = found.into_values().map(|(mut head, comments)| {
        head["comments"] = Value::Array(comments);
        head
    });
    Ok(Json(json!({ "threads": list.collect::<Vec<_>>(), "admin": who.admin })))
}

/// Charges and runs a write that returns the thread it changed, tells the open tabs, and answers with that thread.
async fn write(
    state: &AppState,
    id: String,
    who: Who,
    f: impl FnOnce(&Connection, &str, &Who) -> Result<i64, AppError> + Send + 'static,
) -> Result<Json<Value>, AppError> {
    state.write_budget.take(&who.budget, who.guest, 0).map_err(refusal)?;
    let project = id.clone();
    let (who, thread, rows) = state
        .db
        .call(move |c| {
            let tx = c.transaction()?;
            let thread = f(&tx, &project, &who)?;
            let rows = load(&tx, &project, Some(thread))?;
            tx.commit()?;
            Ok((who, thread, rows))
        })
        .await?;
    state.collab.presence().comments_changed(&id, Some(thread));
    threads(rows, &who)
}

/// The bytes of a project's comments, for the account's storage.
pub fn project_bytes(c: &Connection, project_id: &str) -> rusqlite::Result<u64> {
    let sql = "SELECT COUNT(*), COALESCE(SUM(octet_length(body) + COALESCE(octet_length(words), 0)), 0) \
               FROM comments WHERE project_id = ?1";
    c.prepare_cached(sql)?.query_row([project_id], |r| Ok(r.get::<_, i64>(0)? as u64 * ROW_BYTES + r.get::<_, i64>(1)? as u64))
}

async fn room_for(state: &AppState, id: &str, added: u64, removed: u64) -> Result<(), AppError> {
    quota::ensure(quota::check_project_write(&state.db, &state.storage, id, added, removed).await?)
}

async fn list(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, AppError> {
    let who = access(&state, &headers, &id, &q).await?;
    let thread = q.get("thread").map(|t| t.parse().map_err(|_| bad("Invalid thread"))).transpose()?;
    threads(state.db.call(move |c| load(c, &id, thread)).await?, &who)
}

async fn add(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
    JsonBody(body): JsonBody,
) -> Result<Json<Value>, AppError> {
    let who = access(&state, &headers, &id, &q).await?;
    // A new thread's file stays where it is until the thread is stored.
    let mut _lock = None;
    let (thread, body, place) = match parse(body)? {
        New::Reply { thread, body } => (Some(thread), body, None),
        New::Thread { path, anchor, words, body } => {
            let words = checked_words(&words)?;
            _lock = Some(state.lock_project(&id).await?);
            if !state.storage.file_path(&id, &path)?.is_file() {
                return Err(file_not_found());
            }
            (None, body, Some((canonical_path(&path), checked_anchor(&anchor)?, words)))
        }
    };
    let body = checked_body(&body)?;
    let bytes = body.len() + place.as_ref().map_or(0, |p| p.2.len());
    room_for(&state, &id, bytes as u64 + ROW_BYTES, 0).await?;
    write(&state, id, who, move |c, id, who| {
        let sql = "SELECT COUNT(*), COALESCE(SUM(IIF(?3, c.user_id IS NULL OR u.auth_provider = 'guest', c.user_id IS ?2)), 0) \
                   FROM comments c LEFT JOIN users u ON u.id = c.user_id WHERE c.project_id = ?1";
        let (all, own): (i64, i64) = c.query_row(sql, params![id, who.user, who.guest], |r| Ok((r.get(0)?, r.get(1)?)))?;
        if all >= MAX_PER_PROJECT || own >= MAX_PER_AUTHOR {
            let full = "This project can't take more comments. Delete some that are no longer needed.";
            return Err(AppError::json_code(StatusCode::FORBIDDEN, full, "comment_limit"));
        }
        // A reply reopens its thread: nobody would see it otherwise.
        let reopen = "UPDATE comments SET resolved_at = NULL WHERE id = ?1 AND project_id = ?2 AND thread_id IS NULL";
        if thread.is_some() && c.execute(reopen, params![thread, id])? == 0 {
            return Err(deleted());
        }
        let (path, anchor, words) = place.map_or((None, None, None), |(p, a, w)| (Some(p), Some(a), Some(w)));
        c.execute(
            "INSERT INTO comments (project_id, thread_id, user_id, body, created_at, path, anchor, words) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![id, thread, who.user, body, now_iso(), path, anchor, words],
        )?;
        Ok(thread.unwrap_or_else(|| c.last_insert_rowid()))
    })
    .await
}

/// The thread a comment starts or is in, whether it starts it, and whether it is this person's.
fn find(c: &Connection, id: &str, comment: i64, who: &Who) -> Result<(i64, bool, bool), AppError> {
    let sql = "SELECT thread_id, user_id FROM comments WHERE id = ?1 AND project_id = ?2";
    let found = c
        .query_row(sql, params![comment, id], |r| Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, Option<String>>(1)?)))
        .optional()?;
    let (thread, user) = found.ok_or_else(deleted)?;
    Ok((thread.unwrap_or(comment), thread.is_none(), user.is_some() && user == who.user))
}

async fn change(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, comment)): Path<(String, i64)>,
    Query(q): Query<HashMap<String, String>>,
    JsonBody(body): JsonBody,
) -> Result<Json<Value>, AppError> {
    let who = access(&state, &headers, &id, &q).await?;
    let (set, values, seen) = match parse(body)? {
        Change::Edit { body } => {
            let body = checked_body(&body)?;
            let old = "SELECT octet_length(body) FROM comments WHERE id = ?1 AND project_id = ?2";
            let old: Option<i64> = state.db.query_opt(old, (comment, id.clone()), |r| r.get(0)).await?;
            room_for(&state, &id, body.len() as u64, old.unwrap_or(0) as u64).await?;
            ("body = ?1, edited_at = ?2", vec![Some(body), Some(now_iso())], None)
        }
        Change::Resolve { resolved, seen } => ("resolved_at = ?1", vec![resolved.then(now_iso)], resolved.then_some(seen)),
        Change::Move { anchor, words } => {
            ("anchor = ?1, words = ?2", vec![Some(checked_anchor(&anchor)?), Some(checked_words(&words)?)], None)
        }
    };
    write(&state, id, who, move |c, id, who| {
        let (thread, starts, mine) = find(c, id, comment, who)?;
        if set.starts_with("body") {
            if !mine {
                return Err(AppError::json(StatusCode::FORBIDDEN, "Only its author can change a comment"));
            }
        } else if !starts {
            return Err(bad("Invalid comment"));
        }
        if let Some(seen) = seen {
            let newer = "SELECT EXISTS (SELECT 1 FROM comments WHERE thread_id = ?1 AND id > ?2)";
            if c.query_row(newer, [thread, seen], |r| r.get(0))? {
                let newer = "Somebody has just replied. Read the reply first.";
                return Err(AppError::json_code(StatusCode::CONFLICT, newer, "new_reply"));
            }
        }
        c.execute(&format!("UPDATE comments SET {set} WHERE id = {comment}"), params_from_iter(values))?;
        Ok(thread)
    })
    .await
}

async fn remove(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, comment)): Path<(String, i64)>,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, AppError> {
    let who = access(&state, &headers, &id, &q).await?;
    write(&state, id, who, move |c, id, who| {
        let (thread, starts, mine) = find(c, id, comment, who)?;
        let others = "SELECT EXISTS (SELECT 1 FROM comments WHERE thread_id = ?1 AND user_id IS NOT ?2)";
        // Its replies go with it, so not those of others.
        if !who.admin && (!mine || starts && c.query_row(others, params![thread, who.user], |r| r.get(0))?) {
            let refused = if mine { "Others have replied to this comment" } else { "Only its author can delete a comment" };
            return Err(AppError::json(StatusCode::FORBIDDEN, refused));
        }
        c.execute("DELETE FROM comments WHERE id = ?1", [comment])?;
        Ok(thread)
    })
    .await
}

#[cfg(test)]
mod tests;
