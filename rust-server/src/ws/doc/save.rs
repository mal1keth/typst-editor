//! A document actor's saves (plan §2.4, L2-L4): `persistDoc` (ys:430-518) through
//! `persist::run`, `flushProjectDocs` (ys:580-595) for one document, and the history entries.

use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use futures_util::FutureExt;
use tokio::sync::oneshot;

use super::super::persist::{self, LockMode, PersistDeps, PersistJob, PersistResult};
use super::super::protocol::{self as proto, CLOSE_INTERNAL, CLOSE_TOO_BIG};
use super::super::types::DocCmd;
use super::{Actor, Ending, FlushWaiter, InFlight, Phase};
use crate::history::{DiffType, EditSource, FileChange, RecordEdit};

impl Actor {
    // ── Persistence (§2.4) ─────────────────────────────────────────────

    /// Snapshot the document and spawn `persist::run` (ys:430-518). The task holds the project
    /// guard itself (Acquire) or relies on the flush caller's (HeldByCaller).
    pub(super) fn start_persist(&mut self, lock: LockMode, waiters: Vec<FlushWaiter>) {
        let tx = self.own.clone();
        if let Some((_, h)) = self.save_due.take() {
            h.abort();
        }
        self.pending_save = false;
        let text = self.current_text();
        let job_id = self.next_job;
        self.next_job += 1;
        let job = PersistJob {
            project_id: self.env.project_id.clone(),
            file_path: self.env.file_path.clone(),
            written: persist::apply_eol(&text, self.eol).into_owned(),
            owner_is_guest: self.owner_is_guest,
            lock: LockMode::HeldByCaller,
        };
        let (cancel_tx, cancel_rx) = oneshot::channel::<()>();
        let deps = self.env.persist.clone();
        let (project_id, file_path) = (job.project_id.clone(), job.file_path.clone());
        // D-084 (amends D-076 amended): once shutdown starts (at a Shutdown ending: from the
        // start), the guard is awaited at most `shutdown_guard_wait`, whatever the ending (Live,
        // Gc, Reset, Compact); past it the text goes to a recovery file, never the live file.
        let ending_shutdown = matches!(self.phase, Phase::Unloading { why: Ending::Shutdown, .. });
        let shutdown = self.env.persist.shutdown.clone();
        let guard_wait = self.env.limits.shutdown_guard_wait;
        let recovered = Arc::new(AtomicBool::new(false));
        let recovered_task = recovered.clone();
        #[cfg(test)]
        let hook_project = project_id.clone();
        self.env.handle.spawn(async move {
            let work = async move {
                let r = match lock {
                LockMode::HeldByCaller => persist::run(&deps, job).await,
                LockMode::Acquire => {
                    let wait = async move {
                        if !ending_shutdown {
                            shutdown.wait().await;
                        }
                        tokio::time::sleep(guard_wait).await;
                    };
                    let guard = tokio::select! {
                        biased;
                        _ = cancel_rx => Guard::Cancelled,
                        g = deps.locks.lock(&job.project_id) => Guard::Held(g),
                        _ = wait => Guard::TimedOut,
                    };
                    match guard {
                        // Cancelled before it got the guard: nothing written, stay dirty.
                        Guard::Cancelled => PersistResult::CapCheckFailed,
                        Guard::Held(g) => {
                            let r = persist::run(&deps, job).await;
                            drop(g);
                            r
                        }
                        Guard::TimedOut => {
                            if write_recovery(&deps, job, guard_wait).await {
                                recovered_task.store(true, Ordering::SeqCst);
                            }
                            // The live file is not written: no ack, no history.
                            PersistResult::CapCheckFailed
                        }
                    }
                }
                };
                #[cfg(test)]
                tests_hook::after_save(&hook_project, &r);
                r
            };
            // A panic inside the save must not leave the actor waiting for it (ws-review:563,
            // Node's "never throw" in its save timer): one log line, the document stays dirty, and
            // the next save writes again.
            let result = match AssertUnwindSafe(work).catch_unwind().await {
                Ok(r) => r,
                Err(_) => {
                    tracing::error!(
                        "Yjs: saving {file_path:?} in project {project_id} failed unexpectedly; the next save tries again"
                    );
                    PersistResult::CapCheckFailed
                }
            };
            let _ = tx.send(DocCmd::PersistDone { job: job_id, result });
        });
        self.inflight = Some(InFlight {
            job: job_id,
            version: self.version,
            old: self.previous_content.clone(),
            epoch: self.epoch,
            text,
            seqs: self.applied_seqs.clone(),
            editors: self.recent_editors.iter().map(|u| u.user_id.clone()).collect(),
            first_editor: self.recent_editors.first().map(|u| u.user_id.clone()),
            edited_after: Vec::new(),
            lock,
            cancel: Some(cancel_tx),
            cancelled: false,
            recovered,
            waiters,
        });
    }

