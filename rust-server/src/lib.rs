//! typst-editor server: library crate; `main.rs` is a thin binary around `run`.

pub mod access;
pub mod auth;
pub mod claim;
pub mod cleanup;
pub mod config;
pub mod db;
pub mod error;
pub mod github;
pub mod guests;
pub mod history;
pub mod html_meta;
pub mod http;
pub mod line_endings;
pub mod locks;
pub mod memtrim;
pub mod new_project;
pub mod quota;
pub mod recovery_quota;
pub mod routes;
pub mod security;
pub mod serving;
pub mod state;
pub mod storage;
pub mod templates;
pub mod thumbnails;
pub mod time;
pub mod ws;

use std::future::pending;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::time::Duration;

use axum::extract::DefaultBodyLimit;
use axum::middleware::{from_fn, from_fn_with_state};
use axum::Router;
use tokio::signal::unix::{signal, Signal, SignalKind};

use crate::config::Config;
use crate::state::{AppState, Shutdown};

/// How long in-flight requests get after a signal, then the Yjs flush cap, then the hard cap.
const DRAIN_TIMEOUT: Duration = Duration::from_secs(5);
const FLUSH_TIMEOUT: Duration = Duration::from_secs(2);
const HARD_CAP: Duration = Duration::from_secs(8);

pub fn build_app(state: AppState) -> Router {
    let router = routes::router();
    let router = serving::apply(router, &state);
    router
        .method_not_allowed_fallback(http::fallback_404)
        .layer(DefaultBodyLimit::disable())
        .layer(from_fn(security::body_limit::limit_api_bodies))
        .layer(from_fn_with_state(state.clone(), http::cors::cors))
        .layer(from_fn(http::logging::log_requests))
        .with_state(state)
}

/// SIGTERM and SIGINT listeners. Registered first thing in `run`, so a signal that arrives
/// during start-up is queued and not lost. `manual` lets tests inject a signal.
pub struct Signals {
    term: Option<Signal>,
    int: Option<Signal>,
    manual: tokio::sync::mpsc::UnboundedReceiver<()>,
}

impl Signals {
    fn register() -> Signals {
        let term = signal(SignalKind::terminate()).map_err(|e| tracing::error!("SIGTERM handler: {e}")).ok();
        let int = signal(SignalKind::interrupt()).map_err(|e| tracing::error!("SIGINT handler: {e}")).ok();
        // The sender is dropped at once: the manual branch then never fires.
        let (_, manual) = tokio::sync::mpsc::unbounded_channel();
        Signals { term, int, manual }
    }

    /// Resolves on the next signal.
    async fn next(&mut self) {
        async fn recv(sig: &mut Option<Signal>) {
            match sig {
                Some(s) => {
                    s.recv().await;
                }
                None => pending::<()>().await,
            }
        }
        let manual = async {
            if self.manual.recv().await.is_none() {
                pending::<()>().await
            }
        };
        tokio::select! { _ = recv(&mut self.term) => {}, _ = recv(&mut self.int) => {}, _ = manual => {} }
    }
}

/// On the first signal trigger the shutdown; a second one, or 8 s, exits at once.
async fn watch_signals(shutdown: Shutdown, mut signals: Signals) {
    signals.next().await;
    // Before the log line: with nobody left to read the output, logging can panic.
    shutdown.trigger();
    tracing::info!("Shutting down");
    tokio::select! {
        _ = signals.next() => tracing::warn!("Second signal, exiting now"),
        _ = tokio::time::sleep(HARD_CAP) => tracing::warn!("Shutdown took too long, exiting"),
    }
    std::process::exit(1);
}

pub async fn run(config: Config) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    // Signals first (D-025): nothing below may run before the listeners exist.
    run_with(config, Signals::register()).await
}

