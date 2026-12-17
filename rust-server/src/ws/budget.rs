//! CPU-time token buckets per session, identity and process (plan §3.3). Implemented by WS-10.
//!
//! A translation of Phase C's `apps/server/src/ws/apply-budget.ts` (perf/phase-c @ 5508129), function by
//! function. The clock is injected (`Budgets::with_clock`, milliseconds since an arbitrary origin) in place of
//! the TS functions' `now` parameters, so unit tests are deterministic. The default numbers come from
//! `Limits` (copied from AB:34-47, see limits.rs).
//!
//! D-086 (replaces D-077): identities are per link (authorize.rs). A write link's identity
//! `links:<minter>:<linkId>` has a parent `links:<minter>` ([parent]) that is charged everything its
//! links are, with [MINTER_FACTOR] × the identity capacity and refill, and records their kills with a
//! threshold of [MINTER_KILLS_FACTOR] × `kills_to_cooldown`; its debt or cooldown refuses all the
//! minter's links. Spend records (N9, D-083.5) coalesce into [SPEND_SLOT_MS] slots per identity.
//!
//! D-097: at most `kills_to_cooldown` kills per link count toward its parent (X2), and spend is
//! recorded and compared per [shed_key] (the parent for a write link), so the process bucket sheds
//! a minter whose spend is spread over many links (X5). D-094 (X3, amended for NAT): `read:`
//! identities never touch the process bucket or the spend records; their cost goes to a reader
//! pool of `reader_pool_pct` % of the process bucket's capacity and refill, read from the live
//! `Limits`. New reader connects ([Budgets::admit_reader_connect]) spend a per-client-IP bucket and
//! are refused while the pool is empty or the process bucket is in debt. `read:link:<id>` has no
//! cooldown and no debt gate: readers are never locked out as a link class.

use std::collections::{HashMap, VecDeque};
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
    /// Everything after the scan: reduce, estimate, the mirror's and main's apply, the replies.
    pub rest_ms: f64,
    /// The frame carried no new content after reduction (a repeated state).
    pub nothing_new: bool,
}

impl FrameParts {
    /// The frame's whole time: what the process-wide budget is charged (AB:42-43).
    pub fn full_ms(&self) -> f64 {
        self.parse_ms + self.scan_ms + self.rest_ms
    }

    /// What the session and identity budgets are charged (D-068.3): under `Reduced`, the parse and
    /// scan every honest whole-state frame pays are left out, unless the frame had nothing new;
    /// under `Full`, everything.
    pub fn session_ms(&self, mode: V2Charge) -> f64 {
        match mode {
            V2Charge::Reduced if !self.nothing_new => self.rest_ms,
            _ => self.full_ms(),
        }
    }
}

/// The numbers of AB:15-32 (`BudgetConfig`).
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
    /// D-094: reader connects per client IP in a burst, and refilled per second.
    reader_ip_burst: f64,
    reader_ip_refill: f64,
    /// D-094: the reader pool's share (0..=1) of the process bucket's capacity and refill.
    reader_pool_share: f64,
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
        }
    }
}

impl Default for Params {
    /// AB:34-47 (DEFAULT_CONFIG), with K2's `kills_to_cooldown` 2 (AB:189).
    fn default() -> Params {
        Params {
            session_capacity: 2_000.0,    // AB:35
            session_refill: 200.0,        // AB:36
            identity_capacity: 6_000.0,   // AB:37
            identity_refill: 600.0,       // AB:38
            strike_limit: 3,              // AB:39
            strike_window: 5.0 * 60_000.0, // AB:40
            idle: 10.0 * 60_000.0,        // AB:41
            process_capacity: 10_000.0,   // AB:42
            process_refill: 700.0,        // AB:43
            spend_window: 10_000.0,       // AB:44
            kill_window: 5.0 * 60_000.0,  // AB:45
            kills_to_cooldown: 2,         // AB:189
            cooldown: 5.0 * 60_000.0,     // AB:46
            awareness_burst: 8_388_608.0, // D-078
            awareness_refill: 65_536.0,   // D-078
            reader_ip_burst: 120.0,       // D-094 (amended)
            reader_ip_refill: 3.0,        // D-094 (amended)
            reader_pool_share: 0.25,      // D-094
        }
    }
}

