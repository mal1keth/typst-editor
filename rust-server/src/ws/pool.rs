//! The apply process pool (plan §2.5). Implemented by WS-04.
//!
//! Translated from Phase C's apply-pool.ts, with its worker_threads mechanics redesigned as D-048
//! and plan §8.2 R1 say: a slot is a process (this binary run with `--collab-worker`) instead of
//! a worker thread, a document is placed by its struct count (small slots, one LARGE, one
//! quarantine) instead of a lineage hash, and the pool no longer loads mirrors itself: an apply
//! on a document the slot lacks returns `Missing` and the actor reloads it with `load`.
//!
//! Kept from Phase C:
//! - one job in flight per process and jobs in submission order (AP:235-289): each slot is a fair
//!   (FIFO) lock held for one exchange, and a document has at most one job queued;
//! - a kill fails the job in flight and loses every mirror of that process, each one's rebuild
//!   charged to the identity of the job that killed it, unless an earlier kill already set a
//!   charge (AP:190-210) → `Missing{charge_to}`; the first load is charged to nobody (AP:262-266);
//! - a process that dies on its own is treated as killed (AP:169-182);
//! - shutdown ends every job, queued or in flight, and forgets every charge (AP:386-402).
//!
//! D-093.2 (Rust-only): a frame the actor predicts to be expensive (`apply_placed` with `large`)
//! is applied in LARGE or quarantine only. If its document lives in a small slot, the mirror is
//! dropped there and the apply answers `Missing{charge_to: None}`; the document is marked heavy and
//! reloads in LARGE (it stays there until `drop_doc`), so cheap frames on small slots never queue
//! behind an expensive one.
//!
//! D-093.1: APPLIED carries the job's own time measured by the worker (`own_ms`); the time a job
//! waited for its slot is not part of it.
//!
//! Deadlines: a job's starts when it is written to the process (AP:223-233), but there are two:
//! the job deadline before the worker reports PHASE (`Busy` on expiry), then the apply deadline
//! from PHASE (`Killed`). A LOAD has the load deadline. Expiry kills the process, and the
//! killer's document is quarantined for `quarantine_for`.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::io;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex as SyncMutex, MutexGuard, Weak};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

mod fairlock;

use self::fairlock::FairLock;
use super::ipc::{self, Frame};
use super::worker::{FLAG_ERROR, FLAG_PENDING};

#[derive(Debug, Clone)]
pub struct PoolConfig {
    pub exe: PathBuf,
    pub small_slots: usize,
    pub apply_deadline: Duration,
    pub job_deadline: Duration,
    pub load_deadline: Duration,
    pub large_structs: u64,
    pub quarantine_for: Duration,
    pub idle_drop: Duration,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ApplyOutcome {
    /// `own_ms`: the job's own execution as the worker measured it (D-093.1), without any wait
    /// for the slot or the pipe.
    Applied { pending: bool, structs: u64, apply_ms: f64, job_ms: f64, own_ms: f64 },
    Error { job_ms: f64 },
    /// The process holds no mirror of this document: reload it. `charge_to` is the identity whose
    /// job killed the process that held the mirror; None after a drop or before any load.
    Missing { charge_to: Option<Arc<str>> },
    Killed { job_ms: f64 },
    Busy { job_ms: f64 },
}

#[derive(Debug, Clone, PartialEq)]
pub enum LoadOutcome {
    Loaded { structs: u64, ms: f64 },
    Failed(String),
    Killed { ms: f64 },
}

/// Worker processes, spawned lazily on first use.
#[derive(Debug, Clone)]
pub struct ApplyPool {
    config: Arc<PoolConfig>,
    shared: Arc<Shared>,
}

/// A worker's replies are a few bytes; anything longer is a broken stream.
const MAX_REPLY: usize = 1 << 16;

#[derive(Debug)]
struct Shared {
    /// Small slots `0..small`, then LARGE, then quarantine.
    slots: Vec<FairLock<Option<Proc>>>,
    small: usize,
    reg: SyncMutex<Registry>,
    /// Cancelled by `shutdown`: ends the job in flight and every queued one.
    cancel: CancellationToken,
}

#[derive(Debug, Default)]
struct Registry {
    /// Documents whose mirror a process holds: where, in which process generation.
    docs: HashMap<u64, Placed>,
    /// Documents whose mirror a kill lost, with the identity its rebuild is charged to.
    lost: HashMap<u64, Option<Arc<str>>>,
    /// Documents whose job killed a process, until when they load in the quarantine slot.
    quarantine: HashMap<u64, Instant>,
    /// Documents an expensive frame moved to LARGE (D-093.2), until `drop_doc`.
    heavy: HashSet<u64>,
    next_job: u64,
    next_gen: u64,
    sweeper: bool,
    shut: bool,
}

#[derive(Debug, Clone, Copy)]
struct Placed {
    slot: usize,
    gen: u64,
    last_used: Instant,
}

#[derive(Debug)]
struct Proc {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    gen: u64,
}

/// How one request/reply exchange with a process ended.
enum Exchange {
    Reply { frame: Frame, phase_at: Option<Instant> },
    /// A deadline passed (`phase`: after PHASE).
    Expired { phase: bool },
    /// The process died or broke the protocol.
    Lost { phase: bool, why: String },
    /// `shutdown` ended the job.
    Cancelled { phase: bool },
}

fn ms(since: Instant) -> f64 {
    since.elapsed().as_secs_f64() * 1000.0
}

impl ApplyPool {
    pub fn new(config: PoolConfig) -> ApplyPool {
        ApplyPool::with_fairness(config, true)
    }

