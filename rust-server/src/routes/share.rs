//! Share links and anonymous `/api/shared` access (routes/share.ts).

use axum::extract::{OriginalUri, Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use base64::Engine;
use rand::RngCore;
use regex::Regex;
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde_json::{json, Map, Value};
use std::sync::OnceLock;

use crate::auth::jwt::verify_session;
use crate::auth::session::{forbid_guest, require_auth, require_project_access};
use crate::db::models::{get_project, Permission, ShareLinkRow, SHARE_LINK_COLUMNS};
use crate::db::Db;
use crate::error::AppError;
use crate::http::cookies::get_cookie;
use crate::http::json::{js_trim, parse_js_json, RawBody};
use crate::routes::project_read::{all_files_body, file_response, project_with_files};
use crate::security::rate_limit::share_mint_limit;
use crate::state::AppState;
use crate::time::{iso_from_millis, now_millis, parse_js_date};

/// D-116: most unexpired, unrevoked share links one account may hold.
pub const SHARE_LINK_MAX_ACTIVE: u32 = 100;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/projects/{project_id}/shares", post(create_share).get(list_shares))
        .route("/api/projects/{project_id}/shares/{share_id}", delete(revoke_share))
        .route("/api/projects/{project_id}/collaborators", get(list_collaborators))
        .route("/api/projects/{project_id}/collaborators/{user_id}", delete(remove_collaborator))
        .route("/api/shares/{token}", get(resolve_share))
        .route("/api/shares/{token}/join", post(join_share))
        .route("/api/shared/{token}/project", get(shared_project))
        .route("/api/shared/{token}/files-all", get(shared_files_all))
        .route("/api/shared/{token}/files/", get(shared_file))
        .route("/api/shared/{token}/files/{*path}", get(shared_file))
}

/// Share-link validity (routes/share.ts validateShareToken), on an already-loaded row.
fn link_is_valid(link: &ShareLinkRow) -> bool {
    if link.is_active != Some(true) {
        return false;
    }
    if let Some(exp) = link.expires_at.as_deref().filter(|e| !e.is_empty()) {
        if let Some(d) = parse_js_date(exp) {
            if d.timestamp_millis() < now_millis() {
                return false;
            }
        }
    }
    if let Some(max) = link.max_uses.filter(|m| *m != 0) {
        if link.use_count.unwrap_or(0) >= max {
            return false;
        }
    }
    true
}

fn load_link(c: &rusqlite::Connection, token: &str) -> Result<Option<ShareLinkRow>, AppError> {
    Ok(c.query_row(
        &format!("SELECT {SHARE_LINK_COLUMNS} FROM share_links WHERE token = ?1"),
        [token],
        ShareLinkRow::from_row,
    )
    .optional()?)
}

pub(crate) async fn valid_share_link(db: &Db, token: &str) -> Result<Option<ShareLinkRow>, AppError> {
    let token = token.to_owned();
    let link = db.call(move |c| load_link(c, &token)).await?;
    Ok(link.filter(link_is_valid))
}

/// What a join did (D-407).
#[derive(Debug)]
enum JoinOutcome {
    /// The link is not usable (nothing was written).
    Invalid,
    /// The caller was removed from the project after this link was made (nothing was written).
    Removed,
    /// Joined, already joined, or the owner; the link's answer.
    Joined(Box<ShareLinkRow>),
}

/// Validation, collaborator insert-or-upgrade and use-count increment in one IMMEDIATE
/// transaction (D-017, D-407).
fn join_tx(c: &mut rusqlite::Connection, token: &str, uid: &str) -> Result<JoinOutcome, AppError> {
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let Some(l) = load_link(&tx, token)?.filter(link_is_valid) else {
        return Ok(JoinOutcome::Invalid); // dropping tx rolls back
    };
    let owner: Option<String> =
        tx.query_row("SELECT owner_id FROM projects WHERE id = ?1", [&l.project_id], |r| r.get(0)).optional()?;
    if owner.as_deref() == Some(uid) {
        return Ok(JoinOutcome::Joined(Box::new(l)));
    }
    let removed: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM collaborator_removals r WHERE r.project_id = ?1 AND r.user_id = ?2 \
         AND julianday((SELECT created_at FROM share_links WHERE id = ?3)) <= julianday(r.removed_at))",
        params![l.project_id, uid, l.id],
        |r| r.get(0),
    )?;
    if removed {
        return Ok(JoinOutcome::Removed);
    }
    let existing: Option<(String, String)> = tx
        .query_row(
            "SELECT id, permission FROM collaborators WHERE project_id = ?1 AND user_id = ?2",
            [&l.project_id, uid],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    match existing {
        None => {
            tx.execute(
                "INSERT INTO collaborators (id, project_id, user_id, permission, added_via_share_link) \
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![nanoid::nanoid!(), l.project_id, uid, l.permission, l.id],
            )?;
        }
        Some((cid, cur)) => {
            let new = Permission::parse(&l.permission).map(|p| p.rank());
            let old = Permission::parse(&cur).map(|p| p.rank());
            match (new, old) {
                (Some(n), Some(o)) if n > o => {
                    tx.execute(
                        "UPDATE collaborators SET permission = ?1, added_via_share_link = ?2 WHERE id = ?3",
                        params![l.permission, l.id, cid],
                    )?;
                }
                _ => return Ok(JoinOutcome::Joined(Box::new(l))),
            }
        }
    }
    tx.execute("UPDATE share_links SET use_count = use_count + 1 WHERE id = ?1", params![l.id])?;
    tx.commit()?;
    Ok(JoinOutcome::Joined(Box::new(l)))
}

fn datetime_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(concat!(
            r"^((\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|",
            r"\d{4}-((0[13578]|1[02])-(0[1-9]|[12]\d|3[01])|(0[469]|11)-(0[1-9]|[12]\d|30)|(02)-(0[1-9]|1\d|2[0-8])))",
            r"T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|([+-]\d{2}:?\d{2}))$"
        ))
        .unwrap()
    })
}

fn type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

struct NewShare {
    permission: String,
    expires_at: Option<String>,
    max_uses: Option<i64>,
}

