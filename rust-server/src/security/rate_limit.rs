//! Implemented by R-04.

/// Fixed-window rate-limit buckets (per-process state, held in `AppState`).
#[derive(Default)]
pub struct FixedWindowStore {}

impl FixedWindowStore {
    pub fn new() -> FixedWindowStore {
        FixedWindowStore {}
    }
}