    /// D-218: `fair` hands each slot to waiting identities in turn; off, a slot is first come first served.
    pub fn with_fairness(config: PoolConfig, fair: bool) -> ApplyPool {
        let small = config.small_slots.max(1);
        let slots = (0..small + 2).map(|_| FairLock::new(None, fair)).collect();
        let shared = Shared {
            slots,
            small,
            reg: SyncMutex::new(Registry::default()),
            cancel: CancellationToken::new(),
        };
        ApplyPool { config: Arc::new(config), shared: Arc::new(shared) }
    }

    pub async fn load(&self, doc: u64, structs_hint: u64, update: Arc<[u8]>) -> LoadOutcome {
        let (target, previous) = {
            let mut reg = self.reg();
            if reg.shut {
                return LoadOutcome::Failed("apply pool shut down".to_owned());
            }
            if !reg.sweeper && !self.config.idle_drop.is_zero() {
                reg.sweeper = true;
                self.start_sweeper();
            }
            // A rebuild consumes the charge (AP:265-266); the actor charged it on `Missing`.
            reg.lost.remove(&doc);
            let previous = reg.docs.remove(&doc);
            (self.placement(&mut reg, doc, structs_hint), previous)
        };
        if let Some(p) = previous {
            if p.slot != target {
                self.drop_in(doc, p).await;
            }
        }
        let mut guard = self.shared.slots[target].lock("").await;
        if self.shared.cancel.is_cancelled() {
            return LoadOutcome::Failed("apply pool shut down".to_owned());
        }
        if guard.is_none() {
            match self.spawn() {
                Ok(proc) => *guard = Some(proc),
                Err(e) => return LoadOutcome::Failed(format!("apply process failed to start: {e}")),
            }
        }
        let job = self.next_job();
        let frame = Frame { op: ipc::OP_LOAD, job, doc, payload: update.to_vec() };
        let sent = Instant::now();
        let Some(proc) = guard.as_mut() else {
            return LoadOutcome::Failed("apply process failed to start".to_owned());
        };
        let gen = proc.gen;
        match self.exchange(proc, &frame, self.config.load_deadline, false).await {
            Exchange::Reply { frame: reply, .. } if reply.op == ipc::OP_LOADED => {
                let structs = word(&reply.payload, 0);
                self.reg().docs.insert(doc, Placed { slot: target, gen, last_used: Instant::now() });
                LoadOutcome::Loaded { structs, ms: ms(sent) }
            }
            Exchange::Reply { frame: reply, .. } if reply.op == ipc::OP_APPLIED => {
                LoadOutcome::Failed("the document's state does not apply".to_owned())
            }
            Exchange::Reply { frame: reply, .. } => {
                let why = format!("unexpected reply {:#x} to a load", reply.op);
                self.kill(&mut guard, target, Some((doc, None))).await;
                LoadOutcome::Failed(why)
            }
            Exchange::Expired { .. } => {
                self.kill(&mut guard, target, Some((doc, None))).await;
                LoadOutcome::Killed { ms: ms(sent) }
            }
            Exchange::Lost { why, .. } => {
                self.kill(&mut guard, target, Some((doc, None))).await;
                LoadOutcome::Failed(why)
            }
            Exchange::Cancelled { .. } => {
                self.kill(&mut guard, target, None).await;
                LoadOutcome::Failed("apply pool shut down".to_owned())
            }
        }
    }