/// The zod schema of routes/share.ts, first issue only (D-030). Err is the issue text.
fn validate_create(input: &Value) -> Result<NewShare, String> {
    let Value::Object(obj) = input else {
        return Err(format!("Expected object, received {}", type_name(input)));
    };
    let field_err = |f: &str, m: &str| Err(format!("{f}: {m}"));

    let permission = match obj.get("permission") {
        None => "read".to_string(),
        Some(Value::String(s)) if s == "read" || s == "write" => s.clone(),
        Some(Value::String(s)) => {
            return field_err("permission", &format!("Invalid enum value. Expected 'read' | 'write', received '{s}'"))
        }
        Some(v) => {
            return field_err("permission", &format!("Expected 'read' | 'write', received {}", type_name(v)))
        }
    };

    let expires_at = match obj.get("expiresAt") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            if !datetime_re().is_match(s) {
                return field_err("expiresAt", "must be an ISO 8601 date-time");
            }
            let ms = parse_js_date(s).map(|d| d.timestamp_millis());
            match ms {
                Some(ms) if ms > now_millis() => Some(iso_from_millis(ms)),
                _ => return field_err("expiresAt", "must be in the future"),
            }
        }
        Some(v) => return field_err("expiresAt", &format!("Expected string, received {}", type_name(v))),
    };

    let max_uses = match obj.get("maxUses") {
        None | Some(Value::Null) => None,
        Some(Value::Number(n)) => {
            let f = n.as_f64().unwrap_or(f64::NAN);
            if f.fract() != 0.0 {
                return field_err("maxUses", "Expected integer, received float");
            }
            if f <= 0.0 {
                return field_err("maxUses", "Number must be greater than 0");
            }
            Some(n.as_i64().unwrap_or(f as i64))
        }
        Some(v) => return field_err("maxUses", &format!("Expected number, received {}", type_name(v))),
    };

    let unknown: Vec<String> = obj
        .keys()
        .filter(|k| !matches!(k.as_str(), "permission" | "expiresAt" | "maxUses"))
        .map(|k| format!("'{k}'"))
        .collect();
    if !unknown.is_empty() {
        return Err(format!("Unrecognized key(s) in object: {}", unknown.join(", ")));
    }
    Ok(NewShare { permission, expires_at, max_uses })
}

struct MintRow {
    id: String,
    project_id: String,
    token: String,
    permission: String,
    created_by: String,
    expires_at: Option<String>,
    max_uses: Option<i64>,
}

const ACTIVE_COUNT_SQL: &str = "SELECT count(*) FROM share_links WHERE created_by = ?1 AND is_active = 1 \
     AND (expires_at IS NULL OR expires_at = '' OR expires_at > ?2)";

/// Count the owner's active links, apply the mint rate limit and insert the row: one call.
async fn mint_link(
    db: &crate::db::Db,
    max_active: i64,
    now_iso: String,
    row: MintRow,
    limit: impl FnOnce() -> Result<(), AppError> + Send + 'static,
) -> Result<(), AppError> {
    db.call(move |c| {
        // D-135: the count and the insert are one transaction, so racing mints cannot pass the cap.
        let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let active: i64 = tx.query_row(ACTIVE_COUNT_SQL, params![row.created_by, now_iso], |r| r.get(0))?;
        if active >= max_active {
            return Err(AppError::json(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many active share links. Revoke some first.",
            ));
        }
        limit()?;
        tx.execute(
            "INSERT INTO share_links (id, project_id, token, permission, created_by, expires_at, max_uses) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![row.id, row.project_id, row.token, row.permission, row.created_by, row.expires_at, row.max_uses],
        )?;
        tx.commit()?;
        Ok(())
    })
    .await
}

async fn create_share(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    RawBody(raw): RawBody,
) -> Result<Response, AppError> {
    let s = require_auth(&state, &headers).await?;
    forbid_guest(&s)?;
    require_project_access(&state, &s, &project_id, Permission::Admin).await?;

    let text = String::from_utf8_lossy(&raw);
    let input = if js_trim(&text).is_empty() {
        json!({})
    } else {
        parse_js_json(&raw)
            .map_err(|_| AppError::json(StatusCode::BAD_REQUEST, "Malformed JSON body"))?
    };
    let body = match validate_create(&input) {
        Ok(b) => b,
        Err(m) => return Err(AppError::json(StatusCode::BAD_REQUEST, format!("Invalid share link: {m}"))),
    };

    let now_iso = iso_from_millis(now_millis());
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    let token = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes);
    let id = nanoid::nanoid!();

    let row = MintRow {
        id: id.clone(),
        project_id: project_id.clone(),
        token: token.clone(),
        permission: body.permission.clone(),
        created_by: s.user_id.clone(),
        expires_at: body.expires_at.clone(),
        max_uses: body.max_uses,
    };
    let (st, uid) = (state.clone(), s.user_id.clone());
    mint_link(&state.db, i64::from(state.config.share_link_max_active), now_iso, row, move || {
        share_mint_limit(&st, &uid)
    })
    .await?;

    let mut out = Map::new();
    out.insert("id".into(), json!(id));
    out.insert("projectId".into(), json!(project_id));
    out.insert("token".into(), json!(token));
    out.insert("permission".into(), json!(body.permission));
    out.insert("createdBy".into(), json!(s.user_id));
    out.insert("expiresAt".into(), json!(body.expires_at));
    out.insert("maxUses".into(), json!(body.max_uses));
    Ok((StatusCode::CREATED, Json(Value::Object(out))).into_response())
}

