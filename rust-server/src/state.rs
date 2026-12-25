//! Shared application state (D-016): one cheap-to-clone handle, no global statics.

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{watch, OwnedMutexGuard};

use crate::auth::last_seen::LastSeenThrottle;
use crate::config::Config;
use crate::db::{self, Db};
use crate::error::AppError;
use crate::security::rate_limit::FixedWindowStore;
use crate::storage::Storage;
use crate::thumbnails::Thumbnails;
use crate::ws::limits::Limits;
use crate::ws::pool::{ApplyPool, PoolConfig};
use crate::ws::{Collab, CollabDeps};

/// Process-wide shutdown signal: background jobs and sockets watch it.
#[derive(Clone)]
pub struct Shutdown {
    tx: Arc<watch::Sender<bool>>,
}

impl Shutdown {
    pub fn new() -> Shutdown {
        Shutdown { tx: Arc::new(watch::channel(false).0) }
    }

    pub fn trigger(&self) {
        self.tx.send_replace(true);
    }

    pub fn is_triggered(&self) -> bool {
        *self.tx.borrow()
    }

    /// Resolves once `trigger` has been called (immediately if it already was).
    pub async fn wait(&self) {
        let mut rx = self.tx.subscribe();
        // The sender lives in `self`, so the channel cannot close while we wait.
        let _ = rx.wait_for(|triggered| *triggered).await;
    }
}

impl Default for Shutdown {
    fn default() -> Self {
        Shutdown::new()
    }
}

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<Config>,
    pub db: Db,
    pub storage: Storage,
    pub http: reqwest::Client,
    pub rate_limits: Arc<FixedWindowStore>,
    pub write_budget: Arc<crate::security::write_budget::WriteBudget>,
    pub last_seen: Arc<LastSeenThrottle>,
    pub thumbnails: Thumbnails,
    pub collab: Collab,
    pub shutdown: Shutdown,
    pub project_locks: crate::locks::ProjectLocks,
}

impl AppState {
    /// Open (and migrate) the database and build every per-process component.
    pub fn new(config: Config) -> Result<AppState, AppError> {
        let config = Arc::new(config);
        let db = db::open(&config.data_dir)?;
        let shutdown = Shutdown::new();
        let http = reqwest::Client::builder()
            .user_agent("typst-editor")
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(AppError::internal)?;
        const MIB: u64 = 1024 * 1024;
        let storage = Storage::new(&config.data_dir).with_quota(crate::quota::Quota::new(
            config.account_quota_mb.saturating_mul(MIB),
            config.min_free_disk_mb.saturating_mul(MIB),
            config.account_max_projects,
            &config.data_dir,
        ).with_land_within(Duration::from_millis(config.quota_land_within_ms))
        .with_recovery_cap(config.recovery_owner_max_mb.saturating_mul(MIB)));
        crate::history::set_project_budgets(
            config.history_project_max_mb.saturating_mul(MIB),
            config.history_guest_project_max_mb.saturating_mul(MIB),
        );
        // D-076 amended: a shutdown that could not take a project guard left recovery files;
        // log each one (a WARN line per file) so that the unsaved edits are noticed.
        let recovered = crate::ws::doc::scan_recovery(storage.data_dir());
        let thumbnails = Thumbnails::new(config.clone(), db.clone(), shutdown.clone());
        let project_locks = crate::locks::ProjectLocks::default();
        // Apply processes are this binary run with `--collab-worker`; they spawn on first use.
        let limits = Limits::from_config(&config);
        let pool = ApplyPool::with_fairness(PoolConfig {
            exe: std::env::current_exe().map_err(AppError::internal)?,
            small_slots: limits.apply_workers,
            apply_deadline: limits.apply_deadline,
            job_deadline: limits.job_deadline,
            load_deadline: limits.load_deadline,
            large_structs: limits.large_structs,
            quarantine_for: limits.quarantine_for,
            idle_drop: limits.idle_drop,
        }, limits.fair_slots != 0);
        let collab = Collab::new(CollabDeps {
            config: config.clone(),
            db: db.clone(),
            storage: storage.clone(),
            thumbnails: thumbnails.clone(),
            locks: project_locks.clone(),
            shutdown: shutdown.clone(),
            pool: Some(pool),
        });
        collab.load_recovery(recovered);
        collab.load_tombstones(crate::ws::tombstones::Tombstones::load(storage.data_dir()));
        Ok(AppState {
            storage,
            thumbnails,
            config,
            db,
            http,
            rate_limits: Arc::new(FixedWindowStore::new()),
            write_budget: Arc::new(crate::security::write_budget::WriteBudget::new()),
            last_seen: Arc::new(LastSeenThrottle::new()),
            collab,
            shutdown,
            project_locks,
        })
    }