    pub async fn apply(&self, doc: u64, identity: Option<Arc<str>>, update: Arc<[u8]>) -> ApplyOutcome {
        self.apply_placed(doc, identity, update, false).await
    }

    /// `apply`; with `large` (D-093.2) only in LARGE or quarantine: a document in a small slot is
    /// dropped there, marked heavy and answered `Missing{charge_to: None}`, so it reloads in LARGE.
    pub async fn apply_placed(&self, doc: u64, identity: Option<Arc<str>>, update: Arc<[u8]>, large: bool) -> ApplyOutcome {
        loop {
            let slot = {
                let reg = self.reg();
                if reg.shut {
                    return ApplyOutcome::Busy { job_ms: 0.0 };
                }
                match reg.docs.get(&doc) {
                    Some(p) => p.slot,
                    None => return missing(&reg, doc),
                }
            };
            if large && slot < self.shared.small {
                let placed = {
                    let mut reg = self.reg();
                    reg.heavy.insert(doc);
                    reg.docs.remove(&doc)
                };
                if let Some(p) = placed {
                    self.drop_in(doc, p).await;
                }
                return ApplyOutcome::Missing { charge_to: None };
            }
            let key = identity.as_deref().map(super::budget::shed_key).unwrap_or_default();
            let mut guard = self.shared.slots[slot].lock(&key).await;
            if self.shared.cancel.is_cancelled() {
                return ApplyOutcome::Busy { job_ms: 0.0 };
            }
            {
                // A kill, a drop or a reload may have happened while this job waited.
                let mut reg = self.reg();
                let gen = guard.as_ref().map(|p| p.gen);
                match reg.docs.get_mut(&doc) {
                    Some(p) if p.slot == slot && Some(p.gen) == gen => p.last_used = Instant::now(),
                    Some(p) if p.slot != slot => continue,
                    Some(_) => {
                        reg.docs.remove(&doc);
                        return missing(&reg, doc);
                    }
                    None => return missing(&reg, doc),
                }
            }
            return self.apply_in(&mut guard, slot, doc, identity, &update).await;
        }
    }

    pub async fn drop_doc(&self, doc: u64) {
        let placed = {
            let mut reg = self.reg();
            reg.lost.remove(&doc);
            reg.heavy.remove(&doc);
            reg.docs.remove(&doc)
        };
        if let Some(p) = placed {
            self.drop_in(doc, p).await;
        }
    }

    pub async fn shutdown(&self) {
        {
            let mut reg = self.reg();
            reg.shut = true;
            reg.docs.clear();
            reg.lost.clear();
            reg.heavy.clear();
        }
        self.shared.cancel.cancel();
        for slot in &self.shared.slots {
            let mut guard = slot.lock("").await;
            if let Some(mut proc) = guard.take() {
                let _ = proc.child.start_kill();
                let _ = proc.child.wait().await;
            }
        }
    }

    fn reg(&self) -> MutexGuard<'_, Registry> {
        self.shared.reg.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn next_job(&self) -> u64 {
        let mut reg = self.reg();
        reg.next_job += 1;
        reg.next_job
    }

    /// Quarantine first, then LARGE by struct count or an expensive frame (D-093.2), else the small
    /// slot holding fewest mirrors.
    fn placement(&self, reg: &mut Registry, doc: u64, structs: u64) -> usize {
        let small = self.shared.small;
        let now = Instant::now();
        reg.quarantine.retain(|_, until| *until > now);
        if reg.quarantine.contains_key(&doc) {
            return small + 1;
        }
        if structs > self.config.large_structs || reg.heavy.contains(&doc) {
            return small;
        }
        let mut counts = vec![0usize; small];
        for p in reg.docs.values() {
            if p.slot < small {
                counts[p.slot] += 1;
            }
        }
        (0..small).min_by_key(|&i| counts[i]).unwrap_or(0)
    }

