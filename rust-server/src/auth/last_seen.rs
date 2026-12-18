//! `users.last_seen_at` writes, at most hourly per user (middleware/auth.ts:15-65).

use std::sync::Mutex;

use indexmap::IndexMap;

use crate::state::AppState;
use crate::time::{iso_from_millis, now_millis};

pub const LAST_SEEN_INTERVAL_MS: i64 = 60 * 60 * 1000;
/// Most users the throttle remembers at once.
pub const LAST_SEEN_MAX_ENTRIES: usize = 10_000;

/// Throttle for `users.last_seen_at` writes (per-process state, held in `AppState`).
pub struct LastSeenThrottle {
    max_entries: usize,
    interval_ms: i64,
    // user id -> when last_seen_at was last written (ms), oldest write first.
    written: Mutex<IndexMap<String, i64>>,
}

impl Default for LastSeenThrottle {
    fn default() -> Self {
        Self::new()
    }
}

impl LastSeenThrottle {
    pub fn new() -> LastSeenThrottle {
        Self::with_limits(LAST_SEEN_MAX_ENTRIES, LAST_SEEN_INTERVAL_MS)
    }

    pub fn with_limits(max_entries: usize, interval_ms: i64) -> LastSeenThrottle {
        LastSeenThrottle { max_entries, interval_ms, written: Mutex::new(IndexMap::new()) }
    }

    /// Whether a write is due for `user_id` at `now`; if so it is noted (re-inserted so the map
    /// stays in write order), expired entries are dropped from the oldest, and so are the oldest
    /// while over `max_entries`.
    pub fn begin_write(&self, user_id: &str, now: i64) -> bool {
        let mut map = self.written.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(&last) = map.get(user_id) {
            if now - last < self.interval_ms {
                return false;
            }
        }
        map.shift_remove(user_id);
        map.insert(user_id.to_owned(), now);
        while let Some((_, &at)) = map.get_index(0) {
            let expired = now - at >= self.interval_ms;
            if !expired && map.len() <= self.max_entries {
                break;
            }
            map.shift_remove_index(0);
        }
        true
    }

    pub fn forget(&self, user_id: &str) {
        self.written.lock().unwrap_or_else(|e| e.into_inner()).shift_remove(user_id);
    }

    pub fn len(&self) -> usize {
        self.written.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Records that the user was active (at most hourly). Never fails: a failed write is logged and
/// forgotten, so the next request retries.
pub async fn touch_last_seen(state: &AppState, user_id: &str) {
    touch_last_seen_at(state, user_id, now_millis()).await;
}

pub(crate) async fn touch_last_seen_at(state: &AppState, user_id: &str, now: i64) {
    if !state.last_seen.begin_write(user_id, now) {
        return;
    }
    let (id, iso) = (user_id.to_owned(), iso_from_millis(now));
    let res = state
        .db
        .call(move |c| {
            c.execute("UPDATE users SET last_seen_at = ?1 WHERE id = ?2", rusqlite::params![iso, id])?;
            Ok(())
        })
        .await;
    if let Err(err) = res {
        state.last_seen.forget(user_id);
        tracing::error!("Failed to update last_seen_at: {err}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;

    const H: i64 = LAST_SEEN_INTERVAL_MS;

    fn state(dir: &std::path::Path) -> AppState {
        let data = dir.to_string_lossy().into_owned();
        AppState::new(Config::from_lookup(move |k| (k == "DATA_DIR").then(|| data.clone())).unwrap()).unwrap()
    }

    async fn seen(state: &AppState, id: &str) -> Option<String> {
        let id = id.to_owned();
        state
            .db
            .call(move |c| Ok(c.query_row("SELECT last_seen_at FROM users WHERE id = ?1", [id], |r| r.get(0))?))
            .await
            .unwrap()
    }

    async fn add_user(state: &AppState, id: &str) {
        let id = id.to_owned();
        state
            .db
            .call(move |c| {
                c.execute(
                    "INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES (?1, 'guest', ?1, 'G')",
                    [id],
                )?;
                Ok(())
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn last_seen_written_at_most_hourly() {
        let dir = tempfile::tempdir().unwrap();
        let st = state(dir.path());
        add_user(&st, "u").await;
        let t0 = 1_800_000_000_000 - 1_800_000_000_000 % H;
        touch_last_seen_at(&st, "u", t0).await;
        assert_eq!(seen(&st, "u").await.unwrap(), iso_from_millis(t0));
        assert!(iso_from_millis(t0).ends_with(":00.000Z"));
        touch_last_seen_at(&st, "u", t0 + H - 60_000).await;
        assert_eq!(seen(&st, "u").await.unwrap(), iso_from_millis(t0));
        touch_last_seen_at(&st, "u", t0 + H).await;
        assert_eq!(seen(&st, "u").await.unwrap(), iso_from_millis(t0 + H));
    }

    #[tokio::test]
    async fn failed_write_is_forgotten_so_the_next_request_retries() {
        let dir = tempfile::tempdir().unwrap();
        let st = state(dir.path());
        st.db.call(|c| Ok(c.execute_batch("DROP TABLE users")?)).await.unwrap();
        touch_last_seen_at(&st, "u", 1000).await;
        assert_eq!(st.last_seen.len(), 0);
        assert!(st.last_seen.begin_write("u", 1001));
    }

    #[test]
    fn last_seen_throttle_forgets_expired() {
        let t = LastSeenThrottle::new();
        assert!(t.begin_write("a", 0));
        assert!(t.begin_write("b", 10));
        assert_eq!(t.len(), 2);
        // Past a's hour: a's entry is dropped when c is noted; b is still held.
        assert!(t.begin_write("c", H));
        assert_eq!(t.len(), 2);
        assert!(!t.begin_write("b", H));
        assert!(t.begin_write("b", H + 10));
    }

    #[test]
    fn last_seen_throttle_bounded() {
        let t = LastSeenThrottle::new();
        for i in 0..10_005 {
            assert!(t.begin_write(&format!("u{i}"), i));
        }
        assert_eq!(t.len(), LAST_SEEN_MAX_ENTRIES);
        assert!(!t.begin_write("u10004", 10_010)); // newest still throttled
        assert!(t.begin_write("u0", 10_011)); // oldest was forgotten
    }
}
