//! `/ws/yjs`: live documents over WebSockets.
//!
//! This file holds `Collab`, the registry of live documents, and the calls the HTTP routes make on
//! open documents. Each document is served by an actor (doc.rs) that receives `DocCmd`s; the socket
//! side is route.rs.

pub mod authorize;
pub mod budget;
pub mod ceilings;
pub mod cost;
pub mod doc;
pub mod ipc;
pub mod journal;
pub mod lag;
pub mod limits;
pub mod mirror;
pub mod persist;
pub mod pool;
pub mod presence;
pub mod protocol;
pub mod recovery;
pub mod route;
pub mod scan;
pub mod sessions;
pub mod tombstones;
pub mod transport;
pub mod types;
pub mod validate;
pub mod wire;
pub mod worker;

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};

use axum::Router;
use futures_util::future::join_all;
use tokio::sync::{mpsc, oneshot, OwnedMutexGuard, Semaphore};

use crate::config::Config;
use crate::db::Db;
use crate::locks::ProjectLocks;
use crate::security::paths::resolve_project_path;
use crate::state::{AppState, Shutdown};
use crate::storage::Storage;
use crate::thumbnails::Thumbnails;

use self::budget::Budgets;
use self::ceilings::{LedgerBytes, MemoryLedger};
use self::limits::Limits;
use self::presence::{Presence, PresenceOptions};
use self::protocol::{CANNOT_OPEN, CLOSE_POLICY, CLOSE_TRY_AGAIN, FILE_DELETED, FILE_NOT_FOUND, NOT_A_FILE, NOT_A_TEXT_FILE, SERVER_BUSY};
use self::sessions::SavedSeqs;
use self::types::{AttachReply, ConnInit, DocCmd, Permission};

/// D-204: replacing restores of one session within this window share a History group.
const RESTORE_GROUP_WINDOW: Duration = Duration::from_secs(5 * 60);
/// D-512: how long a start waits for one document to settle.
const SETTLE_TIMEOUT: Duration = Duration::from_secs(5);
/// And for all of them: the image's health check gives a start 60 s.
const SETTLE_TOTAL: Duration = Duration::from_secs(20);
/// D-204: at most this many session groups are remembered (the oldest are dropped).
const RESTORE_GROUPS_MAX: usize = 10_000;
/// 1013: the identity holds its cap of live documents.
pub const TOO_MANY_DOCS: &str = "Too many open documents; close some tabs";
/// D-121.3: an open unloads at most this many idle clean documents to make room; a cap that
/// needs more is refused without unloading any.
pub const DOC_EVICT_BATCH: usize = 16;
/// D-121.3: rounds of unloading per open before it is refused.
const DOC_EVICT_ROUNDS: usize = 3;

/// Everything Collab needs from the process.
pub struct CollabDeps {
    pub config: Arc<Config>,
    pub db: Db,
    pub storage: Storage,
    pub thumbnails: Thumbnails,
    pub locks: ProjectLocks,
    pub shutdown: Shutdown,
    pub pool: Option<pool::ApplyPool>,
}

/// What a new document actor is given: its mailbox, its key and generation, and the Collab
/// whose shared parts (saved seqs, budgets, ledger, resets) it uses.
pub(crate) struct ActorSpawn {
    pub collab: Collab,
    pub key: String,
    pub project_id: String,
    pub file_path: String,
    pub gen: u64,
    pub rx: mpsc::UnboundedReceiver<DocCmd>,
}

/// Starts a document actor (`spawn_doc_actor` in production).
pub(crate) type SpawnActor = Arc<dyn Fn(ActorSpawn) + Send + Sync>;

/// A live document: its mailbox and generation, and the semaphore of its
/// frames in flight (`doc_inflight_bytes`, D-071.1).
struct DocEntry {
    tx: mpsc::UnboundedSender<DocCmd>,
    gen: u64,
    inflight: Arc<Semaphore>,
    /// D-219: the small-frame lane's semaphore (none when the lane is off).
    inflight_small: Option<Arc<Semaphore>>,
    project_id: String,
    file_path: String,
    /// The document's charge in the ledger, until the entry leaves the registry.
    _overhead: LedgerBytes,
    /// D-121.3: the shed key that created it, charged with it until the entry leaves the
    /// registry; and whether it was opened for a path missing on disk.
    creator: String,
    missing: bool,
    /// Attached sockets (their `DocSlot`s), and when one last attached or detached (LRU).
    sockets: usize,
    last_used: Instant,
    /// The actor's last report (`DocRegistry::note_clean`): nothing unsaved.
    clean: bool,
}

/// Which idle clean documents may be unloaded to make room at a cap (D-121.3), and how many
/// must go.
#[derive(Debug, Clone, Copy)]
enum Room {
    /// The key's own (created) documents; only missing-path ones if `missing`.
    Own { missing: bool, need: usize },
    /// Any document (the process cap and headroom).
    Any { need: usize },
}

/// Why `entry_for` refused: the close, and the room that would admit the socket.
struct Refusal {
    close: (u16, &'static str),
    room: Room,
}

/// D-121.3: `key` leaves the registry: its creator's charge goes (the record stays while the
/// creator's sockets are attached).
fn uncharge(keys: &mut HashMap<String, HashMap<String, KeyDoc>>, creator: &str, key: &str) {
    let Some(mine) = keys.get_mut(creator) else { return };
    if let Some(d) = mine.get_mut(key) {
        d.created = false;
        d.missing = false;
        if d.sockets == 0 {
            mine.remove(key);
        }
    }
    if mine.is_empty() {
        keys.remove(creator);
    }
}

/// Shared keys (anonymous links) get the larger document cap.
fn is_shared_identity(identity: &str) -> bool {
    identity.starts_with("links:") || identity.starts_with("read:link:")
}

/// D-116: the most distinct documents `shed` may hold: its class cap, at most a fair share.
fn key_doc_cap(shed: &str, l: &Limits) -> usize {
    let class = if is_shared_identity(shed) { l.max_docs_per_shared_identity } else { l.max_docs_per_identity };
    class.min(l.max_live_docs / l.doc_fair_share_div.max(1))
}

/// One key's hold on one document (D-116): its attached sockets; whether it created the
/// live document (D-121.3: charged until the document unloads), and for a path missing on disk.
#[derive(Default)]
struct KeyDoc {
    sockets: usize,
    created: bool,
    missing: bool,
}

/// A socket's hold on its document for its shed key (D-116), kept by route.rs's `Conn`. On
/// drop the key's record of the document loses this socket, and goes with the key's last one
/// unless the key created the document (D-121.3); the document's socket count drops too.
pub(crate) struct DocSlot {
    inner: Weak<Inner>,
    shed: String,
    key: String,
    gen: u64,
}

impl Drop for DocSlot {
    fn drop(&mut self) {
        let Some(inner) = self.inner.upgrade() else { return };
        let mut registry = lock(&inner.registry);
        if let Some(e) = registry.get_mut(&self.key).filter(|e| e.gen == self.gen) {
            e.sockets = e.sockets.saturating_sub(1);
            e.last_used = Instant::now();
        }
        let mut keys = lock(&inner.key_docs);
        drop(registry);
        let Some(mine) = keys.get_mut(&self.shed) else { return };
        if let Some(d) = mine.get_mut(&self.key) {
            d.sockets = d.sockets.saturating_sub(1);
            if d.sockets == 0 && !d.created {
                mine.remove(&self.key);
            }
        }
        if mine.is_empty() {
            keys.remove(&self.shed);
        }
    }
}

struct Inner {
    deps: CollabDeps,
    limits: Limits,
    budgets: Budgets,
    ledger: MemoryLedger,
    /// D-219: the process's small-frame lane semaphore and its permits (none: lane off).
    inflight_small: Option<(Arc<Semaphore>, u64)>,
    saved_seqs: Arc<Mutex<SavedSeqs>>,
    presence: Presence,
    /// D-202: the recovery files the startup scan found.
    recovery: Arc<recovery::RecoveryIndex>,
    /// D-204: `"{doc key}\n{seq key}"` -> (History group id, last restore time).
    restore_groups: Mutex<HashMap<String, (String, Instant)>>,
    /// D-512: projects with documents still to settle; their locks are held.
    settling: Mutex<HashSet<String>>,
    /// D-206: paths deleted over HTTP; a missing file at one of them is not restored.
    tombstones: Arc<tombstones::Tombstones>,
    registry: Mutex<HashMap<String, DocEntry>>,
    /// Shed key → the documents its attached sockets hold (D-104, D-116) and those it created
    /// (D-121.3); a record leaves with the key's last socket on the document (`DocSlot`), or with
    /// the document (`uncharge`) if the key created it. Locked after the registry.
    key_docs: Mutex<HashMap<String, HashMap<String, KeyDoc>>>,
    /// Doc key → when its document was last reset, at most `reset_keys`.
    resets: Mutex<HashMap<String, Instant>>,
    /// Doc key → when its document was last compacted, at most `reset_keys`.
    compactions: Mutex<HashMap<String, Instant>>,
    next_gen: AtomicU64,
    next_conn: AtomicU64,
    spawn: SpawnActor,
    /// The socket transport's caps and partial-frame budget (D-101, D-104).
    transport: Arc<transport::Shared>,
}

/// The live documents of this process.
#[derive(Clone)]
pub struct Collab {
    inner: Arc<Inner>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// What a socket gets from `Collab::open`: the document's mailbox, its in-flight semaphore
/// with that semaphore's number of permits (D-071.1), and the socket's slot in its key's
/// documents (D-116), to keep while attached.
pub(crate) struct DocHandle {
    pub tx: mpsc::UnboundedSender<DocCmd>,
    pub inflight: Arc<Semaphore>,
    pub inflight_cap: u64,
    /// D-219: the small-frame lane's document semaphore and its permits (none: lane off).
    pub inflight_small: Option<Arc<Semaphore>>,
    pub inflight_small_cap: u64,
    pub slot: DocSlot,
}

/// D-073: the one path of a file: the `/`-separated segments of `p` without empty and `.`
/// ones. `..` segments are kept, so the path-safety checks still refuse them:
/// "./main.typ", "main.typ/" and "main.typ" are one document.
pub(crate) fn canonical_path(p: &str) -> String {
    p.split('/').filter(|seg| !seg.is_empty() && *seg != ".").collect::<Vec<_>>().join("/")
}

/// The registry key of a document.
pub(crate) fn doc_key(project_id: &str, file_path: &str) -> String {
    format!("{project_id}:{file_path}")
}

/// `None` is the whole project.
fn at_or_under(file_path: &str, path: Option<&str>) -> bool {
    match path {
        None => true,
        Some(p) => file_path == p || file_path.strip_prefix(p).is_some_and(|rest| rest.starts_with('/')),
    }
}

/// Drops the oldest entries (by `time`) past `max`.
fn keep_newest<V>(map: &mut HashMap<String, V>, max: usize, time: impl Fn(&V) -> Instant) {
    while map.len() > max {
        let Some(oldest) = map.iter().min_by_key(|(_, v)| time(v)).map(|(k, _)| k.clone()) else { break };
        map.remove(&oldest);
    }
}

/// Sends one command to an actor: its answer to come, or None if its mailbox is closed.
fn ask<T>(tx: &mpsc::UnboundedSender<DocCmd>, make: impl FnOnce(oneshot::Sender<T>) -> DocCmd) -> Option<oneshot::Receiver<T>> {
    let (reply, answer) = oneshot::channel();
    tx.send(make(reply)).ok().map(|_| answer)
}

/// The registry as a document actor sees it (doc.rs `DocRegistry`). Weak, so actors never keep
/// a dropped Collab alive.
struct ActorRegistry(Weak<Inner>);

impl doc::DocRegistry for ActorRegistry {
    fn recovery(&self) -> Option<Arc<recovery::RecoveryIndex>> {
        Some(self.0.upgrade()?.recovery.clone())
    }

