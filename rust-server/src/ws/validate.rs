//! Validation and client-id ownership on the reduced frame (plan §3.1-3.2). Implemented by WS-09.

use std::collections::HashMap;

use super::limits::Limits;
use super::scan::KnownDeletes;

/// Client id → owner_sid of the session that claimed it (PROPOSED D-050).
#[derive(Debug, Clone, Default)]
pub struct Owners {}

impl Owners {
    pub fn new() -> Owners {
        Owners {}
    }

    /// Record `claims` for `sid`, keeping at most `cap` per session (the oldest evicted).
    pub fn commit_claims(&mut self, _sid: &str, _claims: &[u64], _cap: usize) {}
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    Apply { update: Vec<u8>, claims: Vec<u64>, new_ds: Vec<(u64, u32, u32)> },
    /// Nothing new: no apply, go on with C6-C8.
    Nothing,
    /// 1008 with this reason.
    Invalid(&'static str),
    /// Refused by the cost bounds (§3.5).
    TooCostly,
}

/// Scan, reduce, check ownership and cost of one update frame against main.
pub fn admit(
    _txn: &yrs::Transaction<'_>,
    frame: &[u8],
    _sv: &HashMap<u64, u32>,
    _known: &KnownDeletes,
    _owners: &Owners,
    _sid: &str,
    _l: &Limits,
) -> Verdict {
    Verdict::Apply { update: frame.to_vec(), claims: Vec::new(), new_ds: Vec::new() }
}
