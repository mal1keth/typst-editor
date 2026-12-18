//! The document actor (plan §2.1-2.4, §2.6-2.7; D-061's WS-08b): one OS thread per live
//! document, owning its yrs Doc and every field of Node's `DocState`.
//!
//! Translated from Node v2's apps/server/src/ws/yjs-server.ts: `DocState` (ys:195-237),
//! `getOrCreateDoc` (:360-411, O2, O3), `scheduleSave` (:413-428, L2), `persistDoc` (:430-518,
//! L3, through `persist::run`), `flushProjectDocs` (:580-595), `scheduleGC` (:597-617, L4), the
//! socket's close (:918-935, L1); from Phase C (perf/phase-c) `dropDoc` (PY:516-524: only this
//! generation's registry entry is removed) and `resetDocument` (PY:540-552: save even if clean,
//! drop, close every socket 1013); from fix/delete-drops-doc the `dropped` document (a discarded
//! document saves nothing, serves no frame and arms no GC). The frame path is in frames.rs.
//!
//! Where the actor thread forces a difference (observable behaviour is unchanged):
//! - Node's timers are tokio tasks posting `DocCmd`s back; a fired timer is checked against its
//!   deadline, so a cancelled one that already posted is ignored.
//! - A save is a tokio task (`persist::run`) answered by `PersistDone`; one runs at a time. Its
//!   snapshot (text, version, applied seqs, editors) is acknowledged when it is written: the
//!   current seqs if nothing changed meanwhile, else the snapshot's (they describe the text).
//! - An unload's final save is awaited before the registry entry is removed; Attaches that arrive
//!   meanwhile are answered `Gone` afterwards, so the next actor reads what was written.
//! - A save waiting for the project guard is cancelled when a caller that holds the guard asks
//!   for a flush (D-043: the actor never waits for a guard); the flush then writes under it.

mod fair;
#[path = "frames.rs"]
mod frames;
mod reload;
mod save;
pub use save::{scan_recovery, write_recovery_file};
#[cfg(test)]
mod tests;

use std::collections::VecDeque;
use std::panic::AssertUnwindSafe;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::runtime::Handle;
use tokio::sync::{mpsc, oneshot};
use tokio::task::AbortHandle;
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{ClientID, Doc, GetString, OffsetKind, Options, ReadTxn, StateVector, Text, TextRef, Transact, Update};

use super::budget::Budgets;
use super::ceilings::MemoryLedger;
use super::limits::Limits;
use super::mirror::Mirror;
use super::persist::{self, Eol, HistoryQueue, LockMode, PersistDeps};
use super::pool::ApplyPool;
use super::protocol::{self as proto, CLOSE_GOING_AWAY, CLOSE_TRY_AGAIN};
use super::scan::{KnownDeletes, TEXT_KEY};
use super::sessions::SavedSeqs;
use super::wire::Wire;
use super::types::{AttachReply, ConnInit, DocCmd, Out, Permission, WsUser};
use super::validate::Owners;

/// Test seam (I5): the actor of generation `.0` sleeps `.1` right after spawning a timer, as an
/// actor preempted there would.
#[cfg(test)]
pub(crate) static ARM_DELAY: Mutex<Option<(u64, Duration)>> = Mutex::new(None);

/// Test seam (I1): an actor panics on this frame.
#[cfg(test)]
pub(crate) const PANIC_FRAME: &str = "{\"type\":\"__rf_panic__\"}";

/// Test seam (D-217): the actor sleeps 200 ms on this frame (no charge), so frames queue behind it.
#[cfg(test)]
pub(crate) const SLEEP_FRAME: &str = "{\"type\":\"__rf_sleep__\"}";

/// What an actor needs from the registry (WS-08a's `Collab`; wired by WS-08c).
pub trait DocRegistry: Send + Sync + 'static {
    /// Remove the entry of `key` if it is still generation `gen` (PY:516-524).
    fn release(&self, key: &str, gen: u64);
    /// D-202: the recovery-file index, if the registry has one.
    fn recovery(&self) -> Option<Arc<super::recovery::RecoveryIndex>> {
        None
    }
    /// D-204: the History group of this session's restores on this document, if the registry has one.
    fn restore_group(&self, _doc_key: &str, _seq_key: &str) -> Option<String> {
        None
    }
    /// §3.5: whether the key's last reset is more than `reset_window` ago; if so, record now.
    fn claim_reset(&self, key: &str) -> bool;
    /// §3.4: when `key` was last compacted in this process, if it was.
    fn last_compaction(&self, _key: &str) -> Option<Instant> {
        None
    }
    /// §3.4: records a compaction of `key` now.
    fn record_compaction(&self, _key: &str) {}
    /// §3.4: the ledger is over budget: run `MemoryLedger::relief` and reach the actors it
    /// names (Unload: a flush and unload; DropMirror: that actor drops its mirror).
    fn relieve(&self) {}
    /// D-121.3: whether generation `gen` of `key` has nothing unsaved (no changes, no save in
    /// flight), reported when it changes (a new document starts clean); a cap unloads idle clean
    /// documents first.
    fn note_clean(&self, _key: &str, _gen: u64, _clean: bool) {}
}

/// The process-wide dependencies every actor shares (built once by `Collab`).
#[derive(Clone)]
pub struct DocDeps {
    pub limits: Limits,
    /// `YJS_SAVE_DEBOUNCE_MS` (L2).
    pub save_debounce: Duration,
    /// `YJS_GC_MS` (L4).
    pub gc_delay: Duration,
    pub persist: PersistDeps,
    pub budgets: Budgets,
    pub saved_seqs: Arc<Mutex<SavedSeqs>>,
    pub ledger: MemoryLedger,
    pub pool: Option<ApplyPool>,
    pub handle: Handle,
}

/// One actor's environment.
struct DocEnv {
    project_id: String,
    file_path: String,
    /// This actor's generation: its registry entry, mirror and ledger id.
    gen: u64,
    limits: Limits,
    save_debounce: Duration,
    gc_delay: Duration,
    persist: PersistDeps,
    budgets: Budgets,
    saved_seqs: Arc<Mutex<SavedSeqs>>,
    ledger: MemoryLedger,
    pool: Option<ApplyPool>,
    handle: Handle,
    registry: Arc<dyn DocRegistry>,
}

