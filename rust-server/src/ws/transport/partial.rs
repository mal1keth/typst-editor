//! D-101's partial-frame budgets and stall rule, with D-121.2's lifetime and eviction,
//! enforced through each socket's `ReadGate`.
//!
//! A socket's partial bytes (read since its last delivered data message,
//! `IoCounters::partial`; control frames never deliver one, D-121.1) are free up to 64 KiB;
//! above that it draws 64 KiB steps from a process budget (256 MiB) and its IP's budget
//! (16 MiB, D-121.2c), each step also held as a ledger charge (`note_doc_overhead`). A
//! delivered message releases its draws at once.
//!
//! When a step can't be drawn, a holder (not the requester) in the full budget whose unfinished
//! message is at least 2 s old is evicted: holders progressing at least 32 KiB/s over the last
//! 2 s are protected and taken only if no other is evictable (D-134.1); among the protected the
//! one with the lowest recent rate goes first (D-208); among the rest, from the
//! IP holding the most drawn bytes, the one with the lowest progress rate (bytes since its
//! message's first byte / age, D-130.1). The per-IP key is an IPv6 address's /56 (D-134.2,
//! `partial_ip_key`). Its read fails
//! (`ConnectionAborted`, the connection drops without a close frame), its draws are released
//! and the draw is retried. Only if no holder is evictable does the read pause (TCP
//! backpressure) until a release, or a holder turning evictable, wakes it; waiters are served
//! first come, first served (D-121.2b).
//!
//! Stall rule: while a frame is partial and the gate is polled (not paused by a budget), at
//! least 16 KiB must arrive within each 30 s, else the read fails (`TimedOut`). Lifetime: an
//! unfinished message lives at most 120 s from its first byte, paused or not (D-121.2a).

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::task::{Context, Poll, Waker};
use std::time::{Duration, Instant};

use tokio::time::Sleep;

use super::io::IoCounters;
use crate::ws::ceilings::{MemoryLedger, WaitingBytes};

/// Asked by `CountingIo` before each read of the socket.
pub(crate) trait ReadGate: Send + Sync {
    /// `Ready(Ok)`: read now. `Pending`: pause reading (TCP backpressure) until the gate wakes
    /// the reader through `counters.wake_read()`. `Ready(Err)`: drop the connection.
    fn poll_read(&self, cx: &mut Context<'_>, counters: &IoCounters) -> Poll<io::Result<()>>;

    /// A whole data message was delivered (`IoCounters::mark_delivered`): release what it drew.
    fn delivered(&self) {}
}

/// D-101 `YJS_PARTIAL_FREE_BYTES`: partial bytes a socket holds without drawing.
pub(crate) const PARTIAL_FREE_BYTES: u64 = 64 * 1024;
/// D-101: the size of one draw from the budgets (and of its ledger charge).
pub(crate) const PARTIAL_STEP_BYTES: u64 = 64 * 1024;
/// D-101 `YJS_PARTIAL_PROCESS_BYTES`: the process budget for partial bytes above the free ones.
pub(crate) const PARTIAL_PROCESS_BYTES: u64 = 256 * 1024 * 1024;
/// D-121.2c `YJS_PARTIAL_PER_IP_BYTES`: one IP's budget for partial bytes above the free ones
/// (the process budget / 16).
pub(crate) const PARTIAL_PER_IP_BYTES: u64 = 16 * 1024 * 1024;
/// D-101 `YJS_PARTIAL_STALL_BYTES`: bytes that must arrive per stall window.
pub(crate) const PARTIAL_STALL_BYTES: u64 = 16 * 1024;
/// D-101 `YJS_PARTIAL_STALL_MS`: the stall window.
pub(crate) const PARTIAL_STALL_WINDOW: Duration = Duration::from_secs(30);
/// D-121.2a `YJS_PARTIAL_MAX_MS`: an unfinished message's lifetime from its first byte.
pub(crate) const PARTIAL_MAX_MS: u64 = 120_000;
/// D-121.2b: an unfinished message at least this old may be evicted to satisfy a draw.
pub(crate) const PARTIAL_EVICT_AGE: Duration = Duration::from_secs(2);
/// D-134.1 `YJS_PARTIAL_PROGRESS_FLOOR_BYTES_PER_S`: a holder whose bytes over the last
/// `PARTIAL_PROGRESS_WINDOW` come to at least this rate is protected from eviction.
pub(crate) const PARTIAL_PROGRESS_FLOOR: u64 = 32 * 1024;
/// D-134.1: the window a holder's recent progress is measured over.
pub(crate) const PARTIAL_PROGRESS_WINDOW: Duration = Duration::from_secs(2);
/// Progress samples closer together than this are merged (bounds a holder's samples).
const PROGRESS_GRAIN: Duration = Duration::from_millis(100);

/// The numbers a `PartialBudget` enforces.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PartialLimits {
    pub free_bytes: u64,
    pub step_bytes: u64,
    pub process_bytes: u64,
    pub per_ip_bytes: u64,
    pub stall_bytes: u64,
    pub stall_window: Duration,
    /// D-121.2a: an unfinished message's lifetime, paused or not.
    pub max_lifetime: Duration,
    /// D-121.2b: the age from which a holder may be evicted.
    pub evict_age: Duration,
    /// D-134.1: bytes per second over the last 2 s that protect a holder from eviction.
    pub progress_floor: u64,
}

impl PartialLimits {
    /// The numbers `Limits` holds (`YJS_PARTIAL_*`, `YJS_STALL_*`); the step stays 64 KiB.
    pub(crate) fn from_limits(l: &crate::ws::limits::Limits) -> PartialLimits {
        PartialLimits {
            free_bytes: l.partial_free_bytes,
            step_bytes: PARTIAL_STEP_BYTES,
            process_bytes: l.partial_budget_bytes,
            per_ip_bytes: l.partial_ip_bytes,
            stall_bytes: l.stall_min_bytes,
            stall_window: l.stall_window,
            max_lifetime: l.partial_max_lifetime,
            evict_age: l.partial_evict_age,
            progress_floor: l.partial_progress_floor,
        }
    }

    pub(crate) const DEFAULT: PartialLimits = PartialLimits {
        free_bytes: PARTIAL_FREE_BYTES,
        step_bytes: PARTIAL_STEP_BYTES,
        process_bytes: PARTIAL_PROCESS_BYTES,
        per_ip_bytes: PARTIAL_PER_IP_BYTES,
        stall_bytes: PARTIAL_STALL_BYTES,
        stall_window: PARTIAL_STALL_WINDOW,
        max_lifetime: Duration::from_millis(PARTIAL_MAX_MS),
        evict_age: PARTIAL_EVICT_AGE,
        progress_floor: PARTIAL_PROGRESS_FLOOR,
    };
}

/// D-134.2: the partial budget's per-IP key, from a client IP key (`client_ip`: the address for
/// IPv4, `g0:g1:g2:g3::/64` for IPv6) or a bare address: an IPv6 address's /56 (IPv4 and
/// IPv4-mapped IPv6 as the IPv4 address); anything else unchanged.
pub(crate) fn partial_ip_key(ip: &str) -> String {
    let address = ip.strip_suffix("/64").unwrap_or(ip);
    let address = address.split('%').next().unwrap_or(address);
    let Ok(v6) = address.parse::<std::net::Ipv6Addr>() else {
        return ip.to_string();
    };
    if let Some(v4) = v6.to_ipv4_mapped() {
        return v4.to_string();
    }
    let g = v6.segments();
    format!("{:x}:{:x}:{:x}:{:x}::/56", g[0], g[1], g[2], g[3] & 0xff00)
}

