//! Persistence of a document's text, guest caps and history (plan §2.4, L3). Implemented by WS-05.

use base64::Engine;
use sha1::{Digest, Sha1};
use tokio::runtime::Handle;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tokio::sync::Notify;

use super::budget::Budgets;
use crate::db::Db;
use crate::guests::guest_write_limit_error;
use crate::history::{record_edit, record_edit_in_group, RecordEdit};
use crate::locks::ProjectLocks;
use crate::storage::Storage;
use crate::thumbnails::Thumbnails;

// N9 eol hook (D-065, D-903(b)): the doc records `detect_eol` of the raw file when it is built
// and writes `apply_eol(text, eol)` back on save; both come from `crate::line_endings`.
pub use crate::line_endings::{apply_eol, detect_eol, normalize_eol, Eol};

/// SHA-1 of the text, base64url (O2 diskHash).
pub fn text_hash(text: &str) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha1::digest(text.as_bytes()))
}

/// Who holds the project guard during the write.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockMode {
    /// The persist task takes `project_locks.lock(project)` itself.
    Acquire,
    /// The caller already holds it (`Collab::flush_locked`).
    HeldByCaller,
}

#[derive(Debug, Clone)]
pub struct PersistJob {
    pub project_id: String,
    pub file_path: String,
    pub written: String,
    pub owner_is_guest: bool,
    pub lock: LockMode,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PersistResult {
    Written,
    /// L3: 1009, no write.
    OverGuestCap { owner_is_guest: bool },
    /// D-440: over the owner's account quota: no write; every socket closes 1009 with
    /// `crate::quota::QUOTA_CLOSE_REASON`.
    OverQuota,
    /// L3: the cap check threw; skip, stay dirty.
    CapCheckFailed,
    /// L3: 1011, stay dirty.
    WriteFailed { code: String },
}

#[derive(Clone)]
pub struct PersistDeps {
    pub db: Db,
    pub storage: Storage,
    pub locks: ProjectLocks,
    pub thumbnails: Thumbnails,
    pub shutdown: crate::state::Shutdown,
}

/// A short errno-like name for a failed write (logging only).
fn error_code(msg: &str) -> &'static str {
    if msg.contains("Is a directory") {
        "EISDIR"
    } else if msg.contains("Not a directory") {
        "ENOTDIR"
    } else if msg.contains("No space") {
        "ENOSPC"
    } else if msg.contains("denied") {
        "EACCES"
    } else {
        "EIO"
    }
}

/// Whether the project's owner is a guest (ys:129-136). A missing project is not a guest.
async fn is_guest_owned(db: &Db, project_id: &str) -> Result<bool, crate::error::AppError> {
    let id = project_id.to_owned();
    db.call(move |c| {
        let mut st = c.prepare_cached(
            "SELECT u.auth_provider FROM projects p INNER JOIN users u ON u.id = p.owner_id WHERE p.id = ?1",
        )?;
        let mut rows = st.query([id])?;
        Ok(match rows.next()? {
            Some(r) => r.get::<_, String>(0)? == "guest",
            None => false,
        })
    })
    .await
    .map_err(|e| crate::error::AppError::Internal(e.to_string()))
}

/// L3 cap step (ys:182-192): `Ok(Some(owner_is_guest))` when over a cap (the owner is re-checked),
/// `Ok(None)` when the write may go ahead (including an owner who is no longer a guest).
async fn over_guest_caps(deps: &PersistDeps, job: &PersistJob) -> Result<Option<bool>, crate::error::AppError> {
    if !job.owner_is_guest {
        return Ok(None);
    }
    let storage = deps.storage.clone();
    let (p, f, n) = (job.project_id.clone(), job.file_path.clone(), job.written.len() as u64);
    let over = tokio::task::spawn_blocking(move || guest_write_limit_error(&storage, &p, &f, n))
        .await
        .map_err(crate::error::AppError::internal)??;
    if over.is_none() {
        return Ok(None);
    }
    let still_guest = is_guest_owned(&deps.db, &job.project_id).await?;
    Ok(still_guest.then_some(true))
}