    fn spawn(&self) -> io::Result<Proc> {
        let mut cmd = Command::new(&self.config.exe);
        cmd.arg("--collab-worker").env_clear();
        cmd.envs(worker_env(|k| std::env::var_os(k)));
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).kill_on_drop(true);
        let mut child = cmd.spawn()?;
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            let _ = child.start_kill();
            return Err(io::Error::other("apply process has no pipes"));
        };
        let gen = {
            let mut reg = self.reg();
            reg.next_gen += 1;
            reg.next_gen
        };
        Ok(Proc { child, stdin, stdout: BufReader::new(stdout), gen })
    }

    async fn apply_in(
        &self,
        guard: &mut Option<Proc>,
        slot: usize,
        doc: u64,
        identity: Option<Arc<str>>,
        update: &[u8],
    ) -> ApplyOutcome {
        let Some(proc) = guard.as_mut() else {
            return missing(&self.reg(), doc);
        };
        let job = self.next_job();
        let frame = Frame { op: ipc::OP_APPLY, job, doc, payload: update.to_vec() };
        let sent = Instant::now();
        match self.exchange(proc, &frame, self.config.job_deadline, true).await {
            Exchange::Reply { frame: reply, phase_at } if reply.op == ipc::OP_APPLIED => {
                let job_ms = ms(sent);
                let flags = reply.payload.first().copied().unwrap_or(FLAG_ERROR);
                if flags & FLAG_ERROR != 0 {
                    return ApplyOutcome::Error { job_ms };
                }
                let structs = word(&reply.payload, 1);
                let apply_ms = phase_at.map_or(0.0, |at| (Instant::now() - at).as_secs_f64() * 1000.0);
                // A small slot's mirror grown past LARGE_STRUCTS is dropped; the next apply
                // reloads it in LARGE.
                if slot < self.shared.small && structs > self.config.large_structs {
                    self.reg().docs.remove(&doc);
                    self.drop_frame(guard, slot, doc).await;
                }
                // D-093.1: the worker's own time; an older reply without it counts the whole job.
                let own_ms = match reply.payload.get(9..17) {
                    Some(_) => word(&reply.payload, 9) as f64 / 1000.0,
                    None => job_ms,
                };
                ApplyOutcome::Applied { pending: flags & FLAG_PENDING != 0, structs, apply_ms, job_ms, own_ms }
            }
            Exchange::Reply { frame: reply, .. } if reply.op == ipc::OP_DROPPED => {
                // The process holds no mirror of it after all: reload.
                let mut reg = self.reg();
                reg.docs.remove(&doc);
                missing(&reg, doc)
            }
            Exchange::Reply { phase_at, .. } => {
                let phase = phase_at.is_some();
                self.kill(guard, slot, Some((doc, identity))).await;
                lost_job(phase, ms(sent))
            }
            Exchange::Expired { phase } | Exchange::Lost { phase, .. } => {
                self.kill(guard, slot, Some((doc, identity))).await;
                lost_job(phase, ms(sent))
            }
            Exchange::Cancelled { phase } => {
                self.kill(guard, slot, None).await;
                lost_job(phase, ms(sent))
            }
        }
    }

    /// Drops `doc`'s mirror from the process that `placed` names, if it is still that process.
    async fn drop_in(&self, doc: u64, placed: Placed) {
        let mut guard = self.shared.slots[placed.slot].lock("").await;
        if self.shared.cancel.is_cancelled() || guard.as_ref().map(|p| p.gen) != Some(placed.gen) {
            return;
        }
        self.drop_frame(&mut guard, placed.slot, doc).await;
    }

    /// Sends DROP; a process that does not answer in time is killed, charged to nobody.
    async fn drop_frame(&self, guard: &mut Option<Proc>, slot: usize, doc: u64) {
        let Some(proc) = guard.as_mut() else { return };
        let frame = Frame { op: ipc::OP_DROP, job: self.next_job(), doc, payload: Vec::new() };
        match self.exchange(proc, &frame, self.config.job_deadline, false).await {
            Exchange::Reply { frame: reply, .. } if reply.op == ipc::OP_DROPPED => {}
            _ => self.kill(guard, slot, None).await,
        }
    }

    /// Writes `frame` and waits for its reply. With `phased`, a PHASE report switches the
    /// deadline from `deadline` after the send to the apply deadline after PHASE.
    async fn exchange(&self, proc: &mut Proc, frame: &Frame, deadline: Duration, phased: bool) -> Exchange {
        let sent = Instant::now();
        let mut until = sent + deadline;
        let mut phase_at: Option<Instant> = None;
        let mut bytes = Vec::with_capacity(21 + frame.payload.len());
        if let Err(e) = ipc::write_frame(&mut bytes, frame) {
            return Exchange::Lost { phase: false, why: e.to_string() };
        }
        let cancel = &self.shared.cancel;
        let write = async {
            proc.stdin.write_all(&bytes).await?;
            proc.stdin.flush().await
        };
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return Exchange::Cancelled { phase: false },
            _ = tokio::time::sleep_until(until) => return Exchange::Expired { phase: false },
            r = write => if let Err(e) = r {
                return Exchange::Lost { phase: false, why: format!("apply process: {e}") };
            },
        }
        loop {
            let phase = phase_at.is_some();
            let reply = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Exchange::Cancelled { phase },
                _ = tokio::time::sleep_until(until) => return Exchange::Expired { phase },
                r = read_reply(&mut proc.stdout) => r,
            };
            let reply = match reply {
                Ok(reply) => reply,
                Err(e) => return Exchange::Lost { phase, why: format!("apply process: {e}") },
            };
            if reply.job != frame.job || reply.doc != frame.doc {
                return Exchange::Lost { phase, why: "apply process: reply to another job".to_owned() };
            }
            if reply.op == ipc::OP_PHASE && phased && !phase {
                let now = Instant::now();
                phase_at = Some(now);
                until = until.min(now + self.config.apply_deadline);
                continue;
            }
            return Exchange::Reply { frame: reply, phase_at };
        }
    }

    /// Kills the slot's process and loses every mirror it held (AP:190-210). With a killer,
    /// each lost mirror's rebuild is charged to its identity (unless already charged) and the
    /// killer's document goes to quarantine; without one (shutdown, a failed drop) nothing is
    /// charged.
    async fn kill(&self, guard: &mut Option<Proc>, slot: usize, killer: Option<(u64, Option<Arc<str>>)>) {
        let Some(mut proc) = guard.take() else { return };
        let _ = proc.child.start_kill();
        let _ = proc.child.wait().await;
        let mut reg = self.reg();
        let held: Vec<u64> =
            reg.docs.iter().filter(|(_, p)| p.slot == slot && p.gen == proc.gen).map(|(&d, _)| d).collect();
        for doc in &held {
            reg.docs.remove(doc);
        }
        if reg.shut {
            return;
        }
        if let Some((killer_doc, identity)) = killer {
            for doc in held.iter().copied().chain(std::iter::once(killer_doc)) {
                reg.lost.entry(doc).or_insert_with(|| identity.clone());
            }
            reg.quarantine.insert(killer_doc, Instant::now() + self.config.quarantine_for);
        }
    }

    /// D-129 (tests only): each slot's live mirror count as its process reports it (worker.rs's
    /// debug query); None for a slot with no process.
    // SWARM-PATCH(R9-T): the OP_TEST_MIRRORS constants are debug-only, so `test --release` did not compile.
    #[cfg(all(test, debug_assertions))]
    pub(crate) async fn live_mirrors(&self) -> Vec<Option<u64>> {
        use super::worker::{OP_TEST_MIRRORS, OP_TEST_MIRRORS_REPLY};
        let mut out = Vec::new();
        for slot in &self.shared.slots {
            let mut guard = slot.lock("").await;
            let Some(proc) = guard.as_mut() else {
                out.push(None);
                continue;
            };
            let frame = Frame { op: OP_TEST_MIRRORS, job: self.next_job(), doc: 0, payload: Vec::new() };
            match self.exchange(proc, &frame, Duration::from_secs(10), false).await {
                Exchange::Reply { frame: reply, .. } if reply.op == OP_TEST_MIRRORS_REPLY => {
                    out.push(Some(word(&reply.payload, 0)));
                }
                _ => panic!("an apply process did not report its mirror count"),
            }
        }
        out
    }

    /// Drops mirrors idle for `idle_drop`; they are reloaded on their next frame.
    fn start_sweeper(&self) {
        let Ok(handle) = tokio::runtime::Handle::try_current() else { return };
        let weak: Weak<Shared> = Arc::downgrade(&self.shared);
        let config = self.config.clone();
        let tick = (config.idle_drop / 2).clamp(Duration::from_millis(10), Duration::from_secs(60));
        let cancel = self.shared.cancel.clone();
        handle.spawn(async move {
            loop {
                tokio::select! {
                    _ = cancel.cancelled() => return,
                    _ = tokio::time::sleep(tick) => {}
                }
                let Some(shared) = weak.upgrade() else { return };
                let pool = ApplyPool { config: config.clone(), shared };
                let idle: Vec<(u64, Placed)> = {
                    let mut reg = pool.reg();
                    let now = Instant::now();
                    let idle: Vec<(u64, Placed)> = reg
                        .docs
                        .iter()
                        .filter(|(_, p)| now.duration_since(p.last_used) >= config.idle_drop)
                        .map(|(&d, &p)| (d, p))
                        .collect();
                    for (doc, _) in &idle {
                        reg.docs.remove(doc);
                    }
                    idle
                };
                for (doc, placed) in idle {
                    pool.drop_in(doc, placed).await;
                }
            }
        });
    }
}