/// The stall rule's clock (a fake one in tests).
pub(crate) type Clock = Arc<dyn Fn() -> Instant + Send + Sync>;

/// The process's partial-frame budget, shared by every socket (one per `transport::Shared`).
pub(crate) struct PartialBudget {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for PartialBudget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let pool = self.inner.pool();
        f.debug_struct("PartialBudget")
            .field("limits", &self.inner.limits)
            .field("process", &pool.process)
            .field("waiters", &pool.waiters.len())
            .finish_non_exhaustive()
    }
}

impl Default for PartialBudget {
    fn default() -> PartialBudget {
        PartialBudget::new()
    }
}

struct Inner {
    limits: PartialLimits,
    clock: Clock,
    /// Where each step is charged (`attach_ledger`; none in unit tests that leave it out).
    ledger: OnceLock<MemoryLedger>,
    pool: Mutex<Pool>,
    next_id: AtomicU64,
    /// Diagnostics: the highest Σ partial bytes logged so far.
    peak_logged: AtomicU64,
}

impl Inner {
    fn pool(&self) -> MutexGuard<'_, Pool> {
        self.pool.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// The budgets' use, every socket's draws and the sockets waiting for room, oldest first.
#[derive(Default)]
struct Pool {
    process: u64,
    per_ip: HashMap<Arc<str>, u64>,
    holders: HashMap<u64, Holder>,
    waiters: VecDeque<Waiter>,
    /// Diagnostics: Σ every holder's `seen`, and the evictions made.
    seen: u64,
    evictions: u64,
}

/// One socket's share of the pool (kept here so another socket's draw can evict it).
struct Holder {
    ip: Arc<str>,
    /// Steps drawn for the unfinished message.
    steps: u64,
    /// The ledger charge of each step.
    charges: Vec<WaitingBytes>,
    /// When the unfinished message's first byte was seen.
    started: Option<Instant>,
    /// Evicted by another socket's draw (D-121.2b): its next read fails.
    evicted: bool,
    /// The socket's partial bytes when its gate was last polled (diagnostics).
    seen: u64,
    /// The reader's waker, to wake it when it is evicted.
    waker: Option<Waker>,
    /// D-134.1: (when, `seen` then) for the unfinished message, oldest first; the first may be
    /// older than the progress window (the baseline its recent bytes are counted from).
    progress: VecDeque<(Instant, u64)>,
}

impl Holder {
    /// Notes `seen` partial bytes at `now` (clearing the samples when a new message starts).
    fn note_progress(&mut self, now: Instant, window: Duration) {
        if self.seen == 0 || self.progress.back().is_some_and(|&(_, s)| s > self.seen) {
            self.progress.clear();
        }
        if self.seen == 0 {
            return;
        }
        match self.progress.back_mut() {
            Some((at, s)) if now.saturating_duration_since(*at) < PROGRESS_GRAIN => *s = self.seen,
            _ => self.progress.push_back((now, self.seen)),
        }
        // Keep one sample at or before the window's start: the baseline.
        let cutoff = now.checked_sub(window);
        while self.progress.len() > 1 && cutoff.is_some_and(|c| self.progress[1].0 <= c) {
            self.progress.pop_front();
        }
    }

    /// D-134.1: the bytes received in the window before `now` (all of them if the message is
    /// younger than the window).
    fn recent_bytes(&self, now: Instant, window: Duration) -> u64 {
        let base = match now.checked_sub(window) {
            Some(cutoff) => self.progress.iter().take_while(|&&(at, _)| at <= cutoff).last().map_or(0, |&(_, s)| s),
            None => 0,
        };
        self.seen.saturating_sub(base)
    }

    /// D-134.1: progressing at least `floor` bytes per second over the window.
    fn protected(&self, now: Instant, floor: u64) -> bool {
        let w = PARTIAL_PROGRESS_WINDOW;
        u128::from(self.recent_bytes(now, w)) * 1_000 >= u128::from(floor) * w.as_millis()
    }
}

struct Waiter {
    id: u64,
    ip: Arc<str>,
    waker: Waker,
    /// Queued behind earlier waiters while there was room: once they take it, it is woken to
    /// look again (it may have to evict).
    deferred: bool,
}

/// Why a draw failed: the earliest time a holder in its way turns evictable, if any.
type Wait = Option<Instant>;

/// A holder that may be evicted (its unfinished message is at least `evict_age` old).
struct Candidate {
    id: u64,
    /// D-134.1: progressing at or above the floor over the last 2 s.
    protected: bool,
    /// D-208: its progress over the current D-134 window, in bytes (what `protected` is decided from).
    recent: u64,
    /// D-208: the length of that window in ns (the message's age while it is younger than the window; never 0).
    window: u128,
    /// What its IP has drawn from the budgets.
    ip_drawn: u64,
    /// Its partial bytes (received since its message's first byte) when its gate was last polled.
    bytes: u64,
    /// Its message's age, in ns (at least `evict_age`, so never 0).
    age: u128,
    started: Instant,
}

impl Candidate {
    /// D-134.1: unprotected holders first, in D-130.1's order (the IP holding the most drawn
    /// bytes, then the lowest progress rate `bytes / age`, then the oldest message, then the
    /// lowest id). D-208: among protected holders the lowest recent progress rate goes first
    /// (`recent / window`); ties fall back to D-130.1's order.
    fn goes_before(&self, other: &Candidate) -> bool {
        // self.bytes / self.age < other.bytes / other.age, without dividing.
        let rate = |c: &Candidate, d: &Candidate| u128::from(c.bytes).saturating_mul(d.age.max(1));
        let (mine, theirs) = (rate(self, other), rate(other, self));
        // self.recent / self.window < other.recent / other.window, without dividing; only
        // protected holders compare by it, so the unprotected pair keeps D-130.1's order.
        let recent = |c: &Candidate, d: &Candidate| u128::from(c.recent).saturating_mul(d.window.max(1));
        let (r_mine, r_theirs) = if self.protected && other.protected {
            (recent(self, other), recent(other, self))
        } else {
            (0, 0)
        };
        (self.protected, r_mine, std::cmp::Reverse(self.ip_drawn), mine, self.started, self.id)
            < (other.protected, r_theirs, std::cmp::Reverse(other.ip_drawn), theirs, other.started, other.id)
    }
}

impl Pool {
    fn ip_used(&self, ip: &str) -> u64 {
        self.per_ip.get(ip).copied().unwrap_or(0)
    }

    /// Returns `steps` steps drawn from `ip`.
    fn give_back(&mut self, l: &PartialLimits, ip: &Arc<str>, steps: u64) {
        let bytes = steps.saturating_mul(l.step_bytes);
        self.process = self.process.saturating_sub(bytes);
        if let Some(used) = self.per_ip.get_mut(ip) {
            *used = used.saturating_sub(bytes);
            if *used == 0 {
                self.per_ip.remove(ip);
            }
        }
    }

    fn forget(&mut self, id: u64) -> bool {
        match self.waiters.iter().position(|w| w.id == id) {
            Some(p) => {
                self.waiters.remove(p);
                true
            }
            None => false,
        }
    }

