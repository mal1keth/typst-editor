//! Persistence of a document's text, guest caps and history (plan §2.4, L3). Implemented by WS-05.

use std::borrow::Cow;

use base64::Engine;
use sha1::{Digest, Sha1};
use tokio::runtime::Handle;
use tokio::sync::mpsc;

use crate::db::Db;
use crate::guests::guest_write_limit_error;
use crate::history::{record_edit, RecordEdit};
use crate::locks::ProjectLocks;
use crate::storage::Storage;
use crate::thumbnails::Thumbnails;

/// A file's line endings (N9 hook; until N9 always `Lf`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Eol {
    Lf,
    Crlf,
}

pub fn detect_eol(_raw: &str) -> Eol {
    Eol::Lf
}

/// The text as written to disk with `eol` line endings.
pub fn apply_eol(text: &str, _eol: Eol) -> Cow<'_, str> {
    Cow::Borrowed(text)
}

/// `\r\n?` → `\n` (O2).
pub fn normalize_eol(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
        } else {
            out.push(c);
        }
    }
    out
}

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
    Restore(Option<RecordEdit>, RecordEdit),
}

/// A document's history writes, recorded strictly in order (§2.4, C6).
#[derive(Clone)]
pub struct HistoryQueue {
    tx: mpsc::UnboundedSender<HistoryJob>,
}

/// One `record_edit` on a blocking thread, so a large diff never holds a runtime worker.
async fn record(db: &Db, handle: &Handle, edit: RecordEdit, what: &str) {
    let (db, h) = (db.clone(), handle.clone());
    let project = edit.project_id.clone();
    let res = tokio::task::spawn_blocking(move || h.block_on(record_edit(&db, edit))).await;
    match res {
        Ok(Ok(())) => {}
        Ok(Err(e)) => tracing::error!("Failed to record {what} history in project {project}: {e}"),
        Err(e) => tracing::error!("Failed to record {what} history in project {project}: {e}"),
    }
}

impl HistoryQueue {
    pub fn new(db: Db, handle: Handle) -> HistoryQueue {
        let (tx, mut rx) = mpsc::unbounded_channel::<HistoryJob>();
        let h = handle.clone();
        handle.spawn(async move {
            while let Some(job) = rx.recv().await {
                match job {
                    HistoryJob::Save(e) => record(&db, &h, e, "edit").await,
                    HistoryJob::Restore(unsaved, restore) => {
                        // One after the other, so the entries are stored in this order.
                        if let Some(u) = unsaved {
                            record(&db, &h, u, "edit").await;
                        }
                        record(&db, &h, restore, "restore").await;
                    }
                }
            }
        });
        HistoryQueue { tx }
    }

    /// Queue the history of a save that changed the text.
    pub fn save(&self, edit: RecordEdit) {
        let _ = self.tx.send(HistoryJob::Save(edit));
    }

    /// Queue a restore: the unsaved part by the first editor (if any), then the restore.
    pub fn restore(&self, unsaved: Option<RecordEdit>, restore: RecordEdit) {
        let _ = self.tx.send(HistoryJob::Restore(unsaved, restore));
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
        assert_eq!(detect_eol("a\r\nb"), Eol::Lf);
        assert_eq!(apply_eol("a\nb", Eol::Lf), "a\nb");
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
        let q = HistoryQueue::new(st.db.clone(), Handle::current());
        q.save(change("one\n", "two\n"));
        q.restore(Some(change("two\n", "three\n")), change("three\n", "four\n"));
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
}
