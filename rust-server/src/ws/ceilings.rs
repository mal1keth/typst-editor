//! Size and memory ceilings (plan §3.4). Implemented by WS-11.
//!
//! No Phase C source (plan §8.2 R8): designed from the handover's "size ceilings" (SOFT and
//! HARD on structs and bytes, quiet-time compaction past SOFT, a process memory budget that
//! evicts idle documents, then refuses growth on the largest). Phase C measured bytes as journal
//! bytes; the Rust server keeps no journal (D-048), so the byte ceilings are the estimate of
//! `estimate_bytes` at the struct ceilings: a document is past SOFT (HARD) when it has more
//! structs than `soft_structs` (`hard_structs`), or when its estimate is larger than a document
//! of that many structs with no text would be (`2 × structs × B_STRUCT`), which catches a few
//! structs carrying a lot of text. "Past" is strict: a document exactly at a ceiling is under it.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use super::limits::{Limits, INFLIGHT_LEDGER_WEIGHT};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Growth {
    Ok,
    Soft,
    Hard,
}

/// Classify a document of `structs` structs and `est` estimated bytes.
pub fn classify(structs: u64, est: u64, limits: &Limits) -> Growth {
    let past = |ceiling: u64| structs > ceiling || est > estimate_bytes(ceiling, 0, limits);
    if past(limits.hard_structs) {
        Growth::Hard
    } else if past(limits.soft_structs) {
        Growth::Soft
    } else {
        Growth::Ok
    }
}

/// `2 × (structs × B_STRUCT + text_bytes)`; the caller adds the cached sync bytes.
pub fn estimate_bytes(structs: u64, text_bytes: u64, limits: &Limits) -> u64 {
    structs.saturating_mul(limits.bytes_per_struct).saturating_add(text_bytes).saturating_mul(2)
}

/// What the actor knows when its quiet timer fires (§3.4).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Quiet {
    /// Since the last update applied to the document.
    pub since_apply: Duration,
    pub dirty: bool,
    pub persist_in_flight: bool,
    /// Every open session acknowledged the document's current state.
    pub all_acknowledged: bool,
    /// Since this doc key was last compacted, if it was within memory.
    pub since_compaction: Option<Duration>,
}

/// Past SOFT, compact (Reset "Document compacted; reconnect") only at a quiet moment: no apply
/// for `compact_quiet`, not dirty, no persist in flight, every session acknowledged, and at most
/// once per `compact_interval` per doc key.
pub fn may_compact(growth: Growth, quiet: &Quiet, limits: &Limits) -> bool {
    growth != Growth::Ok
        && quiet.since_apply >= limits.compact_quiet
        && !quiet.dirty
        && !quiet.persist_in_flight
        && quiet.all_acknowledged
        && quiet.since_compaction.is_none_or(|t| t >= limits.compact_interval)
}

/// One live document as the memory ledger sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Usage {
    /// The document's estimate (`estimate_bytes` plus its cached sync bytes).
    pub bytes: u64,
    /// Open sockets on the document.
    pub sockets: usize,
    /// When its mirror last loaded or applied (`Mirror::last_used`); None with no mirror.
    pub mirror_used: Option<Instant>,
}

impl Usage {
    /// D-092: what the document holds in memory: its estimate, and the estimate again while an
    /// apply process holds its mirror (D-048's lockstep copy).
    pub fn total(&self) -> u64 {
        if self.mirror_used.is_some() {
            self.bytes.saturating_mul(2)
        } else {
            self.bytes
        }
    }
}

/// One step of the memory-pressure policy, in the order to take them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Relief {
    /// Unload a document with no sockets (flush, then drop it; the next open reloads it).
    Unload(u64),
    /// Drop a mirror idle past `idle_drop_pressure`; it reloads on the document's next frame.
    DropMirror(u64),
    /// Treat growth of this document, the largest left, as HARD (§3.5).
    RefuseGrowth(u64),
}