async fn run_with(config: Config, mut signals: Signals) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let port = config.port;
    let state = AppState::new(config)?;

    // A signal that already arrived stops start-up before any further work.
    tokio::select! {
        biased;
        _ = signals.next() => {
            tracing::info!("Shutting down");
            state.shutdown.trigger();
            return Ok(());
        }
        _ = std::future::ready(()) => {}
    }
    tokio::spawn(watch_signals(state.shutdown.clone(), signals));

    state.collab.settle().await;

    // A failure only logs: the editor must start without templates. A signal stops it at its next await.
    tokio::select! {
        _ = state.shutdown.wait() => {}
        seeded = templates::seed_templates(&state) => match seeded {
            Ok(r) => tracing::info!(
                "Templates: {} created, {} already present, {} invalid",
                r.created.len(),
                r.skipped.len(),
                r.invalid.len()
            ),
            Err(e) => tracing::error!("Templates: seeding failed {e}"),
        },
    }
    if state.shutdown.is_triggered() {
        return Ok(());
    }

    if let Err(e) = routes::github_import::end_interrupted(&state).await {
        tracing::error!("Ending the imports of the last run failed: {e}");
    }

    // Thumbnails start in the background: this must never delay or break start-up.
    let thumbnails = state.thumbnails.clone();
    tokio::spawn(async move { thumbnails.start().await });

    cleanup::start_cleanup_job(state.clone());
    access::start(state.clone());
    // The trim task starts here because the ledger lives in AppState, which main.rs cannot reach.
    // Its release threshold is Config::yjs_trim_release_bytes (YJS_TRIM_RELEASE_BYTES).
    memtrim::spawn(state.collab.ledger().clone(), state.config.yjs_trim_release_bytes, state.config.yjs_trim_check_ms);
    // D-220: the lag probe runs only when YJS_SHED_LAG_MS > 0 (off by default).
    if state.collab.limits().shed_lag_ms > 0.0 {
        ws::lag::spawn(state.collab.budgets().clone(), state.collab.limits().lag_probe_every);
    }

    let app = build_app(state.clone());
    let bind = tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::UNSPECIFIED, port)));
    let listener = tokio::select! {
        _ = state.shutdown.wait() => return Ok(()),
        bound = bind => bound?,
    };
    let port = listener.local_addr()?.port();
    tracing::info!("Server starting on port {port}");
    tracing::info!("Server running at http://localhost:{port}");

    let graceful = state.shutdown.clone();
    let drain = state.shutdown.clone();
    let serve = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
        .with_graceful_shutdown(async move { graceful.wait().await });
    tokio::select! {
        result = serve => result?,
        _ = async move { drain.wait().await; tokio::time::sleep(DRAIN_TIMEOUT).await } => {
            tracing::warn!("In-flight requests did not finish in {}s", DRAIN_TIMEOUT.as_secs());
        }
    }

    if tokio::time::timeout(FLUSH_TIMEOUT, state.collab.flush_all()).await.is_err() {
        tracing::warn!("Flushing documents timed out");
    }
    Ok(())
}

/// `--healthcheck`: GET 127.0.0.1:$PORT/api/health with a 2 s budget; true iff it answers 200.
/// PORT is parsed exactly like the server does, so an invalid PORT fails the probe.
pub fn healthcheck() -> bool {
    let Ok(port) = config::port_from_env(std::env::var("PORT").ok().as_deref()) else {
        return false;
    };
    let timeout = Duration::from_secs(2);
    let probe = || -> std::io::Result<bool> {
        let mut stream = TcpStream::connect_timeout(&SocketAddr::from((Ipv4Addr::LOCALHOST, port)), timeout)?;
        stream.set_read_timeout(Some(timeout))?;
        stream.set_write_timeout(Some(timeout))?;
        stream.write_all(b"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")?;
        let mut head = [0u8; 12];
        stream.read_exact(&mut head)?;
        Ok(&head == b"HTTP/1.1 200")
    };
    probe().unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    fn app(dir: &std::path::Path) -> Router {
        build_app(state::tests::test_state(dir))
    }

    // A signal queued before start-up work begins makes `run_with` return Ok(()) before it
    // seeds, spawns jobs or binds: port 1 would fail to bind (or collide), so Ok proves no bind.
    #[tokio::test]
    async fn signal_during_startup_returns_ok_without_binding() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().to_string_lossy().into_owned();
        let config = Config::from_lookup(move |k| match k {
            "DATA_DIR" => Some(data.clone()),
            "PORT" => Some("1".into()),
            _ => None,
        })
        .unwrap();
        let (tx, manual) = tokio::sync::mpsc::unbounded_channel();
        tx.send(()).unwrap();
        let signals = Signals { term: None, int: None, manual };
        run_with(config, signals).await.unwrap();
    }

    #[tokio::test]
    async fn health_answers_ok() {
        let dir = tempfile::tempdir().unwrap();
        let req = Request::builder().method(Method::GET).uri("/api/health").body(Body::empty()).unwrap();
        let res = app(dir.path()).oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers()[header::CONTENT_TYPE], "application/json");
        let body = res.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(&body[..], br#"{"ok":true}"#);
    }

    #[tokio::test]
    async fn unknown_route_and_wrong_method_are_hono_404s() {
        let dir = tempfile::tempdir().unwrap();
        for (m, p) in [(Method::GET, "/nope"), (Method::POST, "/api/health"), (Method::GET, "/api/nope")] {
            let req = Request::builder().method(m).uri(p).body(Body::empty()).unwrap();
            let res = app(dir.path()).oneshot(req).await.unwrap();
            assert_eq!(res.status(), StatusCode::NOT_FOUND, "{p}");
            assert_eq!(res.headers()[header::CONTENT_TYPE], "text/plain; charset=UTF-8");
            let body = res.into_body().collect().await.unwrap().to_bytes();
            assert_eq!(&body[..], b"404 Not Found");
        }
    }
}
