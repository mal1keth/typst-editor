//! The document actor: one OS thread per live document, owning its yrs Doc and everything the
//! server keeps about it. The frame path is in frames.rs, saves in doc/save.rs.
//!
//! - Timers are tokio tasks posting `DocCmd`s back; a fired timer is checked against its deadline,
//!   so a cancelled one that already posted is ignored.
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
use super::journal::{self, Journal};
use super::limits::Limits;
use super::mirror::Mirror;
use super::persist::{self, Eol, HistoryQueue, LockMode, PersistDeps};
use super::pool::ApplyPool;
use super::protocol::{self as proto, CLOSE_GOING_AWAY, CLOSE_TRY_AGAIN};
use super::scan::{KnownDeletes, TEXT_KEY};
use super::doc_key;
use super::sessions::{random_uuid, SavedSeqs};
use super::types::{AttachReply, ConnInit, DocCmd, Out, Permission, WsUser};
use super::validate::Owners;
use super::wire::Wire;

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

/// What an actor needs from the registry (`Collab`).
pub trait DocRegistry: Send + Sync + 'static {
    /// Remove the entry of `key` if it is still generation `gen`.
    fn release(&self, key: &str, gen: u64);
    /// D-202: the recovery-file index, if the registry has one.
    fn recovery(&self) -> Option<Arc<super::recovery::RecoveryIndex>> {
        None
    }
    /// D-204: the History group of this session's restores on this document, if the registry has one.
    fn restore_group(&self, _doc_key: &str, _seq_key: &str) -> Option<String> {
        None
    }
    /// Whether the key's last reset is more than `reset_window` ago; if so, record now.
    fn claim_reset(&self, key: &str) -> bool;
    /// When `key` was last compacted in this process, if it was.
    fn last_compaction(&self, _key: &str) -> Option<Instant> {
        None
    }
    /// Records a compaction of `key` now.
    fn record_compaction(&self, _key: &str) {}
    /// The ledger is over budget: run `MemoryLedger::relief` and reach the actors it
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
    /// `YJS_SAVE_DEBOUNCE_MS`.
    pub save_debounce: Duration,
    /// `YJS_GC_MS`.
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

/// Start the actor thread `doc-<gen>` on the mailbox `rx`; it loads the document and serves the
/// mailbox.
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
    let journal = Journal::new(&env.persist.storage, &env.project_id, &env.file_path);
    let shutdown = env.persist.shutdown.clone();
    let served = std::panic::catch_unwind(AssertUnwindSafe(move || Actor::serve(env, rx)));
    if served.is_err() {
        // Its state may be what panicked (D-512), unless the runtime was going away under it.
        if let Some(mut journal) = journal.ok().filter(|_| !shutdown.is_triggered()) {
            journal.remove();
        }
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
    /// `ConnInit::heard`.
    heard: Arc<std::sync::atomic::AtomicBool>,
    /// D-551: pings sent since the last sign of life.
    unanswered: u32,
    read_only: bool,
    user: Option<WsUser>,
    identity: Arc<str>,
    seq_key: String,
    owner_sid: String,
    /// The file was not on disk when this socket opened.
    missing: bool,
    /// The actor closed it: later frames are dropped.
    closed: bool,
    /// When its recent restores arrived, oldest first.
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
    /// D-502: its last relayed awareness message, for sockets that attach later.
    cursor: Option<Arc<str>>,
    /// D-502: the same tab has connected again; this lost connection shows no cursor any more.
    superseded: bool,
    /// D-217: the key its frames queue under in the fair mailbox (its shed key; "" when fair_mailbox is 0).
    fair_key: Arc<str>,
}

/// Why the document is being unloaded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ending {
    Gc,
    Reset,
    /// A reset past the Soft ceiling, closing with "Document compacted; reconnect".
    Compact,
    Shutdown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Live,
    /// Serving no frames; `final_due`: the final save is still to start.
    Unloading { why: Ending, final_due: bool },
}