/// Write one snapshot (§2.4).
pub async fn run(deps: &PersistDeps, job: PersistJob) -> PersistResult {
    let _guard = match job.lock {
        LockMode::Acquire => Some(deps.locks.lock(&job.project_id).await),
        LockMode::HeldByCaller => None,
    };
    match over_guest_caps(deps, &job).await {
        Err(e) => {
            tracing::error!(
                "Yjs: guest cap check failed; not saving {} in project {} this time: {e}",
                job.file_path,
                job.project_id
            );
            return PersistResult::CapCheckFailed;
        }
        Ok(Some(owner_is_guest)) => {
            tracing::warn!(
                "Yjs: not saving {} in guest project {}: over a guest storage limit",
                job.file_path,
                job.project_id
            );
            return PersistResult::OverGuestCap { owner_is_guest };
        }
        Ok(None) => {}
    }
    // D-440: the account quota and the free-disk guard. Over the quota closes the document like a guest cap;
    // a full disk skips this save (it stays dirty); a failed check logs and saves anyway (the quota protects
    // the disk, not the text).
    match crate::quota::check_save(&deps.db, &deps.storage, &job.project_id, &job.file_path, job.written.len() as u64).await {
        Ok(None) => {}
        Ok(Some(crate::quota::Refusal::Quota { .. })) => {
            tracing::warn!(
                "Yjs: not saving {} in project {}: over the owner's storage quota",
                job.file_path,
                job.project_id
            );
            return PersistResult::OverQuota;
        }
        // check_save never answers ProjectLimit (that is the project-count check).
        Ok(Some(crate::quota::Refusal::ProjectLimit { .. })) => {}
        Ok(Some(crate::quota::Refusal::DiskFull)) => {
            tracing::error!(
                "Yjs: not saving {} in project {} this time: the disk is nearly full",
                job.file_path,
                job.project_id
            );
            return PersistResult::CapCheckFailed;
        }
        Err(e) => tracing::error!(
            "Yjs: quota check failed for {} in project {}; saving anyway: {e}",
            job.file_path,
            job.project_id
        ),
    }
    let storage = deps.storage.clone();
    let (p, f, w) = (job.project_id.clone(), job.file_path.clone(), job.written.clone());
    let wrote = tokio::task::spawn_blocking(move || storage.write_file(&p, &f, w.as_bytes())).await;
    let err = match wrote {
        Ok(Ok(())) => None,
        Ok(Err(e)) => Some(e.to_string()),
        Err(e) => Some(e.to_string()),
    };
    if let Some(msg) = err {
        let code = error_code(&msg).to_owned();
        tracing::error!(
            "Yjs: could not save {:?} in project {} ({code}); closing its sockets",
            job.file_path,
            job.project_id
        );
        return PersistResult::WriteFailed { code };
    }
    deps.thumbnails.notify_project_changed(&job.project_id);
    PersistResult::Written
}

/// O1: a failed owner lookup counts as guest.
pub async fn owner_is_guest_or_unknown(db: &Db, project_id: &str) -> bool {
    match is_guest_owned(db, project_id).await {
        Ok(g) => g,
        Err(e) => {
            tracing::error!("Yjs: owner lookup failed for project {project_id}; assuming a guest owner: {e}");
            true
        }
    }
}

enum HistoryJob {
    Save(RecordEdit),
    Restore(Option<RecordEdit>, RecordEdit, Option<String>),
}

/// D-108.2: at most this many jobs wait per document; a full queue merges new saves. The default of
/// `Limits::history_queue_max` (`YJS_HISTORY_QUEUE_MAX`).
pub const HISTORY_QUEUE_MAX: usize = 64;

/// D-135: the queued jobs' text bytes are bounded too. The default of
/// `Limits::history_queue_max_bytes` (`YJS_HISTORY_QUEUE_MAX_BYTES`).
pub const HISTORY_QUEUE_MAX_BYTES: usize = 64 * 1024 * 1024;

struct HistoryShared {
    /// `Limits::history_queue_max`.
    max: usize,
    /// `Limits::history_queue_max_bytes`.
    max_bytes: usize,
    /// `Limits::history_process_max_bytes` (D-209).
    process_max: usize,
    /// D-209: the queued (and recording) text bytes of all documents; this queue's share is
    /// added when a job is admitted and leaves when it is recorded, dropped or the queue drops.
    process_total: Arc<AtomicUsize>,
    /// Jobs and bytes merged away because a bound was hit (D-135; also logged at WARN).
    merged_jobs: std::sync::atomic::AtomicU64,
    merged_bytes: std::sync::atomic::AtomicU64,
    jobs: Mutex<VecDeque<HistoryJob>>,
    wake: Notify,
    closed: AtomicBool,
    /// Tests: the worker takes one permit before each job.
    #[cfg(test)]
    gate: Mutex<Option<Arc<tokio::sync::Semaphore>>>,
}

