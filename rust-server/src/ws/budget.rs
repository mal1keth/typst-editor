//! CPU-time token buckets per session, identity and process. The clock is injected
//! (`Budgets::with_clock`, milliseconds since an arbitrary origin), so unit tests are
//! deterministic. The numbers come from `Limits`.
//!
//! D-086: identities are per link (authorize.rs). A write link's identity
//! `links:<minter>:<linkId>` has a parent `links:<minter>` ([parent]) that is charged everything its
//! links are, with [MINTER_FACTOR] × the identity capacity and refill, and records their kills with a
//! threshold of [MINTER_KILLS_FACTOR] × `kills_to_cooldown`; its debt or cooldown refuses all the
//! minter's links.
//!
//! D-097: at most `kills_to_cooldown` kills per link count toward its parent, and spend is
//! recorded and compared per [shed_key] (the parent for a write link), so the process bucket sheds
//! a minter whose spend is spread over many links. D-094: `read:` identities never touch the
//! process bucket or the spend records; their cost goes to a reader pool of `reader_pool_pct` % of
//! the process bucket's capacity and refill. New reader connects ([Budgets::admit_reader_connect])
//! spend a per-client-IP bucket and are refused while the pool is empty. `read:link:<id>` has no
//! cooldown and no debt gate: readers are never locked out as a link class.
//!
//! D-106: the heaviest spender is kept in an exact incremental index (totals in integer µs per
//! [shed_key], ordered in a `BTreeSet`, slots expired from one time-ordered deque), so an admit under
//! process debt costs O(log n) per expired slot instead of a scan of every identity.

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;

use super::limits::Limits;
use crate::config::V2Charge;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BudgetRefusal {
    /// 1013 "Too many costly changes; slow down".
    SlowDown,
    /// 1008, same reason.
    Stop,
}

/// The measured parts of one v2 update frame, in milliseconds (D-068.3).
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct FrameParts {
    /// The JSON parse of the frame.
    pub parse_ms: f64,
    /// The whole-frame scan (`scan::scan_update_v1`).
    pub scan_ms: f64,
    /// Everything after the scan: reduce, estimate, the mirror's own apply (as its worker measured
    /// it, D-093.1), main's apply, the replies.
    pub rest_ms: f64,
    /// D-093.1: the time the frame waited for its apply slot (behind other jobs) and the pipe. Only
    /// the process bucket sees it; the session, the identity and the spend record never do.
    pub wait_ms: f64,
    /// The frame carried no new content after reduction (a repeated state).
    pub nothing_new: bool,
    /// D-119.2: the frame is expensive (its prediction was above `large_frame_ms`, D-093.2): while the
    /// process bucket is in debt, keys that sent an expensive frame in the spend window are shed first.
    pub expensive: bool,
}

impl FrameParts {
    /// The frame's whole time, its wait for an apply slot included: what the process-wide budget is
    /// charged (D-093.1).
    pub fn full_ms(&self) -> f64 {
        self.own_ms() + self.wait_ms
    }

    /// The frame's own time (D-093.1): everything but the wait.
    pub fn own_ms(&self) -> f64 {
        self.parse_ms + self.scan_ms + self.rest_ms
    }

    /// What the session and identity budgets and the identity's spend record are charged (D-068.3,
    /// D-093.3): under `Reduced`, the parse and scan every honest whole-state frame pays are left
    /// out, unless the frame had nothing new; under `Full`, its own time. Never the wait (D-093.1).
    pub fn session_ms(&self, mode: V2Charge) -> f64 {
        match mode {
            V2Charge::Reduced if !self.nothing_new => self.rest_ms,
            _ => self.own_ms(),
        }
    }
}

/// `Limits`' budget numbers as f64, times in ms; refills are per second.
#[derive(Debug, Clone, Copy)]
struct Params {
    session_capacity: f64,
    session_refill: f64,
    identity_capacity: f64,
    identity_refill: f64,
    strike_limit: usize,
    strike_window: f64,
    idle: f64,
    process_capacity: f64,
    process_refill: f64,
    spend_window: f64,
    kill_window: f64,
    kills_to_cooldown: usize,
    cooldown: f64,
    /// D-078: the awareness relay's byte bucket per identity.
    awareness_burst: f64,
    awareness_refill: f64,
    /// D-094: reader connects per client IP.
    reader_ip_burst: f64,
    reader_ip_refill: f64,
    /// D-094: the reader pool's share (0..=1) of the process bucket's capacity and refill.
    reader_pool_share: f64,
    /// D-220: median event-loop lateness that counts as lag; 0 is off.
    shed_lag_ms: f64,
    /// D-220: how long lag must hold before shedding starts.
    shed_lag_hold_ms: f64,
}

impl Params {
    fn from_limits(l: &Limits) -> Params {
        let ms = |d: std::time::Duration| d.as_secs_f64() * 1000.0;
        Params {
            session_capacity: l.session_capacity_ms,
            session_refill: l.session_refill_ms,
            identity_capacity: l.identity_capacity_ms,
            identity_refill: l.identity_refill_ms,
            strike_limit: l.refusals_to_stop as usize,
            strike_window: ms(l.refusal_window),
            idle: ms(l.bucket_idle_drop),
            process_capacity: l.process_capacity_ms,
            process_refill: l.process_refill_ms,
            spend_window: ms(l.process_spend_window),
            kill_window: ms(l.kill_window),
            kills_to_cooldown: l.kills_to_cooldown as usize,
            cooldown: ms(l.kill_cooldown),
            awareness_burst: l.awareness_burst_bytes as f64,
            awareness_refill: l.awareness_refill_bytes as f64,
            reader_ip_burst: l.reader_ip_burst as f64,
            reader_ip_refill: l.reader_ip_refill_per_s as f64,
            reader_pool_share: l.reader_pool_pct.min(100) as f64 / 100.0,
            shed_lag_ms: l.shed_lag_ms,
            shed_lag_hold_ms: ms(l.shed_lag_hold),
        }
    }

    fn session(&self) -> Rate {
        Rate { capacity: self.session_capacity, refill: self.session_refill }
    }

    fn identity(&self) -> Rate {
        Rate { capacity: self.identity_capacity, refill: self.identity_refill }
    }

    /// D-086.2: a minter's parent bucket.
    fn minter(&self) -> Rate {
        Rate { capacity: self.identity_capacity * MINTER_FACTOR, refill: self.identity_refill * MINTER_FACTOR }
    }

    fn process(&self) -> Rate {
        Rate { capacity: self.process_capacity, refill: self.process_refill }
    }

    /// D-094: the readers' pool.
    fn reader_pool(&self) -> Rate {
        Rate {
            capacity: self.process_capacity * self.reader_pool_share,
            refill: self.process_refill * self.reader_pool_share,
        }
    }
}

/// A bucket's capacity and its refill per second.
#[derive(Debug, Clone, Copy)]
struct Rate {
    capacity: f64,
    refill: f64,
}

#[derive(Debug)]
struct Bucket {
    level: f64,
    /// When `level` was last brought up to date.
    at: f64,
    /// When this bucket last closed a socket (sessions only).
    strikes: Vec<f64>,
}

impl Bucket {
    fn full(rate: Rate, now: f64) -> Bucket {
        Bucket { level: rate.capacity, at: now, strikes: Vec::new() }
    }

    /// The level after refilling.
    fn level_at(&self, rate: Rate, now: f64) -> f64 {
        rate.capacity.min(self.level + (now - self.at) * rate.refill / 1000.0)
    }

    /// Refills, then takes `cost`, below zero if need be.
    fn spend(&mut self, rate: Rate, cost: f64, now: f64) {
        self.level = self.level_at(rate, now) - cost;
        self.at = now;
    }
}

type Buckets = HashMap<String, Bucket>;

fn bucket<'a>(map: &'a mut Buckets, key: &str, rate: Rate, now: f64) -> &'a mut Bucket {
    map.entry(key.to_string()).or_insert_with(|| Bucket::full(rate, now))
}

/// Spends `cost` from `key`'s bucket; true when that took it below zero.
fn spend(map: &mut Buckets, key: &str, rate: Rate, cost: f64, now: f64) -> bool {
    let b = bucket(map, key, rate, now);
    b.spend(rate, cost, now);
    b.level < 0.0
}

/// Spends `cost` from `key`'s bucket only if its level covers it; whether it did.
fn try_spend(map: &mut Buckets, key: &str, rate: Rate, cost: f64, now: f64) -> bool {
    let b = bucket(map, key, rate, now);
    b.spend(rate, 0.0, now);
    let covered = b.level >= cost;
    if covered {
        b.level -= cost;
    }
    covered
}

/// The level of `key`'s bucket after refilling; one never seen is full.
fn level(map: &Buckets, key: &str, rate: Rate, now: f64) -> f64 {
    map.get(key).map_or(rate.capacity, |b| b.level_at(rate, now))
}

const SWEEP_EVERY_MS: f64 = 60_000.0;

/// D-083.5: one identity's charges within this many ms share one spend record.
const SPEND_SLOT_MS: f64 = 100.0;

/// D-086.2: a minter's parent bucket has this many times an identity's capacity and refill.
const MINTER_FACTOR: f64 = 4.0;

/// D-086.2: a minter's parent cools down after this many times `kills_to_cooldown` kills.
const MINTER_KILLS_FACTOR: usize = 4;

/// D-086: the parent of a write link's identity `links:<minter>:<linkId>` is `links:<minter>`; no
/// other identity (users, `read:` identities, a bare `links:<minter>`) has one.
fn parent(id: &str) -> Option<String> {
    let (minter, _link) = id.strip_prefix("links:")?.rsplit_once(':')?;
    Some(format!("links:{minter}"))
}

/// D-097: the key spend is recorded and compared under: a write link's parent, so a minter's
/// links are one spender; any other identity itself. Document caps use it too (D-116).
pub(crate) fn shed_key(identity: &str) -> String {
    parent(identity).unwrap_or_else(|| identity.to_string())
}

/// D-119.2: a gate-only frame (no update applied) charged over this many ms is expensive.
const GATE_EXPENSIVE_MS: f64 = 25.0;

/// D-119.2: whether a gate-only frame charged `ms` is expensive.
pub fn gate_is_expensive(ms: f64) -> bool {
    ms > GATE_EXPENSIVE_MS
}

/// D-094: a read socket's identity (`read:user:<id>` or `read:link:<id>`).
fn is_reader(identity: &str) -> bool {
    identity.starts_with("read:")
}

/// D-094: an anonymous read link's identity, shared by all its viewers: never cooled or gated.
fn is_read_link(identity: &str) -> bool {
    identity.starts_with("read:link:")
}

