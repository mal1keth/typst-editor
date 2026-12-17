//! Request body cap for `/api/` (app.ts:34-42).

use axum::body::Body;
use axum::extract::Request;
use axum::http::{header, HeaderMap};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

use http_body_util::BodyExt;
use std::time::Duration;

use crate::error::AppError;

pub const MAX_REQUEST_BODY_BYTES: usize = 10 * 1024 * 1024;

/// Most bytes read and discarded from an oversized declared body (D-045).
pub const DRAIN_MAX_BYTES: u64 = 64 * 1024 * 1024;
/// Longest the whole drain may take (D-045).
pub const DRAIN_TIMEOUT: Duration = Duration::from_secs(10);

fn expects_continue(headers: &HeaderMap) -> bool {
    headers
        .get(header::EXPECT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("100-continue"))
}

/// Read and discard the body so closing the connection does not RST the 413 (D-045).
async fn drain_body(mut body: Body, declared: u64) {
    let limit = declared.min(DRAIN_MAX_BYTES);
    let _ = tokio::time::timeout(DRAIN_TIMEOUT, async {
        let mut read = 0u64;
        while read < limit {
            match body.frame().await {
                Some(Ok(frame)) => {
                    if let Some(data) = frame.data_ref() {
                        read += data.len() as u64;
                    }
                }
                _ => break,
            }
        }
    })
    .await;
}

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
        if !expects_continue(req.headers()) {
            drain_body(req.into_body(), declared.unwrap_or(0)).await;
        }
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
    async fn expect_continue_is_413_without_reading_body() {
        let panics = futures_util::stream::poll_fn(|_| -> std::task::Poll<Option<Result<axum::body::Bytes, std::io::Error>>> {
            panic!("body must not be polled")
        });
        let req = Request::builder()
            .method("PUT")
            .uri("/api/x")
            .header(header::CONTENT_LENGTH, (MAX_REQUEST_BODY_BYTES + 1).to_string())
            .header(header::EXPECT, "100-Continue")
            .body(Body::from_stream(panics))
            .unwrap();
        assert_eq!(app().oneshot(req).await.unwrap().status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn oversized_body_over_real_socket_gets_413_20_times() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app()).await.unwrap() });
        let total = 11 * 1024 * 1024;
        for i in 0..20 {
            let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
            let head = format!(
                "PUT /api/x HTTP/1.1\r\nHost: x\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n"
            );
            s.write_all(head.as_bytes()).await.unwrap();
            let chunk = vec![b'a'; 64 * 1024];
            let mut sent = 0;
            while sent < total {
                if s.write_all(&chunk).await.is_err() {
                    break;
                }
                sent += chunk.len();
            }
            let mut out = Vec::new();
            let _ = s.read_to_end(&mut out).await;
            let text = String::from_utf8_lossy(&out);
            assert!(text.starts_with("HTTP/1.1 413"), "iteration {i}: {text:?} (sent {sent})");
            assert!(text.contains("\"error\""), "iteration {i}: {text:?}");
        }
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
