//! Implemented by R-11.

pub mod diff;

use std::sync::atomic::{AtomicU64, Ordering};

use crate::db::Db;
use crate::error::AppError;
use crate::line_endings::normalize_eol;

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
/// Candidate entries fetched per prune batch (D-446.6).
const PRUNE_BATCH: usize = 64;

type CacheKey = (String, String);

#[derive(Default)]
struct CacheState {
    bytes: std::collections::HashMap<CacheKey, u64>,
    /// Bumped by every insert and every prune of a key, cached or not (D-446.6).
    generation: std::collections::HashMap<CacheKey, u64>,
}

static BYTES_CACHE: std::sync::OnceLock<std::sync::Mutex<CacheState>> = std::sync::OnceLock::new();

fn cache() -> std::sync::MutexGuard<'static, CacheState> {
    BYTES_CACHE
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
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
static COLD_HOOK: std::sync::Mutex<Option<ColdHook>> = std::sync::Mutex::new(None);
/// Test counter: candidate queries issued by the prune.
#[cfg(test)]
static CANDIDATE_QUERIES: AtomicU64 = AtomicU64::new(0);

/// The bytes of one project's edit history (D-444.2, D-446.6): per entry 256 + summary + for each file
/// its path and diff. Computed once per project per process, then kept exact by `record_edit` and the
/// prune. A cold result is stored only when no insert or prune of the project ran meanwhile.
pub fn project_history_bytes(conn: &rusqlite::Connection, project_id: &str) -> rusqlite::Result<u64> {
    let k = key(conn, project_id);
    let gen_before = {
        let c = cache();
        if let Some(v) = c.bytes.get(&k) {
            return Ok(*v);
        }
        c.generation.get(&k).copied().unwrap_or(0)
    };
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
    let total = entries.max(0) as u64 + files.max(0) as u64;
    #[cfg(test)]
    if let Some(h) = COLD_HOOK.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        h(conn);
    }
    let mut c = cache();
    if c.generation.get(&k).copied().unwrap_or(0) == gen_before {
        c.bytes.insert(k, total);
    }
    Ok(total)
}

fn cache_add(conn: &rusqlite::Connection, project_id: &str, bytes: u64) {
    let k = key(conn, project_id);
    let mut c = cache();
    bump(&mut c, &k);
    if let Some(v) = c.bytes.get_mut(&k) {
        *v = v.saturating_add(bytes);
    }
}