/// A compare-exchange loop (`fetch_update` is deprecated and `try_update` is newer than the MSRV).
/// Returns the previous value when `f` accepted it.
fn update_total(total: &AtomicUsize, f: impl Fn(usize) -> Option<usize>) -> Option<usize> {
    let mut cur = total.load(Ordering::SeqCst);
    loop {
        let next = f(cur)?;
        match total.compare_exchange_weak(cur, next, Ordering::SeqCst, Ordering::SeqCst) {
            Ok(prev) => return Some(prev),
            Err(now) => cur = now,
        }
    }
}

/// Subtracts `bytes` from the shared total, never underflowing.
fn release_bytes(total: &AtomicUsize, bytes: usize) {
    let prev = update_total(total, |t| Some(t.saturating_sub(bytes)));
    debug_assert!(prev.is_some_and(|t| t >= bytes), "history total underflow");
}

/// Releases a job's bytes from the shared total when dropped (recorded, or the worker cancelled).
struct Held(Arc<AtomicUsize>, usize);

impl Drop for Held {
    fn drop(&mut self) {
        release_bytes(&self.0, self.1);
    }
}

impl Drop for HistoryShared {
    /// The queue is gone with its document: what is still queued leaves the total.
    fn drop(&mut self) {
        let left: usize = self.jobs.get_mut().map_or(0, |j| j.iter().map(job_bytes).sum());
        release_bytes(&self.process_total, left);
    }
}

/// A document's history writes, recorded strictly in order (§2.4, C6).
#[derive(Clone)]
pub struct HistoryQueue {
    shared: Arc<HistoryShared>,
    _guard: Arc<HistoryGuard>,
}

/// Stops the worker once every queue handle is gone (it drains what is queued first).
struct HistoryGuard(Arc<HistoryShared>);

impl Drop for HistoryGuard {
    fn drop(&mut self) {
        self.0.closed.store(true, Ordering::SeqCst);
        self.0.wake.notify_one();
    }
}

/// `later` follows `first` on the same document: the old text of the first, the new text of the last.
fn merge_saves(first: &mut RecordEdit, later: RecordEdit) {
    for f in later.files {
        match first.files.iter_mut().find(|g| g.path == f.path) {
            Some(g) => g.new_content = f.new_content,
            None => first.files.push(f),
        }
    }
    if later.summary.is_some() {
        first.summary = later.summary;
    }
    first.new_group |= later.new_group;
}

/// The text bytes a queued edit holds.
fn edit_bytes(e: &RecordEdit) -> usize {
    e.files
        .iter()
        .map(|f| f.old_content.as_ref().map_or(0, String::len) + f.new_content.as_ref().map_or(0, String::len))
        .sum()
}

/// The text bytes a queued job holds (a restore holds up to four copies, D-135).
fn job_bytes(j: &HistoryJob) -> usize {
    match j {
        HistoryJob::Save(e) => edit_bytes(e),
        HistoryJob::Restore(u, r, _) => u.as_ref().map_or(0, edit_bytes) + edit_bytes(r),
    }
}

/// One `record_edit` on a blocking thread, so a large diff never holds a runtime worker. Its
/// time goes to the process bucket (D-108.2).
async fn record(db: &Db, handle: &Handle, budgets: &Budgets, edit: RecordEdit, what: &str) {
    record_grouped(db, handle, budgets, edit, None, what).await
}

/// D-204: `record`, into the given History group when there is one.
async fn record_in_group(db: &Db, handle: &Handle, budgets: &Budgets, edit: RecordEdit, group: String, what: &str) {
    record_grouped(db, handle, budgets, edit, Some(group), what).await
}

async fn record_grouped(db: &Db, handle: &Handle, budgets: &Budgets, edit: RecordEdit, group: Option<String>, what: &str) {
    let (db, h) = (db.clone(), handle.clone());
    let project = edit.project_id.clone();
    let started = Instant::now();
    let res = tokio::task::spawn_blocking(move || h.block_on(async move {
            match group {
                Some(g) => record_edit_in_group(&db, edit, g).await,
                None => record_edit(&db, edit).await,
            }
        })).await;
    budgets.charge_rebuild(None, started.elapsed().as_secs_f64() * 1000.0);
    match res {
        Ok(Ok(())) => {}
        Ok(Err(e)) => tracing::error!("Failed to record {what} history in project {project}: {e}"),
        Err(e) => tracing::error!("Failed to record {what} history in project {project}: {e}"),
    }
}

impl HistoryQueue {
    pub fn new(db: Db, handle: Handle, budgets: Budgets) -> HistoryQueue {
        HistoryQueue::with_max(db, handle, budgets, HISTORY_QUEUE_MAX)
    }