/// A flush's caller: its project guard, if it holds it (D-095), and who to answer.
type FlushWaiter = (Option<std::sync::Weak<tokio::sync::OwnedMutexGuard<()>>>, oneshot::Sender<()>);

/// D-551: a connection that let this many pings in a row pass unanswered is lost.
const MAX_UNANSWERED: u32 = 3;

/// Who typed: a user's id, or None for anyone who came through a share link without an account (D-507).
type Editor = Option<String>;

/// The save in flight and the snapshot it writes.
struct InFlight {
    job: u64,
    version: u64,
    text: String,
    /// previousContent when the snapshot was taken, and its epoch.
    old: String,
    epoch: u64,
    seqs: Vec<(String, f64)>,
    first_editor: Option<Editor>,
    /// Whose edits landed while this save ran, in order; they stay recent editors after the write.
    edited_after: Vec<Editor>,
    lock: LockMode,
    /// Dropped to cancel the save's wait for the project guard; None once cancelled.
    cancel: Option<oneshot::Sender<()>>,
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
    journal: Journal,
    client_id: u64,
    doc: Doc,
    text: TextRef,
    lineage: String,
    conns: Vec<Conn>,
    /// Each session's last applied seq, in order of first entry.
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
    recent_editors: Vec<Editor>,
    owners: Owners,
    known: KnownDeletes,
    /// Bumped by every change to main.
    version: u64,
    /// When an update last changed main.
    last_apply: Option<Instant>,
    mirror: Mirror,
    sync_data: Option<(u64, Arc<str>)>,
    /// D-211: the v3 shared full sync: version, the whole state, and `section(state vector)`.
    sync_bin: Option<(u64, bytes::Bytes, bytes::Bytes)>,
    /// Struct count after the last commit, and the estimated bytes.
    structs: u64,
    est_bytes: u64,
    save_due: Timer,
    gc_due: Timer,
    quiet_due: Timer,
    ping_due: Timer,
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

/// A timer posted as a `DocCmd`: its deadline and its task.
type Timer = Option<(Instant, AbortHandle)>;

fn stop_timer(slot: &mut Timer) {
    if let Some((_, task)) = slot.take() {
        task.abort();
    }
}

impl InFlight {
    /// Cancels the save if it takes the project guard itself and still waits for it.
    fn cancel_wait(&mut self) {
        if self.lock == LockMode::Acquire {
            self.cancel = None;
        }
    }
}

impl Actor {
    /// Load the document, then serve the mailbox until the document ends.
    fn serve(env: DocEnv, mut rx: mpsc::UnboundedReceiver<DocCmd>) {
        let key = doc_key(&env.project_id, &env.file_path);
        let storage = &env.persist.storage;
        let raw = storage.read_text(&env.project_id, &env.file_path);
        let journal = Journal::new(storage, &env.project_id, &env.file_path);
        let (raw, mut journal) = match raw.and_then(|raw| Ok((raw, journal?))) {
            Ok(both) => both,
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
        let (mut doc, mut text) = new_doc(client_id);
        let kept = content.as_deref().and_then(|c| journal.replay(&doc, &text, c, env.limits.max_claims_per_session));
        if kept.is_none() {
            (doc, text) = new_doc(client_id);
            if let Some(c) = content.as_deref().filter(|c| !c.is_empty()) {
                text.insert(&mut doc.transact_mut(), 0, c);
            }
        }
        let owner_is_guest =
            env.handle.block_on(persist::owner_is_guest_or_unknown(&env.persist.db, &env.project_id));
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
            journal,
            client_id,
            doc,
            text,
            lineage: random_uuid(),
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
            ping_due: None,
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
        if let Some(kept) = kept {
            a.resume(kept);
            if a.done {
                return;
            }
            a.report_clean();
        } else if !a.disk_behind {
            a.start_journal();
        }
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
            DocCmd::PingTimer => self.on_ping_timer(),
            DocCmd::PersistDone { job, result } => self.persist_done(job, result),
            DocCmd::RecoveryDone { conn_id, text } => self.recovery_done(conn_id, text),
            DocCmd::Flush { held, reply } => self.flush(held, reply),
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

    /// Cancel the GC, then queue the sync before answering.
    fn attach(&mut self, conn: ConnInit, missing: bool, reply: oneshot::Sender<AttachReply>) {
        if self.phase != Phase::Live {
            self.attach_waiters.push(reply);
            return;
        }
        stop_timer(&mut self.gc_due);
        self.conns.push(Conn {
            id: conn.id,
            out: conn.out,
            queued: conn.queued,
            heard: conn.heard,
            unanswered: 0,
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
            cursor: None,
            superseded: false,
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
        self.introduce(i);
        let ms = started.elapsed().as_secs_f64() * 1000.0;
        self.env.budgets.charge_rebuild(Some(&self.conns[i].identity), ms);
        let _ = reply.send(AttachReply::Attached);
    }

    /// The last socket arms the GC. D-121.3: an unedited missing-path document unloads at
    /// once instead (it has nothing to save), releasing its creator's charge.
    fn detach(&mut self, conn_id: u64) {
        let Some(i) = self.idx(conn_id) else { return };
        self.drop_cursor(i);
        self.conns.remove(i);
        self.env.ledger.set_sockets(self.env.gen, self.conns.len());
        if let [last] = self.tabs_here()[..] {
            // Alone, it sends nothing until someone comes, so what is kept would go stale.
            self.conns[last].cursor = None;
            self.tell(last, &proto::peers_msg(false, None).into());
        }
        if !self.conns.is_empty() || self.phase != Phase::Live {
            return;
        }
        if self.unedited_missing() {
            self.begin_unload(Ending::Gc);
        } else if self.gc_due.is_none() {
            self.gc_due = self.arm(Instant::now() + self.env.gc_delay, || DocCmd::GcTimer);
        }
    }

    /// D-502: a new socket is sent the others' cursors. It, and one that was alone until now, learn
    /// that someone else is here. An older socket of the same tab (a lost connection the server has
    /// not noticed yet) loses its cursor.
    fn introduce(&mut self, i: usize) {
        for j in 0..i {
            if self.conns[j].seq_key == self.conns[i].seq_key {
                self.conns[j].superseded = true;
                self.drop_cursor(j);
            } else if let Some(cursor) = &self.conns[j].cursor {
                self.tell(i, cursor);
            }
        }
        let here = self.tabs_here();
        if here.len() > 1 {
            let others: Arc<str> = proto::peers_msg(true, None).into();
            self.tell(i, &others);
            if here.len() == 2 {
                self.tell(here[0], &others);
            }
        }
    }

    /// The sockets of the tabs that are here, each tab once.
    pub(super) fn tabs_here(&self) -> Vec<usize> {
        (0..self.conns.len()).filter(|&i| !self.conns[i].superseded).collect()
    }

    /// D-502: the others stop drawing socket `i`'s cursor, if it had one.
    fn drop_cursor(&mut self, i: usize) {
        if self.conns[i].cursor.take().is_some() {
            let left = proto::peers_msg(true, Some(self.conns[i].id)).into();
            for j in (0..self.conns.len()).filter(|&j| j != i) {
                self.tell(j, &left);
            }
        }
    }

    /// D-502: `send`, to a v3 socket only: a v2 client knows no cursors.
    fn tell(&self, i: usize, msg: &Arc<str>) {
        if self.conns[i].wire == Wire::V3 {
            self.send(i, msg);
        }
    }

    fn idx(&self, conn_id: u64) -> Option<usize> {
        self.conns.iter().position(|c| c.id == conn_id)
    }

    /// Every outbound item goes through the socket layer's `push_*`, which count it in `queued`
    /// (the writer subtracts after each send); every close goes through `close`.
    fn send(&self, i: usize, msg: &Arc<str>) {
        let c = &self.conns[i];
        if !c.closed {
            super::route::push_text(&c.out, &c.queued, msg.clone());
        }
    }

    /// A socket with more than `sync_buffer_bytes` queued is closed 1013 instead of being sent
    /// `item` (and marked closed).
    fn send_checked(&mut self, i: usize, item: Out) {
        let c = &mut self.conns[i];
        if !c.closed {
            c.closed = !super::route::push_checked(&c.out, &c.queued, item, self.env.limits.sync_buffer_bytes);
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

    /// The whole state, or 1013 for a socket that has not read what it was sent.
    fn send_sync(&mut self, i: usize) {
        if self.conns[i].wire == Wire::V3 {
            return self.send_sync_v3(i);
        }
        // D-121.4: only the head is this socket's; `shared` is the document's cache.
        let shared = self.sync_data();
        let c = &self.conns[i];
        let saved = self.lock_saved().get(&self.key, &c.seq_key);
        let recovery = self.recovery_entries(i);
        let head = proto::sync_head(&self.lineage, self.disk_hash.as_deref(), saved, c.missing, c.read_only, !c.read_only, &recovery);
        self.send_checked(i, Out::Sync { head, shared, tail: proto::SYNC_TAIL, fragment: self.env.limits.ws_fragment_bytes });
    }

    /// D-211: the v3 sync. A first sync that can resume is a private diff (`full:false`); anything
    /// else is the shared full sync.
    fn send_sync_v3(&mut self, i: usize) {
        use super::wire::{self, SyncHeader};
        let resume = self.conns[i].resume.take();
        let c = &self.conns[i];
        let saved = self.lock_saved().get(&self.key, &c.seq_key);
        let recovery = self.recovery_entries(i);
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
        let (header, (update, tail), fragment) = match resume.and_then(|r| self.resume_diff(&r)) {
            // The diff is this socket's alone: all of it counts.
            Some(diff) => (header(false), diff, usize::MAX),
            None => (header(true), self.sync_bin(), self.env.limits.ws_fragment_bytes),
        };
        let head = bytes::Bytes::from(wire::sync_head(&header, update.len()));
        self.send_checked(i, Out::SyncBin { head, shared: update, tail, fragment });
    }

    /// The diff for a tab that resumes this lineage from a readable state vector, and its tail
    /// (`section(state vector)`); None when it is over `DIFF_SYNC_MAX_BYTES` (D-226).
    fn resume_diff(&self, resume: &super::wire::Resume) -> Option<(bytes::Bytes, bytes::Bytes)> {
        use super::wire::{section, DIFF_SYNC_MAX_BYTES};
        if resume.lineage != self.lineage {
            return None;
        }
        let remote = StateVector::from_iter(
            super::scan::decode_state_vector(&resume.sv)?
                .into_iter()
                .filter(|(c, _)| *c < (1u64 << 53))
                .map(|(c, k)| (ClientID::new(c), k)),
        );
        let txn = self.doc.transact();
        let local = txn.state_vector();
        // D-228: every missing clock unit is at least one byte of diff, so a gap over the cap
        // cannot fit.
        let missing = local.iter().fold(0u64, |n, (c, k)| n.saturating_add(u64::from(k.saturating_sub(remote.get(c)))));
        if missing > DIFF_SYNC_MAX_BYTES as u64 {
            return None;
        }
        #[cfg(test)]
        {
            *DIFF_ENCODES.lock().unwrap().entry(self.lineage.clone()).or_default() += 1;
        }
        let diff = txn.encode_state_as_update_v1(&remote);
        (diff.len() <= DIFF_SYNC_MAX_BYTES).then(|| (diff.into(), section(&local.encode_v1()).into()))
    }

    /// The v3 shared full sync, cached per version (D-211): update and tail from one transaction.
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

    /// D-202: the document's recovery files; only an account writer is told of them.
    fn recovery_entries(&self, i: usize) -> Vec<u64> {
        match self.env.registry.recovery() {
            Some(r) if self.is_account_writer(i) => r.list(&self.env.project_id, &self.env.file_path),
            _ => Vec::new(),
        }
    }

    /// D-202: not read-only, and signed in by account (never a share link).
    fn is_account_writer(&self, i: usize) -> bool {
        let c = &self.conns[i];
        !c.read_only && c.identity.starts_with("user:")
    }

    /// `bytes_json` of main's state, cached per version.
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

    fn encode_state(&self) -> Vec<u8> {
        self.doc.transact().encode_state_as_update_v1(&StateVector::default())
    }

    /// D-512: the state goes to disk; its text must be the text on disk.
    fn start_journal(&mut self) {
        self.journal.start(&self.lineage, &self.owners, &self.encode_state());
    }

    /// D-512: what the unload leaves of the document's file.
    fn end_journal(&mut self, why: Ending) {
        // Refused by a quota or not writable: the text went to a recovery file, or is given up (D-447).
        let given_up = self.disk_behind || self.save_failures > 0 || self.recovered_version == Some(self.version);
        let saved = self.is_clean() && !self.disk_behind;
        let keep = match why {
            Ending::Reset | Ending::Compact => false,
            _ if !saved => !given_up,
            Ending::Shutdown => true,
            // Nobody is connected: a state nobody wrote in, or a very large one, is not worth keeping.
            Ending::Gc => {
                self.journal.edited()
                    && self.structs <= journal::KEEP_STRUCTS
                    && self.doc.transact().state_vector().len() <= journal::KEEP_CLIENTS
            }
        };
        if !keep {
            self.journal.remove();
        } else if saved {
            self.journal.close();
        }
        // Else the last save did not come about: the file has the changes, for the next open.
    }

    fn current_text(&self) -> String {
        self.text.get_string(&self.doc.transact())
    }

    // ── Mirror and main ────────────────────────────────────────────────

    /// Load the mirror if it is missing; rebuild main from the bytes it was loaded from.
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

    /// The ledger's view of the mirror (for idle drops under memory pressure).
    fn note_mirror(&self) {
        self.env.ledger.set_mirror_used(self.env.gen, self.mirror.last_used());
    }

    /// Memory relief for this document: the ledger is over budget and its plan names it.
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
        let rebuilt = Update::decode_v1(bytes)
            .map_err(|e| e.to_string())
            .and_then(|u| doc.transact_mut().apply_update(u).map_err(|e| e.to_string()));
        if let Err(e) = rebuilt {
            tracing::error!("Yjs: could not rebuild document {:?}: {e}", self.key);
            return;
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
        // Over the memory budget, relief reaches the actors it names. A document with
        // no socket yet is still loading for its opener.
        if !self.conns.is_empty() && self.env.ledger.over_budget() {
            self.env.registry.relieve();
        }
    }

    fn arm_quiet(&mut self) {
        stop_timer(&mut self.quiet_due);
        self.quiet_due = self.arm(Instant::now() + self.env.limits.compact_quiet, || DocCmd::QuietTimer);
    }

    // ── Timers ─────────────────────────────────────────────────────────

    /// A timer posting `cmd` at `at`: the deadline is taken once, by the caller, before the
    /// spawn, so the timer never fires before the `due` check's deadline.
    fn arm(&self, at: Instant, cmd: fn() -> DocCmd) -> Timer {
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
        Some((at, h))
    }

    fn due(slot: &mut Timer) -> bool {
        match slot {
            Some((at, _)) if Instant::now() >= *at => {
                *slot = None;
                true
            }
            _ => false,
        }
    }

    /// The first change arms one timer, which later changes do not restart.
    fn schedule_save(&mut self) {
        self.arm_save_at(Instant::now() + self.env.save_debounce);
    }

    /// Arms the save timer for `at` unless one is armed already.
    fn arm_save_at(&mut self, at: Instant) {
        if self.save_due.is_none() {
            self.save_due = self.arm(at, || DocCmd::SaveTimer);
        }
    }

    fn on_save_timer(&mut self) {
        if !Self::due(&mut self.save_due) || self.phase != Phase::Live {
            return;
        }
        if self.inflight.is_some() {
            self.pending_save = true;
        } else if self.dirty {
            self.start_persist(Vec::new());
        }
    }

    /// The GC delay after the last socket closed.
    fn on_gc_timer(&mut self) {
        if Self::due(&mut self.gc_due) && self.phase == Phase::Live && self.conns.is_empty() {
            self.begin_unload(Ending::Gc);
        }
    }

    /// Past SOFT, compact at a quiet moment (`ceilings::may_compact`); until then the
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

    /// D-551: runs while anybody here has a cursor or a ping to answer.
    pub(super) fn arm_ping(&mut self) {
        if self.ping_due.is_none() {
            self.ping_due = self.arm(Instant::now() + self.env.limits.cursor_ping_every, || DocCmd::PingTimer);
        }
    }

    /// D-551: a socket that let `MAX_UNANSWERED` pings pass has lost its connection: its cursor goes, and it is closed.
    /// So is one whose cursor went meanwhile (its tab is back on a new socket): the unanswered ping would keep it for long.
    fn on_ping_timer(&mut self) {
        if !Self::due(&mut self.ping_due) || self.phase != Phase::Live {
            return;
        }
        for i in 0..self.conns.len() {
            let c = &mut self.conns[i];
            if c.heard.swap(false, std::sync::atomic::Ordering::Relaxed) {
                c.unanswered = 0;
            }
            if c.closed || (c.cursor.is_none() && c.unanswered == 0) {
                continue;
            }
            if c.unanswered < MAX_UNANSWERED {
                c.unanswered += 1;
                let _ = c.out.send(Out::Ping);
            } else {
                self.drop_cursor(i);
                self.close(i, CLOSE_TRY_AGAIN, proto::LOST);
            }
        }
        if self.conns.iter().any(|c| !c.closed && (c.cursor.is_some() || c.unanswered > 0)) {
            self.arm_ping();
        }
    }

    /// Every open session's last applied seq was acknowledged as saved.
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
        for slot in [&mut self.save_due, &mut self.gc_due, &mut self.quiet_due, &mut self.ping_due] {
            stop_timer(slot);
        }
        self.pending_save = false;
    }

    // ── Unload, reset, discard ──────────────────────────────────

    fn begin_unload(&mut self, why: Ending) {
        self.cancel_timers();
        if why == Ending::Shutdown {
            // D-076: a save still waiting for the project guard is cancelled; the final save,
            // whose wait is bounded, replaces it.
            if let Some(f) = self.inflight.as_mut() {
                f.cancel_wait();
            }
        }
        self.phase = Phase::Unloading { why, final_due: true };
        self.next_persist();
    }

    /// The final save is done (even if it failed): close, release, end.
    fn finish(&mut self, why: Ending) {
        self.end_journal(why);
        match why {
            Ending::Gc => {}
            Ending::Reset => self.close_all(CLOSE_TRY_AGAIN, proto::DOC_RESET),
            Ending::Compact => self.close_all(CLOSE_TRY_AGAIN, proto::DOC_COMPACTED),
            Ending::Shutdown => self.close_all(CLOSE_GOING_AWAY, proto::SHUTTING_DOWN),
        }
        self.end();
    }

    /// The file was deleted: no save; every socket 1008 "This file was deleted".
    fn discard(&mut self, reply: oneshot::Sender<()>) {
        self.abandon_save();
        self.cancel_timers();
        self.dirty = false;
        self.journal.remove();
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

/// The file could not be read: every socket queued so far is answered `Refused`
/// (the route closes it 1008 "File cannot be opened", with no presence), then the entry is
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
