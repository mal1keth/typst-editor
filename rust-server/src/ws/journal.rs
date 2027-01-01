//! D-512: a document's Yjs state on disk, `DATA_DIR/live/<projectId>/<path>`, so that it goes on after a
//! restart with the same lineage and positions.
//!
//! The file is written when a document is opened and is a run of records: a head, the state at a moment
//! when its text was the file's text on disk, then every change since. A change is appended before
//! anyone is told of it, so a killed server lacks nothing that a tab has seen. `SAVING` and `SAVED`
//! stand around each write of the text. Without a `CLOSED` at its end the file is trusted only while
//! the machine has not restarted: the changes are not synced. An unclosed file is settled at the next start (`Collab::settle`).
//!
//! Deleting the file is always safe: the next open builds the document from the text under a new lineage.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use yrs::updates::decoder::Decode;
use yrs::{Doc, GetString, ReadTxn, TextRef, Transact, Update};

use super::validate::Owners;
use super::wire::{encode_frame, section, split_frame};
use crate::error::AppError;
use crate::security::paths::resolve_project_path;
use crate::storage::Storage;

const LIVE_DIR: &str = "live";
/// Files whose document could not be settled at a start: kept 30 days for the operator, never read.
const ASIDE_DIR: &str = "live-aside";
const ASIDE_KEEP: Duration = Duration::from_secs(30 * 24 * 3600);

/// Past this many bytes of changes, a save folds them into the state.
pub const FOLD_BYTES: u64 = 1024 * 1024;
/// Past this many (no quiet save ever came), the file is given up.
const MAX_BYTES: u64 = 64 * 1024 * 1024;
/// With nobody connected, a state with more structs or client ids than this is not kept.
pub const KEEP_STRUCTS: u64 = 100_000;
pub const KEEP_CLIENTS: usize = 2_000;

const HEAD: u8 = b'H';
const STATE: u8 = b'S';
const UPDATE: u8 = b'U';
const SAVING: u8 = b'<';
const SAVED: u8 = b'>';
/// The history has the text as it is now: a restore records itself at once.
const RECORDED: u8 = b'R';
const CLOSED: u8 = b'C';
/// Read by a new document, with the machine's boot id; written before the replay.
const OPENED: u8 = b'O';
/// A start is settling the document; `UNTRIED` takes it back when the server is stopped meanwhile.
const TRIED: u8 = b'T';
const UNTRIED: u8 = b't';

#[derive(Serialize, Deserialize)]
struct Head {
    lineage: String,
    boot: String,
    /// Each tab's client ids (D-050), oldest claim first.
    owners: Vec<(String, Vec<u64>)>,
    edited: bool,
}

/// Who made a change.
#[derive(Serialize, Deserialize)]
pub struct Change {
    pub sid: String,
    /// The client ids it claimed.
    pub claims: Vec<u64>,
    /// The user, or None for a visitor with the link (D-507).
    pub editor: Option<String>,
}

/// Changes with every start of the machine; empty where there is none (macOS).
fn boot_id() -> String {
    fs::read_to_string("/proc/sys/kernel/random/boot_id").unwrap_or_default()
}

fn record(tag: u8, sections: &[&[u8]]) -> Vec<u8> {
    section(&encode_frame(tag, sections))
}

fn state_path(storage: &Storage, root: &str, project_id: &str, path: Option<&str>) -> Option<PathBuf> {
    resolve_project_path(&storage.data_dir().join(root), project_id, path).ok()
}

pub struct Journal {
    storage: Storage,
    root: PathBuf,
    path: PathBuf,
    /// Open while changes are being recorded.
    file: Option<File>,
    /// Bytes since the state.
    grown: u64,
    /// Somebody changed the document, not only the server.
    edited: bool,
    /// How long appending has taken so far.
    waited: Duration,
}

/// A document as its file has it.
pub struct Replayed {
    pub lineage: String,
    pub owners: Owners,
    /// The text the history has, that of the last save or restore, and who changed it since.
    pub recorded_text: String,
    pub editors: Vec<Option<String>>,
    /// The text on disk is that save's, or that of a save which was cut short: nobody else wrote it.
    pub disk_known: bool,
    edited: bool,
}

impl Journal {
    pub fn new(storage: &Storage, project_id: &str, file_path: &str) -> Result<Journal, AppError> {
        let live = storage.data_dir().join(LIVE_DIR);
        Ok(Journal {
            storage: storage.clone(),
            root: resolve_project_path(&live, project_id, None)?,
            path: resolve_project_path(&live, project_id, Some(file_path))?,
            file: None,
            grown: 0,
            edited: false,
            waited: Duration::ZERO,
        })
    }