/// The registry key of a document (ys:356-358).
pub fn doc_key(project_id: &str, file_path: &str) -> String {
    format!("{project_id}:{file_path}")
}

/// Start the actor thread `doc-<gen>` on the mailbox `rx` (the values of WS-08a's
/// `ActorSpawn`; `registry` is its `Collab`); it loads the document (O2) and serves the mailbox.
pub fn start(
    key: String,
    project_id: String,
    file_path: String,
    gen: u64,
    rx: mpsc::UnboundedReceiver<DocCmd>,
    deps: DocDeps,
    registry: Arc<dyn DocRegistry>,
) -> std::io::Result<()> {
    debug_assert_eq!(key, doc_key(&project_id, &file_path));
    let env = DocEnv {
        project_id,
        file_path,
        gen,
        limits: deps.limits,
        save_debounce: deps.save_debounce,
        gc_delay: deps.gc_delay,
        persist: deps.persist,
        budgets: deps.budgets,
        saved_seqs: deps.saved_seqs,
        ledger: deps.ledger,
        pool: deps.pool,
        handle: deps.handle,
        registry,
    };
    std::thread::Builder::new().name(format!("doc-{gen}")).spawn(move || run(env, rx))?;
    Ok(())
}

fn run(env: DocEnv, rx: mpsc::UnboundedReceiver<DocCmd>) {
    let (registry, ledger, gen) = (env.registry.clone(), env.ledger.clone(), env.gen);
    let (pool, handle) = (env.pool.clone(), env.handle.clone());
    let key = doc_key(&env.project_id, &env.file_path);
    let served = std::panic::catch_unwind(AssertUnwindSafe(move || Actor::serve(env, rx)));
    if served.is_err() {
        // The mailbox and every socket's sender are dropped with the actor: each socket's reader
        // sees its document closed and closes itself 1011 (D-072). The next open rebuilds.
        tracing::error!("Yjs: the actor of document {key:?} panicked; dropping the document");
        if let Some(pool) = pool {
            handle.block_on(pool.drop_doc(gen));
        }
        ledger.remove(gen);
        registry.release(&key, gen);
    }
}

/// A socket the actor serves.
struct Conn {
    id: u64,
    out: mpsc::UnboundedSender<Out>,
    queued: Arc<std::sync::atomic::AtomicUsize>,
    read_only: bool,
    user: Option<WsUser>,
    identity: Arc<str>,
    seq_key: String,
    owner_sid: String,
    /// The file was not on disk when this socket opened (S1 `missing`).
    missing: bool,
    /// The actor closed it: later frames are dropped (HO:101).
    closed: bool,
    /// When its recent restores arrived, oldest first (C3).
    restores: VecDeque<Instant>,
    /// Cancelled when the link that raised its permission is revoked: its frames still queued in
    /// the mailbox are dropped (D-088.3).
    revoke: tokio_util::sync::CancellationToken,
    /// D-202: a recovery get/discard of this socket is running off the actor thread.
    recovery_busy: bool,
    /// D-211: the protocol the socket speaks.
    wire: Wire,
    /// D-211: a v3 resume request, used by the socket's first sync only.
    resume: Option<super::wire::Resume>,
    /// D-217: the key its frames queue under in the fair mailbox (its shed key; "" when fair_mailbox is 0).
    fair_key: Arc<str>,
}

/// Why the document is being unloaded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ending {
    Gc,
    Reset,
    /// §3.4's Soft compaction: a reset closing with "Document compacted; reconnect".
    Compact,
    Shutdown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Live,
    /// Serving no frames; `final_due`: the final save is still to start.
    Unloading { why: Ending, final_due: bool },
}

// SWARM-PATCH(R3-B): the Flush payload carries the caller's guard (D-095), not a bool.
type FlushWaiter = (Option<std::sync::Weak<tokio::sync::OwnedMutexGuard<()>>>, oneshot::Sender<()>);

/// The save in flight and the snapshot it writes (§2.4).
struct InFlight {
    job: u64,
    version: u64,
    text: String,
    /// previousContent when the snapshot was taken, and its epoch.
    old: String,
    epoch: u64,
    seqs: Vec<(String, f64)>,
    editors: Vec<String>,
    first_editor: Option<String>,
    /// I7: users whose edits landed while this save ran, in order; they stay recent editors
    /// after the write (Node clears recentEditors at write time, ys:513).
    edited_after: Vec<String>,
    lock: LockMode,
    cancel: Option<oneshot::Sender<()>>,
    cancelled: bool,
    /// Set by a shutdown save that wrote a recovery file instead of the live file (D-076).
    recovered: Arc<std::sync::atomic::AtomicBool>,
    waiters: Vec<FlushWaiter>,
}