    fn restore_group(&self, doc_key: &str, seq_key: &str) -> Option<String> {
        Some(Collab { inner: self.0.upgrade()? }.restore_group(doc_key, seq_key))
    }

    fn release(&self, key: &str, gen: u64) {
        if let Some(inner) = self.0.upgrade() {
            Collab { inner }.remove_entry(key, gen);
        }
    }

    fn note_clean(&self, key: &str, gen: u64, clean: bool) {
        let Some(inner) = self.0.upgrade() else { return };
        let mut registry = lock(&inner.registry);
        if let Some(e) = registry.get_mut(key).filter(|e| e.gen == gen) {
            e.clean = clean;
        }
    }

    fn claim_reset(&self, key: &str) -> bool {
        let Some(inner) = self.0.upgrade() else { return false };
        let mut resets = lock(&inner.resets);
        if resets.get(key).is_some_and(|t| t.elapsed() <= inner.limits.reset_window) {
            return false;
        }
        resets.insert(key.to_owned(), Instant::now());
        keep_newest(&mut resets, inner.limits.reset_keys.max(1), |t| *t);
        true
    }

    fn last_compaction(&self, key: &str) -> Option<Instant> {
        let inner = self.0.upgrade()?;
        let at = lock(&inner.compactions).get(key).copied();
        at
    }

    fn record_compaction(&self, key: &str) {
        let Some(inner) = self.0.upgrade() else { return };
        let mut compactions = lock(&inner.compactions);
        compactions.insert(key.to_owned(), Instant::now());
        keep_newest(&mut compactions, inner.limits.reset_keys.max(1), |t| *t);
    }

    /// `Unload` and `DropMirror` both post a `QuietTimer` (never a `Shutdown`), and the actor decides
    /// (`relieve_self`): it unloads only when it has no socket (a Gc ending: saved, released, no
    /// close), else it drops its idle mirror. `RefuseGrowth` is the frame path's `refuses_growth`.
    fn relieve(&self) {
        use self::ceilings::Relief;
        let Some(inner) = self.0.upgrade() else { return };
        if !inner.ledger.over_budget() {
            return;
        }
        let plan = inner.ledger.relief(Instant::now(), inner.limits.idle_drop_pressure);
        let registry = lock(&inner.registry);
        for step in plan {
            let (Relief::Unload(gen) | Relief::DropMirror(gen)) = step else { continue };
            if let Some(e) = registry.values().find(|e| e.gen == gen) {
                let _ = e.tx.send(DocCmd::QuietTimer);
            }
        }
    }
}

/// Starts doc.rs's actor for `spawn`. If its thread cannot start, the mailbox is
/// dropped, so the Attach fails and `open` retries once, then refuses the socket.
fn spawn_doc_actor(spawn: ActorSpawn) {
    let ActorSpawn { collab, key, project_id, file_path, gen, rx } = spawn;
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        tracing::error!("Yjs: no runtime to serve {key:?}");
        return;
    };
    let d = &collab.inner.deps;
    let deps = doc::DocDeps {
        limits: collab.inner.limits.clone(),
        save_debounce: d.config.yjs_save_debounce,
        gc_delay: d.config.yjs_gc,
        persist: persist::PersistDeps {
            db: d.db.clone(),
            storage: d.storage.clone(),
            locks: d.locks.clone(),
            thumbnails: d.thumbnails.clone(),
            shutdown: d.shutdown.clone(),
        },
        budgets: collab.inner.budgets.clone(),
        saved_seqs: collab.inner.saved_seqs.clone(),
        ledger: collab.inner.ledger.clone(),
        pool: d.pool.clone(),
        handle,
    };
    let registry = Arc::new(ActorRegistry(Arc::downgrade(&collab.inner)));
    if let Err(e) = doc::start(key.clone(), project_id, file_path, gen, rx, deps, registry) {
        tracing::error!("Yjs: cannot start the actor of {key:?}: {e}");
        collab.remove_entry(&key, gen);
    }
}

impl Collab {
    pub fn new(deps: CollabDeps) -> Collab {
        Collab::with_spawner(deps, Arc::new(spawn_doc_actor))
    }

    /// A Collab whose documents are served by actors that `spawn` starts.
    pub(crate) fn with_spawner(deps: CollabDeps, spawn: SpawnActor) -> Collab {
        let limits = Limits::from_config(&deps.config);
        let budgets = Budgets::new(&limits);
        let transport = Arc::new(transport::Shared::with_limits(&limits));
        let (process_main, inflight_small) = {
            let total = limits.process_inflight_bytes.min(Semaphore::MAX_PERMITS as u64);
            let div = limits.small_lane_div.max(1);
            let small = total / div;
            let doc_small = limits.doc_inflight_bytes.min(Semaphore::MAX_PERMITS as u64) / div;
            if limits.small_frame_bytes > 0 && limits.small_lane_div > 0 && small > 0 && doc_small > 0 {
                (total - small, Some((Arc::new(Semaphore::new(small as usize)), small)))
            } else {
                (limits.process_inflight_bytes, None)
            }
        };
        let inner = Inner {
            budgets: budgets.clone(),
            ledger: MemoryLedger::with_inflight(limits.memory_budget_bytes, process_main),
            inflight_small,
            saved_seqs: Arc::new(Mutex::new(SavedSeqs::new(limits.saved_seq_docs))),
            presence: Presence::with_options(PresenceOptions {
                limit: limits.sync_buffer_bytes,
                coalesce_above: limits.presence_coalesce_above,
                flush_every: limits.presence_flush_every,
                budgets: Some(budgets.clone()),
            }),
            recovery: Arc::new(recovery::RecoveryIndex::default()),
            tombstones: Arc::new(tombstones::Tombstones::in_memory()),
            settling: Mutex::default(),
            restore_groups: Mutex::new(HashMap::new()),
            registry: Mutex::new(HashMap::new()),
            key_docs: Mutex::new(HashMap::new()),
            resets: Mutex::new(HashMap::new()),
            compactions: Mutex::new(HashMap::new()),
            next_gen: AtomicU64::new(0),
            next_conn: AtomicU64::new(0),
            limits,
            deps,
            spawn,
            transport,
        };
        Collab { inner: Arc::new(inner) }
    }