    pub(super) fn persist_done(&mut self, job: u64, result: PersistResult) {
        if self.inflight.as_ref().is_none_or(|f| f.job != job) {
            return;
        }
        let Some(f) = self.inflight.take() else { return };
        if f.recovered.load(Ordering::SeqCst) {
            // This version is in a recovery file: the final save need not write it again.
            self.recovered_version = Some(f.version);
        }
        if f.cancelled && result == PersistResult::CapCheckFailed {
            // Cancelled for a flush under the caller's guard: that flush writes instead.
            self.pending_flush.extend(f.waiters);
            return self.next_persist();
        }
        match result {
            PersistResult::Written => self.written(&f),
            PersistResult::OverGuestCap { owner_is_guest } => {
                // Not written; not retried by the GC's final save (ys:449-458).
                self.owner_is_guest = owner_is_guest;
                self.dirty = self.version != f.version;
                self.disk_behind = true;
                self.close_all(CLOSE_TOO_BIG, proto::DOC_TOO_LARGE);
            }
            // Skipped; stays dirty, so the next save (a later edit, or the GC) tries again.
            PersistResult::CapCheckFailed => {}
            // Stays dirty, so the GC's final save tries once more (ys:460-472).
            PersistResult::WriteFailed { .. } => self.close_all(CLOSE_INTERNAL, proto::SAVE_FAILED),
        }
        for (_, w) in f.waiters {
            let _ = w.send(());
        }
        self.next_persist();
    }

    /// L3's success path (ys:474-517): diskHash, acks, `saved` to every socket, history.
    fn written(&mut self, f: &InFlight) {
        self.disk_hash = Some(persist::text_hash(&f.text));
        // The current seqs if nothing changed since the snapshot: they describe the text written.
        let acked = if self.version == f.version { self.applied_seqs.clone() } else { f.seqs.clone() };
        {
            let mut saved = self.lock_saved();
            for (session, seq) in &acked {
                saved.record(&self.key, session, *seq);
            }
        }
        // A session with no open socket is in savedSeqs now; nothing here needs it any more.
        let conns = &self.conns;
        self.applied_seqs.retain(|(k, v)| {
            conns.iter().any(|c| &c.seq_key == k) || !acked.iter().any(|(ak, av)| ak == k && av == v)
        });
        for i in 0..self.conns.len() {
            let seq = acked.iter().find(|(k, _)| *k == self.conns[i].seq_key).map(|(_, v)| *v);
            let msg = proto::saved_msg(&self.lineage, self.disk_hash.as_deref(), seq);
            self.send(i, &Arc::from(msg));
        }
        // A restore while this save ran recorded the unsaved text itself (record_restore).
        if f.epoch == self.epoch {
            if f.old != f.text && !f.editors.is_empty() {
                self.history.save(self.edit(f.first_editor.clone(), &f.old, &f.text, None, false));
            }
            self.previous_content = f.text.clone();
        }
        // I7 (ys:513, clear at write): only those who edited while this save ran stay, in order.
        let mut kept = Vec::with_capacity(f.edited_after.len());
        for id in &f.edited_after {
            if let Some(k) = self.recent_editors.iter().position(|u| &u.user_id == id) {
                kept.push(self.recent_editors.swap_remove(k));
            }
        }
        self.recent_editors = kept;
        self.dirty = self.version != f.version;
        self.disk_behind = false;
    }