#[derive(Debug)]
struct State {
    p: Params,
    sessions: Buckets,
    identities: Buckets,
    process: Bucket,
    /// Each [shed_key]'s charges within `spend_window`.
    spends: HashMap<Arc<str>, KeySpend>,
    spend_order: SpendOrder,
    /// D-106: every spend slot as (slot start, shed key), in time order; drained lazily as slots
    /// leave the window.
    spend_expiry: VecDeque<(f64, Arc<str>)>,
    /// Each identity's recent kill times.
    kills: HashMap<String, Vec<f64>>,
    /// When each identity's cooldown ends.
    cooldowns: HashMap<String, f64>,
    /// Each identity's awareness byte bucket (D-078).
    awareness: Buckets,
    /// D-094: each client IP's reader connect bucket.
    reader_ips: Buckets,
    reader_pool: Bucket,
    last_sweep: f64,
    /// D-220: when the lag probe's median first reached `shed_lag_ms` (unset while it is below).
    lag_since: Option<f64>,
    /// D-106 test probe: spend entries visited by `overloaded_for`.
    #[cfg(test)]
    visits: u64,
}

/// D-106: one shed key's spend within the window, in integer µs.
#[derive(Debug, Default)]
struct KeySpend {
    total: u64,
    /// D-119.2: the part of `total` spent by expensive frames.
    expensive: u64,
    /// (slot start, µs, expensive µs), oldest first; each has one entry in `State::spend_expiry`.
    slots: VecDeque<(f64, u64, u64)>,
}

/// D-106: (total µs, shed key) for every key in `State::spends`, so `last()` is the heaviest; and
/// the same for the keys with expensive spend in the window, which are shed first (D-119.2).
#[derive(Debug, Default)]
struct SpendOrder {
    all: BTreeSet<(u64, Arc<str>)>,
    expensive: BTreeSet<(u64, Arc<str>)>,
}

impl SpendOrder {
    fn insert(&mut self, key: &Arc<str>, e: &KeySpend) {
        self.all.insert((e.total, key.clone()));
        if e.expensive > 0 {
            self.expensive.insert((e.total, key.clone()));
        }
    }

    /// Takes `key` out before `e` changes (a key not in it yet is fine).
    fn remove(&mut self, key: &Arc<str>, e: &KeySpend) {
        self.all.remove(&(e.total, key.clone()));
        if e.expensive > 0 {
            self.expensive.remove(&(e.total, key.clone()));
        }
    }
}

/// D-106: charges arrive as f64 ms; spend is kept in integer µs (no float drift).
fn to_us(ms: f64) -> u64 {
    (ms * 1000.0).round() as u64
}

impl State {
    /// Drops idle buckets, old kills and ended cooldowns, at most once per `SWEEP_EVERY_MS`.
    fn sweep(&mut self, now: f64) {
        if now - self.last_sweep < SWEEP_EVERY_MS {
            return;
        }
        self.last_sweep = now;
        let idle = self.p.idle;
        for buckets in [&mut self.sessions, &mut self.identities, &mut self.awareness, &mut self.reader_ips] {
            buckets.retain(|_, b| now - b.at <= idle);
        }
        self.drain_spends(now);
        let kw = self.p.kill_window;
        self.kills.retain(|_, list| list.iter().any(|t| now - t < kw));
        self.cooldowns.retain(|_, until| now < *until);
    }

    fn charge_process(&mut self, ms: f64, now: f64) {
        self.process.spend(self.p.process(), ms, now);
        // D-119.2: floored at -capacity, so deep debt clears within about capacity × 2 / refill. A
        // zero capacity (a test setting: every charge sheds) has no floor, or it could never be in debt.
        let cap = self.p.process_capacity;
        if cap > 0.0 {
            self.process.level = self.process.level.max(-cap);
        }
        // The level after each charge, for measurements (`RUST_LOG=yjs_budget=debug`).
        tracing::debug!(target: "yjs_budget", "process budget {:.0} ms of {:.0} after {ms:.1} ms", self.process.level, self.p.process_capacity);
    }

    fn process_level(&self, now: f64) -> f64 {
        self.process.level_at(self.p.process(), now)
    }

    /// Records a charge under `identity`'s [shed_key], coalesced (D-083.5): a charge within
    /// `SPEND_SLOT_MS` of the newest slot's start adds to it, so a key holds at most
    /// window / slot + 1 records.
    fn note_spend(&mut self, identity: &str, ms: f64, expensive: bool, now: f64) {
        let us = to_us(ms);
        let exp_us = if expensive { us } else { 0 };
        let key = shed_key(identity);
        let key: Arc<str> = match self.spends.get_key_value(key.as_str()) {
            Some((k, _)) => k.clone(),
            None => Arc::from(key),
        };
        let e = self.spends.entry(key.clone()).or_default();
        self.spend_order.remove(&key, e);
        match e.slots.back_mut() {
            Some(slot) if now - slot.0 < SPEND_SLOT_MS => {
                slot.1 += us;
                slot.2 += exp_us;
            }
            _ => {
                e.slots.push_back((now, us, exp_us));
                self.spend_expiry.push_back((now, key.clone()));
            }
        }
        e.total += us;
        e.expensive += exp_us;
        self.spend_order.insert(&key, e);
    }

    /// D-106: drops every slot that has left the spend window (by its start, so a sum moves
    /// by at most `SPEND_SLOT_MS` at the edge) from its key's total and order, O(log n) per slot.
    fn drain_spends(&mut self, now: f64) {
        let w = self.p.spend_window;
        while self.spend_expiry.front().is_some_and(|(t, _)| now - t >= w) {
            let Some((_, key)) = self.spend_expiry.pop_front() else { break };
            #[cfg(test)]
            {
                self.visits += 1;
            }
            let Some(e) = self.spends.get_mut(&key) else { continue };
            self.spend_order.remove(&key, e);
            if let Some((_, us, exp_us)) = e.slots.pop_front() {
                e.total -= us;
                e.expensive -= exp_us;
            }
            if e.slots.is_empty() {
                self.spends.remove(&key);
            } else {
                self.spend_order.insert(&key, e);
            }
        }
    }

    /// A shed key's total charges within the spend window, in ms.
    fn recent_spend(&mut self, key: &str, now: f64) -> f64 {
        self.drain_spends(now);
        self.spends.get(key).map_or(0.0, |e| e.total as f64 / 1000.0)
    }

    /// Whether the process sheds `identity`: its [shed_key]'s spend in the window is positive and at
    /// least the heaviest's; ties shed every tied key. D-119.2: while any key has expensive spend in
    /// the window, only those keys are compared, so a key that sent only cheap frames is not shed.
    ///
    /// D-220: with the lag probe on, sustained lag (`lag_overloaded`) sheds like debt, but only an
    /// expensive sender: with none, lag alone sheds nobody (only debt sheds the heaviest cheap key).
    fn overloaded_for(&mut self, identity: &str, now: f64) -> bool {
        let debt = self.process_level(now) < 0.0;
        if !debt && !self.lag_overloaded(now) {
            return false;
        }
        self.drain_spends(now);
        let key = shed_key(identity);
        let Some((mine, my_expensive)) = self.spends.get(key.as_str()).map(|e| (e.total, e.expensive)) else {
            return false;
        };
        #[cfg(test)]
        {
            self.visits += 1;
        }
        if mine == 0 {
            return false;
        }
        match self.spend_order.expensive.last() {
            Some((max, _)) => my_expensive > 0 && mine >= *max,
            None => debt && self.spend_order.all.last().is_some_and(|(max, _)| mine >= *max),
        }
    }

    /// D-220: the lag probe's median has been at or over `shed_lag_ms` for at least the hold.
    fn lag_overloaded(&self, now: f64) -> bool {
        self.p.shed_lag_ms > 0.0 && self.lag_since.is_some_and(|since| now - since >= self.p.shed_lag_hold_ms)
    }

    /// D-220: the probe's latest median. Off when `shed_lag_ms` is 0; at or over the threshold it
    /// starts the hold clock if unset; below it the clock is cleared.
    fn note_lag(&mut self, ms: f64, now: f64) {
        if self.p.shed_lag_ms <= 0.0 {
            return;
        }
        if ms >= self.p.shed_lag_ms {
            if self.lag_since.is_none() {
                self.lag_since = Some(now);
                tracing::debug!(target: "yjs_budget", "event-loop lag {ms:.1} ms: lagging starts");
            }
        } else if self.lag_since.take().is_some() {
            tracing::debug!(target: "yjs_budget", "event-loop lag {ms:.1} ms: lagging ends");
        }
    }

    fn in_cooldown(&self, identity: &str, now: f64) -> bool {
        self.cooldowns.get(identity).is_some_and(|until| now < *until)
    }

    /// Spend `ms` from `identity`'s bucket and from its parent's (D-086.2). True when either went
    /// below zero.
    fn spend_identity(&mut self, identity: &str, ms: f64, now: f64) -> bool {
        let over = spend(&mut self.identities, identity, self.p.identity(), ms, now);
        let parent_over =
            parent(identity).is_some_and(|parent| spend(&mut self.identities, &parent, self.p.minter(), ms, now));
        over || parent_over
    }

    /// Record a kill of `identity` and start its cooldown once `threshold` kills fall in the
    /// window. True when it did.
    fn record_kill(&mut self, identity: &str, threshold: usize, now: f64) -> bool {
        let kw = self.p.kill_window;
        let recent = self.kills.entry(identity.to_string()).or_default();
        recent.retain(|t| now - t < kw);
        recent.push(now);
        let cools = recent.len() >= threshold;
        if cools {
            self.cooldowns.insert(identity.to_string(), now + self.p.cooldown);
        }
        cools
    }

    /// The strike a budget close of this session counts.
    fn strike(&mut self, sid: &str, now: f64) -> BudgetRefusal {
        let (window, limit) = (self.p.strike_window, self.p.strike_limit);
        let Some(b) = self.sessions.get_mut(sid) else { return BudgetRefusal::SlowDown };
        b.strikes.retain(|t| now - t < window);
        b.strikes.push(now);
        if b.strikes.len() >= limit {
            BudgetRefusal::Stop
        } else {
            BudgetRefusal::SlowDown
        }
    }

