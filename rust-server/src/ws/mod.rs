//! `/ws/yjs` protocol v2 (rust-server/docs/ws-port-plan.md). The interface contract is §5.1.
//!
//! This file holds `Collab`, the registry of live documents (§2.1, §2.2) and the HTTP-facing
//! calls of §2.6, translated from Node v2's yjs-server.ts (`openRefusal` and `openDoc`
//! ys:155-170, :618-633; `flushProjectDocs` ys:580-595) and `fix/delete-drops-doc`
//! (`flushProjectDocs(projectId, path)` DY:471-491, `discardDocs` DY:499-510). Each document is
//! served by an actor (doc.rs) that receives `DocCmd`s; the socket side is route.rs.

pub mod authorize;
pub mod budget;
pub mod ceilings;
pub mod cost;
// SWARM-PATCH(WS-08b): declare the document actor (doc.rs, frames.rs); WS-08a owns this file.
pub mod doc;
pub mod ipc;
pub mod limits;
pub mod mirror;
pub mod persist;
pub mod pool;
pub mod presence;
pub mod protocol;
pub mod route;
pub mod scan;
pub mod sessions;
pub mod types;
pub mod validate;
pub mod worker;

use std::collections::{BTreeSet, HashMap};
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
use self::ceilings::MemoryLedger;
use self::limits::Limits;
use self::presence::Presence;
use self::protocol::{CANNOT_OPEN, CLOSE_POLICY, CLOSE_TRY_AGAIN, FILE_NOT_FOUND, NOT_A_FILE, SERVER_BUSY};
use self::sessions::SavedSeqs;
use self::types::{AttachReply, ConnInit, DocCmd};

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
/// whose shared parts (saved seqs, budgets, ledger, resets) it uses (§2.1).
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

/// A live document: its mailbox and generation (§2.1 `DocEntry`), and the semaphore of its
/// frames in flight (`doc_inflight_bytes`, D-071.1).
struct DocEntry {
    tx: mpsc::UnboundedSender<DocCmd>,
    gen: u64,
    inflight: Arc<Semaphore>,
    project_id: String,
    file_path: String,
}

struct Inner {
    deps: CollabDeps,
    limits: Limits,
    budgets: Budgets,
    ledger: MemoryLedger,
    saved_seqs: Arc<Mutex<SavedSeqs>>,
    presence: Presence,
    registry: Mutex<HashMap<String, DocEntry>>,
    /// Doc key → when its document was last reset (§3.5), at most `reset_keys`.
    resets: Mutex<HashMap<String, Instant>>,
    /// Doc key → when its document was last compacted (§3.4), at most `reset_keys`.
    compactions: Mutex<HashMap<String, Instant>>,
    next_gen: AtomicU64,
    next_conn: AtomicU64,
    spawn: SpawnActor,
}

/// The live documents of this process.
#[derive(Clone)]
pub struct Collab {
    inner: Arc<Inner>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// What a socket gets from `Collab::open`: the document's mailbox and its in-flight semaphore
/// with that semaphore's number of permits (D-071.1).
pub(crate) struct DocHandle {
    pub tx: mpsc::UnboundedSender<DocCmd>,
    pub inflight: Arc<Semaphore>,
    pub inflight_cap: u64,
}

/// D-073: the one path of a file: the `/`-separated segments of `p` without empty and `.`
/// ones. `..` segments are kept, so the path-safety checks still refuse them. Rust-only (Node
/// keys raw paths): "./main.typ", "main.typ/" and "main.typ" are one document.
pub(crate) fn canonical_path(p: &str) -> String {
    p.split('/').filter(|seg| !seg.is_empty() && *seg != ".").collect::<Vec<_>>().join("/")
}

/// `getDocKey`.
pub(crate) fn doc_key(project_id: &str, file_path: &str) -> String {
    format!("{project_id}:{file_path}")
}

/// `isAtOrUnder` (DY:488-490); `None` is the whole project.
fn at_or_under(file_path: &str, path: Option<&str>) -> bool {
    match path {
        None => true,
        Some(p) => file_path == p || file_path.strip_prefix(p).is_some_and(|rest| rest.starts_with('/')),
    }
}

/// A copy of `conn` for one Attach attempt (an actor that answers `Gone` drops its copy).
fn dup(conn: &ConnInit) -> ConnInit {
    ConnInit {
        id: conn.id,
        out: conn.out.clone(),
        queued: conn.queued.clone(),
        permission: conn.permission,
        user: conn.user.clone(),
        identity: conn.identity.clone(),
        seq_key: conn.seq_key.clone(),
        owner_sid: conn.owner_sid.clone(),
        revoke: conn.revoke.clone(),
    }
}

/// The registry as a document actor sees it (doc.rs `DocRegistry`). Weak, so actors never keep
/// a dropped Collab alive.
struct ActorRegistry(Weak<Inner>);

impl doc::DocRegistry for ActorRegistry {
    fn release(&self, key: &str, gen: u64) {
        if let Some(inner) = self.0.upgrade() {
            Collab { inner }.remove_entry(key, gen);
        }
    }

