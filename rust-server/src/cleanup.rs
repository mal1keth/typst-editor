//! Idle-guest cleanup (apps/server/src/lib/cleanup.ts).

use std::future::Future;
use std::time::Duration;

use rusqlite::{params, TransactionBehavior};

use crate::error::AppError;
use crate::guests::GUEST_MAX_IDLE_DAYS;
use crate::state::AppState;
use crate::time::{iso_from_millis, now_millis};

const DAY_MS: i64 = 24 * 60 * 60 * 1000;

/// Guests idle since before `?1` (an ISO time). The auth_provider = 'guest' filter is the only
/// thing keeping real users and the templates user safe from delete_user_rows: keep it.
/// last_seen_at is ISO text and created_at is SQLite datetime() text, so both go through
/// julianday(); a NULL or unparseable time gives NULL, which never matches.
const STALE: &str = "auth_provider = 'guest' AND julianday(coalesce(last_seen_at, created_at)) < julianday(?1)";

/// Delete every guest idle for more than GUEST_MAX_IDLE_DAYS before `now_ms`, with their
/// projects. Each guest is checked again inside the transaction that deletes them. A guest that
/// fails to delete is logged and skipped. Returns how many guests were deleted.
pub async fn delete_stale_guests(state: &AppState, now_ms: i64) -> Result<usize, AppError> {
    delete_stale_guests_with(state, now_ms, |_| {}).await
}

