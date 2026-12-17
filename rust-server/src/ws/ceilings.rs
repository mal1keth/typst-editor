//! Size and memory ceilings (plan §3.4). Implemented by WS-11.

use super::limits::Limits;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Growth {
    Ok,
    Soft,
    Hard,
}

/// Classify a document of `structs` structs and `est` estimated bytes.
pub fn classify(_structs: u64, _est: u64, _limits: &Limits) -> Growth {
    Growth::Ok
}

/// `2 × (structs × B_STRUCT + text_bytes)`; the caller adds the cached sync bytes.
pub fn estimate_bytes(_structs: u64, _text_bytes: u64, _limits: &Limits) -> u64 {
    0
}

/// Estimated bytes of every live document against `YJS_MEMORY_BUDGET_MB`.
#[derive(Debug, Clone, Default)]
pub struct MemoryLedger {}

impl MemoryLedger {
    pub fn new(_budget_bytes: u64) -> MemoryLedger {
        MemoryLedger {}
    }

    pub fn set(&self, _doc: u64, _bytes: u64) {}

    pub fn remove(&self, _doc: u64) {}

    pub fn over_budget(&self) -> bool {
        false
    }

    /// The document with the largest estimate.
    pub fn largest(&self) -> Option<u64> {
        None
    }
}
