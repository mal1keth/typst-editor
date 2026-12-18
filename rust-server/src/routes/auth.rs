//! Local-account auth routes (apps/server/src/routes/auth.ts: register, login, set-password,
//! logout, dev-login, me). OAuth lives in routes/oauth.rs, POST /api/auth/guest in routes/guest.rs.

use std::net::SocketAddr;

use axum::extract::{ConnectInfo, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};

use crate::auth::jwt::{sign_session, token_id, verify_session};
use crate::auth::password::{hash_password, validate_password_strength, verify_password};
use crate::auth::session::{forbid_guest, require_auth};
use crate::claim::claim_from_request;
use crate::config::Config;
use crate::db::Db;
use crate::error::AppError;
use crate::guests::{session_cookie, slide_guest_session};
use crate::http::cookies::{delete_cookie, get_cookie};
use crate::http::json::{field, js_to_lower, js_trim, opt_str, parse_js_json, truthy, RawBody};
use crate::http::redirect_302;
use crate::security::rate_limit::{login_limit, register_limit, set_password_limit};
use crate::security::same_origin::check_same_origin;
use crate::state::AppState;
use crate::time::now_iso;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/auth/register", post(register))
        .route("/api/auth/login", post(login))
        .route("/api/auth/set-password", post(set_password))
        .route("/api/auth/logout", post(logout))
        .route("/api/auth/dev-login", get(dev_login))
        .route("/api/auth/me", get(me))
}

pub(crate) struct UpsertUser {
    pub auth_provider: String,
    pub auth_provider_id: String,
    pub email: Option<String>,
    pub github_id: Option<i64>,
    pub github_login: Option<String>,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub github_access_token: Option<String>,
}

/// routes/auth.ts upsertUser: update the row for (provider, provider id) or insert a new one.
/// An update writes every field but github_id (a `None` becomes NULL, as Node's `null`).
pub(crate) async fn upsert_user(db: &Db, u: UpsertUser) -> Result<String, AppError> {
    db.call(move |c| {
        let existing: Option<String> = {
            let mut st = c.prepare("SELECT id FROM users WHERE auth_provider = ?1 AND auth_provider_id = ?2")?;
            let mut rows = st.query(rusqlite::params![u.auth_provider, u.auth_provider_id])?;
            match rows.next()? {
                Some(r) => Some(r.get(0)?),
                None => None,
            }
        };
        if let Some(id) = existing {
            c.execute(
                "UPDATE users SET display_name = ?1, avatar_url = ?2, email = ?3, github_login = ?4, \
                 github_access_token = ?5, updated_at = ?6 WHERE id = ?7",
                rusqlite::params![u.display_name, u.avatar_url, u.email, u.github_login, u.github_access_token, now_iso(), id],
            )?;
            return Ok(id);
        }
        let id = nanoid::nanoid!();
        c.execute(
            "INSERT INTO users (id, auth_provider, auth_provider_id, email, github_id, github_login, \
             display_name, avatar_url, github_access_token) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            rusqlite::params![
                id,
                u.auth_provider,
                u.auth_provider_id,
                u.email,
                u.github_id,
                u.github_login,
                u.display_name,
                u.avatar_url,
                u.github_access_token
            ],
        )?;
        Ok(id)
    })
    .await
}

/// The body of GET /me (also returned by POST /guest), or None if the user is gone.
pub(crate) async fn me_body(db: &Db, user_id: &str, is_guest: bool) -> Result<Option<Value>, AppError> {
    let id = user_id.to_owned();
    db.call(move |c| {
        let mut st = c.prepare(
            "SELECT id, auth_provider, email, github_login, github_id, display_name, avatar_url, \
             password_hash, created_at FROM users WHERE id = ?1",
        )?;
        let mut rows = st.query([id])?;
        let Some(r) = rows.next()? else { return Ok(None) };
        let password_hash: Option<String> = r.get(7)?;
        let github_login: Option<String> = r.get(3)?;
        Ok(Some(json!({
            "id": r.get::<_, String>(0)?,
            "authProvider": r.get::<_, String>(1)?,
            "email": r.get::<_, Option<String>>(2)?,
            "githubLogin": github_login,
            "githubId": r.get::<_, Option<i64>>(4)?,
            "displayName": r.get::<_, String>(5)?,
            "avatarUrl": r.get::<_, Option<String>>(6)?,
            "createdAt": r.get::<_, Option<String>>(8)?,
            "hasPassword": password_hash.as_deref().is_some_and(|h| !h.is_empty()),
            "hasGithub": github_login.as_deref().is_some_and(|l| !l.is_empty()),
            "isGuest": is_guest,
        })))
    })
    .await
}