fn cache_sub(conn: &rusqlite::Connection, project_id: &str, bytes: u64) {
    let k = key(conn, project_id);
    let mut c = cache();
    bump(&mut c, &k);
    if let Some(v) = c.bytes.get_mut(&k) {
        *v = v.saturating_sub(bytes);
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

/// Delete the oldest history entries (with their files) of a project once its history bytes exceed
/// its budget, until they are at most 90 % of it (D-446.6); never the entry `keep_entry_id` (D-444.1).
/// Candidates come 64 at a time. Returns how many entries were deleted.
pub(crate) fn prune_project(
    conn: &rusqlite::Connection,
    project_id: &str,
    regular: u64,
    guest: u64,
    keep_entry_id: &str,
) -> rusqlite::Result<u64> {
    let is_guest: Option<bool> = match conn.query_row(
        "SELECT u.auth_provider = 'guest' FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.id = ?1",
        [project_id],
        |r| r.get(0),
    ) {
        Ok(v) => Some(v),
        Err(rusqlite::Error::QueryReturnedNoRows) => None,
        Err(e) => return Err(e),
    };
    let Some(is_guest) = is_guest else { return Ok(0) };
    let budget = if is_guest { guest } else { regular };
    if budget == 0 {
        return Ok(0);
    }
    let mut bytes = project_history_bytes(conn, project_id)?;
    if bytes <= budget {
        return Ok(0);
    }
    let target = budget.saturating_mul(9) / 10;
    let mut deleted = 0;
    while bytes > target {
        #[cfg(test)]
        CANDIDATE_QUERIES.fetch_add(1, Ordering::Relaxed);
        let ids: Vec<String> = {
            let mut stmt = conn.prepare_cached(
                "SELECT id FROM edit_history WHERE project_id = ?1 AND id != ?2 ORDER BY created_at, rowid LIMIT 64",
            )?;
            let rows = stmt.query_map(rusqlite::params![project_id, keep_entry_id], |r| r.get(0))?;
            rows.collect::<rusqlite::Result<_>>()?
        };
        if ids.is_empty() {
            break;
        }
        let marks = vec!["?"; ids.len()].join(",");
        let sql = format!(
            "SELECT h.id, {ENTRY_OVERHEAD} + COALESCE(length(CAST(h.summary AS BLOB)), 0) + COALESCE((SELECT SUM(length(CAST(f.file_path AS BLOB)) + length(CAST(COALESCE(f.unified_diff,'') AS BLOB))) FROM edit_history_files f WHERE f.history_id = h.id), 0) \
             FROM edit_history h WHERE h.id IN ({marks})"
        );
        let sizes: std::collections::HashMap<String, i64> = {
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(rusqlite::params_from_iter(ids.iter()), |r| Ok((r.get(0)?, r.get(1)?)))?;
            rows.collect::<rusqlite::Result<_>>()?
        };
        debug_assert!(ids.len() <= PRUNE_BATCH);
        for id in ids {
            if bytes <= target {
                break;
            }
            conn.execute("DELETE FROM edit_history_files WHERE history_id = ?1", [&id])?;
            conn.execute("DELETE FROM edit_history WHERE id = ?1", [&id])?;
            let size = sizes.get(&id).copied().unwrap_or(0).max(0) as u64;
            bytes = bytes.saturating_sub(size);
            cache_sub(conn, project_id, size);
            deleted += 1;
        }
    }
    Ok(deleted)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditSource {
    Edit,
    GithubPull,
    FileCreate,
    FileDelete,
}

impl EditSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            EditSource::Edit => "edit",
            EditSource::GithubPull => "github_pull",
            EditSource::FileCreate => "file_create",
            EditSource::FileDelete => "file_delete",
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
    pub user_id: Option<String>,
    pub source: EditSource,
    pub files: Vec<FileChange>,
    pub summary: Option<String>,
    /// Start a group of its own even for an edit by a user with one in the last 5 minutes (D-039).
    pub new_group: bool,
}

const GROUP_WINDOW_MS: i64 = 5 * 60 * 1000;

impl DiffType {
    fn as_str(&self) -> &'static str {
        match self {
            DiffType::Create => "create",
            DiffType::Modify => "modify",
            DiffType::Delete => "delete",
        }
    }
}

/// D-445.1: a single file's diff longer than this is not stored.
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
        let n = patch.len();
        (None, n)
    } else {
        (Some(patch), 0)
    }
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
        .filter(|f| !(f.diff_type == DiffType::Modify && f.old_content == f.new_content))
        .collect()
}

/// Record an edit history entry with unified diffs (lib/history.ts recordEdit).
///
/// The entry and its file rows are committed in one transaction (CI-2): committed one statement
/// at a time, another connection (the parity harness, an sqlite3 shell) could read an entry
/// whose diff was not there yet, for as long as the next commit took. With synchronous=FULL each
/// of those commits waits for an fsync, which on Linux takes milliseconds. Node commits them one
/// by one too, but with no fsync between (better-sqlite3 runs WAL at synchronous=NORMAL), so its
/// gap is a fraction of a millisecond.
pub async fn record_edit(db: &Db, edit: RecordEdit) -> Result<(), AppError> {
    record_edit_with(db, edit, None).await
}

/// D-204: records exactly as `record_edit` does, but into `group_id` with no group lookup.
pub async fn record_edit_in_group(db: &Db, edit: RecordEdit, group_id: String) -> Result<(), AppError> {
    record_edit_with(db, edit, Some(group_id)).await
}

