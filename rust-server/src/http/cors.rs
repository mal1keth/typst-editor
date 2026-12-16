//! Implemented by R-17.

use axum::extract::{Request, State};
use axum::middleware::Next;
use axum::response::Response;

use crate::state::AppState;

pub async fn cors(State(_state): State<AppState>, req: Request, next: Next) -> Response {
    next.run(req).await
}