    /// Refuses a session or identity in debt or cooldown, and one the process sheds.
    fn in_debt(&mut self, sid: Option<&str>, identity: &str, now: f64) -> Result<(), BudgetRefusal> {
        if let Some(sid) = sid {
            if level(&self.sessions, sid, self.p.session(), now) < 0.0 {
                tracing::debug!(target: "yjs_budget", "refused {identity}: session in debt");
                // This close is a budget close too: it counts as a strike.
                return Err(self.strike(sid, now));
            }
        }
        // D-094: a read link's viewers share its identity, so it never refuses them (no debt gate,
        // no cooldown, no spend); the reader gate is per IP and the reader pool.
        if is_read_link(identity) {
            return Ok(());
        }
        let own = level(&self.identities, identity, self.p.identity(), now);
        let cooling = self.in_cooldown(identity, now);
        if own < 0.0 || cooling || self.overloaded_for(identity, now) {
            tracing::debug!(
                target: "yjs_budget",
                "refused {identity}: identity {own:.0} ms, cooldown {cooling}, process {:.0} ms, its spend {:.0} ms",
                self.process_level(now),
                self.recent_spend(&shed_key(identity), now)
            );
            return Err(BudgetRefusal::SlowDown);
        }
        // D-086.2: the minter's parent in debt or cooldown refuses all of its links.
        if let Some(parent) = parent(identity) {
            if level(&self.identities, &parent, self.p.minter(), now) < 0.0 || self.in_cooldown(&parent, now) {
                return Err(BudgetRefusal::SlowDown);
            }
        }
        Ok(())
    }
}

type Clock = Arc<dyn Fn() -> f64 + Send + Sync>;

#[derive(Clone)]
pub struct Budgets {
    state: Arc<Mutex<State>>,
    /// Milliseconds since an arbitrary origin; injected for tests.
    clock: Clock,
}

impl std::fmt::Debug for Budgets {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Budgets").finish_non_exhaustive()
    }
}

fn real_clock() -> Clock {
    let origin = Instant::now();
    Arc::new(move || origin.elapsed().as_secs_f64() * 1000.0)
}

impl Budgets {
    fn build(p: Params, clock: Clock) -> Budgets {
        let state = State {
            p,
            sessions: HashMap::new(),
            identities: HashMap::new(),
            process: Bucket::full(p.process(), 0.0),
            spends: HashMap::new(),
            spend_order: SpendOrder::default(),
            spend_expiry: VecDeque::new(),
            kills: HashMap::new(),
            cooldowns: HashMap::new(),
            awareness: HashMap::new(),
            reader_ips: HashMap::new(),
            reader_pool: Bucket::full(p.reader_pool(), 0.0),
            last_sweep: 0.0,
            lag_since: None,
            #[cfg(test)]
            visits: 0,
        };
        Budgets { state: Arc::new(Mutex::new(state)), clock }
    }

    pub fn new(limits: &Limits) -> Budgets {
        Budgets::build(Params::from_limits(limits), real_clock())
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// At connect: an identity in debt or cooldown is refused.
    pub fn admit_connect(&self, identity: &str) -> Result<(), BudgetRefusal> {
        let now = (self.clock)();
        self.lock().in_debt(None, identity, now)
    }

    /// D-094: at a read socket's connect. Refused (1013) while the reader pool is empty, never
    /// because the writers' process bucket is in debt (D-118 G5: writers control that bucket; the
    /// pool already caps readers at its share), then by `ip`'s reader connect bucket (one token
    /// per connect, spent only when admitted). A signed-in reader's `read:user:` identity keeps its
    /// own debt gate; a read link's viewers have none.
    pub fn admit_reader_connect(&self, identity: &str, ip: &str) -> Result<(), BudgetRefusal> {
        let now = (self.clock)();
        let mut st = self.lock();
        st.sweep(now);
        st.in_debt(None, identity, now)?;
        let rate = Rate { capacity: st.p.reader_ip_burst, refill: st.p.reader_ip_refill };
        let pool_empty = st.reader_pool.level_at(st.p.reader_pool(), now) <= 0.0;
        if pool_empty || !try_spend(&mut st.reader_ips, ip, rate, 1.0, now) {
            return Err(BudgetRefusal::SlowDown);
        }
        Ok(())
    }

    /// D-094: a reader's charge: its session, a `read:user:` identity's own bucket, and the reader
    /// pool; never the process bucket or a spend record, so readers never shed a writer.
    fn charge_reader(&self, sid: Option<&str>, identity: &str, ms: f64) -> Result<(), BudgetRefusal> {
        let now = (self.clock)();
        let mut st = self.lock();
        st.sweep(now);
        let p = st.p;
        let s_over = sid.is_some_and(|sid| spend(&mut st.sessions, sid, p.session(), ms, now));
        let i_over = !is_read_link(identity) && st.spend_identity(identity, ms, now);
        st.reader_pool.spend(p.reader_pool(), ms, now);
        match sid {
            Some(sid) if s_over => Err(st.strike(sid, now)),
            _ if i_over => Err(BudgetRefusal::SlowDown),
            _ => Ok(()),
        }
    }

    /// Before a writer frame is handled.
    pub fn admit_frame(&self, sid: &str, identity: &str) -> Result<(), BudgetRefusal> {
        let now = (self.clock)();
        self.lock().in_debt(Some(sid), identity, now)
    }

    /// D-078.2: may `identity` relay an awareness frame of `bytes`? Spends them from its byte
    /// bucket and returns true iff the level covers the frame.
    pub fn admit_awareness(&self, identity: &str, bytes: u64) -> bool {
        let now = (self.clock)();
        let mut st = self.lock();
        st.sweep(now);
        let rate = Rate { capacity: st.p.awareness_burst, refill: st.p.awareness_refill };
        try_spend(&mut st.awareness, identity, rate, bytes as f64, now)
    }

    /// Charge measured actor-thread milliseconds, recording whether the frame was expensive
    /// (D-119.2; for a gate-only frame, [gate_is_expensive]).
    pub fn charge_marked(&self, sid: &str, identity: &str, ms: f64, expensive: bool) -> Result<(), BudgetRefusal> {
        if is_reader(identity) {
            return self.charge_reader(Some(sid), identity, ms);
        }
        self.charge_writer(sid, identity, ms, ms, expensive)
    }

    /// Charge one update frame (D-068.3): [FrameParts::session_ms] under `mode` to the session and
    /// the identity, [FrameParts::full_ms] to the process.
    pub fn charge_frame(&self, sid: &str, identity: &str, parts: &FrameParts, mode: V2Charge) -> Result<(), BudgetRefusal> {
        self.charge_writer(sid, identity, parts.session_ms(mode), parts.full_ms(), parts.expensive)
    }

    /// `ms` to the session, the identity and its spend record; `process_ms` to the process.
    fn charge_writer(&self, sid: &str, identity: &str, ms: f64, process_ms: f64, expensive: bool) -> Result<(), BudgetRefusal> {
        let now = (self.clock)();
        let mut st = self.lock();
        st.sweep(now);
        let session = st.p.session();
        let s_over = spend(&mut st.sessions, sid, session, ms, now);
        let i_over = st.spend_identity(identity, ms, now);
        st.charge_process(process_ms, now);
        st.note_spend(identity, ms, expensive, now);
        if s_over || i_over {
            tracing::debug!(target: "yjs_budget", "charge of {ms:.1} ms took {identity} below zero (session {s_over}, identity {i_over})");
        }
        if s_over {
            return Err(st.strike(sid, now));
        }
        if i_over {
            return Err(BudgetRefusal::SlowDown);
        }
        Ok(())
    }

    /// Charge the milliseconds an actor spent rebuilding main after a lost mirror; no session is
    /// charged, only the identity (None: nobody).
    pub fn charge_rebuild(&self, identity: Option<&str>, ms: f64) {
        if let Some(reader) = identity.filter(|id| is_reader(id)) {
            // D-094: a reader's connect sync goes to the reader pool.
            let _ = self.charge_reader(None, reader, ms);
            return;
        }
        let now = (self.clock)();
        let mut st = self.lock();
        st.sweep(now);
        st.charge_process(ms, now);
        let Some(identity) = identity else { return };
        st.spend_identity(identity, ms, now);
        st.note_spend(identity, ms, false, now);
    }

    /// A frame of this session got its apply process killed: the first kill in the window charges the
    /// session and identity a full capacity each (SlowDown); the `kills_to_cooldown`-th starts the
    /// cooldown (Stop). D-086.2: the kill is recorded on the identity's parent too, whose cooldown
    /// starts at `MINTER_KILLS_FACTOR` × `kills_to_cooldown`; Stop when either cooled down. D-097: a
    /// link's kills count toward the parent only while the link is below its own threshold and not
    /// cooling, so one link adds at most `kills_to_cooldown` and the parent needs
    /// [MINTER_KILLS_FACTOR] distinct links. D-094: a read link records no kills (it has no cooldown).
    pub fn note_kill(&self, sid: &str, identity: &str) -> BudgetRefusal {
        let now = (self.clock)();
        let mut st = self.lock();
        let p = st.p;
        let k = p.kills_to_cooldown;
        let before = st.kills.get(identity).map_or(0, |l| l.iter().filter(|t| now - **t < p.kill_window).count());
        let counts_for_parent = before < k && !st.in_cooldown(identity, now);
        let own = !is_read_link(identity) && st.record_kill(identity, k, now);
        let minter = counts_for_parent
            && parent(identity).is_some_and(|parent| st.record_kill(&parent, k * MINTER_KILLS_FACTOR, now));
        if own || minter {
            return BudgetRefusal::Stop;
        }
        st.sweep(now);
        spend(&mut st.sessions, sid, p.session(), p.session_capacity, now);
        // The parent pays the identity's capacity too (D-086.2).
        st.spend_identity(identity, p.identity_capacity, now);
        BudgetRefusal::SlowDown
    }

    /// D-220: the lag probe's latest median lateness in ms (no-op while `shed_lag_ms` is 0).
    pub fn note_lag(&self, ms: f64) {
        let now = (self.clock)();
        self.lock().note_lag(ms, now);
    }
}

/// Not the production values: those come from `Limits`.
#[cfg(test)]
impl Default for Params {
    fn default() -> Params {
        Params {
            session_capacity: 2_000.0,
            session_refill: 200.0,
            identity_capacity: 6_000.0,
            identity_refill: 600.0,
            strike_limit: 3,
            strike_window: 5.0 * 60_000.0,
            idle: 10.0 * 60_000.0,
            process_capacity: 10_000.0,
            process_refill: 700.0,
            spend_window: 10_000.0,
            kill_window: 5.0 * 60_000.0,
            kills_to_cooldown: 2,
            cooldown: 5.0 * 60_000.0,
            awareness_burst: 8_388_608.0,
            awareness_refill: 65_536.0,
            reader_ip_burst: 120.0,
            reader_ip_refill: 3.0,
            reader_pool_share: 0.25,
            shed_lag_ms: 0.0,
            shed_lag_hold_ms: 2_000.0,
        }
    }
}

#[cfg(test)]
impl Default for Budgets {
    fn default() -> Budgets {
        Budgets::build(Params::default(), real_clock())
    }
}

#[cfg(test)]
impl State {
    fn reader_pool_params(&self) -> (f64, f64) {
        let r = self.p.reader_pool();
        (r.capacity, r.refill)
    }
}

#[cfg(test)]
impl Budgets {
    /// Like `new`, with an injected clock in milliseconds.
    pub fn with_clock(limits: &Limits, clock: impl Fn() -> f64 + Send + Sync + 'static) -> Budgets {
        Budgets::build(Params::from_limits(limits), Arc::new(clock))
    }