    /// The project's lock, for a request that writes its files. 404 when the project was deleted while the
    /// request waited: writing then would bring its folder back.
    pub async fn lock_project(&self, id: &str) -> Result<Arc<OwnedMutexGuard<()>>, AppError> {
        let guard = Arc::new(self.project_locks.lock(id).await);
        let exists = self.db.query_opt("SELECT 1 FROM projects WHERE id = ?1", [id.to_owned()], |_| Ok(())).await?;
        exists.map(|()| guard).ok_or_else(AppError::project_not_found)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// The state of a server whose data is in `dir`, with every setting at its default.
    pub(crate) fn test_state(dir: &std::path::Path) -> AppState {
        let data = dir.to_string_lossy().into_owned();
        let config = Config::from_lookup(move |k| (k == "DATA_DIR").then(|| data.clone())).unwrap();
        AppState::new(config).unwrap()
    }

    /// The project is deleted while requests that write its files wait for its lock.
    #[tokio::test]
    async fn a_waiting_write_does_not_bring_a_deleted_project_back() {
        use axum::body::Body;
        use axum::http::{Request, StatusCode};
        use http_body_util::BodyExt;
        use tower::ServiceExt;

        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        state
            .db
            .call(|c| {
                Ok(c.execute_batch(
                    "INSERT INTO users (id, auth_provider_id, display_name) VALUES ('u1', 'p', 'U'); \
                     INSERT INTO projects (id, name, owner_id) VALUES ('p1', 'P', 'u1');",
                )?)
            })
            .await
            .unwrap();
        state.storage.write_file("p1", "a.typ", b"A").unwrap();
        let app = crate::build_app(state.clone());
        let jwt = crate::auth::jwt::sign_session(&state.config.jwt_secret, "u1", None, crate::auth::jwt::SESSION_TTL_SECS);

        let guard = state.project_locks.lock("p1").await;
        let mut waiting = tokio::task::JoinSet::new();
        for (method, path, body) in [
            ("PUT", "files/a.typ", r#"{"content":"B"}"#),
            ("POST", "files", r#"{"path":"b.typ"}"#),
            ("DELETE", "files/a.typ", ""),
            ("PUT", "upload/c.typ", "C"),
            ("POST", "move", r#"{"from":"a.typ","to":"d.typ"}"#),
            ("POST", "duplicate", r#"{"from":"a.typ"}"#),
        ] {
            let req = Request::builder()
                .method(method)
                .uri(format!("/api/projects/p1/{path}"))
                .header("cookie", format!("token={jwt}"))
                .header("content-type", "application/json")
                .body(Body::from(body))
                .unwrap();
            let app = app.clone();
            waiting.spawn(async move { (method, path, app.oneshot(req).await.unwrap()) });
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(waiting.try_join_next().is_none(), "every request waits for the lock");
        state.db.execute("DELETE FROM projects", []).await.unwrap();
        state.storage.delete_project_dir("p1").unwrap();
        drop(guard);
        while let Some(done) = waiting.join_next().await {
            let (method, path, res) = done.unwrap();
            assert_eq!(res.status(), StatusCode::NOT_FOUND, "{method} {path}");
            let body = res.into_body().collect().await.unwrap().to_bytes();
            assert_eq!(body, r#"{"error":"Project not found"}"#, "{method} {path}");
        }
        assert!(!state.storage.project_dir("p1").unwrap().exists());
    }

    /// A `fmt` writer that collects its output.
    #[derive(Clone, Default)]
    struct Buf(Arc<std::sync::Mutex<Vec<u8>>>);
    impl std::io::Write for Buf {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(b);
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for Buf {
        type Writer = Buf;
        fn make_writer(&'a self) -> Buf {
            self.clone()
        }
    }

    /// D-076 amended, item 2: a start over a DATA_DIR holding a recovery file logs it.
    #[test]
    fn startup_logs_recovery_files() {
        let dir = tempfile::tempdir().unwrap();
        // Recovery files are written only for an existing project (D-099).
        std::fs::create_dir_all(dir.path().join("projects").join("proj1")).unwrap();
        let path = crate::ws::doc::write_recovery_file(dir.path(), "proj1", "a/main.typ", "unsaved").unwrap();
        let buf = Buf::default();
        let subscriber = tracing_subscriber::fmt().with_writer(buf.clone()).with_ansi(false).finish();
        tracing::subscriber::with_default(subscriber, || {
            test_state(dir.path());
        });
        let log = String::from_utf8(buf.0.lock().unwrap().clone()).unwrap();
        assert!(log.contains("WARN") && log.contains("recovery file") && log.contains("proj1"), "{log}");
        assert!(log.contains(&path.display().to_string()), "{log}");
        assert!(log.contains("a/main.typ"), "{log}");
    }

    #[tokio::test]
    async fn shutdown_trigger_wakes_waiters() {
        let s = Shutdown::new();
        assert!(!s.is_triggered());
        let s2 = s.clone();
        let waiter = tokio::spawn(async move { s2.wait().await });
        s.trigger();
        assert!(s.is_triggered());
        tokio::time::timeout(Duration::from_secs(2), waiter).await.unwrap().unwrap();
        // Already triggered: wait returns at once.
        tokio::time::timeout(Duration::from_secs(2), s.wait()).await.unwrap();
    }

    #[tokio::test]
    async fn state_opens_database_under_data_dir() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        assert!(dir.path().join("db.sqlite").is_file());
        let n: i64 = state
            .db
            .call(|c| Ok(c.query_row("SELECT count(*) FROM users", [], |r| r.get(0))?))
            .await
            .unwrap();
        assert_eq!(n, 0);
    }
}
