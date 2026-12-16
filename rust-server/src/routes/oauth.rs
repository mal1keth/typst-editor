//! GitHub OAuth routes (apps/server/src/routes/auth.ts: /github, /connect-github, /github/callback)
//! with the Phase 0 fixes: the state cookie is checked and the connect cookie is a signed token.

use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use serde_json::{json, Value};

use crate::auth::jwt::{sign_connect, sign_session, verify_connect, SESSION_TTL_SECS};
use crate::auth::session::{forbid_guest, require_auth};
use crate::claim::claim_from_request;
use crate::error::AppError;
use crate::guests::session_cookie;
use crate::http::cookies::{delete_cookie, get_cookie, set_cookie, CookieOpts};
use crate::http::redirect_302;
use crate::routes::auth::{upsert_user, UpsertUser};
use crate::state::AppState;
use crate::templates::hand_over_templates_if_owner;
use crate::time::now_iso;

const OAUTH_STATE_COOKIE: &str = "oauth_state";
const CONNECT_COOKIE: &str = "connect_github";
const LEGACY_CONNECT_COOKIE: &str = "connect_github_user_id";
const OAUTH_COOKIE_MAX_AGE: i64 = 600;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/auth/github", get(github))
        .route("/api/auth/connect-github", get(connect_github))
        .route("/api/auth/github/callback", get(callback))
}

fn oauth_cookie(state: &AppState, name: &str, value: &str) -> HeaderValue {
    set_cookie(
        name,
        value,
        &CookieOpts {
            max_age: Some(OAUTH_COOKIE_MAX_AGE),
            http_only: true,
            secure: state.config.is_production,
            same_site_lax: true,
        },
    )
}

fn clear_cookies() -> Vec<HeaderValue> {
    vec![delete_cookie(OAUTH_STATE_COOKIE), delete_cookie(CONNECT_COOKIE), delete_cookie(LEGACY_CONNECT_COOKIE)]
}

