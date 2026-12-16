//! Implemented by R-17.

use axum::Router;

use crate::http;
use crate::state::AppState;

pub fn apply(router: Router<AppState>, _state: &AppState) -> Router<AppState> {
    router.fallback(http::fallback_404)
}
