//! Implemented by R-09.

use axum::http::{HeaderMap, HeaderValue};

use crate::state::AppState;

pub struct Claimed {
    pub moved: usize,
    pub set_cookie: Option<HeaderValue>,
}

pub async fn claim_from_request(_state: &AppState, _headers: &HeaderMap, _user_id: &str) -> Claimed {
    Claimed { moved: 0, set_cookie: None }
}
