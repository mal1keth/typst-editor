//! D-101's partial-frame budgets and stall rule, enforced through each socket's `ReadGate`.
//!
//! A socket's partial bytes (read since its last delivered message, `IoCounters::partial`) are
//! free up to 64 KiB; above that it draws 64 KiB steps from a process budget (256 MiB) and its
//! IP's budget (64 MiB), each step also held as a ledger charge (`note_doc_overhead`). When a
//! step can't be drawn the read pauses (TCP backpressure) until a release wakes it; waiters
//! are served first come, first served. A delivered message releases its draws at once.
//!
//! Stall rule: while a frame is partial and the gate is polled (not paused by a budget), at
//! least 16 KiB must arrive within each 30 s, else the read fails (`TimedOut`) and the
//! connection drops without a close frame.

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

    /// A whole message was delivered (`IoCounters::mark_delivered`): release what it drew.
    fn delivered(&self) {}
}

/// D-101 `YJS_PARTIAL_FREE_BYTES`: partial bytes a socket holds without drawing.
pub(crate) const PARTIAL_FREE_BYTES: u64 = 64 * 1024;
/// D-101: the size of one draw from the budgets (and of its ledger charge).
pub(crate) const PARTIAL_STEP_BYTES: u64 = 64 * 1024;
/// D-101 `YJS_PARTIAL_PROCESS_BYTES`: the process budget for partial bytes above the free ones.
pub(crate) const PARTIAL_PROCESS_BYTES: u64 = 256 * 1024 * 1024;
/// D-101 `YJS_PARTIAL_PER_IP_BYTES`: one IP's budget for partial bytes above the free ones.
pub(crate) const PARTIAL_PER_IP_BYTES: u64 = 64 * 1024 * 1024;
/// D-101 `YJS_PARTIAL_STALL_BYTES`: bytes that must arrive per stall window.
pub(crate) const PARTIAL_STALL_BYTES: u64 = 16 * 1024;
/// D-101 `YJS_PARTIAL_STALL_MS`: the stall window.
pub(crate) const PARTIAL_STALL_WINDOW: Duration = Duration::from_secs(30);

/// The numbers a `PartialBudget` enforces.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PartialLimits {
    pub free_bytes: u64,
    pub step_bytes: u64,
    pub process_bytes: u64,
    pub per_ip_bytes: u64,
    pub stall_bytes: u64,
    pub stall_window: Duration,
}

impl PartialLimits {
    pub(crate) const DEFAULT: PartialLimits = PartialLimits {
        free_bytes: PARTIAL_FREE_BYTES,
        step_bytes: PARTIAL_STEP_BYTES,
        process_bytes: PARTIAL_PROCESS_BYTES,
        per_ip_bytes: PARTIAL_PER_IP_BYTES,
        stall_bytes: PARTIAL_STALL_BYTES,
        stall_window: PARTIAL_STALL_WINDOW,
    };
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
}

impl Inner {
    fn pool(&self) -> MutexGuard<'_, Pool> {
        self.pool.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// The budgets' use and the sockets waiting for room, oldest first.
#[derive(Default)]
struct Pool {
    process: u64,
    per_ip: HashMap<Arc<str>, u64>,
    waiters: VecDeque<Waiter>,
}

struct Waiter {
    id: u64,
    ip: Arc<str>,
    waker: Waker,
}

impl Pool {
    fn ip_used(&self, ip: &str) -> u64 {
        self.per_ip.get(ip).copied().unwrap_or(0)
    }

