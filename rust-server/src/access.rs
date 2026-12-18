//! Closes sockets whose sign-in expired or whose share link stopped being usable (D-405).

use std::collections::HashMap;
use std::time::Duration;

use crate::db::models::{ShareLinkRow, SHARE_LINK_COLUMNS};
use crate::state::AppState;
use crate::time::now_millis;
use crate::ws::authorize::link_ok;

const LINK_BATCH: usize = 500;

/// One sweep: close sockets whose session `exp` has passed, then those on a link that is missing
/// or no longer passes `link_ok`. Returns how many sockets were asked to close.
pub async fn sweep_once(state: &AppState) -> usize {
    let now_ms = now_millis();
    let mut n = state.collab.revoke_expired_sessions(now_ms.div_euclid(1000));
    let open = state.collab.open_links();
    if open.is_empty() {
        return n;
    }
    let mut ids: Vec<String> = open.iter().map(|(_, l)| l.clone()).collect();
    ids.sort();
    ids.dedup();
    let mut rows: HashMap<String, ShareLinkRow> = HashMap::new();
    for chunk in ids.chunks(LINK_BATCH) {
        let chunk = chunk.to_vec();
        let loaded = state
            .db
            .call(move |c| {
                let marks = vec!["?"; chunk.len()].join(",");
                let mut stmt =
                    c.prepare(&format!("SELECT {SHARE_LINK_COLUMNS} FROM share_links WHERE id IN ({marks})"))?;
                let found = stmt
                    .query_map(rusqlite::params_from_iter(chunk.iter()), ShareLinkRow::from_row)?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(found)
            })
            .await;
        match loaded {
            Ok(found) => rows.extend(found.into_iter().map(|r| (r.id.clone(), r))),
            Err(e) => {
                // Without the rows nothing can be judged: leave these sockets for the next sweep.
                tracing::error!("Access sweep: loading share links failed: {e}");
                return n;
            }
        }
    }
    for (project, link) in open {
        if !rows.get(&link).is_some_and(|row| link_ok(row, &project, now_ms)) {
            n += state.collab.revoke_link(&project, &link);
        }
    }
    n
}

/// Run `sweep_once` every `access_sweep_ms` until shutdown.
pub fn start(state: AppState) {
    // D-405: the sweeper never ticks faster than every 50 ms.
    let every = Duration::from_millis(state.config.access_sweep_ms.max(50));
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = state.shutdown.wait() => return,
                _ = tokio::time::sleep(every) => {}
            }
            let n = sweep_once(&state).await;
            if n > 0 {
                tracing::info!("Access sweep: closed {n} sockets");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use std::sync::Arc;
    use std::time::Instant;
    use tokio::sync::mpsc;
    use tokio_util::sync::CancellationToken;

    fn test_state(dir: &std::path::Path) -> AppState {
        let data = dir.to_string_lossy().into_owned();
        AppState::new(Config::from_lookup(move |k| (k == "DATA_DIR").then(|| data.clone())).unwrap()).unwrap()
    }

    async fn seed(state: &AppState) {
        state
            .db
            .call(|c| {
                c.execute_batch(
                    "INSERT INTO users (id, auth_provider_id, display_name) VALUES ('owner', 'o', 'Owner');
                     INSERT INTO projects (id, name, owner_id) VALUES ('p1', 'P', 'owner');
                     INSERT INTO share_links (id, project_id, token, permission, created_by, expires_at) \
                       VALUES ('old', 'p1', 't1', 'write', 'owner', '2000-01-01T00:00:00.000Z');
                     INSERT INTO share_links (id, project_id, token, permission, created_by) \
                       VALUES ('good', 'p1', 't2', 'write', 'owner');",
                )?;
                Ok(())
            })
            .await
            .unwrap();
    }

    fn join(state: &AppState, id: u64, link: Option<&str>, session: Option<(String, i64)>) -> CancellationToken {
        let (out, _rx) = mpsc::unbounded_channel();
        let token = CancellationToken::new();
        state.collab.presence().join(
            "p1",
            id,
            None,
            out,
            Arc::default(),
            link.map(str::to_owned),
            token.clone(),
            session,
            Instant::now(),
        );
        token
    }

    #[tokio::test]
    async fn expired_link_member_is_closed_and_valid_link_member_is_not() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed(&state).await;
        let (old, good, none) = (join(&state, 1, Some("old"), None), join(&state, 2, Some("good"), None), join(&state, 3, None, None));
        assert_eq!(sweep_once(&state).await, 1);
        assert!(old.is_cancelled());
        assert!(!good.is_cancelled() && !none.is_cancelled());
    }

    #[tokio::test]
    async fn deleted_link_member_is_closed() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed(&state).await;
        let t = join(&state, 1, Some("good"), None);
        state.db.call(|c| Ok(c.execute("DELETE FROM share_links WHERE id = 'good'", [])?)).await.unwrap();
        sweep_once(&state).await;
        assert!(t.is_cancelled());
    }

    #[tokio::test]
    async fn expired_session_member_is_closed() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed(&state).await;
        let now = now_millis() / 1000;
        let soon = join(&state, 1, None, Some(("a".into(), now + 1)));
        let later = join(&state, 2, None, Some(("b".into(), now + 3600)));
        assert!(!soon.is_cancelled());
        tokio::time::sleep(Duration::from_millis(2100)).await;
        sweep_once(&state).await;
        assert!(soon.is_cancelled());
        assert!(!later.is_cancelled());
    }
}
