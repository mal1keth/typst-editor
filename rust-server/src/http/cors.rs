//! CORS exactly as hono cors({ origin: CORS_ORIGIN, credentials: true }).

use axum::extract::{Request, State};
use axum::http::{header, HeaderName, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::Response;

use crate::state::AppState;

fn apply_common(res: &mut Response, allowed: &str, origin: Option<&HeaderValue>) {
    if allowed == "*" || origin.map(|o| o.as_bytes()) == Some(allowed.as_bytes()) {
        if let Ok(v) = HeaderValue::from_str(allowed) {
            res.headers_mut().insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, v);
        }
    }
    res.headers_mut()
        .insert(header::ACCESS_CONTROL_ALLOW_CREDENTIALS, HeaderValue::from_static("true"));
}

pub async fn cors(State(state): State<AppState>, req: Request, next: Next) -> Response {
    let allowed = state.config.cors_origin.clone();
    let wildcard = allowed == "*";
    let origin = req.headers().get(header::ORIGIN).cloned();
    if req.method() == Method::OPTIONS {
        let req_headers = req
            .headers()
            .get(header::ACCESS_CONTROL_REQUEST_HEADERS)
            .and_then(|v| v.to_str().ok())
            .filter(|v| !v.is_empty())
            .map(str::to_string);
        let mut res = Response::new(axum::body::Body::empty());
        *res.status_mut() = StatusCode::NO_CONTENT;
        apply_common(&mut res, &allowed, origin.as_ref());
        let h = res.headers_mut();
        if !wildcard {
            h.append(header::VARY, HeaderValue::from_static("Origin"));
        }
        h.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET,HEAD,PUT,POST,DELETE,PATCH"),
        );
        if let Some(rh) = req_headers {
            let joined = rh
                .split(',')
                .map(|p| p.trim())
                .collect::<Vec<_>>()
                .join(",");
            if let Ok(v) = HeaderValue::from_str(&joined) {
                h.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, v);
            }
            h.append(header::VARY, HeaderValue::from_static("Access-Control-Request-Headers"));
        }
        return res;
    }
    let mut res = next.run(req).await;
    apply_common(&mut res, &allowed, origin.as_ref());
    if !wildcard {
        res.headers_mut().append(HeaderName::from_static("vary"), HeaderValue::from_static("Origin"));
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::middleware::from_fn_with_state;
    use axum::routing::get;
    use axum::Router;
    use tower::ServiceExt;

    fn app(cors_origin: Option<&'static str>) -> (Router, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().to_string_lossy().into_owned();
        let config = crate::config::Config::from_lookup(move |k| match k {
            "DATA_DIR" => Some(data.clone()),
            "CORS_ORIGIN" => cors_origin.map(str::to_string),
            _ => None,
        })
        .unwrap();
        let state = AppState::new(config).unwrap();
        let r = Router::new()
            .route("/x", get(|| async { "ok" }))
            .layer(from_fn_with_state(state.clone(), cors))
            .with_state(state);
        (r, dir)
    }

    async fn send(method: &str, origin: Option<&str>, acrh: Option<&str>) -> Response {
        send_with(None, method, origin, acrh).await
    }

    async fn send_with(
        cors_origin: Option<&'static str>,
        method: &str,
        origin: Option<&str>,
        acrh: Option<&str>,
    ) -> Response {
        let (r, _d) = app(cors_origin);
        let mut b = axum::http::Request::builder().method(method).uri("/x");
        if let Some(o) = origin {
            b = b.header("origin", o);
        }
        if let Some(a) = acrh {
            b = b.header("access-control-request-headers", a);
        }
        r.oneshot(b.body(Body::empty()).unwrap()).await.unwrap()
    }

    fn vary(res: &Response) -> Vec<String> {
        res.headers().get_all("vary").iter().map(|v| v.to_str().unwrap().to_string()).collect()
    }

    #[tokio::test]
    async fn get_matching_other_none() {
        let res = send("GET", Some("http://localhost:5173"), None).await;
        assert_eq!(res.headers()["access-control-allow-origin"], "http://localhost:5173");
        assert_eq!(res.headers()["access-control-allow-credentials"], "true");
        assert_eq!(vary(&res), vec!["Origin"]);
        let res = send("GET", Some("http://evil.example"), None).await;
        assert!(res.headers().get("access-control-allow-origin").is_none());
        assert_eq!(res.headers()["access-control-allow-credentials"], "true");
        let res = send("GET", None, None).await;
        assert!(res.headers().get("access-control-allow-origin").is_none());
        assert_eq!(res.headers()["access-control-allow-credentials"], "true");
    }

    #[tokio::test]
    async fn options_preflight() {
        let res = send("OPTIONS", Some("http://localhost:5173"), Some("content-type , x-a")).await;
        assert_eq!(res.status(), StatusCode::NO_CONTENT);
        assert_eq!(res.headers()["access-control-allow-origin"], "http://localhost:5173");
        assert_eq!(res.headers()["access-control-allow-credentials"], "true");
        assert_eq!(res.headers()["access-control-allow-methods"], "GET,HEAD,PUT,POST,DELETE,PATCH");
        assert_eq!(res.headers()["access-control-allow-headers"], "content-type,x-a");
        assert_eq!(vary(&res), vec!["Origin", "Access-Control-Request-Headers"]);
        let res = send("OPTIONS", Some("http://evil.example"), None).await;
        assert_eq!(res.status(), StatusCode::NO_CONTENT);
        assert!(res.headers().get("access-control-allow-origin").is_none());
        assert!(res.headers().get("access-control-allow-headers").is_none());
        assert_eq!(vary(&res), vec!["Origin"]);
        let res = send("OPTIONS", None, None).await;
        assert_eq!(res.status(), StatusCode::NO_CONTENT);
    }

    #[tokio::test]
    async fn empty_request_headers_are_absent() {
        let res = send("OPTIONS", Some("http://localhost:5173"), Some("")).await;
        assert!(res.headers().get("access-control-allow-headers").is_none());
        assert_eq!(vary(&res), vec!["Origin"]);
    }

    #[tokio::test]
    async fn wildcard_origin() {
        for (m, o) in [("GET", Some("http://any.example")), ("GET", None), ("OPTIONS", None)] {
            let res = send_with(Some("*"), m, o, None).await;
            assert_eq!(res.headers()["access-control-allow-origin"], "*", "{m}");
            assert!(vary(&res).is_empty(), "{m}");
        }
        let res = send_with(Some("*"), "OPTIONS", Some("http://a.example"), Some("x-a")).await;
        assert_eq!(vary(&res), vec!["Access-Control-Request-Headers"]);
    }
}