    /// The next save to run, if any, or the end of an unload.
    pub(super) fn next_persist(&mut self) {
        if self.inflight.is_some() || self.done {
            return;
        }
        if !self.pending_flush.is_empty() {
            let waiters = std::mem::take(&mut self.pending_flush);
            if self.dirty {
                let held = waiters.iter().any(|(h, _)| *h);
                let lock = if held { LockMode::HeldByCaller } else { LockMode::Acquire };
                return self.start_persist(lock, waiters);
            }
            for (_, w) in waiters {
                let _ = w.send(());
            }
        }
        if let Phase::Unloading { why, final_due: true } = self.phase {
            self.phase = Phase::Unloading { why, final_due: false };
            // A reset saves even a clean document (PY:540-552).
            let recovered = self.recovered_version == Some(self.version);
            if (self.dirty && !recovered) || why == Ending::Reset {
                return self.start_persist(LockMode::Acquire, Vec::new());
            }
        }
        if std::mem::take(&mut self.pending_save) && self.phase == Phase::Live && self.dirty {
            return self.start_persist(LockMode::Acquire, Vec::new());
        }
        if let Phase::Unloading { why, final_due: false } = self.phase {
            self.finish(why);
        }
    }

    /// `flushProjectDocs` (ys:580-595) for one document; answered once the save is done.
    pub(super) fn flush(&mut self, lock_held: bool, reply: oneshot::Sender<()>) {
        if let Some(f) = self.inflight.as_mut() {
            // A save waiting for the guard the caller holds would wait forever: cancel it.
            if lock_held && f.lock == LockMode::Acquire && !f.cancelled {
                f.cancelled = true;
                if let Some(c) = f.cancel.take() {
                    let _ = c.send(());
                }
            }
            self.pending_flush.push((lock_held, reply));
            return;
        }
        if !self.dirty {
            let _ = reply.send(());
            return;
        }
        let lock = if lock_held { LockMode::HeldByCaller } else { LockMode::Acquire };
        self.start_persist(lock, vec![(lock_held, reply)]);
    }

    /// A history entry by `user_id` for this file (ys:494-509, :534-560).
    pub(super) fn edit(&self, user_id: Option<String>, old: &str, new: &str, summary: Option<&str>, new_group: bool) -> RecordEdit {
        RecordEdit {
            project_id: self.env.project_id.clone(),
            user_id,
            source: EditSource::Edit,
            files: vec![FileChange {
                path: self.env.file_path.clone(),
                diff_type: DiffType::Modify,
                old_content: Some(old.to_owned()),
                new_content: Some(new.to_owned()),
            }],
            summary: summary.map(str::to_owned),
            new_group,
        }
    }
}

// ── Recovery files (D-076 amended) ──────────────────────────────────

/// How a guarded save's wait for the project guard ended.
enum Guard {
    Held(tokio::sync::OwnedMutexGuard<()>),
    Cancelled,
    TimedOut,
}

/// The shutdown save could not take the guard in `waited`: the text goes to a recovery file
/// (one WARN line), the live file is left alone. Whether the recovery file was written.
async fn write_recovery(deps: &PersistDeps, job: PersistJob, waited: std::time::Duration) -> bool {
    let data_dir = deps.storage.data_dir().to_path_buf();
    let (project_id, file_path) = (job.project_id.clone(), job.file_path.clone());
    let text = job.written;
    let r = tokio::task::spawn_blocking(move || write_recovery_file(&data_dir, &job.project_id, &job.file_path, &text)).await;
    match r {
        Ok(Ok(path)) => {
            tracing::warn!(
                "Yjs: shutdown could not take the guard of project {project_id} within {} ms; unsaved edits of {file_path:?} written to recovery file {} (the live file is unchanged)",
                waited.as_millis(),
                path.display()
            );
            true
        }
        Ok(Err(e)) => {
            tracing::error!(
                "Yjs: shutdown could not take the guard of project {project_id}, and writing the recovery file of {file_path:?} failed ({e}); its unsaved edits are lost"
            );
            false
        }
        Err(e) => {
            tracing::error!(
                "Yjs: shutdown could not take the guard of project {project_id}, and writing the recovery file of {file_path:?} failed ({e}); its unsaved edits are lost"
            );
            false
        }
    }
}