    /// Draws one step for socket `id` from `ip` if the budgets have room and no socket that
    /// waited longer could draw it; otherwise queues (or re-registers) the socket.
    fn try_draw(&mut self, l: &PartialLimits, id: u64, ip: &Arc<str>, waker: &Waker) -> bool {
        let pos = self.waiters.iter().position(|w| w.id == id);
        let process_room = self.process.saturating_add(l.step_bytes) <= l.process_bytes;
        let ip_room = |p: &Pool, ip: &str| p.ip_used(ip).saturating_add(l.step_bytes) <= l.per_ip_bytes;
        let ahead = pos.unwrap_or(self.waiters.len());
        let earlier_fits = self.waiters.iter().take(ahead).any(|w| ip_room(self, &w.ip));
        if process_room && ip_room(self, ip) && !earlier_fits {
            self.process += l.step_bytes;
            *self.per_ip.entry(ip.clone()).or_insert(0) += l.step_bytes;
            if let Some(p) = pos {
                self.waiters.remove(p);
            }
            return true;
        }
        match pos {
            Some(p) => self.waiters[p].waker.clone_from(waker),
            None => self.waiters.push_back(Waiter { id, ip: ip.clone(), waker: waker.clone() }),
        }
        false
    }

    /// Returns `steps` steps drawn from `ip`.
    fn release(&mut self, l: &PartialLimits, ip: &Arc<str>, steps: u64) {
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

    /// The wakers of the oldest waiters that the room now left can serve (one step each).
    fn wakeable(&self, l: &PartialLimits) -> Vec<Waker> {
        let mut process = self.process;
        let mut per_ip: HashMap<&str, u64> = HashMap::new();
        let mut out = Vec::new();
        for w in &self.waiters {
            if process.saturating_add(l.step_bytes) > l.process_bytes {
                break;
            }
            let used = per_ip.entry(&w.ip).or_insert_with(|| self.ip_used(&w.ip));
            if used.saturating_add(l.step_bytes) <= l.per_ip_bytes {
                *used += l.step_bytes;
                process += l.step_bytes;
                out.push(w.waker.clone());
            }
        }
        out
    }
}

impl PartialBudget {
    /// D-101's numbers on the wall clock.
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
            }),
        }
    }

    /// Charges every step to `ledger` from now on (the process's ledger; the first one stays).
    pub(crate) fn attach_ledger(&self, ledger: &MemoryLedger) {
        let _ = self.inner.ledger.get_or_init(|| ledger.clone());
    }

    /// The gate of one socket from `ip`.
    pub fn gate(&self, ip: &str) -> Arc<dyn ReadGate> {
        Arc::new(SocketGate {
            inner: self.inner.clone(),
            id: self.inner.next_id.fetch_add(1, Ordering::Relaxed),
            ip: Arc::from(ip),
            state: Mutex::new(GateState::default()),
        })
    }

    /// Bytes drawn from the process budget and from `ip`'s.
    #[cfg(test)]
    fn used(&self, ip: &str) -> (u64, u64) {
        let pool = self.inner.pool();
        (pool.process, pool.ip_used(ip))
    }
}

/// One socket's gate.
struct SocketGate {
    inner: Arc<Inner>,
    id: u64,
    ip: Arc<str>,
    state: Mutex<GateState>,
}

#[derive(Default)]
struct GateState {
    /// Steps drawn for the partial message.
    steps: u64,
    /// The ledger charge of each step.
    charges: Vec<WaitingBytes>,
    /// The stall window, while a frame is partial.
    window: Option<Window>,
    /// Since when a budget pauses the socket (that time doesn't count against the window).
    paused: Option<Instant>,
    /// Wakes the reader at the window's deadline, and the deadline it is set for.
    timer: Option<(Pin<Box<Sleep>>, Instant)>,
}

struct Window {
    /// Bytes read when the window started.
    read0: u64,
    deadline: Instant,
}

fn timed_out() -> io::Error {
    io::Error::new(io::ErrorKind::TimedOut, "partial frame stalled")
}

impl SocketGate {
    fn state(&self) -> MutexGuard<'_, GateState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Returns every step drawn and wakes the waiters it makes room for.
    fn release(&self, st: &mut GateState) {
        let l = &self.inner.limits;
        let wakers = {
            let mut pool = self.inner.pool();
            let queued = pool.forget(self.id);
            if st.steps == 0 && !queued {
                return;
            }
            pool.release(l, &self.ip, st.steps);
            pool.wakeable(l)
        };
        st.steps = 0;
        st.charges.clear();
        for w in wakers {
            w.wake();
        }
    }