pub(super) struct Actor {
    env: DocEnv,
    key: String,
    rx: mpsc::UnboundedReceiver<DocCmd>,
    /// The actor's own channel, for its timers and saves (the registry owns `rx`'s senders).
    own: mpsc::UnboundedSender<DocCmd>,
    own_rx: mpsc::UnboundedReceiver<DocCmd>,
    /// D-217: frames pulled from `rx`, served round robin per key.
    fair: fair::FairQueue<DocCmd>,
    /// D-217: the first control command pulled from `rx`; it runs after the frames that arrived before it.
    pending_ctrl: Option<DocCmd>,
    /// D-217: own commands (timers, saves, recovery) pulled from `own_rx`, run first.
    own_ctrl: VecDeque<DocCmd>,
    history: HistoryQueue,
    client_id: u64,
    doc: Doc,
    text: TextRef,
    lineage: String,
    conns: Vec<Conn>,
    /// Each session's last applied seq, in order of first entry (ys:203-209).
    applied_seqs: Vec<(String, f64)>,
    dirty: bool,
    /// D-203: consecutive failed saves (reset by a successful save).
    save_failures: u32,
    disk_behind: bool,
    disk_hash: Option<String>,
    previous_content: String,
    /// Bumped whenever a restore sets previousContent (a save in flight then keeps it).
    epoch: u64,
    owner_is_guest: bool,
    eol: Eol,
    /// recentEditors, in order of first edit.
    recent_editors: Vec<WsUser>,
    owners: Owners,
    known: KnownDeletes,
    /// Bumped by every change to main.
    version: u64,
    /// When an update last changed main (§3.4's quiet moment).
    last_apply: Option<Instant>,
    mirror: Mirror,
    sync_data: Option<(u64, Arc<str>)>,
    /// D-211: the v3 shared full sync: version, the whole state, and `section(state vector)`.
    sync_bin: Option<(u64, bytes::Bytes, bytes::Bytes)>,
    /// Struct count after the last commit, and the estimated bytes (§3.4).
    structs: u64,
    est_bytes: u64,
    save_due: Option<(Instant, AbortHandle)>,
    gc_due: Option<(Instant, AbortHandle)>,
    quiet_due: Option<(Instant, AbortHandle)>,
    pending_save: bool,
    next_job: u64,
    inflight: Option<InFlight>,
    pending_flush: Vec<FlushWaiter>,
    /// The version a shutdown save wrote to a recovery file (D-076).
    recovered_version: Option<u64>,
    phase: Phase,
    attach_waiters: Vec<oneshot::Sender<AttachReply>>,
    end_waiters: Vec<oneshot::Sender<()>>,
    done: bool,
    /// What `DocRegistry::note_clean` was last told (D-121.3).
    reported_clean: bool,
}

fn new_doc(client_id: u64) -> (Doc, TextRef) {
    let mut o = Options::with_client_id(ClientID::new(client_id));
    o.offset_kind = OffsetKind::Utf16;
    let doc = Doc::with_options(o);
    let text = doc.get_or_insert_text(TEXT_KEY);
    (doc, text)
}

fn lineage_uuid() -> String {
    let mut b: [u8; 16] = rand::random();
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
}

impl Actor {
    /// Load (O2), then serve the mailbox until the document ends.
    fn serve(env: DocEnv, mut rx: mpsc::UnboundedReceiver<DocCmd>) {
        let key = doc_key(&env.project_id, &env.file_path);
        let raw = match env.persist.storage.read_text(&env.project_id, &env.file_path) {
            Ok(raw) => raw,
            Err(e) => {
                tracing::error!(
                    "Yjs: cannot open {:?} in project {} ({e}); refusing the socket",
                    env.file_path,
                    env.project_id
                );
                return refuse_all(&env, &key, &mut rx);
            }
        };
        let eol = raw.as_deref().map_or(Eol::Lf, persist::detect_eol);
        let content = raw.map(|r| persist::normalize_eol(&r));
        // Yjs's client ids are random uint32s (yrs's default range is 53 bits).
        let client_id = u64::from(rand::random::<u32>());
        let (doc, text) = new_doc(client_id);
        if let Some(c) = content.as_deref().filter(|c| !c.is_empty()) {
            text.insert(&mut doc.transact_mut(), 0, c);
        }
        let owner_is_guest =
            env.handle.block_on(persist::owner_is_guest_or_unknown(&env.persist.db, &env.project_id));
        // SWARM-PATCH(L0): the history queue's size is Limits::history_queue_max (YJS_HISTORY_QUEUE_MAX).
        // SWARM-PATCH(R11-H): also pass the byte bound (D-135).
        let history = HistoryQueue::with_limits(
            env.persist.db.clone(),
            env.handle.clone(),
            env.budgets.clone(),
            env.limits.history_queue_max,
            env.limits.history_queue_max_bytes,
            env.limits.history_process_max_bytes,
            env.ledger.history_total(),
        );
        let mirror = Mirror::new(env.pool.clone(), env.handle.clone(), env.gen);
        let (own, own_rx) = mpsc::unbounded_channel();
        let mut a = Actor {
            key,
            rx,
            own,
            own_rx,
            fair: fair::FairQueue::new(),
            pending_ctrl: None,
            own_ctrl: VecDeque::new(),
            history,
            client_id,
            doc,
            text,
            lineage: lineage_uuid(),
            conns: Vec::new(),
            applied_seqs: Vec::new(),
            dirty: false,
            save_failures: 0,
            disk_behind: content.is_none(),
            disk_hash: content.as_deref().map(persist::text_hash),
            previous_content: content.unwrap_or_default(),
            epoch: 0,
            owner_is_guest,
            eol,
            recent_editors: Vec::new(),
            owners: Owners::new(),
            known: KnownDeletes::default(),
            version: 0,
            last_apply: None,
            mirror,
            sync_data: None,
            sync_bin: None,
            structs: 0,
            est_bytes: 0,
            save_due: None,
            gc_due: None,
            quiet_due: None,
            pending_save: false,
            next_job: 0,
            inflight: None,
            pending_flush: Vec::new(),
            recovered_version: None,
            phase: Phase::Live,
            attach_waiters: Vec::new(),
            end_waiters: Vec::new(),
            done: false,
            reported_clean: true,
            env,
        };
        // The opener's Attach follows: until it lands, memory relief must not unload this document.
        a.env.ledger.set_sockets(a.env.gen, 1);
        a.reload_mirror();
        a.after_commit();
        while !a.done {
            if !a.pull() {
                break;
            }
            if !a.own_ctrl.is_empty() {
                a.run_own();
            } else if a.pending_ctrl.is_some() {
                a.run_control();
            } else if !a.fair.is_empty() {
                a.run_queued_frames(Some(1));
            } else {
                // Nothing to run: wait for the next command and route it.
                let (rx, own_rx) = (&mut a.rx, &mut a.own_rx);
                let next = a.env.handle.block_on(async {
                    tokio::select! {
                        c = rx.recv() => (false, c),
                        c = own_rx.recv() => (true, c),
                    }
                });
                match next {
                    (_, None) => break,
                    (true, Some(cmd)) => a.own_ctrl.push_back(cmd),
                    (false, Some(cmd)) => a.route(cmd),
                }
            }
        }
        if !a.done {
            // Every sender is gone (the registry was dropped): nothing can reach this document.
            a.release();
        }
    }