/// The memory-pressure policy (§3.4): over `budget`, first unload documents with no sockets,
/// then drop mirrors idle for `idle_after`, each largest first, until the total fits; if it
/// still does not fit, refuse growth on the largest document left. D-092: each document counts
/// with its mirror ([Usage::total]); unloading frees both, dropping a mirror frees its estimate.
pub fn relief(budget: u64, docs: &[(u64, Usage)], now: Instant, idle_after: Duration) -> Vec<Relief> {
    let mut total: u64 = docs.iter().map(|(_, u)| u.total()).fold(0, u64::saturating_add);
    let mut plan = Vec::new();
    if total <= budget {
        return plan;
    }
    let mut by_size: Vec<&(u64, Usage)> = docs.iter().collect();
    by_size.sort_by(|(da, a), (db, b)| b.bytes.cmp(&a.bytes).then(da.cmp(db)));
    for &&(doc, u) in by_size.iter().filter(|(_, u)| u.sockets == 0) {
        if total <= budget {
            return plan;
        }
        plan.push(Relief::Unload(doc));
        total = total.saturating_sub(u.total());
    }
    let idle = |u: &Usage| u.mirror_used.is_some_and(|t| now.saturating_duration_since(t) >= idle_after);
    for &&(doc, u) in by_size.iter().filter(|(_, u)| u.sockets > 0 && idle(u)) {
        if total <= budget {
            return plan;
        }
        plan.push(Relief::DropMirror(doc));
        total = total.saturating_sub(u.total() - u.bytes);
    }
    if total > budget {
        if let Some(&&(doc, _)) = by_size.iter().find(|(_, u)| u.sockets > 0) {
            plan.push(Relief::RefuseGrowth(doc));
        }
    }
    plan
}

/// Estimated bytes of every live document against `YJS_MEMORY_BUDGET_MB`, each counted again while
/// its mirror is loaded (D-092: `set_mirror_used` adds it, a None removes it). Clones share one
/// ledger; documents are keyed by their actor generation. The ledger also owns the process's
/// in-flight frame semaphore (D-071.2). A frame holding its permits is charged
/// `INFLIGHT_LEDGER_WEIGHT` x its bytes (D-117.1, `charge_inflight`) until its actor drops it,
/// and a frame read and still waiting for its permits counts its bytes (D-089); both count in
/// `total`, `over_budget` and `relief`, but never in `refuses_growth`: only documents refuse growth. D-215: the scan's own vectors (`scan_charge`)
/// count the same way while a frame is scanned, reduced and estimated.
#[derive(Debug, Clone)]
pub struct MemoryLedger {
    inner: Arc<Mutex<Ledger>>,
    inflight: Arc<Semaphore>,
    inflight_cap: u64,
    /// D-117.1: the charge of frames in flight, `INFLIGHT_LEDGER_WEIGHT` x their bytes, as
    /// permits taken from a semaphore of `Semaphore::MAX_PERMITS` (so they ride in `FramePermit`).
    charged: Arc<Semaphore>,
    /// Bytes of frames read and waiting for their in-flight permits (`note_waiting`).
    waiting: Arc<AtomicU64>,
    // SWARM-PATCH(R4-B2): D-104's per-document charge, apart from `waiting` (a test pins that).
    overhead: Arc<AtomicU64>,
    /// D-209: text bytes queued in all documents' history queues; counted like `overhead`.
    history: Arc<std::sync::atomic::AtomicUsize>,
    /// D-215: bytes of the scan walk's own vectors while a frame is scanned, reduced and estimated.
    scan: Arc<AtomicU64>,
}

#[derive(Debug)]
struct Ledger {
    budget: u64,
    docs: HashMap<u64, Usage>,
}

impl Ledger {
    /// Σ document estimates, each twice while its mirror is loaded (D-092).
    fn docs_total(&self) -> u64 {
        self.docs.values().map(Usage::total).fold(0, u64::saturating_add)
    }

    fn largest(&self) -> Option<u64> {
        self.docs.iter().max_by(|(da, a), (db, b)| a.bytes.cmp(&b.bytes).then(db.cmp(da))).map(|(&d, _)| d)
    }
}

/// A frame's bytes counted as waiting for permits (D-089); they leave the ledger on drop.
#[derive(Debug)]
#[must_use = "the bytes leave the ledger when the guard is dropped"]
pub struct WaitingBytes {
    waiting: Arc<AtomicU64>,
    bytes: u64,
}

impl Drop for WaitingBytes {
    fn drop(&mut self) {
        self.waiting.fetch_sub(self.bytes, Ordering::SeqCst);
    }
}

/// The scan walk's vector bytes counted in the ledger until the guard drops (D-215).
#[derive(Debug)]
#[must_use = "the bytes leave the ledger when the guard is dropped"]
pub struct ScanCharge {
    scan: Arc<AtomicU64>,
    bytes: u64,
}

