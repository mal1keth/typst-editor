//! Every number of the WebSocket protections (plan §3), the deadlines (§2.5) and the test hooks
//! (PROPOSED D-055). The Yjs-dependent numbers were calibrated for yrs by WS-13 (§3.6, C1-C7):
//! rust-server/docs/ws-limits.md gives each one's measurement and margin. The rules WS-13 found no
//! value for at a 250 ms deadline were resolved by D-068 (2 s deadline, C2's two limits raised to
//! match). EST-1 recalibrated C1-C5 after the chunked block list (yrs's third patch): every C2
//! limit is again 125 ms / k with ≥ 2 × honest; D-082 set the deadline to 600 ms. Implemented by WS-03.
//!
//! Sources (D-059): Node v2 yjs-server.ts:78-81 (restores, sync buffer), Phase C apply-cost.ts:117-149
//! (counts, covered structs, reset window), validate-update.ts:26-28 (4 clients; 2³¹ is
//! `scan::MAX_CLOCK`), yjs-server.ts:85 (8 claims), :88 (slow log), apply-budget.ts:34-47
//! (budgets), apply-pool.ts:24 (250 ms, raised to 2 s by D-068.1, 600 ms by D-082). Yjs-internal cost numbers are re-measured on yrs (R4).

use std::time::Duration;

use crate::config::{Config, V2Charge};
use crate::http::json::js_trim;

/// The process bucket per core (D-070 multiplies it by the cores): D-093.3's capacity of 2,000 ms
/// (Phase C's AB:42 was 10,000), so overload shows within about 2 s; Phase C's refill (AB:43).
pub const PROCESS_CAPACITY_PER_CORE_MS: f64 = 2_000.0;
pub const PROCESS_REFILL_PER_CORE_MS: f64 = 700.0;
/// D-117.1: the default of `Limits::inflight_ledger_weight` (`YJS_INFLIGHT_LEDGER_WEIGHT`): a frame in flight is charged at this many times its bytes in the memory ledger
/// (parse, scan, reduce and estimate hold about 7x a frame's text).
pub const INFLIGHT_LEDGER_WEIGHT: u64 = 8;

/// D-093.2: the time per unit of each §3.2 term at 1×, from the calibration that sized its limit
/// (ws-limits.md, EST-1's table: each limit is 125 ms / k).
const NS_PER_BYTE_MOVED: f64 = 0.0252;
const NS_PER_MERGE_MOVE: f64 = 0.682;
const NS_PER_COVERED: f64 = 72.5;
const NS_PER_STEP: f64 = 116.0;
const NS_PER_NEW_STRUCT: f64 = 496.0;
const NS_PER_NEW_RANGE: f64 = 1_083.0;