    /// D-217: the fair key of `conn_id`'s frames ("" for an unknown socket).
    fn fair_key_of(&self, conn_id: u64) -> Arc<str> {
        self.idx(conn_id).map_or_else(|| Arc::from(""), |i| self.conns[i].fair_key.clone())
    }

    /// D-217: queue a frame under its socket's key; the first other command waits in `pending_ctrl`.
    fn route(&mut self, cmd: DocCmd) {
        match cmd {
            DocCmd::Frame { conn_id, .. } | DocCmd::BinaryFrame { conn_id, .. } => {
                let key = self.fair_key_of(conn_id);
                self.fair.push(key, conn_id, cmd);
            }
            other => self.pending_ctrl = Some(other),
        }
    }

    /// D-217: move what is waiting into the actor: own commands, then frames up to the first control
    /// command. False when every sender of the mailbox is gone and nothing is left to serve.
    fn pull(&mut self) -> bool {
        while let Ok(cmd) = self.own_rx.try_recv() {
            self.own_ctrl.push_back(cmd);
        }
        while self.pending_ctrl.is_none() {
            match self.rx.try_recv() {
                Ok(cmd) => self.route(cmd),
                Err(mpsc::error::TryRecvError::Empty) => break,
                Err(mpsc::error::TryRecvError::Disconnected) => {
                    return !self.fair.is_empty() || !self.own_ctrl.is_empty();
                }
            }
        }
        true
    }

    fn run(&mut self, cmd: DocCmd) {
        self.dispatch(cmd);
        self.report_clean();
    }

    fn run_own(&mut self) {
        while let Some(cmd) = self.own_ctrl.pop_front() {
            self.run(cmd);
            if self.done {
                return;
            }
        }
    }

    /// Dispatch queued frames in round-robin order: `limit` of them, or all when `None`.
    fn run_queued_frames(&mut self, limit: Option<usize>) {
        let mut n = 0;
        while limit.is_none_or(|l| n < l) && !self.done {
            let Some((_, cmd)) = self.fair.pop() else { return };
            self.run(cmd);
            n += 1;
        }
    }

    /// D-217: run the pending control command. Barriers see every frame that arrived before them;
    /// a Detach sees that socket's.
    fn run_control(&mut self) {
        match self.pending_ctrl.as_ref() {
            Some(DocCmd::Detach { conn_id }) => {
                let id = *conn_id;
                for cmd in self.fair.take_conn(id) {
                    self.run(cmd);
                    if self.done {
                        return;
                    }
                }
            }
            Some(
                DocCmd::Flush { .. }
                | DocCmd::LiveText { .. }
                | DocCmd::Discard { .. }
                | DocCmd::Shutdown { .. }
                | DocCmd::Evict { .. },
            ) => {
                self.run_queued_frames(None);
                if self.done {
                    return;
                }
            }
            _ => {}
        }
        // `end()` answered it if the document ended while the frames ran.
        if let Some(cmd) = self.pending_ctrl.take() {
            self.run(cmd);
        }
    }

    fn dispatch(&mut self, cmd: DocCmd) {
        match cmd {
            DocCmd::Attach { conn, missing, reply } => self.attach(conn, missing, reply),
            DocCmd::Frame { conn_id, text, .. } => {
                #[cfg(test)]
                if text == PANIC_FRAME {
                    panic!("injected actor panic");
                }
                #[cfg(test)]
                if text == SLEEP_FRAME {
                    std::thread::sleep(Duration::from_millis(200));
                    return;
                }
                if self.phase == Phase::Live {
                    self.on_frame(conn_id, &text);
                }
            }
            DocCmd::BinaryFrame { conn_id, bytes, .. } => {
                if self.phase == Phase::Live {
                    self.on_binary_frame(conn_id, &bytes);
                }
            }
            DocCmd::Detach { conn_id } => self.detach(conn_id),
            DocCmd::SaveTimer => self.on_save_timer(),
            #[cfg(test)]
            DocCmd::AppliedSeqs { reply } => {
                let _ = reply.send(self.applied_seqs.len());
            }
            DocCmd::GcTimer => self.on_gc_timer(),
            DocCmd::QuietTimer => self.on_quiet_timer(),
            DocCmd::PersistDone { job, result } => self.persist_done(job, result),
            DocCmd::RecoveryDone { conn_id, text } => self.recovery_done(conn_id, text),
            DocCmd::Flush { held, reply } => self.flush(held, reply), // SWARM-PATCH(R3-B): D-095 payload
            DocCmd::LiveText { reply } => {
                let _ = reply.send(self.dirty.then(|| self.current_text()));
            }
            DocCmd::Discard { reply } => self.discard(reply),
            DocCmd::Shutdown { reply } => {
                self.end_waiters.push(reply);
                if self.phase == Phase::Live {
                    self.begin_unload(Ending::Shutdown);
                }
            }
            DocCmd::Evict { reply } => {
                let _ = reply.send(self.evict());
            }
            DocCmd::Reload { reply } => self.reload(reply),
            DocCmd::Rewrite { held, reply } => self.rewrite(held, reply),
        }
    }

    /// D-121.3: nothing unsaved (no changes, no save in flight).
    fn is_clean(&self) -> bool {
        !self.dirty && self.inflight.is_none()
    }

    fn report_clean(&mut self) {
        let clean = self.is_clean();
        if !self.done && clean != self.reported_clean {
            self.reported_clean = clean;
            self.env.registry.note_clean(&self.key, self.env.gen, clean);
        }
    }

    /// D-121.3: a cap needs room. A live document with no socket and nothing unsaved unloads
    /// now (a Gc ending: it saves nothing, being clean); true once it is gone.
    fn evict(&mut self) -> bool {
        if self.phase != Phase::Live || !self.conns.is_empty() || !self.is_clean() || !self.pending_flush.is_empty() {
            return false;
        }
        self.begin_unload(Ending::Gc);
        self.done
    }