/// AB:50-55.
#[derive(Debug)]
struct Bucket {
    level: f64,
    at: f64,
    /// When this bucket last closed a socket (sessions only).
    strikes: Vec<f64>,
}

/// AB:60: the process-wide bucket; `at` None is TS's `at === 0` (untouched).
#[derive(Debug)]
struct ProcessBucket {
    level: f64,
    at: Option<f64>,
}

const SWEEP_EVERY_MS: f64 = 60_000.0; // AB:68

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

/// D-097 (X5): the key spend is recorded and compared under: a write link's parent, so a minter's
/// links are one spender; any other identity itself. (F3/D-106 indexes the same key.)
// SWARM-PATCH(R5-B3): pub(crate) so ws/mod.rs keys its document caps by it (D-116).
pub(crate) fn shed_key(identity: &str) -> String {
    parent(identity).unwrap_or_else(|| identity.to_string())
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
    sessions: HashMap<String, Bucket>,
    identities: HashMap<String, Bucket>,
    process: ProcessBucket,
    /// Each identity's charges within `spend_window` (AB:62), coalesced into `SPEND_SLOT_MS` slots
    /// of (slot start, ms) (N9, D-083.5).
    spends: HashMap<String, VecDeque<(f64, f64)>>,
    /// Each identity's recent kill times (AB:64).
    kills: HashMap<String, Vec<f64>>,
    /// When each identity's cooldown ends (AB:66).
    cooldowns: HashMap<String, f64>,
    /// Each identity's awareness byte bucket (D-078).
    awareness: HashMap<String, Bucket>,
    /// D-094: each client IP's reader connect bucket.
    reader_ips: HashMap<String, Bucket>,
    /// D-094: the readers' pool; its capacity and refill follow `process_*` × `reader_pool_share`.
    reader_pool: ProcessBucket,
    last_sweep: f64,
}

/// AB:93-109.
fn spend(map: &mut HashMap<String, Bucket>, key: &str, capacity: f64, refill_per_s: f64, cost: f64, now: f64) -> bool {
    let b = map
        .entry(key.to_string())
        .or_insert_with(|| Bucket { level: capacity, at: now, strikes: Vec::new() });
    b.level = capacity.min(b.level + (now - b.at) * refill_per_s / 1000.0) - cost;
    b.at = now;
    b.level < 0.0
}

/// The bucket's level after refilling, or `capacity` for one never seen (AB:249-252).
fn refilled(map: &HashMap<String, Bucket>, key: &str, capacity: f64, refill_per_s: f64, now: f64) -> f64 {
    match map.get(key) {
        Some(b) => capacity.min(b.level + (now - b.at) * refill_per_s / 1000.0),
        None => capacity,
    }
}

impl State {
    /// AB:111-122.
    fn sweep(&mut self, now: f64) {
        if now - self.last_sweep < SWEEP_EVERY_MS {
            return;
        }
        self.last_sweep = now;
        let idle = self.p.idle;
        self.sessions.retain(|_, b| now - b.at <= idle);
        self.identities.retain(|_, b| now - b.at <= idle);
        self.awareness.retain(|_, b| now - b.at <= idle);
        self.reader_ips.retain(|_, b| now - b.at <= idle);
        let keys: Vec<String> = self.spends.keys().cloned().collect();
        for k in keys {
            self.recent_spend(&k, now);
        }
        let kw = self.p.kill_window;
        self.kills.retain(|_, list| list.iter().any(|t| now - t < kw));
        self.cooldowns.retain(|_, until| now < *until);
    }

    /// AB:125-130.
    fn charge_process(&mut self, ms: f64, now: f64) {
        let at = self.process.at.unwrap_or(now);
        self.process.level =
            self.p.process_capacity.min(self.process.level + (now - at) * self.p.process_refill / 1000.0) - ms;
        self.process.at = Some(now);
    }

    /// AB:132-135.
    fn process_level(&self, now: f64) -> f64 {
        match self.process.at {
            None => self.p.process_capacity,
            Some(at) => {
                self.p.process_capacity.min(self.process.level + (now - at) * self.p.process_refill / 1000.0)
            }
        }
    }