async fn list_shares(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let s = require_auth(&state, &headers).await?;
    forbid_guest(&s)?;
    require_project_access(&state, &s, &project_id, Permission::Admin).await?;
    let links = state
        .db
        .call(move |c| {
            let mut stmt =
                c.prepare(&format!("SELECT {SHARE_LINK_COLUMNS} FROM share_links WHERE project_id = ?1"))?;
            let rows = stmt.query_map([&project_id], ShareLinkRow::from_row)?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .await?;
    Ok(Json(serde_json::to_value(links).map_err(AppError::internal)?))
}

async fn revoke_share(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((project_id, share_id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let s = require_auth(&state, &headers).await?;
    forbid_guest(&s)?;
    require_project_access(&state, &s, &project_id, Permission::Admin).await?;
    let (revoked_project, revoked_link) = (project_id.clone(), share_id.clone());
    let removed = state
        .db
        .call(move |c| {
            let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let changes = tx.execute(
                "UPDATE share_links SET is_active = 0 WHERE id = ?1 AND project_id = ?2",
                params![share_id, project_id],
            )?;
            if changes == 0 {
                return Ok(None);
            }
            // D-403: the people who joined through this link lose their access with it.
            let mut ids = Vec::new();
            {
                let mut stmt = tx.prepare(
                    "DELETE FROM collaborators WHERE project_id = ?1 AND added_via_share_link = ?2 RETURNING user_id",
                )?;
                let rows = stmt.query_map(params![project_id, share_id], |r| r.get::<_, String>(0))?;
                for r in rows {
                    ids.push(r?);
                }
            }
            tx.commit()?;
            Ok(Some(ids))
        })
        .await?;
    let Some(removed) = removed else {
        return Err(AppError::json(StatusCode::NOT_FOUND, "Share link not found"));
    };
    // D-079: the link's open sockets are closed 1013; the reconnect re-authorizes.
    state.collab.revoke_link(&revoked_project, &revoked_link);
    for user in removed {
        state.collab.revoke_user(&revoked_project, &user);
    }
    Ok(Json(json!({ "ok": true })))
}

async fn list_collaborators(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let s = require_auth(&state, &headers).await?;
    forbid_guest(&s)?;
    require_project_access(&state, &s, &project_id, Permission::Admin).await?;
    let rows = state
        .db
        .call(move |c| {
            let mut stmt = c.prepare(
                "SELECT c.user_id, u.display_name, u.avatar_url, u.github_login, c.permission, \
                 c.added_via_share_link, c.created_at FROM collaborators c JOIN users u ON u.id = c.user_id \
                 WHERE c.project_id = ?1 ORDER BY c.created_at, c.id",
            )?;
            let rows = stmt
                .query_map([&project_id], |r| {
                    Ok(json!({
                        "userId": r.get::<_, String>(0)?,
                        "displayName": r.get::<_, Option<String>>(1)?,
                        "avatarUrl": r.get::<_, Option<String>>(2)?,
                        "githubLogin": r.get::<_, Option<String>>(3)?,
                        "permission": r.get::<_, String>(4)?,
                        "addedViaShareLink": r.get::<_, Option<String>>(5)?,
                        "createdAt": r.get::<_, Option<String>>(6)?,
                    }))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .await?;
    Ok(Json(Value::Array(rows)))
}

async fn remove_collaborator(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((project_id, target)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let s = require_auth(&state, &headers).await?;
    forbid_guest(&s)?;
    // Anyone may leave; removing someone else needs Admin (an admin may not remove an admin).
    let caller_is_owner = if s.user_id == target {
        false
    } else {
        require_project_access(&state, &s, &project_id, Permission::Admin).await? == Permission::Owner
    };
    let self_removal = s.user_id == target;
    let (pid, tid) = (project_id.clone(), target.clone());
    let outcome = state
        .db
        .call(move |c| {
            let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let row: Option<(String, Option<String>)> = tx
                .query_row(
                    "SELECT permission, added_via_share_link FROM collaborators WHERE project_id = ?1 AND user_id = ?2",
                    [&pid, &tid],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((perm, joined_via)) = row else { return Ok(None) };
            if !self_removal && !caller_is_owner && Permission::parse(&perm) == Some(Permission::Admin) {
                return Ok(Some(None));
            }
            tx.execute("DELETE FROM collaborators WHERE project_id = ?1 AND user_id = ?2", [&pid, &tid])?;
            if !self_removal {
                tx.execute(
                    "INSERT INTO collaborator_removals (project_id, user_id) VALUES (?1, ?2) \
                     ON CONFLICT (project_id, user_id) DO UPDATE SET removed_at = datetime('now')",
                    [&pid, &tid],
                )?;
            }
            // D-408.3: the links the removed person minted stop working for everyone.
            let mut minted = Vec::new();
            if !self_removal {
                let mut stmt = tx.prepare(
                    "UPDATE share_links SET is_active = 0 WHERE project_id = ?1 AND created_by = ?2 AND is_active = 1 RETURNING id",
                )?;
                for r in stmt.query_map([&pid, &tid], |r| r.get::<_, String>(0))? {
                    minted.push(r?);
                }
            }
            // D-408.4: is the link the person joined through still usable, after these changes?
            let still_active = match &joined_via {
                Some(id) => tx
                    .query_row(
                        &format!("SELECT {SHARE_LINK_COLUMNS} FROM share_links WHERE id = ?1"),
                        [id],
                        ShareLinkRow::from_row,
                    )
                    .optional()?
                    .is_some_and(|l| link_is_valid(&l)),
                None => false,
            };
            tx.commit()?;
            Ok(Some(Some((minted, joined_via, still_active))))
        })
        .await?;
    let (minted, joined_via, still_active) = match outcome {
        None => return Err(AppError::json(StatusCode::NOT_FOUND, "Collaborator not found")),
        Some(None) => return Err(AppError::json(StatusCode::FORBIDDEN, "Forbidden")),
        Some(Some(r)) => r,
    };
    for id in minted {
        state.collab.revoke_link(&project_id, &id);
    }
    state.collab.revoke_user(&project_id, &target);
    Ok(Json(json!({ "ok": true, "joinedViaLink": joined_via, "linkStillActive": still_active })))
}

fn invalid_link() -> AppError {
    AppError::json(StatusCode::NOT_FOUND, "Invalid or expired share link")
}

async fn resolve_share(State(state): State<AppState>, Path(token): Path<String>) -> Result<Json<Value>, AppError> {
    let link = valid_share_link(&state.db, &token).await?.ok_or_else(invalid_link)?;
    let pid = link.project_id.clone();
    let name: Option<String> = state
        .db
        .call(move |c| Ok(c.query_row("SELECT name FROM projects WHERE id = ?1", [&pid], |r| r.get(0)).optional()?))
        .await?;
    let mut body = json!({
        "projectId": link.project_id,
        "projectName": name,
        "permission": link.permission,
    });
    if is_capped(&link) {
        body["joinRequired"] = json!(true); // D-404.3: absent for other links
    }
    Ok(Json(body))
}

async fn join_share(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(token): Path<String>,
) -> Result<Json<Value>, AppError> {
    let s = require_auth(&state, &headers).await?;
    forbid_guest(&s)?;
    let uid = s.user_id.clone();
    let link = match state.db.call(move |c| join_tx(c, &token, &uid)).await? {
        JoinOutcome::Joined(l) => *l,
        JoinOutcome::Invalid => return Err(invalid_link()),
        JoinOutcome::Removed => {
            return Err(AppError::json(
                StatusCode::FORBIDDEN,
                "You were removed from this project. Ask for a new link.",
            ))
        }
    };
    Ok(Json(json!({ "projectId": link.project_id, "permission": link.permission })))
}

/// D-404: a link with a use limit is an invitation, used only by joining.
fn is_capped(link: &ShareLinkRow) -> bool {
    link.max_uses.is_some_and(|m| m != 0)
}

fn join_required() -> Response {
    (
        StatusCode::FORBIDDEN,
        Json(json!({
            "error": "This link is an invitation: sign in and join to open it",
            "joinRequired": true,
        })),
    )
        .into_response()
}

fn invalid_share() -> AppError {
    AppError::json(StatusCode::NOT_FOUND, "Invalid share link")
}

/// D-408.2: a request whose session cookie verifies for a user removed from the link's project
/// after the link was made gets a 403; no cookie (or an unverifiable one) answers as before.
async fn removed_answer(state: &AppState, headers: &HeaderMap, link: &ShareLinkRow) -> Result<Option<Response>, AppError> {
    let Some(claims) = get_cookie(headers, "token")
        .filter(|t| !t.is_empty())
        .and_then(|t| verify_session(&state.config.jwt_secret, &t))
    else {
        return Ok(None);
    };
    let (pid, lid) = (link.project_id.clone(), link.id.clone());
    let removed = state
        .db
        .call(move |c| {
            Ok(c.query_row(
                "SELECT 1 FROM collaborator_removals r JOIN share_links l ON l.id = ?3 WHERE r.project_id = ?1 AND r.user_id = ?2 AND julianday(l.created_at) <= julianday(r.removed_at)",
                params![pid, claims.user_id, lid],
                |_| Ok(()),
            )
            .optional()?
            .is_some())
        })
        .await?;
    Ok(removed.then(|| {
        (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "You were removed from this project. Ask for a new link." })),
        )
            .into_response()
    }))
}

async fn shared_project(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(token): Path<String>,
) -> Result<Response, AppError> {
    let link = valid_share_link(&state.db, &token).await?.ok_or_else(invalid_share)?;
    if is_capped(&link) {
        return Ok(join_required());
    }
    if let Some(r) = removed_answer(&state, &headers, &link).await? {
        return Ok(r);
    }
    let pid = link.project_id.clone();
    let project = state.db.call(move |c| Ok(get_project(c, &pid)?)).await?;
    let project = project.ok_or_else(|| AppError::json(StatusCode::NOT_FOUND, "Project not found"))?;
    let st = state.clone();
    let mut v = tokio::task::spawn_blocking(move || project_with_files(&st, &project))
        .await
        .map_err(AppError::internal)??;
    if let Value::Object(m) = &mut v {
        // D-430: the owner's private fields are blanked, as GET /api/templates/{slug}/project does.
        m.insert("ownerId".into(), Value::Null);
        m.insert("githubRepoFullName".into(), Value::Null);
        m.insert("githubBranch".into(), Value::Null);
        m.insert("githubLastSyncSha".into(), Value::Null);
        m.insert("permission".into(), json!(link.permission));
    }
    Ok(Json(v).into_response())
}

async fn shared_files_all(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(token): Path<String>,
) -> Result<Response, AppError> {
    let link = valid_share_link(&state.db, &token).await?.ok_or_else(invalid_share)?;
    if is_capped(&link) {
        return Ok(join_required());
    }
    if let Some(r) = removed_answer(&state, &headers, &link).await? {
        return Ok(r);
    }
    let st = state.clone();
    let v = all_files_body(&st, &link.project_id).await?;
    Ok(Json(v).into_response())
}

async fn shared_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    uri: OriginalUri,
) -> Result<Response, AppError> {
    // No Path extractor: axum would reject an undecodable tail itself (D-027); split the raw path.
    let (token, tail) = uri
        .0
        .path()
        .strip_prefix("/api/shared/")
        .and_then(|r| r.split_once('/'))
        .map(|(t, rest)| (t.to_owned(), rest.strip_prefix("files/").unwrap_or("").to_owned()))
        .unwrap_or_default();
    let link = valid_share_link(&state.db, &token).await?.ok_or_else(invalid_share)?;
    if is_capped(&link) {
        return Ok(join_required());
    }
    if let Some(r) = removed_answer(&state, &headers, &link).await? {
        return Ok(r);
    }
    let st = state.clone();
    Ok(file_response(&st, &link.project_id, &tail).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use std::sync::Arc;

    fn test_state(dir: &std::path::Path) -> AppState {
        let data = dir.to_string_lossy().into_owned();
        let config = Config::from_lookup(move |k| (k == "DATA_DIR").then(|| data.clone())).unwrap();
        AppState::new(config).unwrap()
    }

    async fn seed(state: &AppState, users: usize, max_uses: i64) {
        state
            .db
            .call(move |c| {
                c.execute_batch(
                    "INSERT INTO users (id, auth_provider_id, display_name) VALUES ('owner', 'o', 'Owner');
                     INSERT INTO projects (id, name, owner_id) VALUES ('p1', 'P', 'owner');",
                )?;
                for i in 0..users {
                    c.execute(
                        "INSERT INTO users (id, auth_provider_id, display_name) VALUES (?1, ?1, 'U')",
                        [format!("u{i}")],
                    )?;
                }
                c.execute(
                    "INSERT INTO share_links (id, project_id, token, permission, created_by, max_uses) \
                     VALUES ('sl1', 'p1', 'tok', 'write', 'owner', ?1)",
                    [max_uses],
                )?;
                Ok(())
            })
            .await
            .unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn r11_h_concurrent_mints_never_exceed_the_active_cap() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed(&state, 0, 0).await;
        state
            .db
            .call(|c| {
                c.execute("DELETE FROM share_links", [])?;
                for i in 0..99 {
                    c.execute(
                        "INSERT INTO share_links (id, project_id, token, permission, created_by) \
                         VALUES (?1, 'p1', ?1, 'write', 'owner')",
                        [format!("pre{i}")],
                    )?;
                }
                Ok(())
            })
            .await
            .unwrap();
        let mut tasks = Vec::new();
        for i in 0..10 {
            let st = state.clone();
            tasks.push(tokio::spawn(async move {
                let row = MintRow {
                    id: format!("new{i}"),
                    project_id: "p1".into(),
                    token: format!("tok-new{i}"),
                    permission: "write".into(),
                    created_by: "owner".into(),
                    expires_at: None,
                    max_uses: None,
                };
                mint_link(&st.db, 100, "2000-01-01T00:00:00.000Z".into(), row, || Ok(())).await.is_ok()
            }));
        }
        let mut ok = 0;
        for t in tasks {
            ok += usize::from(t.await.unwrap());
        }
        let active: i64 = state
            .db
            .call(|c| Ok(c.query_row("SELECT count(*) FROM share_links WHERE is_active = 1", [], |r| r.get(0))?))
            .await
            .unwrap();
        assert_eq!((ok, active), (1, 100));
    }

    #[tokio::test]
    async fn concurrent_joins_respect_max_uses() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed(&state, 10, 1).await;
        let mut tasks = Vec::new();
        for i in 0..10 {
            let st = state.clone();
            tasks.push(tokio::spawn(async move {
                let uid = format!("u{i}");
                st.db.call(move |c| join_tx(c, "tok", &uid)).await.unwrap()
            }));
        }
        let mut ok = 0;
        for t in tasks {
            if matches!(t.await.unwrap(), JoinOutcome::Joined(_)) {
                ok += 1;
            }
        }
        assert_eq!(ok, 1);
        let (collabs, uses): (i64, i64) = state
            .db
            .call(|c| {
                Ok((
                    c.query_row("SELECT count(*) FROM collaborators", [], |r| r.get(0))?,
                    c.query_row("SELECT use_count FROM share_links WHERE id = 'sl1'", [], |r| r.get(0))?,
                ))
            })
            .await
            .unwrap();
        assert_eq!((collabs, uses), (1, 1));
    }

    #[tokio::test]
    async fn deactivated_link_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed(&state, 1, 0).await;
        state
            .db
            .call(|c| Ok(c.execute("UPDATE share_links SET is_active = 0 WHERE id = 'sl1'", [])?))
            .await
            .unwrap();
        let r = state.db.call(|c| join_tx(c, "tok", "u0")).await.unwrap();
        assert!(matches!(r, JoinOutcome::Invalid));
        let n: i64 = state
            .db
            .call(|c| Ok(c.query_row("SELECT count(*) FROM collaborators", [], |r| r.get(0))?))
            .await
            .unwrap();
        assert_eq!(n, 0);
    }

    /// D-079: DELETE of a share link cancels the revoke token of a socket it raised, and only
    /// that link's sockets.
    #[tokio::test]
    async fn revoking_a_link_cancels_its_sockets() {
        use tokio::sync::mpsc;
        use tokio_util::sync::CancellationToken;
        use tower::ServiceExt;
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed(&state, 0, 0).await;
        let join = |id: u64, link: Option<&str>| {
            let (out, _rx) = mpsc::unbounded_channel();
            let token = CancellationToken::new();
            state.collab.presence().join(
                "p1",
                id,
                None,
                out,
                Arc::default(),
                link.map(str::to_owned),
                token.clone(),
                None,
                std::time::Instant::now(),
            );
            token
        };
        let (on_link, on_other, on_none) = (join(1, Some("sl1")), join(2, Some("sl2")), join(3, None));
        let jwt = crate::auth::jwt::sign_session(&state.config.jwt_secret, "owner", None, crate::auth::jwt::SESSION_TTL_SECS);
        let req = axum::http::Request::builder()
            .method("DELETE")
            .uri("/api/projects/p1/shares/sl1")
            .header("authorization", format!("Bearer {jwt}"))
            .body(axum::body::Body::empty())
            .unwrap();
        let res = router().with_state(state.clone()).oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(on_link.is_cancelled());
        assert!(!on_other.is_cancelled() && !on_none.is_cancelled());
    }

    async fn mint(state: &AppState, user: &str, project: &str, body: &str) -> Response {
        use tower::ServiceExt;
        let jwt = crate::auth::jwt::sign_session(&state.config.jwt_secret, user, None, crate::auth::jwt::SESSION_TTL_SECS);
        let req = axum::http::Request::builder()
            .method("POST")
            .uri(format!("/api/projects/{project}/shares"))
            .header("authorization", format!("Bearer {jwt}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(body.to_string()))
            .unwrap();
        router().with_state(state.clone()).oneshot(req).await.unwrap()
    }

    async fn body_text(res: Response) -> String {
        let b = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
        String::from_utf8_lossy(&b).into_owned()
    }

    async fn seed_two_owners(state: &AppState) {
        state
            .db
            .call(|c| {
                c.execute_batch(
                    "INSERT INTO users (id, auth_provider_id, display_name) VALUES ('a', 'a', 'A');
                     INSERT INTO users (id, auth_provider_id, display_name) VALUES ('b', 'b', 'B');
                     INSERT INTO projects (id, name, owner_id) VALUES ('pa', 'PA', 'a');
                     INSERT INTO projects (id, name, owner_id) VALUES ('pb', 'PB', 'b');",
                )?;
                Ok(())
            })
            .await
            .unwrap();
    }

    /// D-107: the 61st valid mint in an hour is refused; another account still mints; invalid
    /// requests do not count.
    #[tokio::test]
    async fn mint_is_limited_per_account_per_hour() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed_two_owners(&state).await;
        for _ in 0..30 {
            let bad = mint(&state, "a", "pa", r#"{"permission":"nope"}"#).await;
            assert_eq!(bad.status(), StatusCode::BAD_REQUEST);
        }
        for _ in 0..60 {
            let ok = mint(&state, "a", "pa", "{}").await;
            assert_eq!(ok.status(), StatusCode::CREATED);
            // keep the active count under the D-116 cap
            state
                .db
                .call(|c| Ok(c.execute("UPDATE share_links SET is_active = 0", [])?))
                .await
                .unwrap();
        }
        let over = mint(&state, "a", "pa", "{}").await;
        assert_eq!(over.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(over.headers().get("retry-after").is_some());
        assert_eq!(
            body_text(over).await,
            r#"{"error":"Too many share links created. Try again later."}"#
        );
        let n: i64 = state
            .db
            .call(|c| Ok(c.query_row("SELECT count(*) FROM share_links WHERE created_by = 'a'", [], |r| r.get(0))?))
            .await
            .unwrap();
        assert_eq!(n, 60);
        assert_eq!(mint(&state, "b", "pb", "{}").await.status(), StatusCode::CREATED);
    }

    /// D-116: at most 100 unexpired, unrevoked links per account; revoking one frees a slot.
    #[tokio::test]
    async fn mint_is_capped_at_100_active_links() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed_two_owners(&state).await;
        state
            .db
            .call(|c| {
                for i in 0..100 {
                    c.execute(
                        "INSERT INTO share_links (id, project_id, token, permission, created_by) \
                         VALUES (?1, 'pa', ?1, 'read', 'a')",
                        [format!("l{i}")],
                    )?;
                }
                // expired and revoked links do not count
                c.execute(
                    "INSERT INTO share_links (id, project_id, token, permission, created_by, expires_at) \
                     VALUES ('old', 'pa', 'old', 'read', 'a', '2001-01-01T00:00:00.000Z')",
                    [],
                )?;
                Ok(())
            })
            .await
            .unwrap();
        let over = mint(&state, "a", "pa", "{}").await;
        assert_eq!(over.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(
            body_text(over).await,
            r#"{"error":"Too many active share links. Revoke some first."}"#
        );
        state
            .db
            .call(|c| Ok(c.execute("UPDATE share_links SET is_active = 0 WHERE id = 'l0'", [])?))
            .await
            .unwrap();
        assert_eq!(mint(&state, "a", "pa", "{}").await.status(), StatusCode::CREATED);
        assert_eq!(mint(&state, "a", "pa", "{}").await.status(), StatusCode::TOO_MANY_REQUESTS);
    }

    async fn call(state: &AppState, user: Option<&str>, method: &str, uri: &str) -> Response {
        use tower::ServiceExt;
        let mut req = axum::http::Request::builder().method(method).uri(uri);
        if let Some(u) = user {
            let jwt = crate::auth::jwt::sign_session(&state.config.jwt_secret, u, None, crate::auth::jwt::SESSION_TTL_SECS);
            req = req.header("authorization", format!("Bearer {jwt}"));
        }
        router().with_state(state.clone()).oneshot(req.body(axum::body::Body::empty()).unwrap()).await.unwrap()
    }

    /// Owner `owner`, project `p1`, collaborators: adm (admin), adm2 (admin), wr (write), rd (read).
    /// `wr` joined through link `sl1`; creation times are ordered adm < adm2 < wr < rd.
    async fn seed_collabs(state: &AppState) {
        seed(state, 0, 0).await;
        state
            .db
            .call(|c| {
                c.execute_batch(
                    "INSERT INTO users (id, auth_provider_id, display_name, github_login) VALUES ('adm', 'adm', 'Adm', 'admin-gh');
                     INSERT INTO users (id, auth_provider_id, display_name) VALUES ('adm2', 'adm2', 'Adm2');
                     INSERT INTO users (id, auth_provider_id, display_name) VALUES ('wr', 'wr', 'Wr');
                     INSERT INTO users (id, auth_provider_id, display_name) VALUES ('rd', 'rd', 'Rd');
                     INSERT INTO collaborators (id, project_id, user_id, permission, created_at) VALUES ('c1', 'p1', 'adm', 'admin', '2024-01-01 00:00:01');
                     INSERT INTO collaborators (id, project_id, user_id, permission, created_at) VALUES ('c2', 'p1', 'adm2', 'admin', '2024-01-01 00:00:02');
                     INSERT INTO collaborators (id, project_id, user_id, permission, added_via_share_link, created_at) VALUES ('c3', 'p1', 'wr', 'write', 'sl1', '2024-01-01 00:00:03');
                     INSERT INTO collaborators (id, project_id, user_id, permission, created_at) VALUES ('c4', 'p1', 'rd', 'read', '2024-01-01 00:00:04');",
                )?;
                Ok(())
            })
            .await
            .unwrap();
    }

    async fn collab_count(state: &AppState, user: &'static str) -> i64 {
        state
            .db
            .call(move |c| {
                Ok(c.query_row("SELECT count(*) FROM collaborators WHERE user_id = ?1", [user], |r| r.get(0))?)
            })
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn collaborator_list_for_owner_and_admin_only() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed_collabs(&state).await;
        for who in ["owner", "adm"] {
            let res = call(&state, Some(who), "GET", "/api/projects/p1/collaborators").await;
            assert_eq!(res.status(), StatusCode::OK);
            let v: Value = serde_json::from_str(&body_text(res).await).unwrap();
            let ids: Vec<&str> = v.as_array().unwrap().iter().map(|r| r["userId"].as_str().unwrap()).collect();
            assert_eq!(ids, ["adm", "adm2", "wr", "rd"]);
            assert_eq!(v[0]["displayName"], "Adm");
            assert_eq!(v[0]["githubLogin"], "admin-gh");
            assert!(v[0]["avatarUrl"].is_null() && v[0]["addedViaShareLink"].is_null());
            assert_eq!(v[0]["permission"], "admin");
            assert_eq!(v[2]["addedViaShareLink"], "sl1");
            assert!(v[0]["createdAt"].is_string());
            assert!(v[0].get("email").is_none());
        }
        for who in ["wr", "rd"] {
            let res = call(&state, Some(who), "GET", "/api/projects/p1/collaborators").await;
            assert_eq!(res.status(), StatusCode::FORBIDDEN);
        }
        assert_eq!(call(&state, None, "GET", "/api/projects/p1/collaborators").await.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn collaborator_delete_matrix() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed_collabs(&state).await;
        let del = |who: &'static str, target: &'static str| {
            let state = state.clone();
            async move { call(&state, Some(who), "DELETE", &format!("/api/projects/p1/collaborators/{target}")).await }
        };
        // A write collaborator may not remove others; an admin may not remove an admin.
        assert_eq!(del("wr", "rd").await.status(), StatusCode::FORBIDDEN);
        assert_eq!(del("adm", "adm2").await.status(), StatusCode::FORBIDDEN);
        let res = del("adm", "adm2").await;
        assert!(body_text(res).await.contains("Forbidden"));
        assert_eq!(collab_count(&state, "adm2").await, 1);
        // Missing target: 404.
        let res = del("owner", "nobody").await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        assert!(body_text(res).await.contains("Collaborator not found"));
        // An admin removes read and write collaborators.
        let res = del("adm", "rd").await;
        assert_eq!(res.status(), StatusCode::OK);
        let v: Value = serde_json::from_str(&body_text(res).await).unwrap();
        assert_eq!(v, json!({ "ok": true, "joinedViaLink": null, "linkStillActive": false }));
        assert_eq!(del("adm", "wr").await.status(), StatusCode::OK);
        assert_eq!((collab_count(&state, "rd").await, collab_count(&state, "wr").await), (0, 0));
        // The owner removes an admin.
        assert_eq!(del("owner", "adm2").await.status(), StatusCode::OK);
        assert_eq!(collab_count(&state, "adm2").await, 0);
        // Anyone may leave, an admin included.
        assert_eq!(del("adm", "adm").await.status(), StatusCode::OK);
        assert_eq!(collab_count(&state, "adm").await, 0);
        // Removed users are no longer collaborators: 404 on self-removal too.
        assert_eq!(del("adm", "adm").await.status(), StatusCode::NOT_FOUND);
        // Guests and anonymous callers are refused.
        assert_eq!(call(&state, None, "DELETE", "/api/projects/p1/collaborators/rd").await.status(), StatusCode::UNAUTHORIZED);
    }

    fn join_socket(state: &AppState, id: u64, user: &str, link: Option<&str>) -> tokio_util::sync::CancellationToken {
        use tokio::sync::mpsc;
        let (out, _rx) = mpsc::unbounded_channel();
        let token = tokio_util::sync::CancellationToken::new();
        state.collab.presence().join(
            "p1",
            id,
            Some(crate::ws::types::WsUser { user_id: user.to_owned(), display_name: user.to_owned(), avatar_url: None }),
            out,
            Arc::default(),
            link.map(str::to_owned),
            token.clone(),
            None,
            std::time::Instant::now(),
        );
        token
    }

    #[tokio::test]
    async fn removing_a_collaborator_cancels_their_sockets() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed_collabs(&state).await;
        let (wr, rd) = (join_socket(&state, 1, "wr", None), join_socket(&state, 2, "rd", None));
        let res = call(&state, Some("owner"), "DELETE", "/api/projects/p1/collaborators/wr").await;
        assert_eq!(res.status(), StatusCode::OK);
        assert!(wr.is_cancelled());
        assert!(!rd.is_cancelled());
    }

    #[tokio::test]
    async fn revoking_a_link_removes_exactly_its_joined_collaborators() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed_collabs(&state).await;
        let (wr, rd) = (join_socket(&state, 1, "wr", None), join_socket(&state, 2, "rd", None));
        let res = call(&state, Some("owner"), "DELETE", "/api/projects/p1/shares/sl1").await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(collab_count(&state, "wr").await, 0);
        assert_eq!((collab_count(&state, "rd").await, collab_count(&state, "adm").await), (1, 1));
        assert!(wr.is_cancelled());
        assert!(!rd.is_cancelled());
        // An unknown link changes nothing.
        let res = call(&state, Some("owner"), "DELETE", "/api/projects/p1/shares/nope").await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        assert_eq!(collab_count(&state, "rd").await, 1);
    }

    #[tokio::test]
    async fn capped_link_is_an_invitation() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed(&state, 0, 5).await;
        for uri in ["/api/shared/tok/project", "/api/shared/tok/files-all", "/api/shared/tok/files/main.typ"] {
            let res = call(&state, None, "GET", uri).await;
            assert_eq!(res.status(), StatusCode::FORBIDDEN, "{uri}");
            let v: Value = serde_json::from_str(&body_text(res).await).unwrap();
            assert_eq!(v["joinRequired"], true, "{uri}");
            assert_eq!(v["error"], "This link is an invitation: sign in and join to open it");
        }
        let v: Value = serde_json::from_str(&body_text(call(&state, None, "GET", "/api/shares/tok").await).await).unwrap();
        assert_eq!(v["joinRequired"], true);
        // An invalid link keeps its 404.
        assert_eq!(call(&state, None, "GET", "/api/shared/zzz/project").await.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn uncapped_link_opens_anonymously() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed(&state, 0, 0).await;
        let v: Value = serde_json::from_str(&body_text(call(&state, None, "GET", "/api/shares/tok").await).await).unwrap();
        assert!(v.get("joinRequired").is_none());
        assert_eq!(call(&state, None, "GET", "/api/shared/tok/project").await.status(), StatusCode::OK);
        assert_eq!(call(&state, None, "GET", "/api/shared/tok/files-all").await.status(), StatusCode::OK);
    }

    async fn counts(state: &AppState) -> (i64, i64) {
        state
            .db
            .call(|c| {
                Ok((
                    c.query_row("SELECT count(*) FROM collaborators", [], |r| r.get(0))?,
                    c.query_row("SELECT COALESCE(SUM(use_count), 0) FROM share_links", [], |r| r.get(0))?,
                ))
            })
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn owner_joining_their_own_link_writes_and_counts_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed(&state, 0, 5).await;
        let r = state.db.call(|c| join_tx(c, "tok", "owner")).await.unwrap();
        assert!(matches!(r, JoinOutcome::Joined(_)));
        assert_eq!(counts(&state).await, (0, 0));
    }

    #[tokio::test]
    async fn rejoining_the_same_link_counts_once() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed(&state, 1, 5).await;
        for _ in 0..3 {
            let r = state.db.call(|c| join_tx(c, "tok", "u0")).await.unwrap();
            assert!(matches!(r, JoinOutcome::Joined(_)));
        }
        assert_eq!(counts(&state).await, (1, 1));
    }

    #[tokio::test]
    async fn an_upgrade_moves_the_collaborator_to_the_second_link() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed(&state, 1, 0).await;
        state
            .db
            .call(|c| {
                c.execute_batch(
                    "UPDATE share_links SET permission = 'read' WHERE id = 'sl1';
                     INSERT INTO share_links (id, project_id, token, permission, created_by) VALUES ('sl2', 'p1', 'tok2', 'write', 'owner');",
                )?;
                Ok(())
            })
            .await
            .unwrap();
        state.db.call(|c| join_tx(c, "tok", "u0")).await.unwrap();
        state.db.call(|c| join_tx(c, "tok2", "u0")).await.unwrap();
        let (perm, via, uses): (String, String, i64) = state
            .db
            .call(|c| {
                Ok(c.query_row(
                    "SELECT permission, added_via_share_link, (SELECT use_count FROM share_links WHERE id = 'sl2') FROM collaborators WHERE user_id = 'u0'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )?)
            })
            .await
            .unwrap();
        assert_eq!((perm.as_str(), via.as_str(), uses), ("write", "sl2", 1));
        let res = call(&state, Some("owner"), "DELETE", "/api/projects/p1/shares/sl2").await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(counts(&state).await.0, 0);
    }

    #[tokio::test]
    async fn a_removal_sticks_until_a_newer_link() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed(&state, 1, 0).await;
        state.db.call(|c| join_tx(c, "tok", "u0")).await.unwrap();
        let res = call(&state, Some("owner"), "DELETE", "/api/projects/p1/collaborators/u0").await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(counts(&state).await, (0, 1));
        // The same (older) link: refused, nothing written or counted.
        let r = state.db.call(|c| join_tx(c, "tok", "u0")).await.unwrap();
        assert!(matches!(r, JoinOutcome::Removed));
        assert_eq!(counts(&state).await, (0, 1));
        // The handler answers 403.
        let res = call(&state, Some("u0"), "POST", "/api/shares/tok/join").await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        assert!(body_text(res).await.contains("You were removed from this project. Ask for a new link."));
        // A link made after the removal works (the old one is set back an hour).
        state
            .db
            .call(|c| {
                c.execute_batch(
                    "UPDATE share_links SET created_at = datetime('now', '-1 hour') WHERE id = 'sl1';
                     INSERT INTO share_links (id, project_id, token, permission, created_by, created_at) VALUES ('sl2', 'p1', 'tok2', 'write', 'owner', datetime('now', '+1 minute'));",
                )?;
                Ok(())
            })
            .await
            .unwrap();
        let r = state.db.call(|c| join_tx(c, "tok", "u0")).await.unwrap();
        assert!(matches!(r, JoinOutcome::Removed));
        let r = state.db.call(|c| join_tx(c, "tok2", "u0")).await.unwrap();
        assert!(matches!(r, JoinOutcome::Joined(_)));
        assert_eq!(counts(&state).await.0, 1);
    }

    async fn call_cookie(state: &AppState, user: Option<&str>, uri: &str) -> Response {
        use tower::ServiceExt;
        let mut req = axum::http::Request::builder().method("GET").uri(uri);
        if let Some(u) = user {
            let jwt = crate::auth::jwt::sign_session(&state.config.jwt_secret, u, None, crate::auth::jwt::SESSION_TTL_SECS);
            req = req.header("cookie", format!("token={jwt}"));
        }
        router().with_state(state.clone()).oneshot(req.body(axum::body::Body::empty()).unwrap()).await.unwrap()
    }

    /// D-408.2: a removed user's cookie is refused on the shared routes for an older link.
    #[tokio::test]
    async fn d408_a_removed_users_cookie_is_refused_on_the_shared_routes() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed_collabs(&state).await;
        // sl1 (uncapped) was made before the removal; the removal is an hour ahead of it.
        state
            .db
            .call(|c| {
                c.execute_batch(
                    "INSERT INTO collaborator_removals (project_id, user_id, removed_at) VALUES ('p1', 'wr', datetime('now', '+1 hour'));",
                )?;
                Ok(())
            })
            .await
            .unwrap();
        assert_eq!(call_cookie(&state, None, "/api/shared/tok/project").await.status(), StatusCode::OK);
        for uri in ["/api/shared/tok/project", "/api/shared/tok/files-all", "/api/shared/tok/files/main.typ"] {
            let res = call_cookie(&state, Some("wr"), uri).await;
            assert_eq!(res.status(), StatusCode::FORBIDDEN, "{uri}");
            let v: Value = serde_json::from_str(&body_text(res).await).unwrap();
            assert_eq!(v, json!({ "error": "You were removed from this project. Ask for a new link." }), "{uri}");
            // Without the cookie, or with someone else's, the link opens.
            // (the file route answers 404 here: the test project has no main.typ on disk)
            assert_ne!(call_cookie(&state, None, uri).await.status(), StatusCode::FORBIDDEN, "{uri}");
            assert!(call_cookie(&state, None, uri).await.status() != StatusCode::UNAUTHORIZED, "{uri}");
            assert_ne!(call_cookie(&state, Some("rd"), uri).await.status(), StatusCode::FORBIDDEN, "{uri}");
        }
    }

    /// D-408.3: removing an admin deactivates the links they minted and cancels sockets joined through them.
    #[tokio::test]
    async fn d408_removing_an_admin_revokes_the_links_they_minted() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed_collabs(&state).await;
        state
            .db
            .call(|c| {
                c.execute_batch(
                    "INSERT INTO share_links (id, project_id, token, permission, created_by) VALUES ('m1', 'p1', 'mtok', 'read', 'adm');",
                )?;
                Ok(())
            })
            .await
            .unwrap();
        let (via_m, other) = (join_socket(&state, 1, "rd", Some("m1")), join_socket(&state, 2, "rd", Some("sl1")));
        let res = call(&state, Some("owner"), "DELETE", "/api/projects/p1/collaborators/adm").await;
        assert_eq!(res.status(), StatusCode::OK);
        let active = |id: &'static str| {
            let state = state.clone();
            async move {
                state
                    .db
                    .call(move |c| Ok(c.query_row("SELECT is_active FROM share_links WHERE id = ?1", [id], |r| r.get::<_, i64>(0))?))
                    .await
                    .unwrap()
            }
        };
        assert_eq!((active("m1").await, active("sl1").await), (0, 1));
        assert!(via_m.is_cancelled());
        assert!(!other.is_cancelled());
        assert_eq!(call(&state, None, "GET", "/api/shared/mtok/project").await.status(), StatusCode::NOT_FOUND);
    }

    /// D-408.4: the removal answer names the link and whether it still works.
    #[tokio::test]
    async fn d408_the_removal_answer_names_the_link() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed_collabs(&state).await;
        let res = call(&state, Some("owner"), "DELETE", "/api/projects/p1/collaborators/wr").await;
        let v: Value = serde_json::from_str(&body_text(res).await).unwrap();
        assert_eq!(v, json!({ "ok": true, "joinedViaLink": "sl1", "linkStillActive": true }));
        // Revoking the link (the person joined through it) makes the answer false.
        state
            .db
            .call(|c| {
                c.execute_batch(
                    "INSERT INTO collaborators (id, project_id, user_id, permission, added_via_share_link) VALUES ('c9', 'p1', 'wr', 'write', 'sl1');
                     UPDATE share_links SET is_active = 0 WHERE id = 'sl1';",
                )?;
                Ok(())
            })
            .await
            .unwrap();
        let res = call(&state, Some("wr"), "DELETE", "/api/projects/p1/collaborators/wr").await;
        let v: Value = serde_json::from_str(&body_text(res).await).unwrap();
        assert_eq!(v, json!({ "ok": true, "joinedViaLink": "sl1", "linkStillActive": false }));
    }

    #[tokio::test]
    async fn a_self_removal_records_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed_collabs(&state).await;
        let res = call(&state, Some("rd"), "DELETE", "/api/projects/p1/collaborators/rd").await;
        assert_eq!(res.status(), StatusCode::OK);
        let n: i64 = state
            .db
            .call(|c| Ok(c.query_row("SELECT count(*) FROM collaborator_removals", [], |r| r.get(0))?))
            .await
            .unwrap();
        assert_eq!(n, 0);
    }

    #[tokio::test]
    async fn shared_project_blanks_owner_fields() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed(&state, 0, 0).await;
        state
            .db
            .call(|c| {
                c.execute_batch(
                    "UPDATE projects SET github_repo_full_name = 'octo/private', github_branch = 'dev', \
                     github_last_sync_sha = 'abc123' WHERE id = 'p1'",
                )?;
                Ok(())
            })
            .await
            .unwrap();
        let res = shared_project(State(state.clone()), HeaderMap::new(), Path("tok".to_string())).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let v: Value = serde_json::from_str(&body_text(res).await).unwrap();
        assert_eq!(v["id"], "p1");
        assert_eq!(v["permission"], "write");
        for k in ["ownerId", "githubRepoFullName", "githubBranch", "githubLastSyncSha"] {
            assert!(v.as_object().unwrap().contains_key(k), "{k}");
            assert!(v[k].is_null(), "{k}");
        }
    }
}