/// application/x-www-form-urlencoded byte serialiser (URLSearchParams).
fn form_encode(s: &str) -> String {
    let mut out = String::new();
    for &b in s.as_bytes() {
        match b {
            b'*' | b'-' | b'.' | b'_' | b'0'..=b'9' | b'A'..=b'Z' | b'a'..=b'z' => out.push(b as char),
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn authorize_url(state: &AppState, oauth_state: &str) -> String {
    let c = &state.config;
    format!(
        "{}/login/oauth/authorize?client_id={}&redirect_uri={}&scope={}&state={}",
        c.github_oauth_url,
        form_encode(&c.github_client_id),
        form_encode(&format!("{}/api/auth/github/callback", c.base_url)),
        form_encode("repo user:email"),
        form_encode(oauth_state),
    )
}

fn with_cookies(mut res: Response, cookies: Vec<HeaderValue>) -> Response {
    for c in cookies {
        res.headers_mut().append(header::SET_COOKIE, c);
    }
    res
}

fn safe_equal(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

async fn github(State(state): State<AppState>) -> Response {
    let oauth_state = nanoid::nanoid!();
    let res = redirect_302(&authorize_url(&state, &oauth_state));
    with_cookies(
        res,
        vec![
            delete_cookie(CONNECT_COOKIE),
            delete_cookie(LEGACY_CONNECT_COOKIE),
            oauth_cookie(&state, OAUTH_STATE_COOKIE, &oauth_state),
        ],
    )
}

async fn connect_github(State(state): State<AppState>, headers: HeaderMap) -> Result<Response, AppError> {
    let s = require_auth(&state, &headers).await?;
    forbid_guest(&s)?;
    let oauth_state = nanoid::nanoid!();
    let token = sign_connect(&state.config.jwt_secret, &s.user_id, &oauth_state);
    let res = redirect_302(&authorize_url(&state, &oauth_state));
    Ok(with_cookies(
        res,
        vec![
            delete_cookie(LEGACY_CONNECT_COOKIE),
            oauth_cookie(&state, CONNECT_COOKIE, &token),
            oauth_cookie(&state, OAUTH_STATE_COOKIE, &oauth_state),
        ],
    ))
}

fn bad_request(msg: &str) -> AppError {
    let mut e = AppError::json(StatusCode::BAD_REQUEST, msg);
    for c in clear_cookies() {
        e = e.with_header(header::SET_COOKIE, c);
    }
    e
}

async fn callback(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<Vec<(String, String)>>,
) -> Result<Response, AppError> {
    let first = |name: &str| query.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone()).filter(|v| !v.is_empty());
    let (Some(code), Some(req_state)) = (first("code"), first("state")) else {
        return Err(bad_request("Missing code or state"));
    };

    match get_cookie(&headers, OAUTH_STATE_COOKIE) {
        Some(expected) if !expected.is_empty() && safe_equal(&req_state, &expected) => {}
        _ => return Err(bad_request("Invalid OAuth state")),
    }

    if get_cookie(&headers, LEGACY_CONNECT_COOKIE).is_some() {
        return Err(bad_request("Invalid connect request"));
    }
    let mut connect_user_id: Option<String> = None;
    if let Some(cookie) = get_cookie(&headers, CONNECT_COOKIE) {
        match verify_connect(&state.config.jwt_secret, &cookie) {
            Some((uid, st)) if safe_equal(&st, &req_state) => connect_user_id = Some(uid),
            _ => return Err(bad_request("Invalid connect request")),
        }
    }

    // State is single use: every response from here on clears the cookies.
    let res = match callback_inner(&state, &headers, code, connect_user_id).await {
        Ok(res) => res,
        Err(e) => e.into_response(),
    };
    Ok(with_cookies_first(res, clear_cookies()))
}

/// Sets the clearing cookies ahead of any cookies the response already carries.
fn with_cookies_first(mut res: Response, clear: Vec<HeaderValue>) -> Response {
    let existing: Vec<HeaderValue> = res.headers().get_all(header::SET_COOKIE).iter().cloned().collect();
    res.headers_mut().remove(header::SET_COOKIE);
    for c in clear.into_iter().chain(existing) {
        res.headers_mut().append(header::SET_COOKIE, c);
    }
    res
}

async fn callback_inner(
    state: &AppState,
    headers: &HeaderMap,
    code: String,
    connect_user_id: Option<String>,
) -> Result<Response, AppError> {
    let cfg = &state.config;
    let mut cookies: Vec<HeaderValue> = Vec::new();

    let token_res = state
        .http
        .post(format!("{}/login/oauth/access_token", cfg.github_oauth_url))
        .header(header::ACCEPT, "application/json")
        .json(&json!({
            "client_id": cfg.github_client_id,
            "client_secret": cfg.github_client_secret,
            "code": code,
        }))
        .send()
        .await
        .map_err(AppError::internal)?;
    let token_data: Value = token_res.json().await.map_err(AppError::internal)?;
    let access_token = match token_data.get("access_token").and_then(Value::as_str) {
        Some(t) if !t.is_empty() => t.to_owned(),
        _ => {
            return Err(AppError::json(StatusCode::BAD_REQUEST, "Failed to get access token"));
        }
    };

    let user_res = state
        .http
        .get(format!("{}/user", cfg.github_api_url))
        .header(header::AUTHORIZATION, format!("Bearer {access_token}"))
        .send()
        .await
        .map_err(AppError::internal)?;
    let gh: Value = user_res.json().await.map_err(AppError::internal)?;
    let gh_id = gh.get("id").and_then(Value::as_i64).ok_or_else(|| AppError::internal("GitHub user has no id"))?;
    let login = gh.get("login").and_then(Value::as_str).unwrap_or_default().to_owned();
    let name = gh.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()).map(str::to_owned);
    let avatar = gh.get("avatar_url").and_then(Value::as_str).map(str::to_owned);
    let email = gh.get("email").and_then(Value::as_str).map(str::to_owned);

    let (user_id, location) = if let Some(uid) = connect_user_id {
        let pid = gh_id.to_string();
        let existing: Option<String> = state
            .db
            .call(move |c| {
                let mut st = c.prepare(
                    "SELECT id FROM users WHERE auth_provider = 'github' AND auth_provider_id = ?1 LIMIT 1",
                )?;
                let mut rows = st.query([pid])?;
                Ok(match rows.next()? {
                    Some(r) => Some(r.get(0)?),
                    None => None,
                })
            })
            .await?;
        if existing.is_some_and(|e| e != uid) {
            return Ok(with_cookies(redirect_302("/?error=github_already_linked"), cookies));
        }
        let (u, l, t, a) = (uid.clone(), login.clone(), access_token.clone(), avatar.clone());
        state
            .db
            .call(move |c| {
                c.execute(
                    "UPDATE users SET github_id = ?1, github_login = ?2, github_access_token = ?3, \
                     avatar_url = ?4, updated_at = ?5 WHERE id = ?6",
                    rusqlite::params![gh_id, l, t, a, now_iso(), u],
                )?;
                Ok(())
            })
            .await?;
        (uid, "/?github_connected=true")
    } else {
        let uid = upsert_user(
            &state.db,
            UpsertUser {
                auth_provider: "github".into(),
                auth_provider_id: gh_id.to_string(),
                email,
                github_id: Some(gh_id),
                github_login: Some(login.clone()),
                display_name: name.unwrap_or_else(|| login.clone()),
                avatar_url: avatar,
                github_access_token: Some(access_token),
            },
        )
        .await?;
        (uid, "/")
    };

    hand_over_templates_if_owner(state, &user_id, &login).await;
    let claimed = claim_from_request(state, headers, &user_id).await;
    let jwt = sign_session(&cfg.jwt_secret, &user_id, Some(&login), SESSION_TTL_SECS);
    if jwt.is_empty() {
        return Err(AppError::internal("failed to sign session token"));
    }
    cookies.push(session_cookie(cfg, &jwt, false));
    cookies.extend(claimed.set_cookie);
    Ok(with_cookies(redirect_302(location), cookies))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    #[tokio::test]
    async fn token_exchange_failure_is_500_and_clears_cookies() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().to_string_lossy().into_owned();
        let config = Config::from_lookup(move |k| match k {
            "DATA_DIR" => Some(data.clone()),
            "GITHUB_OAUTH_URL" => Some("http://127.0.0.1:9".to_string()),
            _ => None,
        })
        .unwrap();
        let state = AppState::new(config).unwrap();
        let app = router().with_state(state);
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/api/auth/github/callback?code=c&state=abc")
                    .header(header::COOKIE, "oauth_state=abc")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        let cookies: Vec<String> = res
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .map(|v| v.to_str().unwrap().to_owned())
            .collect();
        assert!(cookies.iter().any(|c| c.starts_with("oauth_state=;")), "{cookies:?}");
        assert!(cookies.iter().any(|c| c.starts_with("connect_github=;")), "{cookies:?}");
    }
}
