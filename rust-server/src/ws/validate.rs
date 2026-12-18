//! Validation and client-id ownership on the reduced frame (plan §3.1-3.2). Implemented by WS-09.
//!
//! Translated from Phase C (D-059): `admit` ← `checkUpdate` (validate-update.ts:57-102: the
//! client cap :68-75 and ownership :78-90, with `known` = an entry in the document's state
//! vector, yjs-server.ts:844), in the order of yjs-server.ts:819-864 (scan error, counts, client
//! cap, ownership, estimate; K8: the scan reports its own rules first). Struct content is
//! scan.rs's. `Owners::commit_claims` ← yjs-server.ts:949-959.
//!
//! Where Rust differs: a v2 frame is first reduced to what the server lacks (PROPOSED D-049), so
//! counts, the client cap and ownership see the reduced update, not the raw frame. Phase C's
//! `clientOwners` map, iterated in insertion order to evict a session's oldest claims, becomes a
//! per-session queue (same order, same result).

use std::collections::{HashMap, VecDeque};

use super::cost;
use super::limits::Limits;
use super::protocol::{CLAIMS_EVICTED, MALFORMED, NON_TEXT, OTHER_TAB, STRUCTURAL_LIMIT, TOO_MANY_CLIENTS};
use super::scan::{reduce, scan_update_v1_metered, KnownDeletes, ScanError};

/// D-124: the scan cap's floor (structs or ranges); its records stay under about 5 MB.
const SCAN_CAP_FLOOR: u64 = 65_536;

/// Client id → owner_sid of the session that claimed it (PROPOSED D-050).
#[derive(Debug, Clone, Default)]
pub struct Owners {
    by_client: HashMap<u64, String>,
    /// Per session, its owned clients, oldest claim first.
    by_session: HashMap<String, VecDeque<u64>>,
    /// D-205.2: clients evicted by the claim cap, with the session that held them (oldest first).
    evicted: HashMap<u64, String>,
    evicted_order: VecDeque<u64>,
}

/// D-205.2: how many evicted (client, session) pairs are remembered.
const MAX_EVICTED: usize = 4_096;

impl Owners {
    pub fn new() -> Owners {
        Owners::default()
    }

    /// The session that owns client `c`, if any.
    pub fn owner_of(&self, c: u64) -> Option<&str> {
        self.by_client.get(&c).map(String::as_str)
    }

    /// True when client `c` was evicted from session `sid` by the claim cap.
    pub fn evicted_from(&self, c: u64, sid: &str) -> bool {
        self.evicted.get(&c).is_some_and(|s| s == sid)
    }

    fn remember_evicted(&mut self, c: u64, sid: &str) {
        if self.evicted.insert(c, sid.to_string()).is_none() {
            self.evicted_order.push_back(c);
        }
        while self.evicted_order.len() > MAX_EVICTED {
            if let Some(old) = self.evicted_order.pop_front() {
                self.evicted.remove(&old);
            }
        }
    }

