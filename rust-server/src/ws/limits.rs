//! Every number of the WebSocket protections, the deadlines and the test overrides (D-055).
//! rust-server/docs/ws-limits.md gives the measurement and the margin behind each calibrated one
//! (C1-C7, EST-1); `YJS_*` variables reach them through `Config`.

use std::time::Duration;

use crate::config::{Config, V2Charge};
use crate::http::json::js_trim;

/// The process bucket per core (D-070 multiplies it by the cores): D-093.3's capacity shows
/// overload within about 2 s.
pub const PROCESS_CAPACITY_PER_CORE_MS: f64 = 2_000.0;
pub const PROCESS_REFILL_PER_CORE_MS: f64 = 700.0;
/// D-117.1: the default of `Limits::inflight_ledger_weight` (`YJS_INFLIGHT_LEDGER_WEIGHT`): a frame in flight is charged at this many times its bytes in the memory ledger
/// (parse, scan, reduce and estimate hold about 7x a frame's text).
pub const INFLIGHT_LEDGER_WEIGHT: u64 = 8;

/// D-093.2: the time per unit of each cost term at 1×, from the calibration that sized its limit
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

/// The type of a limit: how a `YJS_TEST_LIMITS` number becomes its value.
trait Limit {
    /// Stores `n`; a value that does not fit the type is ignored.
    fn set(&mut self, n: u64);
}

impl Limit for u64 {
    fn set(&mut self, n: u64) {
        *self = n;
    }
}

impl Limit for usize {
    fn set(&mut self, n: u64) {
        *self = usize::try_from(n).unwrap_or(*self);
    }
}

impl Limit for u32 {
    fn set(&mut self, n: u64) {
        *self = u32::try_from(n).unwrap_or(*self);
    }
}

impl Limit for f64 {
    fn set(&mut self, n: u64) {
        *self = n as f64;
    }
}

impl Limit for Duration {
    /// In milliseconds.
    fn set(&mut self, n: u64) {
        *self = Duration::from_millis(n);
    }
}

impl Limit for V2Charge {
    /// Not a number: set by `YJS_V2_CHARGE` only.
    fn set(&mut self, _: u64) {}
}