/// A canonical file path (D-073) as one file name: `%` → `%25`, `/` → `%2F`.
fn encode_recovery_path(file_path: &str) -> String {
    file_path.replace('%', "%25").replace('/', "%2F")
}

fn decode_recovery_path(encoded: &str) -> String {
    encoded.replace("%2F", "/").replace("%25", "%")
}

/// D-085.1: an encoded path longer than this gets a hashed name (`%h<hash>`) and a sidecar.
const RECOVERY_NAME_MAX: usize = 150;
/// D-085.3: recovery files older than this are deleted by the startup scan (one WARN each).
const RECOVERY_KEEP_DAYS: u64 = 30;
/// The prefix of a hashed name; the encoder never emits a bare `%`, so no readable name has it.
const HASHED_PREFIX: &str = "%h";

fn unix_ms() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis())
}

/// The file name stem (without `.<ms>.typ`) of `file_path`'s recovery files: the encoded path,
/// or `%h` and the first 32 hex digits of its SHA-256 when the encoded path is over 150 B.
fn recovery_stem(file_path: &str) -> (String, bool) {
    let encoded = encode_recovery_path(file_path);
    if encoded.len() <= RECOVERY_NAME_MAX {
        return (encoded, false);
    }
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(file_path.as_bytes());
    let hex: String = digest.iter().take(16).map(|b| format!("{b:02x}")).collect();
    (format!("{HASHED_PREFIX}{hex}"), true)
}

/// Best-effort fsync of a directory (its entries survive a crash).
fn sync_dir(dir: &std::path::Path) {
    if let Ok(d) = std::fs::File::open(dir) {
        let _ = d.sync_all();
    }
}