    pub fn is_open(&self) -> bool {
        self.file.is_some()
    }

    pub fn grown(&self) -> u64 {
        self.grown
    }

    pub fn edited(&self) -> bool {
        self.edited
    }

    /// Only ever grows. It depends on the disk and on who else writes to it, so nobody is charged for it.
    pub fn waited(&self) -> Duration {
        self.waited
    }

    /// Fills the empty `doc` from the file, `disk` being the file's text now. None: there is no usable
    /// file (an unusable one is removed), and `doc` may hold part of it.
    pub fn replay(&mut self, doc: &Doc, text: &TextRef, disk: &str, max_claims: usize) -> Option<Replayed> {
        let mut bytes = Vec::new();
        File::open(&self.path).ok()?.take(2 * MAX_BYTES).read_to_end(&mut bytes).ok()?;
        let records = records(&bytes);
        let end = records.last().map_or(0, |r| r.2 as u64);
        // After the last whole record: a kill may have cut one short.
        let file = File::options().append(true).open(&self.path).and_then(|f| f.set_len(end).map(|()| f));
        self.file = file.ok();
        self.grown = end.saturating_sub(records.get(1).map_or(0, |r| r.2 as u64));
        self.append(&record(OPENED, &[boot_id().as_bytes()]));
        // Or a power failure could leave `CLOSED` as the last mark of a file that lacks changes.
        self.sync();
        let replayed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            replay(&records, doc, text, disk, max_claims)
        }));
        let Some(replayed) = replayed.ok().flatten().filter(|_| self.is_open()) else {
            tracing::warn!("Yjs: the live state {} cannot be used; building the document from its text", self.path.display());
            self.remove();
            return None;
        };
        self.edited = replayed.edited || records.iter().any(|r| r.0 == UPDATE);
        Some(replayed)
    }

    /// Starts the file again from `state`, whose text must be the text on disk.
    pub fn start(&mut self, lineage: &str, owners: &Owners, state: &[u8]) {
        let head = Head { lineage: lineage.to_owned(), boot: boot_id(), owners: owners.claims(), edited: self.edited };
        let Ok(head) = serde_json::to_vec(&head) else { return self.remove() };
        let bytes = [record(HEAD, &[&head]), record(STATE, &[state])].concat();
        let written = make_way(&self.root, &self.path)
            .and_then(|()| self.storage.write_atomic(&self.path, &bytes))
            .and_then(|()| File::options().append(true).open(&self.path));
        match written {
            Ok(f) => (self.file, self.grown) = (Some(f), 0),
            Err(e) => self.give_up(&e.to_string()),
        }
    }

    pub fn change(&mut self, change: &Change, update: &[u8]) {
        self.edited |= !change.sid.is_empty();
        let head = serde_json::to_vec(change).unwrap_or_default();
        self.append(&record(UPDATE, &[&head, update]));
    }

    pub fn saving(&mut self) {
        self.append(&record(SAVING, &[]));
    }

    pub fn saved(&mut self) {
        self.append(&record(SAVED, &[]));
    }

    pub fn recorded(&mut self) {
        self.append(&record(RECORDED, &[]));
    }

    /// The document unloads with its text on disk.
    pub fn close(&mut self) {
        self.append(&record(CLOSED, &[]));
        self.sync();
        self.file = None;
    }

    fn sync(&mut self) {
        if let Some(Err(e)) = self.file.as_ref().map(File::sync_data) {
            self.give_up(&e.to_string());
        }
    }

    pub fn remove(&mut self) {
        self.file = None;
        let _ = fs::remove_file(&self.path);
    }

    fn append(&mut self, bytes: &[u8]) {
        let Some(file) = self.file.as_mut() else { return };
        let started = Instant::now();
        #[cfg(test)]
        std::thread::sleep(tests_hook::slow_disk(&self.path));
        self.grown += bytes.len() as u64;
        if self.grown > MAX_BYTES {
            self.give_up("too many changes without a quiet save");
        } else if let Err(e) = file.write_all(bytes) {
            self.give_up(&e.to_string());
        }
        self.waited += started.elapsed();
    }

    fn give_up(&mut self, why: &str) {
        tracing::warn!("Yjs: not keeping the live state {}: {why}", self.path.display());
        self.remove();
    }
}

/// Clears what an older tree left in the way of `path` (a file where a folder is needed, or the
/// reverse) and makes its folder.
fn make_way(root: &Path, path: &Path) -> std::io::Result<()> {
    if path.is_dir() {
        fs::remove_dir_all(path)?;
    }
    for above in path.ancestors().skip(1).take_while(|a| a.starts_with(root)) {
        if above.is_file() {
            fs::remove_file(above)?;
        }
    }
    path.parent().map_or(Ok(()), fs::create_dir_all)
}