/// `/^[^\s@]+@[^\s@]+\.[^\s@]+$/` with JS `\s` (the trim set).
fn valid_email(email: &str) -> bool {
    use crate::http::json::is_js_space;
    let bad = |c: char| is_js_space(c) || c == '@';
    let Some((local, domain)) = email.split_once('@') else { return false };
    if local.is_empty() || local.chars().any(bad) || domain.is_empty() || domain.chars().any(bad) {
        return false;
    }
    // domain must contain a '.' with a non-empty part before and after (the last '.' works).
    match domain.rfind('.') {
        Some(i) => i > 0 && i + 1 < domain.len(),
        None => false,
    }
}

fn session_jwt(config: &Config, user_id: &str, github_login: Option<&str>) -> Result<String, AppError> {
    let jwt = sign_session(&config.jwt_secret, user_id, github_login, crate::auth::jwt::SESSION_TTL_SECS);
    if jwt.is_empty() {
        return Err(AppError::internal("failed to sign session token"));
    }
    Ok(jwt)
}

fn reply(status: StatusCode, body: Value, cookies: Vec<HeaderValue>) -> Response {
    let mut res = (status, Json(body)).into_response();
    for c in cookies {
        res.headers_mut().append(header::SET_COOKIE, c);
    }
    res
}

async fn register(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    RawBody(raw): RawBody,
) -> Result<Response, AppError> {
    check_same_origin(&headers, &state.config.cors_origin)?;
    register_limit(&state, &headers, Some(peer))?;
    let body = parse_js_json(&raw).map_err(|_| AppError::json(StatusCode::BAD_REQUEST, "Malformed JSON body"))?;

    let email_raw = opt_str(&body, "email")?;
    let pw_val = field(&body, "password")?;
    let name_raw = opt_str(&body, "displayName")?;
    let email_ok = email_raw.is_some_and(|e| !js_trim(e).is_empty());
    let name_ok = name_raw.is_some_and(|n| !js_trim(n).is_empty());
    if !email_ok || !truthy(pw_val) || !name_ok {
        return Err(AppError::json(
            StatusCode::BAD_REQUEST,
            "Email, password, and display name are required",
        ));
    }
    let email = js_to_lower(js_trim(email_raw.unwrap_or_default()));
    let display_name = js_trim(name_raw.unwrap_or_default()).to_owned();
    if !valid_email(&email) {
        return Err(AppError::json(StatusCode::BAD_REQUEST, "Invalid email format"));
    }
    let Some(Value::String(password)) = pw_val else {
        return Err(AppError::internal("TypeError: password is not a string"));
    };
    if let Some(msg) = validate_password_strength(password) {
        return Err(AppError::json(StatusCode::BAD_REQUEST, msg));
    }

    let e = email.clone();
    let exists = state
        .db
        .call(move |c| {
            Ok(c.query_row(
                "SELECT 1 FROM users WHERE auth_provider = 'email' AND email = ?1 LIMIT 1",
                [e],
                |_| Ok(()),
            )
            .is_ok())
        })
        .await?;
    if exists {
        return Err(AppError::json(StatusCode::CONFLICT, "An account with this email already exists"));
    }

    let hash = hash_password(password).await?;
    let user_id = nanoid::nanoid!();
    let (i, e, n) = (user_id.clone(), email.clone(), display_name);
    state
        .db
        .call(move |c| {
            c.execute(
                "INSERT INTO users (id, auth_provider, auth_provider_id, email, display_name, password_hash) \
                 VALUES (?1, 'email', ?2, ?2, ?3, ?4)",
                rusqlite::params![i, e, n, hash],
            )?;
            Ok(())
        })
        .await?;

    let claimed = claim_from_request(&state, &headers, &user_id).await;
    let jwt = session_jwt(&state.config, &user_id, None)?;
    let mut cookies = vec![session_cookie(&state.config, &jwt, false)];
    cookies.extend(claimed.set_cookie);
    Ok(reply(StatusCode::CREATED, json!({ "ok": true, "userId": user_id }), cookies))
}