    /// Returns everything socket `id` drew and takes it off the waiters; true if anything was
    /// (so others may now fit).
    fn release(&mut self, l: &PartialLimits, id: u64) -> bool {
        let queued = self.forget(id);
        let Some(h) = self.holders.get_mut(&id) else { return queued };
        let (ip, steps) = (h.ip.clone(), std::mem::take(&mut h.steps));
        h.charges.clear();
        self.give_back(l, &ip, steps);
        queued || steps > 0
    }

    /// Draws one step for socket `id` if the budgets have room and no socket that waited
    /// longer could draw it. Without room, evicts an evictable holder in the full budget
    /// (unprotected first, D-134.1; then its IP's most drawn, then its slowest, D-130.1) and retries (D-121.2b); if none, queues (or
    /// re-registers) the socket. Evicted sockets' wakers are pushed to `woken`.
    fn try_draw(
        &mut self,
        l: &PartialLimits,
        id: u64,
        now: Instant,
        waker: &Waker,
        woken: &mut Vec<Waker>,
    ) -> Result<(), Wait> {
        let Some(ip) = self.holders.get(&id).map(|h| h.ip.clone()) else { return Err(None) };
        let mut evicted_any = false;
        loop {
            let pos = self.waiters.iter().position(|w| w.id == id);
            let process_room = self.process.saturating_add(l.step_bytes) <= l.process_bytes;
            let ip_room = |p: &Pool, ip: &str| p.ip_used(ip).saturating_add(l.step_bytes) <= l.per_ip_bytes;
            let this_ip_room = ip_room(self, &ip);
            if process_room && this_ip_room {
                // A socket that evicted takes the room it made; otherwise first come, first served.
                let ahead = pos.unwrap_or(self.waiters.len());
                let earlier_fits = !evicted_any && self.waiters.iter().take(ahead).any(|w| ip_room(self, &w.ip));
                if !earlier_fits {
                    self.process += l.step_bytes;
                    *self.per_ip.entry(ip.clone()).or_insert(0) += l.step_bytes;
                    if let Some(p) = pos {
                        self.waiters.remove(p);
                    }
                    if let Some(h) = self.holders.get_mut(&id) {
                        h.steps += 1;
                    }
                    return Ok(());
                }
                self.queue(id, &ip, pos, waker, true);
                return Err(None);
            }
            // The full budget: the IP's if it is full (other IPs' draws don't free it), else the process's.
            let same_ip_only = !this_ip_room;
            let mut victim: Option<Candidate> = None;
            let mut retry_at: Wait = None;
            for (&hid, h) in &self.holders {
                if hid == id || h.evicted || h.steps == 0 || (same_ip_only && h.ip != ip) {
                    continue;
                }
                let Some(started) = h.started else { continue };
                let ripe = started + l.evict_age;
                if now >= ripe {
                    let age = now.saturating_duration_since(started).as_nanos();
                    let c = Candidate {
                        id: hid,
                        protected: h.protected(now, l.progress_floor),
                        recent: h.recent_bytes(now, PARTIAL_PROGRESS_WINDOW),
                        window: age.min(PARTIAL_PROGRESS_WINDOW.as_nanos()).max(1),
                        ip_drawn: self.ip_used(&h.ip),
                        bytes: h.seen,
                        age,
                        started,
                    };
                    if victim.as_ref().is_none_or(|v| c.goes_before(v)) {
                        victim = Some(c);
                    }
                } else {
                    retry_at = Some(retry_at.map_or(ripe, |r: Instant| r.min(ripe)));
                }
            }
            let Some(Candidate { id: vid, .. }) = victim else {
                self.queue(id, &ip, pos, waker, false);
                return Err(retry_at);
            };
            self.release(l, vid);
            self.evictions += 1;
            tracing::debug!(
                victim_bytes = self.holders.get(&vid).map_or(0, |h| h.seen),
                partial_bytes = self.seen,
                drawn_bytes = self.process,
                evictions = self.evictions,
                "partial evict"
            );
            if let Some(h) = self.holders.get_mut(&vid) {
                h.evicted = true;
                h.started = None;
                h.progress.clear();
                if let Some(w) = h.waker.take() {
                    woken.push(w);
                }
            }
            evicted_any = true;
        }
    }

    fn queue(&mut self, id: u64, ip: &Arc<str>, pos: Option<usize>, waker: &Waker, deferred: bool) {
        match pos {
            Some(p) => {
                let w = &mut self.waiters[p];
                w.waker.clone_from(waker);
                w.deferred = deferred;
            }
            None => self.waiters.push_back(Waiter { id, ip: ip.clone(), waker: waker.clone(), deferred }),
        }
    }

    /// The wakers of the oldest waiters that the room now left can serve (one step each), and
    /// of the deferred waiters it can't (they look again, and may evict).
    fn wakeable(&self, l: &PartialLimits) -> Vec<Waker> {
        let mut process = self.process;
        let mut per_ip: HashMap<&str, u64> = HashMap::new();
        let mut out = Vec::new();
        for w in &self.waiters {
            let used = per_ip.entry(&w.ip).or_insert_with(|| self.ip_used(&w.ip));
            if process.saturating_add(l.step_bytes) <= l.process_bytes
                && used.saturating_add(l.step_bytes) <= l.per_ip_bytes
            {
                *used += l.step_bytes;
                process += l.step_bytes;
                out.push(w.waker.clone());
            } else if w.deferred {
                out.push(w.waker.clone());
            }
        }
        out
    }
}

impl PartialBudget {
    /// D-101's and D-121's numbers on the wall clock.
    pub(crate) fn new() -> PartialBudget {
        PartialBudget::with_limits(PartialLimits::DEFAULT)
    }

    pub(crate) fn with_limits(limits: PartialLimits) -> PartialBudget {
        PartialBudget::with_clock(limits, Arc::new(Instant::now))
    }

    pub(crate) fn with_clock(limits: PartialLimits, clock: Clock) -> PartialBudget {
        PartialBudget {
            inner: Arc::new(Inner {
                limits,
                clock,
                ledger: OnceLock::new(),
                pool: Mutex::new(Pool::default()),
                next_id: AtomicU64::new(0),
                peak_logged: AtomicU64::new(0),
            }),
        }
    }

    /// Charges every step to `ledger` from now on (the process's ledger; the first one stays).
    pub(crate) fn attach_ledger(&self, ledger: &MemoryLedger) {
        let _ = self.inner.ledger.get_or_init(|| ledger.clone());
    }

    /// The gate of one socket from `ip`.
    pub fn gate(&self, ip: &str) -> Arc<dyn ReadGate> {
        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        let ip: Arc<str> = Arc::from(ip);
        self.inner.pool().holders.insert(
            id,
            Holder {
                ip,
                steps: 0,
                charges: Vec::new(),
                started: None,
                evicted: false,
                seen: 0,
                waker: None,
                progress: VecDeque::new(),
            },
        );
        Arc::new(SocketGate { inner: self.inner.clone(), id, state: Mutex::new(GateState::default()) })
    }

    /// Diagnostics: the sockets' Σ partial bytes as their gates last saw them.
    #[cfg(test)]
    pub(crate) fn partial_seen(&self) -> u64 {
        self.inner.pool().seen
    }