/// A record's tag, its sections and the offset after it.
type Record<'a> = (u8, Vec<&'a [u8]>, usize);

/// The records of a file; one cut short by a kill ends them.
fn records(bytes: &[u8]) -> Vec<Record<'_>> {
    let (mut out, mut at) = (Vec::new(), 0);
    while let Some(len) = bytes.get(at..at + 4) {
        let end = at + 4 + u32::from_be_bytes([len[0], len[1], len[2], len[3]]) as usize;
        let Some((tag, sections)) = bytes.get(at + 4..end).and_then(|b| split_frame(b, 2)) else { break };
        out.push((tag, sections, end));
        at = end;
    }
    out
}

fn replay(records: &[Record<'_>], doc: &Doc, text: &TextRef, disk: &str, max_claims: usize) -> Option<Replayed> {
    let [(HEAD, head, _), (STATE, state, _), rest @ ..] = records else { return None };
    let head: Head = serde_json::from_slice(head.first()?).ok()?;
    let closed = rest.last().is_some_and(|r| r.0 == CLOSED);
    let opened = rest.iter().rev().find(|r| r.0 == OPENED).and_then(|r| r.1.first().copied());
    if !closed && opened.unwrap_or(head.boot.as_bytes()) != boot_id().as_bytes() {
        return None;
    }
    let apply = |update: &[u8]| -> Option<()> {
        let mut txn = doc.transact_mut();
        txn.apply_update(Update::decode_v1(update).ok()?).ok()?;
        (!txn.has_missing_updates()).then_some(())
    };
    let now = || text.get_string(&doc.transact());
    let mut owners = Owners::new();
    for (sid, clients) in &head.owners {
        owners.commit_claims(sid, clients, max_claims);
    }
    apply(state.first()?)?;
    let mut recorded_text = now();
    let mut disk_known = recorded_text == disk;
    // Who changed the text since it was recorded.
    let mut editors: Vec<Option<String>> = Vec::new();
    // The save that runs: its text, how many of `editors` it has, and whether the history lacks it.
    let mut in_save = (recorded_text.clone(), 0, false);
    for (tag, sections, _) in rest {
        match (*tag, &sections[..]) {
            (UPDATE, [change, update]) => {
                let change: Change = serde_json::from_slice(change).ok()?;
                apply(update)?;
                owners.commit_claims(&change.sid, &change.claims, max_claims);
                // Without a session it is the server's own: a text from outside.
                if !change.sid.is_empty() {
                    editors.push(change.editor);
                }
            }
            (SAVING, _) => {
                in_save = (now(), editors.len(), true);
                disk_known |= in_save.0 == disk;
            }
            (SAVED, _) => {
                disk_known = in_save.0 == disk;
                if in_save.2 {
                    recorded_text = in_save.0.clone();
                    editors.drain(..in_save.1);
                    in_save.2 = false;
                }
            }
            (RECORDED, _) => {
                recorded_text = now();
                editors.clear();
                in_save.2 = false;
            }
            _ => {}
        }
    }
    let mut seen = Vec::new();
    editors.retain(|e| !seen.contains(e) && (seen.push(e.clone()), true).1);
    Some(Replayed { lineage: head.lineage, owners, recorded_text, editors, disk_known, edited: head.edited })
}

/// A file, a folder or a whole project (None) was deleted.
pub fn delete(storage: &Storage, project_id: &str, path: Option<&str>) {
    for root in [LIVE_DIR, ASIDE_DIR] {
        if let Some(p) = state_path(storage, root, project_id, path) {
            let _ = if p.is_dir() { fs::remove_dir_all(&p) } else { fs::remove_file(&p) };
        }
    }
}

/// A file or folder was moved; whatever was kept for `to` goes.
pub fn rename(storage: &Storage, project_id: &str, from: &str, to: &str) {
    let live = |p| state_path(storage, LIVE_DIR, project_id, p);
    let (Some(root), Some(from), Some(to)) = (live(None), live(Some(from)), live(Some(to))) else { return };
    let _ = fs::remove_file(&to);
    if make_way(&root, &to).and_then(|()| if_there(fs::rename(&from, &to))).is_err() {
        tracing::warn!("Yjs: could not move the live state {}; dropping it", from.display());
        let _ = if from.is_dir() { fs::remove_dir_all(&from) } else { fs::remove_file(&from) };
    }
}

fn if_there(r: std::io::Result<()>) -> std::io::Result<()> {
    crate::quota::if_present(r).map(|_| ())
}

/// The bytes a project's live states count for in the account's storage.
pub fn usage(storage: &Storage, project_id: &str) -> std::io::Result<u64> {
    state_path(storage, LIVE_DIR, project_id, None).map_or(Ok(0), |d| crate::quota::tolerant_dir_usage(&d))
}

/// At a start: drops the states whose document is gone, sets aside those a start already tried, and
/// returns the ones a killed server left open: each project's paths.
pub fn sweep(storage: &Storage) -> BTreeMap<String, Vec<String>> {
    let mut unfinished = BTreeMap::<_, Vec<_>>::new();
    let (live, aside) = (storage.data_dir().join(LIVE_DIR), storage.data_dir().join(ASIDE_DIR));
    walk(&aside, &mut |p| {
        let age = p.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok());
        if age.is_some_and(|a| a > ASIDE_KEEP) {
            let _ = fs::remove_file(p);
        }
    });
    walk(&live, &mut |p| {
        let Ok(rel) = p.strip_prefix(&live) else { return };
        if !storage.projects_dir().join(rel).is_file() {
            let _ = fs::remove_file(p);
            return;
        }
        let Some((project, path)) = rel.to_str().and_then(|r| r.split_once('/')) else { return };
        if is_closed(p) {
            return;
        }
        if was_tried(p) {
            tracing::error!("Yjs: the server died while settling {path:?} in project {project}; its live state is set aside in {ASIDE_DIR}/ and the text on disk is used");
            let to = aside.join(rel);
            if make_way(&aside, &to).and_then(|()| fs::rename(p, &to)).is_err() {
                let _ = fs::remove_file(p);
            }
        } else {
            unfinished.entry(project.to_owned()).or_default().push(path.to_owned());
        }
    });
    unfinished
}