    /// D-121.3: opened for a path missing on disk and never edited (nothing to save).
    fn unedited_missing(&self) -> bool {
        self.disk_behind && self.version == 0 && self.is_clean()
    }

    // ── Sockets ────────────────────────────────────────────────────────

    /// O3, O4: cancel the GC, then queue the sync before answering.
    fn attach(&mut self, conn: ConnInit, missing: bool, reply: oneshot::Sender<AttachReply>) {
        if self.phase != Phase::Live {
            self.attach_waiters.push(reply);
            return;
        }
        if let Some((_, h)) = self.gc_due.take() {
            h.abort();
        }
        self.conns.push(Conn {
            id: conn.id,
            out: conn.out,
            queued: conn.queued,
            read_only: conn.permission == Permission::Read,
            user: conn.user,
            identity: Arc::from(conn.identity.as_str()),
            seq_key: conn.seq_key,
            owner_sid: conn.owner_sid,
            missing,
            closed: false,
            restores: VecDeque::new(),
            revoke: conn.revoke,
            recovery_busy: false,
            wire: conn.wire,
            resume: conn.resume,
            fair_key: if self.env.limits.fair_mailbox == 0 {
                Arc::from("")
            } else {
                Arc::from(super::budget::shed_key(&conn.identity))
            },
        });
        self.env.ledger.set_sockets(self.env.gen, self.conns.len());
        // D-078.1: the connect sync is charged to the identity and the process; it never
        // refuses the new socket.
        let started = Instant::now();
        let i = self.conns.len() - 1;
        self.send_sync(i);
        let ms = started.elapsed().as_secs_f64() * 1000.0;
        self.env.budgets.charge_rebuild(Some(&self.conns[i].identity), ms);
        let _ = reply.send(AttachReply::Attached);
    }

    /// L1: the last socket arms the GC. D-121.3: an unedited missing-path document unloads at
    /// once instead (it has nothing to save), releasing its creator's charge.
    fn detach(&mut self, conn_id: u64) {
        let Some(i) = self.idx(conn_id) else { return };
        self.conns.remove(i);
        self.env.ledger.set_sockets(self.env.gen, self.conns.len());
        if self.conns.is_empty() && self.phase == Phase::Live && self.unedited_missing() {
            self.begin_unload(Ending::Gc);
        } else if self.conns.is_empty() && self.phase == Phase::Live && self.gc_due.is_none() {
            let at = Instant::now() + self.env.gc_delay;
            let h = self.arm(at, || DocCmd::GcTimer);
            self.gc_due = Some((at, h));
        }
    }

    fn idx(&self, conn_id: u64) -> Option<usize> {
        self.conns.iter().position(|c| c.id == conn_id)
    }

    /// Every outbound text goes through the socket layer's `push_text`, which counts it in
    /// `queued` (the writer subtracts after each send); every close goes through `close`.
    fn send(&self, i: usize, msg: &Arc<str>) {
        let c = &self.conns[i];
        if c.closed {
            return;
        }
        super::route::push_text(&c.out, &c.queued, msg.clone());
    }

    /// S1/S2's rule through the socket layer's `send_checked`: a socket with more than
    /// `sync_buffer_bytes` queued is closed 1013 instead (and marked closed).
    fn send_checked(&mut self, i: usize, msg: &Arc<str>) {
        let limit = self.env.limits.sync_buffer_bytes;
        let c = &mut self.conns[i];
        if c.closed {
            return;
        }
        if !super::route::send_checked(&c.out, &c.queued, msg.clone(), limit) {
            c.closed = true;
        }
    }

    fn close(&mut self, i: usize, code: u16, reason: &str) {
        let c = &mut self.conns[i];
        if c.closed {
            return;
        }
        c.closed = true;
        let _ = c.out.send(Out::Close(code, reason.to_owned()));
    }

    fn close_all(&mut self, code: u16, reason: &str) {
        for i in 0..self.conns.len() {
            self.close(i, code, reason);
        }
    }

    /// S1 (ys:749-770): the whole state, or 1013 for a socket that has not read what it was sent.
    fn send_sync(&mut self, i: usize) {
        if self.conns[i].wire == Wire::V3 {
            return self.send_sync_v3(i);
        }
        let data = self.sync_data();
        let c = &self.conns[i];
        let saved = self.lock_saved().get(&self.key, &c.seq_key);
        // D-121.4 (H4): only the head is this socket's; `data` is the document's shared cache.
        // D-202: only an account writer is told of recovery files.
        let recovery = match self.env.registry.recovery() {
            Some(r) if self.is_account_writer(i) => r.list(&self.env.project_id, &self.env.file_path),
            _ => Vec::new(),
        };
        let head = proto::sync_head(&self.lineage, self.disk_hash.as_deref(), saved, c.missing, c.read_only, !c.read_only, &recovery);
        self.send_sync_checked(i, head, data);
    }