    /// AB:137-141, coalesced (N9, D-083.5): a charge within `SPEND_SLOT_MS` of the newest slot's
    /// start adds to it, so an identity holds at most window / slot + 1 records.
    fn note_spend(&mut self, identity: &str, ms: f64, now: f64) {
        let list = self.spends.entry(shed_key(identity)).or_default();
        match list.back_mut() {
            Some(slot) if now - slot.0 < SPEND_SLOT_MS => slot.1 += ms,
            _ => list.push_back((now, ms)),
        }
    }

    /// AB:144-156: an identity's total charges within the spend window (dropping older slots; a
    /// slot leaves the window by its start, so the sum moves by at most `SPEND_SLOT_MS` at the edge).
    fn recent_spend(&mut self, identity: &str, now: f64) -> f64 {
        let Some(list) = self.spends.get_mut(identity) else { return 0.0 };
        let w = self.p.spend_window;
        while list.front().is_some_and(|(t, _)| now - t >= w) {
            list.pop_front();
        }
        if list.is_empty() {
            self.spends.remove(identity);
            return 0.0;
        }
        list.iter().map(|(_, ms)| ms).sum()
    }

    /// AB:159-167, comparing [shed_key]s (D-097, X5): a write link is shed as its minter.
    fn overloaded_for(&mut self, identity: &str, now: f64) -> bool {
        if self.process_level(now) >= 0.0 {
            return false;
        }
        let key = shed_key(identity);
        let mine = self.recent_spend(&key, now);
        if mine <= 0.0 {
            return false;
        }
        let others: Vec<String> = self.spends.keys().filter(|k| **k != key).cloned().collect();
        for other in others {
            if self.recent_spend(&other, now) > mine {
                return false;
            }
        }
        true
    }

    /// D-094: the reader pool's capacity and refill per second.
    fn reader_pool_params(&self) -> (f64, f64) {
        (self.p.process_capacity * self.p.reader_pool_share, self.p.process_refill * self.p.reader_pool_share)
    }

    /// D-094: charge the reader pool (never the process bucket).
    fn charge_reader_pool(&mut self, ms: f64, now: f64) {
        let (cap, refill) = self.reader_pool_params();
        let at = self.reader_pool.at.unwrap_or(now);
        self.reader_pool.level = cap.min(self.reader_pool.level + (now - at) * refill / 1000.0) - ms;
        self.reader_pool.at = Some(now);
    }

    /// D-094: the reader pool's level after refilling.
    fn reader_pool_level(&self, now: f64) -> f64 {
        let (cap, refill) = self.reader_pool_params();
        match self.reader_pool.at {
            None => cap,
            Some(at) => cap.min(self.reader_pool.level + (now - at) * refill / 1000.0),
        }
    }

    /// AB:170-178.
    fn in_cooldown(&mut self, identity: &str, now: f64) -> bool {
        match self.cooldowns.get(identity) {
            None => false,
            Some(&until) if now >= until => {
                self.cooldowns.remove(identity);
                false
            }
            Some(_) => true,
        }
    }

    /// Spend `ms` from `identity`'s bucket and from its parent's (D-086.2: 4 × the capacity and
    /// refill). True when either went below zero.
    fn spend_identity(&mut self, identity: &str, ms: f64, now: f64) -> bool {
        let p = self.p;
        let over = spend(&mut self.identities, identity, p.identity_capacity, p.identity_refill, ms, now);
        let parent_over = match parent(identity) {
            Some(parent) => spend(
                &mut self.identities,
                &parent,
                p.identity_capacity * MINTER_FACTOR,
                p.identity_refill * MINTER_FACTOR,
                ms,
                now,
            ),
            None => false,
        };
        over || parent_over
    }

    /// AB:236-240; the parent pays the identity's capacity too (D-086.2).
    fn charge_full_capacity(&mut self, sid: &str, identity: &str, now: f64) {
        self.sweep(now);
        let p = self.p;
        spend(&mut self.sessions, sid, p.session_capacity, p.session_refill, p.session_capacity, now);
        self.spend_identity(identity, p.identity_capacity, now);
    }