impl ScanCharge {
    /// Counts `n` more bytes.
    pub fn add(&mut self, n: u64) {
        self.scan.fetch_add(n, Ordering::SeqCst);
        self.bytes += n;
    }

    /// Bytes this guard holds now.
    pub fn bytes(&self) -> u64 {
        self.bytes
    }
}

impl Drop for ScanCharge {
    fn drop(&mut self) {
        self.scan.fetch_sub(self.bytes, Ordering::SeqCst);
    }
}

/// A ledger with no budget (nothing is ever over it).
impl Default for MemoryLedger {
    fn default() -> MemoryLedger {
        MemoryLedger::new(u64::MAX)
    }
}

impl MemoryLedger {
    /// A ledger whose in-flight semaphore never makes a reader wait.
    pub fn new(budget_bytes: u64) -> MemoryLedger {
        MemoryLedger::with_inflight(budget_bytes, Semaphore::MAX_PERMITS as u64)
    }

    /// A ledger whose in-flight semaphore holds `inflight_bytes` permits
    /// (`process_inflight_bytes`, D-071.1).
    pub fn with_inflight(budget_bytes: u64, inflight_bytes: u64) -> MemoryLedger {
        let cap = inflight_bytes.min(Semaphore::MAX_PERMITS as u64);
        MemoryLedger {
            inner: Arc::new(Mutex::new(Ledger { budget: budget_bytes, docs: HashMap::new() })),
            inflight: Arc::new(Semaphore::new(cap as usize)),
            inflight_cap: cap,
            charged: Arc::new(Semaphore::new(Semaphore::MAX_PERMITS)),
            waiting: Arc::new(AtomicU64::new(0)),
            overhead: Arc::new(AtomicU64::new(0)),
            history: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            scan: Arc::new(AtomicU64::new(0)),
        }
    }

    /// The process's in-flight semaphore and its number of permits.
    pub fn inflight(&self) -> (Arc<Semaphore>, u64) {
        (self.inflight.clone(), self.inflight_cap)
    }

    /// Bytes of frames in flight now (permits taken from the process semaphore).
    pub fn inflight_bytes(&self) -> u64 {
        self.inflight_cap.saturating_sub(self.inflight.available_permits() as u64)
    }

    /// D-117.1: charges a frame of `bytes` at `INFLIGHT_LEDGER_WEIGHT` x its bytes until the
    /// returned permits are dropped (with the frame's `FramePermit`). It never waits.
    pub fn charge_inflight(&self, bytes: u64) -> Vec<OwnedSemaphorePermit> {
        self.charge_weighted(bytes.saturating_mul(INFLIGHT_LEDGER_WEIGHT))
    }

    // SWARM-PATCH(L0): the weight is Limits::inflight_ledger_weight (YJS_INFLIGHT_LEDGER_WEIGHT); the
    // caller multiplies, `charge_inflight` keeps the default weight for the tests.
    /// Charges `total` ledger bytes (a frame's bytes times the weight) until the permits are dropped.
    pub fn charge_weighted(&self, total: u64) -> Vec<OwnedSemaphorePermit> {
        let mut left = total;
        let mut held = Vec::with_capacity(1);
        while left > 0 {
            let n = left.min(u64::from(u32::MAX)) as u32;
            // The charge semaphore holds `MAX_PERMITS` and is never closed: a frame's charge (at most
            // `inflight_ledger_weight` x `binary_frame_factor` x the 8 MiB message limit: 256 MiB at
            // the defaults) cannot run it out.
            match self.charged.clone().try_acquire_many_owned(n) {
                Ok(p) => held.push(p),
                Err(_) => break,
            }
            left -= u64::from(n);
        }
        held
    }

    /// D-117.1: the ledger charge of frames in flight now (the weight x their bytes, and x `binary_frame_factor` for binary frames, D-222).
    pub fn inflight_charge(&self) -> u64 {
        (Semaphore::MAX_PERMITS - self.charged.available_permits()) as u64
    }

    /// Counts `bytes` of a frame read and waiting for its permits until the guard is dropped.
    pub fn note_waiting(&self, bytes: u64) -> WaitingBytes {
        self.waiting.fetch_add(bytes, Ordering::SeqCst);
        WaitingBytes { waiting: self.waiting.clone(), bytes }
    }