    /// D-211: the v3 sync. A first sync with a matching lineage and a readable state vector is a
    /// private diff (`full:false`, up to `DIFF_SYNC_MAX_BYTES`, D-226); anything else is the shared full sync.
    fn send_sync_v3(&mut self, i: usize) {
        use super::wire::{self, SyncHeader};
        let resume = self.conns[i].resume.take();
        let c = &self.conns[i];
        let saved = self.lock_saved().get(&self.key, &c.seq_key);
        let recovery = match self.env.registry.recovery() {
            Some(r) if self.is_account_writer(i) => r.list(&self.env.project_id, &self.env.file_path),
            _ => Vec::new(),
        };
        let header = |full: bool| {
            wire::sync_header(&SyncHeader {
                lineage: &self.lineage,
                full,
                disk_hash: self.disk_hash.as_deref(),
                saved_seq: saved,
                missing: c.missing,
                read_only: c.read_only,
                ack_applied: !c.read_only,
                recovery: &recovery,
            })
        };
        if let Some(r) = resume.filter(|r| r.lineage == self.lineage) {
            if let Some(sv) = super::scan::decode_state_vector(&r.sv) {
                let remote = StateVector::from_iter(
                    sv.into_iter().filter(|(c, _)| *c < (1u64 << 53)).map(|(c, k)| (ClientID::new(c), k)),
                );
                // D-228: every missing clock unit is at least one byte of diff, so a gap over the cap cannot fit.
                let missing = {
                    let txn = self.doc.transact();
                    let local = txn.state_vector();
                    local.iter().fold(0u64, |n, (c, k)| n.saturating_add(u64::from(*k.max(&remote.get(c)) - remote.get(c))))
                };
                let (diff, now) = if missing > wire::DIFF_SYNC_MAX_BYTES as u64 {
                    (Vec::new(), Vec::new())
                } else {
                    #[cfg(test)]
                    {
                        *DIFF_ENCODES.lock().unwrap().entry(self.lineage.clone()).or_default() += 1;
                    }
                    let txn = self.doc.transact();
                    (txn.encode_state_as_update_v1(&remote), txn.state_vector().encode_v1())
                };
                if missing <= wire::DIFF_SYNC_MAX_BYTES as u64 && diff.len() <= wire::DIFF_SYNC_MAX_BYTES {
                    // D-226: the same fragmented path as the shared sync; the diff is at most one fragment.
                    let head = bytes::Bytes::from(wire::sync_head(&header(false), diff.len()));
                    let tail = bytes::Bytes::from(wire::section(&now));
                    return self.send_sync_bin_checked(i, head, bytes::Bytes::from(diff), tail);
                }
            }
        }
        let head = header(true);
        let (update, tail) = self.sync_bin();
        let head = bytes::Bytes::from(wire::sync_head(&head, update.len()));
        self.send_sync_bin_checked(i, head, update, tail);
    }

    /// The v3 shared full sync, cached per version (D-211 Q5): update and tail from one transaction.
    fn sync_bin(&mut self) -> (bytes::Bytes, bytes::Bytes) {
        if let Some((v, u, t)) = &self.sync_bin {
            if *v == self.version {
                return (u.clone(), t.clone());
            }
        }
        let (update, sv) = {
            let txn = self.doc.transact();
            (txn.encode_state_as_update_v1(&StateVector::default()), txn.state_vector().encode_v1())
        };
        let u = bytes::Bytes::from(update);
        let t = bytes::Bytes::from(super::wire::section(&sv));
        self.sync_bin = Some((self.version, u.clone(), t.clone()));
        (u, t)
    }

    /// `send_checked` for one whole binary message (v3).
    fn send_binary_checked(&mut self, i: usize, b: bytes::Bytes) {
        let limit = self.env.limits.sync_buffer_bytes;
        let c = &mut self.conns[i];
        if c.closed {
            return;
        }
        if !super::route::send_checked_binary(&c.out, &c.queued, b, limit) {
            c.closed = true;
        }
    }

    /// `send_sync_checked` for v3: the same 1013 rule; `queued` counts `Out::sync_bin_queued_bytes`.
    fn send_sync_bin_checked(&mut self, i: usize, head: bytes::Bytes, shared: bytes::Bytes, tail: bytes::Bytes) {
        use std::sync::atomic::Ordering;
        let limit = self.env.limits.sync_buffer_bytes;
        let c = &mut self.conns[i];
        if c.closed {
            return;
        }
        if c.queued.load(Ordering::SeqCst) as u64 > limit {
            let _ = c.out.send(Out::Close(CLOSE_TRY_AGAIN, proto::SEND_BUFFER_FULL.into()));
            c.closed = true;
            return;
        }
        let n = Out::sync_bin_queued_bytes(&head, &shared, &tail);
        c.queued.fetch_add(n, Ordering::SeqCst);
        if c.out.send(Out::SyncBin { head, shared, tail }).is_err() {
            c.queued.fetch_sub(n, Ordering::SeqCst);
        }
    }

    /// D-202: not read-only, and signed in by account (never a share link).
    fn is_account_writer(&self, i: usize) -> bool {
        let c = &self.conns[i];
        !c.read_only && c.identity.starts_with("user:")
    }

    /// `send_checked` for the sync: the same 1013 rule; the socket's `queued` counts the head,
    /// the tail and one fragment of the shared data (`Out::sync_queued_bytes`).
    fn send_sync_checked(&mut self, i: usize, head: String, shared: Arc<str>) {
        use std::sync::atomic::Ordering;
        let limit = self.env.limits.sync_buffer_bytes;
        let c = &mut self.conns[i];
        if c.closed {
            return;
        }
        if c.queued.load(Ordering::SeqCst) as u64 > limit {
            let _ = c.out.send(Out::Close(CLOSE_TRY_AGAIN, proto::SEND_BUFFER_FULL.into()));
            c.closed = true;
            return;
        }
        let n = Out::sync_queued_bytes(&head, &shared, proto::SYNC_TAIL);
        c.queued.fetch_add(n, Ordering::SeqCst);
        if c.out.send(Out::Sync { head, shared, tail: proto::SYNC_TAIL }).is_err() {
            c.queued.fetch_sub(n, Ordering::SeqCst);
        }
    }

    /// `bytes_json` of main's state, cached per version (HO:158).
    fn sync_data(&mut self) -> Arc<str> {
        if let Some((v, d)) = &self.sync_data {
            if *v == self.version {
                return d.clone();
            }
        }
        let bytes = self.doc.transact().encode_state_as_update_v1(&StateVector::default());
        let d: Arc<str> = Arc::from(proto::bytes_json(&bytes));
        self.sync_data = Some((self.version, d.clone()));
        d
    }

    fn lock_saved(&self) -> std::sync::MutexGuard<'_, SavedSeqs> {
        self.env.saved_seqs.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn current_text(&self) -> String {
        self.text.get_string(&self.doc.transact())
    }

    // ── Mirror and main ────────────────────────────────────────────────

    /// §2.5: load the mirror if it is missing; rebuild main from the bytes it was loaded from.
    fn reload_mirror(&mut self) {
        let doc = &self.doc;
        let encode = || doc.transact().encode_state_as_update_v1(&StateVector::default());
        let loaded = self.mirror.ensure_loaded(&encode);
        self.note_mirror();
        // None: no pool, already loaded, or the load failed; main stays as it is.
        if let Some(bytes) = loaded {
            self.rebuild_main(&bytes);
        }
    }