    /// Record a kill of `identity` and start its cooldown once `threshold` kills fall in the
    /// window (AB:185-195). True when it did.
    fn record_kill(&mut self, identity: &str, threshold: usize, now: f64) -> bool {
        let kw = self.p.kill_window;
        let mut recent: Vec<f64> = self.kills.remove(identity).unwrap_or_default();
        recent.retain(|t| now - t < kw);
        recent.push(now);
        let n = recent.len();
        self.kills.insert(identity.to_string(), recent);
        if n >= threshold {
            self.cooldowns.insert(identity.to_string(), now + self.p.cooldown);
            return true;
        }
        false
    }

    /// The strike a budget close of this session counts (AB:222-225, 257-260).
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

    /// AB:248-271 (`inDebt`).
    fn in_debt(&mut self, sid: Option<&str>, identity: &str, now: f64) -> Result<(), BudgetRefusal> {
        let p = self.p;
        if let Some(sid) = sid {
            if refilled(&self.sessions, sid, p.session_capacity, p.session_refill, now) < 0.0 {
                // This close is a budget close too: it counts as a strike.
                return Err(self.strike(sid, now));
            }
        }
        // D-094: a read link's viewers share its identity, so it never refuses them (no debt gate,
        // no cooldown, no spend); the reader gate is per IP and the reader pool.
        if is_read_link(identity) {
            return Ok(());
        }
        if refilled(&self.identities, identity, p.identity_capacity, p.identity_refill, now) < 0.0
            || self.in_cooldown(identity, now)
            || self.overloaded_for(identity, now)
        {
            return Err(BudgetRefusal::SlowDown);
        }
        // D-086.2: the minter's parent in debt or cooldown refuses all of its links.
        if let Some(parent) = parent(identity) {
            let (cap, refill) = (p.identity_capacity * MINTER_FACTOR, p.identity_refill * MINTER_FACTOR);
            if refilled(&self.identities, &parent, cap, refill, now) < 0.0 || self.in_cooldown(&parent, now) {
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

impl Default for Budgets {
    fn default() -> Budgets {
        Budgets::build(Params::default(), real_clock())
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
            process: ProcessBucket { level: p.process_capacity, at: None },
            spends: HashMap::new(),
            kills: HashMap::new(),
            cooldowns: HashMap::new(),
            awareness: HashMap::new(),
            reader_ips: HashMap::new(),
            reader_pool: ProcessBucket { level: p.process_capacity * p.reader_pool_share, at: None },
            last_sweep: 0.0,
        };
        Budgets { state: Arc::new(Mutex::new(state)), clock }
    }

    pub fn new(limits: &Limits) -> Budgets {
        Budgets::build(Params::from_limits(limits), real_clock())
    }

    /// Like `new`, with an injected clock in milliseconds (deterministic tests).
    pub fn with_clock(limits: &Limits, clock: impl Fn() -> f64 + Send + Sync + 'static) -> Budgets {
        Budgets::build(Params::from_limits(limits), Arc::new(clock))
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// At connect: an identity in debt or cooldown is refused.
    pub fn admit_connect(&self, identity: &str) -> Result<(), BudgetRefusal> {
        let now = (self.clock)();
        self.lock().in_debt(None, identity, now)
    }

    /// D-094 (amended for NAT): at a read socket's connect. Refused (1013) while the reader pool is
    /// empty or the process bucket is in debt (readers are shed before writers), then by `ip`'s
    /// reader connect bucket (burst `reader_ip_burst`, refilled `reader_ip_refill_per_s`; one token
    /// per connect, spent only when admitted). A signed-in reader's `read:user:` identity keeps its
    /// own debt gate; a read link's viewers have none.
    pub fn admit_reader_connect(&self, identity: &str, ip: &str) -> Result<(), BudgetRefusal> {
        let now = (self.clock)();
        let mut st = self.lock();
        st.sweep(now);
        st.in_debt(None, identity, now)?;
        if st.reader_pool_level(now) <= 0.0 || st.process_level(now) < 0.0 {
            return Err(BudgetRefusal::SlowDown);
        }
        let (cap, refill) = (st.p.reader_ip_burst, st.p.reader_ip_refill);
        let b = st
            .reader_ips
            .entry(ip.to_string())
            .or_insert_with(|| Bucket { level: cap, at: now, strikes: Vec::new() });
        b.level = cap.min(b.level + (now - b.at) * refill / 1000.0);
        b.at = now;
        if b.level < 1.0 {
            return Err(BudgetRefusal::SlowDown);
        }
        b.level -= 1.0;
        Ok(())
    }

    /// D-094: a reader's charge: its session, a `read:user:` identity's own bucket, and the reader
    /// pool; never the process bucket or a spend record, so readers never shed a writer.
    fn charge_reader(&self, sid: Option<&str>, identity: &str, ms: f64) -> Result<(), BudgetRefusal> {
        let now = (self.clock)();
        let mut st = self.lock();
        st.sweep(now);
        let p = st.p;
        let s_over = sid.is_some_and(|sid| spend(&mut st.sessions, sid, p.session_capacity, p.session_refill, ms, now));
        let i_over =
            !is_read_link(identity) && spend(&mut st.identities, identity, p.identity_capacity, p.identity_refill, ms, now);
        st.charge_reader_pool(ms, now);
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

    /// D-078.2: may `identity` relay an awareness frame of `bytes`? A per-identity byte bucket
    /// (burst `awareness_burst_bytes`, refilled `awareness_refill_bytes` per second, starting
    /// full): spends and returns true iff its level covers the frame.
    pub fn admit_awareness(&self, identity: &str, bytes: u64) -> bool {
        let now = (self.clock)();
        let mut st = self.lock();
        st.sweep(now);
        let (cap, refill) = (st.p.awareness_burst, st.p.awareness_refill);
        let b = st
            .awareness
            .entry(identity.to_string())
            .or_insert_with(|| Bucket { level: cap, at: now, strikes: Vec::new() });
        b.level = cap.min(b.level + (now - b.at) * refill / 1000.0);
        b.at = now;
        let cost = bytes as f64;
        if b.level >= cost {
            b.level -= cost;
            true
        } else {
            false
        }
    }

    /// Charge measured actor-thread milliseconds (AB:210-229 `chargeApplyTime`).
    pub fn charge(&self, sid: &str, identity: &str, ms: f64) -> Result<(), BudgetRefusal> {
        if is_reader(identity) {
            return self.charge_reader(Some(sid), identity, ms);
        }
        self.charge_split(sid, identity, ms, ms)
    }

    /// Charge one v2 update frame (D-068.3): the session and identity budgets
    /// [FrameParts::session_ms] under `mode`, the process budget (and the identity's recorded
    /// spend, which picks whom it sheds) the frame's whole time.
    pub fn charge_frame(&self, sid: &str, identity: &str, parts: &FrameParts, mode: V2Charge) -> Result<(), BudgetRefusal> {
        self.charge_split(sid, identity, parts.session_ms(mode), parts.full_ms())
    }

    fn charge_split(&self, sid: &str, identity: &str, ms: f64, process_ms: f64) -> Result<(), BudgetRefusal> {
        let now = (self.clock)();
        let mut st = self.lock();
        st.sweep(now);
        let p = st.p;
        let s_over = spend(&mut st.sessions, sid, p.session_capacity, p.session_refill, ms, now);
        let i_over = st.spend_identity(identity, ms, now);
        st.charge_process(process_ms, now);
        st.note_spend(identity, process_ms, now);
        if s_over {
            return Err(st.strike(sid, now));
        }
        if i_over {
            return Err(BudgetRefusal::SlowDown);
        }
        Ok(())
    }

    /// Charge the milliseconds an actor spent rebuilding main after a lost mirror; no session is
    /// charged, only the identity (None: nobody). AB:198-204 `chargeRebuild`.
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
        st.note_spend(identity, ms, now);
    }

    /// A frame of this session got its apply process killed (AB:185-195 `noteKill`): the first kill in the
    /// window charges the session and identity a full capacity each (SlowDown); the
    /// `kills_to_cooldown`-th starts the cooldown (Stop). D-086.2: the kill is recorded on the
    /// identity's parent too, whose cooldown starts at `MINTER_KILLS_FACTOR` × `kills_to_cooldown`;
    /// Stop when either cooled down. D-097 (X2): a link's kills count toward the parent only while
    /// the link is below its own threshold and not cooling, so one link adds at most
    /// `kills_to_cooldown` and the parent needs [MINTER_KILLS_FACTOR] distinct links. D-094: a read
    /// link records no kills (it has no cooldown).
    pub fn note_kill(&self, sid: &str, identity: &str) -> BudgetRefusal {
        let now = (self.clock)();
        let mut st = self.lock();
        let k = st.p.kills_to_cooldown;
        let kw = st.p.kill_window;
        let before = st.kills.get(identity).map_or(0, |l| l.iter().filter(|t| now - **t < kw).count());
        let counts_for_parent = before < k && !st.in_cooldown(identity, now);
        let own = !is_read_link(identity) && st.record_kill(identity, k, now);
        let minter = counts_for_parent
            && parent(identity).is_some_and(|parent| st.record_kill(&parent, k * MINTER_KILLS_FACTOR, now));
        if own || minter {
            return BudgetRefusal::Stop;
        }
        st.charge_full_capacity(sid, identity, now);
        BudgetRefusal::SlowDown
    }

    /// AB:170-178 `inCooldown`.
    pub fn in_cooldown(&self, identity: &str) -> bool {
        let now = (self.clock)();
        self.lock().in_cooldown(identity, now)
    }

    /// AB:159-167 `overloadedFor`.
    pub fn overloaded_for(&self, identity: &str) -> bool {
        let now = (self.clock)();
        self.lock().overloaded_for(identity, now)
    }

    /// AB:89-91 `_budgetSizesForTests`: (sessions, identities) held.
    pub fn sizes(&self) -> (usize, usize) {
        let st = self.lock();
        (st.sessions.len(), st.identities.len())
    }

    /// N9: how many spend records `id` holds.
    #[cfg(test)]
    fn spend_entries(&self, id: &str) -> usize {
        self.lock().spends.get(id).map_or(0, VecDeque::len)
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
        assert_eq!((p.process_capacity, p.process_refill), (10_000.0 * cores, 700.0 * cores));
        assert_eq!((p.strike_limit, p.kills_to_cooldown), (3, 2));
        assert_eq!((p.strike_window, p.idle, p.spend_window, p.kill_window, p.cooldown), (300_000.0, 600_000.0, 10_000.0, 300_000.0, 300_000.0));
        let scaled = Params { process_capacity: 10_000.0 * cores, process_refill: 700.0 * cores, ..d };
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
        FrameParts { parse_ms: 30.3, scan_ms: 20.0, rest_ms: 4.5, nothing_new }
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
        let slow = FrameParts { parse_ms: 4.0 * 30.3, scan_ms: 4.0 * 20.0, rest_ms: 4.0 * 4.5, nothing_new: false };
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

    // D-068.3 (3): the process-wide budget charges every frame's whole time, and so does the spend
    // that picks whom it sheds, while the session pays only the reduced part.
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
        let parse_scan_only = FrameParts { parse_ms: 30.0, scan_ms: 30.0, rest_ms: 0.0, nothing_new: false };
        // Reduced: parse and scan are free for the session.
        for _ in 0..10 {
            assert_eq!(b.charge_frame("r", "ur", &parse_scan_only, V2Charge::Reduced), Ok(()));
        }
        // Full: 60 ms each, so the second frame overdraws the 100 ms session.
        assert_eq!(b.charge_frame("f", "uf", &parse_scan_only, V2Charge::Full), Ok(()));
        assert_eq!(b.charge_frame("f", "uf", &parse_scan_only, V2Charge::Full), Err(BudgetRefusal::SlowDown));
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
    // process bucket never see reader spend; a process bucket in debt refuses readers first.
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
        // The process bucket in debt (a writer's spend): readers are refused, the writer is shed only
        // as the heaviest spender, and a writer who spent nothing connects.
        assert_eq!(b.charge("s2", "user:w", 500.0), Ok(()));
        assert!(b.overloaded_for("user:w"));
        assert_eq!(b.admit_reader_connect("read:link:l1", "c"), Err(BudgetRefusal::SlowDown));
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
}
