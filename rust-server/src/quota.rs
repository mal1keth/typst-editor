//! Per-account disk quota and the free-disk guard (D-440). Rust only: Node has neither.
//!
//! An account's usage is the bytes on disk of every project it owns plus the bytes of those projects'
//! edit history (D-443.1), measured together and cached together.

use std::collections::HashMap;
use std::ffi::CString;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use axum::http::StatusCode;
use rusqlite::OptionalExtension;

use crate::db::Db;
use crate::error::AppError;
use crate::storage::Storage;

pub const QUOTA_CODE: &str = "quota_exceeded";
pub const DISK_FULL_CODE: &str = "disk_full";
pub const PROJECT_LIMIT_CODE: &str = "project_limit";
pub const DISK_FULL_MESSAGE: &str =
    "The server is low on disk space, so nothing new can be saved right now. Try again later.";
/// Close reason (1009) of a WebSocket document whose save would go over the quota; under 123 bytes.
pub const QUOTA_CLOSE_REASON: &str = "Storage limit reached. Delete documents to free space.";
/// How long a measured usage is reused for writes that fit.
pub const USAGE_TTL: Duration = Duration::from_secs(60);
/// A refusal always rests on a measurement at most this old.
pub const RECHECK_AFTER: Duration = Duration::from_secs(2);
/// Most accounts whose usage is cached.
pub const MAX_CACHED_ACCOUNTS: usize = 10_000;
/// One filesystem block: every file and directory counts at least this much (D-444.5).
pub const BLOCK: u64 = 4096;
/// Growth is refused (DiskFull) while the filesystem has fewer free inodes than this (D-444.5).
pub const MIN_FREE_INODES: u64 = 20_000;
/// How long a passed growing write is assumed not to be on disk yet (D-446.4): it counts as pending until then.
/// This is the default of `QUOTA_LAND_WITHIN_MS` (D-446.9, see `Quota::with_land_within`).
pub const LAND_WITHIN: Duration = Duration::from_secs(30);

/// What a write adds to an account's usage (D-446.5): its bytes, plus for a text file its history entry
/// (`min(old_len + new_len, 256 KiB)`), plus one block for a new entry and one per new directory.
pub fn write_cost(path: &str, new_len: u64, old_len: u64, is_new_entry: bool, new_dirs: u64) -> u64 {
    // D-446.5: the history entry of a text write holds at most the old and new text, capped at 256 KiB.
    let history = if crate::github::push_line_endings::is_text_path(path) {
        old_len.saturating_add(new_len).min(262_144)
    } else {
        0
    };
    new_len
        .saturating_add(history)
        .saturating_add(BLOCK.saturating_mul(u64::from(is_new_entry).saturating_add(new_dirs)))
}

/// What a write adds to the files themselves (D-446.8): its bytes plus one block for a new entry and one per new
/// directory, without the history estimate. The free-disk guard decides on this growth only.
pub fn file_cost(new_len: u64, is_new_entry: bool, new_dirs: u64) -> u64 {
    new_len.saturating_add(BLOCK.saturating_mul(u64::from(is_new_entry).saturating_add(new_dirs)))
}