    /// D-204: the History group of this session's replacing restores on this document: one id
    /// while each restore follows the previous within `RESTORE_GROUP_WINDOW`.
    pub fn restore_group(&self, doc_key: &str, seq_key: &str) -> String {
        self.restore_group_at(doc_key, seq_key, Instant::now())
    }

    fn restore_group_at(&self, doc_key: &str, seq_key: &str, now: Instant) -> String {
        let mut m = lock(&self.inner.restore_groups);
        m.retain(|_, (_, t)| now.saturating_duration_since(*t) < RESTORE_GROUP_WINDOW);
        let key = format!("{doc_key}\n{seq_key}");
        if let Some((id, t)) = m.get_mut(&key) {
            *t = now;
            return id.clone();
        }
        let id = nanoid::nanoid!();
        m.insert(key, (id.clone(), now));
        keep_newest(&mut m, RESTORE_GROUPS_MAX, |(_, t)| *t);
        id
    }

    /// D-202: hand the startup scan's recovery files to the index.
    pub fn load_recovery(&self, entries: Vec<recovery::RecoveryEntry>) {
        self.inner.recovery.load(entries);
    }

    /// D-206: hand the start-up tombstones (`Tombstones::load`) to the Collab.
    pub fn load_tombstones(&self, t: tombstones::Tombstones) {
        self.inner.tombstones.adopt(t);
    }

    pub(crate) fn deps(&self) -> &CollabDeps {
        &self.inner.deps
    }

    pub(crate) fn limits(&self) -> &Limits {
        &self.inner.limits
    }

    pub(crate) fn budgets(&self) -> &Budgets {
        &self.inner.budgets
    }

    pub(crate) fn presence(&self) -> &Presence {
        &self.inner.presence
    }

    /// D-219: the process's small-frame semaphore and its permits; none when the lane is off.
    pub(crate) fn inflight_small(&self) -> Option<(Arc<Semaphore>, u64)> {
        self.inner.inflight_small.clone()
    }

    /// The process's memory ledger (it owns the process's in-flight semaphore, D-071.2).
    pub(crate) fn ledger(&self) -> &MemoryLedger {
        &self.inner.ledger
    }