/// From one `field: type = default` line per limit: the struct, its defaults and the overrides by
/// field name.
macro_rules! limits {
    ($config:ident: $($(#[$doc:meta])* $field:ident: $type:ty = $default:expr,)*) => {
        #[derive(Debug, Clone)]
        pub struct Limits {
            $($(#[$doc])* pub $field: $type,)*
        }

        impl Limits {
            fn defaults($config: &Config) -> Limits {
                Limits { $($field: $default,)* }
            }

            /// Overrides the limit named `field`; an unknown name is ignored.
            fn set(&mut self, field: &str, n: u64) {
                match field {
                    $(stringify!($field) => self.$field.set(n),)*
                    _ => {}
                }
            }
        }
    };
}

limits! { config:
    // Protocol.
    /// The largest message.
    max_message_bytes: usize = 8 * 1024 * 1024,
    /// Queued bytes past which a socket is closed 1013 (`YJS_SYNC_BUFFER_BYTES`).
    sync_buffer_bytes: u64 = config.yjs_sync_buffer_bytes,
    /// Restores are counted over this window (`YJS_RESTORE_WINDOW_MS`).
    restore_window: Duration = config.yjs_restore_window,
    /// Restores within the window that trigger 1013.
    max_restores: usize = 5,
    /// Larger awareness frames are dropped (D-056).
    max_awareness_bytes: usize = 64 * 1024,
    /// Sessions kept per doc key and doc keys kept in `SavedSeqs`.
    saved_seq_sessions: usize = 100,
    saved_seq_docs: usize = 10_000,

    // Validation and ownership.
    max_new_struct_clients: usize = 4,
    max_claims_per_session: usize = 8,
    /// One frame's parse, checks and apply slower than this is logged, with `session_tag`.
    slow_update: Duration = Duration::from_secs(1),

    // Cost (ws-limits.md, C1-C2). The estimator's limits are 125 ms / k, floored to 2 digits, on
    // the chunked block list (EST-1), and at least 2 × the largest honest frame. The counts are
    // D-066.1's.
    max_new_structs: u64 = 150_000,
    max_new_ranges: u64 = 250_000,
    /// 25.2 ps per byte (inFrameDeleteSplits 50k); honest 7.9e8 (replace-all 10,000).
    max_bytes_moved: u64 = 4_900_000_000,
    /// 72.5 ns per covered block (wideDelete).
    max_covered: u64 = 1_700_000,
    /// 116 ns per step (rightNullEarlyOrigin).
    max_integration_steps: u64 = 1_000_000,
    /// 0.682 ns per move (select-all delete 100k); honest 7.3e6 (replace-all 9,000 on 30k edits).
    max_merge_moves: u64 = 180_000_000,

    // Budgets: capacity in ms, refill in ms per second. C6 checks honest typing against them.
    session_capacity_ms: f64 = 2_000.0,
    session_refill_ms: f64 = 200.0,
    identity_capacity_ms: f64 = 6_000.0,
    identity_refill_ms: f64 = 600.0,
    process_capacity_ms: f64 = PROCESS_CAPACITY_PER_CORE_MS * config.process_budget_cores() as f64,
    process_refill_ms: f64 = PROCESS_REFILL_PER_CORE_MS * config.process_budget_cores() as f64,
    /// The process bucket refuses the identity with the largest spend over this window.
    process_spend_window: Duration = Duration::from_secs(10),
    /// Refusals of one session within `refusal_window` that turn 1013 into 1008.
    refusals_to_stop: u32 = 3,
    refusal_window: Duration = Duration::from_secs(5 * 60),
    /// Kills by one identity within `kill_window` that start a cooldown.
    kills_to_cooldown: u32 = 2,
    kill_window: Duration = Duration::from_secs(5 * 60),
    kill_cooldown: Duration = Duration::from_secs(5 * 60),
    bucket_idle_drop: Duration = Duration::from_secs(10 * 60),

    // Ceilings (ws-limits.md, C3-C5).
    /// B_STRUCT: yrs heap per struct minus text, worst of 200k, 500k and 1M structs (190.5 B).
    bytes_per_struct: u64 = 191,
    /// SOFT and HARD: 3 × and 5 × V2_MAX = 200,221 structs, the largest whole-state frame within
    /// 8 MiB of JSON.
    soft_structs: u64 = 600_663,
    hard_structs: u64 = 1_001_105,
    memory_budget_bytes: u64 = config.yjs_memory_budget_mb.saturating_mul(1024 * 1024),
    /// Compaction waits for this long without an apply.
    compact_quiet: Duration = Duration::from_secs(5),
    /// At most one compaction per doc key per this interval.
    compact_interval: Duration = Duration::from_secs(10 * 60),

    // Refusals.
    /// A second reset of one doc key within this window refuses the sender only.
    reset_window: Duration = Duration::from_secs(10),
    /// Doc keys remembered for `reset_window`, the oldest dropped first.
    reset_keys: usize = 10_000,

    // Frame memory and socket deadlines.
    /// Bytes of frames queued or in process, per socket, per document and per process.
    socket_inflight_bytes: u64 = config.yjs_socket_inflight_bytes,
    doc_inflight_bytes: u64 = config.yjs_doc_inflight_bytes,
    process_inflight_bytes: u64 = config.yjs_process_inflight_bytes,
    /// Awareness bytes a socket may send in a burst, and refilled per second.
    awareness_burst_bytes: u64 = config.yjs_awareness_burst_bytes,
    awareness_refill_bytes: u64 = config.yjs_awareness_refill_bytes,
    /// D-094 (amended): reader connects per client IP in a burst, and refilled per second.
    reader_ip_burst: u64 = config.yjs_reader_ip_burst,
    reader_ip_refill_per_s: u64 = config.yjs_reader_ip_refill_per_s,
    /// D-094: the reader pool's share of the process bucket's capacity and refill, in percent.
    reader_pool_pct: u64 = config.yjs_reader_pool_pct,
    /// A socket that does not finish its close handshake within this is dropped.
    close_timeout: Duration = Duration::from_secs(30),
    /// How long shutdown waits for the guard.
    shutdown_guard_wait: Duration = Duration::from_secs(1),

    // Apply process pool.
    apply_workers: usize = config.apply_workers(),
    /// `YJS_APPLY_DEADLINE_MS`. The default is 600 ms (D-082.1): 4 × the largest honest apply at
    /// 4 × slowdown (142 ms) is 569 ms.
    apply_deadline: Duration = config.yjs_apply_deadline,
    job_deadline: Duration = Duration::from_secs(2),
    load_deadline: Duration = Duration::from_secs(30),
    /// Mirrors with more structs than this live in the LARGE slot.
    large_structs: u64 = 500_000,
    /// D-093.2: a frame whose estimate predicts more than this many ms of apply at 1×
    /// ([predicted_apply_ms]) is applied in LARGE (or quarantine), and its document moves there
    /// (`YJS_LARGE_FRAME_MS`).
    large_frame_ms: f64 = config.yjs_large_frame_ms as f64,
    quarantine_for: Duration = Duration::from_secs(10 * 60),
    idle_drop: Duration = Duration::from_secs(10 * 60),
    /// Idle mirrors are dropped after this under memory pressure.
    idle_drop_pressure: Duration = Duration::from_secs(30),

    // Transport and sockets.
    reader_max_message_bytes: usize = config.yjs_reader_max_message_bytes,
    ws_read_buffer_bytes: usize = config.yjs_ws_read_buffer_bytes,
    ws_fragment_bytes: usize = config.yjs_ws_fragment_bytes,
    socket_overhead_bytes: u64 = config.yjs_socket_overhead_bytes,
    partial_free_bytes: u64 = config.yjs_partial_free_bytes,
    partial_budget_bytes: u64 = config.yjs_partial_budget_bytes,
    partial_ip_bytes: u64 = config.yjs_partial_ip_bytes,
    stall_min_bytes: u64 = config.yjs_stall_min_bytes,
    stall_window: Duration = config.yjs_stall_ms,
    partial_max_lifetime: Duration = config.yjs_partial_max_ms,
    partial_evict_age: Duration = config.yjs_partial_evict_age_ms,
    /// D-134.1 `YJS_PARTIAL_PROGRESS_FLOOR_BYTES_PER_S`.
    partial_progress_floor: u64 = config.yjs_partial_progress_floor_bytes_per_s,
    max_sockets_per_ip: usize = config.yjs_max_sockets_per_ip,
    max_sockets_per_identity: usize = config.yjs_max_sockets_per_identity,
    max_sockets_per_project: usize = config.yjs_max_sockets_per_project,

    // Documents, presence and history.
    reader_missing_docs: usize = config.yjs_reader_missing_docs,
    writer_missing_docs: usize = config.yjs_writer_missing_docs,
    max_docs_per_identity: usize = config.yjs_max_docs_per_identity,
    max_docs_per_shared_identity: usize = config.yjs_max_docs_per_shared_identity,
    max_live_docs: usize = config.yjs_max_live_docs,
    doc_overhead_bytes: u64 = config.yjs_doc_overhead_bytes,
    doc_fair_share_div: usize = config.yjs_doc_fair_share_div,
    doc_headroom_pct: usize = usize::try_from(config.yjs_doc_headroom_pct).unwrap_or(100),
    doc_light_user_docs: usize = config.yjs_doc_light_user_docs,
    presence_coalesce_above: usize = config.yjs_presence_coalesce_above,
    presence_flush_every: Duration = config.yjs_presence_flush_ms,
    inflight_ledger_weight: u64 = config.yjs_inflight_ledger_weight,
    history_queue_max: usize = config.yjs_history_queue_max,
    /// D-135.
    history_queue_max_bytes: usize = config.yjs_history_queue_max_bytes,
    /// D-209.
    history_process_max_bytes: usize = config.yjs_history_process_max_bytes,

    // Fairness and shedding.
    /// D-216, D-222: the in-flight charge factor of a binary frame.
    binary_frame_factor: u64 = config.yjs_binary_frame_factor,
    /// D-219: the largest frame that takes the small lane, and the lane's share (1/div) of the
    /// in-flight caps. 0 bytes turns the lane off.
    small_frame_bytes: u64 = 65_536,
    small_lane_div: u64 = 8,
    /// D-217, D-218: 1 serves the actor's mailbox and the apply slots round robin across
    /// identities; 0 is FIFO.
    fair_mailbox: u64 = 1,
    fair_slots: u64 = 1,
    /// D-220 `YJS_SHED_LAG_MS`; 0 is off.
    shed_lag_ms: f64 = config.yjs_shed_lag_ms as f64,
    /// How long lag must hold before shedding starts.
    shed_lag_hold: Duration = Duration::from_millis(2_000),
    /// How often the lag probe runs.
    lag_probe_every: Duration = Duration::from_millis(20),

    /// What a v2 update frame charges the session and identity budgets (`YJS_V2_CHARGE`, D-068.3).
    v2_charge: V2Charge = config.yjs_v2_charge,
}

impl Limits {
    /// The defaults and `Config`'s variables, then the `YJS_TEST_LIMITS` overrides.
    pub fn from_config(config: &Config) -> Limits {
        let mut limits = Limits::defaults(config);
        // D-126: frames in flight are charged `weight` x, so the process cap is at most budget / (2
        // x weight).
        limits.process_inflight_bytes = limits.process_inflight_bytes.min(limits.memory_budget_bytes / limits.inflight_ledger_weight.max(1).saturating_mul(2));
        limits.apply_overrides(&config.yjs_test_limits);
        limits
    }

    /// Apply comma-separated `field=value` pairs: `field` is a `Limits` field name; `value`
    /// is all ASCII digits after trimming (D-022), read in milliseconds for a `Duration` and as
    /// that number for an `f64`. Unknown fields and bad values are ignored.
    pub fn apply_overrides(&mut self, spec: &str) {
        for pair in spec.split(',') {
            let Some((field, value)) = pair.split_once('=') else { continue };
            let (field, value) = (js_trim(field), js_trim(value));
            if !value.bytes().all(|b| b.is_ascii_digit()) {
                continue;
            }
            // Empty and too large are errors here.
            let Ok(n) = value.parse::<u64>() else { continue };
            // A limit named `…_pct` is a percentage: at most 100.
            let percent = field.ends_with("_pct");
            self.set(field, if percent { n.min(100) } else { n });
        }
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