    /// A queue holding at most `max` jobs (`YJS_HISTORY_QUEUE_MAX`).
    pub fn with_max(db: Db, handle: Handle, budgets: Budgets, max: usize) -> HistoryQueue {
        HistoryQueue::with_limits(
            db,
            handle,
            budgets,
            max,
            HISTORY_QUEUE_MAX_BYTES,
            usize::MAX,
            Arc::new(AtomicUsize::new(0)),
        )
    }

    /// A queue holding at most `max` jobs and `max_bytes` bytes of queued text, and counting its
    /// bytes in `process_total`, which may not pass `process_max` (D-209).
    pub fn with_limits(
        db: Db,
        handle: Handle,
        budgets: Budgets,
        max: usize,
        max_bytes: usize,
        process_max: usize,
        process_total: Arc<AtomicUsize>,
    ) -> HistoryQueue {
        let shared = Arc::new(HistoryShared {
            max: max.max(1),
            max_bytes,
            process_max,
            process_total,
            merged_jobs: Default::default(),
            merged_bytes: Default::default(),
            jobs: Mutex::new(VecDeque::new()),
            wake: Notify::new(),
            closed: AtomicBool::new(false),
            #[cfg(test)]
            gate: Mutex::new(None),
        });
        let (sh, h) = (shared.clone(), handle.clone());
        handle.spawn(async move {
            loop {
                #[cfg(test)]
                {
                    let gate = sh.gate.lock().unwrap().clone();
                    if let Some(g) = gate {
                        if let Ok(p) = g.acquire().await {
                            p.forget();
                        }
                    }
                }
                let job = sh.jobs.lock().unwrap().pop_front();
                let Some(job) = job else {
                    if sh.closed.load(Ordering::SeqCst) {
                        break;
                    }
                    sh.wake.notified().await;
                    continue;
                };
                let _held = Held(sh.process_total.clone(), job_bytes(&job));
                match job {
                    HistoryJob::Save(e) => record(&db, &h, &budgets, e, "edit").await,
                    HistoryJob::Restore(unsaved, restore, group) => {
                        // One after the other, so the entries are stored in this order.
                        if let Some(u) = unsaved {
                            record(&db, &h, &budgets, u, "edit").await;
                        }
                        match group {
                            Some(g) => record_in_group(&db, &h, &budgets, restore, g, "restore").await,
                            None => record(&db, &h, &budgets, restore, "restore").await,
                        }
                    }
                }
            }
        });
        HistoryQueue { _guard: Arc::new(HistoryGuard(shared.clone())), shared }
    }

    /// Queue a job. When that would pass the job or byte bound, it merges into the nearest queued
    /// job of its kind from the back (a save into a save, a restore into a restore: earliest
    /// "before", latest "after") and the merge is logged at WARN (D-135). With no job of its
    /// kind to merge into it is queued, so the queue passes a bound by at most one job.
    fn push(&self, job: HistoryJob) {
        let doc = match &job {
            HistoryJob::Save(e) | HistoryJob::Restore(_, e, _) => {
                format!("{}:{}", e.project_id, e.files.first().map_or("", |f| f.path.as_str()))
            }
        };
        let jb = job_bytes(&job);
        {
            let mut jobs = self.shared.jobs.lock().unwrap();
            let queued: usize = jobs.iter().map(job_bytes).sum();
            // D-209: reserve the bytes in the process total when they fit.
            let process = self.shared.process_max;
            let reserved = update_total(&self.shared.process_total, |t| {
                t.checked_add(jb).filter(|n| *n <= process)
            })
            .is_some();
            let doc_full = jobs.len() >= self.shared.max || queued + jb > self.shared.max_bytes;
            if doc_full || !reserved {
                let pos = jobs.iter().rposition(|j| {
                    matches!((j, &job), (HistoryJob::Save(_), HistoryJob::Save(_)) | (HistoryJob::Restore(..), HistoryJob::Restore(..)))
                });
                if let Some(i) = pos {
                    let before = job_bytes(&jobs[i]);
                    match (&mut jobs[i], job) {
                        (HistoryJob::Save(first), HistoryJob::Save(later)) => merge_saves(first, later),
                        (HistoryJob::Restore(fu, fr, fg), HistoryJob::Restore(lu, lr, lg)) => {
                            // D-204: the coalesced job keeps the later job's group.
                            *fg = lg;
                            match (fu.as_mut(), lu) {
                                (Some(a), Some(b)) => merge_saves(a, b),
                                (None, Some(b)) => *fu = Some(b),
                                _ => {}
                            }
                            merge_saves(fr, lr);
                        }
                        _ => unreachable!(),
                    }
                    // The total follows what the queue now holds: undo the reservation, apply the delta.
                    let after = job_bytes(&jobs[i]);
                    if reserved {
                        release_bytes(&self.shared.process_total, jb);
                    }
                    if after >= before {
                        self.shared.process_total.fetch_add(after - before, Ordering::SeqCst);
                    } else {
                        release_bytes(&self.shared.process_total, before - after);
                    }
                    self.shared.merged_jobs.fetch_add(1, Ordering::SeqCst);
                    self.shared.merged_bytes.fetch_add(jb as u64, Ordering::SeqCst);
                    tracing::warn!(
                        "History queue of {doc} is full ({} jobs, {queued} bytes queued): merged away 1 job ({jb} bytes)",
                        jobs.len()
                    );
                    return;
                }
                if !reserved {
                    let kind = if matches!(job, HistoryJob::Save(_)) { "save" } else { "restore" };
                    tracing::warn!("History queue over the process byte bound: dropped a {kind} of {doc} ({jb} bytes)");
                    return;
                }
            }
            jobs.push_back(job);
        }
        self.shared.wake.notify_one();
    }