    /// §3.5: a reset is allowed if the key's last one is more than `reset_window` ago; an
    /// allowed one is recorded now.
    fn claim_reset(&self, key: &str) -> bool {
        let Some(inner) = self.0.upgrade() else { return false };
        let collab = Collab { inner };
        if collab.last_reset(key).is_some_and(|t| t.elapsed() <= collab.limits().reset_window) {
            return false;
        }
        collab.record_reset(key);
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
        while compactions.len() > inner.limits.reset_keys.max(1) {
            let Some(oldest) = compactions.iter().min_by_key(|(_, t)| **t).map(|(k, _)| k.clone()) else { break };
            compactions.remove(&oldest);
        }
    }

    /// §3.4's memory relief: `Unload` and `DropMirror` both post a `QuietTimer` (never a
    /// `Shutdown`): the actor decides on it (M2, `relieve_self`): it unloads only when it has no
    /// socket (a Gc ending: saved, released, no close), else it drops its idle mirror;
    /// `RefuseGrowth` is the frame path's `refuses_growth`.
    fn relieve(&self) {
        use self::ceilings::Relief;
        let Some(inner) = self.0.upgrade() else { return };
        if !inner.ledger.over_budget() {
            return;
        }
        let plan = inner.ledger.relief(Instant::now(), inner.limits.idle_drop_pressure);
        if plan.is_empty() {
            return;
        }
        let registry = lock(&inner.registry);
        let tx_of = |gen: u64| registry.values().find(|e| e.gen == gen).map(|e| e.tx.clone());
        for step in plan {
            match step {
                Relief::Unload(gen) | Relief::DropMirror(gen) => {
                    if let Some(tx) = tx_of(gen) {
                        let _ = tx.send(DocCmd::QuietTimer);
                    }
                }
                Relief::RefuseGrowth(_) => {}
            }
        }
    }
}

/// Starts doc.rs's actor for `spawn` (§2.1). If its thread cannot start, the mailbox is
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
        let inner = Inner {
            budgets: Budgets::new(&limits),
            ledger: MemoryLedger::with_inflight(limits.memory_budget_bytes, limits.process_inflight_bytes),
            saved_seqs: Arc::new(Mutex::new(SavedSeqs::new(limits.saved_seq_docs))),
            presence: Presence::with_limit(limits.sync_buffer_bytes),
            registry: Mutex::new(HashMap::new()),
            resets: Mutex::new(HashMap::new()),
            compactions: Mutex::new(HashMap::new()),
            next_gen: AtomicU64::new(0),
            next_conn: AtomicU64::new(0),
            limits,
            deps,
            spawn,
        };
        Collab { inner: Arc::new(inner) }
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

    /// The process's memory ledger (it owns the process's in-flight semaphore, D-071.2).
    pub(crate) fn ledger(&self) -> &MemoryLedger {
        &self.inner.ledger
    }

