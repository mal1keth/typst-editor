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

use crate::auth::session::{forbid_guest, require_auth, require_project_access};
use crate::db::models::{get_project, Permission, ShareLinkRow, SHARE_LINK_COLUMNS};
use crate::db::Db;
use crate::error::AppError;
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

/// Validation, collaborator insert-or-upgrade and use-count increment in one IMMEDIATE
/// transaction (D-017). `None` means the link is not usable (nothing was written).
fn join_tx(c: &mut rusqlite::Connection, token: &str, uid: &str) -> Result<Option<ShareLinkRow>, AppError> {
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let Some(l) = load_link(&tx, token)?.filter(link_is_valid) else {
        return Ok(None); // dropping tx rolls back
    };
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
            if let (Some(n), Some(o)) = (new, old) {
                if n > o {
                    tx.execute("UPDATE collaborators SET permission = ?1 WHERE id = ?2", params![l.permission, cid])?;
                }
            }
        }
    }
    tx.execute("UPDATE share_links SET use_count = use_count + 1 WHERE id = ?1", params![l.id])?;
    tx.commit()?;
    Ok(Some(l))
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
    let changes = state
        .db
        .call(move |c| {
            Ok(c.execute(
                "UPDATE share_links SET is_active = 0 WHERE id = ?1 AND project_id = ?2",
                params![share_id, project_id],
            )?)
        })
        .await?;
    if changes == 0 {
        return Err(AppError::json(StatusCode::NOT_FOUND, "Share link not found"));
    }
    // D-079: the link's open sockets are closed 1013; the reconnect re-authorizes.
    state.collab.revoke_link(&revoked_project, &revoked_link);
    Ok(Json(json!({ "ok": true })))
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
    Ok(Json(json!({
        "projectId": link.project_id,
        "projectName": name,
        "permission": link.permission,
    })))
}

async fn join_share(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(token): Path<String>,
) -> Result<Json<Value>, AppError> {
    let s = require_auth(&state, &headers).await?;
    forbid_guest(&s)?;
    let uid = s.user_id.clone();
    let link = state
        .db
        .call(move |c| join_tx(c, &token, &uid))
        .await?
        .ok_or_else(invalid_link)?;
    Ok(Json(json!({ "projectId": link.project_id, "permission": link.permission })))
}

fn invalid_share() -> AppError {
    AppError::json(StatusCode::NOT_FOUND, "Invalid share link")
}

async fn shared_project(State(state): State<AppState>, Path(token): Path<String>) -> Result<Json<Value>, AppError> {
    let link = valid_share_link(&state.db, &token).await?.ok_or_else(invalid_share)?;
    let pid = link.project_id.clone();
    let project = state.db.call(move |c| Ok(get_project(c, &pid)?)).await?;
    let project = project.ok_or_else(|| AppError::json(StatusCode::NOT_FOUND, "Project not found"))?;
    let st = state.clone();
    let mut v = tokio::task::spawn_blocking(move || project_with_files(&st, &project))
        .await
        .map_err(AppError::internal)??;
    if let Value::Object(m) = &mut v {
        m.insert("permission".into(), json!(link.permission));
    }
    Ok(Json(v))
}

async fn shared_files_all(State(state): State<AppState>, Path(token): Path<String>) -> Result<Json<Value>, AppError> {
    let link = valid_share_link(&state.db, &token).await?.ok_or_else(invalid_share)?;
    let st = state.clone();
    let v = all_files_body(&st, &link.project_id).await?;
    Ok(Json(v))
}

async fn shared_file(
    State(state): State<AppState>,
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
            if t.await.unwrap().is_some() {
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
        assert!(r.is_none());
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
}