async fn login(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    RawBody(raw): RawBody,
) -> Result<Response, AppError> {
    check_same_origin(&headers, &state.config.cors_origin)?;
    let parsed = parse_js_json(&raw);
    let limiter_email = match &parsed {
        Ok(Value::Object(m)) => m.get("email").and_then(Value::as_str),
        _ => None,
    };
    login_limit(&state, &headers, Some(peer), limiter_email)?;
    let body = parsed.map_err(|_| AppError::json(StatusCode::BAD_REQUEST, "Malformed JSON body"))?;

    let email_raw = opt_str(&body, "email")?;
    let pw_val = field(&body, "password")?;
    let Some(email_raw) = email_raw.filter(|e| !js_trim(e).is_empty()) else {
        return Err(AppError::json(StatusCode::BAD_REQUEST, "Email and password are required"));
    };
    if !truthy(pw_val) {
        return Err(AppError::json(StatusCode::BAD_REQUEST, "Email and password are required"));
    }
    let email = js_to_lower(js_trim(email_raw));

    let user: Option<(String, Option<String>, Option<String>)> = state
        .db
        .call(move |c| {
            let mut st = c.prepare("SELECT id, password_hash, github_login FROM users WHERE email = ?1 LIMIT 1")?;
            let mut rows = st.query([email])?;
            Ok(match rows.next()? {
                Some(r) => Some((r.get(0)?, r.get(1)?, r.get(2)?)),
                None => None,
            })
        })
        .await?;
    let invalid = || AppError::json(StatusCode::UNAUTHORIZED, "Invalid email or password");
    let Some((user_id, Some(hash), github_login)) = user.filter(|u| u.1.as_deref().is_some_and(|h| !h.is_empty()))
    else {
        return Err(invalid());
    };
    let Some(Value::String(password)) = pw_val else {
        return Err(AppError::internal("TypeError: password is not a string"));
    };
    if !verify_password(password, &hash).await {
        return Err(invalid());
    }

    let claimed = claim_from_request(&state, &headers, &user_id).await;
    let login = github_login.filter(|l| !l.is_empty());
    let jwt = session_jwt(&state.config, &user_id, login.as_deref())?;
    let mut cookies = vec![session_cookie(&state.config, &jwt, false)];
    cookies.extend(claimed.set_cookie);
    Ok(reply(StatusCode::OK, json!({ "ok": true }), cookies))
}

async fn set_password(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    RawBody(raw): RawBody,
) -> Result<Json<Value>, AppError> {
    set_password_limit(&state, &headers, Some(peer))?;
    let s = require_auth(&state, &headers).await?;
    forbid_guest(&s)?;
    let body = parse_js_json(&raw).map_err(|_| AppError::json(StatusCode::BAD_REQUEST, "Malformed JSON body"))?;

    let current = field(&body, "currentPassword")?;
    let new_pw = field(&body, "password")?;

    let uid = s.user_id.clone();
    let hash: Option<Option<String>> = state
        .db
        .call(move |c| {
            let mut st = c.prepare("SELECT password_hash FROM users WHERE id = ?1")?;
            let mut rows = st.query([uid])?;
            Ok(match rows.next()? {
                Some(r) => Some(r.get::<_, Option<String>>(0)?),
                None => None,
            })
        })
        .await?;
    let Some(hash) = hash else {
        return Err(AppError::json(StatusCode::NOT_FOUND, "User not found"));
    };
    if let Some(hash) = hash.filter(|h| !h.is_empty()) {
        if !truthy(current) {
            return Err(AppError::json(StatusCode::BAD_REQUEST, "Current password required"));
        }
        let Some(Value::String(cur)) = current else {
            return Err(AppError::internal("TypeError: currentPassword is not a string"));
        };
        if !verify_password(cur, &hash).await {
            return Err(AppError::json(StatusCode::UNAUTHORIZED, "Current password is incorrect"));
        }
    }

    let Some(Value::String(password)) = new_pw else {
        return Err(AppError::internal("TypeError: password is not a string"));
    };
    if let Some(msg) = validate_password_strength(password) {
        return Err(AppError::json(StatusCode::BAD_REQUEST, msg));
    }
    let new_hash = hash_password(password).await?;
    let uid = s.user_id;
    state
        .db
        .call(move |c| {
            c.execute(
                "UPDATE users SET password_hash = ?1, updated_at = ?2 WHERE id = ?3",
                rusqlite::params![new_hash, now_iso(), uid],
            )?;
            Ok(())
        })
        .await?;
    Ok(Json(json!({ "ok": true })))
}