    /// [Budgets::charge_marked] for a cheap frame.
    pub fn charge(&self, sid: &str, identity: &str, ms: f64) -> Result<(), BudgetRefusal> {
        self.charge_marked(sid, identity, ms, false)
    }

    pub fn in_cooldown(&self, identity: &str) -> bool {
        let now = (self.clock)();
        self.lock().in_cooldown(identity, now)
    }

    pub fn overloaded_for(&self, identity: &str) -> bool {
        let now = (self.clock)();
        self.lock().overloaded_for(identity, now)
    }

    /// (sessions, identities) held.
    pub fn sizes(&self) -> (usize, usize) {
        let st = self.lock();
        (st.sessions.len(), st.identities.len())
    }

    /// How many spend records `id` holds.
    fn spend_entries(&self, id: &str) -> usize {
        self.lock().spends.get(id).map_or(0, |e| e.slots.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    /// A manual clock in whole milliseconds.
    fn clock() -> (Arc<AtomicU64>, impl Fn() -> f64 + Send + Sync + 'static) {
        let t = Arc::new(AtomicU64::new(1_000));
        let t2 = t.clone();
        (t, move || t2.load(Ordering::SeqCst) as f64)
    }

    fn base() -> Limits {
        let config = crate::config::Config::from_lookup(|_| None).unwrap();
        Limits::from_config(&config)
    }

    fn make(f: impl FnOnce(&mut Limits)) -> (Arc<AtomicU64>, Budgets) {
        let mut l = base();
        f(&mut l);
        let (t, c) = clock();
        (t, Budgets::with_clock(&l, c))
    }

    fn advance(t: &AtomicU64, ms: u64) {
        t.fetch_add(ms, Ordering::SeqCst);
    }

    #[test]
    fn defaults_are_phase_c_numbers() {
        let p = Params::from_limits(&base());
        let d = Params::default();
        assert_eq!((p.session_capacity, p.session_refill), (2000.0, 200.0));
        assert_eq!((p.identity_capacity, p.identity_refill), (6000.0, 600.0));
        // D-070: Limits scales the process bucket by the cores; Params::default stays Phase C's one thread.
        let cores = std::thread::available_parallelism().map_or(1, |n| n.get()) as f64;
        // D-093.3: 2,000 ms of capacity per core.
        assert_eq!((p.process_capacity, p.process_refill), (2_000.0 * cores, 700.0 * cores));
        assert_eq!((p.strike_limit, p.kills_to_cooldown), (3, 2));
        assert_eq!((p.strike_window, p.idle, p.spend_window, p.kill_window, p.cooldown), (300_000.0, 600_000.0, 10_000.0, 300_000.0, 300_000.0));
        let scaled = Params { process_capacity: 2_000.0 * cores, process_refill: 700.0 * cores, ..d };
        assert_eq!(format!("{p:?}"), format!("{scaled:?}"));
    }

    // tb:171: a session over its bucket is refused 1013, then 1008 on the third strike.
    #[test]
    fn session_bucket_refuses_then_stops() {
        let (t, b) = make(|l| {
            l.session_capacity_ms = 120.0;
            l.session_refill_ms = 5.0;
        });
        assert_eq!(b.charge("s", "u", 100.0), Ok(()));
        assert_eq!(b.charge("s", "u", 100.0), Err(BudgetRefusal::SlowDown));
        advance(&t, 1);
        // In debt: refused before any work, each refusal a strike.
        assert_eq!(b.admit_frame("s", "u"), Err(BudgetRefusal::SlowDown));
        assert_eq!(b.admit_frame("s", "u"), Err(BudgetRefusal::Stop));
        // Another session of the same account is unaffected (identity has room).
        assert_eq!(b.admit_frame("s2", "u"), Ok(()));
    }

    // tb:218 and tb:252: the identity bucket is shared by fresh sessions and recovers as it refills.
    #[test]
    fn identity_bucket_shared_and_refills() {
        let (t, b) = make(|l| {
            l.identity_capacity_ms = 80.0;
            l.identity_refill_ms = 20.0;
        });
        assert_eq!(b.charge("a", "u", 70.0), Ok(()));
        assert_eq!(b.charge("b", "u", 70.0), Err(BudgetRefusal::SlowDown));
        assert_eq!(b.admit_connect("u"), Err(BudgetRefusal::SlowDown));
        assert_eq!(b.admit_frame("c", "u"), Err(BudgetRefusal::SlowDown));
        assert_eq!(b.admit_connect("other"), Ok(()));
        // Level -60: 3 s at 20 ms/s is back to 0, which is no longer below zero.
        advance(&t, 3_000);
        assert_eq!(b.admit_connect("u"), Ok(()));
    }

    // F4: a deep identity debt (a kill's full capacity plus a document rebuild's measured time: the identity bucket
    // has no floor) clears at exactly the refill rate with nobody touching it: refused probes charge nothing, but a
    // served connect's charge lands on the identity again, so a recovery must be waited out, not polled.
    #[test]
    fn f4_identity_debt_clears_at_the_refill_rate_and_refusals_cost_nothing() {
        let (t, b) = make(|l| {
            l.identity_capacity_ms = 150.0;
            l.identity_refill_ms = 10.0;
        });
        // A kill charges a full capacity, then a rebuild's 80 ms and a frame's 20 ms.
        assert_eq!(b.charge("a", "u", 150.0), Ok(()));
        assert_eq!(b.charge("a", "u", 80.0), Err(BudgetRefusal::SlowDown));
        assert_eq!(b.charge("a", "u", 20.0), Err(BudgetRefusal::SlowDown));
        // The level is -100 ms. Probes every 250 ms for 9 s are refused and cost nothing.
        for _ in 0..36 {
            advance(&t, 250);
            assert_eq!(b.admit_connect("u"), Err(BudgetRefusal::SlowDown));
        }
        // 9 s of refill: -10 ms. One more second reaches zero, which is not below zero.
        advance(&t, 999);
        assert_eq!(b.admit_connect("u"), Err(BudgetRefusal::SlowDown));
        advance(&t, 1);
        assert_eq!(b.admit_connect("u"), Ok(()));
        // The refill is capped at the capacity: 15 s after the debt began the bucket is full, and no more.
        advance(&t, 60_000);
        assert_eq!(b.charge("a", "u", 150.0), Ok(()));
        assert_eq!(b.charge("a", "u", 1.0), Err(BudgetRefusal::SlowDown));
    }

    // D-220: lag shedding.
    fn lag_budgets(ms: f64) -> (Arc<AtomicU64>, Budgets) {
        make(|l| {
            l.process_capacity_ms = 1_000_000.0;
            l.shed_lag_ms = ms;
            l.shed_lag_hold = std::time::Duration::from_millis(2_000);
        })
    }

    fn spend_expensive_and_cheap(b: &Budgets) {
        assert_eq!(b.charge_marked("s1", "user:exp", 30.0, true), Ok(()));
        assert_eq!(b.charge_marked("s2", "user:cheap", 5.0, false), Ok(()));
    }

    #[test]
    fn d220_lag_below_threshold_never_sheds() {
        let (t, b) = lag_budgets(25.0);
        spend_expensive_and_cheap(&b);
        for _ in 0..10 {
            b.note_lag(24.0);
            advance(&t, 1_000);
            assert!(!b.overloaded_for("user:exp"));
        }
    }

    #[test]
    fn d220_lag_held_sheds_the_heaviest_expensive_key_only() {
        let (t, b) = lag_budgets(25.0);
        spend_expensive_and_cheap(&b);
        b.note_lag(25.0);
        advance(&t, 1_900);
        b.note_lag(40.0);
        assert!(!b.overloaded_for("user:exp"), "1.9 s is not the hold");
        advance(&t, 100);
        assert!(b.overloaded_for("user:exp"), "2.0 s is");
        assert!(!b.overloaded_for("user:cheap"), "a cheap-only key is not shed");
        assert!(!b.overloaded_for("user:nobody"));
    }

    #[test]
    fn d220_lag_with_no_expensive_key_sheds_nobody() {
        let (t, b) = lag_budgets(25.0);
        assert_eq!(b.charge_marked("s2", "user:cheap", 5.0, false), Ok(()));
        b.note_lag(100.0);
        advance(&t, 5_000);
        assert!(!b.overloaded_for("user:cheap"));
    }

    #[test]
    fn d220_lag_off_when_zero() {
        let (t, b) = lag_budgets(0.0);
        spend_expensive_and_cheap(&b);
        b.note_lag(10_000.0);
        advance(&t, 10_000);
        assert!(!b.overloaded_for("user:exp"));
    }

    #[test]
    fn d220_a_sample_below_resets_the_hold() {
        let (t, b) = lag_budgets(25.0);
        spend_expensive_and_cheap(&b);
        b.note_lag(30.0);
        advance(&t, 1_500);
        b.note_lag(10.0);
        advance(&t, 600);
        b.note_lag(30.0);
        advance(&t, 1_900);
        assert!(!b.overloaded_for("user:exp"), "the hold restarted at the second high sample");
        advance(&t, 100);
        assert!(b.overloaded_for("user:exp"));
    }

    // tb:273: the process bucket sheds only the identity that spent the most.
    #[test]
    fn process_bucket_sheds_the_biggest_spender() {
        let (_t, b) = make(|l| {
            l.process_capacity_ms = 15.0;
            l.process_refill_ms = 1.0;
        });
        assert!(!b.overloaded_for("heavy"));
        assert_eq!(b.charge("h", "heavy", 10.0), Ok(()));
        assert_eq!(b.charge("l", "light", 1.0), Ok(()));
        assert!(!b.overloaded_for("heavy"));
        assert_eq!(b.charge("h", "heavy", 10.0), Ok(()));
        assert!(b.overloaded_for("heavy"));
        assert!(!b.overloaded_for("light"));
        assert!(!b.overloaded_for("nobody"));
        assert_eq!(b.admit_connect("heavy"), Err(BudgetRefusal::SlowDown));
        assert_eq!(b.admit_connect("light"), Ok(()));
    }

    #[test]
    fn spend_outside_window_does_not_count() {
        let (t, b) = make(|l| {
            l.process_capacity_ms = 10.0;
            l.process_refill_ms = 0.0;
        });
        b.charge_rebuild(Some("old"), 30.0);
        advance(&t, 11_000);
        b.charge_rebuild(Some("new"), 1.0);
        assert!(b.overloaded_for("new"));
        assert!(!b.overloaded_for("old"));
    }

    // tb:295: a repeat kill puts the identity in cooldown (K2: two kills); the first charges full capacity.
    #[test]
    fn repeat_kill_cooldown() {
        let (t, b) = make(|_| {});
        assert_eq!(b.note_kill("s", "u"), BudgetRefusal::SlowDown);
        assert!(!b.in_cooldown("u"));
        // The first kill charged the session and identity a full capacity: both in debt at zero.
        assert_eq!(b.charge("s", "u", 1.0), Err(BudgetRefusal::SlowDown));
        advance(&t, 1_000);
        assert_eq!(b.note_kill("s", "u"), BudgetRefusal::Stop);
        assert!(b.in_cooldown("u"));
        assert_eq!(b.admit_connect("u"), Err(BudgetRefusal::SlowDown));
        advance(&t, 5 * 60_000);
        assert!(!b.in_cooldown("u"));
        assert_eq!(b.admit_connect("u"), Ok(()));
    }

    #[test]
    fn kills_outside_window_do_not_escalate() {
        let (t, b) = make(|_| {});
        assert_eq!(b.note_kill("s", "u"), BudgetRefusal::SlowDown);
        advance(&t, 5 * 60_000 + 1);
        assert_eq!(b.note_kill("s", "u"), BudgetRefusal::SlowDown);
        assert!(!b.in_cooldown("u"));
    }

    // tb:307: rebuild time charged to no identity touches only the process bucket.
    #[test]
    fn rebuild_without_identity_touches_only_process() {
        let (_t, b) = make(|l| {
            l.process_capacity_ms = 10.0;
            l.process_refill_ms = 1.0;
        });
        b.charge_rebuild(None, 50.0);
        assert!(!b.overloaded_for("user:nobody"));
        assert_eq!(b.sizes(), (0, 0));
        b.charge_rebuild(Some("user:someone"), 5.0);
        assert!(b.overloaded_for("user:someone"));
    }

    // tb:317: a charge above capacity from a fresh bucket is refused; frames in debt also strike.
    #[test]
    fn strikes_expire_after_window() {
        let (t, b) = make(|l| l.session_capacity_ms = 10.0);
        assert_eq!(b.charge("s", "u", 20.0), Err(BudgetRefusal::SlowDown));
        assert_eq!(b.charge("s", "u", 20.0), Err(BudgetRefusal::SlowDown));
        advance(&t, 5 * 60_000 + 10);
        // Both old strikes are out of the window; the bucket has refilled, so a new overspend is strike 1.
        assert_eq!(b.charge("s", "u", 20.0), Err(BudgetRefusal::SlowDown));
    }

    /// WS-13's C6 keystroke on a V2_MAX document at its p99 (ms): parse 30.3, admit 24.5 (most of it the scan).
    fn keystroke(nothing_new: bool) -> FrameParts {
        FrameParts { parse_ms: 30.3, scan_ms: 20.0, rest_ms: 4.5, nothing_new, ..Default::default() }
    }

    #[test]
    fn frame_parts_split() {
        let k = keystroke(false);
        assert!((k.full_ms() - 54.8).abs() < 1e-9);
        assert_eq!(k.session_ms(V2Charge::Reduced), 4.5);
        assert!((k.session_ms(V2Charge::Full) - 54.8).abs() < 1e-9);
        let r = keystroke(true);
        assert!((r.session_ms(V2Charge::Reduced) - 54.8).abs() < 1e-9);
    }

    // D-068.3 (1): an honest typist's whole-state frames never drain the session or identity budget
    // through their parse and scan, even at 4× (a frame every 200 ms for 10 minutes).
    #[test]
    fn d068_honest_keystrokes_never_drain_the_session() {
        // The process bucket is out of the way here: one 4× typist's whole frames (1,096 ms/s) are more
        // than its 700 ms/s refill, so on its own it would shed this (only) identity after about 25 s.
        let (t, b) = make(|l| l.process_refill_ms = 1_000_000.0);
        let slow = FrameParts { parse_ms: 4.0 * 30.3, scan_ms: 4.0 * 20.0, rest_ms: 4.0 * 4.5, ..Default::default() };
        for n in 0..3_000 {
            assert_eq!(b.admit_frame("s", "u"), Ok(()), "frame {n}");
            assert_eq!(b.charge_frame("s", "u", &slow, V2Charge::Reduced), Ok(()), "frame {n}");
            advance(&t, 200);
        }
        // The same frames charged in full (Phase C's posture) throttle the typist within seconds.
        let (t, b) = make(|l| l.process_refill_ms = 1_000_000.0);
        let refused = (0..3_000).position(|_| {
            let r = b.charge_frame("s", "u", &slow, V2Charge::Full);
            advance(&t, 200);
            r.is_err()
        });
        assert!(refused.is_some_and(|n| n < 100), "{refused:?}");
    }

    // D-068.3 (2): a frame that re-sends a state with nothing new is charged in full, parse and scan
    // included: 2,000 / 54.8 = 36.5, so the 37th back-to-back frame is refused, then 1008 by strikes.
    #[test]
    fn d068_repeated_state_is_charged_in_full() {
        let (_t, b) = make(|_| {});
        let repeat = keystroke(true);
        for n in 0..36 {
            assert_eq!(b.charge_frame("s", "u", &repeat, V2Charge::Reduced), Ok(()), "frame {n}");
        }
        assert_eq!(b.charge_frame("s", "u", &repeat, V2Charge::Reduced), Err(BudgetRefusal::SlowDown));
        assert_eq!(b.admit_frame("s", "u"), Err(BudgetRefusal::SlowDown));
        assert_eq!(b.admit_frame("s", "u"), Err(BudgetRefusal::Stop));
        // The same count of frames with new content leaves the session far from empty.
        let (_t, b) = make(|_| {});
        for _ in 0..37 {
            assert_eq!(b.charge_frame("s", "u", &keystroke(false), V2Charge::Reduced), Ok(()));
        }
    }

    // D-068.3 (3): the process-wide budget charges every frame's whole time, while the session, the
    // identity and the spend that picks whom it sheds (D-093.3) count only the reduced part.
    #[test]
    fn d068_process_budget_charges_the_whole_frame() {
        let (_t, b) = make(|l| {
            l.process_capacity_ms = 100.0;
            l.process_refill_ms = 0.0;
        });
        // Two honest frames: 9 ms to the session, 109.6 ms to the process, which is now below zero.
        assert_eq!(b.charge_frame("s", "u", &keystroke(false), V2Charge::Reduced), Ok(()));
        assert!(!b.overloaded_for("u"));
        assert_eq!(b.charge_frame("s", "u", &keystroke(false), V2Charge::Reduced), Ok(()));
        assert!(b.overloaded_for("u"));
        assert_eq!(b.admit_connect("u"), Err(BudgetRefusal::SlowDown));
        // A light identity is not the biggest spender: not shed.
        assert_eq!(b.charge_frame("l", "light", &FrameParts { rest_ms: 1.0, ..Default::default() }, V2Charge::Reduced), Ok(()));
        assert!(!b.overloaded_for("light"));
    }

    // YJS_V2_CHARGE=full: the session and identity budgets are charged the parse and scan too.
    #[test]
    fn d068_full_mode_charges_parse_and_scan() {
        let (_t, b) = make(|l| {
            l.session_capacity_ms = 100.0;
            l.session_refill_ms = 0.0;
        });
        let parse_scan_only = FrameParts { parse_ms: 30.0, scan_ms: 30.0, ..Default::default() };
        // Reduced: parse and scan are free for the session.
        for _ in 0..10 {
            assert_eq!(b.charge_frame("r", "ur", &parse_scan_only, V2Charge::Reduced), Ok(()));
        }
        // Full: 60 ms each, so the second frame overdraws the 100 ms session.
        assert_eq!(b.charge_frame("f", "uf", &parse_scan_only, V2Charge::Full), Ok(()));
        assert_eq!(b.charge_frame("f", "uf", &parse_scan_only, V2Charge::Full), Err(BudgetRefusal::SlowDown));
    }

    // D-093.1: the time a frame waited for its apply slot is charged to the process bucket only: never to
    // the session, the identity, or the spend record that picks whom the process bucket sheds.
    #[test]
    fn d093_queue_wait_is_charged_to_the_process_only() {
        let (_t, b) = make(|l| {
            l.session_capacity_ms = 100.0;
            l.session_refill_ms = 0.0;
            l.identity_capacity_ms = 100.0;
            l.identity_refill_ms = 0.0;
            l.process_capacity_ms = 1_000.0;
            l.process_refill_ms = 0.0;
        });
        // A cheap frame (2 ms of its own) that waited 900 ms behind an attacker's job, in either mode.
        let waited = FrameParts { parse_ms: 0.5, scan_ms: 0.5, rest_ms: 1.0, wait_ms: 900.0, nothing_new: false, expensive: false };
        assert_eq!((waited.own_ms(), waited.full_ms()), (2.0, 902.0));
        assert_eq!((waited.session_ms(V2Charge::Reduced), waited.session_ms(V2Charge::Full)), (1.0, 2.0));
        for mode in [V2Charge::Reduced, V2Charge::Full] {
            assert_eq!(b.charge_frame("s", "honest", &waited, mode), Ok(()));
        }
        // 2 × 902 ms took the process bucket below zero, but the session and identity paid 3 ms.
        assert_eq!(b.admit_frame("s", "honest"), Err(BudgetRefusal::SlowDown), "the only spender is shed");
        // An attacker whose own frames are heavier is the one shed, however long the honest frames waited
        // (the honest spend record holds 1 + 2 ms, the session charges).
        assert_eq!(b.charge_frame("a", "attacker", &FrameParts { rest_ms: 50.0, ..Default::default() }, V2Charge::Reduced), Ok(()));
        assert!(b.overloaded_for("attacker"));
        assert!(!b.overloaded_for("honest"));
        assert_eq!(b.admit_frame("s", "honest"), Ok(()));
    }

    // D-093.3: capacity is cores × 2,000 ms, refill cores × 700 ms/s. A load of one core-second per second
    // per core beyond the refill (the cores saturated, plus the frames queued behind them) is detected
    // within about 2 s; the old capacity (cores × 10,000) took 10 s.
    #[test]
    fn d093_overload_is_detected_within_about_2_s_of_saturation() {
        for cores in [2.0_f64, 4.0] {
            let detect = |capacity_per_core: f64| {
                let (t, b) = make(|l| {
                    l.process_capacity_ms = capacity_per_core * cores;
                    l.process_refill_ms = 700.0 * cores;
                });
                // Charged in 10 ms steps: (700 + 1,000) ms per second per core.
                let per_step = 17.0 * cores;
                (1..=20_000u64)
                    .find(|_| {
                        advance(&t, 10);
                        let _ = b.charge_frame("s", "attacker", &FrameParts { rest_ms: per_step, ..Default::default() }, V2Charge::Reduced);
                        b.overloaded_for("attacker")
                    })
                    .map(|steps| steps as f64 * 10.0)
            };
            let cfg_cores = crate::config::Config::from_lookup(|k| (k == "YJS_PROCESS_BUDGET_CORES").then(|| format!("{cores}"))).unwrap();
            let l = Limits::from_config(&cfg_cores);
            assert_eq!((l.process_capacity_ms, l.process_refill_ms), (2_000.0 * cores, 700.0 * cores));
            let now = detect(2_000.0).expect("detected");
            assert!((1_900.0..=2_100.0).contains(&now), "cores {cores}: {now} ms");
            let before = detect(10_000.0).expect("detected");
            assert!(before >= 9_900.0, "cores {cores}: {before} ms");
        }
    }

    // D-093.3, D-093.4: shedding is by own apply time. An honest account typing in 4 tabs sends whole-state
    // frames whose parse and scan (left out of its charge under `Reduced`, D-068.3) are far more than an
    // attacker's own; the attacker's apply time is what makes it the heaviest.
    #[test]
    fn d093_whole_state_parse_does_not_make_an_honest_typist_the_heaviest() {
        let (t, b) = make(|l| {
            l.process_capacity_ms = 1_000.0;
            l.process_refill_ms = 0.0;
        });
        for _ in 0..40 {
            for tab in ["t1", "t2", "t3", "t4"] {
                let k = FrameParts { parse_ms: 4.0 * 30.3, scan_ms: 4.0 * 20.0, rest_ms: 4.0 * 0.5, ..Default::default() };
                assert_eq!(b.charge_frame(tab, "honest", &k, V2Charge::Reduced), Ok(()));
            }
            advance(&t, 100);
        }
        let _ = b.charge_frame("a", "attacker", &FrameParts { parse_ms: 40.0, rest_ms: 330.0, ..Default::default() }, V2Charge::Reduced);
        assert!(b.overloaded_for("attacker"));
        assert!(!b.overloaded_for("honest"), "160 frames × 2 ms of own apply < 330 ms");
    }

    // D-119.2 (a): with the process bucket in debt, the heaviest key that sent only cheap frames is not
    // shed while a key that sent an expensive frame (predicted above large_frame_ms, or a gate-only
    // frame charged over 25 ms) has spend in the window; the expensive sender is shed.
    #[test]
    fn d119_expensive_senders_are_shed_first() {
        for gate in [false, true] {
            let (t, b) = make(|l| {
                l.process_capacity_ms = 1_000.0;
                l.process_refill_ms = 0.0;
            });
            // An honest account in 4 tabs: 400 cheap frames, 3 ms of own apply each (1,200 ms).
            for _ in 0..100 {
                for tab in ["t1", "t2", "t3", "t4"] {
                    let k = FrameParts { rest_ms: 3.0, ..Default::default() };
                    let _ = b.charge_frame(tab, "user:honest", &k, V2Charge::Reduced);
                }
                advance(&t, 20);
            }
            // The attacker's one expensive frame: 300 ms, a quarter of the honest spend.
            if gate {
                let _ = b.charge_marked("a", "user:attacker", 300.0, gate_is_expensive(300.0));
            } else {
                let big = FrameParts { rest_ms: 300.0, expensive: true, ..Default::default() };
                let _ = b.charge_frame("a", "user:attacker", &big, V2Charge::Reduced);
            }
            assert!(b.overloaded_for("user:attacker"), "gate {gate}: the expensive sender is shed");
            assert!(!b.overloaded_for("user:honest"), "gate {gate}: the heaviest cheap sender is not");
            assert_eq!(b.admit_frame("t1", "user:honest"), Ok(()));
            assert_eq!(b.admit_frame("a", "user:attacker"), Err(BudgetRefusal::SlowDown));
            // Once the expensive frame leaves the spend window, the heaviest overall is shed again.
            advance(&t, 10_000);
            let _ = b.charge_frame("t1", "user:honest", &FrameParts { rest_ms: 3.0, ..Default::default() }, V2Charge::Reduced);
            let _ = b.charge_frame("a", "user:attacker", &FrameParts { rest_ms: 1.0, ..Default::default() }, V2Charge::Reduced);
            b.charge_rebuild(None, 5_000.0);
            assert!(b.overloaded_for("user:honest"), "gate {gate}: no expensive sender left");
            assert!(!b.overloaded_for("user:attacker"));
        }
        // A gate-only frame is expensive only when charged over 25 ms.
        assert!(!gate_is_expensive(25.0) && gate_is_expensive(25.001));
    }

    // D-119.2 (b): with no expensive sender in the window, the heaviest overall is shed, as before.
    #[test]
    fn d119_without_expensive_senders_the_heaviest_is_shed() {
        let (_t, b) = make(|l| {
            l.process_capacity_ms = 100.0;
            l.process_refill_ms = 0.0;
        });
        let _ = b.charge_frame("h", "user:heavy", &FrameParts { rest_ms: 80.0, ..Default::default() }, V2Charge::Reduced);
        let _ = b.charge_marked("l", "user:light", 25.0, gate_is_expensive(25.0));
        assert!(b.overloaded_for("user:heavy"));
        assert!(!b.overloaded_for("user:light"));
        // Of several expensive senders the heaviest (by total spend) is shed; ties shed every tied key.
        let _ = b.charge_frame("x", "user:x", &FrameParts { rest_ms: 30.0, expensive: true, ..Default::default() }, V2Charge::Reduced);
        let _ = b.charge_frame("y", "user:y", &FrameParts { rest_ms: 40.0, expensive: true, ..Default::default() }, V2Charge::Reduced);
        assert!(b.overloaded_for("user:y"));
        assert!(!b.overloaded_for("user:x"));
        assert!(!b.overloaded_for("user:heavy"));
        let _ = b.charge_frame("x", "user:x", &FrameParts { rest_ms: 10.0, ..Default::default() }, V2Charge::Reduced);
        assert!(b.overloaded_for("user:y") && b.overloaded_for("user:x"));
    }

    // D-119.2 (c): the process bucket is floored at -capacity, so deep debt clears within about
    // capacity × 2 / refill.
    #[test]
    fn d119_process_level_never_goes_below_minus_capacity() {
        let (t, b) = make(|l| {
            l.process_capacity_ms = 4_000.0;
            l.process_refill_ms = 1_400.0;
        });
        for _ in 0..50 {
            let _ = b.charge_frame("a", "user:attacker", &FrameParts { rest_ms: 2_000.0, ..Default::default() }, V2Charge::Reduced);
            let now = t.load(Ordering::SeqCst) as f64;
            let level = b.lock().process_level(now);
            assert!(level >= -4_000.0, "{level}");
            advance(&t, 10);
        }
        let now = t.load(Ordering::SeqCst) as f64;
        assert!(b.lock().process_level(now) < -3_000.0);
        // 2 × 4,000 / 1,400 ≈ 5.7 s later the debt has cleared.
        advance(&t, 5_800);
        assert!(!b.overloaded_for("user:attacker"));
    }

    // tb:388 and AB:111-122: idle buckets are dropped by the sweep.
    #[test]
    fn idle_buckets_are_dropped() {
        let (t, b) = make(|_| {});
        assert_eq!(b.charge("s", "u", 1.0), Ok(()));
        assert_eq!(b.sizes(), (1, 1));
        advance(&t, 10 * 60_000 + 1);
        assert_eq!(b.charge("s2", "u2", 1.0), Ok(()));
        assert_eq!(b.sizes(), (1, 1));
        assert!(b.admit_connect("u").is_ok());
    }

    // N9 (D-083.5): spend records coalesce into 100 ms slots per identity; the sum is unchanged.
    #[test]
    fn spends_coalesce_per_slot() {
        let (t, b) = make(|l| l.process_capacity_ms = 1e12);
        // 10,000 charges in 1 s of the clock: ten per millisecond.
        for _ in 0..1_000 {
            for _ in 0..10 {
                b.charge_rebuild(Some("u"), 0.5);
            }
            advance(&t, 1);
        }
        assert!(b.spend_entries("u") <= 11, "{} entries", b.spend_entries("u"));
        let now = t.load(Ordering::SeqCst) as f64;
        assert_eq!(b.lock().recent_spend("u", now), 5_000.0);
        advance(&t, 10_000);
        let now = t.load(Ordering::SeqCst) as f64;
        assert_eq!(b.lock().recent_spend("u", now), 0.0);
        assert_eq!(b.spend_entries("u"), 0);
    }

    // D-086.1: one link's strikes cool that link only; the minter's other links and own account
    // stay admitted, and one link alone never cools its parent.
    #[test]
    fn links_strikes_cool_one_link_only() {
        let (_t, b) = make(|_| {});
        assert_eq!(b.note_kill("s1", "links:owner:l1"), BudgetRefusal::SlowDown);
        assert_eq!(b.note_kill("s2", "links:owner:l1"), BudgetRefusal::Stop);
        assert!(b.in_cooldown("links:owner:l1"));
        assert_eq!(b.admit_connect("links:owner:l1"), Err(BudgetRefusal::SlowDown), "holders of one link share it");
        assert_eq!(b.admit_connect("links:owner:l2"), Ok(()));
        assert_eq!(b.admit_frame("s3", "links:owner:l2"), Ok(()));
        assert!(!b.in_cooldown("links:owner"));
        assert_eq!(b.admit_connect("user:owner"), Ok(()));
    }

    // D-086.2: kills of a minter's links count on its parent, which cools at 4 × 2 = 8: then every
    // link of that minter is refused, another minter's are not.
    #[test]
    fn minter_cap_cools_every_link() {
        let (_t, b) = make(|_| {});
        for l in ["l1", "l2", "l3", "l4"] {
            let id = format!("links:m:{l}");
            assert_eq!(b.note_kill("s", &id), BudgetRefusal::SlowDown, "{l}");
            assert_eq!(b.note_kill("s", &id), BudgetRefusal::Stop, "{l}");
        }
        assert!(b.in_cooldown("links:m"));
        assert_eq!(b.admit_connect("links:m:l5"), Err(BudgetRefusal::SlowDown));
        assert_eq!(b.admit_frame("s5", "links:m:l5"), Err(BudgetRefusal::SlowDown));
        assert_eq!(b.admit_connect("links:other:l6"), Ok(()));
        assert_eq!(b.admit_connect("user:m"), Ok(()));
    }

    // D-086.2: the parent bucket is 4 × the identity's: one link overdrawn leaves the others
    // admitted; four links' worth refuses a fifth.
    #[test]
    fn minter_bucket_is_4x() {
        let (_t, b) = make(|l| {
            l.identity_capacity_ms = 10.0;
            l.identity_refill_ms = 0.0;
        });
        assert_eq!(b.charge("s1", "links:m:l1", 11.0), Err(BudgetRefusal::SlowDown));
        assert_eq!(b.admit_connect("links:m:l1"), Err(BudgetRefusal::SlowDown));
        assert_eq!(b.admit_connect("links:m:l2"), Ok(()));
        for (n, l) in ["l2", "l3", "l4"].iter().enumerate() {
            assert_eq!(b.admit_connect(&format!("links:m:{l}")), Ok(()), "{l}");
            let r = b.charge(&format!("s{n}"), &format!("links:m:{l}"), 10.0);
            assert_eq!(r.is_err(), *l == "l4", "{l}: only the charge that overdraws the parent is refused");
        }
        assert_eq!(b.admit_connect("links:m:l5"), Err(BudgetRefusal::SlowDown));
        assert_eq!(b.admit_connect("links:other:l1"), Ok(()));
        assert_eq!(b.admit_connect("user:m"), Ok(()));
    }

    // D-086.3: users, `read:` identities and a bare `links:<minter>` have no parent; a read
    // identity's kills and debt touch nobody else.
    #[test]
    fn read_identities_have_no_parent() {
        assert_eq!(parent("links:m:l1").as_deref(), Some("links:m"));
        for id in ["read:link:l1", "read:user:u", "user:u", "links:m", "anything"] {
            assert_eq!(parent(id), None, "{id}");
        }
        let (_t, b) = make(|l| {
            l.identity_capacity_ms = 10.0;
            l.identity_refill_ms = 0.0;
        });
        // D-094 (replacing D-086.3's read-link cooldown): a read link records no kills and is never
        // refused as a class.
        assert_eq!(b.note_kill("s", "read:link:l1"), BudgetRefusal::SlowDown);
        assert_eq!(b.note_kill("s", "read:link:l1"), BudgetRefusal::SlowDown);
        assert!(!b.in_cooldown("read:link:l1"));
        assert_eq!(b.charge("s", "read:user:u", 20.0), Err(BudgetRefusal::SlowDown));
        assert_eq!(b.admit_connect("read:link:l1"), Ok(()));
        assert_eq!(b.admit_connect("read:user:u"), Err(BudgetRefusal::SlowDown));
        for other in ["user:u", "read:link:l2", "links:m:l1", "links:m"] {
            assert_eq!(b.admit_connect(other), Ok(()), "{other}");
        }
        assert_eq!(b.sizes().1, 2, "no parent bucket was made");
    }

    // D-097 (X2): one link's kills count toward its parent at most `kills_to_cooldown` times, so 10
    // estimate-refused frames on 10 documents at once (all admitted before the first kill lands)
    // cool that link only; the parent still needs 4 distinct links.
    #[test]
    fn x2_one_link_cannot_cool_the_parent() {
        let (_t, b) = make(|_| {});
        for _ in 0..10 {
            b.note_kill("s", "links:owner:lA");
        }
        assert!(b.in_cooldown("links:owner:lA"));
        assert!(!b.in_cooldown("links:owner"), "one link never cools the parent");
        assert_eq!(b.admit_connect("links:owner:lB"), Ok(()));
        // Three more links at their threshold make 4 links × 2 = 8: the parent cools.
        for l in ["lB", "lC"] {
            b.note_kill("s", &format!("links:owner:{l}"));
            b.note_kill("s", &format!("links:owner:{l}"));
        }
        assert!(!b.in_cooldown("links:owner"), "3 links × 2 = 6 < 8");
        b.note_kill("s", "links:owner:lD");
        b.note_kill("s", "links:owner:lD");
        assert!(b.in_cooldown("links:owner"));
        assert_eq!(b.admit_connect("links:owner:lE"), Err(BudgetRefusal::SlowDown));
    }

    // D-097 (X5): process shedding compares parents: spend spread over a minter's links is aggregated,
    // so the minter is shed, not an honest typist who is merely the heaviest single identity.
    #[test]
    fn x5_shedding_compares_parents() {
        let (_t, b) = make(|l| {
            l.process_capacity_ms = 100.0;
            l.process_refill_ms = 0.0;
        });
        b.charge_rebuild(Some("user:honest"), 40.0);
        for l in ["l1", "l2", "l3", "l4", "l5"] {
            b.charge_rebuild(Some(&format!("links:m:{l}")), 15.0);
        }
        // 115 ms spent of 100: the process is in debt. The minter spent 75 across its links.
        assert!(!b.overloaded_for("user:honest"), "the honest typist is not the heaviest parent");
        for l in ["l1", "l5", "l9"] {
            assert!(b.overloaded_for(&format!("links:m:{l}")), "{l}: every link of the heaviest minter is shed");
        }
        assert_eq!(b.admit_connect("user:honest"), Ok(()));
        assert_eq!(b.admit_connect("links:m:l2"), Err(BudgetRefusal::SlowDown));
    }

    // D-094 (X3): reader spend is charged to the reader pool, never to the process bucket that
    // writers are shed by: readers cannot push the process into debt and shed a writer.
    #[test]
    fn x3_reader_spend_never_sheds_a_writer() {
        let (_t, b) = make(|l| {
            l.process_capacity_ms = 100.0;
            l.process_refill_ms = 0.0;
        });
        b.charge_rebuild(Some("user:w"), 90.0);
        b.charge_rebuild(Some("read:link:l1"), 20.0);
        assert_eq!(b.charge("r", "read:link:l1", 5.0), Ok(()));
        assert!(!b.overloaded_for("user:w"), "the readers' 25 ms never reached the process bucket");
        assert_eq!(b.admit_connect("user:w"), Ok(()));
    }

    // D-094 (amended for NAT): a reader connect bucket per client IP, burst 120, refill 3/s by default.
    #[test]
    fn x3_reader_connects_per_ip_burst_and_refill() {
        let (t, b) = make(|_| {});
        for n in 0..120 {
            assert_eq!(b.admit_reader_connect("read:link:l1", "1.1.1.1"), Ok(()), "connect {n}");
        }
        assert_eq!(b.admit_reader_connect("read:link:l1", "1.1.1.1"), Err(BudgetRefusal::SlowDown));
        assert_eq!(b.admit_reader_connect("read:link:l1", "2.2.2.2"), Ok(()), "another IP");
        assert_eq!(b.admit_connect("user:w"), Ok(()), "writers are not gated by readers' IPs");
        advance(&t, 1_000);
        for _ in 0..3 {
            assert_eq!(b.admit_reader_connect("read:link:l9", "1.1.1.1"), Ok(()));
        }
        assert_eq!(b.admit_reader_connect("read:link:l9", "1.1.1.1"), Err(BudgetRefusal::SlowDown));
        // 60 viewers behind one IP at once, then each reloading once a minute (1/s < 3/s): none refused.
        let (t, b) = make(|_| {});
        for n in 0..60 {
            assert_eq!(b.admit_reader_connect("read:link:l1", "nat"), Ok(()), "open {n}");
        }
        for n in 0..600 {
            advance(&t, 1_000);
            assert_eq!(b.admit_reader_connect("read:link:l1", "nat"), Ok(()), "reload {n}");
        }
        // Idle IP buckets are swept.
        advance(&t, 10 * 60_000 + 1);
        assert_eq!(b.admit_reader_connect("read:link:l1", "other"), Ok(()));
        assert_eq!(b.state.lock().unwrap().reader_ips.len(), 1);
    }

    // D-094: the reader pool is 25% of the process bucket's capacity and refill, read from Limits
    // (PERF-1 changes the capacity; nothing here hard-codes it), and env-tunable.
    #[test]
    fn x3_reader_pool_follows_the_process_bucket() {
        let l = base();
        let p = Params::from_limits(&l);
        assert_eq!(l.reader_pool_pct, 25);
        assert_eq!((p.reader_ip_burst, p.reader_ip_refill), (120.0, 3.0));
        let b = Budgets::new(&l);
        let st = b.lock();
        assert_eq!(st.reader_pool_params(), (l.process_capacity_ms * 0.25, l.process_refill_ms * 0.25));
        drop(st);
        let (_t, b) = make(|l| {
            l.process_capacity_ms = 400.0;
            l.process_refill_ms = 40.0;
            l.reader_pool_pct = 50;
        });
        assert_eq!(b.lock().reader_pool_params(), (200.0, 20.0));
    }

    // D-094: an empty reader pool refuses NEW reader connects (1013) and refills; writers and the
    // process bucket never see reader spend. D-118 G5 (amends D-115.2) changed the last part: a
    // process bucket in debt no longer refuses new readers (it did under R3-C2).
    #[test]
    fn x3_reader_pool_sheds_readers_before_writers() {
        let (t, b) = make(|l| {
            l.process_capacity_ms = 1_000.0;
            l.process_refill_ms = 100.0;
        });
        // Pool: 250 ms, 25 ms/s.
        b.charge_rebuild(Some("read:link:l1"), 200.0);
        assert_eq!(b.admit_reader_connect("read:link:l1", "a"), Ok(()));
        b.charge_rebuild(Some("read:user:u"), 60.0);
        for id in ["read:link:l1", "read:link:l2", "read:user:v"] {
            assert_eq!(b.admit_reader_connect(id, "b"), Err(BudgetRefusal::SlowDown), "{id}");
        }
        assert_eq!(b.admit_connect("user:w"), Ok(()));
        assert_eq!(b.charge("s", "user:w", 900.0), Ok(()), "the process bucket is whole");
        advance(&t, 1_000);
        assert_eq!(b.admit_reader_connect("read:link:l1", "b"), Ok(()), "refilled 25 ms to 15");
        // The process bucket in debt (a writer's spend): a new reader is still admitted (D-118 G5; the
        // pool holds 15 ms), the writer is shed only as the heaviest spender, and a writer who spent
        // nothing connects.
        assert_eq!(b.charge("s2", "user:w", 500.0), Ok(()));
        assert!(b.overloaded_for("user:w"));
        assert_eq!(b.admit_reader_connect("read:link:l1", "c"), Ok(()));
        assert_eq!(b.admit_connect("user:other"), Ok(()));
    }

    // D-094: a signed-in reader keeps its own `read:user:` debt gate; a read link has none.
    #[test]
    fn x3_read_user_keeps_its_gate_read_link_has_none() {
        let (_t, b) = make(|l| {
            l.identity_capacity_ms = 10.0;
            l.identity_refill_ms = 0.0;
        });
        assert_eq!(b.charge("s1", "read:user:u", 20.0), Err(BudgetRefusal::SlowDown));
        assert_eq!(b.charge("s2", "read:link:l1", 20.0), Ok(()));
        assert_eq!(b.admit_reader_connect("read:user:u", "a"), Err(BudgetRefusal::SlowDown));
        assert_eq!(b.admit_reader_connect("read:link:l1", "a"), Ok(()));
        assert_eq!(b.admit_frame("s3", "read:link:l1"), Ok(()));
    }

    // RF-01 (D-078.2): the awareness byte bucket.
    #[test]
    fn awareness_bucket_burst_refill_and_sweep() {
        let (t, b) = make(|l| {
            l.awareness_burst_bytes = 1000;
            l.awareness_refill_bytes = 100;
        });
        assert!(b.admit_awareness("u", 400));
        assert!(b.admit_awareness("u", 400));
        assert!(!b.admit_awareness("u", 400), "200 left");
        assert!(b.admit_awareness("v", 1000), "another identity has its own bucket");
        assert!(!b.admit_awareness("v", 1));
        advance(&t, 2_000);
        assert!(b.admit_awareness("u", 400), "refilled 200 to 400");
        advance(&t, 60_000);
        assert!(!b.admit_awareness("u", 1001), "never above the burst");
        assert!(b.admit_awareness("u", 1000));
        advance(&t, 10 * 60_000 + 1);
        assert!(b.admit_awareness("w", 1));
        assert_eq!(b.state.lock().unwrap().awareness.len(), 1, "idle buckets are swept");
    }

    /// The spend records and O(n) `overloaded_for` before D-106 (f64 ms per slot, every identity
    /// scanned), with D-119.2's rule added: the oracle for the index. Each slot also holds its
    /// expensive ms; while any key has expensive spend in the window, only those keys are compared.
    struct OldSpends {
        spends: HashMap<String, VecDeque<(f64, f64, f64)>>,
        window: f64,
    }

    impl OldSpends {
        fn note_spend(&mut self, identity: &str, ms: f64, expensive: bool, now: f64) {
            let exp = if expensive { ms } else { 0.0 };
            let list = self.spends.entry(shed_key(identity)).or_default();
            match list.back_mut() {
                Some(slot) if now - slot.0 < SPEND_SLOT_MS => {
                    slot.1 += ms;
                    slot.2 += exp;
                }
                _ => list.push_back((now, ms, exp)),
            }
        }

        /// (total, expensive) ms within the window.
        fn recent_spend(&mut self, identity: &str, now: f64) -> (f64, f64) {
            let Some(list) = self.spends.get_mut(identity) else { return (0.0, 0.0) };
            let w = self.window;
            while list.front().is_some_and(|(t, _, _)| now - t >= w) {
                list.pop_front();
            }
            if list.is_empty() {
                self.spends.remove(identity);
                return (0.0, 0.0);
            }
            list.iter().fold((0.0, 0.0), |(a, b), (_, ms, exp)| (a + ms, b + exp))
        }

        fn overloaded_for(&mut self, process_level: f64, identity: &str, now: f64) -> bool {
            if process_level >= 0.0 {
                return false;
            }
            let key = shed_key(identity);
            let (mine, my_exp) = self.recent_spend(&key, now);
            if mine <= 0.0 {
                return false;
            }
            let others: Vec<String> = self.spends.keys().filter(|k| **k != key).cloned().collect();
            let mut any_expensive = my_exp > 0.0;
            let mut heavier_expensive = false;
            let mut heavier = false;
            for other in others {
                let (theirs, their_exp) = self.recent_spend(&other, now);
                if their_exp > 0.0 {
                    any_expensive = true;
                    heavier_expensive |= theirs > mine;
                }
                heavier |= theirs > mine;
            }
            if any_expensive {
                my_exp > 0.0 && !heavier_expensive
            } else {
                !heavier
            }
        }
    }

    // D-106: the incremental index answers `overloaded_for` exactly as the old scan did, over 10,000
    // random sequences of charges (users, links of two minters, a bare minter, readers, process-only
    // rebuilds), clock steps (within a slot, across slots, past the window) and admits.
    #[test]
    fn d106_index_matches_the_old_scan() {
        use rand::{Rng, SeedableRng};
        let ids = [
            "user:a", "user:b", "user:c", "user:d", "links:m:l1", "links:m:l2", "links:m:l3", "links:m", "links:n:l1",
            "links:n:l2", "read:user:r", "read:link:x",
        ];
        let mut checks = 0u64;
        let mut overloaded = 0u64;
        for seq in 0..10_000u64 {
            let mut rng = rand::rngs::StdRng::seed_from_u64(seq);
            let (t, b) = make(|l| {
                l.process_capacity_ms = 200.0 + (seq % 5) as f64 * 300.0;
                l.process_refill_ms = (seq % 3) as f64 * 150.0;
            });
            let mut old = OldSpends { spends: HashMap::new(), window: b.lock().p.spend_window };
            for step in 0..40 {
                let now = t.load(Ordering::SeqCst) as f64;
                let id = ids[rng.random_range(0..ids.len())];
                let ms = rng.random_range(0..2_400u32) as f64 * 0.125;
                match rng.random_range(0..10u32) {
                    0..=1 => {
                        let _ = b.charge(&format!("s{step}"), id, ms);
                        if !is_reader(id) {
                            old.note_spend(id, ms, false, now);
                        }
                    }
                    // D-119.2: gate-only frames (expensive over 25 ms) and update frames, some expensive.
                    2 => {
                        let _ = b.charge_marked(&format!("s{step}"), id, ms, gate_is_expensive(ms));
                        if !is_reader(id) {
                            old.note_spend(id, ms, gate_is_expensive(ms), now);
                        }
                    }
                    // (Readers never send update frames: their frames are dropped unparsed.)
                    3 if !is_reader(id) => {
                        let expensive = rng.random_range(0..4u32) == 0;
                        let parts = FrameParts { rest_ms: ms, expensive, ..Default::default() };
                        let _ = b.charge_frame(&format!("s{step}"), id, &parts, V2Charge::Reduced);
                        old.note_spend(id, ms, expensive, now);
                    }
                    3 => {}
                    4 => {
                        b.charge_rebuild(Some(id), ms);
                        if !is_reader(id) {
                            old.note_spend(id, ms, false, now);
                        }
                    }
                    5 => b.charge_rebuild(None, ms),
                    6 => advance(&t, rng.random_range(0..150)),
                    7 => advance(&t, rng.random_range(0..4_000)),
                    _ => {
                        let mut st = b.lock();
                        let level = st.process_level(now);
                        for id in ids {
                            let want = old.overloaded_for(level, id, now);
                            assert_eq!(st.overloaded_for(id, now), want, "seq {seq} step {step} {id}");
                            checks += 1;
                            overloaded += u64::from(want);
                        }
                    }
                }
            }
        }
        // The sequences exercise both answers.
        assert!(overloaded > 1_000 && checks - overloaded > 1_000, "{overloaded} of {checks}");
    }

    /// 50,000 identities with spend in the window, five charged per millisecond (so slots age out
    /// all the time), the process bucket deep in debt.
    fn fifty_thousand_spenders() -> (Arc<AtomicU64>, Budgets) {
        let (t, b) = make(|l| {
            l.process_capacity_ms = 1_000.0;
            l.process_refill_ms = 0.0;
        });
        for i in 0..50_000u32 {
            b.charge_rebuild(Some(&format!("user:{i}")), 1.0 + (i % 7) as f64);
            if i % 5 == 4 {
                advance(&t, 1);
            }
        }
        (t, b)
    }

    // D-106 (F3): an admit while the process bucket is in debt visits at most 64 spend entries at
    // 50,000 identities (the old scan visited every one).
    #[test]
    fn d106_admit_in_debt_visits_few_entries_at_50k_identities() {
        let (t, b) = fifty_thousand_spenders();
        b.charge_rebuild(Some("user:heavy"), 100.0);
        let mut next = 50_000u32;
        for step in 0..2_000u32 {
            advance(&t, 1);
            for _ in 0..5 {
                b.charge_rebuild(Some(&format!("user:{next}")), 1.0 + (next % 7) as f64);
                next += 1;
            }
            let id = if step % 2 == 0 { "user:heavy".to_string() } else { format!("user:{}", next - 1) };
            b.lock().visits = 0;
            let admitted = b.admit_frame(&format!("s{step}"), &id);
            let st = b.lock();
            assert!(st.spends.len() >= 49_000, "{} identities with spend", st.spends.len());
            assert!(st.visits <= 64, "step {step}: {} entries visited", st.visits);
            assert_eq!(admitted.is_err(), id == "user:heavy", "step {step}: only the heaviest is shed");
        }
    }

    // D-106 (F3), timing: for the final release run only (D-110.5, D-112), not per leaf:
    // `cargo test --release ws::budget::tests::d106_admit_timing -- --ignored`. An admit under debt
    // at 50,000 identities took 7.3 ms with the old scan.
    #[test]
    #[ignore = "release-only timing: final-tip run (D-112)"]
    fn d106_admit_timing_at_50k_identities_release_only() {
        if cfg!(debug_assertions) {
            return;
        }
        let (_t, b) = fifty_thousand_spenders();
        b.charge_rebuild(Some("user:heavy"), 100.0);
        let n = 10_000u32;
        let start = Instant::now();
        for i in 0..n {
            let _ = b.admit_frame("s", if i % 2 == 0 { "user:heavy" } else { "user:49999" });
        }
        let per_admit_us = start.elapsed().as_secs_f64() * 1e6 / f64::from(n);
        assert!(per_admit_us < 20.0, "{per_admit_us:.1} us per admit");
    }

    // D-118 G5 (amends D-115.2): with the process bucket in debt from writers' spend and the reader
    // pool full, a new reader is admitted; only the reader pool (or the per-IP bucket) refuses.
    #[test]
    fn g5_process_debt_never_refuses_new_readers() {
        let (_t, b) = make(|l| {
            l.process_capacity_ms = 1_000.0;
            l.process_refill_ms = 0.0;
        });
        b.charge_rebuild(Some("user:w"), 1_500.0);
        assert!(b.overloaded_for("user:w"), "the process bucket is in debt");
        assert_eq!(b.admit_reader_connect("read:link:l1", "a"), Ok(()));
        assert_eq!(b.admit_reader_connect("read:user:u", "b"), Ok(()));
        // The pool (250 ms) drained: new readers are refused.
        b.charge_rebuild(Some("read:link:l1"), 250.0);
        assert_eq!(b.admit_reader_connect("read:link:l1", "c"), Err(BudgetRefusal::SlowDown));
    }
}
