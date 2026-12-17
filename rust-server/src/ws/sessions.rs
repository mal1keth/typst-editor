//! Session keys (H6) and applied seqs per session (L5). Implemented by WS-03.

/// `(seq_key, owner_sid)` for a socket (H6, PROPOSED D-050).
pub fn session_keys(_user_id: Option<&str>, _requested: Option<&str>) -> (String, String) {
    (String::new(), String::new())
}

/// Applied seqs per doc key and session: at most 100 sessions per key and `max_docs` keys, LRU.
#[derive(Debug, Clone, Default)]
pub struct SavedSeqs {}

impl SavedSeqs {
    pub fn new(_max_docs: usize) -> SavedSeqs {
        SavedSeqs {}
    }

    pub fn record(&mut self, _key: &str, _session: &str, _seq: f64) {}

    pub fn get(&self, _key: &str, _session: &str) -> Option<f64> {
        None
    }
}
