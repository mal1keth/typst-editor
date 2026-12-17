//! A document actor's saves (plan §2.4, L2-L4): `persistDoc` (ys:430-518) through
//! `persist::run`, `flushProjectDocs` (ys:580-595) for one document, and the history entries.

use std::panic::AssertUnwindSafe;
use std::sync::Arc;

use futures_util::FutureExt;
use tokio::sync::oneshot;

use super::super::persist::{self, LockMode, PersistJob, PersistResult};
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
        #[cfg(test)]
        let hook_project = project_id.clone();
        self.env.handle.spawn(async move {
            let work = async move {
                let r = match lock {
                LockMode::HeldByCaller => persist::run(&deps, job).await,
                LockMode::Acquire => {
                    let guard = tokio::select! {
                        biased;
                        _ = cancel_rx => None,
                        g = deps.locks.lock(&job.project_id) => Some(g),
                    };
                    match guard {
                        // Cancelled before it got the guard: nothing written, stay dirty.
                        None => PersistResult::CapCheckFailed,
                        Some(g) => {
                            let r = persist::run(&deps, job).await;
                            drop(g);
                            r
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
            lock,
            cancel: Some(cancel_tx),
            cancelled: false,
            waiters,
        });
    }

    pub(super) fn persist_done(&mut self, job: u64, result: PersistResult) {
        if self.inflight.as_ref().is_none_or(|f| f.job != job) {
            return;
        }
        let Some(f) = self.inflight.take() else { return };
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
        self.recent_editors.retain(|u| !f.editors.contains(&u.user_id));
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
            if self.dirty || why == Ending::Reset {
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