    /// Bytes drawn from the process budget and from `ip`'s.
    #[cfg(test)]
    pub(crate) fn used(&self, ip: &str) -> (u64, u64) {
        let pool = self.inner.pool();
        (pool.process, pool.ip_used(ip))
    }
}

/// One socket's gate.
struct SocketGate {
    inner: Arc<Inner>,
    id: u64,
    state: Mutex<GateState>,
}

#[derive(Default)]
struct GateState {
    /// The stall window, while a frame is partial.
    window: Option<Window>,
    /// Since when a budget pauses the socket (that time doesn't count against the window).
    paused: Option<Instant>,
    /// Wakes the reader at the next deadline, and the deadline it is set for.
    timer: Option<(Pin<Box<Sleep>>, Instant)>,
}

struct Window {
    /// Bytes read when the window started.
    read0: u64,
    deadline: Instant,
}

/// Diagnostics: the pool at a new peak of the sockets' Σ partial bytes.
struct Peak {
    partial: u64,
    drawn: u64,
    holding: usize,
    evictions: u64,
}

fn timed_out() -> io::Error {
    io::Error::new(io::ErrorKind::TimedOut, "partial frame stalled")
}

fn too_old() -> io::Error {
    io::Error::new(io::ErrorKind::TimedOut, "partial frame outlived its lifetime")
}

fn evicted() -> io::Error {
    io::Error::new(io::ErrorKind::ConnectionAborted, "partial frame evicted")
}

impl SocketGate {
    fn state(&self) -> MutexGuard<'_, GateState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Diagnostics: the pool's numbers when the sockets' Σ partial bytes passes its highest
    /// logged value by a MiB (the process's lifetime peak; logged by `log_peak`).
    fn note_peak(&self, pool: &Pool) -> Option<Peak> {
        let peak = self.inner.peak_logged.load(Ordering::Relaxed);
        if pool.seen < peak.saturating_add(1 << 20) {
            return None;
        }
        self.inner.peak_logged.store(pool.seen, Ordering::Relaxed);
        Some(Peak {
            partial: pool.seen,
            drawn: pool.process,
            holding: pool.holders.values().filter(|h| h.seen > 0).count(),
            evictions: pool.evictions,
        })
    }

    /// Logs `note_peak`'s numbers at debug with the ledger's total (taken outside the pool's lock).
    fn log_peak(&self, p: Peak) {
        let ledger = self.inner.ledger.get().map_or(0, |l| l.total());
        tracing::debug!(
            partial_bytes = p.partial,
            drawn_bytes = p.drawn,
            ledger_bytes = ledger,
            holding = p.holding,
            evictions = p.evictions,
            "partial peak"
        );
    }

    /// Returns every step drawn, forgets the message's start, and wakes the waiters it makes
    /// room for.
    fn release(&self) {
        let l = &self.inner.limits;
        let wakers = {
            let mut pool = self.inner.pool();
            if let Some(h) = pool.holders.get_mut(&self.id) {
                h.started = None;
                h.progress.clear();
            }
            if !pool.release(l, self.id) {
                return;
            }
            pool.wakeable(l)
        };
        for w in wakers {
            w.wake();
        }
    }

    /// Draws steps until `partial` is covered. `Err`: a budget is full and no holder can be
    /// evicted (queued for a wake; `Some(t)`: a holder in the way turns evictable at `t`).
    fn draw(&self, partial: u64, now: Instant, waker: &Waker) -> Result<(), Wait> {
        let l = &self.inner.limits;
        let mut woken = Vec::new();
        let result = {
            let mut pool = self.inner.pool();
            let mut result = Ok(());
            let mut drew = false;
            loop {
                let steps = pool.holders.get(&self.id).map_or(0, |h| h.steps);
                if partial < l.free_bytes.saturating_add(steps.saturating_mul(l.step_bytes)) {
                    break;
                }
                if let Err(wait) = pool.try_draw(l, self.id, now, waker, &mut woken) {
                    result = Err(wait);
                    break;
                }
                drew = true;
                let charge = self.inner.ledger.get().map(|ledger| ledger.note_doc_overhead(l.step_bytes));
                if let (Some(c), Some(h)) = (charge, pool.holders.get_mut(&self.id)) {
                    h.charges.push(c);
                }
            }
            // A waiter served or room made by an eviction: those behind may fit too.
            if drew || !woken.is_empty() {
                woken.extend(pool.wakeable(l));
            }
            result
        };
        for w in woken {
            w.wake();
        }
        result
    }

    /// Sets the timer for `deadline` and polls it; true if the clock has reached `deadline`.
    fn arm(&self, st: &mut GateState, cx: &mut Context<'_>, deadline: Instant) -> bool {
        loop {
            let now = (self.inner.clock)();
            if now >= deadline {
                return true;
            }
            let at = tokio::time::Instant::now() + deadline.saturating_duration_since(now);
            match st.timer.as_mut() {
                Some((_, d)) if *d == deadline => {}
                Some((sleep, d)) => {
                    sleep.as_mut().reset(at);
                    *d = deadline;
                }
                None => st.timer = Some((Box::pin(tokio::time::sleep_until(at)), deadline)),
            }
            let Some((sleep, _)) = st.timer.as_mut() else { return false };
            match sleep.as_mut().poll(cx) {
                Poll::Pending => return false,
                // The clock may be behind the timer (a test clock): check it and set it again.
                Poll::Ready(()) => st.timer = None,
            }
        }
    }

    /// Fails the read: releases the draws first, so others needn't wait for the drop.
    fn fail(&self, st: &mut GateState, e: io::Error) -> Poll<io::Result<()>> {
        st.window = None;
        st.paused = None;
        st.timer = None;
        self.release();
        Poll::Ready(Err(e))
    }
}

impl ReadGate for SocketGate {
    fn poll_read(&self, cx: &mut Context<'_>, counters: &IoCounters) -> Poll<io::Result<()>> {
        let l = self.inner.limits;
        let partial = counters.partial();
        let read = counters.read();
        let mut st = self.state();
        let now = (self.inner.clock)();
        let started = {
            let mut pool = self.inner.pool();
            let Some(h) = pool.holders.get_mut(&self.id) else { return Poll::Ready(Err(evicted())) };
            if h.evicted {
                drop(pool);
                return self.fail(&mut st, evicted());
            }
            if !h.waker.as_ref().is_some_and(|w| w.will_wake(cx.waker())) {
                h.waker = Some(cx.waker().clone());
            }
            let before = std::mem::replace(&mut h.seen, partial);
            h.note_progress(now, PARTIAL_PROGRESS_WINDOW);
            let started = if partial == 0 { None } else { Some(*h.started.get_or_insert(now)) };
            pool.seen = pool.seen.saturating_sub(before).saturating_add(partial);
            let peak = self.note_peak(&pool);
            drop(pool);
            if let Some(p) = peak {
                self.log_peak(p);
            }
            started
        };
        let Some(started) = started else {
            // Between messages: nothing to budget or time.
            st.window = None;
            st.paused = None;
            st.timer = None;
            self.release();
            return Poll::Ready(Ok(()));
        };
        let expires = started + l.max_lifetime;
        if now >= expires {
            return self.fail(&mut st, too_old());
        }
        if let Err(retry_at) = self.draw(partial, now, cx.waker()) {
            if st.paused.is_none() {
                st.paused = Some(now);
            }
            // Wake at the end of its lifetime, or when a holder in the way turns evictable.
            let deadline = retry_at.map_or(expires, |r| r.min(expires));
            if self.arm(&mut st, cx, deadline) {
                // Already due: poll again at once.
                st.timer = None;
                cx.waker().wake_by_ref();
            }
            return Poll::Pending;
        }
        if let Some(since) = st.paused.take() {
            if let Some(w) = st.window.as_mut() {
                w.deadline += now.saturating_duration_since(since);
            }
        }
        let window = match st.window.as_mut() {
            Some(w) if read.saturating_sub(w.read0) >= l.stall_bytes => {
                *w = Window { read0: read, deadline: now + l.stall_window };
                w.deadline
            }
            Some(w) if now >= w.deadline => return self.fail(&mut st, timed_out()),
            Some(w) => w.deadline,
            None => {
                let deadline = now + l.stall_window;
                st.window = Some(Window { read0: read, deadline });
                deadline
            }
        };
        // Wake the reader at the next deadline, in case the peer sends nothing more.
        if self.arm(&mut st, cx, window.min(expires)) {
            let e = if window <= expires { timed_out() } else { too_old() };
            return self.fail(&mut st, e);
        }
        Poll::Ready(Ok(()))
    }