/// Notes in the file that a start is settling it; the next start finds the note if this one dies.
pub fn mark_tried(storage: &Storage, project_id: &str, path: &str) -> std::io::Result<()> {
    let p = state_path(storage, LIVE_DIR, project_id, Some(path)).ok_or(std::io::ErrorKind::InvalidInput)?;
    // Without the end of a record that the kill cut short, or the note would be part of it.
    let end = records(&fs::read(&p)?).last().map_or(0, |r| r.2 as u64);
    let mut f = File::options().append(true).open(&p)?;
    f.set_len(end)?;
    f.write_all(&record(TRIED, &[]))?;
    f.sync_data()
}

/// The server is being stopped while it settles this file, which is not to blame.
pub fn unmark_tried(storage: &Storage, project_id: &str, path: &str) {
    if let Some(p) = state_path(storage, LIVE_DIR, project_id, Some(path)) {
        let _ = File::options().append(true).open(p).and_then(|mut f| f.write_all(&record(UNTRIED, &[])));
    }
}

/// A start noted it, and since then the document was neither saved nor closed.
fn was_tried(path: &Path) -> bool {
    let bytes = fs::read(path).unwrap_or_default();
    let last = records(&bytes).iter().rev().map(|r| r.0).find(|t| [TRIED, UNTRIED, SAVED, CLOSED].contains(t));
    last == Some(TRIED)
}

fn is_closed(path: &Path) -> bool {
    let mark = record(CLOSED, &[]);
    let mut tail = Vec::new();
    File::open(path)
        .and_then(|mut f| {
            f.seek(SeekFrom::End(-(mark.len() as i64)))?;
            f.read_to_end(&mut tail)
        })
        .is_ok_and(|_| tail == mark)
}

/// Every file under `dir`, and the folders that are empty after it are removed.
fn walk(dir: &Path, file: &mut dyn FnMut(&Path)) {
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if entry.file_type().is_ok_and(|t| t.is_dir()) {
            walk(&path, file);
            let _ = fs::remove_dir(&path);
        } else {
            file(&path);
        }
    }
}

/// Test seam: how long every write to the live states under a folder takes.
#[cfg(test)]
pub(crate) mod tests_hook {
    use super::{Duration, Path, PathBuf};
    use std::sync::Mutex;

    static SLOW: Mutex<Vec<(PathBuf, Duration)>> = Mutex::new(Vec::new());

    pub fn slow_down(data_dir: &Path, by: Duration) {
        SLOW.lock().unwrap_or_else(|e| e.into_inner()).push((data_dir.to_owned(), by));
    }

    pub(super) fn slow_disk(path: &Path) -> Duration {
        let slow = SLOW.lock().unwrap_or_else(|e| e.into_inner());
        slow.iter().find(|(dir, _)| path.starts_with(dir)).map_or(Duration::ZERO, |(_, by)| *by)
    }
}