    /// Record `claims` for `sid`, keeping at most `cap` per session (the oldest evicted).
    ///
    /// The caller passes only clients the document has after the apply (PY:949). An evicted
    /// client stays in the document's state vector, so no session can write under it again.
    pub fn commit_claims(&mut self, sid: &str, claims: &[u64], cap: usize) {
        for &c in claims {
            match self.by_client.get(&c) {
                Some(o) if o == sid => continue,
                Some(o) => {
                    if let Some(q) = self.by_session.get_mut(o.as_str()) {
                        q.retain(|&x| x != c);
                    }
                }
                None => {}
            }
            self.by_client.insert(c, sid.to_string());
            self.by_session.entry(sid.to_string()).or_default().push_back(c);
        }
        if let Some(q) = self.by_session.get_mut(sid) {
            let mut gone = Vec::new();
            while q.len() > cap {
                if let Some(c) = q.pop_front() {
                    self.by_client.remove(&c);
                    gone.push(c);
                }
            }
            if q.is_empty() {
                self.by_session.remove(sid);
            }
            for c in gone {
                self.remember_evicted(c, sid);
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    // SWARM-PATCH(PERF-1): D-093.2 places a frame by its estimate, which only admit computes.
    /// `cost`: the estimate it passed (D-093.2 places the frame by it).
    Apply { update: Vec<u8>, claims: Vec<u64>, new_ds: Vec<(u64, u32, u32)>, cost: cost::CostReport },
    /// Nothing new: no apply, go on with C6-C8.
    Nothing,
    /// 1008 with this reason.
    Invalid(&'static str),
    /// Refused by the cost bounds (§3.5).
    TooCostly,
}

/// Scan, reduce, check ownership and cost of one update frame against main.
pub fn admit(
    txn: &yrs::Transaction<'_>,
    frame: &[u8],
    sv: &HashMap<u64, u32>,
    known: &KnownDeletes,
    owners: &Owners,
    sid: &str,
    l: &Limits,
) -> Verdict {
    admit_timed(txn, frame, sv, known, owners, sid, l).0
}

// SWARM-PATCH(WS-13b): D-068.3 charges sessions without the whole-frame scan; only admit can time it.
/// [admit], also returning how long the whole-frame scan took (D-068.3).
pub fn admit_timed(
    txn: &yrs::Transaction<'_>,
    frame: &[u8],
    sv: &HashMap<u64, u32>,
    known: &KnownDeletes,
    owners: &Owners,
    sid: &str,
    l: &Limits,
) -> (Verdict, std::time::Duration) {
    admit_metered(txn, frame, sv, known, owners, sid, l, &mut |_| {})
}

/// [admit_timed], reporting the scan's own vector growth (bytes) to `meter` (D-215).
#[allow(clippy::too_many_arguments)]
pub fn admit_metered(
    txn: &yrs::Transaction<'_>,
    frame: &[u8],
    sv: &HashMap<u64, u32>,
    known: &KnownDeletes,
    owners: &Owners,
    sid: &str,
    l: &Limits,
    meter: &mut dyn FnMut(u64),
) -> (Verdict, std::time::Duration) {
    let started = std::time::Instant::now();
    // D-108.3: the scan stops at twice the hard struct cap or twice the new-range cap. D-124: never
    // below SCAN_CAP_FLOOR, so a small configured ceiling is still enforced by the ceiling check
    // (a reset without a strike, D-074), not pre-empted by the scan.
    let cap = |n: u64| usize::try_from(n.saturating_mul(2).max(SCAN_CAP_FLOOR)).unwrap_or(usize::MAX);
    let scanned = scan_update_v1_metered(frame, cap(l.hard_structs), cap(l.max_new_ranges), meter);
    let scan = started.elapsed();
    (admit_scanned(txn, scanned, frame, sv, known, owners, sid, l), scan)
}

#[allow(clippy::too_many_arguments)]
fn admit_scanned(
    txn: &yrs::Transaction<'_>,
    scanned: Result<super::scan::Scanned, ScanError>,
    frame: &[u8],
    sv: &HashMap<u64, u32>,
    known: &KnownDeletes,
    owners: &Owners,
    sid: &str,
    l: &Limits,
) -> Verdict {
    // 1. The whole-frame scan (PY:819-835): its refusals first (K8).
    let scanned = match scanned {
        Ok(s) => s,
        Err(ScanError::Malformed) => return Verdict::Invalid(MALFORMED),
        Err(ScanError::Limit) => return Verdict::Invalid(STRUCTURAL_LIMIT),
        Err(ScanError::NonText) => return Verdict::Invalid(NON_TEXT),
        Err(ScanError::TooLarge) => return Verdict::TooCostly,
    };
    // D-049: only what the server lacks is validated, estimated and applied.
    let reduced = reduce(&scanned, frame, sv, known);
    if reduced.empty {
        return Verdict::Nothing;
    }
    // 2. Counts (overCounts, AC:205-208; PY:829-833), on the reduced update.
    if u64::from(reduced.new_structs) > l.max_new_structs || reduced.new_ds.len() as u64 > l.max_new_ranges {
        return Verdict::TooCostly;
    }
    // 3. The client cap (VU:68-75), on the clients the reduced update adds structs under.
    if reduced.new_struct_clients.len() > l.max_new_struct_clients {
        return Verdict::Invalid(TOO_MANY_CLIENTS);
    }
    // 4. Ownership (VU:78-90): owned by the sender, or a claim of a client the document lacks.
    let mut claims = Vec::new();
    for &c in &reduced.new_struct_clients {
        match owners.owner_of(c) {
            Some(o) if o != sid => return Verdict::Invalid(OTHER_TAB),
            Some(_) => {}
            None if sv.contains_key(&c) => {
                return Verdict::Invalid(if owners.evicted_from(c, sid) { CLAIMS_EVICTED } else { OTHER_TAB });
            }
            None => claims.push(c),
        }
    }
    // 5. The estimate (costRefusal, AC:210-213; PY:860-864).
    let report = cost::estimate_within(txn, &scanned, &reduced, l);
    if cost::over(&report, l) {
        return Verdict::TooCostly;
    }
    Verdict::Apply { update: reduced.update, claims, new_ds: reduced.new_ds, cost: report }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use crate::ws::scan::v1w::{self, server_doc, str_item, ydoc, Bytes, SERVER_CLIENT};
    use crate::ws::scan::TEXT_KEY;
    use yrs::updates::decoder::Decode;
    use yrs::{Doc, ReadTxn, StateVector, Text, Transact, Update};

    fn limits() -> Limits {
        Limits::from_config(&Config::from_lookup(|_| None).unwrap())
    }
    fn sv_of(d: &Doc) -> HashMap<u64, u32> {
        d.transact().state_vector().iter().map(|(c, k)| (c.get(), *k)).collect()
    }
    fn state(d: &Doc) -> Vec<u8> {
        d.transact().encode_state_as_update_v1(&StateVector::default())
    }
    fn apply(d: &Doc, u: &[u8]) {
        d.transact_mut().apply_update(Update::decode_v1(u).unwrap()).unwrap()
    }
    /// An update by `client` from a fresh doc (ts:23-28).
    fn update_by(client: u64, build: impl FnOnce(&Doc)) -> Vec<u8> {
        let d = ydoc(client);
        build(&d);
        state(&d)
    }
    fn insert(c: u64) -> Vec<u8> {
        update_by(c, |d| {
            let t = d.get_or_insert_text(TEXT_KEY);
            t.insert(&mut d.transact_mut(), 0, "hi");
        })
    }

    /// ts:13-21: 100 is "me"'s, 200 "other"'s; the server's client is known and unowned.
    fn owners() -> Owners {
        let mut o = Owners::new();
        o.commit_claims("me", &[100], 8);
        o.commit_claims("other", &[200], 8);
        o
    }
    fn check(doc: &Doc, frame: &[u8], owners: &Owners) -> Verdict {
        let sv = sv_of(doc);
        admit(&doc.transact(), frame, &sv, &KnownDeletes::default(), owners, "me", &limits())
    }
    fn claims(v: &Verdict) -> Vec<u64> {
        match v {
            Verdict::Apply { claims, .. } => claims.clone(),
            other => panic!("expected Apply, got {other:?}"),
        }
    }

    // D-108.3: a frame with more than twice the hard struct (or new-range) cap is refused whole.
    #[test]
    fn a_frame_past_twice_the_caps_is_too_costly() {
        let l = limits();
        let frame = |n: u64, r: u64| {
            let mut b = Bytes::default();
            b.uint(u64::from(n > 0));
            if n > 0 {
                for v in [n, 7, 0] { b.uint(v) }
                for _ in 0..n { b.u8(0x81); for v in [9, 0, 1] { b.uint(v) } }
            }
            b.uint(u64::from(r > 0));
            if r > 0 {
                for v in [8, r] { b.uint(v) }
                for i in 0..r { for v in [2 * i, 1] { b.uint(v) } }
            }
            b.0
        };
        let doc = server_doc("x");
        assert_eq!(check(&doc, &frame(2 * l.hard_structs + 1, 0), &Owners::new()), Verdict::TooCostly);
        assert_eq!(check(&doc, &frame(0, 2 * l.max_new_ranges + 1), &Owners::new()), Verdict::TooCostly);
    }

    // ts:31-64 (checkUpdate: ownership).
    #[test]
    fn accepts_the_senders_own_client() {
        let doc = server_doc("x");
        assert_eq!(claims(&check(&doc, &insert(100), &owners())), Vec::<u64>::new());
    }

    #[test]
    fn claims_a_client_nobody_has_used() {
        let doc = server_doc("x");
        assert_eq!(claims(&check(&doc, &insert(300), &owners())), vec![300]);
    }

    #[test]
    fn refuses_a_client_owned_by_another_session() {
        let doc = server_doc("x");
        assert_eq!(check(&doc, &insert(200), &owners()), Verdict::Invalid(OTHER_TAB));
    }

    #[test]
    fn refuses_the_servers_own_known_unowned_client() {
        // The server doc holds "x" (clock 0) of its client; "hi" straddles it and is kept.
        let doc = server_doc("x");
        assert_eq!(check(&doc, &insert(SERVER_CLIENT), &owners()), Verdict::Invalid(OTHER_TAB));
    }

    #[test]
    fn refuses_a_gc_struct_whoever_owns_its_client() {
        let doc = server_doc("x");
        let gc = [1, 1, (200 & 127) | 128, 1, 5, 0, 10, 0];
        assert_eq!(check(&doc, &gc, &owners()), Verdict::Invalid(STRUCTURAL_LIMIT));
    }

    #[test]
    fn allows_a_delete_set_that_names_another_client() {
        let d = ydoc(200);
        let t = d.get_or_insert_text(TEXT_KEY);
        t.insert(&mut d.transact_mut(), 0, "abc");
        let doc = server_doc("");
        apply(&doc, &state(&d));
        let mine = ydoc(100);
        apply(&mine, &state(&d));
        let before = mine.transact().state_vector();
        let mt = mine.get_or_insert_text(TEXT_KEY);
        mt.remove_range(&mut mine.transact_mut(), 0, 2);
        let u = mine.transact().encode_state_as_update_v1(&before);
        assert!(matches!(check(&doc, &u, &owners()), Verdict::Apply { .. }));
    }

    #[test]
    fn refuses_unreadable_bytes() {
        let doc = server_doc("x");
        assert_eq!(check(&doc, &[255, 255, 255, 255], &owners()), Verdict::Invalid(MALFORMED));
    }

    #[test]
    fn accepts_typing_in_the_middle_and_deletions_of_its_own() {
        let u = update_by(100, |d| {
            let t = d.get_or_insert_text(TEXT_KEY);
            t.insert(&mut d.transact_mut(), 0, "abc");
            t.insert(&mut d.transact_mut(), 1, "X");
            t.remove_range(&mut d.transact_mut(), 0, 1);
        });
        let doc = server_doc("x");
        assert!(matches!(check(&doc, &u, &owners()), Verdict::Apply { .. }));
    }

    // tvu:120-133 (struct clients), with root text items for Phase C's GC structs (the scan
    // refuses GC before the cap).
    fn clients(list: &[(u64, u64)]) -> Vec<u8> {
        let w = |b: &mut Bytes| str_item(b, None, None, "a");
        let sections: Vec<v1w::Section<'_>> = list.iter().map(|&(c, k)| (c, k, 1, &w as &dyn Fn(&mut Bytes))).collect();
        v1w::v1(&sections, &[])
    }

    #[test]
    fn accepts_4_clients_and_claims_them() {
        let doc = server_doc("x");
        let u = clients(&[(10, 0), (11, 0), (12, 0), (13, 0)]);
        assert_eq!(claims(&check(&doc, &u, &Owners::new())), vec![10, 11, 12, 13]);
    }

    #[test]
    fn refuses_5_clients() {
        let doc = server_doc("x");
        let u = clients(&[(10, 0), (11, 0), (12, 0), (13, 0), (14, 0)]);
        assert_eq!(check(&doc, &u, &Owners::new()), Verdict::Invalid(TOO_MANY_CLIENTS));
    }

    #[test]
    fn counts_a_client_once_over_several_sections() {
        let doc = server_doc("x");
        let u = clients(&[(10, 0), (11, 0), (12, 0), (13, 0), (10, 1)]);
        assert!(matches!(check(&doc, &u, &Owners::new()), Verdict::Apply { .. }));
    }

    // The cap counts the reduced update: clients the server already has in full drop out.
    #[test]
    fn the_cap_counts_only_new_struct_clients() {
        let doc = server_doc("x");
        let first = clients(&[(10, 0), (11, 0)]);
        apply(&doc, &first);
        let u = clients(&[(10, 0), (11, 0), (12, 0), (13, 0), (14, 0)]);
        let mut o = Owners::new();
        o.commit_claims("me", &[10, 11], 8);
        assert_eq!(claims(&check(&doc, &u, &o)), vec![12, 13, 14]);
    }

    #[test]
    fn nothing_new_is_nothing() {
        let doc = server_doc("x");
        let u = insert(300);
        apply(&doc, &u);
        assert_eq!(check(&doc, &u, &Owners::new()), Verdict::Nothing);
    }

    #[test]
    fn non_text_comes_from_the_scan() {
        let doc = server_doc("x");
        let u = update_by(100, |d| {
            let t = d.get_or_insert_text("other");
            t.insert(&mut d.transact_mut(), 0, "hi");
        });
        assert_eq!(check(&doc, &u, &owners()), Verdict::Invalid(NON_TEXT));
    }

    #[test]
    fn over_counts_and_over_estimate_are_too_costly() {
        let doc = server_doc("x");
        let mut l = limits();
        l.max_new_structs = 1;
        let u = clients(&[(10, 0), (11, 0)]);
        let sv = sv_of(&doc);
        let v = admit(&doc.transact(), &u, &sv, &KnownDeletes::default(), &Owners::new(), "me", &l);
        assert_eq!(v, Verdict::TooCostly);
        let mut l = limits();
        l.max_integration_steps = 0;
        let v = admit(&doc.transact(), &u, &sv, &KnownDeletes::default(), &Owners::new(), "me", &l);
        assert_eq!(v, Verdict::TooCostly);
    }

    // PY:949-959 (the claim cap, as `_ownersForTests` asserted it).
    #[test]
    fn claims_are_capped_per_session_oldest_first() {
        let mut o = Owners::new();
        o.commit_claims("a", &[1, 2, 3], 8);
        o.commit_claims("b", &[50], 8);
        o.commit_claims("a", &[4, 5, 6, 7, 8, 9, 10], 8);
        assert_eq!(o.owner_of(1), None);
        assert_eq!(o.owner_of(2), None);
        for c in 3..=10 {
            assert_eq!(o.owner_of(c), Some("a"));
        }
        assert_eq!(o.owner_of(50), Some("b"));
        // A session's own client claimed again keeps its place.
        o.commit_claims("a", &[3], 8);
        o.commit_claims("a", &[11], 8);
        assert_eq!(o.owner_of(3), None);
        assert_eq!(o.owner_of(11), Some("a"));
    }

    #[test]
    fn an_evicted_client_is_still_refused() {
        let doc = server_doc("x");
        let tab = ydoc(300);
        let t = tab.get_or_insert_text(TEXT_KEY);
        t.insert(&mut tab.transact_mut(), 0, "hi");
        apply(&doc, &state(&tab));
        let mut o = Owners::new();
        o.commit_claims("me", &[300], 8);
        o.commit_claims("me", &(400..408).collect::<Vec<_>>(), 8);
        assert_eq!(o.owner_of(300), None);
        t.insert(&mut tab.transact_mut(), 0, "z");
        assert_eq!(check(&doc, &state(&tab), &o), Verdict::Invalid(CLAIMS_EVICTED));
        // Another session's evicted client is not this session's.
        let other = admit(&doc.transact(), &state(&tab), &sv_of(&doc), &KnownDeletes::default(), &o, "else", &limits());
        assert_eq!(other, Verdict::Invalid(OTHER_TAB));
    }

    #[test]
    fn evicted_pairs_are_bounded() {
        let mut o = Owners::new();
        for i in 0..(MAX_EVICTED as u64 + 10) {
            o.commit_claims("s", &[i], 0);
        }
        assert!(!o.evicted_from(0, "s"));
        assert!(o.evicted_from(MAX_EVICTED as u64 + 9, "s"));
        assert_eq!(o.evicted.len(), MAX_EVICTED);
    }
}