    fn delivered(&self) {
        let mut st = self.state();
        st.window = None;
        st.paused = None;
        st.timer = None;
        self.release();
    }
}

impl Drop for SocketGate {
    fn drop(&mut self) {
        let l = &self.inner.limits;
        let wakers = {
            let mut pool = self.inner.pool();
            let freed = pool.release(l, self.id);
            if let Some(h) = pool.holders.remove(&self.id) {
                pool.seen = pool.seen.saturating_sub(h.seen);
            }
            if freed {
                pool.wakeable(l)
            } else {
                Vec::new()
            }
        };
        for w in wakers {
            w.wake();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;
    use std::task::Wake;

    const KIB: u64 = 1024;
    const STEP: u64 = 64 * KIB;

    /// A waker that records being woken.
    #[derive(Default)]
    struct Flag(AtomicBool);

    impl Wake for Flag {
        fn wake(self: Arc<Self>) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    /// A clock the test moves by hand.
    #[derive(Clone)]
    struct FakeClock {
        base: Instant,
        offset: Arc<Mutex<Duration>>,
    }

    impl FakeClock {
        fn new() -> FakeClock {
            FakeClock { base: Instant::now(), offset: Arc::new(Mutex::new(Duration::ZERO)) }
        }
        fn advance(&self, secs: u64) {
            *self.offset.lock().unwrap() += Duration::from_secs(secs);
        }
        fn clock(&self) -> Clock {
            let c = self.clone();
            Arc::new(move || c.base + *c.offset.lock().unwrap())
        }
    }

    /// One socket: its gate, counters and waker.
    struct Sock {
        gate: Arc<dyn ReadGate>,
        counters: Arc<IoCounters>,
        flag: Arc<Flag>,
    }

    impl Sock {
        fn new(budget: &PartialBudget, ip: &str) -> Sock {
            let gate = budget.gate(ip);
            let counters = IoCounters::new();
            counters.attach_gate(gate.clone());
            Sock { gate, counters, flag: Arc::new(Flag::default()) }
        }
        fn poll(&self) -> Poll<io::Result<()>> {
            let w = Waker::from(self.flag.clone());
            self.gate.poll_read(&mut Context::from_waker(&w), &self.counters)
        }
        /// True: read now; false: paused. Panics if the gate drops the socket.
        fn ready(&self) -> bool {
            match self.poll() {
                Poll::Ready(Ok(())) => true,
                Poll::Pending => false,
                Poll::Ready(Err(e)) => panic!("dropped: {e}"),
            }
        }
        fn dropped(&self) -> bool {
            matches!(self.poll(), Poll::Ready(Err(e)) if e.kind() == io::ErrorKind::TimedOut)
        }
        /// Dropped by D-121.2's eviction (a draw elsewhere took its steps).
        fn evicted(&self) -> bool {
            matches!(self.poll(), Poll::Ready(Err(e)) if e.kind() == io::ErrorKind::ConnectionAborted)
        }
        fn woken(&self) -> bool {
            self.flag.0.swap(false, Ordering::SeqCst)
        }
        /// `n` bytes arrive (as `CountingIo` counts them after the gate admits).
        fn read(&self, n: u64) {
            self.counters.add_read(n as usize);
        }
        /// Polls and reads `n` bytes in 16 KiB reads, as tungstenite does; false if paused.
        fn feed(&self, n: u64) -> bool {
            let mut left = n;
            while left > 0 {
                if !self.ready() {
                    return false;
                }
                let r = left.min(16 * KIB);
                self.read(r);
                left -= r;
            }
            true
        }
    }

    fn limits(process_steps: u64, ip_steps: u64) -> PartialLimits {
        PartialLimits { process_bytes: process_steps * STEP, per_ip_bytes: ip_steps * STEP, ..PartialLimits::DEFAULT }
    }

    #[test]
    fn the_numbers_are_d101s() {
        let l = PartialLimits::DEFAULT;
        assert_eq!((l.free_bytes, l.step_bytes), (64 * KIB, 64 * KIB));
        assert_eq!((l.process_bytes, l.per_ip_bytes), (256 * 1024 * KIB, 16 * 1024 * KIB), "D-121.2c: 16 MiB per IP");
        assert_eq!((l.stall_bytes, l.stall_window), (16 * KIB, Duration::from_secs(30)));
    }

    /// R7-PD diagnostics: the pool sums every socket's partial bytes as its gate last saw
    /// them; a delivery or a dropped socket takes its bytes off.
    #[tokio::test]
    async fn the_pool_sums_partial_bytes_for_diagnostics() {
        let budget = PartialBudget::new();
        let a = Sock::new(&budget, "a");
        let b = Sock::new(&budget, "b");
        assert!(a.feed(100 * KIB) && a.ready());
        assert!(b.feed(30 * KIB) && b.ready());
        assert_eq!(budget.partial_seen(), 130 * KIB);
        a.counters.mark_delivered();
        assert!(a.ready());
        assert_eq!(budget.partial_seen(), 30 * KIB);
        drop(b);
        assert_eq!(budget.partial_seen(), 0);
    }

    #[tokio::test]
    async fn a_the_first_64_kib_are_free() {
        // No budget at all: only the free bytes can be read.
        let budget = PartialBudget::with_limits(limits(0, 0));
        let s = Sock::new(&budget, "1.1.1.1");
        assert!(s.feed(64 * KIB), "the first 64 KiB need no draw");
        assert!(!s.ready(), "past 64 KiB the read pauses");
        assert_eq!(budget.used("1.1.1.1"), (0, 0));
    }

    #[tokio::test]
    async fn b_a_full_process_budget_pauses_reads_until_a_release() {
        let budget = PartialBudget::with_limits(limits(2, 100));
        let a = Sock::new(&budget, "a");
        assert!(a.feed(3 * STEP), "64 KiB free + 2 steps");
        assert_eq!(budget.used("a"), (2 * STEP, 2 * STEP));
        let b = Sock::new(&budget, "b");
        assert!(b.feed(STEP));
        assert!(!b.ready(), "the process budget is full");
        assert!(!b.woken());
        a.counters.mark_delivered();
        assert!(b.woken(), "a release wakes the waiter");
        assert!(b.ready());
        assert_eq!(budget.used("b"), (STEP, STEP));
    }

    #[tokio::test]
    async fn b_a_full_ip_budget_pauses_that_ip_only() {
        let budget = PartialBudget::with_limits(limits(100, 1));
        let a = Sock::new(&budget, "x");
        assert!(a.feed(STEP) && a.ready());
        let b = Sock::new(&budget, "x");
        assert!(b.feed(STEP));
        assert!(!b.ready(), "ip x's budget is full");
        let c = Sock::new(&budget, "y");
        assert!(c.feed(STEP) && c.ready(), "ip y has room");
        drop(a);
        assert!(b.woken(), "the closed socket's release wakes the waiter");
        assert!(b.ready());
        assert_eq!(budget.used("x"), (2 * STEP, STEP));
    }

    #[tokio::test]
    async fn b_waiters_are_served_first_come_first_served() {
        let budget = PartialBudget::with_limits(limits(1, 100));
        let a = Sock::new(&budget, "a");
        assert!(a.feed(STEP) && a.ready());
        let b = Sock::new(&budget, "b");
        let c = Sock::new(&budget, "c");
        assert!(b.feed(STEP) && !b.ready());
        assert!(c.feed(STEP) && !c.ready());
        a.counters.mark_delivered();
        assert!(b.woken() && !c.woken(), "one step free: the oldest waiter is woken");
        assert!(!c.ready(), "the newer waiter can't take the oldest's step");
        assert!(b.ready());
        b.counters.mark_delivered();
        assert!(c.woken() && c.ready());
    }

    #[tokio::test]
    async fn c_delivery_and_close_release_the_draws_at_once() {
        let budget = PartialBudget::new();
        let a = Sock::new(&budget, "a");
        assert!(a.feed(3 * STEP) && a.ready());
        assert_eq!(budget.used("a"), (3 * STEP, 3 * STEP));
        a.counters.mark_delivered();
        assert_eq!(budget.used("a"), (0, 0), "released on delivery, before any read");
        assert!(a.feed(2 * STEP) && a.ready());
        assert_eq!(budget.used("a"), (2 * STEP, 2 * STEP));
        drop(a);
        assert_eq!(budget.used("a"), (0, 0), "released on close");
    }

    #[tokio::test]
    async fn d_a_partial_frame_short_of_16_kib_per_30_s_is_dropped() {
        let clock = FakeClock::new();
        let budget = PartialBudget::with_clock(PartialLimits::DEFAULT, clock.clock());
        let s = Sock::new(&budget, "a");
        assert!(s.ready(), "between messages nothing is timed");
        clock.advance(100);
        assert!(s.feed(16 * KIB) && s.ready());
        clock.advance(29);
        s.read(15 * KIB);
        assert!(s.ready(), "within the window");
        clock.advance(2);
        assert!(s.dropped(), "15 KiB in 31 s");
    }

    #[tokio::test]
    async fn d_16_kib_per_30_s_keeps_a_slow_upload() {
        let clock = FakeClock::new();
        let budget = PartialBudget::with_clock(PartialLimits::DEFAULT, clock.clock());
        let s = Sock::new(&budget, "a");
        assert!(s.feed(16 * KIB) && s.ready());
        // 4 windows: 116 s, within D-121.2a's 120 s lifetime.
        for _ in 0..4 {
            clock.advance(29);
            s.read(16 * KIB);
            assert!(s.ready());
        }
        s.counters.mark_delivered();
        clock.advance(120);
        assert!(s.ready(), "an idle socket between messages is not timed");
    }

    #[tokio::test]
    async fn d_budget_paused_time_does_not_count() {
        let clock = FakeClock::new();
        // D-121.2b's eviction is off here: this row is about the stall window alone.
        let l = PartialLimits { evict_age: Duration::from_secs(1_000), ..limits(1, 100) };
        let budget = PartialBudget::with_clock(l, clock.clock());
        let h = Sock::new(&budget, "h");
        assert!(h.feed(STEP) && h.ready());
        let s = Sock::new(&budget, "s");
        assert!(s.feed(STEP));
        assert!(!s.ready(), "paused by the full budget");
        clock.advance(60);
        assert!(!s.ready(), "still paused, not dropped");
        h.counters.mark_delivered();
        assert!(s.woken());
        assert!(s.ready(), "60 s paused don't count");
        clock.advance(29);
        assert!(s.ready());
        clock.advance(2);
        assert!(s.dropped(), "31 s polled without 16 KiB");
    }

    #[tokio::test]
    async fn d_the_stall_timer_wakes_a_silent_reader() {
        let l = PartialLimits { stall_window: Duration::from_millis(50), ..PartialLimits::DEFAULT };
        let budget = PartialBudget::with_limits(l);
        let s = Sock::new(&budget, "a");
        assert!(s.feed(16 * KIB) && s.ready());
        assert!(!s.woken());
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(s.woken(), "woken at the deadline");
        assert!(s.dropped());
    }

    #[tokio::test]
    async fn e_the_ledger_follows_the_draws() {
        let ledger = MemoryLedger::default();
        let budget = PartialBudget::new();
        budget.attach_ledger(&ledger);
        let a = Sock::new(&budget, "a");
        assert!(a.feed(STEP) && a.ready());
        assert_eq!(ledger.total(), STEP);
        assert!(a.feed(STEP) && a.ready());
        assert_eq!(ledger.total(), 2 * STEP);
        let b = Sock::new(&budget, "b");
        assert!(b.feed(STEP) && b.ready());
        assert_eq!(ledger.total(), 3 * STEP);
        a.counters.mark_delivered();
        assert_eq!(ledger.total(), STEP);
        drop(b);
        assert_eq!(ledger.total(), 0);
    }

    // ── D-121.2 (R6-P): a 120 s lifetime, eviction of the largest old holder, 16 MiB per IP.

    #[tokio::test]
    async fn h2a_a_paused_partial_message_lives_at_most_120_s() {
        let clock = FakeClock::new();
        // No budget at all: past its free bytes the socket is paused for good.
        let budget = PartialBudget::with_clock(limits(0, 0), clock.clock());
        let s = Sock::new(&budget, "a");
        assert!(s.feed(64 * KIB));
        assert!(!s.ready(), "paused");
        clock.advance(119);
        assert!(!s.ready(), "paused 119 s: still alive");
        clock.advance(2);
        assert!(s.dropped(), "121 s since its first byte, paused or not");
    }

    #[tokio::test]
    async fn h2a_a_trickling_upload_lives_at_most_120_s() {
        let clock = FakeClock::new();
        let budget = PartialBudget::with_clock(PartialLimits::DEFAULT, clock.clock());
        let s = Sock::new(&budget, "a");
        assert!(s.feed(16 * KIB) && s.ready());
        for _ in 0..4 {
            clock.advance(29);
            s.read(16 * KIB);
            assert!(s.ready(), "16 KiB per 29 s keeps the stall window");
        }
        clock.advance(5);
        s.read(16 * KIB);
        assert!(s.dropped(), "121 s since the message's first byte");
    }

    #[tokio::test]
    async fn h2a_a_new_message_starts_a_new_lifetime() {
        let clock = FakeClock::new();
        let budget = PartialBudget::with_clock(PartialLimits::DEFAULT, clock.clock());
        let s = Sock::new(&budget, "a");
        assert!(s.feed(16 * KIB) && s.ready());
        clock.advance(25);
        s.read(16 * KIB);
        s.counters.mark_delivered();
        clock.advance(100);
        assert!(s.ready(), "between messages nothing is timed");
        assert!(s.feed(16 * KIB) && s.ready());
        clock.advance(25);
        s.read(16 * KIB);
        assert!(s.ready(), "the new message is 25 s old");
    }

    #[tokio::test]
    async fn h2b_a_full_budget_evicts_the_largest_holder_older_than_2_s() {
        let clock = FakeClock::new();
        let budget = PartialBudget::with_clock(limits(4, 100), clock.clock());
        let big = Sock::new(&budget, "a");
        assert!(big.feed(3 * STEP) && big.ready(), "3 steps");
        let small = Sock::new(&budget, "b");
        assert!(small.feed(STEP) && small.ready(), "1 step: the budget is full");
        assert_eq!(budget.used("a"), (4 * STEP, 3 * STEP));
        clock.advance(3);
        let c = Sock::new(&budget, "c");
        assert!(c.feed(STEP));
        assert!(c.ready(), "the newcomer is admitted at once");
        assert!(big.evicted(), "the largest holder is dropped");
        assert!(small.ready(), "the smaller holder stays");
        assert_eq!(budget.used("a"), (2 * STEP, 0), "the evicted holder's draws are released");
        assert_eq!(budget.used("c"), (2 * STEP, STEP));
    }

    #[tokio::test]
    async fn h2b_a_holder_younger_than_2_s_is_not_evicted() {
        let clock = FakeClock::new();
        let budget = PartialBudget::with_clock(limits(1, 100), clock.clock());
        let h = Sock::new(&budget, "h");
        assert!(h.feed(STEP) && h.ready());
        clock.advance(1);
        let c = Sock::new(&budget, "c");
        assert!(c.feed(STEP));
        assert!(!c.ready(), "the holder is 1 s old: the newcomer waits");
        assert!(h.ready(), "not evicted");
        clock.advance(1);
        assert!(c.ready(), "2 s old: now it is evicted and the newcomer admitted");
        assert!(h.evicted());
    }

    #[tokio::test]
    async fn h2b_a_full_ip_budget_evicts_within_that_ip() {
        let clock = FakeClock::new();
        let budget = PartialBudget::with_clock(limits(100, 2), clock.clock());
        let y = Sock::new(&budget, "y");
        assert!(y.feed(2 * STEP) && y.ready(), "y holds as much as x1 will, and is older");
        clock.advance(1);
        let x1 = Sock::new(&budget, "x");
        assert!(x1.feed(2 * STEP) && x1.ready(), "ip x's budget is full");
        clock.advance(3);
        let x2 = Sock::new(&budget, "x");
        assert!(x2.feed(STEP) && x2.ready(), "x2 evicts within its IP");
        assert!(x1.evicted());
        assert!(y.ready(), "another IP's holder doesn't free ip x's budget");
    }

    #[tokio::test]
    async fn h2b_a_waiter_is_woken_when_a_holder_turns_evictable() {
        let l = PartialLimits {
            process_bytes: STEP,
            evict_age: Duration::from_millis(50),
            ..PartialLimits::DEFAULT
        };
        let budget = PartialBudget::with_limits(l);
        let h = Sock::new(&budget, "h");
        assert!(h.feed(STEP) && h.ready());
        let c = Sock::new(&budget, "c");
        assert!(c.feed(STEP) && !c.ready(), "the holder is too young");
        assert!(!c.woken());
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(c.woken(), "woken when the holder can be evicted");
        assert!(c.ready());
        assert!(h.evicted());
    }

    #[tokio::test]
    async fn h2a_the_lifetime_timer_wakes_a_paused_reader() {
        let l = PartialLimits { max_lifetime: Duration::from_millis(50), ..limits(0, 0) };
        let budget = PartialBudget::with_limits(l);
        let s = Sock::new(&budget, "a");
        assert!(s.feed(64 * KIB) && !s.ready());
        assert!(!s.woken());
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(s.woken(), "woken at the end of its lifetime");
        assert!(s.dropped());
    }

    // ── D-130.1 (R9-E): the victim is from the IP holding the most drawn bytes, then its slowest holder.

    /// (a) The process budget is full of 1-step holders from attacker IPs (4 each) and one
    /// honest IP's 3-step frame, still progressing: a new draw evicts an attacker's holder.
    #[tokio::test]
    async fn d130a_a_full_process_budget_evicts_from_the_ip_holding_the_most_not_the_largest_frame() {
        let clock = FakeClock::new();
        let budget = PartialBudget::with_clock(limits(15, 4), clock.clock());
        let attackers: Vec<Sock> = (0..12).map(|i| Sock::new(&budget, &format!("10.0.0.{}", i / 4))).collect();
        for a in &attackers {
            assert!(a.feed(STEP) && a.ready(), "1 step each");
        }
        let honest = Sock::new(&budget, "198.51.100.7");
        assert!(honest.feed(3 * STEP) && honest.ready(), "3 steps: the process budget is full");
        assert_eq!(budget.used("198.51.100.7"), (15 * STEP, 3 * STEP));
        for _ in 0..3 {
            clock.advance(1);
            honest.read(16 * KIB);
            assert!(honest.ready(), "the honest frame keeps arriving, within its steps");
        }
        let newcomer = Sock::new(&budget, "10.0.9.9");
        assert!(newcomer.feed(STEP) && newcomer.ready(), "admitted by an eviction");
        assert!(honest.ready(), "the honest frame from a small-share IP is not the victim");
        let evicted = attackers.iter().filter(|a| a.evicted()).count();
        assert_eq!(evicted, 1, "one attacker holder is evicted");
        assert_eq!(budget.used("198.51.100.7"), (15 * STEP, 3 * STEP));
    }

    /// (b) Within one IP (its budget full), the holder with the lowest progress rate goes first,
    /// even when another of its holders has drawn more.
    #[tokio::test]
    async fn d130b_within_one_ip_the_slowest_holder_is_evicted_first() {
        let clock = FakeClock::new();
        let budget = PartialBudget::with_clock(limits(100, 4), clock.clock());
        let slow = Sock::new(&budget, "x");
        assert!(slow.feed(STEP) && slow.ready(), "1 step, then nothing more");
        clock.advance(8);
        let fast = Sock::new(&budget, "x");
        assert!(fast.feed(STEP) && fast.ready());
        clock.advance(2);
        assert!(fast.feed(2 * STEP) && fast.ready(), "3 steps in 2 s: the IP's budget is full");
        assert_eq!(budget.used("x"), (4 * STEP, 4 * STEP));
        let x3 = Sock::new(&budget, "x");
        assert!(x3.feed(STEP) && x3.ready(), "admitted by an eviction within ip x");
        assert!(slow.evicted(), "64 KiB in 10 s is the slowest");
        assert!(fast.ready(), "192 KiB in 2 s stays");
    }

    /// (b) The same in the process budget: within the chosen IP, the slowest holder goes.
    #[tokio::test]
    async fn d130b_in_the_process_budget_the_chosen_ips_slowest_holder_is_evicted() {
        let clock = FakeClock::new();
        let budget = PartialBudget::with_clock(limits(5, 100), clock.clock());
        let slow = Sock::new(&budget, "x");
        assert!(slow.feed(STEP) && slow.ready());
        clock.advance(8);
        let fast = Sock::new(&budget, "x");
        assert!(fast.feed(STEP) && fast.ready());
        clock.advance(2);
        assert!(fast.feed(2 * STEP) && fast.ready(), "x holds 4 steps");
        let y = Sock::new(&budget, "y");
        assert!(y.feed(STEP) && y.ready(), "y holds 1: the process budget is full");
        clock.advance(2);
        let z = Sock::new(&budget, "z");
        assert!(z.feed(STEP) && z.ready(), "admitted by an eviction");
        assert!(slow.evicted(), "ip x holds the most; its slowest holder goes");
        assert!(fast.ready() && y.ready());
    }

    fn cand(id: u64, ip_drawn: u64, bytes: u64, protected: bool, recent: u64) -> Candidate {
        let t0 = Instant::now();
        Candidate { id, protected, recent, window: 2_000_000_000, ip_drawn, bytes, age: 5_000_000_000, started: t0 }
    }

    /// D-208 (a): 64 attacker IPs trickling 40 KiB/s (protected) against one honest 1 MiB/s
    /// upload holding more: the first 64 victims are all attackers.
    #[test]
    fn d208a_among_protected_holders_the_slowest_goes_first() {
        const MIB: u64 = 1024 * 1024;
        let mut cs: Vec<Candidate> = (0..64).map(|i| cand(i, 4 * MIB, 4 * MIB, true, 80 * KIB)).collect();
        cs.push(cand(1000, 4 * MIB + 800 * KIB, 4 * MIB + 800 * KIB, true, 2 * MIB));
        let mut order = Vec::new();
        while !cs.is_empty() {
            let mut best = 0;
            for i in 1..cs.len() {
                if cs[i].goes_before(&cs[best]) {
                    best = i;
                }
            }
            order.push(cs.remove(best).id);
        }
        assert!(order[..64].iter().all(|&id| id < 64), "attackers first");
        assert_eq!(order[64], 1000);
    }

    /// D-208 (b): unprotected holders still go before protected ones, however slow the latter.
    #[test]
    fn d208b_unprotected_still_go_before_protected() {
        let slow_protected = cand(1, 100, 100, true, 0);
        let unprotected = cand(2, 1, 1_000_000, false, 1_000_000);
        assert!(unprotected.goes_before(&slow_protected));
        assert!(!slow_protected.goes_before(&unprotected));
    }

    /// D-208 (c): protected holders with equal rates fall back to D-130's order (most ip_drawn).
    #[test]
    fn d208c_equal_protected_rates_fall_back_to_d130() {
        let a = cand(1, 10, 500, true, 64 * KIB);
        let b = cand(2, 20, 500, true, 64 * KIB);
        assert!(b.goes_before(&a) && !a.goes_before(&b));
    }

    // ── D-134 (R11-E): a steadily progressing holder is protected; the partial key is the /56.

    /// (a) The repro shape at reduced scale: 8 attacker IPs each hold one stalled 2-step
    /// frame, smaller than the honest upload, which arrives steadily (64 KiB/s) and so holds the
    /// most of any IP. Newcomers' draws evict stalled holders, never the honest one.
    #[tokio::test]
    async fn d134a_stalled_small_holders_are_evicted_before_a_steady_larger_upload() {
        let clock = FakeClock::new();
        let budget = PartialBudget::with_clock(limits(20, 100), clock.clock());
        let attackers: Vec<Sock> = (0..8).map(|i| Sock::new(&budget, &format!("10.0.0.{i}"))).collect();
        for a in &attackers {
            assert!(a.feed(2 * STEP) && a.ready(), "2 steps each, then nothing more");
        }
        let honest = Sock::new(&budget, "198.51.100.7");
        assert!(honest.feed(STEP) && honest.ready());
        for _ in 0..3 {
            clock.advance(1);
            assert!(honest.feed(STEP) && honest.ready(), "64 KiB per second");
        }
        assert_eq!(budget.used("198.51.100.7"), (20 * STEP, 4 * STEP), "the budget is full; honest's IP holds the most");
        let mut newcomers = Vec::new();
        for round in 0..4 {
            let newcomer = Sock::new(&budget, &format!("10.0.9.{round}"));
            assert!(newcomer.feed(STEP) && newcomer.ready(), "round {round}: admitted by an eviction");
            newcomers.push(newcomer);
            assert!(honest.ready(), "round {round}: the steady upload is not the victim");
            clock.advance(1);
            assert!(honest.feed(STEP) && honest.ready(), "round {round}: the honest upload keeps drawing");
        }
        let evicted = attackers.iter().filter(|a| a.evicted()).count();
        assert!(evicted >= 4, "stalled holders were evicted ({evicted})");
    }

    /// (b) With only protected holders, D-130's order still applies: the IP holding the most,
    /// then its slowest holder.
    #[tokio::test]
    async fn d134b_with_only_protected_holders_d130s_order_applies() {
        let clock = FakeClock::new();
        let budget = PartialBudget::with_clock(limits(7, 100), clock.clock());
        let x_slow = Sock::new(&budget, "x");
        let x_fast = Sock::new(&budget, "x");
        let y = Sock::new(&budget, "y");
        for s in [&x_slow, &x_fast, &y] {
            assert!(s.feed(STEP) && s.ready(), "1 step each");
        }
        for _ in 0..2 {
            clock.advance(1);
            x_slow.read(32 * KIB);
            assert!(x_slow.ready(), "32 KiB/s: at the floor");
            assert!(x_fast.feed(STEP) && x_fast.ready(), "64 KiB/s");
            y.read(32 * KIB);
            assert!(y.ready(), "32 KiB/s: at the floor");
        }
        assert_eq!(budget.used("x"), (7 * STEP, 5 * STEP), "the budget is full; ip x holds the most");
        let z = Sock::new(&budget, "z");
        assert!(z.feed(STEP) && z.ready(), "admitted by evicting a protected holder");
        assert!(x_slow.evicted(), "ip x holds the most; its slowest holder goes");
        assert!(x_fast.ready() && y.ready());
    }

    /// (c) The partial budget keys IPv6 by its /56; rate limits keep the /64.
    #[test]
    fn d134c_the_partial_key_is_the_ipv6_slash56_and_rate_limit_keys_stay_slash64() {
        use crate::security::rate_limit::{client_ip, TrustedProxies};
        let h = axum::http::HeaderMap::new();
        let tp = TrustedProxies::default_list();
        let rl = |peer: &str| client_ip(&h, Some(peer.parse().unwrap()), &tp);
        let pk = |peer: &str| partial_ip_key(&rl(peer));
        let (a, b, c) = ("[2001:db8:1:200::a]:1", "[2001:db8:1:2ff:ffff::1]:2", "[2001:db8:1:300::a]:1");
        assert_eq!(pk(a), pk(b), "one /56 shares a partial key");
        assert_ne!(pk(a), pk(c), "different /56s don't");
        assert_ne!(rl(a), rl(b), "their rate-limit keys stay /64");
        assert_eq!(rl(a), "2001:db8:1:200::/64");
        assert_eq!(pk(a), "2001:db8:1:200::/56");
        assert_eq!(pk("1.2.3.4:1"), "1.2.3.4", "IPv4 unchanged");
        assert_ne!(pk("1.2.3.4:1"), pk("1.2.3.5:1"));
        assert_eq!(pk("[::ffff:1.2.3.4]:1"), "1.2.3.4", "IPv4-mapped is keyed as IPv4");
        assert_eq!(partial_ip_key("2001:db8:1:2ff::1"), "2001:db8:1:200::/56", "a bare address too");
        assert_eq!(partial_ip_key("unknown"), "unknown");
    }

    #[test]
    fn h2_the_numbers_are_d121s() {
        let l = PartialLimits::DEFAULT;
        assert_eq!(PARTIAL_MAX_MS, 120_000);
        assert_eq!(l.max_lifetime, Duration::from_secs(120));
        assert_eq!(l.evict_age, Duration::from_secs(2));
        assert_eq!(l.per_ip_bytes, 16 * 1024 * KIB);
    }
}