    /// SWARM-PATCH(R4-B2): charges `bytes` for a live document (D-104) until the guard drops;
    /// counted in `total` and `over_budget` like waiting bytes, but not in `waiting_bytes`.
    pub fn note_doc_overhead(&self, bytes: u64) -> WaitingBytes {
        self.overhead.fetch_add(bytes, Ordering::SeqCst);
        WaitingBytes { waiting: self.overhead.clone(), bytes }
    }

    /// D-215: a guard counting the scan's vector bytes (`add`) until it is dropped.
    pub fn scan_charge(&self) -> ScanCharge {
        ScanCharge { scan: self.scan.clone(), bytes: 0 }
    }

    /// D-215: bytes the scans in progress hold now.
    pub fn scan_bytes(&self) -> u64 {
        self.scan.load(Ordering::SeqCst)
    }

    /// D-209: the process-wide history byte counter, shared with every `HistoryQueue`.
    pub fn history_total(&self) -> Arc<std::sync::atomic::AtomicUsize> {
        self.history.clone()
    }

    /// Bytes of frames read and waiting for their permits now.
    pub fn waiting_bytes(&self) -> u64 {
        self.waiting.load(Ordering::SeqCst)
    }

    /// Bytes of frames in memory and not in any document: the in-flight charge (D-117.1, which
    /// replaces counting the process semaphore's permits at 1x) plus waiting, plus overheads.
    fn frame_bytes(&self) -> u64 {
        self.inflight_charge().saturating_add(self.waiting_bytes()).saturating_add(self.overhead.load(Ordering::SeqCst))
            .saturating_add(self.history.load(Ordering::SeqCst) as u64)
            .saturating_add(self.scan_bytes())
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Ledger> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn set(&self, doc: u64, bytes: u64) {
        self.lock().docs.entry(doc).or_default().bytes = bytes;
    }

    /// Records `doc`'s open sockets (for `relief`).
    pub fn set_sockets(&self, doc: u64, sockets: usize) {
        self.lock().docs.entry(doc).or_default().sockets = sockets;
    }

    /// Records when `doc`'s mirror was last used (`Mirror::last_used`, for `relief`).
    pub fn set_mirror_used(&self, doc: u64, used: Option<Instant>) {
        self.lock().docs.entry(doc).or_default().mirror_used = used;
    }

    pub fn remove(&self, doc: u64) {
        self.lock().docs.remove(&doc);
    }

    /// Σ estimates (mirrors included, D-092), plus the in-flight charge and the bytes waiting.
    pub fn total(&self) -> u64 {
        self.lock().docs_total().saturating_add(self.frame_bytes())
    }

    pub fn over_budget(&self) -> bool {
        let l = self.lock();
        l.docs_total().saturating_add(self.frame_bytes()) > l.budget
    }

    /// The document with the largest estimate.
    pub fn largest(&self) -> Option<u64> {
        self.lock().largest()
    }

    /// Whether growth of `doc` counts as HARD: the documents' estimates alone are over budget
    /// and `doc` is the largest document (§3.4's last step; `relief`'s earlier steps may not
    /// have run yet). Frames in flight or waiting never tip it (D-089): another tenant's
    /// frames cannot make this document refuse growth.
    pub fn refuses_growth(&self, doc: u64) -> bool {
        let l = self.lock();
        l.docs_total() > l.budget && l.largest() == Some(doc)
    }

    /// The memory-pressure plan for the ledger as it stands (`relief`), against the budget
    /// left after the bytes in flight and waiting.
    pub fn relief(&self, now: Instant, idle_after: Duration) -> Vec<Relief> {
        let l = self.lock();
        let docs: Vec<(u64, Usage)> = l.docs.iter().map(|(&d, &u)| (d, u)).collect();
        relief(l.budget.saturating_sub(self.frame_bytes()), &docs, now, idle_after)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn limits() -> Limits {
        let mut l = Limits::from_config(&crate::config::Config::from_lookup(|_| None).unwrap());
        l.bytes_per_struct = 200;
        l.soft_structs = 750_000;
        l.hard_structs = 1_250_000;
        l
    }

    #[test]
    fn estimate_is_twice_structs_times_b_struct_plus_text() {
        let l = limits();
        assert_eq!(estimate_bytes(0, 0, &l), 0);
        assert_eq!(estimate_bytes(10, 5, &l), 2 * (10 * 200 + 5));
        assert_eq!(estimate_bytes(u64::MAX, 1, &l), u64::MAX);
    }

    #[test]
    fn struct_ceilings_at_just_under_and_over() {
        let l = limits();
        let at = |s: u64| classify(s, estimate_bytes(s, 0, &l), &l);
        assert_eq!(at(0), Growth::Ok);
        assert_eq!(at(l.soft_structs - 1), Growth::Ok);
        assert_eq!(at(l.soft_structs), Growth::Ok);
        assert_eq!(at(l.soft_structs + 1), Growth::Soft);
        assert_eq!(at(l.hard_structs - 1), Growth::Soft);
        assert_eq!(at(l.hard_structs), Growth::Soft);
        assert_eq!(at(l.hard_structs + 1), Growth::Hard);
    }

    #[test]
    fn byte_ceilings_at_just_under_and_over() {
        let l = limits();
        let soft = estimate_bytes(l.soft_structs, 0, &l);
        let hard = estimate_bytes(l.hard_structs, 0, &l);
        // A few structs carrying a lot of text (or cached sync bytes).
        assert_eq!(classify(10, soft - 1, &l), Growth::Ok);
        assert_eq!(classify(10, soft, &l), Growth::Ok);
        assert_eq!(classify(10, soft + 1, &l), Growth::Soft);
        assert_eq!(classify(10, hard - 1, &l), Growth::Soft);
        assert_eq!(classify(10, hard, &l), Growth::Soft);
        assert_eq!(classify(10, hard + 1, &l), Growth::Hard);
        // Either measure is enough.
        assert_eq!(classify(l.hard_structs + 1, 0, &l), Growth::Hard);
    }

    #[test]
    fn compaction_waits_for_a_quiet_moment() {
        let l = limits();
        let quiet = Quiet {
            since_apply: l.compact_quiet,
            dirty: false,
            persist_in_flight: false,
            all_acknowledged: true,
            since_compaction: None,
        };
        assert!(may_compact(Growth::Soft, &quiet, &l));
        assert!(may_compact(Growth::Hard, &quiet, &l));
        assert!(!may_compact(Growth::Ok, &quiet, &l));
        let ms = Duration::from_millis(1);
        assert!(!may_compact(Growth::Soft, &Quiet { since_apply: l.compact_quiet - ms, ..quiet }, &l));
        assert!(!may_compact(Growth::Soft, &Quiet { dirty: true, ..quiet }, &l));
        assert!(!may_compact(Growth::Soft, &Quiet { persist_in_flight: true, ..quiet }, &l));
        assert!(!may_compact(Growth::Soft, &Quiet { all_acknowledged: false, ..quiet }, &l));
        let recent = Some(l.compact_interval - ms);
        assert!(!may_compact(Growth::Soft, &Quiet { since_compaction: recent, ..quiet }, &l));
        let old = Some(l.compact_interval);
        assert!(may_compact(Growth::Soft, &Quiet { since_compaction: old, ..quiet }, &l));
    }

    #[test]
    fn ledger_sums_and_finds_the_largest() {
        let ledger = MemoryLedger::new(100);
        assert!(!ledger.over_budget());
        assert_eq!(ledger.largest(), None);
        ledger.set(1, 40);
        let shared = ledger.clone();
        shared.set(2, 60);
        assert_eq!(ledger.total(), 100);
        assert!(!ledger.over_budget(), "at the budget is not over it");
        assert_eq!(ledger.largest(), Some(2));
        ledger.set(1, 41);
        assert!(ledger.over_budget());
        assert!(ledger.refuses_growth(2));
        assert!(!ledger.refuses_growth(1));
        ledger.remove(2);
        assert!(!ledger.over_budget());
        assert_eq!(ledger.largest(), Some(1));
        assert!(!MemoryLedger::default().over_budget());
    }

    #[test]
    fn memory_pressure_unloads_then_drops_idle_mirrors_then_refuses_the_largest() {
        let now = Instant::now();
        let idle_after = Duration::from_secs(30);
        let idle = Some(now - Duration::from_secs(31));
        let busy = Some(now - Duration::from_secs(1));
        let u = |bytes, sockets, mirror_used| Usage { bytes, sockets, mirror_used };
        // D-092: a document with a loaded mirror counts twice: 600 + 200 + 50 + 400 + 160 = 1,410.
        let docs = [
            (1, u(300, 2, busy)), // the largest, in use
            (2, u(100, 0, idle)), // no sockets
            (3, u(50, 0, None)),  // no sockets
            (4, u(200, 1, idle)), // an idle mirror
            (5, u(80, 1, idle)),  // a smaller idle mirror
        ];
        // Under or at the budget: nothing.
        assert_eq!(relief(1_410, &docs, now, idle_after), vec![]);
        // Just over: the largest document with no sockets is enough (it frees its mirror too: 200).
        assert_eq!(relief(1_409, &docs, now, idle_after), vec![Relief::Unload(2)]);
        assert_eq!(relief(1_210, &docs, now, idle_after), vec![Relief::Unload(2)]);
        // Unloads first, largest first, then idle mirrors, largest first (each frees its estimate).
        assert_eq!(relief(1_160, &docs, now, idle_after), vec![Relief::Unload(2), Relief::Unload(3)]);
        assert_eq!(
            relief(1_159, &docs, now, idle_after),
            vec![Relief::Unload(2), Relief::Unload(3), Relief::DropMirror(4)]
        );
        assert_eq!(
            relief(960, &docs, now, idle_after),
            vec![Relief::Unload(2), Relief::Unload(3), Relief::DropMirror(4)]
        );
        assert_eq!(
            relief(959, &docs, now, idle_after),
            vec![Relief::Unload(2), Relief::Unload(3), Relief::DropMirror(4), Relief::DropMirror(5)]
        );
        // Still over: growth of the largest document left counts as HARD.
        assert_eq!(
            relief(100, &docs, now, idle_after),
            vec![
                Relief::Unload(2),
                Relief::Unload(3),
                Relief::DropMirror(4),
                Relief::DropMirror(5),
                Relief::RefuseGrowth(1),
            ]
        );
        // A mirror used within `idle_after` is kept.
        let fresh = [(4, u(200, 1, busy)), (6, u(10, 1, None))];
        assert_eq!(relief(100, &fresh, now, idle_after), vec![Relief::RefuseGrowth(4)]);

        // 1: 90 plus its mirror; 2: 30, no mirror. 210 against 200.
        let ledger = MemoryLedger::new(200);
        ledger.set(1, 90);
        ledger.set_sockets(1, 1);
        ledger.set(2, 30);
        ledger.set_mirror_used(1, idle);
        assert_eq!(ledger.relief(now, idle_after), vec![Relief::Unload(2)]);
        ledger.set_sockets(2, 1);
        assert_eq!(ledger.relief(now, idle_after), vec![Relief::DropMirror(1)]);
    }

    // D-092: a loaded mirror adds its document's estimate to the ledger again; dropping it removes
    // that; relief (unload, then drop idle mirrors, then refuse growth) works on the true total.
    #[test]
    fn d092_the_ledger_counts_mirrors() {
        let now = Instant::now();
        let idle_after = Duration::from_secs(30);
        let idle = Some(now - Duration::from_secs(31));
        let busy = Some(now - Duration::from_secs(1));
        let ledger = MemoryLedger::new(u64::MAX);
        let estimates = [100u64, 250, 40, 1_000];
        for (d, &e) in estimates.iter().enumerate() {
            ledger.set(d as u64, e);
            ledger.set_sockets(d as u64, 1);
        }
        let sum: u64 = estimates.iter().sum();
        assert_eq!(ledger.total(), sum, "no mirror loaded");
        for d in 0..estimates.len() as u64 {
            ledger.set_mirror_used(d, busy);
        }
        assert_eq!(ledger.total(), 2 * sum, "N mirrors loaded: twice the estimates");
        // A dropped mirror (`Mirror::last_used` None) leaves its document's estimate alone.
        ledger.set_mirror_used(3, None);
        assert_eq!(ledger.total(), 2 * sum - 1_000);
        ledger.set_mirror_used(3, busy);
        // Unloading a document removes both copies.
        ledger.remove(1);
        assert_eq!(ledger.total(), 2 * (sum - 250));

        // Relief on the true total: 2 × (100 + 40 + 1,000) = 2,280 against 1,500. With every socket
        // open nothing unloads; the idle mirrors go first, largest first (1,000, then 100 if needed),
        // and only if that is not enough is growth refused.
        let ledger = MemoryLedger::new(1_500);
        for (d, e, used) in [(0u64, 100u64, idle), (2, 40, busy), (3, 1_000, idle)] {
            ledger.set(d, e);
            ledger.set_sockets(d, 1);
            ledger.set_mirror_used(d, used);
        }
        assert_eq!(ledger.total(), 2_280);
        assert!(ledger.over_budget());
        assert!(ledger.refuses_growth(3), "over budget: the largest would refuse growth before relief");
        assert_eq!(ledger.relief(now, idle_after), vec![Relief::DropMirror(3)]);
        ledger.set_mirror_used(3, None);
        assert_eq!(ledger.total(), 1_280);
        assert!(!ledger.over_budget() && !ledger.refuses_growth(3));
        // Tighter: both idle mirrors dropped, then growth of the largest refused.
        let ledger_tight = MemoryLedger::new(1_000);
        for (d, e, used) in [(0u64, 100u64, idle), (2, 40, busy), (3, 1_000, idle)] {
            ledger_tight.set(d, e);
            ledger_tight.set_sockets(d, 1);
            ledger_tight.set_mirror_used(d, used);
        }
        assert_eq!(
            ledger_tight.relief(now, idle_after),
            vec![Relief::DropMirror(3), Relief::DropMirror(0), Relief::RefuseGrowth(3)]
        );
    }

    #[test]
    fn inflight_bytes_count_in_the_ledger() {
        let now = Instant::now();
        let idle_after = Duration::from_secs(30);
        let ledger = MemoryLedger::with_inflight(100, 50);
        let (sem, cap) = ledger.inflight();
        assert_eq!(cap, 50);
        assert_eq!(ledger.inflight_bytes(), 0);
        ledger.set(1, 80);
        assert_eq!(ledger.total(), 80);
        assert!(!ledger.over_budget());
        let permit = sem.clone().try_acquire_many_owned(30).unwrap();
        assert_eq!(ledger.inflight_bytes(), 30);
        assert_eq!(ledger.clone().inflight_bytes(), 30, "clones share the semaphore");
        // D-117.1: the semaphore's permits are not counted; the frame's 8x charge is.
        assert_eq!(ledger.total(), 80, "no 1x count of the permits");
        let charge = ledger.charge_inflight(4);
        assert_eq!(ledger.inflight_charge(), 32);
        assert_eq!(ledger.clone().inflight_charge(), 32, "clones share the charge");
        assert_eq!(ledger.total(), 112);
        assert!(ledger.over_budget());
        // Relief plans against the budget left (68): the socketless document is unloaded.
        assert_eq!(ledger.relief(now, idle_after), vec![Relief::Unload(1)]);
        drop(permit);
        drop(charge);
        assert_eq!(ledger.inflight_bytes(), 0);
        assert_eq!(ledger.inflight_charge(), 0);
        assert!(!ledger.over_budget());
        assert_eq!(ledger.relief(now, idle_after), vec![]);
        // `new` never makes a reader wait; what it lends is charged 8x through `charge_inflight`.
        let open = MemoryLedger::new(10);
        let (sem, cap) = open.inflight();
        assert_eq!(cap, Semaphore::MAX_PERMITS as u64);
        let p = sem.try_acquire_many_owned(8 << 20).unwrap();
        assert_eq!(open.inflight_bytes(), 8 << 20);
        let c = open.charge_inflight(8 << 20);
        assert_eq!(open.total(), 64 << 20);
        assert!(open.over_budget());
        drop(p);
        drop(c);
        assert!(!open.over_budget());
    }

    /// D-215: a scan charge counts like in-flight bytes, never in `refuses_growth`, and leaves on drop.
    #[test]
    fn scan_charges_count_in_the_ledger_but_never_refuse_growth() {
        let now = Instant::now();
        let ledger = MemoryLedger::new(100);
        ledger.set(1, 60);
        let mut charge = ledger.scan_charge();
        charge.add(30);
        charge.add(20);
        assert_eq!(charge.bytes(), 50);
        assert_eq!(ledger.scan_bytes(), 50);
        assert_eq!(ledger.clone().scan_bytes(), 50, "clones share the charge");
        assert_eq!(ledger.total(), 110);
        assert!(ledger.over_budget());
        assert!(!ledger.refuses_growth(1), "documents alone are under budget");
        assert_eq!(ledger.relief(now, Duration::from_secs(30)), vec![Relief::Unload(1)]);
        drop(charge);
        assert_eq!(ledger.scan_bytes(), 0);
        assert_eq!(ledger.total(), 60);
        assert!(!ledger.over_budget());
    }

    /// N10, D-089: bytes in flight count toward the budget, but never make another document
    /// (or this one) refuse growth: only document estimates do.
    #[test]
    fn inflight_bytes_never_refuse_growth() {
        let ledger = MemoryLedger::with_inflight(1000, 10_000);
        ledger.set(1, 900);
        ledger.set_sockets(1, 1);
        ledger.set(2, 50);
        ledger.set_sockets(2, 1);
        let permit = ledger.charge_inflight(25);
        assert!(ledger.over_budget(), "in-flight bytes count in the budget (8x 25)");
        assert!(!ledger.refuses_growth(1), "in-flight bytes never refuse growth");
        assert!(!ledger.refuses_growth(2));
        ledger.set(1, 1100);
        assert!(ledger.refuses_growth(1), "the largest document past the budget refuses");
        assert!(!ledger.refuses_growth(2));
        drop(permit);
        assert!(ledger.refuses_growth(1));
    }

    /// E3, D-089: a frame read and waiting for its permits counts in `total`, `over_budget`
    /// and `relief` until its guard is dropped; clones share the count.
    #[test]
    fn waiting_bytes_count_in_the_ledger() {
        let now = Instant::now();
        let idle_after = Duration::from_secs(30);
        let ledger = MemoryLedger::with_inflight(100, 50);
        ledger.set(1, 80);
        assert_eq!(ledger.waiting_bytes(), 0);
        let w = ledger.note_waiting(30);
        assert_eq!(ledger.waiting_bytes(), 30);
        assert_eq!(ledger.clone().waiting_bytes(), 30, "clones share the count");
        assert_eq!(ledger.total(), 110);
        assert!(ledger.over_budget());
        assert!(!ledger.refuses_growth(1), "waiting bytes never refuse growth");
        // Relief plans against the budget left (70): the socketless document is unloaded.
        assert_eq!(ledger.relief(now, idle_after), vec![Relief::Unload(1)]);
        let p = ledger.charge_inflight(10);
        let w2 = ledger.note_waiting(5);
        assert_eq!(ledger.waiting_bytes(), 35);
        assert_eq!(ledger.total(), 195, "in flight (8x 10) and waiting both count");
        drop(w);
        assert_eq!(ledger.waiting_bytes(), 5);
        drop(w2);
        drop(p);
        assert_eq!(ledger.waiting_bytes(), 0);
        assert_eq!(ledger.total(), 80);
        assert!(!ledger.over_budget());
        assert_eq!(ledger.relief(now, idle_after), vec![]);
    }

    /// D-117.1: a frame in flight is charged `INFLIGHT_LEDGER_WEIGHT` (8) x its bytes until its
    /// permits drop; charges past one `acquire_many`'s u32 still count in full.
    #[test]
    fn d117_inflight_charge_is_8x_the_frame() {
        assert_eq!(INFLIGHT_LEDGER_WEIGHT, 8);
        let ledger = MemoryLedger::with_inflight(64 << 20, 8 << 20);
        let one = ledger.charge_inflight(1 << 20);
        assert_eq!((ledger.inflight_charge(), ledger.total()), (8 << 20, 8 << 20));
        assert_eq!(ledger.inflight_bytes(), 0, "the charge takes no reader permits");
        let big = ledger.charge_inflight(1 << 30);
        assert_eq!(ledger.inflight_charge(), (8 << 20) + (8 << 30));
        drop(big);
        drop(one);
        assert_eq!((ledger.inflight_charge(), ledger.total()), (0, 0));
        assert!(ledger.charge_inflight(0).is_empty());
    }

    /// D-117.1 with D-089: in-flight charges push the ledger over budget, and relief refuses
    /// growth on the largest document with sockets, as for any other ledger growth.
    #[test]
    fn d117_inflight_charge_drives_relief() {
        let now = Instant::now();
        let idle_after = Duration::from_secs(30);
        let ledger = MemoryLedger::with_inflight(64 << 20, 8 << 20);
        ledger.set(1, 50 << 20);
        ledger.set_sockets(1, 1);
        let a = ledger.charge_inflight(1 << 20);
        assert!(!ledger.over_budget(), "58 MiB of 64");
        let b = ledger.charge_inflight(1 << 20);
        assert!(ledger.over_budget(), "66 MiB of 64");
        assert_eq!(ledger.relief(now, idle_after), vec![Relief::RefuseGrowth(1)]);
        assert!(!ledger.refuses_growth(1), "in-flight bytes never refuse growth alone (D-089)");
        drop((a, b));
        assert!(!ledger.over_budget());
        assert_eq!(ledger.relief(now, idle_after), vec![]);
    }
}