/// `bytes` to `dir/name` atomically: a temp file in `dir`, fsync, rename, then `dir` is synced.
fn write_atomic(dir: &std::path::Path, name: &str, bytes: &[u8]) -> std::io::Result<std::path::PathBuf> {
    use std::io::Write;
    let path = dir.join(name);
    let tmp = dir.join(format!(".{name}.{:016x}.tmp", rand::random::<u64>()));
    let written = (|| {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(&tmp, &path)
    })();
    if let Err(e) = written {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    sync_dir(dir);
    Ok(path)
}

/// Writes `text` to `DATA_DIR/recovery/<project_id>/<encoded path>.<unix-ms>.typ`, outside the
/// project tree, atomically (D-076 amended). A long path (D-085.1) is named
/// `%h<hash>.<unix-ms>.typ`, with the canonical path in the sidecar `%h<hash>.<unix-ms>.path`,
/// written first. The new directories are synced (D-085.2). Returns the recovery path.
pub fn write_recovery_file(
    data_dir: &std::path::Path,
    project_id: &str,
    file_path: &str,
    text: &str,
) -> std::io::Result<std::path::PathBuf> {
    let root = data_dir.join(crate::storage::RECOVERY_DIR);
    let dir = root.join(project_id);
    std::fs::create_dir_all(&dir)?;
    for d in [&dir, &root, data_dir] {
        sync_dir(d);
    }
    let (stem, hashed) = recovery_stem(file_path);
    let ms = unix_ms();
    if hashed {
        write_atomic(&dir, &format!("{stem}.{ms}.path"), file_path.as_bytes())?;
    }
    write_atomic(&dir, &format!("{stem}.{ms}.typ"), text.as_bytes())
}

/// The startup scan (D-076 amended, item 2; D-085.3): one WARN line per recovery file under
/// `DATA_DIR/recovery/` (project, file, path, age), one per `.tmp` leftover; files older than 30
/// days are deleted (one WARN each), then empty project directories. Returns how many `.typ`
/// recovery files it kept.
pub fn scan_recovery(data_dir: &std::path::Path) -> usize {
    let root = data_dir.join(crate::storage::RECOVERY_DIR);
    let Ok(projects) = std::fs::read_dir(&root) else { return 0 };
    let now = unix_ms();
    let keep_ms = u128::from(RECOVERY_KEEP_DAYS) * 24 * 3600 * 1000;
    let mut found = 0;
    for project in projects.flatten() {
        let dir = project.path();
        let Ok(files) = std::fs::read_dir(&dir) else { continue };
        let project_id = project.file_name().to_string_lossy().into_owned();
        let expire = |path: &std::path::Path, age_ms: u128| {
            match std::fs::remove_file(path) {
                Ok(()) => tracing::warn!(
                    "Yjs: deleted recovery file {} of project {project_id} ({} days old; they are kept {RECOVERY_KEEP_DAYS} days)",
                    path.display(),
                    age_ms / (24 * 3600 * 1000)
                ),
                Err(e) => tracing::warn!(
                    "Yjs: could not delete recovery file {} of project {project_id}, older than {RECOVERY_KEEP_DAYS} days: {e}",
                    path.display()
                ),
            }
        };
        for f in files.flatten() {
            let name = f.file_name().to_string_lossy().into_owned();
            let path = f.path();
            if name.ends_with(".tmp") {
                let age_ms = f
                    .metadata()
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.elapsed().ok())
                    .map_or(0, |d| d.as_millis());
                if age_ms > keep_ms {
                    expire(&path, age_ms);
                    continue;
                }
                tracing::warn!(
                    "Yjs: incomplete recovery file {} in project {project_id}: a shutdown stopped while writing it; it may hold the only copy of unsaved edits",
                    path.display()
                );
                continue;
            }
            let (stem, is_typ) = match (name.strip_suffix(".typ"), name.strip_suffix(".path")) {
                (Some(s), _) => (s, true),
                (None, Some(s)) => (s, false),
                _ => continue,
            };
            let Some((encoded, ms)) = stem.rsplit_once('.') else { continue };
            let Ok(ms) = ms.parse::<u128>() else { continue };
            let age_ms = now.saturating_sub(ms);
            if age_ms > keep_ms {
                expire(&path, age_ms);
                continue;
            }
            if !is_typ {
                continue;
            }
            found += 1;
            let file = if encoded.starts_with(HASHED_PREFIX) {
                std::fs::read_to_string(dir.join(format!("{stem}.path"))).unwrap_or_else(|_| "unknown path".to_owned())
            } else {
                decode_recovery_path(encoded)
            };
            tracing::warn!(
                "Yjs: recovery file for {file:?} in project {project_id} at {} ({} s old): unsaved edits from a shutdown",
                path.display(),
                age_ms / 1000
            );
        }
        if std::fs::read_dir(&dir).is_ok_and(|mut d| d.next().is_none()) {
            let _ = std::fs::remove_dir(&dir);
        }
    }
    found
}

/// Test seam: a failing step after a save's write (ws-review:563's throw in the thumbnail
/// notification), armed per project.
#[cfg(test)]
pub(super) mod tests_hook {
    use std::sync::Mutex;

    use super::PersistResult;

    static FAIL_AFTER_WRITE: Mutex<Vec<String>> = Mutex::new(Vec::new());

    /// The next written save of `project_id` panics after its write.
    pub fn fail_after_write(project_id: &str) {
        FAIL_AFTER_WRITE.lock().unwrap().push(project_id.to_owned());
    }

    pub fn after_save(project_id: &str, r: &PersistResult) {
        if *r != PersistResult::Written {
            return;
        }
        let mut armed = FAIL_AFTER_WRITE.lock().unwrap();
        if let Some(i) = armed.iter().position(|p| p == project_id) {
            armed.remove(i);
            drop(armed);
            panic!("injected failure after the write");
        }
    }
}
