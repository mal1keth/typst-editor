//! The error type every handler returns (D-018).

use axum::http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    /// A deliberate error response: status, JSON body and extra headers.
    #[error("{status}: {body}")]
    Json { status: StatusCode, body: Value, headers: HeaderMap },
    /// An unexpected failure: logged, answered with a plain-text 500.
    #[error("{0}")]
    Internal(String),
}

impl AppError {
    pub fn json(status: StatusCode, msg: impl std::fmt::Display) -> AppError {
        AppError::json_body(status, json!({ "error": msg.to_string() }))
    }

    pub fn json_body(status: StatusCode, body: Value) -> AppError {
        AppError::Json { status, body, headers: HeaderMap::new() }
    }

    pub fn json_code(status: StatusCode, msg: impl std::fmt::Display, code: &str) -> AppError {
        AppError::json_body(status, json!({ "error": msg.to_string(), "code": code }))
    }

    pub fn invalid_path() -> AppError {
        AppError::json(StatusCode::BAD_REQUEST, "Invalid path")
    }

    pub fn project_not_found() -> AppError {
        AppError::json(StatusCode::NOT_FOUND, "Project not found")
    }

    pub fn body_too_large() -> AppError {
        AppError::json(StatusCode::PAYLOAD_TOO_LARGE, "Request body too large")
    }

    pub fn internal(err: impl std::fmt::Display) -> AppError {
        AppError::Internal(err.to_string())
    }

    /// Add a response header (Retry-After, Set-Cookie, ...); repeated names are appended.
    /// No effect on `Internal`.
    pub fn with_header(mut self, name: HeaderName, value: HeaderValue) -> AppError {
        if let AppError::Json { headers, .. } = &mut self {
            headers.append(name, value);
        }
        self
    }
}

impl From<rusqlite::Error> for AppError {
    fn from(e: rusqlite::Error) -> Self {
        AppError::Internal(e.to_string())
    }
}

impl From<std::io::Error> for AppError {
    fn from(e: std::io::Error) -> Self {
        AppError::Internal(e.to_string())
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        match self {
            AppError::Json { status, body, headers } => {
                let mut res = (status, axum::Json(body)).into_response();
                for (name, value) in headers.iter() {
                    res.headers_mut().append(name.clone(), value.clone());
                }
                res
            }
            AppError::Internal(msg) => {
                tracing::error!("{msg}");
                let mut res = (StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error").into_response();
                res.headers_mut().insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("text/plain; charset=UTF-8"),
                );
                res
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::BodyExt;

    async fn parts(e: AppError) -> (StatusCode, HeaderMap, String) {
        let res = e.into_response();
        let (p, body) = res.into_parts();
        let bytes = body.collect().await.map(|b| b.to_bytes()).unwrap_or_default();
        (p.status, p.headers, String::from_utf8_lossy(&bytes).into_owned())
    }

    #[tokio::test]
    async fn json_errors() {
        let (s, h, b) = parts(AppError::json(StatusCode::NOT_FOUND, "Project not found")).await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        assert_eq!(h[header::CONTENT_TYPE], "application/json");
        assert_eq!(b, r#"{"error":"Project not found"}"#);
        let (_, _, b) = parts(AppError::json_code(StatusCode::FORBIDDEN, "No", "guest_limit")).await;
        assert_eq!(b, r#"{"error":"No","code":"guest_limit"}"#);
        let (s, _, b) = parts(AppError::invalid_path()).await;
        assert_eq!((s, b.as_str()), (StatusCode::BAD_REQUEST, r#"{"error":"Invalid path"}"#));
        let (s, _, b) = parts(AppError::body_too_large()).await;
        assert_eq!((s, b.as_str()), (StatusCode::PAYLOAD_TOO_LARGE, r#"{"error":"Request body too large"}"#));
    }

    #[tokio::test]
    async fn internal_is_plain_500() {
        let (s, h, b) = parts(AppError::internal("secret sql text")).await;
        assert_eq!(s, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(h[header::CONTENT_TYPE], "text/plain; charset=UTF-8");
        assert_eq!(b, "Internal Server Error");
    }

    #[tokio::test]
    async fn headers_are_kept() {
        let e = AppError::json(StatusCode::TOO_MANY_REQUESTS, "Slow down")
            .with_header(header::RETRY_AFTER, HeaderValue::from_static("3"))
            .with_header(header::SET_COOKIE, HeaderValue::from_static("a=1"))
            .with_header(header::SET_COOKIE, HeaderValue::from_static("b=2"));
        let (_, h, _) = parts(e).await;
        assert_eq!(h[header::RETRY_AFTER], "3");
        assert_eq!(h.get_all(header::SET_COOKIE).iter().count(), 2);
    }
}