    /// The ledger's view of the mirror (for idle drops under memory pressure, §3.4).
    fn note_mirror(&self) {
        self.env.ledger.set_mirror_used(self.env.gen, self.mirror.last_used());
    }

    /// §3.4's relief for this document (M2): the ledger is over budget and its plan names it.
    /// `Unload`: a live document with no socket unloads quietly (a Gc ending: saved, released,
    /// no close; a socket that attached since the plan was made keeps it loaded). `DropMirror`:
    /// its idle mirror is dropped; it reloads on the next frame.
    fn relieve_self(&mut self) {
        use super::ceilings::Relief;
        let ledger = &self.env.ledger;
        if !ledger.over_budget() {
            return;
        }
        let gen = self.env.gen;
        let plan = ledger.relief(Instant::now(), self.env.limits.idle_drop_pressure);
        if plan.contains(&Relief::Unload(gen)) {
            if self.conns.is_empty() && self.phase == Phase::Live {
                self.begin_unload(Ending::Gc);
            }
        } else if plan.contains(&Relief::DropMirror(gen)) {
            self.mirror.drop_mirror();
            self.note_mirror();
        }
    }

    fn rebuild_main(&mut self, bytes: &[u8]) {
        let (doc, text) = new_doc(self.client_id);
        match Update::decode_v1(bytes) {
            Ok(u) => {
                if let Err(e) = doc.transact_mut().apply_update(u) {
                    tracing::error!("Yjs: could not rebuild document {:?}: {e}", self.key);
                    return;
                }
            }
            Err(e) => {
                tracing::error!("Yjs: could not rebuild document {:?}: {e}", self.key);
                return;
            }
        }
        self.doc = doc;
        self.text = text;
        self.after_commit();
    }

    /// Struct count after the commit (yrs merges on commit), the ledger, and the Soft ceiling.
    fn after_commit(&mut self) {
        use yrs::inspect::Inspect;
        let (structs, text_bytes) = {
            let txn = self.doc.transact();
            (txn.total_blocks(), u64::from(self.text.len(&txn)))
        };
        let l = &self.env.limits;
        let cached = self.sync_data.as_ref().map_or(0, |(_, d)| d.len() as u64)
            + self.sync_bin.as_ref().map_or(0, |(_, u, t)| (u.len() + t.len()) as u64);
        self.structs = structs;
        self.est_bytes = super::ceilings::estimate_bytes(structs, text_bytes, l) + cached;
        self.env.ledger.set(self.env.gen, self.est_bytes);
        if super::ceilings::classify(structs, self.est_bytes, l) != super::ceilings::Growth::Ok {
            // Compaction waits for a quiet moment: each change re-arms the timer.
            self.arm_quiet();
        }
        // Over the memory budget, relief reaches the actors it names (§3.4). A document with
        // no socket yet is still loading for its opener.
        if !self.conns.is_empty() && self.env.ledger.over_budget() {
            self.env.registry.relieve();
        }
    }

    fn arm_quiet(&mut self) {
        if let Some((_, h)) = self.quiet_due.take() {
            h.abort();
        }
        let at = Instant::now() + self.env.limits.compact_quiet;
        let h = self.arm(at, || DocCmd::QuietTimer);
        self.quiet_due = Some((at, h));
    }

    // ── Timers ─────────────────────────────────────────────────────────

    /// A timer posting `cmd` at `at`: the deadline is taken once, by the caller, before the
    /// spawn, so the timer never fires before the `due` check's deadline (I5).
    fn arm(&self, at: Instant, cmd: fn() -> DocCmd) -> AbortHandle {
        let tx = self.own.clone();
        let h = self
            .env
            .handle
            .spawn(async move {
                tokio::time::sleep_until(tokio::time::Instant::from_std(at)).await;
                let _ = tx.send(cmd());
            })
            .abort_handle();
        #[cfg(test)]
        if let Some((gen, d)) = *ARM_DELAY.lock().unwrap_or_else(|e| e.into_inner()) {
            if gen == self.env.gen {
                std::thread::sleep(d);
            }
        }
        h
    }

    fn due(slot: &mut Option<(Instant, AbortHandle)>) -> bool {
        match slot {
            Some((at, _)) if Instant::now() >= *at => {
                *slot = None;
                true
            }
            _ => false,
        }
    }

    /// L2 (ys:413-428): the first change arms one timer, which later changes do not restart.
    fn schedule_save(&mut self) {
        let at = Instant::now() + self.env.save_debounce;
        self.arm_save_at(at);
    }

    /// Arms the save timer for `at` unless one is armed already.
    fn arm_save_at(&mut self, at: Instant) {
        if self.save_due.is_some() {
            return;
        }
        let h = self.arm(at, || DocCmd::SaveTimer);
        self.save_due = Some((at, h));
    }

    fn on_save_timer(&mut self) {
        if !Self::due(&mut self.save_due) || self.phase != Phase::Live {
            return;
        }
        if self.inflight.is_some() {
            self.pending_save = true;
        } else if self.dirty {
            self.start_persist(LockMode::Acquire, Vec::new());
        }
    }

    /// L4 (ys:597-617): the GC delay after the last socket closed.
    fn on_gc_timer(&mut self) {
        if Self::due(&mut self.gc_due) && self.phase == Phase::Live && self.conns.is_empty() {
            self.begin_unload(Ending::Gc);
        }
    }