    /// A new socket id, unique in this process.
    pub(crate) fn next_conn_id(&self) -> u64 {
        self.inner.next_conn.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// When `key`'s document was last reset (§3.5).
    pub(crate) fn last_reset(&self, key: &str) -> Option<Instant> {
        lock(&self.inner.resets).get(key).copied()
    }

    /// Records a reset of `key` now; the oldest record goes past `reset_keys`.
    pub(crate) fn record_reset(&self, key: &str) {
        let mut resets = lock(&self.inner.resets);
        resets.insert(key.to_owned(), Instant::now());
        while resets.len() > self.inner.limits.reset_keys.max(1) {
            let Some(oldest) = resets.iter().min_by_key(|(_, t)| **t).map(|(k, _)| k.clone()) else { break };
            resets.remove(&oldest);
        }
    }

    /// Removes `key`'s entry if it is still generation `gen` (PY:516-524: a reset document may
    /// already have a successor). True if it was removed.
    pub(crate) fn remove_entry(&self, key: &str, gen: u64) -> bool {
        let mut registry = lock(&self.inner.registry);
        if registry.get(key).is_some_and(|e| e.gen == gen) {
            registry.remove(key);
            return true;
        }
        false
    }

    /// O1 (`openRefusal`): whether the file is missing, or the close for the socket. Runs
    /// before the registry is touched; only `NotFound` counts as missing (D-034).
    async fn open_refusal(&self, project_id: &str, file_path: &str) -> Result<bool, (u16, &'static str)> {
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
    /// closed, or of generation `skip` (it answered `Gone`), is replaced.
    fn entry_for(&self, key: &str, project_id: &str, file_path: &str, skip: Option<u64>) -> (DocHandle, u64) {
        let cap = self.inner.limits.doc_inflight_bytes.min(Semaphore::MAX_PERMITS as u64);
        let handle = |tx: &mpsc::UnboundedSender<DocCmd>, inflight: &Arc<Semaphore>| DocHandle {
            tx: tx.clone(),
            inflight: inflight.clone(),
            inflight_cap: cap,
        };
        let (doc, rx, gen) = {
            let mut registry = lock(&self.inner.registry);
            if let Some(e) = registry.get(key) {
                if !e.tx.is_closed() && Some(e.gen) != skip {
                    return (handle(&e.tx, &e.inflight), e.gen);
                }
            }
            let gen = self.inner.next_gen.fetch_add(1, Ordering::Relaxed) + 1;
            let (tx, rx) = mpsc::unbounded_channel();
            let inflight = Arc::new(Semaphore::new(cap as usize));
            let doc = handle(&tx, &inflight);
            let entry = DocEntry { tx, gen, inflight, project_id: project_id.to_owned(), file_path: file_path.to_owned() };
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
        (doc, gen)
    }

    /// `openDoc` (§2.2 Open): O1, then Attach to the live document or a new actor; a `Gone`
    /// answer (the actor is unloading) spawns a new one, once. On success the actor has queued
    /// the socket's sync (O4); the returned mailbox takes its frames and its Detach. A `Refused`
    /// answer (the file could not be read) is 1008 CANNOT_OPEN, with no retry (M3). The path is
    /// canonical first (D-073).
    pub(crate) async fn open(&self, project_id: &str, file_path: &str, conn: ConnInit) -> Result<DocHandle, (u16, &'static str)> {
        let file_path = canonical_path(file_path);
        let file_path = file_path.as_str();
        let missing = self.open_refusal(project_id, file_path).await?;
        let key = doc_key(project_id, file_path);
        let mut gone = None;
        for _ in 0..2 {
            let (doc, gen) = self.entry_for(&key, project_id, file_path, gone);
            let (reply, answer) = oneshot::channel();
            if doc.tx.send(DocCmd::Attach { conn: dup(&conn), missing, reply }).is_ok() {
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

    /// The mailboxes of the project's documents at or under `path`; removed from the registry
    /// when `remove`.
    fn matching(&self, project_id: Option<&str>, path: Option<&str>, remove: bool) -> Vec<mpsc::UnboundedSender<DocCmd>> {
        let mut registry = lock(&self.inner.registry);
        let keys: Vec<String> = registry
            .iter()
            .filter(|(_, e)| project_id.is_none_or(|p| e.project_id == p) && at_or_under(&e.file_path, path))
            .map(|(k, _)| k.clone())
            .collect();
        keys.iter()
            .filter_map(|k| if remove { registry.remove(k).map(|e| e.tx) } else { registry.get(k).map(|e| e.tx.clone()) })
            .collect()
    }

    /// Sends one command per mailbox and waits for every answer; a stopped actor counts as done.
    async fn ask_all(txs: Vec<mpsc::UnboundedSender<DocCmd>>, make: impl Fn(oneshot::Sender<()>) -> DocCmd) {
        let answers: Vec<_> = txs
            .into_iter()
            .filter_map(|tx| {
                let (reply, answer) = oneshot::channel();
                tx.send(make(reply)).ok().map(|_| answer)
            })
            .collect();
        join_all(answers).await;
    }

    /// Shutdown (§2.7, D-025): every document saves if dirty, closes its sockets 1001 and
    /// unloads; the apply workers are stopped concurrently (I6), so a save never waits for them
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
                let (reply, answer) = oneshot::channel();
                tx.send(DocCmd::Shutdown { reply }).ok()?;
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
    /// (1013 "Access changed; reconnect", D-079); returns how many. Rust-only.
    pub fn revoke_link(&self, project_id: &str, link_id: &str) -> usize {
        self.inner.presence.revoke_link(project_id, link_id)
    }

    /// Save the project's dirty documents; the caller holds no project guard (L6, §2.6).
    pub async fn flush_project(&self, project_id: &str) {
        let txs = self.matching(Some(project_id), None, false);
        Collab::ask_all(txs, |reply| DocCmd::Flush { held: None, reply }).await;
    }

    /// Save the dirty documents of `path` (a file, or everything under `path + "/"`; the whole
    /// project when `None`) under the caller's project guard (§2.6).
    /// The path is made canonical first (D-073), which also serves the HTTP callers.
    /// D-095 (X6): the documents get the guard itself (weakly): a save writes under it only while
    /// it is held, so a caller dropped mid-flush never leaves a write without the guard.
    pub async fn flush_locked(&self, guard: &Arc<OwnedMutexGuard<()>>, project_id: &str, path: Option<&str>) {
        let path = path.map(canonical_path);
        let txs = self.matching(Some(project_id), path.as_deref(), false);
        let held = Arc::downgrade(guard);
        Collab::ask_all(txs, |reply| DocCmd::Flush { held: Some(held.clone()), reply }).await;
    }

    /// The document's text if it is open and dirty, else `None` (read the disk) (§2.6).
    /// The path is made canonical first (D-073), which also serves the HTTP callers.
    pub async fn live_text(&self, project_id: &str, file_path: &str) -> Option<String> {
        let key = doc_key(project_id, &canonical_path(file_path));
        let tx = lock(&self.inner.registry).get(&key).map(|e| e.tx.clone())?;
        let (reply, answer) = oneshot::channel();
        tx.send(DocCmd::LiveText { reply }).ok()?;
        answer.await.ok().flatten()
    }

    /// Drop the documents of `path` (file or directory; the whole project when `None`) without
    /// saving; their sockets get 1008 "This file was deleted" (§2.6). They leave the registry
    /// first, so a socket opened meanwhile gets a new document.
    /// The path is made canonical first (D-073), which also serves the HTTP callers.
    pub async fn discard(&self, project_id: &str, path: Option<&str>) {
        let path = path.map(canonical_path);
        let txs = self.matching(Some(project_id), path.as_deref(), true);
        Collab::ask_all(txs, |reply| DocCmd::Discard { reply }).await;
    }
}

/// `GET /ws/yjs/{project}/{*file}` (H1, Node's path shape); every other `/ws/*` path stays a
/// 404 (D-009).
pub fn router() -> Router<AppState> {
    Router::new().route("/ws/yjs/{project}/{*file}", axum::routing::get(route::upgrade))
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