    /// A new socket id, unique in this process.
    pub(crate) fn next_conn_id(&self) -> u64 {
        self.inner.next_conn.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// Removes `key`'s entry if it is still generation `gen` (a reset document may already
    /// have a successor). True if it was removed.
    pub(crate) fn remove_entry(&self, key: &str, gen: u64) -> bool {
        let mut registry = lock(&self.inner.registry);
        if registry.get(key).is_some_and(|e| e.gen == gen) {
            if let Some(e) = registry.remove(key) {
                uncharge(&mut lock(&self.inner.key_docs), &e.creator, key);
            }
            return true;
        }
        false
    }

    /// Whether the file is missing, or the close for the socket. Runs
    /// before the registry is touched; only `NotFound` counts as missing (D-034).
    async fn open_refusal(&self, project_id: &str, file_path: &str) -> Result<bool, (u16, &'static str)> {
        // D-309: no document is ever made for a binary file.
        if crate::routes::project_read::is_binary_path(file_path) {
            return Err((CLOSE_POLICY, NOT_A_TEXT_FILE));
        }
        let deps = &self.inner.deps;
        let full = match resolve_project_path(deps.storage.projects_dir(), project_id, Some(file_path)) {
            Ok(full) => full,
            Err(_) => {
                tracing::error!("Yjs: cannot open {file_path:?} in project {project_id} (invalid path); refusing the socket");
                return Err((CLOSE_POLICY, CANNOT_OPEN));
            }
        };
        match tokio::fs::metadata(&full).await {
            Ok(m) if m.is_file() => Ok(false),
            Ok(_) => Err((CLOSE_POLICY, NOT_A_FILE)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if persist::owner_is_guest_or_unknown(&deps.db, project_id).await {
                    Err((CLOSE_POLICY, FILE_NOT_FOUND))
                } else {
                    Ok(true)
                }
            }
            Err(e) => {
                tracing::error!("Yjs: cannot open {file_path:?} in project {project_id} ({:?}); refusing the socket", e.kind());
                Err((CLOSE_POLICY, CANNOT_OPEN))
            }
        }
    }

    /// The live entry for `key`, or a new actor (generation + 1). An entry whose mailbox is
    /// closed, or of generation `skip` (it answered `Gone`), is replaced. Caps count under
    /// `conn`'s shed key (D-116): joining a live document meets only the key's cap; a new one
    /// also meets the key's missing-path cap, the process cap and the headroom rule. A key is
    /// charged with the documents it created until they unload (D-121.3). The key's record is
    /// updated under the registry lock and held by the returned handle's slot.
    fn entry_for(
        &self,
        key: &str,
        project_id: &str,
        file_path: &str,
        skip: Option<u64>,
        conn: &ConnInit,
        missing: bool,
    ) -> Result<(DocHandle, u64), Refusal> {
        let total = self.inner.limits.doc_inflight_bytes.min(Semaphore::MAX_PERMITS as u64);
        // D-219: with the lane on, the document's small share is its cap / small_lane_div.
        let small_cap = if self.inner.inflight_small.is_some() { total / self.inner.limits.small_lane_div.max(1) } else { 0 };
        let cap = total - small_cap;
        let shed = budget::shed_key(&conn.identity);
        let handle = |tx: &mpsc::UnboundedSender<DocCmd>, inflight: &Arc<Semaphore>, small: &Option<Arc<Semaphore>>, gen: u64| DocHandle {
            tx: tx.clone(),
            inflight: inflight.clone(),
            inflight_cap: cap,
            inflight_small: small.clone(),
            inflight_small_cap: small_cap,
            slot: DocSlot { inner: Arc::downgrade(&self.inner), shed: shed.clone(), key: key.to_owned(), gen },
        };
        let key_cap = key_doc_cap(&shed, &self.inner.limits);
        let too_many = |need: usize| Refusal { close: (CLOSE_TRY_AGAIN, TOO_MANY_DOCS), room: Room::Own { missing: false, need } };
        let (doc, rx, gen) = {
            let mut registry = lock(&self.inner.registry);
            let mut keys = lock(&self.inner.key_docs);
            let mine = keys.get(&shed);
            let holds = mine.is_some_and(|m| m.contains_key(key));
            let others = mine.map_or(0, |m| m.keys().filter(|k| *k != key).count());
            if let Some(e) = registry.get_mut(key) {
                if !e.tx.is_closed() && Some(e.gen) != skip {
                    if !holds && others >= key_cap {
                        return Err(too_many(others + 1 - key_cap));
                    }
                    e.sockets += 1;
                    e.last_used = Instant::now();
                    let doc = (handle(&e.tx, &e.inflight, &e.inflight_small, e.gen), e.gen);
                    keys.entry(shed.clone()).or_default().entry(key.to_owned()).or_default().sockets += 1;
                    return Ok(doc);
                }
            }
            // A new document (this key's old one, if any, is replaced).
            let missing_held = mine.map_or(0, |m| m.iter().filter(|(k, d)| d.missing && *k != key).count());
            let others_total = registry.iter().filter(|(k, e)| k.as_str() != key && !e.tx.is_closed()).count();
            let reader = conn.permission == Permission::Read;
            let l = &self.inner.limits;
            let missing_cap = if reader { l.reader_missing_docs } else { l.writer_missing_docs };
            let max_live = l.max_live_docs;
            let headroom = (max_live * l.doc_headroom_pct).div_ceil(100);
            if missing && missing_held >= missing_cap {
                let close = if reader { (CLOSE_POLICY, FILE_NOT_FOUND) } else { (CLOSE_TRY_AGAIN, TOO_MANY_DOCS) };
                return Err(Refusal { close, room: Room::Own { missing: true, need: missing_held + 1 - missing_cap } });
            }
            if others >= key_cap {
                return Err(too_many(others + 1 - key_cap));
            }
            if others_total >= max_live {
                return Err(Refusal { close: (CLOSE_TRY_AGAIN, SERVER_BUSY), room: Room::Any { need: others_total + 1 - max_live } });
            }
            if others_total >= headroom && others >= l.doc_light_user_docs {
                // Headroom: near the process cap only light keys open new documents.
                return Err(Refusal { close: (CLOSE_TRY_AGAIN, SERVER_BUSY), room: Room::Any { need: others_total + 1 - headroom } });
            }
            if let Some(old) = registry.remove(key) {
                uncharge(&mut keys, &old.creator, key);
            }
            let d = keys.entry(shed.clone()).or_default().entry(key.to_owned()).or_default();
            d.sockets += 1;
            d.created = true;
            d.missing = missing;
            let gen = self.inner.next_gen.fetch_add(1, Ordering::Relaxed) + 1;
            let (tx, rx) = mpsc::unbounded_channel();
            let inflight = Arc::new(Semaphore::new(cap as usize));
            let inflight_small = (small_cap > 0).then(|| Arc::new(Semaphore::new(small_cap as usize)));
            let doc = handle(&tx, &inflight, &inflight_small, gen);
            let entry = DocEntry {
                tx,
                gen,
                inflight,
                inflight_small,
                project_id: project_id.to_owned(),
                file_path: file_path.to_owned(),
                _overhead: self.inner.ledger.note_doc_overhead(l.doc_overhead_bytes),
                creator: shed.clone(),
                missing,
                sockets: 1,
                last_used: Instant::now(),
                clean: true,
            };
            registry.insert(key.to_owned(), entry);
            (doc, rx, gen)
        };
        // Outside the registry lock: the actor may call back into Collab.
        (self.inner.spawn)(ActorSpawn {
            collab: self.clone(),
            key: key.to_owned(),
            project_id: project_id.to_owned(),
            file_path: file_path.to_owned(),
            gen,
            rx,
        });
        Ok((doc, gen))
    }

    /// D-121.3: makes `room` by unloading idle clean documents (no attached socket, nothing
    /// unsaved), least recently used first, other than `key` and those already `tried`. False,
    /// unloading none, if too few are idle and clean (or more than `DOC_EVICT_BATCH` must go).
    /// The actor re-checks (it unloads only with no socket and nothing unsaved; saves nothing).
    async fn make_room(&self, room: Room, shed: &str, key: &str, tried: &mut Vec<u64>) -> bool {
        let need = match room {
            Room::Own { need, .. } | Room::Any { need } => need,
        };
        if need == 0 || need > DOC_EVICT_BATCH {
            return false;
        }
        let victims: Vec<(u64, mpsc::UnboundedSender<DocCmd>)> = {
            let registry = lock(&self.inner.registry);
            let mut idle: Vec<(Instant, u64, &mpsc::UnboundedSender<DocCmd>)> = registry
                .iter()
                .filter(|(k, e)| {
                    k.as_str() != key
                        && e.sockets == 0
                        && e.clean
                        && !e.tx.is_closed()
                        && !tried.contains(&e.gen)
                        && match room {
                            Room::Own { missing, .. } => e.creator == shed && (!missing || e.missing),
                            Room::Any { .. } => true,
                        }
                })
                .map(|(_, e)| (e.last_used, e.gen, &e.tx))
                .collect();
            if idle.len() < need {
                return false;
            }
            idle.sort_by_key(|(t, gen, _)| (*t, *gen));
            idle.into_iter().take(need).map(|(_, gen, tx)| (gen, tx.clone())).collect()
        };
        let answers: Vec<_> = victims
            .into_iter()
            .filter_map(|(gen, tx)| {
                tried.push(gen);
                ask(&tx, |reply| DocCmd::Evict { reply })
            })
            .collect();
        join_all(answers).await;
        true
    }

    /// Attaches a socket to the live document or a new actor; a `Gone` answer (the actor is
    /// unloading) spawns a new one, once. On success the actor has queued the socket's sync; the
    /// returned mailbox takes its frames and its Detach. A `Refused` answer (the file could not be
    /// read) is 1008 CANNOT_OPEN, with no retry. The path is made canonical first (D-073).
    pub(crate) async fn open(&self, project_id: &str, file_path: &str, conn: ConnInit) -> Result<DocHandle, (u16, &'static str)> {
        let file_path = canonical_path(file_path);
        let file_path = file_path.as_str();
        let missing = self.open_refusal(project_id, file_path).await?;
        // D-206: a file deleted over HTTP is not brought back by a tab that was offline at the delete.
        if missing && self.inner.tombstones.covers(project_id, file_path) {
            return Err((CLOSE_POLICY, FILE_DELETED));
        }
        let key = doc_key(project_id, file_path);
        let shed = budget::shed_key(&conn.identity);
        let mut gone = None;
        let (mut rounds, mut tried) = (0, Vec::new());
        let mut attempts = 0;
        while attempts < 2 {
            let (doc, gen) = match self.entry_for(&key, project_id, file_path, gone, &conn, missing) {
                Ok(d) => d,
                Err(r) => {
                    // D-121.3: at a cap, unload idle clean documents before refusing.
                    rounds += 1;
                    if rounds > DOC_EVICT_ROUNDS || !self.make_room(r.room, &shed, &key, &mut tried).await {
                        return Err(r.close);
                    }
                    continue;
                }
            };
            attempts += 1;
            if let Some(answer) = ask(&doc.tx, |reply| DocCmd::Attach { conn: conn.clone(), missing, reply }) {
                match answer.await {
                    Ok(AttachReply::Attached) => return Ok(doc),
                    Ok(AttachReply::Refused) => return Err((CLOSE_POLICY, CANNOT_OPEN)),
                    Ok(AttachReply::Gone) | Err(_) => {}
                }
            }
            self.remove_entry(&key, gen);
            gone = Some(gen);
        }
        tracing::error!("Yjs: no document for {file_path:?} in project {project_id} after a retry; refusing the socket");
        Err((CLOSE_TRY_AGAIN, SERVER_BUSY))
    }

    /// The mailboxes of the project's documents of `path` (a file, or everything under `path + "/"`;
    /// the whole project when `None`), made canonical first (D-073). They are removed from the
    /// registry when `remove`.
    fn matching(&self, project_id: &str, path: Option<&str>, remove: bool) -> Vec<mpsc::UnboundedSender<DocCmd>> {
        let path = path.map(canonical_path);
        let mut registry = lock(&self.inner.registry);
        let keys: Vec<String> = registry
            .iter()
            .filter(|(_, e)| e.project_id == project_id && at_or_under(&e.file_path, path.as_deref()))
            .map(|(k, _)| k.clone())
            .collect();
        if !remove {
            return keys.iter().filter_map(|k| registry.get(k).map(|e| e.tx.clone())).collect();
        }
        let mut charged = lock(&self.inner.key_docs);
        keys.iter()
            .filter_map(|k| {
                let e = registry.remove(k)?;
                uncharge(&mut charged, &e.creator, k);
                Some(e.tx)
            })
            .collect()
    }

    /// Sends one command per mailbox and waits for every answer; a stopped actor counts as done.
    async fn ask_all(txs: Vec<mpsc::UnboundedSender<DocCmd>>, make: impl Fn(oneshot::Sender<()>) -> DocCmd) {
        let answers: Vec<_> = txs.into_iter().filter_map(|tx| ask(&tx, &make)).collect();
        join_all(answers).await;
    }

    /// Shutdown (D-025): every document saves if dirty, closes its sockets 1001 and
    /// unloads; the apply workers are stopped concurrently, so a save never waits for them
    /// and a proof in flight answers Busy. Documents unanswered after 1.5 s are logged.
    pub async fn flush_all(&self) {
        self.flush_all_report(Duration::from_millis(1500)).await;
    }

    /// `flush_all`, returning (and logging at ERROR) the keys of the documents that had not
    /// answered after `log_after`; it then keeps waiting for them.
    pub(crate) async fn flush_all_report(&self, log_after: Duration) -> Vec<String> {
        let targets: Vec<(String, mpsc::UnboundedSender<DocCmd>)> =
            lock(&self.inner.registry).iter().map(|(k, e)| (k.clone(), e.tx.clone())).collect();
        let pending: Arc<Mutex<BTreeSet<String>>> = Arc::default();
        let answers: Vec<_> = targets
            .into_iter()
            .filter_map(|(key, tx)| {
                let answer = ask(&tx, |reply| DocCmd::Shutdown { reply })?;
                lock(&pending).insert(key.clone());
                let pending = pending.clone();
                Some(async move {
                    let _ = answer.await;
                    lock(&pending).remove(&key);
                })
            })
            .collect();
        let pool = self.inner.deps.pool.clone();
        let mut work = Box::pin(async move {
            let stop = async {
                if let Some(pool) = &pool {
                    pool.shutdown().await;
                }
            };
            tokio::join!(join_all(answers), stop);
        });
        let unanswered = tokio::select! {
            _ = &mut work => return Vec::new(),
            _ = tokio::time::sleep(log_after) => lock(&pending).iter().cloned().collect::<Vec<_>>(),
        };
        tracing::error!(
            "Yjs shutdown: {} document(s) had not saved after {} ms, still waiting: {unanswered:?}",
            unanswered.len(),
            log_after.as_millis()
        );
        work.await;
        unanswered
    }

    /// Closes the sockets of `project_id` whose permission the share link `link_id` raised
    /// (1013 "Access changed; reconnect", D-079); returns how many.
    pub fn revoke_link(&self, project_id: &str, link_id: &str) -> usize {
        self.inner.presence.revoke_link(project_id, link_id)
    }

    /// Closes the sockets of `user_id` on `project_id` and refuses its earlier-authorized joins (D-405).
    pub fn revoke_user(&self, project_id: &str, user_id: &str) -> usize {
        self.inner.presence.revoke_user(project_id, user_id)
    }

    /// Closes every socket authorized by the sign-in `token_id`, in every project (D-405).
    pub fn revoke_session(&self, token_id: &str) -> usize {
        self.inner.presence.revoke_session(token_id)
    }

    /// Closes the sockets whose sign-in expired at or before `now_secs` (D-405).
    pub fn revoke_expired_sessions(&self, now_secs: i64) -> usize {
        self.inner.presence.revoke_expired_sessions(now_secs)
    }

    /// The distinct `(project_id, link_id)` of the open sockets raised by a share link (D-405).
    pub fn open_links(&self) -> Vec<(String, String)> {
        self.inner.presence.open_links()
    }

    /// Save the project's dirty documents; the caller holds no project guard.
    pub async fn flush_project(&self, project_id: &str) {
        let txs = self.matching(project_id, None, false);
        Collab::ask_all(txs, |reply| DocCmd::Flush { held: None, reply }).await;
    }

    /// Save the dirty documents of `path` (as in `matching`) under the caller's project guard.
    /// D-095: the documents get the guard itself (weakly): a save writes under it only while
    /// it is held, so a caller dropped mid-flush never leaves a write without the guard.
    pub async fn flush_locked(&self, guard: &Arc<OwnedMutexGuard<()>>, project_id: &str, path: Option<&str>) {
        if path.is_none() {
            self.inner.recovery.remove_project(project_id);
        }
        let txs = self.matching(project_id, path, false);
        let held = Arc::downgrade(guard);
        Collab::ask_all(txs, |reply| DocCmd::Flush { held: Some(held.clone()), reply }).await;
    }

    /// D-300: the open documents of `path` (as in `matching`) take the disk's text now. The caller
    /// holds the project guard, flushed the same path with `flush_locked` before writing, and has
    /// finished writing.
    pub async fn reload_locked(&self, guard: &Arc<OwnedMutexGuard<()>>, project_id: &str, path: Option<&str>) {
        // Only proves the caller holds the guard.
        let _ = guard;
        let txs = self.matching(project_id, path, false);
        Collab::ask_all(txs, |reply| DocCmd::Reload { reply }).await;
    }

    /// D-319: every open document of `path` (as in `matching`) writes its live text to the disk now,
    /// under the caller's guard, and the call waits for those saves. A document opened on a missing
    /// path and never edited writes nothing. For a caller whose disk change failed half-way.
    pub async fn rewrite_locked(&self, guard: &Arc<OwnedMutexGuard<()>>, project_id: &str, path: Option<&str>) {
        let txs = self.matching(project_id, path, false);
        let held = Arc::downgrade(guard);
        Collab::ask_all(txs, |reply| DocCmd::Rewrite { held: held.clone(), reply }).await;
    }

    /// The document's text if it is open and dirty, else `None` (read the disk).
    /// The path is made canonical first (D-073).
    pub async fn live_text(&self, project_id: &str, file_path: &str) -> Option<String> {
        let key = doc_key(project_id, &canonical_path(file_path));
        let tx = lock(&self.inner.registry).get(&key).map(|e| e.tx.clone())?;
        ask(&tx, |reply| DocCmd::LiveText { reply })?.await.ok().flatten()
    }

    /// Drop the documents of `path` (as in `matching`) without saving; their sockets get 1008
    /// "This file was deleted". They leave the registry first, so a socket opened meanwhile gets a
    /// new document.
    pub async fn discard(&self, project_id: &str, path: Option<&str>) {
        // The tombstone needs the canonical path too, not only `matching`.
        let path = path.map(canonical_path);
        match path.as_deref() {
            Some(p) => self.inner.tombstones.record(project_id, p),
            None => self.inner.tombstones.remove_project(project_id),
        }
        let txs = self.matching(project_id, path.as_deref(), true);
        Collab::ask_all(txs, |reply| DocCmd::Discard { reply }).await;
        let (storage, project) = (self.inner.deps.storage.clone(), project_id.to_owned());
        let _ = tokio::task::spawn_blocking(move || journal::delete(&storage, &project, path.as_deref())).await;
    }

    /// D-512: the file or folder `from` was renamed to `to` on disk; call before `discard(from)`.
    pub async fn moved(&self, project_id: &str, from: &str, to: &str) {
        let storage = self.inner.deps.storage.clone();
        let (project, from, to) = (project_id.to_owned(), canonical_path(from), canonical_path(to));
        let _ = tokio::task::spawn_blocking(move || journal::rename(&storage, &project, &from, &to)).await;
    }

    /// D-512: at a start, before requests are served: the documents a killed server left open are opened,
    /// saved and unloaded, one at a time. Returns after `SETTLE_TOTAL` at the latest; the rest goes on
    /// in the background, and requests for its projects wait (`settled`).
    pub async fn settle(&self) {
        let storage = self.inner.deps.storage.clone();
        let found = tokio::task::spawn_blocking(move || journal::sweep(&storage)).await.unwrap_or_default();
        let mut projects = Vec::new();
        for (project, files) in found {
            let guard = Arc::new(self.inner.deps.locks.lock(&project).await);
            lock(&self.inner.settling).insert(project.clone());
            projects.push((project, files, guard));
        }
        let this = self.clone();
        let work = tokio::spawn(async move {
            for (project, files, guard) in projects {
                for path in files {
                    this.settle_file(&project, &path, &guard).await;
                }
                lock(&this.inner.settling).remove(&project);
            }
        });
        if tokio::time::timeout(SETTLE_TOTAL, work).await.is_err() {
            tracing::warn!("Yjs: serving before every document of the last run is settled; their projects wait");
        }
    }

    /// Waits while the project's documents are being settled after a start.
    pub async fn settled(&self, project_id: &str) {
        if lock(&self.inner.settling).contains(project_id) {
            drop(self.inner.deps.locks.lock(project_id).await);
        }
    }

    async fn settle_file(&self, project: &str, path: &str, guard: &Arc<OwnedMutexGuard<()>>) {
        let deps = &self.inner.deps;
        if deps.shutdown.is_triggered() {
            return;
        }
        let (storage, p, f) = (deps.storage.clone(), project.to_owned(), path.to_owned());
        let marked = tokio::task::spawn_blocking(move || journal::mark_tried(&storage, &p, &f)).await;
        if !matches!(marked, Ok(Ok(()))) {
            tracing::warn!("Yjs: cannot settle {path:?} in project {project}: {marked:?}");
            return;
        }
        // A task of its own: past the timeout it still ends what it began, without the lock.
        let work = tokio::spawn(self.clone().settle_one(project.to_owned(), path.to_owned(), Arc::downgrade(guard)));
        let done = tokio::select! {
            done = tokio::time::timeout(SETTLE_TIMEOUT, work) => done,
            _ = deps.shutdown.wait() => return journal::unmark_tried(&deps.storage, project, path),
        };
        match done {
            Ok(Ok(true)) => tracing::info!("Yjs: settled {path:?} in project {project} after the restart"),
            Ok(_) => {
                tracing::error!("Yjs: could not settle {path:?} in project {project} after the restart");
                journal::unmark_tried(&deps.storage, project, path); // the server lives
            }
            Err(_) => tracing::error!("Yjs: settling {path:?} in project {project} takes over {SETTLE_TIMEOUT:?}; going on"),
        }
    }

    /// Opens the document, saves it and unloads it as a normal stop does; false if it cannot be opened
    /// or saved, and then unloads by itself, as any other.
    async fn settle_one(self, project_id: String, path: String, guard: Weak<OwnedMutexGuard<()>>) -> bool {
        let conn = ConnInit {
            id: self.next_conn_id(),
            out: mpsc::unbounded_channel().0,
            queued: Arc::default(),
            heard: Arc::default(),
            permission: Permission::Read,
            user: None,
            identity: "read:user:server".to_owned(),
            seq_key: String::new(),
            owner_sid: String::new(),
            revoke: Default::default(),
            wire: wire::Wire::V3,
            resume: None,
        };
        let conn_id = conn.id;
        let Ok(doc) = self.open(&project_id, &path, conn).await else { return false };
        let _ = doc.tx.send(DocCmd::Detach { conn_id });
        if let Some(saved) = ask(&doc.tx, |reply| DocCmd::Flush { held: Some(guard.clone()), reply }) {
            let _ = saved.await;
        }
        // Not saved, or so late that somebody may have it open by now.
        if self.live_text(&project_id, &path).await.is_some() || guard.upgrade().is_none() {
            return false;
        }
        match ask(&doc.tx, |reply| DocCmd::Shutdown { reply }) {
            Some(gone) => gone.await.is_ok(),
            None => false,
        }
    }
}

/// `GET /ws/yjs/{project}/{*file}`; every other `/ws/*` path stays a 404 (D-009).
pub fn router() -> Router<AppState> {
    Router::new().route("/ws/yjs/{project}/{*file}", axum::routing::get(transport::upgrade))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restore_group_is_per_session_windowed_and_capped() {
        use std::time::{Duration, Instant};
        let dir = tempfile::tempdir().unwrap();
        let state = crate::state::tests::test_state(dir.path());
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let _g = rt.enter();
        let c = Collab::new(authorize::tests::collab_deps(&state));
        let t0 = Instant::now();
        let a = c.restore_group_at("p:a.typ", "s1", t0);
        assert_eq!(c.restore_group_at("p:a.typ", "s1", t0 + Duration::from_secs(200)), a);
        assert_ne!(c.restore_group_at("p:a.typ", "s2", t0 + Duration::from_secs(200)), a);
        assert_ne!(c.restore_group_at("p:b.typ", "s1", t0 + Duration::from_secs(200)), a);
        // The previous restore refreshed the time: 200 s + 200 s is still inside the window.
        assert_eq!(c.restore_group_at("p:a.typ", "s1", t0 + Duration::from_secs(400)), a);
        // After the window, a new group.
        let b = c.restore_group_at("p:a.typ", "s1", t0 + Duration::from_secs(400 + 301));
        assert_ne!(b, a);
        // Old entries were dropped by the touch.
        assert_eq!(c.inner.restore_groups.lock().unwrap().len(), 1);
        // The cap drops the oldest.
        let t1 = t0 + Duration::from_secs(2000);
        for i in 0..RESTORE_GROUPS_MAX + 5 {
            c.restore_group_at("p:c.typ", &format!("k{i}"), t1 + Duration::from_millis(i as u64));
        }
        let m = c.inner.restore_groups.lock().unwrap();
        assert_eq!(m.len(), RESTORE_GROUPS_MAX);
        assert!(!m.contains_key("p:c.typ\nk0"));
        assert!(m.contains_key(&format!("p:c.typ\nk{}", RESTORE_GROUPS_MAX + 4)));
    }

    #[test]
    fn at_or_under_matches_the_file_or_its_folder() {
        assert!(at_or_under("a/b.typ", None));
        assert!(at_or_under("a/b.typ", Some("a/b.typ")));
        assert!(at_or_under("a/b.typ", Some("a")));
        assert!(!at_or_under("ab/c.typ", Some("a")));
        assert!(!at_or_under("a.typ", Some("a.typ/x")));
        assert!(!at_or_under("a/b.typ", Some("a/b")));
        assert_eq!(doc_key("p", "a/b.typ"), "p:a/b.typ");
    }

    #[test]
    fn canonical_path_drops_empty_and_dot_segments_only() {
        for (p, want) in [
            ("main.typ", "main.typ"),
            ("./main.typ", "main.typ"),
            ("main.typ/", "main.typ"),
            ("a//b.typ", "a/b.typ"),
            ("/a/./b/.", "a/b"),
            ("a/../b", "a/../b"),
            ("../x", "../x"),
            (".hidden/..x", ".hidden/..x"),
            (".", ""),
            ("", ""),
        ] {
            assert_eq!(canonical_path(p), want, "{p}");
        }
    }

    // ── D-104/D-116 document caps, with a fake actor that accepts every socket ──

    use self::authorize::tests::{collab_deps, seed, state, PROJECT};
    use self::types::Out;

    // The defaults of `Limits`' document caps (D-104, D-116).
    const READER_MISSING_DOCS: usize = 4;
    const WRITER_MISSING_DOCS: usize = 16;
    const MAX_DOCS_PER_IDENTITY: usize = 64;
    const MAX_LIVE_DOCS: usize = 2_000;
    const DOC_FAIR_SHARE_DIV: usize = 8;
    const DOC_HEADROOM_PCT: usize = 90;
    const DOC_LIGHT_USER_DOCS: usize = 8;
    const DOC_OVERHEAD_BYTES: u64 = 64 * 1024;

    struct Caps {
        _dir: tempfile::TempDir,
        root: std::path::PathBuf,
        collab: Collab,
        /// Doc keys the fake actor treats as holding unsaved changes (it refuses `Evict`).
        dirty: Arc<Mutex<std::collections::HashSet<String>>>,
    }

    async fn caps_world() -> Caps {
        world(false).await
    }

    /// The caps world; `real`: real document actors instead of the fake one, which accepts
    /// every socket, never unloads by itself, and unloads on `Evict` unless its key is `dirty`.
    async fn world(real: bool) -> Caps {
        let dir = tempfile::tempdir().unwrap();
        let state = state(dir.path());
        seed(&state).await;
        let root = state.storage.projects_dir().join(PROJECT);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("real.typ"), "x").unwrap();
        let deps = collab_deps(&state);
        let dirty: Arc<Mutex<std::collections::HashSet<String>>> = Arc::default();
        let held = dirty.clone();
        let collab = if real {
            Collab::new(deps)
        } else {
            Collab::with_spawner(
                deps,
                Arc::new(move |s: ActorSpawn| {
                    let ActorSpawn { mut rx, collab, key, gen, .. } = s;
                    let weak = Arc::downgrade(&collab.inner);
                    drop(collab);
                    let dirty = held.clone();
                    tokio::spawn(async move {
                        while let Some(cmd) = rx.recv().await {
                            match cmd {
                                DocCmd::Attach { reply, .. } => {
                                    let _ = reply.send(AttachReply::Attached);
                                }
                                DocCmd::Evict { reply } => {
                                    let clean = !lock(&dirty).contains(&key);
                                    if clean {
                                        if let Some(inner) = weak.upgrade() {
                                            Collab { inner }.remove_entry(&key, gen);
                                        }
                                    }
                                    let _ = reply.send(clean);
                                    if clean {
                                        return;
                                    }
                                }
                                _ => {}
                            }
                        }
                    });
                }),
            )
        };
        Caps { _dir: dir, root, collab, dirty }
    }