/// The apply process's whole environment (its own is cleared), from `get` (the server's): PATH,
/// MALLOC_ARENA_MAX (D-129: glibc's arena cap applies to the apply processes too), YJS_TRIM_RELEASE_BYTES
/// (D-221: the apply processes' trim threshold) and, in debug
/// builds, the apply-delay test hook (worker.rs, EST-1).
fn worker_env(get: impl Fn(&str) -> Option<OsString>) -> Vec<(&'static str, OsString)> {
    // Mutated only by the debug-only push below.
    #[cfg_attr(not(debug_assertions), allow(unused_mut))]
    let mut keys = vec!["PATH", "MALLOC_ARENA_MAX", "YJS_TRIM_RELEASE_BYTES"];
    // SWARM-PATCH(EST-1): the apply process's env is cleared, so pass the debug-only apply
    // delay test hook (worker.rs) through, in debug builds only.
    #[cfg(debug_assertions)]
    keys.push(super::worker::TEST_APPLY_DELAY_ENV);
    keys.into_iter().filter_map(|k| get(k).map(|v| (k, v))).collect()
}

/// `Missing`, with the charge a kill left for the document's rebuild.
fn missing(reg: &Registry, doc: u64) -> ApplyOutcome {
    ApplyOutcome::Missing { charge_to: reg.lost.get(&doc).cloned().flatten() }
}