/// D-093.2: the apply time at 1× an estimate predicts, in ms: its costliest term times that term's
/// k (each k was fitted on a row its term dominates, so the largest product predicts the whole).
pub fn predicted_apply_ms(r: &super::cost::CostReport) -> f64 {
    let terms = [
        r.bytes_moved as f64 * NS_PER_BYTE_MOVED,
        r.merge_moves as f64 * NS_PER_MERGE_MOVE,
        r.covered as f64 * NS_PER_COVERED,
        r.integration_steps as f64 * NS_PER_STEP,
        r.new_structs as f64 * NS_PER_NEW_STRUCT,
        r.new_ranges as f64 * NS_PER_NEW_RANGE,
    ];
    terms.into_iter().fold(0.0, f64::max) / 1e6
}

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
    /// One frame's parse, checks and apply slower than this is logged, with `session_tag` (PY:88).
    pub slow_update: Duration,

    // Cost (§3.2), calibrated by C1-C2 (ws-limits.md). Counts are Phase C's (D-066.1).
    pub max_new_structs: u64,
    pub max_new_ranges: u64,
    /// C2 (EST-1): 125 ms / k on the chunked block list, ≥ 2 × honest (ws-limits.md).
    pub max_bytes_moved: u64,
    pub max_covered: u64,
    pub max_integration_steps: u64,
    /// C2 (EST-1): as `max_bytes_moved` (ws-limits.md).
    pub max_merge_moves: u64,

    // Budgets (§3.3), copied from Phase C (K3); C6 checks honest typing against them.
    // Capacity in ms, refill in ms per second.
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

    // Ceilings (§3.4), calibrated by C3-C5 (ws-limits.md).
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

    // Frame memory and socket deadlines (review fixes RF-01, RF-02).
    /// Bytes of frames queued or in process, per socket.
    pub socket_inflight_bytes: u64,
    /// The same, per document.
    pub doc_inflight_bytes: u64,
    /// The same, per process.
    pub process_inflight_bytes: u64,
    /// Awareness bytes a socket may send in a burst.
    pub awareness_burst_bytes: u64,
    /// Awareness bytes refilled per second.
    pub awareness_refill_bytes: u64,
    /// D-094 (amended): reader connects per client IP in a burst, and refilled per second.
    pub reader_ip_burst: u64,
    pub reader_ip_refill_per_s: u64,
    /// D-094: the reader pool's share of the process bucket's capacity and refill, in percent.
    pub reader_pool_pct: u64,
    /// A socket that does not finish its close handshake within this is dropped.
    pub close_timeout: Duration,
    /// How long shutdown waits for the guard.
    pub shutdown_guard_wait: Duration,

    // Apply process pool (§2.5); C7 checks the deadlines (ws-limits.md).
    pub apply_workers: usize,
    /// `YJS_APPLY_DEADLINE_MS` (D-068.1).
    pub apply_deadline: Duration,
    pub job_deadline: Duration,
    pub load_deadline: Duration,
    /// Mirrors with more structs than this live in the LARGE slot.
    pub large_structs: u64,
    /// D-093.2: a frame whose estimate predicts more than this many ms of apply at 1×
    /// ([predicted_apply_ms]) is applied in LARGE (or quarantine), and its document moves there
    /// (`YJS_LARGE_FRAME_MS`, default 25).
    pub large_frame_ms: f64,
    pub quarantine_for: Duration,
    pub idle_drop: Duration,
    /// Idle mirrors are dropped after this under memory pressure.
    pub idle_drop_pressure: Duration,

    // Round-4 limits (L0): transport, sockets, documents, presence, history; each has an env var in `Config`.
    pub reader_max_message_bytes: usize,
    pub ws_read_buffer_bytes: usize,
    pub ws_fragment_bytes: usize,
    pub socket_overhead_bytes: u64,
    pub partial_free_bytes: u64,
    pub partial_budget_bytes: u64,
    pub partial_ip_bytes: u64,
    pub stall_min_bytes: u64,
    pub stall_window: Duration,
    pub partial_max_lifetime: Duration,
    pub partial_evict_age: Duration,
    /// D-134.1 `YJS_PARTIAL_PROGRESS_FLOOR_BYTES_PER_S`.
    pub partial_progress_floor: u64,
    pub max_sockets_per_ip: usize,
    pub max_sockets_per_identity: usize,
    pub max_sockets_per_project: usize,
    pub reader_missing_docs: usize,
    pub writer_missing_docs: usize,
    pub max_docs_per_identity: usize,
    pub max_docs_per_shared_identity: usize,
    pub max_live_docs: usize,
    pub doc_overhead_bytes: u64,
    pub doc_fair_share_div: usize,
    pub doc_headroom_pct: usize,
    pub doc_light_user_docs: usize,
    pub presence_coalesce_above: usize,
    pub presence_flush_every: Duration,
    pub inflight_ledger_weight: u64,
    pub history_queue_max: usize,
    /// `YJS_HISTORY_QUEUE_MAX_BYTES` (D-135).
    pub history_queue_max_bytes: usize,
    /// `YJS_HISTORY_PROCESS_MAX_BYTES` (D-209).
    pub history_process_max_bytes: usize,
    /// `YJS_BINARY_FRAME_FACTOR` (D-216, D-222): ledger charge factor of a binary frame.
    pub binary_frame_factor: u64,
    /// Largest frame (bytes) that rides the small-frame lane (D-219).
    pub small_frame_bytes: u64,
    /// The small lane's share divisor of the apply capacity (D-219).
    pub small_lane_div: u64,
    /// Frames a socket may hold in the fair mailbox (D-217).
    pub fair_mailbox: u64,
    /// Apply slots a doc may hold at once (D-218).
    pub fair_slots: u64,
    /// `YJS_SHED_LAG_MS` (D-220) as f64; 0 is off.
    pub shed_lag_ms: f64,
    /// How long lag must hold before shedding starts (D-220).
    pub shed_lag_hold: Duration,
    /// How often the lag probe runs (D-220).
    pub lag_probe_every: Duration,

    /// What a v2 update frame charges the session and identity budgets (`YJS_V2_CHARGE`, D-068.3).
    pub v2_charge: V2Charge,
}

impl Limits {
    /// The defaults and `Config`'s hooks, then the `YJS_TEST_LIMITS` overrides (C8, Rust only).
    pub fn from_config(config: &Config) -> Limits {
        let mut limits = Limits::defaults(config);
        // D-126 (amends D-117.2): frames in flight are charged `weight` x, so the process cap is at most budget / (2 x weight).
        limits.process_inflight_bytes = limits.process_inflight_bytes.min(limits.memory_budget_bytes / limits.inflight_ledger_weight.max(1).saturating_mul(2));
        limits.apply_overrides(&config.yjs_test_limits);
        limits
    }