    /// Draws steps until `partial` is covered; false if a budget is full (queued for a wake).
    fn draw(&self, st: &mut GateState, partial: u64, waker: &Waker) -> bool {
        let l = &self.inner.limits;
        while partial >= l.free_bytes.saturating_add(st.steps.saturating_mul(l.step_bytes)) {
            let (ok, wakers) = {
                let mut pool = self.inner.pool();
                let ok = pool.try_draw(l, self.id, &self.ip, waker);
                // A waiter served: those behind it may fit too.
                let wakers = if ok { pool.wakeable(l) } else { Vec::new() };
                (ok, wakers)
            };
            for w in wakers {
                w.wake();
            }
            if !ok {
                return false;
            }
            st.steps += 1;
            if let Some(ledger) = self.inner.ledger.get() {
                st.charges.push(ledger.note_doc_overhead(l.step_bytes));
            }
        }
        true
    }
}

impl ReadGate for SocketGate {
    fn poll_read(&self, cx: &mut Context<'_>, counters: &IoCounters) -> Poll<io::Result<()>> {
        let l = self.inner.limits;
        let partial = counters.partial();
        let read = counters.read();
        let mut st = self.state();
        if partial == 0 {
            // Between messages: nothing to budget or time.
            st.window = None;
            st.paused = None;
            st.timer = None;
            if st.steps > 0 {
                self.release(&mut st);
            }
            return Poll::Ready(Ok(()));
        }
        if !self.draw(&mut st, partial, cx.waker()) {
            if st.paused.is_none() {
                st.paused = Some((self.inner.clock)());
            }
            st.timer = None;
            return Poll::Pending;
        }
        let mut now = (self.inner.clock)();
        if let Some(since) = st.paused.take() {
            if let Some(w) = st.window.as_mut() {
                w.deadline += now.saturating_duration_since(since);
            }
        }
        let deadline = match st.window.as_mut() {
            Some(w) if read.saturating_sub(w.read0) >= l.stall_bytes => {
                *w = Window { read0: read, deadline: now + l.stall_window };
                w.deadline
            }
            Some(w) if now >= w.deadline => return Poll::Ready(Err(timed_out())),
            Some(w) => w.deadline,
            None => {
                let deadline = now + l.stall_window;
                st.window = Some(Window { read0: read, deadline });
                deadline
            }
        };
        // Wake the reader at the deadline, in case the peer sends nothing more.
        loop {
            let at = tokio::time::Instant::now() + deadline.saturating_duration_since(now);
            match st.timer.as_mut() {
                Some((_, d)) if *d == deadline => {}
                Some((sleep, d)) => {
                    sleep.as_mut().reset(at);
                    *d = deadline;
                }
                None => st.timer = Some((Box::pin(tokio::time::sleep_until(at)), deadline)),
            }
            let Some((sleep, _)) = st.timer.as_mut() else { break };
            match sleep.as_mut().poll(cx) {
                Poll::Pending => break,
                Poll::Ready(()) => {
                    now = (self.inner.clock)();
                    if now >= deadline {
                        return Poll::Ready(Err(timed_out()));
                    }
                    // The clock is behind the timer (a test clock): set it again.
                    st.timer = None;
                }
            }
        }
        Poll::Ready(Ok(()))
    }

    fn delivered(&self) {
        let mut st = self.state();
        st.window = None;
        st.paused = None;
        st.timer = None;
        self.release(&mut st);
    }
}

impl Drop for SocketGate {
    fn drop(&mut self) {
        let mut st = std::mem::take(&mut *self.state());
        self.release(&mut st);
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
        assert_eq!((l.process_bytes, l.per_ip_bytes), (256 * 1024 * KIB, 64 * 1024 * KIB));
        assert_eq!((l.stall_bytes, l.stall_window), (16 * KIB, Duration::from_secs(30)));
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
        for _ in 0..5 {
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
        let budget = PartialBudget::with_clock(limits(1, 100), clock.clock());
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
}