pub fn quota_message(limit_bytes: u64) -> String {
    format!(
        "Storage limit reached: your documents and their edit history can use up to {} MB. Delete documents you no longer need to free space.",
        limit_bytes / (1024 * 1024)
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    Quota { limit_bytes: u64 },
    DiskFull,
    ProjectLimit { limit: u64 },
}

impl Refusal {
    /// Quota -> 413 `quota_exceeded`; DiskFull -> 507 `disk_full`; ProjectLimit -> 403 `project_limit`.
    pub fn into_error(self) -> AppError {
        match self {
            Refusal::Quota { limit_bytes } => {
                AppError::json_code(StatusCode::PAYLOAD_TOO_LARGE, quota_message(limit_bytes), QUOTA_CODE)
            }
            Refusal::DiskFull => {
                AppError::json_code(StatusCode::INSUFFICIENT_STORAGE, DISK_FULL_MESSAGE, DISK_FULL_CODE)
            }
            Refusal::ProjectLimit { limit } => AppError::json_code(
                StatusCode::FORBIDDEN,
                format!("You have reached the limit of {limit} documents. Delete some to create more."),
                PROJECT_LIMIT_CODE,
            ),
        }
    }
}

/// A cached walk figure; `measured_at` is when the walk started.
#[derive(Clone, Copy)]
struct Usage {
    bytes: u64,
    measured_at: Instant,
}

/// Per-owner state that `Reservation::drop` touches (so a std mutex, never held across an await or a walk).
#[derive(Default)]
struct OwnerState {
    /// Active reservations.
    reserved: u64,
    /// Passed growing writes that may not be on disk yet: (bytes, expires_at).
    pendings: Vec<(u64, Instant)>,
    /// A cached figure whose walk started before this is not used.
    invalid_before: Option<Instant>,
    /// Bytes of every reservation released so far (monotonic).
    released_total: u64,
}

struct Inner {
    limit_bytes: u64,
    min_free_bytes: u64,
    max_projects: u64,
    land_within: Duration,
    /// `RECOVERY_OWNER_MAX_MB` in bytes (D-448.1); 0 = no cap.
    recovery_cap_bytes: u64,
    data_dir: PathBuf,
    usage: Mutex<HashMap<String, Usage>>,
    slots: Mutex<HashMap<String, Weak<Slot>>>,
    owners: Mutex<HashMap<String, OwnerState>>,
    /// Test seam: runs inside a walk, after the project list is read (see `walk_checked`).
    #[cfg(test)]
    walk_hook: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
}

/// Per-owner serialisation (D-444.6): the async mutex held across measure, compare and grow. The map holds it
/// weakly (dropped when unused); a guard keeps it alive.
type Slot = tokio::sync::Mutex<()>;

#[derive(Clone)]
pub struct Quota {
    inner: Arc<Inner>,
}

impl Quota {
    pub fn new(limit_bytes: u64, min_free_bytes: u64, max_projects: u64, data_dir: &Path) -> Quota {
        Quota {
            inner: Arc::new(Inner {
                limit_bytes,
                min_free_bytes,
                max_projects,
                land_within: LAND_WITHIN,
                recovery_cap_bytes: 0,
                data_dir: data_dir.to_path_buf(),
                usage: Mutex::new(HashMap::new()),
                slots: Mutex::new(HashMap::new()),
                owners: Mutex::new(HashMap::new()),
                #[cfg(test)]
                walk_hook: Mutex::new(None),
            }),
        }
    }

    /// D-446.9: how long a passed growing write counts as pending (`QUOTA_LAND_WITHIN_MS`); call right after `new`.
    pub fn with_land_within(mut self, land_within: Duration) -> Quota {
        if let Some(inner) = Arc::get_mut(&mut self.inner) {
            inner.land_within = land_within;
        }
        self
    }

    /// D-448.1: the bytes of recovery files one owner may keep (`RECOVERY_OWNER_MAX_MB`); 0 = no cap. Call right after `new`.
    pub fn with_recovery_cap(mut self, bytes: u64) -> Quota {
        if let Some(inner) = Arc::get_mut(&mut self.inner) {
            inner.recovery_cap_bytes = bytes;
        }
        self
    }

    /// D-448.1: the per-owner cap on recovery file bytes; 0 = no cap.
    pub fn recovery_cap_bytes(&self) -> u64 {
        self.inner.recovery_cap_bytes
    }

    /// D-448.1: whether the free-disk and inode guard refuses `growth` bytes of file growth (off when
    /// `MIN_FREE_DISK_MB` is 0 or `growth` is 0). A failed statvfs lets it pass (D-447.6).
    pub fn disk_guard_refuses(&self, growth: u64) -> bool {
        if self.inner.min_free_bytes == 0 || growth == 0 {
            return false;
        }
        match free_disk_bytes(&self.inner.data_dir) {
            Some(free) => {
                if free < self.inner.min_free_bytes.saturating_add(growth) {
                    return true;
                }
            }
            None => log_statvfs_failed("free-disk guard"),
        }
        free_inodes(&self.inner.data_dir).is_some_and(|n| n < MIN_FREE_INODES)
    }

    pub fn disabled() -> Quota {
        Quota::new(0, 0, 0, Path::new(""))
    }

    pub fn limit_bytes(&self) -> u64 {
        self.inner.limit_bytes
    }

    pub fn min_free_bytes(&self) -> u64 {
        self.inner.min_free_bytes
    }

    /// `ACCOUNT_MAX_PROJECTS` (D-443.4); 0 = off.
    pub fn max_projects(&self) -> u64 {
        self.inner.max_projects
    }

    /// Whether the byte checks (quota or disk guard) do anything.
    pub fn enabled(&self) -> bool {
        self.inner.limit_bytes > 0 || self.inner.min_free_bytes > 0
    }

    /// The cached figure, any age.
    pub fn cached_usage(&self, owner_id: &str) -> Option<u64> {
        self.lock().get(owner_id).map(|u| u.bytes)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Usage>> {
        self.inner.usage.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn cached(&self, owner_id: &str) -> Option<Usage> {
        self.lock().get(owner_id).copied()
    }

    fn store(&self, owner_id: &str, bytes: u64, now: Instant) {
        let mut map = self.lock();
        if !map.contains_key(owner_id) && map.len() >= MAX_CACHED_ACCOUNTS {
            map.retain(|_, u| now.saturating_duration_since(u.measured_at) < USAGE_TTL);
            if map.len() >= MAX_CACHED_ACCOUNTS {
                map.clear();
            }
        }
        map.insert(owner_id.to_string(), Usage { bytes, measured_at: now });
    }

    fn slot(&self, owner_id: &str) -> Arc<Slot> {
        let mut map = self.inner.slots.lock().unwrap_or_else(|p| p.into_inner());
        map.retain(|_, w| w.strong_count() > 0);
        if let Some(s) = map.get(owner_id).and_then(Weak::upgrade) {
            return s;
        }
        let s = Arc::new(tokio::sync::Mutex::new(()));
        map.insert(owner_id.to_string(), Arc::downgrade(&s));
        s
    }

    /// The same per-owner async mutex the checks hold, for claims (D-446.7). Never call it from inside a check.
    pub async fn lock_owner(&self, owner_id: &str) -> tokio::sync::OwnedMutexGuard<()> {
        self.slot(owner_id).lock_owned().await
    }

    fn with_state<R>(&self, owner_id: &str, f: impl FnOnce(&mut OwnerState) -> R) -> R {
        self.with_state_capped(owner_id, MAX_CACHED_ACCOUNTS, f)
    }

    /// `with_state` with the owner cap given (a test seam). An owner whose state is trimmed past the cap
    /// loses its cached usage in the same step (D-447.3), so a figure never outlives the invalid_before /
    /// released_total / pendings that guard it.
    fn with_state_capped<R>(&self, owner_id: &str, cap: usize, f: impl FnOnce(&mut OwnerState) -> R) -> R {
        let mut map = self.inner.owners.lock().unwrap_or_else(|p| p.into_inner());
        if !map.contains_key(owner_id) && map.len() >= cap {
            let mut evicted: Vec<String> = Vec::new();
            map.retain(|k, st| {
                let keep = st.reserved > 0 || !st.pendings.is_empty();
                if !keep {
                    evicted.push(k.clone());
                }
                keep
            });
            if !evicted.is_empty() {
                let mut usage = self.lock();
                for k in &evicted {
                    usage.remove(k);
                }
            }
        }
        f(map.entry(owner_id.to_string()).or_default())
    }

    #[cfg(test)]
    fn reserved_bytes(&self, owner_id: &str) -> u64 {
        self.inner.owners.lock().unwrap_or_else(|p| p.into_inner()).get(owner_id).map_or(0, |st| st.reserved)
    }

    fn add_reserved(&self, owner_id: &str, bytes: u64) {
        self.with_state(owner_id, |st| st.reserved = st.reserved.saturating_add(bytes));
    }

    /// A reservation ends: its bytes are on disk or never were, so every figure measured before now is stale.
    fn release_reserved(&self, owner_id: &str, bytes: u64, now: Instant) {
        self.with_state(owner_id, |st| {
            st.reserved = st.reserved.saturating_sub(bytes);
            st.invalid_before = Some(st.invalid_before.map_or(now, |t| t.max(now)));
            st.released_total = st.released_total.saturating_add(bytes);
        });
    }

    fn released_total(&self, owner_id: &str) -> u64 {
        self.with_state(owner_id, |st| st.released_total)
    }

    /// Drop the pendings expired at `now` (each invalidates the figures measured before its expiry), then
    /// return (live pendings + active reservations, invalid_before).
    fn settle(&self, owner_id: &str, now: Instant) -> (u64, Option<Instant>) {
        self.with_state(owner_id, |st| {
            let mut invalid = st.invalid_before;
            st.pendings.retain(|&(_, expires)| {
                if expires <= now {
                    invalid = Some(invalid.map_or(expires, |t| t.max(expires)));
                    false
                } else {
                    true
                }
            });
            st.invalid_before = invalid;
            let pending = st.pendings.iter().fold(st.reserved, |a, &(b, _)| a.saturating_add(b));
            (pending, invalid)
        })
    }

    fn add_pending(&self, owner_id: &str, bytes: u64, expires_at: Instant) {
        self.with_state(owner_id, |st| st.pendings.push((bytes, expires_at)));
    }

}

/// Bytes kept reserved for an owner by a long write (GitHub import or pull) until it is dropped (D-444.6).
/// Usage = measured + active reservations.
pub struct Reservation {
    held: Option<(Quota, String, u64)>,
}

impl Reservation {
    fn empty() -> Reservation {
        Reservation { held: None }
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        if let Some((q, owner, bytes)) = self.held.take() {
            q.release_reserved(&owner, bytes, Instant::now());
        }
    }
}

/// D-448.4: the statvfs failure ERROR (D-447.6), at most once a minute.
fn log_statvfs_failed(guard: &str) {
    static LAST: Mutex<Option<Instant>> = Mutex::new(None);
    let mut last = LAST.lock().unwrap_or_else(|p| p.into_inner());
    let now = Instant::now();
    if last.is_some_and(|t| now.saturating_duration_since(t) < Duration::from_secs(60)) {
        return;
    }
    *last = Some(now);
    tracing::error!("statvfs failed on the data directory; {guard} passes (D-447.6)");
}

/// Available bytes on the filesystem holding `path` (statvfs f_bavail * f_frsize); None on error.
pub fn free_disk_bytes(path: &Path) -> Option<u64> {
    let c = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: `c` is a valid NUL-terminated path and `s` is a zeroed statvfs the call fills in.
    let rc = unsafe { libc::statvfs(c.as_ptr(), &mut s) };
    if rc != 0 {
        return None;
    }
    #[allow(clippy::unnecessary_cast)] // the field widths differ between Linux and macOS
    Some((s.f_bavail as u64).saturating_mul(s.f_frsize as u64))
}

/// Free inodes available on the filesystem holding `path` (statvfs f_favail); None on error or when the
/// filesystem reports no inode count.
pub fn free_inodes(path: &Path) -> Option<u64> {
    let c = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: `c` is a valid NUL-terminated path and `s` is a zeroed statvfs the call fills in.
    let rc = unsafe { libc::statvfs(c.as_ptr(), &mut s) };
    if rc != 0 {
        // D-447.6: fail open (the inode guard passes), logged.
        log_statvfs_failed("inode guard");
        return None;
    }
    if s.f_files == 0 {
        return None;
    }
    #[allow(clippy::unnecessary_cast)] // the field widths differ between Linux and macOS
    Some(s.f_favail as u64)
}

/// The bytes of one project's edit history: diffs of `edit_history_files` plus `edit_history.summary`
/// (D-443.1), from the history module's cache (D-444.2).
pub fn history_bytes_of_project(conn: &rusqlite::Connection, project_id: &str) -> rusqlite::Result<u64> {
    crate::history::project_history_bytes(conn, project_id)
}

/// Bytes a project directory counts for (D-444.5): every file `max(size, BLOCK)`, every directory BLOCK (the
/// project root itself not counted). Entries that vanish while it runs are skipped (D-444.6); any other
/// error propagates. Symlinks are followed, as the file list does.
pub(crate) fn tolerant_dir_usage(dir: &Path) -> std::io::Result<u64> {
    let rd = match std::fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(e),
    };
    let mut total: u64 = 0;
    for item in rd {
        let item = match item {
            Ok(i) => i,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        let path = item.path();
        let meta = match std::fs::metadata(&path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        if meta.is_dir() {
            total = total.saturating_add(BLOCK).saturating_add(tolerant_dir_usage(&path)?);
        } else {
            total = total.saturating_add(meta.len().max(BLOCK));
        }
    }
    Ok(total)
}

/// Blocking. Sum over the owner's projects of the directory usage (tolerant walk) and the project's history
/// bytes (the history cache, not a scan). Fails (an internal error) when a project cannot be measured.
pub fn walk_usage(db: &Db, storage: &Storage, owner_id: &str) -> Result<u64, AppError> {
    walk_checked(db, storage, owner_id)?.ok_or_else(|| AppError::internal("quota: could not measure a project"))
}

/// The walk of `walk_usage`; Ok(None) when a project could not be measured (logged at error level, D-446.1).
fn walk_checked(db: &Db, storage: &Storage, owner_id: &str) -> Result<Option<u64>, AppError> {
    let (ids, history) = db.call_blocking(|conn| {
        let mut stmt = conn.prepare("SELECT id FROM projects WHERE owner_id = ?1")?;
        let ids = stmt.query_map([owner_id], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
        drop(stmt);
        let mut history: u64 = 0;
        for id in &ids {
            history = history.saturating_add(crate::history::project_history_bytes(conn, id)?);
        }
        Ok((ids, history))
    })?;
    #[cfg(test)]
    if let Some(hook) = storage.quota().inner.walk_hook.lock().unwrap_or_else(|p| p.into_inner()).as_ref() {
        hook();
    }
    let mut total = history;
    for id in ids {
        let measured = storage.project_dir(&id).and_then(|d| tolerant_dir_usage(&d).map_err(AppError::from));
        match measured {
            Ok(n) => total = total.saturating_add(n),
            Err(e) => {
                tracing::error!("Quota: could not measure project {id} of owner {owner_id}: {e}; refusing growth");
                return Ok(None);
            }
        }
    }
    Ok(Some(total))
}

#[derive(Clone, Copy)]
struct Opts {
    /// Apply the free-disk and inode guards (false for WebSocket saves, D-444.7).
    disk_guard: bool,
    /// Record the growth in the cached usage (false for a reservation, which counts separately).
    commit: bool,
    /// The write's file growth before `removed` (D-446.8), `file_cost(..)`; the disk guards use it.
    file_added: u64,
}

/// Blocking: check_owner_at(.., Instant::now()).
pub fn check_owner_blocking(
    db: &Db,
    storage: &Storage,
    owner_id: &str,
    added: u64,
    removed: u64,
) -> Result<Option<Refusal>, AppError> {
    check_owner_at(db, storage, owner_id, added, removed, Instant::now())
}

pub(crate) fn check_owner_at(
    db: &Db,
    storage: &Storage,
    owner_id: &str,
    added: u64,
    removed: u64,
    now: Instant,
) -> Result<Option<Refusal>, AppError> {
    let q = storage.quota();
    if !q.enabled() {
        return Ok(None);
    }
    let slot = q.slot(owner_id);
    let _guard = slot.blocking_lock_owned();
    check_locked(db, storage, owner_id, added, removed, now, Opts { disk_guard: true, commit: true, file_added: added })
}

/// check_owner_blocking with the file growth for the disk guard given separately (D-446.8): `file_added` is
/// `file_cost(..)` of the write; the account quota still uses `added`.
pub fn check_owner_file_blocking(
    db: &Db,
    storage: &Storage,
    owner_id: &str,
    added: u64,
    removed: u64,
    file_added: u64,
) -> Result<Option<Refusal>, AppError> {
    let q = storage.quota();
    if !q.enabled() {
        return Ok(None);
    }
    let slot = q.slot(owner_id);
    let _guard = slot.blocking_lock_owned();
    let opts = Opts { disk_guard: true, commit: true, file_added };
    check_locked(db, storage, owner_id, added, removed, Instant::now(), opts)
}

/// The check proper; the owner's slot mutex is held by the caller.
fn check_locked(
    db: &Db,
    storage: &Storage,
    owner_id: &str,
    added: u64,
    removed: u64,
    now: Instant,
    opts: Opts,
) -> Result<Option<Refusal>, AppError> {
    let q = storage.quota();
    if !q.enabled() {
        return Ok(None);
    }
    if added <= removed {
        // D-447.1: a check never lowers the cached usage; the next walk sees the shrink.
        return Ok(None);
    }
    let growth = added - removed;
    // D-446.8: the disk guards decide on the files' own growth, not the history estimate; a write that does
    // not grow the files passes them.
    let file_growth = opts.file_added.min(added).saturating_sub(removed);
    if opts.disk_guard && q.inner.min_free_bytes > 0 && file_growth > 0 {
        // D-447.6: a statvfs failure is logged and the guard passes (fail open); the account quota still applies.
        if q.disk_guard_refuses(file_growth) {
            return Ok(Some(Refusal::DiskFull));
        }
    }
    let limit = q.inner.limit_bytes;
    if limit == 0 {
        return Ok(None);
    }
    // A walk that failed refuses the growth and caches nothing (D-446.1). A reservation released while the
    // walk ran may or may not be in its figure: it is added (conservative, D-446.4).
    let measure = || -> Result<Option<Usage>, AppError> {
        let released_before = q.released_total(owner_id);
        let Some(bytes) = walk_checked(db, storage, owner_id)? else { return Ok(None) };
        let released = q.released_total(owner_id).saturating_sub(released_before);
        let bytes = bytes.saturating_add(released);
        q.store(owner_id, bytes, now);
        Ok(Some(Usage { bytes, measured_at: now }))
    };
    let refuse = Ok(Some(Refusal::Quota { limit_bytes: limit }));
    let (mut pending, invalid_before) = q.settle(owner_id, now);
    let mut usage = match q.cached(owner_id) {
        Some(u)
            if now.saturating_duration_since(u.measured_at) < USAGE_TTL
                && invalid_before.is_none_or(|t| u.measured_at >= t) =>
        {
            u
        }
        _ => match measure()? {
            Some(u) => {
                pending = q.settle(owner_id, now).0;
                u
            }
            None => return refuse,
        },
    };
    if usage.bytes.saturating_add(pending).saturating_add(growth) > limit
        && now.saturating_duration_since(usage.measured_at) >= RECHECK_AFTER
    {
        usage = match measure()? {
            Some(u) => u,
            None => return refuse,
        };
        pending = q.settle(owner_id, now).0;
    }
    if usage.bytes.saturating_add(pending).saturating_add(growth) > limit {
        return refuse;
    }
    if opts.commit {
        q.add_pending(owner_id, growth, now + q.inner.land_within);
    }
    Ok(None)
}

/// Async: spawn_blocking(check_owner_blocking). Ok(None) at once when the quota is off.
pub async fn check_owner_write(
    db: &Db,
    storage: &Storage,
    owner_id: &str,
    added: u64,
    removed: u64,
) -> Result<Option<Refusal>, AppError> {
    if !storage.quota().enabled() {
        return Ok(None);
    }
    let (db, storage, owner_id) = (db.clone(), storage.clone(), owner_id.to_string());
    tokio::task::spawn_blocking(move || check_owner_blocking(&db, &storage, &owner_id, added, removed))
        .await
        .map_err(|e| AppError::internal(format!("quota check task failed: {e}")))?
}

fn owner_of(db: &Db, project_id: &str) -> Result<Option<String>, AppError> {
    db.call_blocking(|conn| {
        Ok(conn.query_row("SELECT owner_id FROM projects WHERE id = ?1", [project_id], |r| r.get(0)).optional()?)
    })
}

/// Async: looks up the project's owner (a missing project passes), then check_owner_blocking.
pub async fn check_project_write(
    db: &Db,
    storage: &Storage,
    project_id: &str,
    added: u64,
    removed: u64,
) -> Result<Option<Refusal>, AppError> {
    if !storage.quota().enabled() {
        return Ok(None);
    }
    let (db, storage, project_id) = (db.clone(), storage.clone(), project_id.to_string());
    tokio::task::spawn_blocking(move || match owner_of(&db, &project_id)? {
        None => Ok(None),
        Some(o) => check_owner_blocking(&db, &storage, &o, added, removed),
    })
    .await
    .map_err(|e| AppError::internal(format!("quota check task failed: {e}")))?
}

/// check_project_write with the file growth for the disk guard given separately (D-446.8).
pub async fn check_project_write_file(
    db: &Db,
    storage: &Storage,
    project_id: &str,
    added: u64,
    removed: u64,
    file_added: u64,
) -> Result<Option<Refusal>, AppError> {
    if !storage.quota().enabled() {
        return Ok(None);
    }
    let (db, storage, project_id) = (db.clone(), storage.clone(), project_id.to_string());
    tokio::task::spawn_blocking(move || match owner_of(&db, &project_id)? {
        None => Ok(None),
        Some(o) => check_owner_file_blocking(&db, &storage, &o, added, removed, file_added),
    })
    .await
    .map_err(|e| AppError::internal(format!("quota check task failed: {e}")))?
}

/// Async: like check_owner_write with `added = bytes` and nothing removed; when it passes, `bytes` stay
/// reserved for the owner until the Reservation drops (D-444.6). Usage = measured + active reservations.
pub async fn reserve(
    db: &Db,
    storage: &Storage,
    owner_id: &str,
    bytes: u64,
) -> Result<Result<Reservation, Refusal>, AppError> {
    if !storage.quota().enabled() {
        return Ok(Ok(Reservation::empty()));
    }
    let (db, storage, owner_id) = (db.clone(), storage.clone(), owner_id.to_string());
    tokio::task::spawn_blocking(move || reserve_blocking(&db, &storage, &owner_id, bytes, bytes))
        .await
        .map_err(|e| AppError::internal(format!("quota reserve task failed: {e}")))?
}

fn reserve_blocking(
    db: &Db,
    storage: &Storage,
    owner_id: &str,
    bytes: u64,
    file_added: u64,
) -> Result<Result<Reservation, Refusal>, AppError> {
    let q = storage.quota();
    let slot = q.slot(owner_id);
    let _guard = slot.blocking_lock_owned();
    let opts = Opts { disk_guard: true, commit: false, file_added };
    if let Some(r) = check_locked(db, storage, owner_id, bytes, 0, Instant::now(), opts)? {
        return Ok(Err(r));
    }
    q.add_reserved(owner_id, bytes);
    Ok(Ok(Reservation { held: Some((q.clone(), owner_id.to_string(), bytes)) }))
}

/// Async: reserve for the project's owner (a missing project passes with an empty reservation).
/// `added` and `removed` as in check_project_write; the reservation holds `added - removed`.
pub async fn reserve_project(
    db: &Db,
    storage: &Storage,
    project_id: &str,
    added: u64,
    removed: u64,
) -> Result<Result<Reservation, Refusal>, AppError> {
    reserve_project_file(db, storage, project_id, added, removed, added).await
}

/// reserve_project with the file growth for the disk guard given separately (D-446.8).
pub async fn reserve_project_file(
    db: &Db,
    storage: &Storage,
    project_id: &str,
    added: u64,
    removed: u64,
    file_added: u64,
) -> Result<Result<Reservation, Refusal>, AppError> {
    if !storage.quota().enabled() {
        return Ok(Ok(Reservation::empty()));
    }
    let (db, storage, project_id) = (db.clone(), storage.clone(), project_id.to_string());
    tokio::task::spawn_blocking(move || match owner_of(&db, &project_id)? {
        None => Ok(Ok(Reservation::empty())),
        Some(o) => reserve_blocking(&db, &storage, &o, added.saturating_sub(removed), file_added.saturating_sub(removed)),
    })
    .await
    .map_err(|e| AppError::internal(format!("quota reserve task failed: {e}")))?
}

/// Async, for a save of `new_bytes` to `file_path` (D-444.7): only the account quota applies (never DiskFull,
/// so a save is never skipped for a low disk). Growth is write_cost; removed = the file's current size.
pub async fn check_save(
    db: &Db,
    storage: &Storage,
    project_id: &str,
    file_path: &str,
    new_bytes: u64,
) -> Result<Option<Refusal>, AppError> {
    if !storage.quota().enabled() {
        return Ok(None);
    }
    let existing = storage.file_size(project_id, file_path).ok().flatten();
    let new_dirs = missing_parent_dirs(storage, project_id, file_path);
    let added = write_cost(file_path, new_bytes, existing.unwrap_or(0), existing.is_none(), new_dirs);
    let removed = existing.unwrap_or(0);
    let (db, storage, project_id) = (db.clone(), storage.clone(), project_id.to_string());
    tokio::task::spawn_blocking(move || {
        let Some(owner) = owner_of(&db, &project_id)? else { return Ok(None) };
        let q = storage.quota();
        let slot = q.slot(&owner);
        let _guard = slot.blocking_lock_owned();
        let opts = Opts { disk_guard: false, commit: true, file_added: added };
        check_locked(&db, &storage, &owner, added, removed, Instant::now(), opts)
    })
    .await
    .map_err(|e| AppError::internal(format!("quota check task failed: {e}")))?
}

/// How many parent directories of `file_path` do not exist yet in the project.
fn missing_parent_dirs(storage: &Storage, project_id: &str, file_path: &str) -> u64 {
    let Ok(root) = storage.project_dir(project_id) else { return 0 };
    let parts: Vec<&str> = file_path.split('/').filter(|p| !p.is_empty()).collect();
    let mut dir = root;
    let mut missing = 0;
    for part in parts.iter().take(parts.len().saturating_sub(1)) {
        dir.push(part);
        if !dir.is_dir() {
            missing += 1;
        }
    }
    missing
}

/// Async: a registered owner that would own more than ACCOUNT_MAX_PROJECTS projects (templates not counted)
/// after adding `adding` is refused. Guests and a limit of 0 always pass.
pub async fn check_project_count(
    db: &Db,
    storage: &Storage,
    owner_id: &str,
    adding: u64,
) -> Result<Option<Refusal>, AppError> {
    let limit = storage.quota().max_projects();
    if limit == 0 {
        return Ok(None);
    }
    let owner_id = owner_id.to_string();
    let (guest, count) = db
        .call(move |conn| {
            let provider: Option<String> = conn
                .query_row("SELECT auth_provider FROM users WHERE id = ?1", [&owner_id], |r| r.get(0))
                .optional()?;
            let count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM projects WHERE owner_id = ?1 AND is_template = 0",
                [&owner_id],
                |r| r.get(0),
            )?;
            Ok((provider.as_deref() == Some("guest"), count.max(0) as u64))
        })
        .await?;
    if guest || count.saturating_add(adding) <= limit {
        return Ok(None);
    }
    Ok(Some(Refusal::ProjectLimit { limit }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::Ordering;

    fn setup(limit: u64, min_free: u64) -> (tempfile::TempDir, Db, Storage) {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::open(dir.path()).unwrap();
        let storage = Storage::new(dir.path()).with_quota(Quota::new(limit, min_free, 0, dir.path()));
        db.call_blocking(|c| {
            c.execute_batch(
                "INSERT INTO users (id, auth_provider_id, display_name) VALUES ('u','u','U'),('v','v','V');
                 INSERT INTO projects (id, name, owner_id) VALUES ('qp1','P','u'),('qp2','P','u'),('qp3','P','v'),('qp4','P','u');",
            )?;
            Ok(())
        })
        .unwrap();
        (dir, db, storage)
    }

    fn put(s: &Storage, id: &str, path: &str, n: usize) {
        s.write_file(id, path, &vec![b'x'; n]).unwrap();
    }

    #[tokio::test]
    async fn refusal_bodies() {
        use axum::response::IntoResponse;
        use http_body_util::BodyExt;
        async fn parts(e: AppError) -> (StatusCode, String) {
            let r = e.into_response();
            let s = r.status();
            let b = r.into_body().collect().await.unwrap().to_bytes();
            (s, String::from_utf8(b.to_vec()).unwrap())
        }
        let (s, b) = parts(Refusal::Quota { limit_bytes: 1024 * 1024 }.into_error()).await;
        assert_eq!(s, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(
            b,
            r#"{"error":"Storage limit reached: your documents and their edit history can use up to 1 MB. Delete documents you no longer need to free space.","code":"quota_exceeded"}"#
        );
        let (s, b) = parts(Refusal::DiskFull.into_error()).await;
        assert_eq!(s, StatusCode::INSUFFICIENT_STORAGE);
        assert_eq!(b, format!(r#"{{"error":"{DISK_FULL_MESSAGE}","code":"disk_full"}}"#));
        let (s, b) = parts(Refusal::ProjectLimit { limit: 3 }.into_error()).await;
        assert_eq!(s, StatusCode::FORBIDDEN);
        assert_eq!(
            b,
            r#"{"error":"You have reached the limit of 3 documents. Delete some to create more.","code":"project_limit"}"#
        );
        assert!(QUOTA_CLOSE_REASON.len() <= 123);
    }

    #[test]
    fn disabled_allows_everything() {
        let (dir, db, _) = setup(0, 0);
        let storage = Storage::new(dir.path());
        assert_eq!(check_owner_blocking(&db, &storage, "u", u64::MAX, 0).unwrap(), None);
        assert_eq!(storage.quota().cached_usage("u"), None);
    }

    #[test]
    fn usage_is_the_disk_of_owned_projects() {
        let (_d, db, s) = setup(1000, 0);
        put(&s, "qp1", "a.typ", 100);
        put(&s, "qp1", "sub/b.typ", 50);
        put(&s, "qp2", "c.typ", 25);
        put(&s, "qp3", "d.typ", 10_000);
        // Three small files and one folder: a block each.
        assert_eq!(walk_usage(&db, &s, "u").unwrap(), 4 * BLOCK);
        assert_eq!(walk_usage(&db, &s, "v").unwrap(), 10_000);
        assert_eq!(walk_usage(&db, &s, "nobody").unwrap(), 0);
    }

    #[test]
    fn the_walk_counts_blocks() {
        let (_d, db, s) = setup(1000, 0);
        put(&s, "qp1", "one.txt", 1);
        assert_eq!(walk_usage(&db, &s, "u").unwrap(), BLOCK);
        s.create_dir("qp2", "folder").unwrap();
        assert_eq!(walk_usage(&db, &s, "u").unwrap(), 2 * BLOCK);
        put(&s, "qp4", "big.bin", 3 * BLOCK as usize);
        assert_eq!(walk_usage(&db, &s, "u").unwrap(), 5 * BLOCK);
    }

    #[test]
    fn file_cost_is_the_write_without_history() {
        assert_eq!(file_cost(100, false, 0), 100);
        assert_eq!(file_cost(100, true, 0), 100 + BLOCK);
        assert_eq!(file_cost(0, true, 2), 3 * BLOCK);
        assert_eq!(file_cost(u64::MAX, true, 1), u64::MAX);
    }

    #[test]
    fn disk_guard_decides_on_file_growth_only() {
        let (_d, db, s) = setup(0, u64::MAX / 2);
        // The full cost grows (history estimate) but the file shrinks: the guard passes (D-446.8).
        assert_eq!(check_owner_file_blocking(&db, &s, "u", 150, 100, 0).unwrap(), None);
        assert_eq!(check_owner_file_blocking(&db, &s, "u", 500, 100, 40).unwrap(), None);
        assert_eq!(check_owner_file_blocking(&db, &s, "u", 500, 100, 150).unwrap(), Some(Refusal::DiskFull));
    }

    #[test]
    fn write_cost_table() {
        assert_eq!(write_cost("a.typ", 100, 0, false, 0), 200);
        assert_eq!(write_cost("a.typ", 100, 0, true, 0), 200 + BLOCK);
        assert_eq!(write_cost("a.typ", 0, 0, true, 2), 3 * BLOCK);
        assert_eq!(write_cost("a.typ", 100, 50, false, 0), 250);
        assert_eq!(write_cost("a.typ", 200_000, 200_000, false, 0), 200_000 + 262_144);
        assert_eq!(write_cost("a.typ", 8 << 20, 8 << 20, false, 0), (8 << 20) + 262_144);
        assert_eq!(write_cost("img.png", 100, 50, false, 0), 100);
        assert_eq!(write_cost("dir/img.png", 100, 0, true, 1), 100 + 2 * BLOCK);
        assert_eq!(write_cost("a.typ", u64::MAX, u64::MAX, true, 1), u64::MAX);
    }

    #[test]
    fn tolerant_walk_skips_vanishing_entries() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(tolerant_dir_usage(&dir.path().join("missing")).unwrap(), 0);
        let root = dir.path().to_path_buf();
        std::fs::create_dir_all(root.join("d")).unwrap();
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let churn = {
            let (root, stop) = (root.clone(), stop.clone());
            std::thread::spawn(move || {
                let mut i = 0u32;
                while !stop.load(Ordering::SeqCst) {
                    let sub = root.join("d").join(format!("s{}", i % 7));
                    let _ = std::fs::create_dir_all(&sub);
                    let _ = std::fs::write(sub.join("f"), b"x");
                    let _ = std::fs::remove_dir_all(&sub);
                    i += 1;
                }
            })
        };
        for _ in 0..300 {
            tolerant_dir_usage(&root).unwrap();
        }
        stop.store(true, Ordering::SeqCst);
        churn.join().unwrap();
    }

    #[test]
    fn usage_includes_history() {
        let (_d, db, s) = setup(1000, 0);
        db.call_blocking(|c| {
            c.execute_batch(
                "INSERT INTO projects (id, name, owner_id) VALUES ('hq1','P','u'),('hq2','P','v');
                 INSERT INTO edit_history (id, project_id, group_id, summary) VALUES ('hqh1','hq1','g','abcd'),('hqh2','hq2','g','zz');
                 INSERT INTO edit_history_files (id, history_id, file_path, unified_diff) VALUES
                   ('hqf1','hqh1','a.typ','0123456789'),('hqf2','hqh1','b.typ',NULL),('hqf3','hqh2','a.typ','qq');",
            )?;
            Ok(())
        })
        .unwrap();
        crate::history::forget_project_history_bytes("hq1");
        crate::history::forget_project_history_bytes("hq2");
        put(&s, "hq1", "a.typ", 100);
        // SWARM-PATCH(G2): history entries now cost 256 + summary + path + diff bytes (D-446.6)
        assert_eq!(walk_usage(&db, &s, "u").unwrap(), BLOCK + 256 + 4 + (5 + 10) + 5);
        assert_eq!(walk_usage(&db, &s, "v").unwrap(), 256 + 2 + 5 + 2);
        let n = db.call_blocking(|c| Ok(history_bytes_of_project(c, "hq1")?)).unwrap();
        assert_eq!(n, 256 + 4 + (5 + 10) + 5);
    }

    #[test]
    fn growth_is_refused_over_the_limit() {
        let (_d, db, s) = setup(100_000, 0);
        put(&s, "qp1", "a.bin", 90_000);
        let t0 = Instant::now();
        assert_eq!(check_owner_at(&db, &s, "u", 10_000, 0, t0).unwrap(), None);
        // The cached figure is the walk; the passed growth is pending (D-446.4).
        assert_eq!(s.quota().cached_usage("u"), Some(90_000));
        assert_eq!(
            check_owner_at(&db, &s, "u", 1, 0, t0).unwrap(),
            Some(Refusal::Quota { limit_bytes: 100_000 })
        );
        // D-447.1: a passing non-growing check leaves the cached figure unchanged.
        for _ in 0..5 {
            assert_eq!(check_owner_at(&db, &s, "u", 5000, 6000, t0).unwrap(), None);
            assert_eq!(s.quota().cached_usage("u"), Some(90_000));
        }
        // ... so a growing write at the limit is still refused afterwards.
        assert_eq!(
            check_owner_at(&db, &s, "u", 1000, 0, t0).unwrap(),
            Some(Refusal::Quota { limit_bytes: 100_000 })
        );
    }

    #[test]
    fn owner_state_and_usage_are_evicted_together() {
        let (_d, _db, s) = setup(100_000, 0);
        let q = s.quota();
        let t0 = Instant::now();
        q.store("a", 5, t0);
        q.store("b", 6, t0);
        q.store("c", 7, t0);
        q.with_state_capped("a", 2, |st| st.invalid_before = Some(t0));
        q.with_state_capped("b", 2, |st| st.reserved = 1);
        assert_eq!(q.cached_usage("a"), Some(5));
        // A third owner past the cap trims the idle owner "a" together with its cached figure.
        q.with_state_capped("c", 2, |_| ());
        assert_eq!(q.cached_usage("a"), None);
        assert_eq!(q.released_total("a"), 0);
        // "b" holds a reservation: state and figure both stay.
        assert_eq!(q.cached_usage("b"), Some(6));
        assert_eq!(q.reserved_bytes("b"), 1);
    }

    #[test]
    fn stale_figures_are_remeasured() {
        let (_d, db, s) = setup(100_000, 0);
        put(&s, "qp1", "a.bin", 10_000);
        let t0 = Instant::now();
        assert_eq!(check_owner_at(&db, &s, "u", 1000, 0, t0).unwrap(), None);
        put(&s, "qp1", "big.bin", 200_000);
        assert_eq!(check_owner_at(&db, &s, "u", 1000, 0, t0 + Duration::from_secs(1)).unwrap(), None);
        assert_eq!(
            check_owner_at(&db, &s, "u", 1000, 0, t0 + USAGE_TTL + Duration::from_secs(1)).unwrap(),
            Some(Refusal::Quota { limit_bytes: 100_000 })
        );
    }

    #[test]
    fn a_refusal_is_remeasured_after_two_seconds() {
        let (_d, db, s) = setup(100_000, 0);
        put(&s, "qp1", "a.bin", 100_000);
        let t0 = Instant::now();
        assert_eq!(
            check_owner_at(&db, &s, "u", 1, 0, t0).unwrap(),
            Some(Refusal::Quota { limit_bytes: 100_000 })
        );
        s.delete("qp1", "a.bin").unwrap();
        assert_eq!(
            check_owner_at(&db, &s, "u", 1, 0, t0 + Duration::from_secs(1)).unwrap(),
            Some(Refusal::Quota { limit_bytes: 100_000 })
        );
        assert_eq!(check_owner_at(&db, &s, "u", 1, 0, t0 + RECHECK_AFTER).unwrap(), None);
    }

    #[test]
    fn a_failed_walk_refuses_growth_and_caches_nothing() {
        use std::os::unix::fs::PermissionsExt;
        if unsafe { libc::geteuid() } == 0 {
            return; // root reads an unreadable folder
        }
        let (_d, db, s) = setup(100_000, 0);
        put(&s, "qp1", "a.bin", 10);
        let dir = s.project_dir("qp1").unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o000)).unwrap();
        let t0 = Instant::now();
        let growing = check_owner_at(&db, &s, "u", 100, 0, t0);
        let shrinking = check_owner_at(&db, &s, "u", 5, 10, t0);
        let cached = s.quota().cached_usage("u");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(growing.unwrap(), Some(Refusal::Quota { limit_bytes: 100_000 }));
        assert_eq!(shrinking.unwrap(), None);
        assert_eq!(cached, None);
        assert_eq!(check_owner_at(&db, &s, "u", 100, 0, t0).unwrap(), None);
    }

    #[test]
    fn a_pending_write_counts_until_it_lands() {
        let (_d, db, s) = setup(100_000, 0);
        let t0 = Instant::now();
        assert_eq!(check_owner_at(&db, &s, "u", 60_000, 0, t0).unwrap(), None);
        let refused = Some(Refusal::Quota { limit_bytes: 100_000 });
        assert_eq!(check_owner_at(&db, &s, "u", 50_000, 0, t0 + Duration::from_secs(1)).unwrap(), refused);
        // Still pending (and remeasured, since the figure is older than two seconds): nothing is on disk.
        let almost = t0 + LAND_WITHIN - Duration::from_secs(1);
        assert_eq!(check_owner_at(&db, &s, "u", 50_000, 0, almost).unwrap(), refused);
        // Expired: the next check measures again instead of trusting an older figure.
        assert_eq!(check_owner_at(&db, &s, "u", 50_000, 0, t0 + LAND_WITHIN).unwrap(), None);
    }

    #[test]
    fn a_reservation_released_during_a_walk_is_not_lost() {
        let (_d, db, s) = setup(100_000, 0);
        put(&s, "qp1", "a.bin", 10_000);
        let r = reserve_blocking(&db, &s, "u", 50_000, 50_000).unwrap().unwrap();
        let cell = Arc::new(Mutex::new(Some(r)));
        let hook_cell = cell.clone();
        *s.quota().inner.walk_hook.lock().unwrap() = Some(Box::new(move || {
            drop(hook_cell.lock().unwrap().take());
        }));
        // The walk starts with the reservation held and ends after it was released: its bytes are added.
        let later = Instant::now() + USAGE_TTL + Duration::from_secs(1);
        let got = check_owner_at(&db, &s, "u", 45_000, 0, later).unwrap();
        *s.quota().inner.walk_hook.lock().unwrap() = None;
        assert!(cell.lock().unwrap().is_none());
        assert_eq!(s.quota().cached_usage("u"), Some(60_000));
        assert_eq!(got, Some(Refusal::Quota { limit_bytes: 100_000 }));
        // 60_000 counted: 20_000 more still fits.
        assert_eq!(check_owner_at(&db, &s, "u", 20_000, 0, later + Duration::from_secs(1)).unwrap(), None);
    }

    #[tokio::test]
    async fn an_8_mib_text_save_near_the_limit_passes() {
        let mib = 1usize << 20;
        let (_d, db, s) = setup(10 * mib as u64, 0);
        put(&s, "qp1", "a.typ", 8 * mib);
        put(&s, "qp1", "b.bin", mib);
        // Usage is limit - 1 MiB; the save grows by the 256 KiB history cap only.
        assert_eq!(check_save(&db, &s, "qp1", "a.typ", 8 * mib as u64).await.unwrap(), None);
    }

    #[tokio::test]
    async fn lock_owner_excludes_checks() {
        let (_d, _db, s) = setup(100_000, 0);
        let g = s.quota().lock_owner("u").await;
        let q = s.quota().clone();
        let t = tokio::spawn(async move { q.lock_owner("u").await });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!t.is_finished());
        drop(g);
        drop(t.await.unwrap());
    }

    #[test]
    fn concurrent_checks_for_one_owner_are_serialised() {
        let (_d, db, s) = setup(100_000, 0);
        put(&s, "qp1", "a.bin", 99_999);
        let passed = std::sync::atomic::AtomicUsize::new(0);
        std::thread::scope(|sc| {
            for _ in 0..4 {
                sc.spawn(|| {
                    if check_owner_blocking(&db, &s, "u", 1, 0).unwrap().is_none() {
                        passed.fetch_add(1, Ordering::SeqCst);
                    }
                });
            }
        });
        assert_eq!(passed.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_reservation_counts_until_dropped() {
        let (_d, db, s) = setup(100_000, 0);
        let r = reserve(&db, &s, "u", 60_000).await.unwrap().unwrap();
        assert_eq!(
            check_owner_write(&db, &s, "u", 50_000, 0).await.unwrap(),
            Some(Refusal::Quota { limit_bytes: 100_000 })
        );
        assert!(matches!(reserve(&db, &s, "u", 50_000).await.unwrap(), Err(Refusal::Quota { .. })));
        // Another owner is unaffected.
        assert_eq!(check_owner_write(&db, &s, "v", 50_000, 0).await.unwrap(), None);
        drop(r);
        assert_eq!(check_owner_write(&db, &s, "u", 50_000, 0).await.unwrap(), None);
        let r = reserve_project(&db, &s, "qp1", 10_000, 0).await.unwrap().unwrap();
        assert_eq!(s.quota().reserved_bytes("u"), 10_000);
        drop(r);
        assert_eq!(s.quota().reserved_bytes("u"), 0);
        assert!(reserve_project(&db, &s, "missing", 1_000_000, 0).await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn a_save_is_never_disk_full() {
        let (_d, db, s) = setup(100_000, u64::MAX / 2);
        assert_eq!(check_save(&db, &s, "qp1", "n.bin", 10).await.unwrap(), None);
        assert_eq!(
            check_save(&db, &s, "qp1", "n.bin", 200_000).await.unwrap(),
            Some(Refusal::Quota { limit_bytes: 100_000 })
        );
        // The same growth through the plain check hits the disk guard first.
        assert_eq!(check_project_write(&db, &s, "qp1", 10, 0).await.unwrap(), Some(Refusal::DiskFull));
    }

    #[test]
    fn disk_guard() {
        let (_d, db, s) = setup(0, u64::MAX / 2);
        assert_eq!(check_owner_blocking(&db, &s, "u", 1, 0).unwrap(), Some(Refusal::DiskFull));
        assert_eq!(check_owner_blocking(&db, &s, "u", 0, 5).unwrap(), None);
        assert_eq!(check_owner_blocking(&db, &s, "u", 5, 5).unwrap(), None);
        let (d, db, s) = setup(0, 1);
        assert_eq!(check_owner_blocking(&db, &s, "u", 1, 0).unwrap(), None);
        assert!(free_disk_bytes(d.path()).is_some_and(|n| n > 0));
        assert_eq!(free_disk_bytes(Path::new("/nonexistent-quota-test")), None);
    }

    #[tokio::test]
    async fn project_and_save_checks() {
        let (_d, db, s) = setup(100_000, 0);
        put(&s, "qp1", "a.bin", 90_000);
        assert_eq!(check_project_write(&db, &s, "missing", 500_000, 0).await.unwrap(), None);
        assert_eq!(check_save(&db, &s, "qp1", "a.bin", 95_000).await.unwrap(), None);
        assert_eq!(
            check_save(&db, &s, "qp1", "new.bin", 20_000).await.unwrap(),
            Some(Refusal::Quota { limit_bytes: 100_000 })
        );
        assert_eq!(check_project_write(&db, &s, "qp3", 99_000, 0).await.unwrap(), None);
    }

    #[test]
    fn cache_is_bounded() {
        let dir = tempfile::tempdir().unwrap();
        let q = Quota::new(1, 0, 0, dir.path());
        let t0 = Instant::now();
        for i in 0..MAX_CACHED_ACCOUNTS {
            q.store(&format!("o{i}"), 1, t0);
        }
        assert_eq!(q.lock().len(), MAX_CACHED_ACCOUNTS);
        q.store("late", 1, t0 + USAGE_TTL + Duration::from_secs(1));
        assert_eq!(q.lock().len(), 1);
        let q = Quota::new(1, 0, 0, dir.path());
        for i in 0..MAX_CACHED_ACCOUNTS {
            q.store(&format!("o{i}"), 1, t0);
        }
        q.store("one-more", 1, t0);
        assert_eq!(q.lock().len(), 1);
    }

    #[tokio::test]
    async fn project_count_limit() {
        let (dir, db, _) = setup(0, 0);
        db.call_blocking(|c| {
            c.execute_batch(
                "INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('g','guest','g','G');
                 INSERT INTO projects (id, name, owner_id) VALUES ('g1','P','g'),('g2','P','g'),('g3','P','g');
                 INSERT INTO projects (id, name, owner_id, is_template) VALUES ('t1','P','u',1);",
            )?;
            Ok(())
        })
        .unwrap();
        let with = |n: u64| Storage::new(dir.path()).with_quota(Quota::new(0, 0, n, dir.path()));
        // u owns qp1, qp2, qp4 (the template t1 is not counted).
        let s = with(3);
        assert_eq!(check_project_count(&db, &s, "u", 0).await.unwrap(), None);
        assert_eq!(check_project_count(&db, &s, "u", 1).await.unwrap(), Some(Refusal::ProjectLimit { limit: 3 }));
        assert_eq!(check_project_count(&db, &with(4), "u", 1).await.unwrap(), None);
        assert_eq!(check_project_count(&db, &with(4), "u", 2).await.unwrap(), Some(Refusal::ProjectLimit { limit: 4 }));
        assert_eq!(check_project_count(&db, &s, "g", 5).await.unwrap(), None);
        assert_eq!(check_project_count(&db, &with(0), "u", 1000).await.unwrap(), None);
    }
}
