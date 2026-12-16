//! Request body cap for `/api/` (app.ts:34-42).

use axum::body::Body;
use axum::extract::Request;
use axum::http::header;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

use crate::error::AppError;

pub const MAX_REQUEST_BODY_BYTES: usize = 10 * 1024 * 1024;

pub async fn limit_api_bodies(req: Request, next: Next) -> Response {
    if !req.uri().path().starts_with("/api/") {
        return next.run(req).await;
    }
    let declared = req
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok());
    if declared.is_some_and(|n| n > MAX_REQUEST_BODY_BYTES as u64) {
        return AppError::body_too_large().into_response();
    }
    let (parts, body) = req.into_parts();
    let body = Body::new(http_body_util::Limited::new(body, MAX_REQUEST_BODY_BYTES));
    next.run(Request::from_parts(parts, body)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;
    use axum::middleware::from_fn;
    use axum::routing::post;
    use axum::Router;
    use tower::ServiceExt;

    fn app() -> Router {
        Router::new()
            .route("/api/x", post(|body: axum::body::Bytes| async move { body.len().to_string() }))
            .route("/other", post(|| async { "ok" }))
            .layer(from_fn(limit_api_bodies))
    }

    #[tokio::test]
    async fn declared_length_over_max_is_413() {
        let req = Request::builder()
            .method("POST")
            .uri("/api/x")
            .header(header::CONTENT_LENGTH, (MAX_REQUEST_BODY_BYTES + 1).to_string())
            .body(Body::empty())
            .unwrap();
        assert_eq!(app().oneshot(req).await.unwrap().status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn small_and_non_api_pass() {
        let req = Request::builder().method("POST").uri("/api/x").body(Body::from("abc")).unwrap();
        assert_eq!(app().oneshot(req).await.unwrap().status(), StatusCode::OK);
        let req = Request::builder()
            .method("POST")
            .uri("/other")
            .header(header::CONTENT_LENGTH, "99999999999")
            .body(Body::empty())
            .unwrap();
        assert_eq!(app().oneshot(req).await.unwrap().status(), StatusCode::OK);
    }
}