    /// Queue the history of a save that changed the text.
    pub fn save(&self, edit: RecordEdit) {
        self.push(HistoryJob::Save(edit));
    }

    /// Queue a restore: the unsaved part by the first editor (if any), then the restore.
    pub fn restore(&self, unsaved: Option<RecordEdit>, restore: RecordEdit, group: Option<String>) {
        self.push(HistoryJob::Restore(unsaved, restore, group));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use crate::guests::{GUEST_MAX_FILE_BYTES, GUEST_MAX_PROJECT_BYTES};
    use crate::history::{DiffType, EditSource, FileChange};
    use crate::state::AppState;

    fn setup(provider: &str) -> (tempfile::TempDir, AppState) {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().to_string_lossy().into_owned();
        let st = AppState::new(Config::from_lookup(move |k| (k == "DATA_DIR").then(|| data.clone())).unwrap()).unwrap();
        let prov = provider.to_owned();
        st.db
            .call_blocking(move |c| {
                c.execute(
                    "INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('u', ?1, 'u', 'U')",
                    [prov],
                )?;
                c.execute("INSERT INTO projects (id, name, owner_id) VALUES ('p', 'P', 'u')", [])?;
                Ok(())
            })
            .unwrap();
        st.storage.ensure_project_dir("p").unwrap();
        (dir, st)
    }

    fn deps(st: &AppState) -> PersistDeps {
        PersistDeps {
            db: st.db.clone(),
            storage: st.storage.clone(),
            locks: st.project_locks.clone(),
            thumbnails: st.thumbnails.clone(),
            shutdown: st.shutdown.clone(),
        }
    }

    fn job(path: &str, text: String, guest: bool) -> PersistJob {
        PersistJob {
            project_id: "p".into(),
            file_path: path.into(),
            written: text,
            owner_is_guest: guest,
            lock: LockMode::Acquire,
        }
    }

    #[test]
    fn normalise_and_hash_vectors() {
        assert_eq!(normalize_eol("a\r\nb\rc\n\r\n\r\rd"), "a\nb\nc\n\n\n\nd");
        assert_eq!(normalize_eol("plain"), "plain");
        assert_eq!(text_hash(""), "2jmj7l5rSw0yVb_vlWAYkK_YBwk");
        assert_eq!(text_hash("abc"), "qZk-NkcGgWq6PiVxeFDCbJzQ2J0");
        assert_eq!(detect_eol("a\r\nb"), Eol::Crlf);
        assert_eq!(detect_eol("a\nb"), Eol::Lf);
        assert_eq!(apply_eol("a\nb", Eol::Lf), "a\nb");
        assert_eq!(apply_eol("a\nb", Eol::Crlf), "a\r\nb");
    }

    #[tokio::test]
    async fn file_cap_exact_and_one_over() {
        let (_d, st) = setup("guest");
        let d = deps(&st);
        let at = "a".repeat(GUEST_MAX_FILE_BYTES as usize);
        assert_eq!(run(&d, job("a.typ", at, true)).await, PersistResult::Written);
        assert_eq!(st.storage.file_size("p", "a.typ").unwrap(), Some(GUEST_MAX_FILE_BYTES));
        let over = "a".repeat(GUEST_MAX_FILE_BYTES as usize + 1);
        assert_eq!(run(&d, job("b.typ", over, true)).await, PersistResult::OverGuestCap { owner_is_guest: true });
        assert_eq!(st.storage.file_size("p", "b.typ").unwrap(), None);
        // The owner is not a guest: no cap applies.
        let big = "a".repeat(GUEST_MAX_FILE_BYTES as usize + 1);
        assert_eq!(run(&d, job("c.typ", big, false)).await, PersistResult::Written);
    }

    #[tokio::test]
    async fn project_cap_counts_old_file_out() {
        let (_d, st) = setup("guest");
        let d = deps(&st);
        let m = GUEST_MAX_FILE_BYTES as usize;
        for i in 0..3 {
            st.storage.write_file("p", &format!("f{i}.bin"), &vec![0u8; m]).unwrap();
        }
        st.storage.write_file("p", "last.typ", &vec![b'x'; m - 10]).unwrap();
        // Replacing the last file with a full-size one: 20 MiB exactly.
        let full = "y".repeat(m);
        assert_eq!(GUEST_MAX_PROJECT_BYTES, 4 * GUEST_MAX_FILE_BYTES);
        assert_eq!(run(&d, job("last.typ", full.clone(), true)).await, PersistResult::Written);
        // A new file does not fit; one byte more than the replaced one neither.
        assert_eq!(run(&d, job("new.typ", "z".into(), true)).await, PersistResult::OverGuestCap { owner_is_guest: true });
        assert_eq!(st.storage.file_size("p", "new.typ").unwrap(), None);
        assert_eq!(run(&d, job("last.typ", full, true)).await, PersistResult::Written);
    }

    #[tokio::test]
    async fn account_quota_on_saves() {
        let (dir, st) = setup("local");
        let mut d = deps(&st);
        // SWARM-PATCH(EF2): D-444 costs a text save twice plus a block for a new file, and a save is never
        // refused by the disk guard; the numbers and the last expectation follow that (EF3 owns this test).
        d.storage = st.storage.clone().with_quota(crate::quota::Quota::new(20_000, 0, 0, dir.path()));
        assert_eq!(run(&d, job("a.typ", "x".repeat(3000), false)).await, PersistResult::Written);
        assert_eq!(run(&d, job("b.typ", "y".repeat(8000), false)).await, PersistResult::OverQuota);
        assert_eq!(st.storage.file_size("p", "b.typ").unwrap(), None);
        assert_eq!(run(&d, job("a.typ", "x".repeat(500), false)).await, PersistResult::Written);
        assert_eq!(run(&d, job("b.typ", "y".repeat(200), false)).await, PersistResult::Written);
        d.storage = st.storage.clone().with_quota(crate::quota::Quota::new(0, u64::MAX / 2, 0, dir.path()));
        assert_eq!(run(&d, job("c.typ", "z".into(), false)).await, PersistResult::Written);
        assert_eq!(run(&d, job("a.typ", "x".into(), false)).await, PersistResult::Written);
    }

    #[tokio::test]
    async fn owner_is_rechecked_when_over_cap() {
        let (_d, st) = setup("github");
        let d = deps(&st);
        // The cached answer says guest but the owner signed in: the save goes through.
        let big = "a".repeat(GUEST_MAX_FILE_BYTES as usize + 1);
        assert_eq!(run(&d, job("a.typ", big, true)).await, PersistResult::Written);
        assert!(!owner_is_guest_or_unknown(&st.db, "p").await);
        assert!(!owner_is_guest_or_unknown(&st.db, "missing").await);
        let (_d2, g) = setup("guest");
        assert!(owner_is_guest_or_unknown(&g.db, "p").await);
        // A failing lookup counts as guest (O1), and a failing cap check skips the save.
        st.db.call_blocking(|c| Ok(c.execute_batch("DROP TABLE projects")?)).unwrap_or(());
        assert!(owner_is_guest_or_unknown(&st.db, "p").await);
        let big = "a".repeat(GUEST_MAX_FILE_BYTES as usize + 1);
        assert_eq!(run(&d, job("b.typ", big, true)).await, PersistResult::CapCheckFailed);
        assert_eq!(st.storage.file_size("p", "b.typ").unwrap(), None);
    }

    #[tokio::test]
    async fn write_failure_reports_code() {
        let (_d, st) = setup("github");
        let d = deps(&st);
        st.storage.create_dir("p", "folder.typ").unwrap();
        match run(&d, job("folder.typ", "x".into(), false)).await {
            PersistResult::WriteFailed { code } => assert!(!code.is_empty()),
            other => panic!("{other:?}"),
        }
    }

    #[tokio::test]
    async fn held_by_caller_does_not_take_the_lock() {
        let (_d, st) = setup("github");
        let d = deps(&st);
        let _g = st.project_locks.lock("p").await;
        let mut j = job("a.typ", "x".into(), false);
        j.lock = LockMode::HeldByCaller;
        assert_eq!(run(&d, j).await, PersistResult::Written);
    }

    fn change(old: &str, new: &str) -> RecordEdit {
        RecordEdit {
            project_id: "p".into(),
            user_id: Some("u".into()),
            source: EditSource::Edit,
            files: vec![FileChange {
                path: "a.typ".into(),
                diff_type: DiffType::Modify,
                old_content: Some(old.into()),
                new_content: Some(new.into()),
            }],
            summary: None,
            new_group: false,
        }
    }

    #[tokio::test]
    async fn history_rows_in_order() {
        let (_d, st) = setup("github");
        let q = HistoryQueue::new(st.db.clone(), Handle::current(), Budgets::default());
        q.save(change("one\n", "two\n"));
        q.restore(Some(change("two\n", "three\n")), change("three\n", "four\n"), None);
        q.save(change("four\n", "five\n"));
        let mut diffs = Vec::new();
        for _ in 0..200 {
            diffs = st
                .db
                .call(|c| {
                    let mut s = c.prepare("SELECT unified_diff FROM edit_history_files ORDER BY rowid")?;
                    let v = s.query_map([], |r| r.get::<_, Option<String>>(0))?.collect::<Result<Vec<_>, _>>()?;
                    Ok(v)
                })
                .await
                .unwrap();
            if diffs.len() == 4 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        let want = ["+two", "+three", "+four", "+five"];
        assert_eq!(diffs.len(), 4);
        for (d, w) in diffs.iter().zip(want) {
            assert!(d.as_deref().unwrap().contains(w), "{d:?} lacks {w}");
        }
    }

    fn queued_saves(q: &HistoryQueue) -> Vec<RecordEdit> {
        q.shared
            .jobs
            .lock()
            .unwrap()
            .iter()
            .filter_map(|j| match j {
                HistoryJob::Save(e) => Some(e.clone()),
                HistoryJob::Restore(..) => None,
            })
            .collect()
    }

    fn gated(st: &AppState, budgets: Budgets) -> (HistoryQueue, Arc<tokio::sync::Semaphore>) {
        let q = HistoryQueue::new(st.db.clone(), Handle::current(), budgets);
        let gate = Arc::new(tokio::sync::Semaphore::new(0));
        *q.shared.gate.lock().unwrap() = Some(gate.clone());
        (q, gate)
    }

    async fn history_rows(st: &AppState) -> Vec<String> {
        st.db
            .call(|c| {
                let mut s = c.prepare("SELECT unified_diff FROM edit_history_files ORDER BY rowid")?;
                let v = s.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
                Ok(v)
            })
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn r4_h1_a_thousand_saves_behind_a_blocked_recorder_leave_at_most_64_jobs() {
        let (_d, st) = setup("github");
        let (q, gate) = gated(&st, Budgets::default());
        for i in 0..1000 {
            q.save(change(&format!("t{i}\n"), &format!("t{}\n", i + 1)));
        }
        let saves = queued_saves(&q);
        assert!(saves.len() <= HISTORY_QUEUE_MAX, "{} jobs", saves.len());
        let last = saves.last().unwrap().files[0].new_content.clone();
        assert_eq!(last.as_deref(), Some("t1000\n"));
        // The merged job keeps the first old text it merged.
        assert_eq!(saves[HISTORY_QUEUE_MAX - 1].files[0].old_content.as_deref(), Some("t63\n"));
        gate.add_permits(10_000);
        for _ in 0..200 {
            if history_rows(&st).await.len() == HISTORY_QUEUE_MAX {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        assert_eq!(history_rows(&st).await.len(), HISTORY_QUEUE_MAX);
    }

    #[tokio::test]
    async fn r4_h1_a_restore_is_never_merged_into_a_save() {
        // D-135: a full queue merges a save into the nearest queued save, never into a restore.
        let (_d, st) = setup("github");
        let (q, _gate) = gated(&st, Budgets::default());
        for i in 0..HISTORY_QUEUE_MAX {
            q.save(change(&format!("t{i}\n"), &format!("t{}\n", i + 1)));
        }
        q.restore(None, change("x\n", "y\n"), None);
        q.save(change("y\n", "z\n"));
        let jobs = q.shared.jobs.lock().unwrap();
        assert_eq!(jobs.len(), HISTORY_QUEUE_MAX + 1);
        assert!(matches!(jobs[HISTORY_QUEUE_MAX], HistoryJob::Restore(None, _, _)));
        match &jobs[HISTORY_QUEUE_MAX - 1] {
            HistoryJob::Save(e) => assert_eq!(e.files[0].new_content.as_deref(), Some("z\n")),
            HistoryJob::Restore(..) => panic!(),
        }
    }

    fn shared_queue(st: &AppState, max: usize, total: &Arc<AtomicUsize>) -> (HistoryQueue, Arc<tokio::sync::Semaphore>) {
        let q = HistoryQueue::with_limits(
            st.db.clone(),
            Handle::current(),
            Budgets::default(),
            HISTORY_QUEUE_MAX,
            HISTORY_QUEUE_MAX_BYTES,
            max,
            total.clone(),
        );
        let gate = Arc::new(tokio::sync::Semaphore::new(0));
        *q.shared.gate.lock().unwrap() = Some(gate.clone());
        (q, gate)
    }

    async fn wait_total(total: &AtomicUsize, want: usize) {
        for _ in 0..200 {
            if total.load(Ordering::SeqCst) == want {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        assert_eq!(total.load(Ordering::SeqCst), want);
    }

    #[tokio::test]
    async fn d209_a_full_process_total_merges_or_drops_and_returns_to_zero() {
        let (_d, st) = setup("github");
        let total = Arc::new(AtomicUsize::new(0));
        // Each change("aaaa", "bbbb") holds 8 bytes; the process cap is 20.
        let (q1, g1) = shared_queue(&st, 20, &total);
        let (q2, g2) = shared_queue(&st, 20, &total);
        q1.save(change("aaaa", "bbbb"));
        q2.save(change("aaaa", "bbbb"));
        assert_eq!(total.load(Ordering::SeqCst), 16);
        // 16 + 8 > 20: the second save of q1 merges into its queued save instead of queueing.
        q1.save(change("bbbb", "cccc"));
        assert_eq!(q1.shared.jobs.lock().unwrap().len(), 1);
        assert_eq!(total.load(Ordering::SeqCst), 16);
        assert_eq!(queued_saves(&q1)[0].files[0].new_content.as_deref(), Some("cccc"));
        // A restore has no restore to merge into: dropped, and the total is unchanged.
        q2.restore(None, change("aaaa", "bbbb"), None);
        assert_eq!(q2.shared.jobs.lock().unwrap().len(), 1);
        assert_eq!(total.load(Ordering::SeqCst), 16);
        // After the first queue is dropped and drains, its bytes are back.
        drop(q1);
        g1.add_permits(10_000);
        wait_total(&total, 8).await;
        g2.add_permits(10_000);
        wait_total(&total, 0).await;
        assert_eq!(history_rows(&st).await.len(), 2);
    }

    #[tokio::test]
    async fn d209_a_save_with_nothing_to_merge_into_is_dropped_when_the_process_is_full() {
        let (_d, st) = setup("github");
        let total = Arc::new(AtomicUsize::new(0));
        let (q1, _g1) = shared_queue(&st, 10, &total);
        let (q2, g2) = shared_queue(&st, 10, &total);
        q1.save(change("aaaa", "bbbb"));
        q2.save(change("aaaa", "bbbb"));
        assert_eq!(q2.shared.jobs.lock().unwrap().len(), 0);
        assert_eq!(total.load(Ordering::SeqCst), 8);
        g2.add_permits(10);
        assert_eq!(total.load(Ordering::SeqCst), 8);
    }

    #[test]
    fn d209_the_ledger_counts_the_history_bytes() {
        let l = crate::ws::ceilings::MemoryLedger::new(1000);
        let before = l.total();
        l.history_total().fetch_add(300, Ordering::SeqCst);
        assert_eq!(l.total(), before + 300);
        l.history_total().fetch_add(800, Ordering::SeqCst);
        assert!(l.over_budget());
        // Never a reason for a document to refuse growth.
        l.set(1, 10);
        assert!(!l.refuses_growth(1));
    }

    #[tokio::test]
    async fn r4_h1_the_record_time_is_charged_to_the_process_bucket() {
        let (_d, st) = setup("github");
        let mut l = crate::ws::limits::Limits::from_config(&Config::from_lookup(|_| None).unwrap());
        l.process_capacity_ms = 100.0;
        l.process_refill_ms = 0.0;
        let b = Budgets::with_clock(&l, || 0.0);
        let q = HistoryQueue::new(st.db.clone(), Handle::current(), b.clone());
        q.save(change("one\n", "two\n"));
        for _ in 0..200 {
            if !history_rows(&st).await.is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        // Spend all but 10 ns of the capacity as an identity: the process bucket is below zero
        // only if the record's own time was charged to it too (the clock is frozen: no refill).
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        b.charge_rebuild(Some("user:probe"), 99.99999);
        assert!(b.overloaded_for("user:probe"), "the diff time was not charged");
    }
}
