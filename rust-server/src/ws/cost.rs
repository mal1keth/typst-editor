//! Cost bounds of a reduced update against main (plan §3.2). Implemented by WS-09.

use super::scan::{Reduced, Scanned};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CostReport {
    pub new_structs: u64,
    pub new_ranges: u64,
    pub bytes_moved: u64,
    pub covered: u64,
    pub integration_steps: u64,
    pub merge_moves: u64,
}

/// Estimate the §3.2 terms through `yrs::inspect`, without mutating main.
pub fn estimate(_txn: &yrs::Transaction<'_>, _scanned: &Scanned, _reduced: &Reduced) -> CostReport {
    CostReport::default()
}
