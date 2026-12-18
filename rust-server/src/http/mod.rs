//! HTTP-level helpers shared by every route.

pub mod cookies;
pub mod cors;
pub mod json;
pub mod logging;

use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};

/// Unknown route or wrong method: Hono's `404 Not Found` text response.
pub async fn fallback_404() -> Response {
    (
        StatusCode::NOT_FOUND,
        [(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=UTF-8"))],
        "404 Not Found",
    )
        .into_response()
}

/// A 302 redirect (axum's own helpers answer 307).
pub fn redirect_302(location: &str) -> Response {
    let value = HeaderValue::try_from(location).unwrap_or_else(|_| HeaderValue::from_static("/"));
    (StatusCode::FOUND, [(header::LOCATION, value)]).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::BodyExt;

    #[tokio::test]
    async fn fallback_404_body_and_content_type() {
        let res = fallback_404().await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        assert_eq!(res.headers()[header::CONTENT_TYPE], "text/plain; charset=UTF-8");
        let body = res.into_body().collect().await.map(|b| b.to_bytes()).unwrap_or_default();
        assert_eq!(&body[..], b"404 Not Found");
    }

    #[test]
    fn redirect_is_302() {
        let res = redirect_302("/projects/1?x=y");
        assert_eq!(res.status(), StatusCode::FOUND);
        assert_eq!(res.headers()[header::LOCATION], "/projects/1?x=y");
    }
}
