//! POST /api/auth/guest (apps/server/src/routes/auth.ts:516-532).

use std::net::SocketAddr;

use axum::extract::{ConnectInfo, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};

use crate::auth::session::find_session_user;
use crate::error::AppError;
use crate::guests::{create_guest_user, issue_guest_session, slide_guest_session};
use crate::routes::auth::me_body;
use crate::security::rate_limit::guest_create_limit;
use crate::security::same_origin::check_same_origin;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new().route("/api/auth/guest", post(start_guest))
}

/// Start a guest session ("Start with a blank document"). A caller who is already signed in
/// (guest or not) keeps their session.
async fn start_guest(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    check_same_origin(&headers, &state.config.cors_origin)?;
    if let Some(s) = find_session_user(&state, &headers).await? {
        if let Some(body) = me_body(&state.db, &s.user_id, s.is_guest).await? {
            let mut res = (StatusCode::OK, Json(body)).into_response();
            if let Some(c) = slide_guest_session(&state.config, &s) {
                res.headers_mut().append(header::SET_COOKIE, c);
            }
            return Ok(res);
        }
    }

    guest_create_limit(&state, &headers, Some(peer))?;

    let guest_id = create_guest_user(&state.db).await?;
    let cookie = issue_guest_session(&state.config, &guest_id);
    let body = me_body(&state.db, &guest_id, true).await?.unwrap_or(serde_json::Value::Null);
    let mut res = (StatusCode::CREATED, Json(body)).into_response();
    res.headers_mut().append(header::SET_COOKIE, cookie);
    Ok(res)
}
