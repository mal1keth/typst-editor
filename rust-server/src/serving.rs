//! Production static serving (app.ts:76-118): gallery page metadata, WEB_DIST files and the
//! SPA fallback.

use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::Request;
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use tokio::sync::OnceCell;
use tower::ServiceExt;
use tower_http::services::ServeDir;

use crate::html_meta::{inject_meta, meta_for_path};
use crate::http;
use crate::state::AppState;

#[derive(Clone)]
struct Serving {
    state: AppState,
    index_path: PathBuf,
    index_cache: Arc<OnceCell<String>>,
    files: ServeDir<SpaFallback>,
    spa: SpaFallback,
}

/// The not-found service of ServeDir: index.html for GET/HEAD outside /api and /ws, else 404.
#[derive(Clone)]
struct SpaFallback {
    index_path: PathBuf,
}

fn is_api_or_ws(path: &str) -> bool {
    path == "/api" || path.starts_with("/api/") || path.starts_with("/ws/")
}

fn html(body: String) -> Response {
    (StatusCode::OK, [(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=UTF-8"))], body)
        .into_response()
}

impl SpaFallback {
    async fn respond(&self, req: Request) -> Response {
        let is_read = req.method() == Method::GET || req.method() == Method::HEAD;
        if !is_read || is_api_or_ws(req.uri().path()) {
            return http::fallback_404().await;
        }
        match tokio::fs::read(&self.index_path).await {
            Ok(bytes) => html(String::from_utf8_lossy(&bytes).into_owned()),
            Err(_) => http::fallback_404().await,
        }
    }
}

impl tower::Service<Request> for SpaFallback {
    type Response = Response;
    type Error = std::convert::Infallible;
    type Future = std::pin::Pin<Box<dyn std::future::Future<Output = Result<Response, Self::Error>> + Send>>;

    fn poll_ready(&mut self, _: &mut std::task::Context<'_>) -> std::task::Poll<Result<(), Self::Error>> {
        std::task::Poll::Ready(Ok(()))
    }

    fn call(&mut self, req: Request) -> Self::Future {
        let this = self.clone();
        Box::pin(async move { Ok(this.respond(req).await) })
    }
}

impl Serving {
    async fn static_files(&self, req: Request) -> Response {
        if req.method() != Method::GET && req.method() != Method::HEAD {
            return http::fallback_404().await;
        }
        let spa_req = Request::builder().method(req.method()).uri(req.uri()).body(Body::empty());
        let res = match self.files.clone().oneshot(req).await {
            Ok(res) => res.map(Body::new),
            Err(never) => match never {},
        };
        // ServeDir redirects a directory without a trailing slash; Hono answers the SPA page.
        match (res.status(), spa_req) {
            (StatusCode::TEMPORARY_REDIRECT, Ok(spa_req)) => self.spa.respond(spa_req).await,
            _ => res,
        }
    }

    async fn index_html(&self) -> Option<&String> {
        self.index_cache
            .get_or_try_init(|| async { tokio::fs::read(&self.index_path).await.map(|b| String::from_utf8_lossy(&b).into_owned()) })
            .await
            .ok()
    }
}

/// Gallery pages: the page's title and description injected into index.html; anything else
/// (no metadata, failed lookup, unreadable index.html) falls through to the static files.
async fn page_meta(s: Serving, req: Request) -> Response {
    let meta = match meta_for_path(&s.state.db, req.uri().path()).await {
        Ok(meta) => meta,
        Err(err) => {
            tracing::error!("Page metadata lookup failed: {err}");
            return s.static_files(req).await;
        }
    };
    let Some(meta) = meta else { return s.static_files(req).await };
    match s.index_html().await {
        Some(index) => html(inject_meta(index, &meta)),
        None => s.static_files(req).await,
    }
}

pub fn apply(router: Router<AppState>, state: &AppState) -> Router<AppState> {
    if !state.config.is_production {
        return router.fallback(http::fallback_404);
    }
    let index_path = state.config.web_dist.join("index.html");
    let spa = SpaFallback { index_path: index_path.clone() };
    let files = ServeDir::new(&state.config.web_dist).fallback(spa.clone());
    let serving = Serving { state: state.clone(), index_path, index_cache: Arc::new(OnceCell::new()), files, spa };
    let meta = |s: Serving| get(move |req: Request| page_meta(s.clone(), req));
    router
        .route("/", meta(serving.clone()))
        .route("/templates", meta(serving.clone()))
        .route("/templates/", meta(serving.clone()))
        .route("/templates/{*rest}", meta(serving.clone()))
        .fallback(move |req: Request| {
            let s = serving.clone();
            async move { s.static_files(req).await }
        })
}
