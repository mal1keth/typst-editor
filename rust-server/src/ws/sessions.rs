//! Session keys (H6) and applied seqs per session (L5). Implemented by WS-03.
//!
//! Translated from Node v2's yjs-server.ts: the session key (:732-736), `SESSION_RE` (:256),
//! `recordSaved` and `dropOldest` (:250-282); the owner key from Phase C (PY:635-636) and
//! `sessionTag` (PY:527-529).

use std::collections::{BTreeMap, HashMap};

/// Whether `s` is a session id a client may choose: `^[A-Za-z0-9_-]{8,64}$`.
fn valid_session(s: &str) -> bool {
    (8..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// A random version 4 UUID, as `crypto.randomUUID()` prints it.
fn random_uuid() -> String {
    let mut b: [u8; 16] = rand::random();
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
}

/// `(seq_key, owner_sid)` for a socket (H6, PROPOSED D-050).
///
/// A valid requested id gives `<userId>:<sid>` for an account, `anon:<linkId>:<sid>` for an anonymous
/// socket admitted by a share link (D-205.1), else `anon:<sid>` (scoped, so another user or link who
/// learns it cannot change what this one is told) and the owner `sid:<sid>` (the id alone, so a
/// change of login keeps the tab's clients). Any other id gives one random UUID for both.
pub fn session_keys(user_id: Option<&str>, link_id: Option<&str>, requested: Option<&str>) -> (String, String) {
    match requested {
        Some(sid) if valid_session(sid) => {
            let key = match (user_id, link_id) {
                (Some(u), _) => format!("{u}:{sid}"),
                (None, Some(l)) => format!("anon:{l}:{sid}"),
                (None, None) => format!("anon:{sid}"),
            };
            (key, format!("sid:{sid}"))
        }
        _ => {
            let id = random_uuid();
            (id.clone(), id)
        }
    }
}

/// A short stand-in for a session id in logs (the id itself is a credential): the first 12 hex
/// digits of its SHA-256 (PY:527-529).
pub fn session_tag(session: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(session.as_bytes());
    digest.iter().take(6).map(|b| format!("{b:02x}")).collect()
}

/// Entries in order of last update: a stamp per entry and the entries by stamp.
#[derive(Debug, Clone, Default)]
struct Lru<V> {
    entries: HashMap<String, (u64, V)>,
    order: BTreeMap<u64, String>,
}

impl<V> Lru<V> {
    /// Moves `key` to the most recent end, with `value`, and drops the oldest past `max`.
    fn touch(&mut self, key: &str, value: V, stamp: u64, max: usize) {
        if let Some((old, _)) = self.entries.remove(key) {
            self.order.remove(&old);
        }
        self.entries.insert(key.to_owned(), (stamp, value));
        self.order.insert(stamp, key.to_owned());
        while self.entries.len() > max {
            let Some((_, k)) = self.order.pop_first() else { break };
            self.entries.remove(&k);
        }
    }
}

/// Applied seqs per doc key and session: at most 100 sessions per key and `max_docs` keys, LRU.
///
/// For each document key, each session's changes known to be on disk: session → highest seq
/// written. Kept when the document is dropped from memory; lost on a restart. Both levels drop
/// the least recently updated entry first.
#[derive(Debug, Clone, Default)]
pub struct SavedSeqs {
    docs: Lru<Lru<f64>>,
    max_docs: usize,
    max_sessions: usize,
    stamp: u64,
}

impl SavedSeqs {
    pub fn new(max_docs: usize) -> SavedSeqs {
        SavedSeqs { docs: Lru::default(), max_docs, max_sessions: 100, stamp: 0 }
    }

    /// Records that `session`'s changes up to `seq` are on disk (`recordSaved`): a seq not above
    /// the one recorded changes nothing, not even the order.
    pub fn record(&mut self, key: &str, session: &str, seq: f64) {
        if let Some((_, doc)) = self.docs.entries.get(key) {
            if doc.entries.get(session).is_some_and(|(_, previous)| *previous >= seq) {
                return;
            }
        }
        let mut doc = match self.docs.entries.remove(key) {
            Some((old, doc)) => {
                self.docs.order.remove(&old);
                doc
            }
            None => Lru::default(),
        };
        self.stamp += 1;
        doc.touch(session, seq, self.stamp, self.max_sessions);
        self.stamp += 1;
        self.docs.touch(key, doc, self.stamp, self.max_docs);
    }

    pub fn get(&self, key: &str, session: &str) -> Option<f64> {
        self.docs.entries.get(key)?.1.entries.get(session).map(|(_, v)| *v)
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_keys_scope_valid_ids() {
        let sid = "0123456789abcdef0123456789abcdef";
        assert_eq!(session_keys(Some("u1"), None, Some(sid)), (format!("u1:{sid}"), format!("sid:{sid}")));
        assert_eq!(session_keys(None, None, Some("aB3_-xyz")), ("anon:aB3_-xyz".into(), "sid:aB3_-xyz".into()));
        assert_eq!(session_keys(Some(""), None, Some(&"z".repeat(64))).0, format!(":{}", "z".repeat(64)));
        for bad in [None, Some(""), Some("short7_"), Some(&*"z".repeat(65)), Some("abcdefgh\n"), Some("abcdefgh "), Some("abcdéfgh"), Some("abc.defgh")] {
            let (key, owner) = session_keys(Some("u1"), None, bad);
            assert_eq!(key, owner, "{bad:?}");
            assert_eq!(key.len(), 36);
            assert_eq!(key.as_bytes()[14], b'4');
            assert!(matches!(key.as_bytes()[19], b'8' | b'9' | b'a' | b'b'));
        }
        assert_ne!(session_keys(None, None, None).0, session_keys(None, None, None).0);
        // D-205.1: an anonymous key is per link; an account ignores the link.
        let (a, owner_a) = session_keys(None, Some("L1"), Some(sid));
        let (b, owner_b) = session_keys(None, Some("L2"), Some(sid));
        assert_eq!((a.as_str(), b.as_str()), (format!("anon:L1:{sid}").as_str(), format!("anon:L2:{sid}").as_str()));
        assert_eq!(owner_a, owner_b);
        assert_eq!(session_keys(Some("u1"), Some("L1"), Some(sid)).0, format!("u1:{sid}"));
    }

    #[test]
    fn saved_seqs_keep_the_highest_seq() {
        let mut s = SavedSeqs::new(10);
        assert_eq!(s.get("k", "a"), None);
        s.record("k", "a", 3.0);
        s.record("k", "a", 2.0);
        assert_eq!(s.get("k", "a"), Some(3.0));
        s.record("k", "a", 4.5);
        assert_eq!((s.get("k", "a"), s.get("k", "b"), s.get("j", "a")), (Some(4.5), None, None));
    }

    #[test]
    fn saved_seqs_drop_the_least_recently_updated() {
        let mut s = SavedSeqs::new(3);
        for k in ["k1", "k2", "k3"] {
            s.record(k, "a", 1.0);
        }
        // A seq that changes nothing does not refresh k1; a higher one refreshes k2.
        s.record("k1", "a", 1.0);
        s.record("k2", "a", 2.0);
        s.record("k4", "a", 1.0);
        assert_eq!(s.get("k1", "a"), None);
        s.record("k5", "a", 1.0);
        assert_eq!(s.get("k3", "a"), None);
        assert_eq!((s.get("k2", "a"), s.get("k4", "a"), s.get("k5", "a")), (Some(2.0), Some(1.0), Some(1.0)));
        // 100 sessions per key, the oldest dropped first.
        let mut s = SavedSeqs::new(10);
        for i in 0..100 {
            s.record("k", &format!("s{i}"), 1.0);
        }
        s.record("k", "s0", 2.0);
        s.record("k", "s100", 1.0);
        assert_eq!((s.get("k", "s0"), s.get("k", "s1"), s.get("k", "s2")), (Some(2.0), None, Some(1.0)));
        assert_eq!(s.get("k", "s100"), Some(1.0));
        let n = (0..=100).filter(|i| s.get("k", &format!("s{i}")).is_some()).count();
        assert_eq!(n, 100);
    }

    #[test]
    fn session_tag_is_the_first_12_hex_digits_of_sha256() {
        // sha256("abc") = ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad
        assert_eq!(session_tag("abc"), "ba7816bf8f01");
        // sha256("") = e3b0c44298fc1c149afbf4c8996fb924...
        assert_eq!(session_tag(""), "e3b0c44298fc");
        assert_eq!(session_tag("abc").len(), 12);
    }
}