async fn logout(State(state): State<AppState>, headers: HeaderMap) -> Result<Response, AppError> {
    check_same_origin(&headers, &state.config.cors_origin)?;
    // D-405: close the sockets this sign-in opened (other devices hold other tokens).
    if let Some(token) = get_cookie(&headers, "token").filter(|t| !t.is_empty()) {
        if verify_session(&state.config.jwt_secret, &token).is_some() {
            state.collab.revoke_session(&token_id(&token));
        }
    }
    Ok(reply(
        StatusCode::OK,
        json!({ "ok": true }),
        vec![delete_cookie("token"), delete_cookie("claimed")],
    ))
}

async fn dev_login(State(state): State<AppState>) -> Result<Response, AppError> {
    if state.config.is_production {
        return Err(AppError::json(StatusCode::NOT_FOUND, "Not available"));
    }
    let user_id = upsert_user(
        &state.db,
        UpsertUser {
            auth_provider: "dev".into(),
            auth_provider_id: "1".into(),
            email: None,
            github_id: Some(1),
            github_login: Some("dev-user".into()),
            display_name: "Dev User".into(),
            avatar_url: None,
            github_access_token: None,
        },
    )
    .await?;
    let jwt = session_jwt(&state.config, &user_id, Some("dev-user"))?;
    let mut res = redirect_302("/");
    res.headers_mut().append(header::SET_COOKIE, session_cookie(&state.config, &jwt, false));
    Ok(res)
}

async fn me(State(state): State<AppState>, headers: HeaderMap) -> Result<Response, AppError> {
    let s = require_auth(&state, &headers).await?;
    let Some(body) = me_body(&state.db, &s.user_id, s.is_guest).await? else {
        return Err(AppError::json(StatusCode::NOT_FOUND, "User not found"));
    };
    let cookies = slide_guest_session(&state.config, &s).into_iter().collect();
    Ok(reply(StatusCode::OK, body, cookies))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::jwt::SESSION_TTL_SECS;
    use std::sync::Arc;
    use std::time::Instant;
    use tokio::sync::mpsc;
    use tokio_util::sync::CancellationToken;
    use tower::ServiceExt;

    fn test_state(dir: &std::path::Path) -> AppState {
        let data = dir.to_string_lossy().into_owned();
        AppState::new(Config::from_lookup(move |k| (k == "DATA_DIR").then(|| data.clone())).unwrap()).unwrap()
    }

    /// D-405: logout closes the sockets of the sign-in whose cookie it carries, and only those.
    #[tokio::test]
    async fn logout_cancels_only_the_cookie_sessions_sockets() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        let secret = state.config.jwt_secret.clone();
        let mine = sign_session(&secret, "u1", None, SESSION_TTL_SECS);
        let other = sign_session(&secret, "u1", None, SESSION_TTL_SECS + 5);
        let join = |id: u64, tok: &str| {
            let (out, _rx) = mpsc::unbounded_channel();
            let c = CancellationToken::new();
            let exp = verify_session(&secret, tok).and_then(|c| c.exp);
            state.collab.presence().join(
                "p1",
                id,
                None,
                out,
                Arc::default(),
                None,
                c.clone(),
                Some((token_id(tok), exp.unwrap())),
                Instant::now(),
            );
            c
        };
        let (a, b) = (join(1, &mine), join(2, &other));
        let req = axum::http::Request::builder()
            .method("POST")
            .uri("/api/auth/logout")
            .header("cookie", format!("token={mine}"))
            .body(axum::body::Body::empty())
            .unwrap();
        let res = router().with_state(state.clone()).oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(a.is_cancelled());
        assert!(!b.is_cancelled());
    }
}
