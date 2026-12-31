//! The edit history of a project (D-504): one entry per group and file with the texts before and after it, diffs
//! computed when someone looks, and the byte budget that prunes the oldest entries.

pub mod diff;
mod texts;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use axum::http::StatusCode;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use texts::Hash;
use tokio::sync::Semaphore;

use crate::db::Db;
use crate::error::AppError;
use crate::line_endings::normalize_eol;
use crate::routes::project_read::is_binary_path;
use crate::storage::Storage;

const MIB: u64 = 1024 * 1024;
static REGULAR_BUDGET: AtomicU64 = AtomicU64::new(64 * MIB);
static GUEST_BUDGET: AtomicU64 = AtomicU64::new(5 * MIB);

/// Per-project history budgets in bytes (D-443.2), set once at start-up. 0 = no pruning.
pub fn set_project_budgets(regular_bytes: u64, guest_bytes: u64) {
    REGULAR_BUDGET.store(regular_bytes, Ordering::Relaxed);
    GUEST_BUDGET.store(guest_bytes, Ordering::Relaxed);
}

/// Fixed cost of one history entry (D-446.6): row and index overhead on top of its text.
const ENTRY_OVERHEAD: u64 = 256;

type CacheKey = (String, String);

#[derive(Default)]
struct CacheState {
    bytes: HashMap<CacheKey, u64>,
    /// Bumped by every insert and every prune of a key, cached or not (D-446.6).
    generation: HashMap<CacheKey, u64>,
}

static BYTES_CACHE: LazyLock<Mutex<CacheState>> = LazyLock::new(Mutex::default);

fn cache() -> MutexGuard<'static, CacheState> {
    BYTES_CACHE.lock().unwrap_or_else(|e| e.into_inner())
}

fn bump(state: &mut CacheState, k: &CacheKey) {
    let g = state.generation.entry(k.clone()).or_insert(0);
    *g = g.wrapping_add(1);
}

/// The cache key (D-445.3): the database file and the project (in-memory databases share ":memory:").
fn key(conn: &rusqlite::Connection, project_id: &str) -> CacheKey {
    let path = conn.path().filter(|p| !p.is_empty()).unwrap_or(":memory:");
    (path.to_string(), project_id.to_string())
}

#[cfg(test)]
type ColdHook = Box<dyn Fn(&rusqlite::Connection) + Send>;
/// Test seam: runs between a cold computation and the store of its result.
#[cfg(test)]
static COLD_HOOK: Mutex<Option<ColdHook>> = Mutex::new(None);

/// The bytes of one project's edit history (D-444.2, D-446.6): per entry 256 + summary + for each file
/// its path and diff, and the stored texts. Computed once per project per process, then kept exact by `record_edit` and the
/// prune. A cold result is stored only when no insert or prune of the project ran meanwhile, and not from a
/// read-only connection, which cannot delete the texts an older server left without an entry (D-504).
pub fn project_history_bytes(conn: &rusqlite::Connection, project_id: &str) -> rusqlite::Result<u64> {
    let k = key(conn, project_id);
    let gen_before = {
        let c = cache();
        if let Some(v) = c.bytes.get(&k) {
            return Ok(*v);
        }
        c.generation.get(&k).copied().unwrap_or(0)
    };
    let writable = !conn.is_readonly(rusqlite::MAIN_DB)?;
    if writable {
        conn.execute(
            "DELETE FROM history_texts WHERE project_id = ?1 \
             AND NOT EXISTS (SELECT 1 FROM edit_history_files WHERE before_id = history_texts.id) \
             AND NOT EXISTS (SELECT 1 FROM edit_history_files WHERE after_id = history_texts.id)",
            [project_id],
        )?;
    }
    let entries: i64 = conn.query_row(
        "SELECT COUNT(*) * ?2 + COALESCE(SUM(length(CAST(COALESCE(summary,'') AS BLOB))), 0) \
         FROM edit_history WHERE project_id = ?1",
        rusqlite::params![project_id, ENTRY_OVERHEAD as i64],
        |r| r.get(0),
    )?;
    let files: i64 = conn.query_row(
        "SELECT COALESCE(SUM(length(CAST(f.file_path AS BLOB)) + length(CAST(COALESCE(f.unified_diff,'') AS BLOB))), 0) \
         FROM edit_history_files f JOIN edit_history h ON h.id = f.history_id WHERE h.project_id = ?1",
        [project_id],
        |r| r.get(0),
    )?;
    let texts: i64 = conn.query_row(
        "SELECT COALESCE(SUM(length(data)), 0) FROM history_texts WHERE project_id = ?1",
        [project_id],
        |r| r.get(0),
    )?;
    let total = (entries + files + texts).max(0) as u64;
    #[cfg(test)]
    if let Some(h) = COLD_HOOK.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        h(conn);
    }
    let mut c = cache();
    if writable && c.generation.get(&k).copied().unwrap_or(0) == gen_before {
        c.bytes.insert(k, total);
    }
    Ok(total)
}

fn cache_update(conn: &rusqlite::Connection, project_id: &str, change: impl Fn(u64) -> u64) {
    let k = key(conn, project_id);
    let mut c = cache();
    bump(&mut c, &k);
    if let Some(v) = c.bytes.get_mut(&k) {
        *v = change(*v);
    }
}

/// Drop a project's cached byte count (tests, project deletes); the next read computes it again.
pub fn forget_project_history_bytes(project_id: &str) {
    let mut c = cache();
    let keys: Vec<CacheKey> = c.generation.keys().chain(c.bytes.keys()).filter(|(_, p)| p == project_id).cloned().collect();
    for k in keys {
        bump(&mut c, &k);
    }
    c.bytes.retain(|(_, p), _| p != project_id);
}

/// The project's history budget in bytes, 0 = no pruning; None when there is no such project.
fn budget_of(conn: &Connection, project_id: &str, regular: u64, guest: u64) -> rusqlite::Result<Option<u64>> {
    conn.prepare_cached(
        "SELECT u.auth_provider = 'guest' FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.id = ?1",
    )?
    .query_row([project_id], |r| Ok(if r.get(0)? { guest } else { regular }))
    .optional()
}