/// The outcome of an apply whose process was killed or lost: after PHASE the apply itself
/// overran; before it the job never started applying.
fn lost_job(phase: bool, job_ms: f64) -> ApplyOutcome {
    if phase { ApplyOutcome::Killed { job_ms } } else { ApplyOutcome::Busy { job_ms } }
}

/// The little-endian u64 at `at` in a reply payload (0 if short).
fn word(payload: &[u8], at: usize) -> u64 {
    payload.get(at..at + 8).and_then(|b| b.try_into().ok()).map_or(0, u64::from_le_bytes)
}

async fn read_reply(r: &mut BufReader<ChildStdout>) -> io::Result<Frame> {
    let mut len = [0u8; 4];
    r.read_exact(&mut len).await?;
    let n = u32::from_le_bytes(len) as usize;
    if n > MAX_REPLY {
        return Err(io::Error::new(io::ErrorKind::InvalidData, format!("reply of {n} bytes")));
    }
    let mut buf = vec![0u8; 4 + n];
    buf[..4].copy_from_slice(&len);
    r.read_exact(&mut buf[4..]).await?;
    ipc::read_frame(&mut buf.as_slice())?.ok_or_else(|| io::ErrorKind::UnexpectedEof.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    // D-129: the environment is cleared, but MALLOC_ARENA_MAX (and only that, beyond PATH and the
    // debug test hook) is passed through when the server has it.
    #[test]
    fn the_worker_env_passes_malloc_arena_max_and_nothing_else_new() {
        let server = |k: &str| match k {
            "PATH" => Some(OsString::from("/usr/bin")),
            "MALLOC_ARENA_MAX" => Some(OsString::from("2")),
            "YJS_TRIM_RELEASE_BYTES" => Some(OsString::from("1048576")),
            "HOME" | "DATA_DIR" | "JWT_SECRET" | "MALLOC_TRIM_THRESHOLD_" => Some(OsString::from("x")),
            _ => None,
        };
        let mut env = worker_env(server);
        env.sort();
        assert_eq!(
            env,
            vec![
                ("MALLOC_ARENA_MAX", OsString::from("2")),
                ("PATH", OsString::from("/usr/bin")),
                ("YJS_TRIM_RELEASE_BYTES", OsString::from("1048576")),
            ]
        );
        // Unset stays unset.
        assert_eq!(worker_env(|k| (k == "PATH").then(|| OsString::from("/bin"))), vec![("PATH", OsString::from("/bin"))]);
        assert_eq!(worker_env(|_| None), Vec::new());
    }

    #[cfg(debug_assertions)]
    #[test]
    fn the_worker_env_passes_the_debug_apply_delay_hook() {
        let env = worker_env(|k| (k == super::super::worker::TEST_APPLY_DELAY_ENV).then(|| OsString::from("5")));
        assert_eq!(env, vec![(super::super::worker::TEST_APPLY_DELAY_ENV, OsString::from("5"))]);
    }
}