    /// §3.4: past SOFT, compact at a quiet moment (`ceilings::may_compact`); until then the
    /// timer re-arms. The registry also posts a `QuietTimer` to reach an actor whose idle mirror
    /// the memory relief drops (a timer that is not due does nothing else).
    fn on_quiet_timer(&mut self) {
        use super::ceilings::{classify, may_compact, Growth, Quiet};
        if self.phase != Phase::Live {
            return;
        }
        self.relieve_self();
        if self.phase != Phase::Live || !Self::due(&mut self.quiet_due) {
            return;
        }
        let growth = classify(self.structs, self.est_bytes, &self.env.limits);
        if growth == Growth::Ok {
            return;
        }
        let quiet = Quiet {
            since_apply: self.last_apply.map_or(Duration::MAX, |t| t.elapsed()),
            dirty: self.dirty,
            persist_in_flight: self.inflight.is_some(),
            all_acknowledged: self.all_acknowledged(),
            since_compaction: self.env.registry.last_compaction(&self.key).map(|t| t.elapsed()),
        };
        if may_compact(growth, &quiet, &self.env.limits) {
            tracing::info!(
                "Yjs: compacting {:?} in project {} ({} structs)",
                self.env.file_path,
                self.env.project_id,
                self.structs
            );
            self.env.registry.record_compaction(&self.key);
            self.begin_unload(Ending::Compact);
        } else {
            self.arm_quiet();
        }
    }

    /// Every open session's last applied seq was acknowledged as saved (§3.4).
    fn all_acknowledged(&self) -> bool {
        let saved = self.lock_saved();
        self.conns.iter().filter(|c| !c.closed).all(|c| {
            self.applied_seqs
                .iter()
                .find(|(k, _)| *k == c.seq_key)
                .is_none_or(|(_, n)| saved.get(&self.key, &c.seq_key).is_some_and(|s| s >= *n))
        })
    }

    fn cancel_timers(&mut self) {
        for slot in [&mut self.save_due, &mut self.gc_due, &mut self.quiet_due] {
            if let Some((_, h)) = slot.take() {
                h.abort();
            }
        }
        self.pending_save = false;
    }

    // ── Unload, reset, discard (§2.2) ──────────────────────────────────

    fn begin_unload(&mut self, why: Ending) {
        self.cancel_timers();
        if why == Ending::Shutdown {
            // D-076: a save still waiting for the project guard is cancelled; the final save,
            // whose wait is bounded, replaces it.
            if let Some(f) = self.inflight.as_mut() {
                if f.lock == LockMode::Acquire && !f.cancelled {
                    f.cancelled = true;
                    if let Some(c) = f.cancel.take() {
                        let _ = c.send(());
                    }
                }
            }
        }
        self.phase = Phase::Unloading { why, final_due: true };
        self.next_persist();
    }

    /// The final save is done (even if it failed, L4): close, release, end.
    fn finish(&mut self, why: Ending) {
        match why {
            Ending::Gc => {}
            Ending::Reset => self.close_all(CLOSE_TRY_AGAIN, proto::DOC_RESET),
            Ending::Compact => self.close_all(CLOSE_TRY_AGAIN, proto::DOC_COMPACTED),
            Ending::Shutdown => self.close_all(CLOSE_GOING_AWAY, proto::SHUTTING_DOWN),
        }
        self.end();
    }

    /// Delete-drops-doc (§2.6): no save; every socket 1008 "This file was deleted".
    fn discard(&mut self, reply: oneshot::Sender<()>) {
        if let Some(mut f) = self.inflight.take() {
            // Dropping the cancel sender cancels a save still waiting for its guard.
            f.cancel.take();
            self.pending_flush.extend(f.waiters);
        }
        self.cancel_timers();
        self.dirty = false;
        self.close_all(proto::CLOSE_POLICY, proto::FILE_DELETED);
        self.end();
        let _ = reply.send(());
    }

    fn release(&mut self) {
        self.mirror.drop_mirror();
        self.env.ledger.remove(self.env.gen);
        self.env.registry.release(&self.key, self.env.gen);
    }

    fn end(&mut self) {
        self.cancel_timers();
        self.release();
        for w in self.attach_waiters.drain(..) {
            let _ = w.send(AttachReply::Gone);
        }
        for (_, w) in self.pending_flush.drain(..) {
            let _ = w.send(());
        }
        for w in self.end_waiters.drain(..) {
            let _ = w.send(());
        }
        // D-217: the pending control command came before whatever is still in `rx`.
        if let Some(cmd) = self.pending_ctrl.take() {
            answer_gone(cmd);
        }
        self.fair.clear();
        self.own_ctrl.clear();
        // Answer what is already queued, so no caller waits on a dead mailbox.
        self.rx.close();
        while let Ok(cmd) = self.rx.try_recv() {
            answer_gone(cmd);
        }
        self.done = true;
    }
}

/// The answer of a document that is gone.
fn answer_gone(cmd: DocCmd) {
    match cmd {
        DocCmd::Attach { reply, .. } => {
            let _ = reply.send(AttachReply::Gone);
        }
        DocCmd::Flush { reply, .. }
        | DocCmd::Discard { reply }
        | DocCmd::Shutdown { reply }
        | DocCmd::Reload { reply }
        | DocCmd::Rewrite { reply, .. } => {
            let _ = reply.send(());
        }
        DocCmd::LiveText { reply } => {
            let _ = reply.send(None);
        }
        // Gone already: its entry is released.
        DocCmd::Evict { reply } => {
            let _ = reply.send(true);
        }
        _ => {}
    }
}

/// The file could not be read (ys:624-634): every socket queued so far is answered `Refused`
/// (the route closes it 1008 "File cannot be opened", with no presence; M3), then the entry is
/// released.
fn refuse_all(env: &DocEnv, key: &str, rx: &mut mpsc::UnboundedReceiver<DocCmd>) {
    // The opener's Attach follows the spawn: wait for it, then take what else is queued.
    let first = rx.blocking_recv();
    for cmd in first.into_iter().chain(std::iter::from_fn(|| rx.try_recv().ok())) {
        match cmd {
            DocCmd::Attach { reply, .. } => {
                let _ = reply.send(AttachReply::Refused);
            }
            other => answer_gone(other),
        }
    }
    env.registry.release(key, env.gen);
    rx.close();
    while let Ok(cmd) = rx.try_recv() {
        answer_gone(cmd);
    }
}

/// D-228 test counter: private diff encodes, by document lineage.
#[cfg(test)]
pub(crate) static DIFF_ENCODES: std::sync::Mutex<std::collections::BTreeMap<String, usize>> =
    std::sync::Mutex::new(std::collections::BTreeMap::new());