async fn record_edit_with(db: &Db, mut edit: RecordEdit, forced_group: Option<String>) -> Result<(), AppError> {
    // D-904: diff text with normalised line endings; drop EOL-only modifies.
    edit.files = normalize_files(std::mem::take(&mut edit.files));
    if edit.files.is_empty() {
        return Ok(());
    }
    // Diffs can be huge: compute them before taking the DB mutex.
    let mut dropped = 0usize;
    let diffs: Vec<Option<String>> = edit
        .files
        .iter()
        .map(|f| {
            let (d, n) = unified_diff(f);
            dropped += n;
            d
        })
        .collect();
    if dropped > 0 {
        let note = format!("(large change, {} KiB not kept)", dropped.div_ceil(1024));
        edit.summary = Some(match edit.summary.take().filter(|s| !s.is_empty()) {
            Some(s) => format!("{s} {note}"),
            None => note,
        });
    }
    db.call(move |conn| {
        let project_id = edit.project_id.clone();
        let r = (|| {
        // Immediate: the group lookup and the inserts see and write one state (D-017).
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut group_id: Option<String> = forced_group;
        if group_id.is_none() && edit.source == EditSource::Edit && !edit.new_group {
            if let Some(uid) = edit.user_id.as_deref() {
                let recent: Option<(String, Option<String>)> = tx
                    .query_row(
                        "SELECT group_id, created_at FROM edit_history WHERE project_id = ?1 AND user_id = ?2 AND source = 'edit' ORDER BY created_at DESC LIMIT 1",
                        rusqlite::params![edit.project_id, uid],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .map(Some)
                    .or_else(|e| match e {
                        rusqlite::Error::QueryReturnedNoRows => Ok(None),
                        e => Err(e),
                    })?;
                if let Some((gid, created_at)) = recent {
                    // Node: createdAt! (a NULL would throw); a NULL or unparseable date gives NaN
                    // there, and NaN < window is false, so a new group.
                    let created_at = created_at.unwrap_or_default();
                    let with_z = if created_at.ends_with('Z') { created_at } else { format!("{created_at}Z") };
                    if let Some(t) = crate::time::parse_js_date(&with_z) {
                        let elapsed = crate::time::now_millis() - t.timestamp_millis();
                        if elapsed < GROUP_WINDOW_MS {
                            group_id = Some(gid);
                        }
                    }
                }
            }
        }
        let group_id = group_id.unwrap_or_else(|| nanoid::nanoid!());

        let history_id = nanoid::nanoid!();
        let summary = edit.summary.as_deref().filter(|s| !s.is_empty());
        tx.execute(
            "INSERT INTO edit_history (id, project_id, user_id, source, summary, group_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![history_id, edit.project_id, edit.user_id, edit.source.as_str(), summary, group_id],
        )?;
        for (f, diff) in edit.files.iter().zip(diffs.iter()) {
            tx.execute(
                "INSERT INTO edit_history_files (id, history_id, file_path, diff_type, unified_diff) VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![nanoid::nanoid!(), history_id, f.path, f.diff_type.as_str(), diff],
            )?;
        }
        let entry_bytes = ENTRY_OVERHEAD
            + summary.map_or(0, |s| s.len() as u64)
            + edit.files.iter().map(|f| f.path.len() as u64).sum::<u64>()
            + diffs.iter().flatten().map(|d| d.len() as u64).sum::<u64>();
        cache_add(&tx, &edit.project_id, entry_bytes);
        prune_project(&tx, &edit.project_id, REGULAR_BUDGET.load(Ordering::Relaxed), GUEST_BUDGET.load(Ordering::Relaxed), &history_id)?;
        tx.commit()?;
        Ok(())
        })();
        if r.is_err() {
            // The transaction rolled back: the cached count may be ahead of the database.
            forget_project_history_bytes(&project_id);
        }
        r
    })
    .await
}

#[cfg(test)]
#[allow(clippy::await_holding_lock)] // the test lock is held on purpose
mod tests {
    use super::*;
    use rusqlite::Connection;

    static TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// The byte cache is process-wide and the tests share project ids: one test at a time.
    fn db() -> (tempfile::TempDir, Db, std::sync::MutexGuard<'static, ()>) {
        let guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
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
        record_edit(&db, edit(files)).await.unwrap();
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
        assert!(record_edit(&db, edit(files)).await.is_err());
        assert_eq!(counts(&reader), (1, 2));
        // The connection is usable afterwards (no transaction left open).
        record_edit(&db, edit(vec![modify("a.typ", "5", "6")])).await.unwrap();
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
            record_edit(&db, e).await.unwrap();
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
        // Two unrelated 200 KiB texts: any diff of them is over the cap.
        let scattered = modify("m.typ", &"a\n".repeat(100_000), &"b\n".repeat(100_000));
        let small = modify("s.typ", "one\n", "two\n");
        record_edit(&db, edit(vec![create, scattered, small])).await.unwrap();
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

    #[tokio::test]
    async fn a_large_or_binary_delete_keeps_no_diff_and_a_small_one_keeps_it() {
        let (_d, db, _g) = db();
        let del = |path: &str, old: String| FileChange {
            path: path.into(),
            diff_type: DiffType::Delete,
            old_content: Some(old),
            new_content: None,
        };
        let files = vec![
            del("big.typ", "a\n".repeat(140_000)),
            del("bin.typ", "ab\u{FFFD}cd".into()),
            del("small.typ", "hello\n".into()),
        ];
        record_edit(&db, edit(files)).await.unwrap();
        let rows: Vec<(String, Option<String>)> = db
            .call_blocking(|c| {
                let mut st = c.prepare("SELECT file_path, unified_diff FROM edit_history_files ORDER BY file_path")?;
                let r = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?;
                Ok(r)
            })
            .unwrap();
        assert_eq!(rows.len(), 3);
        assert!(rows[0].1.is_none() && rows[1].1 .is_none(), "{rows:?}");
        assert!(rows[2].1.as_deref().unwrap().contains("hello"));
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
            record_edit(&db, edit(vec![modify("a.typ", "1", &format!("2{i}"))])).await.unwrap();
        }
        assert_eq!(db.call_blocking(|c| Ok(counts(c))).unwrap(), (3, 3));
    }

    #[tokio::test]
    async fn an_entry_with_no_diff_and_no_summary_counts_overhead_and_path() {
        let (_d, db, _g) = db();
        let mut e = edit(vec![FileChange {
            path: "abc.typ".into(),
            diff_type: DiffType::Delete,
            old_content: Some("x".repeat(MAX_DIFF_BYTES + 1)),
            new_content: None,
        }]);
        e.summary = None;
        record_edit(&db, e).await.unwrap();
        db.call_blocking(|c| {
            let rows: i64 = c.query_row("SELECT COUNT(*) FROM edit_history_files WHERE unified_diff IS NULL", [], |r| r.get(0))?;
            let s: Option<String> = c.query_row("SELECT summary FROM edit_history", [], |r| r.get(0))?;
            // The large-change note is the summary; remove it to get the bare shape.
            c.execute("UPDATE edit_history SET summary = NULL", [])?;
            assert_eq!(rows, 1);
            assert!(s.is_some());
            let cached = project_history_bytes(c, "p")?;
            forget_project_history_bytes("p");
            assert_eq!(project_history_bytes(c, "p")?, 256 + "abc.typ".len() as u64);
            assert!(cached > 256 + 7);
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
    fn ten_thousand_entries_prune_without_a_full_scan() {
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
            CANDIDATE_QUERIES.store(0, Ordering::Relaxed);
            let budget = 9_000 * entry; // prune to 8100 entries: 1900 deletions
            let n = prune_project(c, "p", budget, 1, "none")?;
            assert_eq!(n, 1900);
            let queries = CANDIDATE_QUERIES.load(Ordering::Relaxed);
            assert!((29..=31).contains(&queries), "{queries}");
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
                cache_add(conn, "p", ENTRY_OVERHEAD);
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
        record_edit_in_group(&db, edit(vec![modify("a.typ", "1", "2")]), "G".into()).await.unwrap();
        record_edit_in_group(&db, edit(vec![modify("a.typ", "2", "3")]), "G".into()).await.unwrap();
        record_edit(&db, edit(vec![modify("a.typ", "3", "4")])).await.unwrap();
        record_edit(&db, edit(vec![modify("a.typ", "4", "5")])).await.unwrap();
        let g = groups(&db);
        assert_eq!(&g[..2], ["G", "G"]);
        // `new_group` edits still each get their own group.
        assert_ne!(g[2], "G");
        assert_ne!(g[2], g[3]);
        // A user's recent edit still groups as before.
        let mut e = edit(vec![modify("a.typ", "5", "6")]);
        e.user_id = Some("u".into());
        e.new_group = false;
        record_edit(&db, e.clone()).await.unwrap();
        e.files = vec![modify("a.typ", "6", "7")];
        record_edit(&db, e).await.unwrap();
        let g = groups(&db);
        assert_eq!(g[4], g[5]);
    }
}
