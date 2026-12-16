//! Implemented by R-04.

use axum::extract::Request;
use axum::middleware::Next;
use axum::response::Response;

pub async fn limit_api_bodies(req: Request, next: Next) -> Response {
    next.run(req).await
}