    /// Writes `prefix0.typ` .. `prefix{n-1}.typ` on disk (existing files).
    fn files(c: &Caps, prefix: &str, n: usize) {
        for i in 0..n {
            std::fs::write(c.root.join(format!("{prefix}{i}.typ")), "x").unwrap();
        }
    }

    fn conn(identity: &str, permission: Permission) -> ConnInit {
        conn_n(identity, permission, 1)
    }

    fn conn_n(identity: &str, permission: Permission, id: u64) -> ConnInit {
        let (out, _rx) = mpsc::unbounded_channel::<Out>();
        ConnInit {
            id,
            out,
            queued: Arc::default(),
            heard: Arc::default(),
            permission,
            user: None,
            identity: identity.to_owned(),
            seq_key: identity.to_owned(),
            owner_sid: identity.to_owned(),
            revoke: tokio_util::sync::CancellationToken::new(),
            wire: crate::ws::wire::Wire::V2,
            resume: None,
        }
    }

    type Opened = Result<DocHandle, (u16, &'static str)>;

    /// Opens `file` for a socket of `identity`; the socket stays attached while the handle lives.
    async fn open(c: &Caps, identity: &str, permission: Permission, file: &str) -> Opened {
        c.collab.open(PROJECT, file, conn(identity, permission)).await
    }

    fn refusal(r: &Opened) -> Option<(u16, &'static str)> {
        r.as_ref().err().copied()
    }

    fn unload(c: &Caps, file: &str) {
        let key = doc_key(PROJECT, file);
        let gen = lock(&c.collab.inner.registry).get(&key).unwrap().gen;
        assert!(c.collab.remove_entry(&key, gen));
    }

    const FAIR_SHARE: usize = MAX_LIVE_DOCS / DOC_FAIR_SHARE_DIV;

    #[tokio::test]
    async fn a_reader_keeps_four_missing_documents_and_the_fifth_is_refused() {
        let c = caps_world().await;
        let mut held = Vec::new();
        for i in 0..READER_MISSING_DOCS {
            held.push(open(&c, "read:tok", Permission::Read, &format!("gone{i}.typ")).await.unwrap());
        }
        let fifth = open(&c, "read:tok", Permission::Read, "gone4.typ").await;
        assert_eq!(refusal(&fifth), Some((CLOSE_POLICY, FILE_NOT_FOUND)));
        // The first four stay: joining a live document is never refused, and a real file is fine.
        held.push(open(&c, "read:tok", Permission::Read, "gone0.typ").await.unwrap());
        held.push(open(&c, "read:tok", Permission::Read, "real.typ").await.unwrap());
        // Another identity has its own four; a writer creates missing files.
        held.push(open(&c, "read:other", Permission::Read, "gone4.typ").await.unwrap());
        held.push(open(&c, "user:w", Permission::Write, "gone5.typ").await.unwrap());
        // gone1's socket detaches: it stays charged to its creator, but is idle and clean, so it is
        // unloaded to admit the next (D-121.3).
        held.remove(1);
        held.push(open(&c, "read:tok", Permission::Read, "gone6.typ").await.unwrap());
    }

    /// D-116 (d): a reader's fifth missing path is still 1008; a writing key keeps 16 missing
    /// documents and its 17th is 1013.
    #[tokio::test]
    async fn readers_keep_four_missing_documents_and_writers_sixteen() {
        let c = caps_world().await;
        let mut held = Vec::new();
        for i in 0..READER_MISSING_DOCS {
            held.push(open(&c, "read:user:r", Permission::Read, &format!("rm{i}.typ")).await.unwrap());
        }
        let fifth = open(&c, "read:user:r", Permission::Read, "rm4.typ").await;
        assert_eq!(refusal(&fifth), Some((CLOSE_POLICY, FILE_NOT_FOUND)));
        for i in 0..WRITER_MISSING_DOCS {
            held.push(open(&c, "user:w", Permission::Write, &format!("wm{i}.typ")).await.unwrap());
        }
        let next = open(&c, "user:w", Permission::Write, "wm16.typ").await;
        assert_eq!(refusal(&next), Some((CLOSE_TRY_AGAIN, TOO_MANY_DOCS)));
        // Existing files still open for the writer.
        held.push(open(&c, "user:w", Permission::Write, "real.typ").await.unwrap());
    }

    #[tokio::test]
    async fn an_identity_holds_64_documents_and_a_shared_one_its_fair_share() {
        let c = caps_world().await;
        files(&c, "d", MAX_DOCS_PER_IDENTITY);
        files(&c, "s", FAIR_SHARE);
        files(&c, "extra", 3);
        let mut held = Vec::new();
        for i in 0..MAX_DOCS_PER_IDENTITY {
            held.push(open(&c, "user:w", Permission::Write, &format!("d{i}.typ")).await.unwrap());
        }
        assert_eq!(refusal(&open(&c, "user:w", Permission::Write, "extra0.typ").await), Some((CLOSE_TRY_AGAIN, TOO_MANY_DOCS)));
        held.push(open(&c, "user:w", Permission::Write, "d0.typ").await.unwrap());
        held.push(open(&c, "user:w2", Permission::Write, "extra0.typ").await.unwrap());
        for i in 0..FAIR_SHARE {
            held.push(open(&c, "links:abc", Permission::Write, &format!("s{i}.typ")).await.unwrap());
        }
        assert_eq!(refusal(&open(&c, "links:abc", Permission::Write, "extra1.typ").await), Some((CLOSE_TRY_AGAIN, TOO_MANY_DOCS)));
        held.push(open(&c, "read:link:abc", Permission::Read, "s0.typ").await.unwrap());
        // d1's only socket of user:w detaches: d1 is idle and clean, unloaded to make room (D-121.3).
        held.remove(1);
        held.push(open(&c, "user:w", Permission::Write, "extra2.typ").await.unwrap());
    }

    /// D-116 (a), the Critical repro: one account mints 8 write links and opens 256 sockets on
    /// each to missing paths. The minter is one key: stopped at 16 missing documents and at its
    /// fair share in total; another user still opens their file.
    #[tokio::test]
    async fn a_minters_write_links_share_one_key() {
        let c = caps_world().await;
        files(&c, "e", FAIR_SHARE + 8);
        let mut held = Vec::new();
        let mut refused = Vec::new();
        for l in 0..8 {
            for i in 0..256 {
                match open(&c, &format!("links:m:l{l}"), Permission::Write, &format!("nope/{l}/{i}.typ")).await {
                    Ok(h) => held.push(h),
                    Err(r) => refused.push(r),
                }
            }
        }
        assert_eq!(held.len(), WRITER_MISSING_DOCS);
        assert!(refused.iter().all(|r| *r == (CLOSE_TRY_AGAIN, TOO_MANY_DOCS)), "{:?}", refused.first());
        // Existing files: the minter's links together reach the fair share and stop.
        let mut opened = 0;
        for i in 0..FAIR_SHARE + 8 {
            let who = format!("links:m:l{}", i % 8);
            match open(&c, &who, Permission::Write, &format!("e{i}.typ")).await {
                Ok(h) => {
                    held.push(h);
                    opened += 1;
                }
                Err(r) => assert_eq!(r, (CLOSE_TRY_AGAIN, TOO_MANY_DOCS)),
            }
        }
        assert_eq!(opened + WRITER_MISSING_DOCS, FAIR_SHARE);
        held.push(open(&c, "user:other", Permission::Write, "real.typ").await.unwrap());
    }

    /// D-116 (b): a key at its fair share is refused while the process has room; at 90% of
    /// MAX_LIVE_DOCS only light keys (< 8 documents) open new documents, and joining is free.
    #[tokio::test]
    async fn a_fair_share_per_key_and_headroom_for_light_keys() {
        let c = caps_world().await;
        files(&c, "f", MAX_LIVE_DOCS);
        let mut held = Vec::new();
        let mut n = 0;
        let mut next = || {
            n += 1;
            format!("f{}.typ", n - 1)
        };
        for _ in 0..FAIR_SHARE {
            let f = next();
            held.push(open(&c, "links:f", Permission::Write, &f).await.unwrap());
        }
        let f = next();
        assert_eq!(refusal(&open(&c, "links:f", Permission::Write, &f).await), Some((CLOSE_TRY_AGAIN, TOO_MANY_DOCS)));
        let headroom = MAX_LIVE_DOCS * DOC_HEADROOM_PCT / 100;
        let light = DOC_LIGHT_USER_DOCS - 1;
        // Fill to the headroom line: whole fair shares, then a heavy key, then a light user.
        let mut live = FAIR_SHARE;
        let mut g = 0;
        while live + FAIR_SHARE <= headroom - light - DOC_LIGHT_USER_DOCS {
            for _ in 0..FAIR_SHARE {
                let f = next();
                held.push(open(&c, &format!("links:g{g}"), Permission::Write, &f).await.unwrap());
            }
            live += FAIR_SHARE;
            g += 1;
        }
        while live < headroom - light {
            let f = next();
            held.push(open(&c, "links:heavy", Permission::Write, &f).await.unwrap());
            live += 1;
        }
        let mut light_files = Vec::new();
        for _ in 0..light {
            let f = next();
            held.push(open(&c, "user:light", Permission::Write, &f).await.unwrap());
            light_files.push(f);
        }
        assert_eq!(lock(&c.collab.inner.registry).len(), headroom);
        // The heavy key (>= 8 documents) is refused a new document; the light one is served.
        let f = next();
        assert_eq!(refusal(&open(&c, "links:heavy", Permission::Write, &f).await), Some((CLOSE_TRY_AGAIN, SERVER_BUSY)));
        held.push(open(&c, "user:light", Permission::Write, &f).await.unwrap());
        // Now user:light holds 8: no longer light.
        let f = next();
        assert_eq!(refusal(&open(&c, "user:light", Permission::Write, &f).await), Some((CLOSE_TRY_AGAIN, SERVER_BUSY)));
        // Joining a live document never meets headroom.
        held.push(open(&c, "links:heavy", Permission::Write, &light_files[0]).await.unwrap());
    }

    /// D-116 (c), G2: a key holds a document only while one of its sockets is attached, not
    /// until the document unloads.
    #[tokio::test]
    async fn a_key_releases_a_document_when_its_last_socket_detaches() {
        let c = caps_world().await;
        files(&c, "b", MAX_DOCS_PER_IDENTITY + 1);
        let mut busy = Vec::new();
        for i in 0..MAX_DOCS_PER_IDENTITY {
            busy.push(open(&c, "user:other", Permission::Write, &format!("b{i}.typ")).await.unwrap());
        }
        let mut mine = Vec::new();
        for i in 0..MAX_DOCS_PER_IDENTITY {
            // Two sockets on one document: the record stays until both detach.
            mine.push(open(&c, "user:w", Permission::Write, &format!("b{i}.typ")).await.unwrap());
        }
        mine.push(open(&c, "user:w", Permission::Write, "b0.typ").await.unwrap());
        let extra = format!("b{MAX_DOCS_PER_IDENTITY}.typ");
        assert_eq!(refusal(&open(&c, "user:w", Permission::Write, &extra).await), Some((CLOSE_TRY_AGAIN, TOO_MANY_DOCS)));
        mine.remove(0);
        assert_eq!(refusal(&open(&c, "user:w", Permission::Write, &extra).await), Some((CLOSE_TRY_AGAIN, TOO_MANY_DOCS)));
        mine.clear();
        // Every document is still live (user:other's sockets), yet user:w holds none.
        assert_eq!(lock(&c.collab.inner.registry).len(), MAX_DOCS_PER_IDENTITY);
        mine.push(open(&c, "user:w", Permission::Write, &extra).await.unwrap());
        drop(busy);
    }

    #[tokio::test]
    async fn the_process_holds_2000_documents() {
        let c = caps_world().await;
        files(&c, "p", MAX_LIVE_DOCS + 1);
        files(&c, "late", 1);
        let headroom = MAX_LIVE_DOCS * DOC_HEADROOM_PCT / 100;
        let mut held = Vec::new();
        // Up to the headroom line in fair shares, then light keys (7 each) up to the cap.
        for n in 0..MAX_LIVE_DOCS {
            let who = if n < headroom { format!("links:{}", n / FAIR_SHARE) } else { format!("user:l{}", n / (DOC_LIGHT_USER_DOCS - 1)) };
            held.push(open(&c, &who, Permission::Write, &format!("p{n}.typ")).await.unwrap());
        }
        assert_eq!(refusal(&open(&c, "user:late", Permission::Write, "late0.typ").await), Some((CLOSE_TRY_AGAIN, SERVER_BUSY)));
        held.push(open(&c, "user:late", Permission::Write, "p0.typ").await.unwrap());
        unload(&c, "p5.typ");
        held.push(open(&c, "user:late", Permission::Write, "late0.typ").await.unwrap());
    }

    #[tokio::test]
    async fn each_live_document_is_charged_64_kib_until_it_unloads() {
        let c = caps_world().await;
        let before = c.collab.ledger().total();
        let mut held = Vec::new();
        for i in 0..3 {
            held.push(open(&c, "user:w", Permission::Write, &format!("l{i}.typ")).await.unwrap());
        }
        // A second socket on a live document is not charged again.
        held.push(open(&c, "user:w", Permission::Write, "l0.typ").await.unwrap());
        assert_eq!(c.collab.ledger().total(), before + 3 * DOC_OVERHEAD_BYTES);
        unload(&c, "l1.typ");
        assert_eq!(c.collab.ledger().total(), before + 2 * DOC_OVERHEAD_BYTES);
        unload(&c, "l0.typ");
        unload(&c, "l2.typ");
        assert_eq!(c.collab.ledger().total(), before);
    }

    // ── D-121.3: a document is charged to its creator until it unloads ──

    fn is_live(c: &Caps, file: &str) -> bool {
        lock(&c.collab.inner.registry).contains_key(&doc_key(PROJECT, file))
    }

    async fn until(mut f: impl FnMut() -> bool) {
        for _ in 0..150 {
            if f() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("condition never held");
    }

    /// D-121.3 (a), the churn repro at a reduced scale: one key opens 7 missing paths, its
    /// sockets close, it repeats. The closed documents stay charged to it, so it never holds
    /// more than 16 missing documents (its own idle ones are unloaded to admit the next), and
    /// another user is always served.
    #[tokio::test]
    async fn churning_missing_paths_never_holds_more_than_sixteen_documents() {
        let c = caps_world().await;
        let churned = |c: &Caps| lock(&c.collab.inner.registry).values().filter(|e| e.file_path.starts_with("churn/")).count();
        for round in 0..10 {
            let mut held = Vec::new();
            for i in 0..7 {
                held.push(open(&c, "links:churn", Permission::Write, &format!("churn/{round}/{i}.typ")).await.unwrap());
            }
            drop(held);
            assert!(churned(&c) <= WRITER_MISSING_DOCS, "round {round}: {} live", churned(&c));
            drop(open(&c, "user:other", Permission::Write, "real.typ").await.unwrap());
        }
        // Seventeen at once: the 17th is refused (the sixteen are attached, nothing is idle).
        let mut held = Vec::new();
        for i in 0..WRITER_MISSING_DOCS {
            held.push(open(&c, "links:churn", Permission::Write, &format!("again/{i}.typ")).await.unwrap());
        }
        let next = open(&c, "links:churn", Permission::Write, "again/16.typ").await;
        assert_eq!(refusal(&next), Some((CLOSE_TRY_AGAIN, TOO_MANY_DOCS)));
        assert_eq!(churned(&c), 0);
    }

    /// D-121.3 (b): at the process cap, documents with no socket and no unsaved changes are
    /// unloaded least recently used first, and the newcomer is admitted; a document with unsaved
    /// changes or an attached socket is never unloaded for this.
    #[tokio::test]
    async fn at_the_process_cap_idle_clean_documents_unload_lru_first() {
        let c = caps_world().await;
        files(&c, "p", MAX_LIVE_DOCS);
        files(&c, "late", 3);
        let headroom = MAX_LIVE_DOCS * DOC_HEADROOM_PCT / 100;
        let mut held = Vec::new();
        for n in 0..MAX_LIVE_DOCS {
            let who = if n < headroom { format!("links:{}", n / FAIR_SHARE) } else { format!("user:l{}", n / (DOC_LIGHT_USER_DOCS - 1)) };
            held.push(Some(open(&c, &who, Permission::Write, &format!("p{n}.typ")).await.unwrap()));
        }
        // Idle, oldest first: p10 (unsaved changes), p11 and p12 (clean); p13 stays attached.
        lock(&c.dirty).insert(doc_key(PROJECT, "p10.typ"));
        for n in [10, 11, 12] {
            held[n] = None;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        held.push(Some(open(&c, "user:late", Permission::Write, "late0.typ").await.unwrap()));
        assert!(is_live(&c, "p10.typ") && !is_live(&c, "p11.typ") && is_live(&c, "p12.typ") && is_live(&c, "p13.typ"));
        held.push(Some(open(&c, "user:late", Permission::Write, "late1.typ").await.unwrap()));
        assert!(!is_live(&c, "p12.typ"));
        // Only the document with unsaved changes is idle now: refused, and it stays.
        assert_eq!(refusal(&open(&c, "user:late", Permission::Write, "late2.typ").await), Some((CLOSE_TRY_AGAIN, SERVER_BUSY)));
        assert!(is_live(&c, "p10.typ") && is_live(&c, "p13.typ"));
        assert_eq!(lock(&c.collab.inner.registry).len(), MAX_LIVE_DOCS);
    }

    fn detach(h: DocHandle, id: u64) {
        let _ = h.tx.send(DocCmd::Detach { conn_id: id });
        drop(h);
    }

    /// A frame inserting `text` from a fresh client.
    fn insert_frame(text: &str) -> String {
        use yrs::{ReadTxn, Text, Transact};
        let d = yrs::Doc::with_client_id(7);
        let t = d.get_or_insert_text(scan::TEXT_KEY);
        t.insert(&mut d.transact_mut(), 0, text);
        let u = d.transact().encode_state_as_update_v1(&yrs::StateVector::default());
        format!(r#"{{"type":"update","data":{}}}"#, protocol::bytes_json(&u))
    }

    /// D-121.3 (c): an unedited missing-path document unloads as soon as its last socket leaves
    /// (the GC delay is 60 s), releasing its creator's charge; an edited one waits for its save.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_unedited_missing_document_unloads_when_its_last_socket_leaves() {
        let c = world(true).await;
        let charged = |file: &str| {
            lock(&c.collab.inner.key_docs).get("user:owner").is_some_and(|m| m.contains_key(&doc_key(PROJECT, file)))
        };
        let a = c.collab.open(PROJECT, "new.typ", conn_n("user:owner", Permission::Write, 1)).await.unwrap();
        let b = c.collab.open(PROJECT, "new.typ", conn_n("user:owner", Permission::Write, 2)).await.unwrap();
        detach(a, 1);
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(is_live(&c, "new.typ"));
        detach(b, 2);
        until(|| !is_live(&c, "new.typ")).await;
        assert!(!charged("new.typ"));

        let e = c.collab.open(PROJECT, "edited.typ", conn_n("user:owner", Permission::Write, 3)).await.unwrap();
        e.tx.send(DocCmd::Frame { conn_id: 3, text: insert_frame("hi"), permit: Default::default() }).unwrap();
        assert_eq!(c.collab.live_text(PROJECT, "edited.typ").await.as_deref(), Some("hi"));
        detach(e, 3);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(is_live(&c, "edited.typ") && charged("edited.typ"));
        c.collab.flush_all().await;
    }

    async fn evict(c: &Caps, file: &str) -> bool {
        let tx = lock(&c.collab.inner.registry).get(&doc_key(PROJECT, file)).map(|e| e.tx.clone()).unwrap();
        let (reply, answer) = oneshot::channel();
        tx.send(DocCmd::Evict { reply }).unwrap();
        answer.await.unwrap()
    }

    /// D-121.3: the actor unloads on `Evict` only with no socket and nothing unsaved.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_actor_evicts_only_when_idle_and_clean() {
        let c = world(true).await;
        let e = c.collab.open(PROJECT, "edited.typ", conn_n("user:owner", Permission::Write, 1)).await.unwrap();
        e.tx.send(DocCmd::Frame { conn_id: 1, text: insert_frame("hi"), permit: Default::default() }).unwrap();
        assert_eq!(c.collab.live_text(PROJECT, "edited.typ").await.as_deref(), Some("hi"));
        detach(e, 1);
        assert!(!evict(&c, "edited.typ").await, "unsaved changes");
        let r = c.collab.open(PROJECT, "real.typ", conn_n("user:owner", Permission::Write, 2)).await.unwrap();
        assert!(!evict(&c, "real.typ").await, "an attached socket");
        assert!(is_live(&c, "edited.typ") && is_live(&c, "real.typ"));
        // Saved, the idle document is clean: it unloads.
        c.collab.flush_project(PROJECT).await;
        assert!(evict(&c, "edited.typ").await);
        assert!(!is_live(&c, "edited.typ"));
        detach(r, 2);
        c.collab.flush_all().await;
    }
}