    /// Apply comma-separated `field=value` pairs (C8): `field` is a `Limits` field name; `value`
    /// is all ASCII digits after trimming (D-022), read in milliseconds for a `Duration` and as
    /// that number for an `f64`. Unknown fields and bad values are ignored.
    pub fn apply_overrides(&mut self, spec: &str) {
        for pair in spec.split(',') {
            let Some((field, value)) = pair.split_once('=') else { continue };
            let (field, value) = (js_trim(field), js_trim(value));
            if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
                continue;
            }
            let Ok(n) = value.parse::<u64>() else { continue };
            let ms = Duration::from_millis(n);
            let float = n as f64;
            match field {
                "max_message_bytes" => set(&mut self.max_message_bytes, usize::try_from(n)),
                "sync_buffer_bytes" => self.sync_buffer_bytes = n,
                "restore_window" => self.restore_window = ms,
                "max_restores" => set(&mut self.max_restores, usize::try_from(n)),
                "max_awareness_bytes" => set(&mut self.max_awareness_bytes, usize::try_from(n)),
                "saved_seq_sessions" => set(&mut self.saved_seq_sessions, usize::try_from(n)),
                "saved_seq_docs" => set(&mut self.saved_seq_docs, usize::try_from(n)),
                "max_new_struct_clients" => set(&mut self.max_new_struct_clients, usize::try_from(n)),
                "max_claims_per_session" => set(&mut self.max_claims_per_session, usize::try_from(n)),
                "slow_update" => self.slow_update = ms,
                "max_new_structs" => self.max_new_structs = n,
                "max_new_ranges" => self.max_new_ranges = n,
                "max_bytes_moved" => self.max_bytes_moved = n,
                "max_covered" => self.max_covered = n,
                "max_integration_steps" => self.max_integration_steps = n,
                "max_merge_moves" => self.max_merge_moves = n,
                "session_capacity_ms" => self.session_capacity_ms = float,
                "session_refill_ms" => self.session_refill_ms = float,
                "identity_capacity_ms" => self.identity_capacity_ms = float,
                "identity_refill_ms" => self.identity_refill_ms = float,
                "process_capacity_ms" => self.process_capacity_ms = float,
                "process_refill_ms" => self.process_refill_ms = float,
                "process_spend_window" => self.process_spend_window = ms,
                "refusals_to_stop" => set(&mut self.refusals_to_stop, u32::try_from(n)),
                "refusal_window" => self.refusal_window = ms,
                "kills_to_cooldown" => set(&mut self.kills_to_cooldown, u32::try_from(n)),
                "kill_window" => self.kill_window = ms,
                "kill_cooldown" => self.kill_cooldown = ms,
                "bucket_idle_drop" => self.bucket_idle_drop = ms,
                "bytes_per_struct" => self.bytes_per_struct = n,
                "soft_structs" => self.soft_structs = n,
                "hard_structs" => self.hard_structs = n,
                "memory_budget_bytes" => self.memory_budget_bytes = n,
                "compact_quiet" => self.compact_quiet = ms,
                "compact_interval" => self.compact_interval = ms,
                "reset_window" => self.reset_window = ms,
                "reset_keys" => set(&mut self.reset_keys, usize::try_from(n)),
                "socket_inflight_bytes" => self.socket_inflight_bytes = n,
                "doc_inflight_bytes" => self.doc_inflight_bytes = n,
                "process_inflight_bytes" => self.process_inflight_bytes = n,
                "awareness_burst_bytes" => self.awareness_burst_bytes = n,
                "awareness_refill_bytes" => self.awareness_refill_bytes = n,
                "reader_ip_burst" => self.reader_ip_burst = n,
                "reader_ip_refill_per_s" => self.reader_ip_refill_per_s = n,
                "reader_pool_pct" => self.reader_pool_pct = n.min(100),
                "close_timeout" => self.close_timeout = ms,
                "shutdown_guard_wait" => self.shutdown_guard_wait = ms,
                "apply_workers" => set(&mut self.apply_workers, usize::try_from(n)),
                "apply_deadline" => self.apply_deadline = ms,
                "job_deadline" => self.job_deadline = ms,
                "load_deadline" => self.load_deadline = ms,
                "large_structs" => self.large_structs = n,
                "large_frame_ms" => self.large_frame_ms = float,
                "quarantine_for" => self.quarantine_for = ms,
                "idle_drop" => self.idle_drop = ms,
                "idle_drop_pressure" => self.idle_drop_pressure = ms,
                "reader_max_message_bytes" => set(&mut self.reader_max_message_bytes, usize::try_from(n)),
                "ws_read_buffer_bytes" => set(&mut self.ws_read_buffer_bytes, usize::try_from(n)),
                "ws_fragment_bytes" => set(&mut self.ws_fragment_bytes, usize::try_from(n)),
                "socket_overhead_bytes" => self.socket_overhead_bytes = n,
                "partial_free_bytes" => self.partial_free_bytes = n,
                "partial_budget_bytes" => self.partial_budget_bytes = n,
                "partial_ip_bytes" => self.partial_ip_bytes = n,
                "stall_min_bytes" => self.stall_min_bytes = n,
                "stall_window" => self.stall_window = ms,
                "partial_max_lifetime" => self.partial_max_lifetime = ms,
                "partial_evict_age" => self.partial_evict_age = ms,
                "partial_progress_floor" => self.partial_progress_floor = n,
                "max_sockets_per_ip" => set(&mut self.max_sockets_per_ip, usize::try_from(n)),
                "max_sockets_per_identity" => set(&mut self.max_sockets_per_identity, usize::try_from(n)),
                "max_sockets_per_project" => set(&mut self.max_sockets_per_project, usize::try_from(n)),
                "reader_missing_docs" => set(&mut self.reader_missing_docs, usize::try_from(n)),
                "writer_missing_docs" => set(&mut self.writer_missing_docs, usize::try_from(n)),
                "max_docs_per_identity" => set(&mut self.max_docs_per_identity, usize::try_from(n)),
                "max_docs_per_shared_identity" => set(&mut self.max_docs_per_shared_identity, usize::try_from(n)),
                "max_live_docs" => set(&mut self.max_live_docs, usize::try_from(n)),
                "doc_overhead_bytes" => self.doc_overhead_bytes = n,
                "doc_fair_share_div" => set(&mut self.doc_fair_share_div, usize::try_from(n)),
                "doc_headroom_pct" => self.doc_headroom_pct = usize::try_from(n).unwrap_or(100).min(100),
                "doc_light_user_docs" => set(&mut self.doc_light_user_docs, usize::try_from(n)),
                "presence_coalesce_above" => set(&mut self.presence_coalesce_above, usize::try_from(n)),
                "presence_flush_every" => self.presence_flush_every = ms,
                "inflight_ledger_weight" => self.inflight_ledger_weight = n,
                "history_queue_max" => set(&mut self.history_queue_max, usize::try_from(n)),
                "history_queue_max_bytes" => set(&mut self.history_queue_max_bytes, usize::try_from(n)),
                "history_process_max_bytes" => set(&mut self.history_process_max_bytes, usize::try_from(n)),
                "binary_frame_factor" => self.binary_frame_factor = n,
                "small_frame_bytes" => self.small_frame_bytes = n,
                "small_lane_div" => self.small_lane_div = n,
                "fair_mailbox" => self.fair_mailbox = n,
                "fair_slots" => self.fair_slots = n,
                "shed_lag_ms" => self.shed_lag_ms = float,
                "shed_lag_hold" => self.shed_lag_hold = ms,
                "lag_probe_every" => self.lag_probe_every = ms,
                _ => {}
            }
        }
    }

    fn defaults(config: &Config) -> Limits {
        let cores = config.process_budget_cores() as f64;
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
            slow_update: Duration::from_secs(1),

            max_new_structs: 150_000,
            max_new_ranges: 250_000,
            // EST-1 (chunked block list): 125 ms / 25.2 ps per byte (inFrameDeleteSplits 50k),
            // floored to 2 digits; ≥ 2 × honest 7.9e8 (replace-all 10,000).
            max_bytes_moved: 4_900_000_000,
            // EST-1: 125 ms / 72.5 ns per covered block (wideDelete), floored to 2 digits.
            max_covered: 1_700_000,
            // C2: 125 ms / 116 ns per step (rightNullEarlyOrigin), floored to 2 digits.
            max_integration_steps: 1_000_000,
            // EST-1: 125 ms / 0.682 ns per move (select-all delete 100k), floored to 2 digits;
            // ≥ 2 × honest 7.3e6 (replace-all 9,000 on 30k edits).
            max_merge_moves: 180_000_000,

            session_capacity_ms: 2_000.0,
            session_refill_ms: 200.0,
            identity_capacity_ms: 6_000.0,
            identity_refill_ms: 600.0,
            // D-070: per core, times the cores: D-093.3's 2,000 ms capacity, Phase C's 700 ms/s refill.
            process_capacity_ms: PROCESS_CAPACITY_PER_CORE_MS * cores,
            process_refill_ms: PROCESS_REFILL_PER_CORE_MS * cores,
            process_spend_window: Duration::from_secs(10),
            refusals_to_stop: 3,
            refusal_window: Duration::from_secs(5 * 60),
            kills_to_cooldown: 2,
            kill_window: Duration::from_secs(5 * 60),
            kill_cooldown: Duration::from_secs(5 * 60),
            bucket_idle_drop: Duration::from_secs(10 * 60),

            // C5: yrs heap per struct minus text, worst of 200k, 500k and 1M structs (EST-1:
            // 190.5 B with the chunked block list, rounded up).
            bytes_per_struct: 191,
            // C4: 3 × and 5 × V2_MAX = 200,221 structs (C3: the largest whole-state frame
            // within 8 MiB of JSON).
            soft_structs: 600_663,
            hard_structs: 1_001_105,
            memory_budget_bytes: config.yjs_memory_budget_mb.saturating_mul(1024 * 1024),
            compact_quiet: Duration::from_secs(5),
            compact_interval: Duration::from_secs(10 * 60),

            reset_window: Duration::from_secs(10),
            reset_keys: 10_000,

            socket_inflight_bytes: config.yjs_socket_inflight_bytes,
            doc_inflight_bytes: config.yjs_doc_inflight_bytes,
            process_inflight_bytes: config.yjs_process_inflight_bytes,
            awareness_burst_bytes: config.yjs_awareness_burst_bytes,
            awareness_refill_bytes: config.yjs_awareness_refill_bytes,
            reader_ip_burst: config.yjs_reader_ip_burst,
            reader_ip_refill_per_s: config.yjs_reader_ip_refill_per_s,
            reader_pool_pct: config.yjs_reader_pool_pct,
            close_timeout: Duration::from_secs(30),
            shutdown_guard_wait: Duration::from_secs(1),

            apply_workers: config.apply_workers(),
            // D-082.1: 600 ms by default (`YJS_APPLY_DEADLINE_MS`): C7 needs 4 × the largest honest
            // apply at 4 × slowdown (142 ms) = 569 ms; was 2,000 ms (D-068.1), Phase C's 250 ms before.
            apply_deadline: config.yjs_apply_deadline,
            job_deadline: Duration::from_secs(2),
            load_deadline: Duration::from_secs(30),
            large_structs: 500_000,
            large_frame_ms: config.yjs_large_frame_ms as f64,
            quarantine_for: Duration::from_secs(10 * 60),
            idle_drop: Duration::from_secs(10 * 60),
            idle_drop_pressure: Duration::from_secs(30),


            reader_max_message_bytes: config.yjs_reader_max_message_bytes,
            ws_read_buffer_bytes: config.yjs_ws_read_buffer_bytes,
            ws_fragment_bytes: config.yjs_ws_fragment_bytes,
            socket_overhead_bytes: config.yjs_socket_overhead_bytes,
            partial_free_bytes: config.yjs_partial_free_bytes,
            partial_budget_bytes: config.yjs_partial_budget_bytes,
            partial_ip_bytes: config.yjs_partial_ip_bytes,
            stall_min_bytes: config.yjs_stall_min_bytes,
            stall_window: config.yjs_stall_ms,
            partial_max_lifetime: config.yjs_partial_max_ms,
            partial_evict_age: config.yjs_partial_evict_age_ms,
            partial_progress_floor: config.yjs_partial_progress_floor_bytes_per_s,
            max_sockets_per_ip: config.yjs_max_sockets_per_ip,
            max_sockets_per_identity: config.yjs_max_sockets_per_identity,
            max_sockets_per_project: config.yjs_max_sockets_per_project,
            reader_missing_docs: config.yjs_reader_missing_docs,
            writer_missing_docs: config.yjs_writer_missing_docs,
            max_docs_per_identity: config.yjs_max_docs_per_identity,
            max_docs_per_shared_identity: config.yjs_max_docs_per_shared_identity,
            max_live_docs: config.yjs_max_live_docs,
            doc_overhead_bytes: config.yjs_doc_overhead_bytes,
            doc_fair_share_div: config.yjs_doc_fair_share_div,
            doc_headroom_pct: usize::try_from(config.yjs_doc_headroom_pct).unwrap_or(100),
            doc_light_user_docs: config.yjs_doc_light_user_docs,
            presence_coalesce_above: config.yjs_presence_coalesce_above,
            presence_flush_every: config.yjs_presence_flush_ms,
            inflight_ledger_weight: config.yjs_inflight_ledger_weight,
            history_queue_max: config.yjs_history_queue_max,
            history_queue_max_bytes: config.yjs_history_queue_max_bytes,
            history_process_max_bytes: config.yjs_history_process_max_bytes,
            binary_frame_factor: config.yjs_binary_frame_factor,
            small_frame_bytes: 65_536,
            small_lane_div: 8,
            fair_mailbox: 1,
            fair_slots: 1,
            shed_lag_ms: config.yjs_shed_lag_ms as f64,
            shed_lag_hold: Duration::from_millis(2_000),
            lag_probe_every: Duration::from_millis(20),

            v2_charge: config.yjs_v2_charge,
        }
    }
}

