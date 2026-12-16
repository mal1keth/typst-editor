//! Implemented by R-05.

/// Throttle for `users.last_seen_at` writes (per-process state, held in `AppState`).
#[derive(Default)]
pub struct LastSeenThrottle {}

impl LastSeenThrottle {
    pub fn new() -> LastSeenThrottle {
        LastSeenThrottle {}
    }
}