/// `after_select` runs between the stale-guest query and the per-guest transactions (a test hook).
async fn delete_stale_guests_with(
    state: &AppState,
    now_ms: i64,
    after_select: impl FnOnce(&AppState),
) -> Result<usize, AppError> {
    let cutoff = iso_from_millis(now_ms - GUEST_MAX_IDLE_DAYS * DAY_MS);
    let c = cutoff.clone();
    let stale: Vec<String> = state
        .db
        .call(move |conn| {
            let mut st = conn.prepare(&format!("SELECT id FROM users WHERE {STALE}"))?;
            let rows = st.query_map(params![c], |r| r.get::<_, String>(0))?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
        .await?;
    after_select(state);

    let mut deleted = 0;
    for id in stale {
        let (i, c) = (id.clone(), cutoff.clone());
        let result = state
            .db
            .call(move |conn| {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let still: bool = tx
                    .prepare(&format!("SELECT 1 FROM users WHERE id = ?2 AND {STALE}"))?
                    .exists(params![c, i])?;
                if !still {
                    return Ok(None);
                }
                let ids = crate::db::users::delete_user_rows(&tx, &i)?;
                tx.commit()?;
                Ok(Some(ids))
            })
            .await;
        match result {
            Ok(None) => {}
            Ok(Some(project_ids)) => {
                remove_and_discard(state, &project_ids).await;
                deleted += 1;
            }
            Err(e) => tracing::error!("Cleanup: could not delete idle guest {id}: {e}"),
        }
    }
    Ok(deleted)
}

/// Remove each project's directory and discard its open document, holding that project's guard
/// (as `delete_project` does), so a save or sync in flight cannot interleave with the removal.
pub(crate) async fn remove_and_discard(state: &AppState, ids: &[String]) {
    for id in ids {
        let _guard = state.project_locks.lock(id).await;
        state.storage.remove_project_dirs(std::slice::from_ref(id));
        state.collab.discard(id, None).await;
        // D-447.5: the history byte cache forgets a removed project.
        crate::history::forget_project_history_bytes(id);
    }
}

async fn run_cleanup(state: &AppState) -> Result<usize, AppError> {
    delete_stale_guests(state, now_millis()).await
}

async fn report(result: Result<usize, AppError>) {
    match result {
        Ok(n) if n > 0 => tracing::info!("Cleanup: removed {n} idle guests"),
        Ok(_) => {}
        Err(e) => tracing::error!("Cleanup: removing idle guests failed: {e}"),
    }
}

/// Run `run` after `first`, then every `interval`, until shutdown.
async fn job<F, Fut>(state: AppState, first: Duration, interval: Duration, run: F)
where
    F: Fn(AppState) -> Fut,
    Fut: Future<Output = Result<usize, AppError>>,
{
    tokio::select! {
        _ = state.shutdown.wait() => return,
        _ = tokio::time::sleep(first) => {}
    }
    loop {
        report(run(state.clone()).await).await;
        tokio::select! {
            _ = state.shutdown.wait() => return,
            _ = tokio::time::sleep(interval) => {}
        }
    }
}

/// Remove idle guests `guest_cleanup_first_run` after start, then every `guest_cleanup_interval`.
pub fn start_cleanup_job(state: AppState) {
    let (first, interval) = (state.config.guest_cleanup_first_run, state.config.guest_cleanup_interval);
    tokio::spawn(async move {
        job(state, first, interval, |s| async move { run_cleanup(&s).await }).await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    const NOW: i64 = 1_800_000_000_000;

    fn state(dir: &std::path::Path) -> AppState {
        let data = dir.to_string_lossy().into_owned();
        AppState::new(Config::from_lookup(move |k| (k == "DATA_DIR").then(|| data.clone())).unwrap()).unwrap()
    }

    async fn add_guest(st: &AppState, id: &'static str, last_seen_ms_ago: i64) {
        let seen = iso_from_millis(NOW - last_seen_ms_ago);
        st.db
            .call(move |c| {
                c.execute(
                    "INSERT INTO users (id, auth_provider, auth_provider_id, display_name, last_seen_at) \
                     VALUES (?1, 'guest', ?1, 'Guest', ?2)",
                    params![id, seen],
                )?;
                Ok(())
            })
            .await
            .unwrap();
    }

    async fn exists(st: &AppState, id: &'static str) -> bool {
        st.db
            .call(move |c| Ok(c.query_row("SELECT count(*) FROM users WHERE id = ?1", [id], |r| r.get::<_, i64>(0))? > 0))
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn removal_waits_for_the_project_guard() {
        let dir = tempfile::tempdir().unwrap();
        let st = state(dir.path());
        st.storage.write_file("held", "a.typ", b"x").unwrap();
        let guard = st.project_locks.lock("held").await;
        let s2 = st.clone();
        let task = tokio::spawn(async move { remove_and_discard(&s2, &["held".to_string()]).await });
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(st.storage.project_dir("held").unwrap().exists(), "removal must wait for the guard");
        assert!(!task.is_finished());
        drop(guard);
        tokio::time::timeout(Duration::from_secs(2), task).await.unwrap().unwrap();
        assert!(!st.storage.project_dir("held").unwrap().exists());
    }

    #[tokio::test]
    async fn removal_forgets_the_cached_history_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let st = state(dir.path());
        crate::history::forget_project_history_bytes("hist-gone");
        // The old project's count (0) is cached; the id is then reused by a project with history.
        let cold = st.db.call(|c| Ok(crate::history::project_history_bytes(c, "hist-gone")?)).await.unwrap();
        assert_eq!(cold, 0);
        remove_and_discard(&st, &["hist-gone".to_string()]).await;
        let fresh = st
            .db
            .call(|c| {
                c.execute(
                    "INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('hu', 'github', 'hu', 'H')",
                    [],
                )?;
                c.execute("INSERT INTO projects (id, name, owner_id) VALUES ('hist-gone', 'H', 'hu')", [])?;
                c.execute(
                    "INSERT INTO edit_history (id, project_id, source, group_id, created_at) VALUES ('hg-1', 'hist-gone', 'edit', 'g', '2026-01-01 00:00:00')",
                    [],
                )?;
                Ok(crate::history::project_history_bytes(c, "hist-gone")?)
            })
            .await
            .unwrap();
        assert!(fresh > 0, "a new project with the same id must be computed fresh, not from stale bytes");
        crate::history::forget_project_history_bytes("hist-gone");
    }

    #[tokio::test]
    async fn exactly_30_days_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let st = state(dir.path());
        add_guest(&st, "edge", 30 * DAY_MS).await;
        add_guest(&st, "over", 30 * DAY_MS + 1000).await;
        assert_eq!(delete_stale_guests(&st, NOW).await.unwrap(), 1);
        assert!(exists(&st, "edge").await);
        assert!(!exists(&st, "over").await);
    }

    #[tokio::test]
    async fn returns_deleted_count() {
        let dir = tempfile::tempdir().unwrap();
        let st = state(dir.path());
        for id in ["a", "b", "c"] {
            add_guest(&st, id, 40 * DAY_MS).await;
        }
        assert_eq!(delete_stale_guests(&st, NOW).await.unwrap(), 3);
        assert_eq!(delete_stale_guests(&st, NOW).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn rechecks_staleness_inside_transaction() {
        let dir = tempfile::tempdir().unwrap();
        let st = state(dir.path());
        add_guest(&st, "back", 40 * DAY_MS).await;
        add_guest(&st, "gone", 40 * DAY_MS).await;
        let n = delete_stale_guests_with(&st, NOW, |s| {
            let seen = iso_from_millis(NOW);
            s.db.call_blocking(|c| {
                c.execute("UPDATE users SET last_seen_at = ?1 WHERE id = 'back'", [seen])?;
                Ok(())
            })
            .unwrap();
        })
        .await
        .unwrap();
        assert_eq!(n, 1);
        assert!(exists(&st, "back").await);
        assert!(!exists(&st, "gone").await);
    }

    #[tokio::test]
    async fn skips_guest_gone_before_delete() {
        let dir = tempfile::tempdir().unwrap();
        let st = state(dir.path());
        add_guest(&st, "vanish", 40 * DAY_MS).await;
        add_guest(&st, "stays-stale", 40 * DAY_MS).await;
        let n = delete_stale_guests_with(&st, NOW, |s| {
            s.db.call_blocking(|c| {
                c.execute("DELETE FROM users WHERE id = 'vanish'", [])?;
                Ok(())
            })
            .unwrap();
        })
        .await
        .unwrap();
        assert_eq!(n, 1);
        assert!(!exists(&st, "stays-stale").await);
    }

    #[tokio::test]
    async fn default_schedule_and_error_logging() {
        let dir = tempfile::tempdir().unwrap();
        let st = state(dir.path());
        assert_eq!(st.config.guest_cleanup_first_run, Duration::from_millis(300_000));
        assert_eq!(st.config.guest_cleanup_interval, Duration::from_millis(86_400_000));

        let runs = Arc::new(AtomicUsize::new(0));
        let r = runs.clone();
        let handle = tokio::spawn(job(st.clone(), Duration::from_millis(30), Duration::from_millis(30), move |_| {
            let n = r.fetch_add(1, Ordering::SeqCst);
            async move { if n == 0 { Err(AppError::internal("boom")) } else { Ok(0) } }
        }));
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(runs.load(Ordering::SeqCst) >= 3, "a failing run must not stop later runs");
        st.shutdown.trigger();
        tokio::time::timeout(Duration::from_secs(2), handle).await.unwrap().unwrap();
    }
}