/// Store a converted override; a value that does not fit the field's type is ignored.
fn set<T, E>(slot: &mut T, v: Result<T, E>) {
    if let Ok(v) = v {
        *slot = v;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn limits(spec: &str) -> Limits {
        let map: HashMap<String, String> = [("YJS_TEST_LIMITS".to_string(), spec.to_string())].into();
        let config = Config::from_lookup(move |k| map.get(k).cloned()).unwrap();
        Limits::from_config(&config)
    }

    #[test]
    fn default_is_empty_and_changes_nothing() {
        let config = Config::from_lookup(|_| None).unwrap();
        assert_eq!(config.yjs_test_limits, "");
        let (a, b) = (Limits::from_config(&config), limits(""));
        assert_eq!(format!("{a:?}"), format!("{b:?}"));
    }

    #[test]
    fn good_pairs_apply_by_type() {
        let l = limits(
            "max_new_structs=5,apply_deadline=40,session_capacity_ms=300,max_restores=2,\
             refusals_to_stop=1,max_message_bytes=1024",
        );
        assert_eq!(l.max_new_structs, 5);
        assert_eq!(l.apply_deadline, Duration::from_millis(40));
        assert_eq!(l.session_capacity_ms, 300.0);
        assert_eq!(l.max_restores, 2);
        assert_eq!(l.refusals_to_stop, 1);
        assert_eq!(l.max_message_bytes, 1024);
        // Untouched fields keep their defaults.
        assert_eq!(l.max_covered, 1_700_000);
        assert_eq!(l.job_deadline, Duration::from_secs(2));
    }

    #[test]
    fn stage_d_defaults_and_overrides() {
        let l = limits("");
        // SWARM-PATCH(D5): the default factor is now 4 (D-222).
        assert_eq!((l.binary_frame_factor, l.small_frame_bytes, l.small_lane_div), (4, 65_536, 8));
        assert_eq!((l.fair_mailbox, l.fair_slots, l.shed_lag_ms), (1, 1, 0.0));
        assert_eq!((l.shed_lag_hold, l.lag_probe_every), (Duration::from_secs(2), Duration::from_millis(20)));
        let l = limits(
            "small_frame_bytes=0,small_lane_div=4,fair_mailbox=0,fair_slots=0,shed_lag_ms=25,shed_lag_hold=500,\
             lag_probe_every=5,binary_frame_factor=1",
        );
        assert_eq!((l.binary_frame_factor, l.small_frame_bytes, l.small_lane_div), (1, 0, 4));
        assert_eq!((l.fair_mailbox, l.fair_slots, l.shed_lag_ms), (0, 0, 25.0));
        assert_eq!((l.shed_lag_hold, l.lag_probe_every), (Duration::from_millis(500), Duration::from_millis(5)));
    }

    #[test]
    fn unknown_fields_are_ignored() {
        let base = limits("");
        let l = limits("nope=5,max_covered=9,=3,max_covered");
        assert_eq!(l.max_covered, 9);
        assert_eq!(l.max_new_structs, base.max_new_structs);
    }

    #[test]
    fn bad_values_are_ignored() {
        let base = limits("");
        for spec in [
            "max_new_structs=", "max_new_structs=-1", "max_new_structs=1.5", "max_new_structs=0x10",
            "max_new_structs=abc", "max_new_structs=99999999999999999999999", "refusals_to_stop=4294967296",
            "apply_deadline=1e3", "session_capacity_ms=NaN",
        ] {
            let l = limits(spec);
            assert_eq!(format!("{l:?}"), format!("{base:?}"), "{spec}");
        }
        // A bad pair does not stop the good ones around it.
        let l = limits("max_covered=x,max_new_ranges=7,max_new_structs=1_0,max_bytes_moved=8");
        assert_eq!((l.max_new_ranges, l.max_bytes_moved), (7, 8));
        assert_eq!(l.max_covered, base.max_covered);
        assert_eq!(l.max_new_structs, base.max_new_structs);
    }

    #[test]
    fn defaults_are_the_sources_numbers() {
        let l = limits("");
        assert_eq!((l.max_restores, l.restore_window, l.sync_buffer_bytes), (5, Duration::from_secs(10), 8 * 1024 * 1024));
        assert_eq!((l.max_new_struct_clients, l.max_claims_per_session, l.slow_update), (4, 8, Duration::from_secs(1)));
        assert_eq!((l.max_new_structs, l.max_new_ranges, l.max_covered), (150_000, 250_000, 1_700_000));
        assert_eq!((l.bytes_per_struct, l.soft_structs, l.hard_structs), (191, 600_663, 1_001_105));
        // EST-1: C2's limits on the chunked block list; D-082.1's 600 ms deadline.
        assert_eq!((l.max_integration_steps, l.max_merge_moves, l.reset_window), (1_000_000, 180_000_000, Duration::from_secs(10)));
        assert_eq!(l.max_bytes_moved, 4_900_000_000);
        assert_eq!((l.session_capacity_ms, l.session_refill_ms, l.identity_capacity_ms, l.identity_refill_ms), (2_000.0, 200.0, 6_000.0, 600.0));
        let cores = std::thread::available_parallelism().map_or(1, |n| n.get()) as f64;
        // D-093.3: 2,000 ms of capacity per core (was 10,000).
        assert_eq!((l.process_capacity_ms, l.process_refill_ms, l.process_spend_window), (2_000.0 * cores, 700.0 * cores, Duration::from_secs(10)));
        // D-093.2: 25 ms of predicted apply at 1×.
        assert_eq!(l.large_frame_ms, 25.0);
        assert_eq!((l.refusals_to_stop, l.refusal_window, l.bucket_idle_drop), (3, Duration::from_secs(300), Duration::from_secs(600)));
        assert_eq!((l.kills_to_cooldown, l.kill_window, l.kill_cooldown), (2, Duration::from_secs(300), Duration::from_secs(300)));
        assert_eq!((l.apply_deadline, l.saved_seq_sessions, l.saved_seq_docs), (Duration::from_millis(600), 100, 10_000));
        // D-068.2: the memory budget default is 1536 MiB.
        assert_eq!(l.memory_budget_bytes, 1536 * 1024 * 1024);
        // D-068.3: session and identity budgets charge the reduced part of a v2 frame.
        assert_eq!(l.v2_charge, V2Charge::Reduced);
        // Review fixes RF-00: frame memory, awareness refill and the socket deadlines.
        // D-126 (amends D-117.2): the process cap is min(256 MiB, budget / (2 x weight 8)) = 96 MiB at the default budget.
        assert_eq!((l.socket_inflight_bytes, l.doc_inflight_bytes, l.process_inflight_bytes), (16 << 20, 32 << 20, 96 << 20));
        assert_eq!((l.awareness_burst_bytes, l.awareness_refill_bytes), (8 << 20, 64 * 1024));
        assert_eq!((l.close_timeout, l.shutdown_guard_wait), (Duration::from_secs(30), Duration::from_secs(1)));
        assert_eq!(limits("slow_update=5").slow_update, Duration::from_millis(5));
    }

    // D-068: YJS_APPLY_DEADLINE_MS and YJS_V2_CHARGE feed Limits; YJS_TEST_LIMITS applies on top.
    #[test]
    fn d068_env_feeds_limits_and_test_limits_win() {
        let env = |pairs: &'static [(&'static str, &'static str)]| {
            let map: HashMap<String, String> = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
            Limits::from_config(&Config::from_lookup(move |k| map.get(k).cloned()).unwrap())
        };
        let l = env(&[("YJS_APPLY_DEADLINE_MS", "900"), ("YJS_V2_CHARGE", "full")]);
        assert_eq!((l.apply_deadline, l.v2_charge), (Duration::from_millis(900), V2Charge::Full));
        let l = env(&[("YJS_APPLY_DEADLINE_MS", "900"), ("YJS_TEST_LIMITS", "apply_deadline=40")]);
        assert_eq!(l.apply_deadline, Duration::from_millis(40));
    }

    // D-090: each env var feeds Limits; YJS_TEST_LIMITS wins.
    #[test]
    fn d090_env_feeds_limits() {
        let env = |pairs: &'static [(&'static str, &'static str)]| {
            let map: HashMap<String, String> = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
            Limits::from_config(&Config::from_lookup(move |k| map.get(k).cloned()).unwrap())
        };
        let l = env(&[
            ("YJS_SOCKET_INFLIGHT_BYTES", "1000"),
            ("YJS_DOC_INFLIGHT_BYTES", "4096"),
            ("YJS_PROCESS_INFLIGHT_BYTES", "9000"),
            ("YJS_AWARENESS_BURST_BYTES", "500"),
            ("YJS_AWARENESS_REFILL_BYTES", "50"),
        ]);
        assert_eq!((l.socket_inflight_bytes, l.doc_inflight_bytes, l.process_inflight_bytes), (1000, 4096, 9000));
        assert_eq!((l.awareness_burst_bytes, l.awareness_refill_bytes), (500, 50));
        let l = env(&[("YJS_DOC_INFLIGHT_BYTES", "bogus")]);
        assert_eq!(l.doc_inflight_bytes, 32 << 20);
        let l = env(&[("YJS_DOC_INFLIGHT_BYTES", "4096"), ("YJS_TEST_LIMITS", "doc_inflight_bytes=7")]);
        assert_eq!(l.doc_inflight_bytes, 7);
    }

    // D-126 (amends D-117.2): the process in-flight cap defaults to min(configured, memory budget / (2 x weight));
    // an explicit YJS_PROCESS_INFLIGHT_BYTES wins only when smaller; YJS_TEST_LIMITS still wins.
    #[test]
    fn d126_process_inflight_cap_is_budget_over_twice_the_weight() {
        let env = |pairs: &'static [(&'static str, &'static str)]| {
            let map: HashMap<String, String> = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
            Limits::from_config(&Config::from_lookup(move |k| map.get(k).cloned()).unwrap())
        };
        assert_eq!(env(&[("YJS_MEMORY_BUDGET_MB", "64")]).process_inflight_bytes, 4 << 20);
        assert_eq!(env(&[]).process_inflight_bytes, 96 << 20);
        // The cap follows the weight: weight 4 -> budget / 8.
        assert_eq!(env(&[("YJS_INFLIGHT_LEDGER_WEIGHT", "4")]).process_inflight_bytes, (1536 << 20) / 8);
        assert_eq!(env(&[("YJS_MEMORY_BUDGET_MB", "64"), ("YJS_PROCESS_INFLIGHT_BYTES", "1000")]).process_inflight_bytes, 1000);
        assert_eq!(env(&[("YJS_MEMORY_BUDGET_MB", "64"), ("YJS_PROCESS_INFLIGHT_BYTES", "104857600")]).process_inflight_bytes, 4 << 20);
        let l = env(&[("YJS_MEMORY_BUDGET_MB", "64"), ("YJS_TEST_LIMITS", "process_inflight_bytes=33554432")]);
        assert_eq!(l.process_inflight_bytes, 32 << 20);
    }

    // D-070: the process bucket's per-core numbers times the cores (D-093.3: 2,000 ms capacity per core).
    #[test]
    fn d070_process_budget_scales_with_cores() {
        let env = |pairs: &[(&str, &str)]| {
            let map: HashMap<String, String> = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
            Limits::from_config(&Config::from_lookup(move |k| map.get(k).cloned()).unwrap())
        };
        let cores = std::thread::available_parallelism().map_or(1, |n| n.get()) as f64;
        let l = env(&[]);
        assert_eq!((l.process_capacity_ms, l.process_refill_ms), (2_000.0 * cores, 700.0 * cores));
        let l = env(&[("YJS_PROCESS_BUDGET_CORES", "4")]);
        assert_eq!((l.process_capacity_ms, l.process_refill_ms), (8_000.0, 2_800.0));
        for bad in ["0", "x", "-2", "1.5"] {
            let l = env(&[("YJS_PROCESS_BUDGET_CORES", bad)]);
            assert_eq!((l.process_capacity_ms, l.process_refill_ms), (2_000.0 * cores, 700.0 * cores), "{bad}");
        }
        let l = env(&[("YJS_PROCESS_BUDGET_CORES", "4"), ("YJS_TEST_LIMITS", "process_capacity_ms=5,process_refill_ms=3")]);
        assert_eq!((l.process_capacity_ms, l.process_refill_ms), (5.0, 3.0));
    }

    // D-093.2: YJS_LARGE_FRAME_MS (D-022/D-090: an integer >= 1, else the default) and the override.
    #[test]
    fn d093_large_frame_ms_env_and_override() {
        let env = |pairs: &[(&str, &str)]| {
            let map: HashMap<String, String> = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
            Limits::from_config(&Config::from_lookup(move |k| map.get(k).cloned()).unwrap())
        };
        assert_eq!(env(&[]).large_frame_ms, 25.0);
        assert_eq!(env(&[("YJS_LARGE_FRAME_MS", " 40 ")]).large_frame_ms, 40.0);
        for bad in ["", "0", "x", "-2", "1.5"] {
            assert_eq!(env(&[("YJS_LARGE_FRAME_MS", bad)]).large_frame_ms, 25.0, "{bad}");
        }
        assert_eq!(env(&[("YJS_TEST_LIMITS", "large_frame_ms=7")]).large_frame_ms, 7.0);
    }

    // D-093.2: an estimate's predicted apply is its costliest term at that term's k; each limit is
    // 125 ms of its own term.
    #[test]
    fn d093_predicted_apply_ms() {
        use crate::ws::cost::CostReport;
        let l = limits("");
        assert_eq!(predicted_apply_ms(&CostReport::default()), 0.0);
        let at = |r: CostReport| predicted_apply_ms(&r);
        let near = |got: f64, want: f64| assert!((got - want).abs() < 0.5, "{got} vs {want}");
        near(at(CostReport { merge_moves: l.max_merge_moves, ..Default::default() }), 122.8);
        near(at(CostReport { bytes_moved: l.max_bytes_moved, ..Default::default() }), 123.5);
        near(at(CostReport { covered: l.max_covered, ..Default::default() }), 123.3);
        near(at(CostReport { integration_steps: l.max_integration_steps, ..Default::default() }), 116.0);
        // mergePairs(150k)'s 150k structs and about 2/3 of max_merge_moves: well over 25 ms.
        assert!(at(CostReport { new_structs: 150_000, merge_moves: 120_000_000, ..Default::default() }) > l.large_frame_ms);
        // A keystroke: far under.
        assert!(at(CostReport { new_structs: 1, integration_steps: 1, ..Default::default() }) < 0.01);
        // The largest of the terms, not their sum.
        near(at(CostReport { new_structs: 10_000, new_ranges: 10_000, ..Default::default() }), 10.83);
    }

    #[test]
    fn whitespace_around_pairs_is_trimmed() {
        let l = limits(" max_covered = 12 , kill_window=1000 ");
        assert_eq!(l.max_covered, 12);
        assert_eq!(l.kill_window, Duration::from_millis(1000));
    }
    // L0: the round-4 fields default to the former constants and take YJS_TEST_LIMITS overrides by name.
    #[test]
    fn l0_round4_fields_default_and_override() {
        let l = Limits::from_config(&Config::from_lookup(|_| None).unwrap());
        assert_eq!(l.reader_max_message_bytes, 256 * 1024);
        assert_eq!(l.ws_fragment_bytes, 32 * 1024);
        assert_eq!(l.stall_window, Duration::from_secs(30));
        assert_eq!(l.partial_max_lifetime, Duration::from_millis(120_000));
        assert_eq!(l.max_live_docs, 2_000);
        assert_eq!(l.presence_flush_every, Duration::from_millis(250));
        assert_eq!(l.inflight_ledger_weight, 8);
        assert_eq!(l.history_queue_max, 64);
        let mut m = l.clone();
        m.apply_overrides(
            "reader_max_message_bytes=1,ws_read_buffer_bytes=2,ws_fragment_bytes=3,socket_overhead_bytes=4,\
             partial_free_bytes=5,partial_budget_bytes=6,partial_ip_bytes=7,stall_min_bytes=8,stall_window=9,\
             partial_max_lifetime=10,partial_evict_age=11,max_sockets_per_ip=12,max_sockets_per_identity=13,\
             max_sockets_per_project=14,reader_missing_docs=15,writer_missing_docs=16,max_docs_per_identity=17,\
             max_docs_per_shared_identity=18,max_live_docs=19,doc_overhead_bytes=20,doc_fair_share_div=21,\
             doc_headroom_pct=500,doc_light_user_docs=23,presence_coalesce_above=24,presence_flush_every=25,\
             inflight_ledger_weight=26,history_queue_max=27",
        );
        assert_eq!((m.reader_max_message_bytes, m.ws_read_buffer_bytes, m.ws_fragment_bytes), (1, 2, 3));
        assert_eq!((m.socket_overhead_bytes, m.partial_free_bytes, m.partial_budget_bytes, m.partial_ip_bytes), (4, 5, 6, 7));
        assert_eq!((m.stall_min_bytes, m.stall_window), (8, Duration::from_millis(9)));
        assert_eq!((m.partial_max_lifetime, m.partial_evict_age), (Duration::from_millis(10), Duration::from_millis(11)));
        assert_eq!((m.max_sockets_per_ip, m.max_sockets_per_identity, m.max_sockets_per_project), (12, 13, 14));
        assert_eq!((m.reader_missing_docs, m.writer_missing_docs), (15, 16));
        assert_eq!((m.max_docs_per_identity, m.max_docs_per_shared_identity, m.max_live_docs), (17, 18, 19));
        assert_eq!((m.doc_overhead_bytes, m.doc_fair_share_div, m.doc_headroom_pct, m.doc_light_user_docs), (20, 21, 100, 23));
        assert_eq!((m.presence_coalesce_above, m.presence_flush_every), (24, Duration::from_millis(25)));
        assert_eq!((m.inflight_ledger_weight, m.history_queue_max), (26, 27));
    }
}
