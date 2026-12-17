//! Session keys (H6) and applied seqs per session (L5). Implemented by WS-03.

/// `(seq_key, owner_sid)` for a socket (H6, PROPOSED D-050).
pub fn session_keys(_user_id: Option<&str>, _requested: Option<&str>) -> (String, String) {
    (String::new(), String::new())
}

/// A short stand-in for a session id in logs (the id itself is a credential): the first 12 hex
/// digits of its SHA-256 (PY:527-529).
pub fn session_tag(session: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(session.as_bytes());
    digest.iter().take(6).map(|b| format!("{b:02x}")).collect()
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

#[cfg(test)]
mod tests {
    use super::session_tag;

    #[test]
    fn session_tag_is_the_first_12_hex_digits_of_sha256() {
        // sha256("abc") = ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad
        assert_eq!(session_tag("abc"), "ba7816bf8f01");
        // sha256("") = e3b0c44298fc1c149afbf4c8996fb924...
        assert_eq!(session_tag(""), "e3b0c44298fc");
        assert_eq!(session_tag("abc").len(), 12);
    }
}
