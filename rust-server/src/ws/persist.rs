//! Persistence of a document's text, guest caps and history (plan §2.4, L3). Implemented by WS-05.

use std::borrow::Cow;

use tokio::runtime::Handle;

use crate::db::Db;
use crate::history::RecordEdit;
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
    text.to_owned()
}

/// SHA-1 of the text, base64url (O2 diskHash).
pub fn text_hash(_text: &str) -> String {
    String::new()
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

/// Write one snapshot (§2.4).
pub async fn run(_deps: &PersistDeps, _job: PersistJob) -> PersistResult {
    PersistResult::WriteFailed { code: "ENOSYS".to_owned() }
}

/// O1: a failed owner lookup counts as guest.
pub async fn owner_is_guest_or_unknown(_db: &Db, _project_id: &str) -> bool {
    true
}

/// A document's history writes, recorded strictly in order (§2.4, C6).
#[derive(Clone)]
pub struct HistoryQueue {
    #[allow(dead_code)] // read once WS-05 implements the queue
    db: Db,
    #[allow(dead_code)]
    handle: Handle,
}

impl HistoryQueue {
    pub fn new(db: Db, handle: Handle) -> HistoryQueue {
        HistoryQueue { db, handle }
    }

    /// Queue the history of a save that changed the text.
    pub fn save(&self, _edit: RecordEdit) {}

    /// Queue a restore: the unsaved part by the first editor (if any), then the restore.
    pub fn restore(&self, _unsaved: Option<RecordEdit>, _restore: RecordEdit) {}
}