/// Delete one entry with its files and the texts nothing else uses; returns the bytes freed.
fn delete_entry(conn: &Connection, id: &str) -> rusqlite::Result<u64> {
    let files: Vec<(i64, Option<i64>, Option<i64>)> = conn
        .prepare_cached(
            "DELETE FROM edit_history_files WHERE history_id = ?1 RETURNING \
             length(CAST(file_path AS BLOB)) + length(CAST(COALESCE(unified_diff, '') AS BLOB)), before_id, after_id",
        )?
        .query_map([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let summary: i64 = conn
        .prepare_cached("DELETE FROM edit_history WHERE id = ?1 RETURNING length(CAST(COALESCE(summary, '') AS BLOB))")?
        .query_row([id], |r| r.get(0))?;
    let mut freed = ENTRY_OVERHEAD + summary as u64;
    for (bytes, before, after) in files {
        freed += bytes as u64 + texts::release(conn, before)? + texts::release(conn, after)?;
    }
    Ok(freed)
}

/// Delete the oldest history entries of a project once its history bytes exceed its budget, until they
/// are at most 90 % of it (D-446.6); the entry `keep_entry_id` stays (D-444.1). First go those of visitors without an
/// account, then each time the oldest of whoever holds more, the owner or everybody else (D-511.3): it ends early
/// when that is the entry that stays. Returns how many entries were deleted.
pub(crate) fn prune_project(
    conn: &rusqlite::Connection,
    project_id: &str,
    regular: u64,
    guest: u64,
    keep_entry_id: &str,
) -> rusqlite::Result<u64> {
    let budget = budget_of(conn, project_id, regular, guest)?.unwrap_or(0);
    if budget == 0 {
        return Ok(0);
    }
    let mut bytes = project_history_bytes(conn, project_id)?;
    if bytes <= budget {
        return Ok(0);
    }
    let target = budget.saturating_mul(9) / 10;
    // 0 for a visitor, 1 for the owner, 2 for everybody else.
    let side = "(CASE WHEN h.user_id IS NULL THEN 0 ELSE 2 - (h.user_id = p.owner_id) END)";
    let from = "FROM edit_history h JOIN projects p ON p.id = h.project_id AND p.id = ?1";
    let newest_first = format!(
        "SELECT {side}, h.id, {ENTRY_OVERHEAD} + length(CAST(COALESCE(h.summary, '') AS BLOB)) + (\
           SELECT COALESCE(SUM(length(CAST(file_path AS BLOB)) + length(CAST(COALESCE(unified_diff, '') AS BLOB))), 0) \
           FROM edit_history_files WHERE history_id = h.id) \
         {from} ORDER BY h.id = ?2 DESC, h.created_at DESC, h.rowid DESC"
    );
    let mut texts = conn.prepare(
        "SELECT t.id, length(t.data) FROM edit_history_files f JOIN history_texts t ON t.id IN (f.before_id, f.after_id) \
         WHERE f.history_id = ?1",
    )?;
    // What each side holds, and what it stops holding with each entry when all its older ones are gone.
    let (mut held, mut seen) = ([0u64; 3], HashSet::new());
    let mut entries: [Vec<(String, u64)>; 3] = Default::default();
    for row in conn.prepare(&newest_first)?.query_map([project_id, keep_entry_id], |r| Ok((r.get::<_, u8>(0)?, r.get(1)?, r.get::<_, i64>(2)?)))? {
        let (side, id, mut own): (_, String, _) = row?;
        for text in texts.query_map([&id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))? {
            let (text, size) = text?;
            own += if seen.insert((side, text)) { size } else { 0 };
        }
        held[side as usize] += own as u64;
        if id != keep_entry_id {
            entries[side as usize].push((id, own as u64));
        }
    }
    let mut deleted = 0;
    while bytes > target {
        let side = if held[0] > 0 { 0 } else { 1 + usize::from(held[2] >= held[1]) };
        let Some((id, own)) = entries[side].pop() else { break };
        held[side] -= own;
        let freed = delete_entry(conn, &id)?;
        bytes = bytes.saturating_sub(freed);
        cache_update(conn, project_id, |v| v.saturating_sub(freed));
        deleted += 1;
    }
    Ok(deleted)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditSource {
    Edit,
    GithubPull,
    FileCreate,
    FileDelete,
    /// A text of the history put back (D-505).
    Revert,
}

impl EditSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            EditSource::Edit => "edit",
            EditSource::GithubPull => "github_pull",
            EditSource::FileCreate => "file_create",
            EditSource::FileDelete => "file_delete",
            EditSource::Revert => "revert",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiffType {
    Create,
    Modify,
    Delete,
}

#[derive(Debug, Clone)]
pub struct FileChange {
    pub path: String,
    pub diff_type: DiffType,
    pub old_content: Option<String>,
    pub new_content: Option<String>,
}

#[derive(Debug, Clone)]
pub struct RecordEdit {
    pub project_id: String,
    /// None: somebody who came through a share link without an account.
    pub user_id: Option<String>,
    /// Who else typed what this edit records (D-550). The entry stays `user_id`'s in everything but the names shown.
    pub others: Vec<Option<String>>,
    pub source: EditSource,
    pub files: Vec<FileChange>,
    pub summary: Option<String>,
    /// Start a group of its own even for an edit by a user with one in the last 5 minutes (D-039).
    pub new_group: bool,
}

impl DiffType {
    fn as_str(&self) -> &'static str {
        match self {
            DiffType::Create => "create",
            DiffType::Modify => "modify",
            DiffType::Delete => "delete",
        }
    }
}

/// D-445.1: a single file's diff longer than this is neither stored nor shown.
const MAX_DIFF_BYTES: usize = 256 * 1024;

/// A file's diff for recording, and the bytes of a diff that was dropped for size (D-445.1).
fn unified_diff(f: &FileChange) -> (Option<String>, usize) {
    let patch = match (f.diff_type, &f.old_content, &f.new_content) {
        (DiffType::Modify, Some(o), Some(n)) => diff::create_patch(&f.path, o, n),
        (DiffType::Create, _, Some(n)) => diff::create_patch(&f.path, "", n),
        // D-444.3: a lossy-binary old text is not kept; a large one is dropped below.
        (DiffType::Delete, Some(o), _) if o.contains('\u{FFFD}') => return (None, 0),
        // A large delete is not diffed at all: its patch would exceed the cap.
        (DiffType::Delete, Some(o), _) if o.len() > MAX_DIFF_BYTES => return (None, o.len()),
        (DiffType::Delete, Some(o), _) => diff::create_patch(&f.path, o, ""),
        _ => return (None, 0),
    };
    bounded(patch)
}

fn bounded(patch: String) -> (Option<String>, usize) {
    if patch.len() > MAX_DIFF_BYTES {
        return (None, patch.len());
    }
    (Some(patch), 0)
}

/// The text one entry may read: about four times what it may store, which is how far text compresses.
const ENTRY_TEXT_MAX: u64 = 64 * MIB;

/// `summary` with the note, which `read_group` looks for, that so many bytes are not in the history.
pub fn not_kept(summary: Option<String>, bytes: u64) -> Option<String> {
    if bytes == 0 {
        return summary;
    }
    let note = format!("(large change, {} KiB not kept)", bytes.div_ceil(1024));
    Some(summary.map_or(note.clone(), |s| format!("{s} {note}")))
}

/// What happens to the project's `files` when each is replaced by the file beside it, or removed (None), and the bytes
/// of text that can't be recorded (D-511): too many, not UTF-8, or not readable. The files that lose something come first,
/// and the smallest first: what doesn't fit is then the largest.
pub fn file_changes(st: &Storage, id: &str, files: Vec<(String, Option<PathBuf>)>) -> (Vec<FileChange>, u64) {
    let mut sized = Vec::with_capacity(files.len());
    for (path, new) in files {
        // An error is a file where one of the path's folders will be; that file is in the list itself.
        let old = st.file_size(id, &path).ok().flatten();
        let size = old.unwrap_or(0) + new.as_ref().and_then(|f| f.metadata().ok()).map_or(0, |m| m.len());
        sized.push((old.is_none(), size, path, new));
    }
    sized.sort();
    let (mut left, mut lost, mut changes) = (ENTRY_TEXT_MAX, 0, Vec::new());
    for (is_new, size, path, new) in sized {
        let diff_type = match (is_new, &new) {
            (true, _) => DiffType::Create,
            (false, Some(_)) => DiffType::Modify,
            (false, None) => DiffType::Delete,
        };
        let text = |file: PathBuf| if size <= left { String::from_utf8(std::fs::read(file).ok()?).ok() } else { None };
        let old_content = st.file_path(id, &path).ok().filter(|_| !is_new).and_then(text);
        let new_content = new.and_then(text);
        let read = [&old_content, &new_content].into_iter().flatten().map(|t| t.len() as u64).sum::<u64>();
        left = left.saturating_sub(read);
        let missing = if is_binary_path(&path) { 0 } else { size.saturating_sub(read) };
        lost += missing;
        if diff_type == DiffType::Delete || missing > 0 || old_content.is_some() || new_content.is_some() {
            changes.push(FileChange { path, diff_type, old_content, new_content });
        }
    }
    (changes, lost)
}

/// history.ts `recordEdit` (N9, D-904): both sides normalised to "\n"; a modify whose sides are
/// then equal is dropped.
fn normalize_files(files: Vec<FileChange>) -> Vec<FileChange> {
    files
        .into_iter()
        .map(|f| FileChange {
            old_content: f.old_content.map(|c| normalize_eol(&c)),
            new_content: f.new_content.map(|c| normalize_eol(&c)),
            ..f
        })
        .filter(|f| !(f.diff_type == DiffType::Modify && f.old_content.is_some() && f.old_content == f.new_content))
        .collect()
}

/// Record an edit in the history: into `group` (D-204), else into its user's open group or one of its own.
pub async fn record_edit(db: &Db, mut edit: RecordEdit, group: Option<String>) -> Result<(), AppError> {
    let db = db.clone();
    crate::storage::blocking(move || {
        // D-904: diff text with normalised line endings; drop EOL-only modifies.
        edit.files = normalize_files(std::mem::take(&mut edit.files));
        if edit.files.is_empty() {
            return Ok(());
        }
        let hashes: Vec<[Option<Hash>; 2]> =
            edit.files.iter().map(|f| [&f.old_content, &f.new_content].map(|t| t.as_deref().map(texts::hash))).collect();
        // Compressing and diffing run without the database lock; if the entry or a text they rest on is gone
        // by the time of the write, start over.
        for _ in 0..3 {
            let plan = db.call_blocking(|c| {
                // An account gone meanwhile (a guest who signed in): the entry is a visitor's.
                if !known(c, &edit.user_id)? {
                    edit.user_id = None;
                }
                Ok(plan(c, &edit, &hashes, group.as_deref())?)
            })?;
            let entry = prepare(&edit, &hashes, plan)?;
            let written = db.call_blocking(|c| {
                let done = write(c, &edit, &hashes, &entry);
                if done.is_err() {
                    // The transaction rolled back: the cached count may be ahead of the database.
                    forget_project_history_bytes(&edit.project_id);
                }
                Ok(done?)
            })?;
            if written {
                return Ok(());
            }
        }
        Err(AppError::internal("the history kept changing"))
    })
    .await
}

/// The newest entry for the same file in the group an edit joins, when it holds the text it ended with.
struct Previous {
    entry_id: String,
    file_id: String,
    before_id: Option<i64>,
    after_id: i64,
    /// None when the edit goes on from that text; else (somebody else saved in between) the texts before
    /// and after, for the diff that replaces them.
    interrupted: Option<(Option<Vec<u8>>, Vec<u8>)>,
}

struct Plan {
    group_id: Option<String>,
    previous: Option<Previous>,
    /// The texts of this edit the project already stores.
    stored: HashSet<Hash>,
    /// Bytes of new texts this entry may add: a quarter of the budget.
    room: u64,
}

/// Text deleted by accident must stay reachable: a save that halves the file ends what its group's last entry covers.
fn halved(edit: &RecordEdit) -> bool {
    matches!(&edit.files[..], [FileChange { old_content: Some(old), new_content: Some(new), .. }] if new.len() * 2 < old.len())
}

/// Whether the account exists; true for a visitor.
fn known(c: &Connection, user_id: &Option<String>) -> rusqlite::Result<bool> {
    c.prepare_cached("SELECT ?1 IS NULL OR EXISTS (SELECT 1 FROM users WHERE id = ?1)")?.query_row([user_id], |r| r.get(0))
}

/// The group an edit joins by itself, open for five minutes from its first save: its user's, or for an edit that
/// came through a share link the one all such edits share. A revert ends it.
fn open_group(c: &Connection, edit: &RecordEdit) -> rusqlite::Result<Option<String>> {
    if edit.source != EditSource::Edit || edit.new_group || halved(edit) {
        return Ok(None);
    }
    let last: Option<(String, bool)> = c
        .prepare_cached(
            "SELECT h.group_id, h.source = 'edit' FROM edit_history h \
             WHERE h.project_id = ?1 AND h.user_id IS ?2 AND h.source IN ('edit', 'revert') \
             AND h.created_at > datetime('now', '-5 minutes') AND NOT EXISTS (SELECT 1 FROM edit_history o \
             WHERE o.group_id = h.group_id AND o.created_at <= datetime('now', '-5 minutes')) \
             ORDER BY h.created_at DESC, h.rowid DESC LIMIT 1",
        )?
        .query_row(params![edit.project_id, edit.user_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?;
    Ok(last.and_then(|(group, is_edit)| is_edit.then_some(group)))
}

fn plan(c: &Connection, edit: &RecordEdit, hashes: &[[Option<Hash>; 2]], group: Option<&str>) -> rusqlite::Result<Plan> {
    let project = &edit.project_id;
    let group_id = match group {
        Some(g) => Some(g.to_owned()),
        None => open_group(c, edit)?,
    };
    let mut previous = None;
    if let (Some(g), [file]) = (&group_id, &edit.files[..]) {
        type Last = (String, String, Option<i64>, Option<i64>, Option<Hash>);
        let last: Option<Last> = c
            .prepare_cached(
                "SELECT h.id, f.id, f.before_id, f.after_id, t.hash FROM edit_history h \
                 JOIN edit_history_files f ON f.history_id = h.id LEFT JOIN history_texts t ON t.id = f.after_id \
                 WHERE h.project_id = ?1 AND h.group_id = ?2 AND f.file_path = ?3 ORDER BY h.rowid DESC LIMIT 1",
            )?
            .query_row(params![project, g, file.path], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
            .optional()?;
        if let Some((entry_id, file_id, before_id, Some(after_id), after_hash)) = last {
            let goes_on = file.diff_type == DiffType::Modify && hashes[0][0] == after_hash && !halved(edit);
            let interrupted = if goes_on {
                None
            } else {
                texts::load(c, Some(after_id))?.map(|after| Ok::<_, rusqlite::Error>((texts::load(c, before_id)?, after))).transpose()?
            };
            previous = Some(Previous { entry_id, file_id, before_id, after_id, interrupted });
        }
    }
    let mut stored = HashSet::new();
    for h in hashes.iter().flatten().flatten() {
        if texts::id_of(c, project, h)?.is_some() {
            stored.insert(*h);
        }
    }
    let budget = budget_of(c, project, REGULAR_BUDGET.load(Ordering::Relaxed), GUEST_BUDGET.load(Ordering::Relaxed))?;
    let room = if budget == Some(0) { u64::MAX } else { budget.unwrap_or(0) / 4 };
    Ok(Plan { group_id, previous, stored, room })
}

struct Entry {
    /// None: a group of its own.
    group_id: Option<String>,
    previous: Option<Previous>,
    /// What replaces the texts of an interrupted `previous`; None when it is too large, and the texts stay.
    previous_diff: Option<String>,
    /// The compressed texts the project does not store yet.
    new_texts: HashMap<Hash, Vec<u8>>,
    /// Per file: whether its texts are kept, else its diff.
    files: Vec<(bool, Option<String>)>,
    summary: Option<String>,
}

/// Compresses the new texts. A file whose texts may not be kept (a lossy binary, or no room) keeps a diff.
fn prepare(edit: &RecordEdit, hashes: &[[Option<Hash>; 2]], plan: Plan) -> Result<Entry, AppError> {
    let Plan { group_id, previous, stored, mut room } = plan;
    let (mut new_texts, mut files, mut dropped) = (HashMap::new(), Vec::new(), 0usize);
    // Many files with no room for their texts must not add up to more than one entry may take either.
    let mut diff_room = room.max(MAX_DIFF_BYTES as u64);
    for (f, hashes) in edit.files.iter().zip(hashes) {
        let mut fresh = Vec::new();
        let mut size = 0;
        let mut keep = true;
        for (text, hash) in [&f.old_content, &f.new_content].into_iter().zip(hashes) {
            let (Some(text), Some(hash)) = (text, hash) else { continue };
            keep &= !text.contains('\u{FFFD}');
            if keep && !stored.contains(hash) && !new_texts.contains_key(hash) {
                let data = texts::compress(text)?;
                size += data.len() as u64;
                fresh.push((*hash, data));
            }
        }
        if keep && size <= room {
            room -= size;
            new_texts.extend(fresh);
            files.push((true, None));
        } else {
            let (diff, n) = unified_diff(f);
            let len = diff.as_ref().map_or(0, String::len);
            let fits = len as u64 <= diff_room;
            diff_room -= if fits { len as u64 } else { 0 };
            dropped += if fits { n } else { len };
            files.push((false, diff.filter(|_| fits)));
        }
    }
    let summary = not_kept(edit.summary.clone().filter(|s| !s.is_empty()), dropped as u64);
    let previous_diff = match (&previous, &edit.files[..]) {
        (Some(Previous { interrupted: Some((before, after)), .. }), [f]) => diff_of(&f.path, before.as_deref(), Some(after))?,
        _ => None,
    };
    Ok(Entry { group_id, previous, previous_diff, new_texts, files, summary })
}

/// The diff between two stored texts; None when it is longer than a diff may be.
fn diff_of(path: &str, before: Option<&[u8]>, after: Option<&[u8]>) -> Result<Option<String>, AppError> {
    let text = |data: Option<&[u8]>| data.map_or(Ok(String::new()), texts::expand);
    Ok(bounded(diff::create_patch(path, &text(before)?, &text(after)?)).0)
}

/// Writes the entry in one transaction (CI-2). False, with nothing written: what `entry` rests on has changed.
fn write(c: &mut Connection, edit: &RecordEdit, hashes: &[[Option<Hash>; 2]], entry: &Entry) -> rusqlite::Result<bool> {
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let project = &edit.project_id;
    // The account went, or two files of one user were saved at once: the second joins the group the first just opened.
    if !known(&tx, &edit.user_id)? || (entry.group_id.is_none() && open_group(&tx, edit)?.is_some()) {
        return Ok(false);
    }
    let (mut added, mut freed) = (0u64, 0u64);
    let mut text_id = |hash: &Option<Hash>| -> rusqlite::Result<Option<Option<i64>>> {
        let Some(hash) = hash else { return Ok(Some(None)) };
        if let Some(id) = texts::id_of(&tx, project, hash)? {
            return Ok(Some(Some(id)));
        }
        let Some(data) = entry.new_texts.get(hash) else { return Ok(None) };
        added += data.len() as u64;
        texts::insert(&tx, project, hash, data).map(|id| Some(Some(id)))
    };
    let entry_id = match &entry.previous {
        Some(p) if p.interrupted.is_none() && entry.files[0].0 => {
            let Some(after) = text_id(&hashes[0][1])? else { return Ok(false) };
            let sql = "UPDATE edit_history_files SET after_id = ?1 WHERE id = ?2 AND after_id = ?3";
            if tx.prepare_cached(sql)?.execute(params![after, p.file_id, p.after_id])? == 0 {
                return Ok(false);
            }
            tx.prepare_cached("UPDATE edit_history SET last_edit_at = datetime('now') WHERE id = ?1")?
                .execute([&p.entry_id])?;
            freed += texts::release(&tx, Some(p.after_id))?;
            p.entry_id.clone()
        }
        previous => {
            let id = nanoid::nanoid!();
            tx.execute(
                "INSERT INTO edit_history (id, project_id, user_id, source, summary, group_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![id, project, edit.user_id, edit.source.as_str(), entry.summary, entry.group_id.clone().unwrap_or_else(|| nanoid::nanoid!())],
            )?;
            let mut bytes = ENTRY_OVERHEAD + entry.summary.as_ref().map_or(0, |s| s.len() as u64);
            for ((f, hashes), (keep, diff)) in edit.files.iter().zip(hashes).zip(&entry.files) {
                let mut ids = [None, None];
                if *keep {
                    let (Some(before), Some(after)) = (text_id(&hashes[0])?, text_id(&hashes[1])?) else { return Ok(false) };
                    ids = [before, after];
                }
                bytes += (f.path.len() + diff.as_ref().map_or(0, String::len)) as u64;
                tx.execute(
                    "INSERT INTO edit_history_files (id, history_id, file_path, diff_type, unified_diff, before_id, after_id) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![nanoid::nanoid!(), id, f.path, f.diff_type.as_str(), diff, ids[0], ids[1]],
                )?;
            }
            if let (Some(p), Some(diff)) = (previous, &entry.previous_diff) {
                let sql = "UPDATE edit_history_files SET unified_diff = ?1, before_id = NULL, after_id = NULL WHERE id = ?2 AND after_id = ?3";
                if tx.execute(sql, params![diff, p.file_id, p.after_id])? == 1 {
                    bytes += diff.len() as u64;
                    freed += texts::release(&tx, p.before_id)? + texts::release(&tx, Some(p.after_id))?;
                }
            }
            added += bytes;
            id
        }
    };
    for editor in [&edit.user_id].into_iter().chain(&edit.others) {
        // An account that is gone is written as a visitor.
        tx.prepare_cached(
            "INSERT INTO edit_history_editors (history_id, user_id) \
             SELECT h.id, u.id FROM edit_history h LEFT JOIN users u ON u.id = ?2 WHERE h.id = ?1 AND h.user_id IS NOT u.id \
             AND NOT EXISTS (SELECT 1 FROM edit_history_editors WHERE history_id = h.id AND user_id IS u.id)",
        )?
        .execute(params![entry_id, editor])?;
    }
    cache_update(&tx, project, |v| (v + added).saturating_sub(freed));
    prune_project(&tx, project, REGULAR_BUDGET.load(Ordering::Relaxed), GUEST_BUDGET.load(Ordering::Relaxed), &entry_id)?;
    tx.commit()?;
    Ok(true)
}

/// What a group did to one file.
pub struct GroupFile {
    pub path: String,
    pub diff_type: String,
    pub diff: Option<String>,
    /// Part of the change (or all of it) is too large to show, or was too large to keep.
    pub too_large: bool,
    /// The hashes of the texts before and after the file's last entry, when it keeps them.
    pub before: Option<String>,
    pub after: Option<String>,
    /// Something else changed the file in between, so `before` is not where the group began.
    pub interrupted: bool,
}

/// How long a request waits for its turn to compute diffs.
const SLOT_WAIT: Duration = Duration::from_secs(10);

/// How long one request may compute diffs for a whole group.
const GROUP_DIFFS_MAX: Duration = Duration::from_secs(1);

/// At most this many requests compute diffs at a time; the others wait up to `SLOT_WAIT`.
static DIFF_SLOTS: Semaphore = Semaphore::const_new(2);

/// The changes of a group, one per file (only `path`, when given): the diffs of its entries, oldest first.
pub async fn group_files(db: &Db, project_id: String, group_id: String, path: Option<String>) -> Result<Vec<GroupFile>, AppError> {
    let Ok(slot) = tokio::time::timeout(SLOT_WAIT, DIFF_SLOTS.acquire()).await else {
        return Err(AppError::json(StatusCode::SERVICE_UNAVAILABLE, "The history is busy. Try again shortly."));
    };
    let slot = slot.map_err(AppError::internal)?;
    let db = db.clone();
    crate::storage::blocking(move || {
        let _slot = slot;
        let files = db.call_blocking(|c| Ok(read_group(c, &project_id, &group_id, path.as_deref())?))?;
        let started = Instant::now();
        files
            .into_iter()
            .map(|(mut file, texts, mut diffs)| {
                if let Some([before, after]) = texts {
                    // The other text of a file that was replaced could not be kept.
                    let half = file.diff_type == "modify" && before.is_some() != after.is_some();
                    let in_time = started.elapsed() < GROUP_DIFFS_MAX;
                    let diff = if in_time && !half { diff_of(&file.path, before.as_deref(), after.as_deref())? } else { None };
                    file.too_large |= diff.is_none();
                    diffs.extend(diff);
                }
                file.diff = (!diffs.is_empty()).then(|| diffs.concat());
                Ok(file)
            })
            .collect()
    })
    .await
}

/// The diffs of (path, old text, new text), cut off as the history's are. None for one that is too large, or came
/// after the time or the room for all of them ran out.
pub async fn text_diffs(files: Vec<Option<(String, String, String)>>) -> Result<Vec<Option<String>>, AppError> {
    let slot = tokio::time::timeout(SLOT_WAIT, DIFF_SLOTS.acquire()).await.ok().and_then(Result::ok);
    let busy = || AppError::json(StatusCode::SERVICE_UNAVAILABLE, "The server is busy. Try again shortly.");
    let slot = slot.ok_or_else(busy)?;
    crate::storage::blocking(move || {
        let _slot = slot;
        let (started, mut room) = (Instant::now(), 16 * MAX_DIFF_BYTES);
        let diff = |file: Option<(String, String, String)>| {
            let (path, old, new) = file.filter(|_| started.elapsed() < GROUP_DIFFS_MAX)?;
            let diff = bounded(diff::create_patch(&path, &old, &new)).0?;
            room = room.checked_sub(diff.len())?;
            Some(diff)
        };
        Ok(files.into_iter().map(diff).collect())
    })
    .await
}

/// The text of the project's history with this hash (hex), if it is still kept.
pub async fn kept_text(db: &Db, project_id: &str, hash: &str) -> Result<Option<String>, AppError> {
    let ids = (project_id.to_owned(), hash.to_owned());
    let sql = "SELECT data FROM history_texts WHERE project_id = ?1 AND hash = unhex(?2)";
    let data: Option<Vec<u8>> = db.call(move |c| Ok(c.query_row(sql, ids, |r| r.get(0)).optional()?)).await?;
    data.map(|data| texts::expand(&data)).transpose()
}

type Texts = [Option<Vec<u8>>; 2];
type StoredFile = (GroupFile, Option<Texts>, Vec<String>);

/// Per file the compressed texts of its last entry, if it has any, and the stored diffs of the entries before,
/// oldest first: the newest `MAX_DIFF_BYTES` of them, so an old group of a thousand saves is not read whole.
fn read_group(c: &Connection, project: &str, group: &str, path: Option<&str>) -> rusqlite::Result<Vec<StoredFile>> {
    type Row = (String, String, String, [Option<i64>; 2], bool, [Option<String>; 2]);
    let rows: Vec<Row> = c
        .prepare_cached(
            "SELECT f.file_path, f.diff_type, f.id, f.before_id, f.after_id, COALESCE(h.summary LIKE '%KiB not kept)', 0), \
             lower(NULLIF(hex(b.hash), '')), lower(NULLIF(hex(a.hash), '')) FROM edit_history h JOIN edit_history_files f ON f.history_id = h.id \
             LEFT JOIN history_texts b ON b.id = f.before_id LEFT JOIN history_texts a ON a.id = f.after_id \
             WHERE h.project_id = ?1 AND h.group_id = ?2 AND (?3 IS NULL OR f.file_path = ?3) \
             ORDER BY f.file_path, h.created_at DESC, h.rowid DESC",
        )?
        .query_map(params![project, group, path], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, [r.get(3)?, r.get(4)?], r.get(5)?, [r.get(6)?, r.get(7)?]))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let mut stored = c.prepare_cached("SELECT unified_diff FROM edit_history_files WHERE id = ?1")?;
    let mut files = Vec::new();
    for entries in rows.chunk_by(|a, b| a.0 == b.0) {
        let has_texts = |ids: &[Option<i64>; 2]| ids.iter().any(Option::is_some);
        let (last, first) = (&entries[0], &entries[entries.len() - 1]);
        let [before, after] = last.5.clone();
        let mut file = GroupFile {
            path: last.0.clone(),
            diff_type: first.1.clone(),
            diff: None,
            too_large: false,
            before,
            after,
            interrupted: entries.len() > 1,
        };
        let texts = if has_texts(&last.3) { Some([texts::load(c, last.3[0])?, texts::load(c, last.3[1])?]) } else { None };
        let (mut diffs, mut size) = (Vec::new(), 0);
        for (_, _, id, ids, not_kept, _) in &entries[usize::from(texts.is_some())..] {
            let diff: Option<String> = stored.query_row([id], |r| r.get(0))?;
            size += diff.as_ref().map_or(0, String::len);
            // An earlier entry has its texts still when its diff was too large to replace them.
            file.too_large |= size > MAX_DIFF_BYTES || has_texts(ids) || diff.is_none() && *not_kept;
            if size > MAX_DIFF_BYTES {
                break;
            }
            diffs.extend(diff);
        }
        diffs.reverse();
        files.push((file, texts, diffs));
    }
    Ok(files)
}

/// The texts before and after each file of the history, in the order they were recorded.
#[cfg(test)]
pub(crate) fn kept_texts(conn: &Connection) -> Vec<(Option<String>, Option<String>)> {
    let mut st = conn.prepare("SELECT before_id, after_id FROM edit_history_files ORDER BY rowid").unwrap();
    let ids = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().collect::<Result<Vec<_>, _>>().unwrap();
    let text = |id| texts::load(conn, id).unwrap().map(|data| texts::expand(&data).unwrap());
    ids.into_iter().map(|(before, after)| (text(before), text(after))).collect()
}

/// Held by tests that change the budgets, which are process-wide, and by those that look at what was kept.
#[cfg(test)]
pub(crate) fn test_lock() -> MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
#[allow(clippy::await_holding_lock)] // the test lock is held on purpose
mod tests {
    use super::*;
    use rusqlite::Connection;

    /// The byte cache is process-wide and the tests share project ids: one test at a time.
    fn db() -> (tempfile::TempDir, Db, std::sync::MutexGuard<'static, ()>) {
        let guard = test_lock();
        forget_project_history_bytes("p");
        forget_project_history_bytes("pg");
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::open(dir.path()).unwrap();
        db.call_blocking(|c| {
            c.execute(
                "INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('u', 'local', 'u', 'U')",
                [],
            )?;
            c.execute("INSERT INTO projects (id, name, owner_id) VALUES ('p', 'P', 'u')", [])?;
            Ok(())
        })
        .unwrap();
        (dir, db, guard)
    }

    fn edit(files: Vec<FileChange>) -> RecordEdit {
        RecordEdit {
            project_id: "p".into(),
            user_id: None,
            others: Vec::new(),
            source: EditSource::Edit,
            files,
            summary: Some("Offline edits restored over newer text".into()),
            new_group: true,
        }
    }

    fn modify(path: &str, old: &str, new: &str) -> FileChange {
        FileChange {
            path: path.into(),
            diff_type: DiffType::Modify,
            old_content: Some(old.into()),
            new_content: Some(new.into()),
        }
    }

    fn counts(conn: &Connection) -> (i64, i64) {
        let n = |sql: &str| conn.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
        (n("SELECT COUNT(*) FROM edit_history"), n("SELECT COUNT(*) FROM edit_history_files"))
    }

    /// CI-2: the entry and its file rows are one transaction, so another connection never sees
    /// an entry without its files: a file row that cannot be written leaves nothing behind.
    #[tokio::test]
    async fn an_entry_and_its_files_are_committed_together() {
        let (dir, db, _g) = db();
        let files = vec![modify("a.typ", "Hello world", "Hello world!"), modify("b.typ", "x", "y")];
        record_edit(&db, edit(files), None).await.unwrap();
        let reader = Connection::open(dir.path().join("db.sqlite")).unwrap();
        assert_eq!(counts(&reader), (1, 2));

        // The second file row fails: the entry and the first file row are rolled back.
        db.call_blocking(|c| {
            c.execute_batch(
                "CREATE TEMP TRIGGER fail_b BEFORE INSERT ON edit_history_files WHEN NEW.file_path = 'b.typ' \
                 BEGIN SELECT RAISE(ABORT, 'no'); END;",
            )?;
            Ok(())
        })
        .unwrap();
        let files = vec![modify("a.typ", "1", "2"), modify("b.typ", "3", "4")];
        assert!(record_edit(&db, edit(files), None).await.is_err());
        assert_eq!(counts(&reader), (1, 2));
        // The connection is usable afterwards (no transaction left open).
        record_edit(&db, edit(vec![modify("a.typ", "5", "6")]), None).await.unwrap();
        assert_eq!(counts(&reader), (2, 3));
    }

    fn seed(conn: &Connection, project: &str, n: usize, diff_len: usize) {
        forget_project_history_bytes(project);
        for i in 0..n {
            let hid = format!("{project}-h{i}");
            conn.execute(
                "INSERT INTO edit_history (id, project_id, source, group_id, created_at) VALUES (?1, ?2, 'edit', ?3, ?4)",
                rusqlite::params![hid, project, format!("g{i}"), format!("2026-01-01 00:00:{i:02}")],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO edit_history_files (id, history_id, file_path, diff_type, unified_diff) VALUES (?1, ?2, 'a.typ', 'modify', ?3)",
                rusqlite::params![format!("{hid}-f"), hid, "x".repeat(diff_len)],
            )
            .unwrap();
        }
    }

    fn ids(conn: &Connection, project: &str) -> Vec<String> {
        let mut st = conn.prepare("SELECT id FROM edit_history WHERE project_id = ?1 ORDER BY created_at, id").unwrap();
        st.query_map([project], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect()
    }

    #[test]
    fn prune_deletes_oldest_first_down_to_the_budget() {
        let (_d, db, _g) = db();
        db.call_blocking(|c| {
            seed(c, "p", 5, 100);
            assert_eq!(prune_project(c, "p", 1000, 1, "none")?, 3);
            assert_eq!(ids(c, "p"), vec!["p-h3", "p-h4"]);
            assert_eq!(counts(c), (2, 2));
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn prune_never_deletes_the_entry_just_recorded_and_deletes_older_entries_of_the_same_group() {
        let (_d, db, _g) = db();
        db.call_blocking(|c| {
            seed(c, "p", 3, 100);
            // All three entries share one group; only the kept one survives, even over budget.
            c.execute("UPDATE edit_history SET group_id = 'same'", [])?;
            assert_eq!(prune_project(c, "p", 10, 1, "p-h2")?, 2);
            assert_eq!(ids(c, "p"), vec!["p-h2"]);
            assert_eq!(prune_project(c, "p", 10, 1, "p-h2")?, 0);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn cache_matches_a_fresh_computation_after_prunes() {
        let (_d, db, _g) = db();
        db.call_blocking(|c| {
            seed(c, "p", 6, 100);
            assert_eq!(project_history_bytes(c, "p")?, 6 * 361);
            prune_project(c, "p", 1000, 1, "p-h5")?;
            let cached = project_history_bytes(c, "p")?;
            forget_project_history_bytes("p");
            assert_eq!(project_history_bytes(c, "p")?, cached);
            assert!(cached <= 1000);
            Ok(())
        })
        .unwrap();
    }

    #[tokio::test]
    async fn a_group_kept_open_by_many_entries_is_pruned_to_the_budget() {
        let (_d, db, _g) = db();
        REGULAR_BUDGET.store(2000, Ordering::Relaxed);
        for i in 0..40 {
            let mut e = edit(vec![modify("a.typ", "1", &format!("2{}", "y".repeat(100 + i)))]);
            e.user_id = Some("u".into());
            e.new_group = false;
            record_edit(&db, e, None).await.unwrap();
        }
        REGULAR_BUDGET.store(64 * MIB, Ordering::Relaxed);
        let (n, groups, cached) = db
            .call_blocking(|c| {
                let n: i64 = c.query_row("SELECT COUNT(*) FROM edit_history", [], |r| r.get(0))?;
                let g: i64 = c.query_row("SELECT COUNT(DISTINCT group_id) FROM edit_history", [], |r| r.get(0))?;
                let cached = project_history_bytes(c, "p")?;
                forget_project_history_bytes("p");
                assert_eq!(project_history_bytes(c, "p")?, cached);
                Ok((n, g, cached))
            })
            .unwrap();
        assert_eq!(groups, 1);
        assert!((1..40).contains(&n), "{n}");
        assert!(cached <= 2000, "{cached}");
    }

    #[tokio::test]
    async fn one_row_is_bounded_by_the_diff_cap() {
        let (_d, db, _g) = db();
        let create = FileChange {
            path: "big.typ".into(),
            diff_type: DiffType::Create,
            old_content: None,
            new_content: Some("line of text\n".repeat(25_000)),
        };
        // A budget with no room for texts: every file falls back to a diff.
        REGULAR_BUDGET.store(4, Ordering::Relaxed);
        // Two unrelated 200 KiB texts: any diff of them is over the cap.
        let scattered = modify("m.typ", &"a\n".repeat(100_000), &"b\n".repeat(100_000));
        let small = modify("s.typ", "one\n", "two\n");
        record_edit(&db, edit(vec![create, scattered, small]), None).await.unwrap();
        REGULAR_BUDGET.store(64 * MIB, Ordering::Relaxed);
        let (rows, summary): (Vec<(String, Option<String>)>, String) = db
            .call_blocking(|c| {
                let mut st = c.prepare("SELECT file_path, unified_diff FROM edit_history_files ORDER BY file_path")?;
                let r = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?;
                let s: String = c.query_row("SELECT summary FROM edit_history", [], |r| r.get(0))?;
                Ok((r, s))
            })
            .unwrap();
        assert!(rows[0].1.is_none() && rows[1].1.is_none(), "{rows:?}");
        assert!(rows[2].1.as_deref().unwrap().contains("two"));
        assert_eq!(summary.matches("(large change,").count(), 1, "{summary}");
        assert!(summary.ends_with(" KiB not kept)"), "{summary}");
        let (kept, dropped) = bounded("x".repeat(MAX_DIFF_BYTES + 1));
        assert!(kept.is_none() && dropped == MAX_DIFF_BYTES + 1);
        assert!(bounded("x".repeat(MAX_DIFF_BYTES)).0.is_some());
    }

    #[test]
    fn the_cache_is_keyed_by_database() {
        let (_d1, db1, _g) = db();
        let dir2 = tempfile::tempdir().unwrap();
        let db2 = crate::db::open(dir2.path()).unwrap();
        db2.call_blocking(|c| {
            c.execute("INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('u', 'local', 'u', 'U')", [])?;
            c.execute("INSERT INTO projects (id, name, owner_id) VALUES ('p', 'P', 'u')", [])?;
            Ok(())
        })
        .unwrap();
        db1.call_blocking(|c| {
            seed(c, "p", 2, 100);
            assert!(project_history_bytes(c, "p")? >= 200);
            Ok(())
        })
        .unwrap();
        db2.call_blocking(|c| {
            assert_eq!(project_history_bytes(c, "p")?, 0);
            Ok(())
        })
        .unwrap();
    }

    fn delete(path: &str, old: &str) -> FileChange {
        FileChange { path: path.into(), diff_type: DiffType::Delete, old_content: Some(old.into()), new_content: None }
    }

    #[tokio::test]
    async fn a_delete_keeps_its_text_unless_it_is_a_lossy_binary() {
        let (_d, db, _g) = db();
        let big = "a\n".repeat(140_000);
        record_edit(&db, edit(vec![delete("big.typ", &big), delete("bin.typ", "ab\u{FFFD}cd")]), None).await.unwrap();
        assert_eq!(db.call_blocking(|c| Ok(kept_texts(c))).unwrap(), [(Some(big), None), (None, None)]);
    }

    #[test]
    fn prune_uses_the_guest_budget_for_guest_owned_projects() {
        let (_d, db, _g) = db();
        db.call_blocking(|c| {
            c.execute("INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('g', 'guest', 'g', 'G')", [])?;
            c.execute("INSERT INTO projects (id, name, owner_id) VALUES ('pg', 'PG', 'g')", [])?;
            seed(c, "pg", 4, 100);
            assert_eq!(prune_project(c, "pg", 1_000_000, 900, "none")?, 2);
            assert_eq!(ids(c, "pg"), vec!["pg-h2", "pg-h3"]);
            assert_eq!(prune_project(c, "missing", 1, 1, "none")?, 0);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn budget_zero_deletes_nothing() {
        let (_d, db, _g) = db();
        db.call_blocking(|c| {
            seed(c, "p", 3, 100);
            assert_eq!(prune_project(c, "p", 0, 1, "none")?, 0);
            assert_eq!(counts(c), (3, 3));
            Ok(())
        })
        .unwrap();
    }

    #[tokio::test]
    async fn record_edit_with_default_budgets_deletes_nothing() {
        let (_d, db, _g) = db();
        for i in 0..3 {
            record_edit(&db, edit(vec![modify("a.typ", "1", &format!("2{i}"))]), None).await.unwrap();
        }
        assert_eq!(db.call_blocking(|c| Ok(counts(c))).unwrap(), (3, 3));
    }

    #[tokio::test]
    async fn an_entry_with_no_diff_and_no_summary_counts_overhead_and_path() {
        let (_d, db, _g) = db();
        let mut e = edit(vec![delete("abc.typ", "\u{FFFD}")]);
        e.summary = None;
        record_edit(&db, e, None).await.unwrap();
        db.call_blocking(|c| {
            assert_eq!(exact_bytes(c), 256 + "abc.typ".len() as u64);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn prune_stops_at_90_percent_and_leaves_newer_entries() {
        let (_d, db, _g) = db();
        db.call_blocking(|c| {
            seed(c, "p", 10, 100); // 10 * 361 = 3610
            // Budget 3000: over it, so prune to 2700: 3610 - 3 * 361 = 2527 <= 2700, 2 deletions give 2888 > 2700.
            assert_eq!(prune_project(c, "p", 3000, 1, "none")?, 3);
            assert_eq!(ids(c, "p").first().map(String::as_str), Some("p-h3"));
            assert_eq!(project_history_bytes(c, "p")?, 7 * 361);
            // Within budget: nothing more.
            assert_eq!(prune_project(c, "p", 3000, 1, "none")?, 0);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn ten_thousand_entries_are_pruned_to_the_budget() {
        let (_d, db, _g) = db();
        db.call_blocking(|c| {
            forget_project_history_bytes("p");
            c.execute_batch("BEGIN")?;
            for i in 0..10_000 {
                let hid = format!("p-h{i}");
                c.execute(
                    "INSERT INTO edit_history (id, project_id, source, group_id, created_at) VALUES (?1, 'p', 'edit', ?2, datetime(1700000000 + ?3, 'unixepoch'))",
                    rusqlite::params![hid, format!("g{i}"), i],
                )?;
                c.execute(
                    "INSERT INTO edit_history_files (id, history_id, file_path, diff_type, unified_diff) VALUES (?1, ?2, 'a.typ', 'modify', 'xx')",
                    rusqlite::params![format!("{hid}-f"), hid],
                )?;
            }
            c.execute_batch("COMMIT")?;
            let entry = 256 + 5 + 2;
            assert_eq!(project_history_bytes(c, "p")?, 10_000 * entry);
            let budget = 9_000 * entry; // prune to 8100 entries: 1900 deletions
            let n = prune_project(c, "p", budget, 1, "none")?;
            assert_eq!(n, 1900);
            assert_eq!(project_history_bytes(c, "p")?, 8100 * entry);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn a_cold_fill_racing_an_insert_does_not_store_a_stale_value() {
        let (_d, db, _g) = db();
        db.call_blocking(|c| {
            seed(c, "p", 2, 100);
            // Between the cold computation and its store, an insert lands (and bumps the generation).
            *COLD_HOOK.lock().unwrap() = Some(Box::new(|conn| {
                conn.execute("INSERT INTO edit_history (id, project_id, source, group_id) VALUES ('late', 'p', 'edit', 'gl')", [])
                    .unwrap();
                cache_update(conn, "p", |v| v + ENTRY_OVERHEAD);
            }));
            let stale = project_history_bytes(c, "p")?;
            *COLD_HOOK.lock().unwrap() = None;
            assert_eq!(stale, 2 * 361);
            // Not stored: the next read computes again and sees the new entry.
            assert_eq!(project_history_bytes(c, "p")?, 2 * 361 + 256);
            Ok(())
        })
        .unwrap();
    }

    /// D-204: a forced group is used as is; `record_edit`'s own grouping is unchanged.
    #[tokio::test]
    async fn record_edit_in_group_forces_the_group() {
        let (_dir, db, _g) = db();
        let groups = |db: &Db| {
            db.call_blocking(|c| {
                let mut st = c.prepare("SELECT group_id FROM edit_history ORDER BY rowid")?;
                let rows = st.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .unwrap()
        };
        record_edit(&db, edit(vec![modify("a.typ", "1", "2")]), Some("G".into())).await.unwrap();
        record_edit(&db, edit(vec![modify("b.typ", "2", "3")]), Some("G".into())).await.unwrap();
        record_edit(&db, edit(vec![modify("a.typ", "3", "4")]), None).await.unwrap();
        record_edit(&db, edit(vec![modify("a.typ", "4", "5")]), None).await.unwrap();
        let g = groups(&db);
        assert_eq!(&g[..2], ["G", "G"]);
        // `new_group` edits still each get their own group.
        assert_ne!(g[2], "G");
        assert_ne!(g[2], g[3]);
        // A user's recent edit still groups as before.
        let mut e = edit(vec![modify("a.typ", "5", "6")]);
        e.user_id = Some("u".into());
        e.new_group = false;
        record_edit(&db, e.clone(), None).await.unwrap();
        e.files = vec![modify("b.typ", "6", "7")];
        record_edit(&db, e, None).await.unwrap();
        let g = groups(&db);
        assert_eq!(g[4], g[5]);
    }

    /// The project's cached byte count, checked against a fresh one.
    fn exact_bytes(c: &Connection) -> u64 {
        let cached = project_history_bytes(c, "p").unwrap();
        forget_project_history_bytes("p");
        assert_eq!(project_history_bytes(c, "p").unwrap(), cached);
        cached
    }

    /// One save of main.typ by `user`, in the user's open group.
    async fn save(db: &Db, user: &str, old: &str, new: &str) {
        let user_id = Some(user.to_owned());
        let e = RecordEdit { user_id, summary: None, new_group: false, ..edit(vec![modify("main.typ", old, new)]) };
        record_edit(db, e, None).await.unwrap();
        db.call_blocking(|c| Ok(exact_bytes(c))).unwrap();
    }

    fn some(before: &str, after: &str) -> (Option<String>, Option<String>) {
        (Some(before.into()), Some(after.into()))
    }

    fn texts_stored(db: &Db) -> i64 {
        db.call_blocking(|c| Ok(c.query_row("SELECT COUNT(*) FROM history_texts", [], |r| r.get(0))?)).unwrap()
    }

    /// (group, its diff of main.typ), oldest group first.
    async fn diffs(db: &Db) -> Vec<GroupFile> {
        let groups: Vec<String> = db
            .call_blocking(|c| {
                let mut st = c.prepare("SELECT group_id FROM edit_history GROUP BY group_id ORDER BY MIN(rowid)")?;
                let rows = st.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?;
                Ok(rows)
            })
            .unwrap();
        let mut out = Vec::new();
        for g in groups {
            out.extend(group_files(db, "p".into(), g, Some("main.typ".into())).await.unwrap());
        }
        out
    }

    fn hunks(f: &GroupFile) -> String {
        f.diff.as_deref().unwrap_or("").lines().filter(|l| l.starts_with(['+', '-']) && !l.starts_with("---") && !l.starts_with("+++")).collect()
    }

    #[tokio::test]
    async fn the_saves_of_a_group_are_one_entry_with_the_texts_before_and_after_it() {
        let (_d, db, _g) = db();
        for (old, new) in [("a\n", "a\nb\n"), ("a\nb\n", "a\nb\nc\n"), ("a\nb\nc\n", "a\nb\nd\n")] {
            save(&db, "u", old, new).await;
        }
        db.call_blocking(|c| {
            assert_eq!(counts(c), (1, 1));
            assert_eq!(kept_texts(c), [some("a\n", "a\nb\nd\n")]);
            Ok(())
        })
        .unwrap();
        assert_eq!(texts_stored(&db), 2);
        assert_eq!(hunks(&diffs(&db).await[0]), "+b+d");

        // Five minutes after its first save the group is closed; its last text is the next one's first.
        db.call_blocking(|c| Ok(c.execute("UPDATE edit_history SET created_at = datetime('now', '-5 minutes')", [])?)).unwrap();
        save(&db, "u", "a\nb\nd\n", "a\nb\ne\n").await;
        assert_eq!(diffs(&db).await.iter().map(hunks).collect::<Vec<_>>(), ["+b+d", "-d+e"]);
        assert_eq!(texts_stored(&db), 3);
    }

    #[tokio::test]
    async fn a_group_shows_only_its_own_persons_changes() {
        let (_d, db, _g) = db();
        db.call_blocking(|c| Ok(c.execute("INSERT INTO users (id, auth_provider_id, display_name) VALUES ('v', 'v', 'V')", [])?)).unwrap();
        save(&db, "u", "1\n", "1\nu1\n").await;
        save(&db, "v", "1\nu1\n", "1\nu1\nv\n").await;
        save(&db, "u", "1\nu1\nv\n", "1\nu1\nv\nu2\n").await;
        assert_eq!(diffs(&db).await.iter().map(hunks).collect::<Vec<_>>(), ["+u1+u2", "+v"]);
        // The interrupted entry became a diff; the texts around the other two stay.
        let kept = db.call_blocking(|c| Ok(kept_texts(c))).unwrap();
        assert_eq!(kept, [(None, None), some("1\nu1\n", "1\nu1\nv\n"), some("1\nu1\nv\n", "1\nu1\nv\nu2\n")]);
        assert_eq!(texts_stored(&db), 3);
    }

    #[tokio::test]
    async fn texts_are_not_given_up_for_a_diff_that_is_too_large_to_keep() {
        let (_d, db, _g) = db();
        db.call_blocking(|c| Ok(c.execute("INSERT INTO users (id, auth_provider_id, display_name) VALUES ('v', 'v', 'V')", [])?)).unwrap();
        let old = "old line of text\n".repeat(60_000);
        save(&db, "u", &old, "").await;
        save(&db, "v", "", "v\n").await;
        save(&db, "u", "v\n", "v\nu\n").await;
        let kept = db.call_blocking(|c| Ok(kept_texts(c))).unwrap();
        assert_eq!(kept[0], (Some(old), Some(String::new())));
        let shown = diffs(&db).await;
        assert!(shown[0].too_large);
        assert_eq!(hunks(&shown[0]), "+u");
    }

    #[tokio::test]
    async fn a_save_that_more_than_halves_the_file_starts_a_group() {
        let (_d, db, _g) = db();
        save(&db, "u", "", "typed for a while\n").await;
        save(&db, "u", "typed for a while\n", "").await;
        save(&db, "u", "", "x\n").await;
        let kept = db.call_blocking(|c| Ok(kept_texts(c))).unwrap();
        assert_eq!(kept, [some("", "typed for a while\n"), some("typed for a while\n", "x\n")]);
    }

    #[tokio::test]
    async fn visitors_share_a_group_and_cannot_push_out_other_peoples_history() {
        let (_d, db, _g) = db();
        save(&db, "u", "a\n", "ab\n").await;
        let visit = |old: &str, new: &str| RecordEdit { new_group: false, ..edit(vec![modify("main.typ", old, new)]) };
        for (old, new) in [("ab\n", "abc\n"), ("abc\n", "abcd\n")] {
            record_edit(&db, visit(old, new), None).await.unwrap();
        }
        db.call_blocking(|c| {
            assert_eq!(kept_texts(c), [some("a\n", "ab\n"), some("ab\n", "abcd\n")]);
            // Older than all visits, yet the visits go first.
            c.execute("UPDATE edit_history SET created_at = '2026-01-01' WHERE user_id = 'u'", [])?;
            let budget = exact_bytes(c) - 1;
            assert_eq!(prune_project(c, "p", budget, 1, "none")?, 1);
            assert_eq!(kept_texts(c), [some("a\n", "ab\n")]);
            Ok(())
        })
        .unwrap();
    }

    /// D-550: an entry stays its first editor's and names the others once, also those who join it later.
    #[tokio::test]
    async fn an_entry_keeps_everybody_who_typed_in_it() {
        let (_d, db, _g) = db();
        db.call_blocking(|c| {
            c.execute("INSERT INTO users (id, auth_provider_id, display_name) VALUES ('v', 'v', 'V')", [])?;
            Ok(())
        })
        .unwrap();
        let by_u = |others: &[Option<&str>], old: &str, new: &str| RecordEdit {
            user_id: Some("u".into()),
            others: others.iter().map(|o| o.map(Into::into)).collect(),
            new_group: false,
            ..edit(vec![modify("main.typ", old, new)])
        };
        record_edit(&db, by_u(&[Some("v")], "a\n", "ab\n"), None).await.unwrap();
        // The account "gone" was deleted before its typing was recorded.
        record_edit(&db, by_u(&[Some("v"), None, Some("gone")], "ab\n", "abc\n"), None).await.unwrap();
        db.call_blocking(|c| {
            let editors = |c: &Connection| -> Vec<Option<String>> {
                let mut st = c.prepare("SELECT user_id FROM edit_history_editors ORDER BY rowid").unwrap();
                let rows = st.query_map([], |r| r.get(0)).unwrap();
                rows.collect::<Result<_, _>>().unwrap()
            };
            assert_eq!(kept_texts(c), [some("a\n", "abc\n")]);
            assert_eq!(editors(c), [Some("v".to_owned()), None]);
            exact_bytes(c);
            c.execute("DELETE FROM users WHERE id = 'v'", [])?;
            assert_eq!(editors(c), [None, None]);
            assert_eq!(prune_project(c, "p", 1, 1, "none")?, 1);
            assert!(editors(c).is_empty());
            Ok(())
        })
        .unwrap();
    }

    /// D-550: an entry whose first editor's account is gone is a visitor's, and goes on as one.
    #[tokio::test]
    async fn an_entry_outlives_its_first_editors_account() {
        let (_d, db, _g) = db();
        for (old, new) in [("a\n", "ab\n"), ("ab\n", "abc\n")] {
            let files = vec![modify("main.typ", old, new)];
            let e = RecordEdit { user_id: Some("gone".into()), others: vec![Some("u".into())], new_group: false, ..edit(files) };
            record_edit(&db, e, None).await.unwrap();
        }
        db.call_blocking(|c| {
            assert_eq!(kept_texts(c), [some("a\n", "abc\n")]);
            let sql = "SELECT h.user_id, e.user_id FROM edit_history h JOIN edit_history_editors e ON e.history_id = h.id";
            let who: (Option<String>, String) = c.query_row(sql, [], |r| Ok((r.get(0)?, r.get(1)?)))?;
            assert_eq!(who, (None, "u".into()));
            Ok(())
        })
        .unwrap();
    }

    /// D-511.3: neither the owner nor everybody else with an account pushes out the other's entries.
    #[test]
    fn whoever_holds_more_of_the_history_gives_up_the_oldest_entry() {
        let (_d, db, _g) = db();
        db.call_blocking(|c| {
            c.execute("INSERT INTO users (id, auth_provider_id, display_name) VALUES ('v', 'v', 'V')", [])?;
            // Entries by the owner (u), another account (v) and a visitor (-), oldest first; which are left.
            let left = |users: &str, entries: u64| {
                c.execute_batch("DELETE FROM edit_history_files; DELETE FROM edit_history").unwrap();
                seed(c, "p", users.len(), 100);
                for (i, user) in users.chars().enumerate() {
                    let sql = "UPDATE edit_history SET user_id = NULLIF(?1, '-') WHERE id = ?2";
                    c.execute(sql, params![user.to_string(), format!("p-h{i}")]).unwrap();
                }
                prune_project(c, "p", (entries * 361 * 10).div_ceil(9), 1, &format!("p-h{}", users.len() - 1)).unwrap();
                ids(c, "p").iter().map(|id| id["p-h".len()..].to_string()).collect::<Vec<_>>().join(" ")
            };
            // Somebody else writes a lot: the owner's old entries stay, however often that goes on.
            assert_eq!(left("uuvvvvvvv", 4), "0 1 7 8");
            // The owner writes a lot: the co-author's old entries stay.
            assert_eq!(left("vvuuuuuuu", 4), "0 1 7 8");
            // Visitors go first, newer or not.
            assert_eq!(left("uv--uv-u", 5), "0 1 4 5 7");
            // The one just recorded stays, and doesn't push out others for its size.
            assert_eq!(left("uuv", 1), "1 2");
            assert_eq!(left("uvu", 1), "2");
            assert_eq!(left("uv--", 1), "0 1 3");
            Ok(())
        })
        .unwrap();
    }

    /// D-511.3: what the owner gives up counts for the owner, also when the other's entry holds the same texts.
    #[tokio::test]
    async fn somebody_who_deletes_the_owners_folder_leaves_the_owner_a_share() {
        let (_d, db, _g) = db();
        db.call_blocking(|c| Ok(c.execute("INSERT INTO users (id, auth_provider_id, display_name) VALUES ('v', 'v', 'V')", [])?)).unwrap();
        let text = |n: usize| (0..200).map(|i| texts::hash(&format!("{n} {i}"))).map(|h| format!("{h:?}\n")).collect::<String>();
        let record = |user: &str, files| record_edit(&db, RecordEdit { user_id: Some(user.into()), ..edit(files) }, None);
        for n in 0..8 {
            record("u", vec![FileChange { old_content: None, ..modify(&format!("ch/{n}.typ"), "", &text(n)) }]).await.unwrap();
        }
        for n in 10..18 {
            record("u", vec![modify("main.typ", &text(n), &text(n + 1))]).await.unwrap();
        }
        // 17 texts, and 4 more in the entry that deletes the first 8.
        let held = db.call_blocking(|c| Ok(project_history_bytes(c, "p")?)).unwrap();
        REGULAR_BUDGET.store(held * 20 / 17, Ordering::Relaxed);
        record("v", (0..8).chain(20..24).map(|n| delete(&format!("ch/{n}.typ"), &text(n))).collect()).await.unwrap();
        REGULAR_BUDGET.store(64 * MIB, Ordering::Relaxed);
        db.call_blocking(|c| {
            let owners = "SELECT COUNT(*) FROM edit_history WHERE user_id = 'u'";
            let left = c.query_row(owners, [], |r| r.get::<_, i64>(0))?;
            assert!((10..16).contains(&left), "{left}");
            Ok(())
        })
        .unwrap();
    }

    /// The text that a file which isn't text replaced can be put back, but there is no diff to show.
    #[tokio::test]
    async fn a_change_with_one_text_missing_is_not_shown_as_emptying_the_file() {
        let (_d, db, _g) = db();
        record_edit(&db, edit(vec![FileChange { new_content: None, ..modify("main.typ", "a\n", "") }]), None).await.unwrap();
        let shown = &diffs(&db).await[0];
        assert!(shown.too_large && shown.diff.is_none() && shown.before.is_some());
    }

    /// D-511.2: one entry takes a bounded part of the budget however many files it has, and says what is missing.
    #[tokio::test]
    async fn an_entry_of_many_files_is_bounded() {
        let (_d, db, _g) = db();
        REGULAR_BUDGET.store(4, Ordering::Relaxed);
        let files = (0..5).map(|i| delete(&format!("{i}.typ"), &"line of text\n".repeat(8_000))).collect();
        record_edit(&db, edit(files), None).await.unwrap();
        REGULAR_BUDGET.store(64 * MIB, Ordering::Relaxed);
        db.call_blocking(|c| {
            let sql = "SELECT COUNT(unified_diff), COUNT(*), h.summary LIKE '%KiB not kept)' FROM edit_history_files JOIN edit_history h";
            assert_eq!(c.query_row(sql, [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?, (2, 5, true));
            Ok(())
        })
        .unwrap();

        let dir = tempfile::tempdir().unwrap();
        let st = Storage::new(dir.path());
        for (path, mib) in [("big.csv", 40), ("half.csv", 30), ("small.typ", 0)] {
            st.write_file("p", path, b"").unwrap();
            let file = std::fs::File::options().write(true).open(st.file_path("p", path).unwrap()).unwrap();
            file.set_len(mib * MIB).unwrap();
        }
        let all = ["big.csv", "half.csv", "small.typ"].map(|p| (p.to_owned(), None)).to_vec();
        let (changes, skipped) = file_changes(&st, "p", all);
        let kept: Vec<_> = changes.iter().map(|c| (c.path.as_str(), c.old_content.is_some())).collect();
        assert_eq!((kept, skipped), (vec![("small.typ", true), ("half.csv", true), ("big.csv", false)], 40 * MIB));
        // One that is replaced and doesn't fit is still named.
        let replaced = vec![("big.csv".to_owned(), st.file_path("p", "big.csv").ok())];
        let (changes, skipped) = file_changes(&st, "p", replaced);
        assert_eq!((normalize_files(changes).len(), skipped), (1, 80 * MIB));
    }

    /// The edit is planned, something else is recorded, then the plan is written.
    async fn written_after(db: &Db, planned: RecordEdit, meanwhile: RecordEdit) -> bool {
        let hashes: Vec<_> = planned.files.iter().map(|f| [&f.old_content, &f.new_content].map(|t| t.as_deref().map(texts::hash))).collect();
        let plan = db.call_blocking(|c| Ok(plan(c, &planned, &hashes, None)?)).unwrap();
        let entry = prepare(&planned, &hashes, plan).unwrap();
        record_edit(db, meanwhile, None).await.unwrap();
        db.call_blocking(|c| Ok(write(c, &planned, &hashes, &entry)?)).unwrap()
    }

    #[tokio::test]
    async fn a_plan_overtaken_by_another_entry_is_not_written() {
        let (_d, db, _g) = db();
        let by_u = |path: &str, old: &str, new: &str| RecordEdit { user_id: Some("u".into()), new_group: false, ..edit(vec![modify(path, old, new)]) };
        // Two files saved at once: both found no group, and the second must join the first one's.
        assert!(!written_after(&db, by_u("main.typ", "a\n", "ab\n"), by_u("refs.bib", "r\n", "rs\n")).await);
        save(&db, "u", "a\n", "ab\n").await;
        assert_eq!(diffs(&db).await.len(), 1);
        // The entry it goes on from has another text by now.
        assert!(!written_after(&db, by_u("main.typ", "ab\n", "abc\n"), by_u("main.typ", "ab\n", "abd\n")).await);
        let kept = db.call_blocking(|c| Ok((exact_bytes(c), kept_texts(c)).1)).unwrap();
        assert_eq!(kept, [some("r\n", "rs\n"), some("a\n", "abd\n")]);
    }

    #[tokio::test]
    async fn a_group_says_that_a_change_was_too_large_to_show_or_keep() {
        let (_d, db, _g) = db();
        db.call_blocking(|c| {
            seed(c, "p", 4, 100_000);
            c.execute("UPDATE edit_history SET group_id = IIF(rowid = 1, 'one', 'three')", [])?;
            c.execute("UPDATE edit_history_files SET file_path = 'main.typ', unified_diff = NULL WHERE history_id = 'p-h0'", [])?;
            Ok(c.execute("UPDATE edit_history SET summary = '(large change, 300 KiB not kept)' WHERE id = 'p-h0'", [])?)
        })
        .unwrap();
        let not_kept = group_files(&db, "p".into(), "one".into(), None).await.unwrap();
        assert!(not_kept[0].too_large && not_kept[0].diff.is_none());
        // Of three diffs the newest two fit.
        let cut = group_files(&db, "p".into(), "three".into(), None).await.unwrap();
        assert_eq!((cut[0].too_large, cut[0].diff.as_ref().map(String::len)), (true, Some(200_000)));
    }

    /// The statements of the version before D-504, on the new schema.
    #[tokio::test]
    async fn an_older_server_can_delete_and_its_left_over_texts_go_at_the_next_count() {
        let (_d, db, _g) = db();
        save(&db, "u", "one\n", "two\n").await;
        db.call_blocking(|c| {
            c.execute("DELETE FROM edit_history_files WHERE history_id IN (SELECT id FROM edit_history)", [])?;
            c.execute("DELETE FROM edit_history", [])?;
            forget_project_history_bytes("p");
            assert_eq!(project_history_bytes(c, "p")?, 0);
            Ok(())
        })
        .unwrap();
        assert_eq!(texts_stored(&db), 0);
        save(&db, "u", "one\n", "two\n").await;
        db.call_blocking(|c| Ok(c.execute("DELETE FROM projects WHERE id = 'p'", [])?)).unwrap();
        assert_eq!(texts_stored(&db), 0);
        db.call_blocking(|c| {
            c.execute("INSERT INTO projects (id, name, owner_id) VALUES ('p', 'P', 'u')", [])?;
            forget_project_history_bytes("p");
            Ok(())
        })
        .unwrap();
        save(&db, "u", "one\n", "two\n").await;
        db.call_blocking(|c| {
            let tx = c.transaction()?;
            assert_eq!(crate::db::users::delete_user_rows(&tx, "u")?, ["p"]);
            Ok(tx.commit()?)
        })
        .unwrap();
        assert_eq!(texts_stored(&db), 0);
    }

    #[tokio::test]
    async fn pruning_deletes_a_text_with_the_last_entry_that_uses_it() {
        let (_d, db, _g) = db();
        let text = |i: usize| format!("{i} {}\n", nanoid::nanoid!(400));
        let mut old = text(0);
        for i in 1..20 {
            let new = text(i);
            record_edit(&db, edit(vec![modify("main.typ", &old, &new)]), None).await.unwrap();
            old = new;
        }
        assert_eq!(texts_stored(&db), 20);
        db.call_blocking(|c| {
            let budget = exact_bytes(c) / 2;
            prune_project(c, "p", budget, 1, "none")?;
            assert!(exact_bytes(c) <= budget);
            Ok(())
        })
        .unwrap();
        let entries = db.call_blocking(|c| Ok(counts(c).0)).unwrap();
        assert!((5..12).contains(&entries), "{entries}");
        assert_eq!(texts_stored(&db), entries + 1);
    }

    /// A database as version 4 left it: old entries stay as they are and show every diff of their group.
    #[tokio::test]
    async fn existing_history_survives_the_migration() {
        const PROJECTS: usize = 4;
        const ENTRIES: usize = 1200;
        let _g = test_lock();
        let dir = tempfile::tempdir().unwrap();
        let conn = Connection::open(dir.path().join("db.sqlite")).unwrap();
        crate::db::schema::run(&conn, &crate::db::schema::MIGRATIONS[..4]).unwrap();
        conn.execute_batch(
            "BEGIN; INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('u', 'local', 'u', 'U'), ('g', 'guest', 'g', 'Guest');",
        )
        .unwrap();
        for p in 0..PROJECTS {
            let owner = if p == 1 { "g" } else { "u" };
            conn.execute("INSERT INTO projects (id, name, owner_id) VALUES (?1, 'P', ?2)", params![format!("p{p}"), owner]).unwrap();
            let (mut old, entries) = (String::new(), if p == 0 { ENTRIES } else { 40 });
            for i in 0..entries {
                // Project 0 comes close to its 64 MB.
                let new = format!("{i}\n").repeat(if p == 0 { 12_200 } else { 20 });
                let (user, source, kind, diff) = match i {
                    0 => (Some(owner), "file_create", "create", Some(diff::create_patch("main.typ", "", &new))),
                    1 => (Some(owner), "github_pull", "modify", None),
                    2 => (None, "edit", "modify", Some(diff::create_patch("main.typ", &old, &new))),
                    i if i == entries - 1 => (Some(owner), "file_delete", "delete", Some(diff::create_patch("main.typ", &old, ""))),
                    _ if p == 0 => (Some(owner), "edit", "modify", Some(format!("@@ -1,1 +1,1 @@\n-{i}\n+{new}"))),
                    _ => (Some(owner), "edit", "modify", Some(diff::create_patch("main.typ", &old, &new))),
                };
                let id = format!("h{p}-{i}");
                conn.execute(
                    "INSERT INTO edit_history (id, project_id, user_id, source, summary, group_id, created_at) \
                     VALUES (?1, ?2, ?3, ?4, NULL, ?5, datetime('now', ?6))",
                    params![id, format!("p{p}"), user, source, format!("g{p}-{}", i.max(3) / 4), format!("-{} seconds", 2 * (entries - i))],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO edit_history_files (id, history_id, file_path, diff_type, unified_diff) VALUES (?1, ?2, 'main.typ', ?3, ?4)",
                    params![format!("f{id}"), id, kind, diff],
                )
                .unwrap();
                old = new;
            }
        }
        conn.execute_batch("COMMIT").unwrap();
        let dump = |c: &Connection| -> Vec<Vec<String>> {
            let sql = "SELECT h.id, h.project_id, h.user_id, h.source, h.group_id, h.created_at, f.file_path, f.diff_type, f.unified_diff \
                       FROM edit_history h JOIN edit_history_files f ON f.history_id = h.id ORDER BY h.rowid";
            let mut st = c.prepare(sql).unwrap();
            let rows = st.query_map([], |r| (0..9).map(|i| Ok(format!("{:?}", r.get::<_, Option<String>>(i)?))).collect()).unwrap();
            rows.collect::<Result<_, _>>().unwrap()
        };
        let before = dump(&conn);
        drop(conn);

        let started = Instant::now();
        let db = crate::db::open(dir.path()).unwrap();
        println!("migrated and opened in {:?}", started.elapsed());
        for p in 0..PROJECTS {
            forget_project_history_bytes(&format!("p{p}"));
        }
        db.call_blocking(|c| {
            assert!(dump(c) == before);
            assert!(kept_texts(c).iter().all(|t| *t == (None, None)));
            assert!((55 * MIB..64 * MIB).contains(&project_history_bytes(c, "p0")?), "{}", project_history_bytes(c, "p0")?);
            Ok(())
        })
        .unwrap();
        // The first group holds four entries: created, a pull without a diff, a link visitor's edit, an edit.
        let shown = group_files(&db, "p2".into(), "g2-0".into(), None).await.unwrap();
        assert_eq!((shown.len(), shown[0].diff_type.as_str(), shown[0].too_large), (1, "create", false));
        let shown = hunks(&shown[0]);
        assert!(["+0", "-1", "+2", "-2", "+3"].iter().all(|l| shown.contains(l)) && !shown.contains("+1"), "{shown}");

        // The next save goes on in an old group as in a new one, and prunes old entries at the budget.
        let e = RecordEdit { project_id: "p0".into(), user_id: Some("u".into()), summary: None, new_group: false, ..edit(vec![modify("main.typ", "a\n", "b\n")]) };
        for budget in [64 * MIB, 32 * MIB] {
            REGULAR_BUDGET.store(budget, Ordering::Relaxed);
            record_edit(&db, RecordEdit { new_group: budget < 64 * MIB, ..e.clone() }, None).await.unwrap();
            db.call_blocking(|c| {
                let cached = project_history_bytes(c, "p0")?;
                forget_project_history_bytes("p0");
                assert_eq!(project_history_bytes(c, "p0")?, cached);
                assert!(cached <= budget);
                Ok(())
            })
            .unwrap();
        }
        REGULAR_BUDGET.store(64 * MIB, Ordering::Relaxed);
    }
}
