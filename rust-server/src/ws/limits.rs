//! Every number of the WebSocket protections (plan §3), the deadlines (§2.5) and the test hooks
//! (PROPOSED D-055). Values marked "placeholder" are set by the calibration leaf (WS-13, §3.6).
//! Implemented by WS-03.

use std::time::Duration;

use crate::config::Config;

#[derive(Debug, Clone)]
pub struct Limits {
    // Protocol (§1).
    /// H5: largest message, 8 MiB.
    pub max_message_bytes: usize,
    /// S1, S2: queued bytes past which a socket is closed 1013 (`YJS_SYNC_BUFFER_BYTES`).
    pub sync_buffer_bytes: u64,
    /// C3: restores counted over this window (`YJS_RESTORE_WINDOW_MS`).
    pub restore_window: Duration,
    /// C3: restores within the window that trigger 1013.
    pub max_restores: usize,
    /// C9: larger awareness frames are dropped (PROPOSED D-056).
    pub max_awareness_bytes: usize,
    /// L5: sessions kept per doc key and doc keys kept.
    pub saved_seq_sessions: usize,
    pub saved_seq_docs: usize,

    // Validation and ownership (§3.1).
    pub max_new_struct_clients: usize,
    pub max_claims_per_session: usize,

    // Cost (§3.2), placeholders until C2.
    pub max_new_structs: u64,
    pub max_new_ranges: u64,
    pub max_bytes_moved: u64,
    pub max_covered: u64,

    // Budgets (§3.3), placeholders until C6; capacity in ms, refill in ms per second.
    pub session_capacity_ms: f64,
    pub session_refill_ms: f64,
    pub identity_capacity_ms: f64,
    pub identity_refill_ms: f64,
    pub process_capacity_ms: f64,
    pub process_refill_ms: f64,
    /// The process bucket refuses the identity with the largest spend over this window.
    pub process_spend_window: Duration,
    /// Refusals of one session within `refusal_window` that turn 1013 into 1008.
    pub refusals_to_stop: u32,
    pub refusal_window: Duration,
    /// Kills by one identity within `kill_window` that start a cooldown.
    pub kills_to_cooldown: u32,
    pub kill_window: Duration,
    pub kill_cooldown: Duration,
    pub bucket_idle_drop: Duration,

    // Ceilings (§3.4), placeholders until C3-C5.
    /// Estimated bytes per struct (B_STRUCT).
    pub bytes_per_struct: u64,
    pub soft_structs: u64,
    pub hard_structs: u64,
    pub memory_budget_bytes: u64,
    /// Compaction waits for this long without an apply.
    pub compact_quiet: Duration,
    /// At most one compaction per doc key per this interval.
    pub compact_interval: Duration,

    // Refusals (§3.5).
    /// A second reset of one doc key within this window refuses the sender only.
    pub reset_window: Duration,
    /// Doc keys remembered for `reset_window` (LRU).
    pub reset_keys: usize,

    // Apply process pool (§2.5), placeholders until C7.
    pub apply_workers: usize,
    pub apply_deadline: Duration,
    pub job_deadline: Duration,
    pub load_deadline: Duration,
    /// Mirrors with more structs than this live in the LARGE slot.
    pub large_structs: u64,
    pub quarantine_for: Duration,
    pub idle_drop: Duration,
    /// Idle mirrors are dropped after this under memory pressure.
    pub idle_drop_pressure: Duration,
}

impl Limits {
    pub fn from_config(config: &Config) -> Limits {
        Limits {
            max_message_bytes: 8 * 1024 * 1024,
            sync_buffer_bytes: config.yjs_sync_buffer_bytes,
            restore_window: config.yjs_restore_window,
            max_restores: 5,
            max_awareness_bytes: 64 * 1024,
            saved_seq_sessions: 100,
            saved_seq_docs: 10_000,

            max_new_struct_clients: 4,
            max_claims_per_session: 8,

            max_new_structs: 150_000,
            max_new_ranges: 250_000,
            max_bytes_moved: 3_125_000_000,
            max_covered: 800_000,

            session_capacity_ms: 2_000.0,
            session_refill_ms: 200.0,
            identity_capacity_ms: 6_000.0,
            identity_refill_ms: 600.0,
            process_capacity_ms: 10_000.0,
            process_refill_ms: 700.0,
            process_spend_window: Duration::from_secs(10),
            refusals_to_stop: 3,
            refusal_window: Duration::from_secs(5 * 60),
            kills_to_cooldown: 3,
            kill_window: Duration::from_secs(5 * 60),
            kill_cooldown: Duration::from_secs(5 * 60),
            bucket_idle_drop: Duration::from_secs(10 * 60),

            bytes_per_struct: 200,
            soft_structs: 750_000,
            hard_structs: 1_250_000,
            memory_budget_bytes: config.yjs_memory_budget_mb.saturating_mul(1024 * 1024),
            compact_quiet: Duration::from_secs(5),
            compact_interval: Duration::from_secs(10 * 60),

            reset_window: Duration::from_secs(10),
            reset_keys: 10_000,

            apply_workers: config.apply_workers(),
            apply_deadline: Duration::from_millis(250),
            job_deadline: Duration::from_secs(2),
            load_deadline: Duration::from_secs(30),
            large_structs: 500_000,
            quarantine_for: Duration::from_secs(10 * 60),
            idle_drop: Duration::from_secs(10 * 60),
            idle_drop_pressure: Duration::from_secs(30),
        }
    }
}
