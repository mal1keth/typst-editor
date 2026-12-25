//! Zip export and import of a whole project (D-312, D-313).
//!
//! `GET /api/projects/{id}/zip` streams the project as a zip; `POST /api/projects/import-zip`
//! turns a zip into a new project. The logic lives in two pure functions, `build_zip` and
//! `read_archive`, so it is unit-tested without HTTP. Sizes are counted while decompressing and
//! declared sizes are never trusted.

use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::io::{Cursor, Read, Seek, SeekFrom, Write};
use std::sync::{Arc, Mutex};
use std::net::SocketAddr;
use std::time::{Duration, Instant, SystemTime};

use axum::body::Bytes;
use axum::extract::{ConnectInfo, Path, Query, State};
use axum::http::header::{self, HeaderValue};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::Value;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, DateTime as ZipTime, ZipArchive, ZipWriter};

use crate::auth::session::{authorize, require_auth};
use crate::db::models::Permission;
use crate::error::AppError;
use crate::guests::{
    guest_at_project_limit, guest_limit_error, GUEST_DOCUMENT_TOO_LARGE, GUEST_FILE_TOO_LARGE,
    GUEST_MAX_FILE_BYTES, GUEST_MAX_PROJECT_BYTES,
};
use crate::http::json::js_trim;
use crate::new_project::{create_with_files, NewProject};
use crate::routes::projects::{bad, check_path_length, load_project, project_value};
use crate::security::content_disposition::content_disposition;
use crate::security::paths::{assert_safe_relative_path, resolve_project_path};
use crate::security::rate_limit::{client_ip, ip_bucket, Check};
use crate::security::same_origin::check_same_origin;
use crate::security::write_budget::{refusal, WRITE_MIN_CHARGE};
use crate::state::AppState;
use crate::storage::{blocking, Storage, WRITE_TMP_DIR};

/// Most bytes of files an export compresses (D-312).
pub const EXPORT_MAX_BYTES: u64 = 200 * 1024 * 1024;
/// Most entries an imported archive may hold (D-313).
pub const IMPORT_MAX_ENTRIES: usize = 2_000;
/// Largest single imported file (D-313; guests use GUEST_MAX_FILE_BYTES).
pub const IMPORT_MAX_FILE_BYTES: u64 = 25 * 1024 * 1024;
/// Largest imported total (D-313; guests use GUEST_MAX_PROJECT_BYTES).
pub const IMPORT_MAX_TOTAL_BYTES: u64 = 100 * 1024 * 1024;

/// Longest wait for an export send before the body is abandoned (D-323.1).
pub const EXPORT_STALL: Duration = Duration::from_secs(60);
/// Longest wait for an export or import slot (D-323).
const SLOT_WAIT: Duration = Duration::from_secs(30);

/// Limits of the streaming-export registry (D-326.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StreamLimits {
    /// Most bytes of unlinked export files streaming (or reserved for a build) at once.
    pub budget: u64,
    /// Most of `budget` one client IP key may hold.
    pub per_ip: u64,
    /// A stream younger than this is never evicted.
    pub protect: Duration,
    /// A stream delivering at least this many bytes per second (over `rate_window`) is never evicted.
    pub evict_below: u64,
    /// The window the delivery rate is measured over.
    pub rate_window: Duration,
    /// From this age on, a stream whose average delivery since it began is below `moving_floor` is a candidate (D-327.1).
    pub grace: Duration,
    /// Bytes per second a stream must have delivered on average since it began to be spared after `grace`.
    pub moving_floor: u64,
    /// An export of more file bytes than this is a large build and is rate-limited (D-327.2).
    pub large_bytes: u64,
}

impl StreamLimits {
    pub const DEFAULT: StreamLimits = StreamLimits {
        budget: 1024 * 1024 * 1024,
        per_ip: 256 * 1024 * 1024,
        protect: Duration::from_secs(60),
        evict_below: 128 * 1024,
        rate_window: Duration::from_secs(10),
        grace: Duration::from_secs(10),
        moving_floor: 32 * 1024,
        large_bytes: 50 * 1024 * 1024,
    };
}

impl Default for StreamLimits {
    fn default() -> Self {
        StreamLimits::DEFAULT
    }
}

/// Debug-only override of the stream limits (D-326.1); not a Config field.
pub const EXPORT_TEST_LIMITS_ENV: &str = "EXPORT_TEST_LIMITS";

/// The stream limits from `get` (the environment): `EXPORT_TEST_LIMITS` overrides any subset of
/// the defaults in debug builds. Compiled out of release builds: there it is always the defaults.
fn test_stream_limits(get: impl Fn(&str) -> Option<String>) -> StreamLimits {
    #[cfg(debug_assertions)]
    {
        let mut l = StreamLimits::DEFAULT;
        let Some(v) = get(EXPORT_TEST_LIMITS_ENV) else { return l };
        for part in v.split(',') {
            let Some((k, n)) = part.split_once('=') else { continue };
            let Ok(n) = n.trim().parse::<u64>() else { continue };
            match k.trim() {
                "budget" => l.budget = n,
                "per_ip" => l.per_ip = n,
                "protect_ms" => l.protect = Duration::from_millis(n),
                "evict_below" => l.evict_below = n,
                "window_ms" => l.rate_window = Duration::from_millis(n),
                "grace_ms" => l.grace = Duration::from_millis(n),
                "moving_floor" => l.moving_floor = n,
                "large_bytes" => l.large_bytes = n,
                _ => {}
            }
        }
        l
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = get;
        StreamLimits::DEFAULT
    }
}

/// The process's stream limits, read once.
static STREAM_LIMITS: std::sync::LazyLock<StreamLimits> =
    std::sync::LazyLock::new(|| test_stream_limits(|k| std::env::var(k).ok()));

/// One export holding part of the budget: from its reservation (before the build) until its
/// `StreamReservation` drops (D-326.2).
#[derive(Debug)]
struct StreamEntry {
    id: u64,
    ip: String,
    bytes: u64,
    /// When the body started streaming; None while the archive is built (a build is never evicted).
    started: Option<Instant>,
    evict: Option<tokio::sync::oneshot::Sender<()>>,
    /// (when, bytes) of each delivered chunk within the rate window.
    samples: VecDeque<(Instant, u64)>,
    /// All bytes delivered since streaming began (D-327.1).
    delivered: u64,
}

/// The process-wide registry of streaming exports (D-326.2).
#[derive(Debug, Default)]
pub struct StreamRegistry {
    next_id: u64,
    entries: Vec<StreamEntry>,
}

/// Why a reservation was refused (D-326.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamRefusal {
    /// The client's IP key would exceed `per_ip`.
    PerIp,
    /// The budget is full and evicting the slow streams would not free enough.
    Busy,
}

impl StreamRefusal {
    fn error(self) -> AppError {
        match self {
            StreamRefusal::PerIp => {
                AppError::json(StatusCode::SERVICE_UNAVAILABLE, "Too many exports from this address. Try again shortly.")
            }
            StreamRefusal::Busy => exports_busy(),
        }
    }
}

/// A stream evicted to make room (for the INFO log line).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Evicted {
    pub id: u64,
    pub ip: String,
    pub bytes: u64,
    /// Its delivery rate in bytes per second when it was chosen.
    pub rate: u64,
}

/// Bytes per second delivered over the last `window` before `now` (0 when nothing was delivered in it).
fn rate_of(samples: &VecDeque<(Instant, u64)>, window: Duration, now: Instant) -> u64 {
    let ms = window.as_millis();
    if ms == 0 {
        return 0;
    }
    let sum: u128 = samples
        .iter()
        .filter(|(t, _)| now.saturating_duration_since(*t) <= window)
        .map(|(_, n)| u128::from(*n))
        .sum();
    u64::try_from(sum * 1000 / ms).unwrap_or(u64::MAX)
}

impl StreamRegistry {
    fn total(&self) -> u64 {
        self.entries.iter().map(|e| e.bytes).sum()
    }

    fn ip_total(&self, ip: &str) -> u64 {
        self.entries.iter().filter(|e| e.ip == ip).map(|e| e.bytes).sum()
    }

    /// Bytes reserved by entry `id` (None when it is gone, e.g. evicted).
    pub fn reserved(&self, id: u64) -> Option<u64> {
        self.entries.iter().find(|e| e.id == id).map(|e| e.bytes)
    }

    /// Makes room for `extra` more bytes for IP `ip` (D-326.3), not counting entry `skip`:
    /// per-IP refusal first; else fits; else evicts exactly the slowest prefix that frees enough.
    fn make_room(
        &mut self,
        limits: &StreamLimits,
        ip: &str,
        extra: u64,
        skip: Option<u64>,
        now: Instant,
    ) -> Result<Vec<Evicted>, StreamRefusal> {
        if self.ip_total(ip).saturating_add(extra) > limits.per_ip {
            return Err(StreamRefusal::PerIp);
        }
        let total = self.total().saturating_add(extra);
        if total <= limits.budget {
            return Ok(Vec::new());
        }
        let need = total - limits.budget;
        let mut candidates: Vec<(u64, Instant, u64, u64)> = self
            .entries
            .iter()
            .filter(|e| Some(e.id) != skip)
            .filter_map(|e| {
                let started = e.started?;
                let age = now.saturating_duration_since(started);
                let rate = rate_of(&e.samples, limits.rate_window, now);
                let slow = age >= limits.protect && rate < limits.evict_below;
                let age_ms = age.as_millis();
                let not_moving = age >= limits.grace
                    && u128::from(e.delivered) * 1000 < u128::from(limits.moving_floor) * age_ms;
                (slow || not_moving).then_some((rate, started, e.id, e.bytes))
            })
            .collect();
        candidates.sort();
        let mut freed = 0u64;
        let mut chosen = Vec::new();
        for (rate, _, id, bytes) in candidates {
            if freed >= need {
                break;
            }
            freed = freed.saturating_add(bytes);
            chosen.push((id, rate));
        }
        if freed < need {
            return Err(StreamRefusal::Busy);
        }
        let mut out = Vec::with_capacity(chosen.len());
        for (id, rate) in chosen {
            if let Some(at) = self.entries.iter().position(|e| e.id == id) {
                let mut e = self.entries.remove(at);
                if let Some(tx) = e.evict.take() {
                    let _ = tx.send(());
                }
                out.push(Evicted { id, ip: e.ip, bytes: e.bytes, rate });
            }
        }
        Ok(out)
    }

    /// Reserves `bytes` for IP `ip` (D-326.3). The entry is building (never evicted) until `resize`.
    /// On success: its id, the eviction signal, and the streams evicted to make room.
    pub fn reserve(
        &mut self,
        limits: &StreamLimits,
        ip: &str,
        bytes: u64,
        now: Instant,
    ) -> Result<(u64, tokio::sync::oneshot::Receiver<()>, Vec<Evicted>), StreamRefusal> {
        let evicted = self.make_room(limits, ip, bytes, None, now)?;
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.next_id += 1;
        let id = self.next_id;
        self.entries.push(StreamEntry {
            id,
            ip: ip.to_owned(),
            bytes,
            started: None,
            evict: Some(tx),
            samples: VecDeque::new(),
            delivered: 0,
        });
        Ok((id, rx, evicted))
    }

    /// After the build: sets entry `id` to `bytes` (a shrink always succeeds; a grow goes through
    /// the reservation rule) and starts its stream clock at `now` (D-326.4). On refusal the entry
    /// keeps its old reservation; a missing entry is refused as Busy.
    pub fn resize(&mut self, limits: &StreamLimits, id: u64, bytes: u64, now: Instant) -> Result<Vec<Evicted>, StreamRefusal> {
        let (ip, old) = match self.entries.iter().find(|e| e.id == id) {
            Some(e) => (e.ip.clone(), e.bytes),
            None => return Err(StreamRefusal::Busy),
        };
        let evicted = if bytes > old { self.make_room(limits, &ip, bytes - old, Some(id), now)? } else { Vec::new() };
        if let Some(e) = self.entries.iter_mut().find(|e| e.id == id) {
            e.bytes = bytes;
            e.started = Some(now);
        }
        Ok(evicted)
    }

    /// Records `bytes` delivered by entry `id` at `now`, dropping samples older than the window.
    pub fn record(&mut self, limits: &StreamLimits, id: u64, bytes: u64, now: Instant) {
        if let Some(e) = self.entries.iter_mut().find(|e| e.id == id) {
            while e.samples.front().is_some_and(|(t, _)| now.saturating_duration_since(*t) > limits.rate_window) {
                e.samples.pop_front();
            }
            e.samples.push_back((now, bytes));
            e.delivered = e.delivered.saturating_add(bytes);
        }
    }

    /// Removes entry `id` (no-op when it was evicted).
    pub fn release(&mut self, id: u64) {
        self.entries.retain(|e| e.id != id);
    }
}

/// Streaming exports (D-326.2).
static STREAMS: std::sync::LazyLock<Mutex<StreamRegistry>> = std::sync::LazyLock::new(|| Mutex::new(StreamRegistry::default()));

fn log_evicted(evicted: &[Evicted]) {
    for e in evicted {
        tracing::info!(
            "Export evicted: stream {} from {} held {} bytes at {} bytes/s",
            e.id,
            e.ip,
            e.bytes,
            e.rate
        );
    }
}

/// An export's place in the streaming registry; its entry is removed on drop.
#[derive(Debug)]
pub struct StreamReservation {
    registry: &'static Mutex<StreamRegistry>,
    id: u64,
}

impl StreamReservation {
    fn lock(registry: &'static Mutex<StreamRegistry>) -> std::sync::MutexGuard<'static, StreamRegistry> {
        registry.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Reserves `bytes` for `ip` in `registry` now; the eviction signal comes with it.
    fn reserve_in(
        registry: &'static Mutex<StreamRegistry>,
        limits: &StreamLimits,
        ip: &str,
        bytes: u64,
    ) -> Result<(StreamReservation, tokio::sync::oneshot::Receiver<()>), StreamRefusal> {
        let (id, rx, evicted) = Self::lock(registry).reserve(limits, ip, bytes, Instant::now())?;
        log_evicted(&evicted);
        Ok((StreamReservation { registry, id }, rx))
    }

    /// Sets the reservation to the archive's real size and starts its stream clock.
    fn resize(&self, limits: &StreamLimits, bytes: u64) -> Result<(), StreamRefusal> {
        let evicted = Self::lock(self.registry).resize(limits, self.id, bytes, Instant::now())?;
        log_evicted(&evicted);
        Ok(())
    }

    /// Records a delivered chunk.
    fn record(&self, limits: &StreamLimits, bytes: u64) {
        Self::lock(self.registry).record(limits, self.id, bytes, Instant::now());
    }
}

impl Drop for StreamReservation {
    fn drop(&mut self) {
        Self::lock(self.registry).release(self.id);
    }
}

fn exports_busy() -> AppError {
    AppError::json(StatusCode::SERVICE_UNAVAILABLE, "Too many exports in progress. Try again shortly.")
}

/// At most two exports build at once; the slot is dropped before the body streams (D-316.2, D-325.1).
static EXPORT_SLOTS: std::sync::LazyLock<Arc<Semaphore>> = std::sync::LazyLock::new(|| Arc::new(Semaphore::new(2)));

/// At most one import decompresses at a time (D-318).
static IMPORT_SLOTS: std::sync::LazyLock<Arc<Semaphore>> = std::sync::LazyLock::new(|| Arc::new(Semaphore::new(1)));

/// Users with an export in progress (D-323.1).
static EXPORTING: std::sync::LazyLock<Mutex<HashSet<String>>> = std::sync::LazyLock::new(|| Mutex::new(HashSet::new()));
static IMPORTING: std::sync::LazyLock<Mutex<HashSet<String>>> = std::sync::LazyLock::new(|| Mutex::new(HashSet::new()));

/// Holds a user's single place in a set; removes it on drop.
#[derive(Debug)]
pub struct UserGuard {
    set: &'static Mutex<HashSet<String>>,
    user: String,
}

impl UserGuard {
    fn acquire_in(set: &'static Mutex<HashSet<String>>, user: &str) -> Option<UserGuard> {
        let mut g = set.lock().unwrap_or_else(|e| e.into_inner());
        g.insert(user.to_owned()).then(|| UserGuard { set, user: user.to_owned() })
    }

    /// None when the user already has an export in progress.
    pub fn acquire(user: &str) -> Option<UserGuard> {
        Self::acquire_in(&EXPORTING, user)
    }

    /// As `acquire`, for a LaTeX import.
    pub fn importing(user: &str) -> Option<UserGuard> {
        Self::acquire_in(&IMPORTING, user)
    }
}

impl Drop for UserGuard {
    fn drop(&mut self) {
        self.set.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.user);
    }
}

async fn slot(sem: &Arc<Semaphore>, what: &str) -> Result<OwnedSemaphorePermit, AppError> {
    match tokio::time::timeout(SLOT_WAIT, sem.clone().acquire_owned()).await {
        Ok(Ok(p)) => Ok(p),
        Ok(Err(e)) => Err(AppError::internal(e)),
        Err(_) => Err(AppError::json(
            StatusCode::SERVICE_UNAVAILABLE,
            format!("Too many {what} in progress. Try again shortly."),
        )),
    }
}

/// Reads `file` in 64 KiB chunks into `tx` until the end. Each send waits at most `stall`; on a
/// timeout or a dropped receiver it returns. `_hold` (the permit and the user guard) and the file
/// drop when it returns.
pub async fn produce_export<H>(
    file: tokio::fs::File,
    tx: tokio::sync::mpsc::Sender<std::io::Result<Bytes>>,
    stall: Duration,
    hold: H,
) {
    produce_export_tracked(file, tx, stall, std::future::pending::<()>(), |_| {}, hold).await
}

/// As `produce_export`, and also ends when `evicted` completes (D-326.5); `sent` is told each
/// chunk's size after a successful send.
pub async fn produce_export_tracked<H, E: std::future::Future>(
    mut file: tokio::fs::File,
    tx: tokio::sync::mpsc::Sender<std::io::Result<Bytes>>,
    stall: Duration,
    evicted: E,
    mut sent: impl FnMut(u64),
    _hold: H,
) {
    use tokio::io::AsyncReadExt;
    let mut evicted = std::pin::pin!(evicted);
    loop {
        let mut buf = vec![0u8; 64 * 1024];
        let item = match file.read(&mut buf).await {
            Ok(0) => return,
            Ok(n) => {
                buf.truncate(n);
                Ok(Bytes::from(buf))
            }
            Err(e) => Err(e),
        };
        let failed = item.is_err();
        let n = item.as_ref().map_or(0, |b| b.len() as u64);
        tokio::select! {
            biased;
            _ = &mut evicted => return,
            r = tokio::time::timeout(stall, tx.send(item)) => {
                if !matches!(r, Ok(Ok(()))) || failed {
                    return;
                }
            }
        }
        sent(n);
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/projects/{project_id}/zip", get(export_zip))
        .route("/api/projects/import-zip", post(import_zip))
}

fn too_large(msg: impl std::fmt::Display) -> AppError {
    AppError::json(StatusCode::PAYLOAD_TOO_LARGE, msg)
}

#[derive(Debug, Clone, Copy)]
pub struct ImportLimits {
    pub max_entries: usize,
    pub max_file_bytes: u64,
    /// The same for a `.bib` file; a LaTeX import raises it.
    pub max_bib_bytes: u64,
    pub max_total_bytes: u64,
    pub guest: bool,
}

impl ImportLimits {
    pub fn for_caller(guest: bool) -> ImportLimits {
        let max_file_bytes = if guest { GUEST_MAX_FILE_BYTES } else { IMPORT_MAX_FILE_BYTES };
        ImportLimits {
            max_entries: IMPORT_MAX_ENTRIES,
            max_file_bytes,
            max_bib_bytes: max_file_bytes,
            max_total_bytes: if guest { GUEST_MAX_PROJECT_BYTES } else { IMPORT_MAX_TOTAL_BYTES },
            guest,
        }
    }

    fn max_for(&self, name: &str) -> u64 {
        let ext = name.rsplit_once('.').map_or("", |(_, ext)| ext);
        if ext.eq_ignore_ascii_case("bib") { self.max_bib_bytes } else { self.max_file_bytes }
    }

    /// Why a file of `size` bytes is refused.
    pub fn file_error(&self, name: &str, size: u64) -> AppError {
        if self.guest {
            AppError::json_code(StatusCode::PAYLOAD_TOO_LARGE, GUEST_FILE_TOO_LARGE, "guest_file_limit")
        } else {
            // Rounded up, so that a file just over the limit isn't said to be as large as the limit.
            let mb = |bytes: u64| bytes.div_ceil(1024 * 1024);
            too_large(format!("{name} is {} MB; files can be up to {} MB.", mb(size), mb(self.max_for(name))))
        }
    }

    pub fn total_error(&self) -> AppError {
        if self.guest {
            AppError::json_code(StatusCode::PAYLOAD_TOO_LARGE, GUEST_DOCUMENT_TOO_LARGE, "guest_project_limit")
        } else {
            too_large("Archive is too large")
        }
    }
}

/// An upload to make a project from: the files (after the strip), the stripped top folder, which names
/// the project, and the main file.
#[derive(Debug)]
pub struct Archive {
    pub files: Vec<(String, Vec<u8>)>,
    pub stripped: Option<String>,
    pub main_file: String,
    /// What a conversion adds to the answer.
    pub more: Value,
}

fn zip_time(t: SystemTime) -> ZipTime {
    let dt: chrono::DateTime<chrono::Utc> = t.into();
    use chrono::{Datelike, Timelike};
    ZipTime::from_date_and_time(
        u16::try_from(dt.year()).unwrap_or(0),
        dt.month() as u8,
        dt.day() as u8,
        dt.hour() as u8,
        dt.minute() as u8,
        dt.second() as u8,
    )
    .unwrap_or_default()
}

/// The shared writer: one entry per file (Deflate) and per folder, sorted by path. `entries` are
/// (path, is_directory, mtime); `data` yields a file's bytes (None: gone, leave it out). One file's
/// bytes are held at a time.
fn write_zip<W: Write + Seek>(
    out: W,
    mut entries: Vec<(String, bool, SystemTime)>,
    mut data: impl FnMut(&str) -> Result<Option<Vec<u8>>, AppError>,
) -> Result<W, AppError> {
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let mut w = ZipWriter::new(out);
    for (path, is_dir, mtime) in entries {
        let opts = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .last_modified_time(zip_time(mtime));
        if is_dir {
            w.add_directory(format!("{}/", path.trim_end_matches('/')), opts).map_err(AppError::internal)?;
        } else if let Some(bytes) = data(&path)? {
            w.start_file(path.as_str(), opts).map_err(AppError::internal)?;
            w.write_all(&bytes).map_err(AppError::internal)?;
        }
    }
    w.finish().map_err(AppError::internal)
}

/// One entry per file (Deflate) and per folder (`None` data, name ends in "/"), sorted by path.
pub fn build_zip(files: &[(String, Option<Vec<u8>>, SystemTime)]) -> Result<Vec<u8>, AppError> {
    let entries = files.iter().map(|(p, d, t)| (p.clone(), d.is_none(), *t)).collect();
    let by_path: HashMap<&str, &Vec<u8>> = files.iter().filter_map(|(p, d, _)| d.as_ref().map(|d| (p.as_str(), d))).collect();
    let out = write_zip(Cursor::new(Vec::new()), entries, |p| Ok(by_path.get(p).map(|d| (*d).clone())))?;
    Ok(out.into_inner())
}

/// Builds the export into an unlinked temp file in `.write-tmp` (D-316.1) and returns it rewound,
/// with its size. The project is never held in memory: one file is read at a time.
pub fn build_export_file(st: &Storage, id: &str) -> Result<(std::fs::File, u64), AppError> {
    let entries = st.list_files(id)?;
    let total: u64 = entries.iter().map(|e| e.size_bytes).sum();
    if total > EXPORT_MAX_BYTES {
        return Err(too_large("Project too large to export"));
    }
    let dir = st.project_dir(id)?;
    let tmp_dir = st.data_dir().join(WRITE_TMP_DIR);
    std::fs::create_dir_all(&tmp_dir).map_err(AppError::internal)?;
    let tmp = tmp_dir.join(format!("export-{}.zip", nanoid::nanoid!()));
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(AppError::internal)?;
    let built = (|| {
        let items = entries
            .iter()
            .map(|e| {
                let mtime = std::fs::metadata(dir.join(&e.path))
                    .and_then(|m| m.modified())
                    .unwrap_or(SystemTime::UNIX_EPOCH);
                (e.path.clone(), e.is_directory, mtime)
            })
            .collect();
        let mut file = write_zip(file, items, |p| st.read_bytes(id, p))?;
        let size = file.stream_position().map_err(AppError::internal)?;
        file.seek(SeekFrom::Start(0)).map_err(AppError::internal)?;
        Ok((file, size))
    })();
    // On unix the open handle keeps the data after the path is gone; on error nothing is left behind.
    let _ = std::fs::remove_file(&tmp);
    built
}

fn invalid_in_archive(name: &str) -> AppError {
    bad(format!("Invalid path in archive: {name}"))
}

fn check_entry_path(name: &str) -> Result<(), AppError> {
    let ok = assert_safe_relative_path(name).is_ok()
        && resolve_project_path(std::path::Path::new("/p"), "x", Some(name)).is_ok()
        && name.split('/').all(|seg| !seg.is_empty() && seg != "." && seg.len() <= 255);
    if ok {
        Ok(())
    } else {
        Err(invalid_in_archive(name))
    }
}

/// Entry names from the central directory, read here because the zip crate keeps one entry per
/// name (a repeated name would silently drop all but one). None when the layout is not plain.
fn central_names(b: &[u8]) -> Option<Vec<String>> {
    let u16_at = |i: usize| b.get(i..i + 2).map(|s| u16::from_le_bytes([s[0], s[1]]) as usize);
    let u32_at = |i: usize| b.get(i..i + 4).map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]) as usize);
    let lo = b.len().saturating_sub(22 + 65_535);
    let eocd = (lo..=b.len().checked_sub(22)?).rev().find(|&i| b[i..i + 4] == [0x50, 0x4b, 0x05, 0x06])?;
    let count = u16_at(eocd + 10)?;
    let mut p = u32_at(eocd + 16)?;
    if count == 0xFFFF || p == 0xFFFF_FFFF {
        return None;
    }
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        if b.get(p..p + 4)? != [0x50, 0x4b, 0x01, 0x02] {
            return None;
        }
        let (n, x, c) = (u16_at(p + 28)?, u16_at(p + 30)?, u16_at(p + 32)?);
        out.push(String::from_utf8_lossy(b.get(p + 46..p + 46 + n)?).replace('\\', "/"));
        p += 46 + n + x + c;
    }
    Some(out)
}

fn is_junk(name: &str) -> bool {
    name.split('/').any(|s| s == "__MACOSX") || name.rsplit('/').next() == Some(".DS_Store")
}

/// Reads and validates an archive without touching disk (D-313).
pub fn read_archive(bytes: &[u8], limits: ImportLimits) -> Result<Archive, AppError> {
    read_archive_counted(bytes, limits, &mut 0)
}

/// As `read_archive`; `inflated` as in `unzip`.
pub fn read_archive_counted(bytes: &[u8], limits: ImportLimits, inflated: &mut u64) -> Result<Archive, AppError> {
    let (files, stripped) = unzip(bytes, limits, inflated)?;
    let main_file = if files.iter().any(|(n, _)| n == "main.typ") {
        "main.typ".to_owned()
    } else {
        files
            .iter()
            .map(|(n, _)| n)
            .filter(|n| n.ends_with(".typ"))
            .min_by(|a, b| (a.matches('/').count(), a.as_bytes()).cmp(&(b.matches('/').count(), b.as_bytes())))
            .cloned()
            .ok_or_else(|| bad("The archive has no .typ file"))?
    };
    Ok(Archive { files, stripped, main_file, more: Value::Null })
}

pub type Files = Vec<(String, Vec<u8>)>;

/// The files of an archive and the folder they were all in, which is taken off their names. `inflated`
/// receives the bytes inflated so far, on success and on failure (D-325.3): at most one
/// more than its limit for the entry that is refused.
pub fn unzip(bytes: &[u8], limits: ImportLimits, inflated: &mut u64) -> Result<(Files, Option<String>), AppError> {
    let not_zip = || bad("Not a zip archive");
    let mut zip = ZipArchive::new(Cursor::new(bytes)).map_err(|_| not_zip())?;
    let listed = central_names(bytes);
    if zip.len().max(listed.as_ref().map_or(0, Vec::len)) > limits.max_entries {
        return Err(too_large("Too many files in the archive"));
    }
    let mut once: HashSet<&str> = HashSet::new();
    for n in listed.iter().flatten().filter(|n| !n.ends_with('/') && !is_junk(n)) {
        if !once.insert(n.as_str()) {
            return Err(bad(format!("Duplicate path in archive: {n}")));
        }
    }
    let mut files: Vec<(String, Vec<u8>)> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut total: u64 = 0;
    for i in 0..zip.len() {
        let name = {
            let entry = zip.by_index_raw(i).map_err(|_| not_zip())?;
            let name = match entry.name() {
                Ok(n) => n.replace('\\', "/"),
                Err(_) => String::from_utf8_lossy(entry.name_raw()).replace('\\', "/"),
            };
            if entry.is_dir() || entry.is_symlink() || name.ends_with('/') {
                continue;
            }
            if is_junk(&name) {
                continue;
            }
            if entry.encrypted() {
                return Err(bad("Encrypted archives are not supported"));
            }
            name
        };
        check_entry_path(&name)?;
        if !seen.insert(name.clone()) {
            return Err(bad(format!("Duplicate path in archive: {name}")));
        }
        let mut entry = zip.by_index(i).map_err(|_| not_zip())?;
        let most = limits.max_for(&name);
        let mut data = Vec::new();
        entry
            .by_ref()
            .take(most + 1)
            .read_to_end(&mut data)
            .map_err(|_| not_zip())?;
        *inflated += data.len() as u64;
        if data.len() as u64 > most {
            // The rest isn't inflated; the declared size is only good enough for the message.
            return Err(limits.file_error(&name, entry.size().max(data.len() as u64)));
        }
        total += data.len() as u64;
        if total > limits.max_total_bytes {
            return Err(limits.total_error());
        }
        files.push((name, data));
    }
    // A path that is also a folder prefix of another path.
    for (name, _) in &files {
        if let Some((at, _)) = name.match_indices('/').find(|(at, _)| seen.contains(&name[..*at])) {
            return Err(bad(format!("Duplicate path in archive: {}", &name[..at])));
        }
    }
    if files.is_empty() {
        return Err(bad("The archive has no files"));
    }
    let mut stripped = None;
    let first = files[0].0.split_once('/').map(|(f, _)| f.to_owned());
    if let Some(top) = first {
        if files.iter().all(|(n, _)| n.split_once('/').is_some_and(|(f, _)| f == top)) {
            for (n, _) in &mut files {
                *n = n[top.len() + 1..].to_owned();
            }
            stripped = Some(top);
        }
    }
    Ok((files, stripped))
}

fn archive_name(project_name: &str) -> String {
    let clean: String = project_name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, ' ' | '.' | '_' | '-') { c } else { '_' })
        .collect();
    let clean = js_trim(&clean);
    format!("{}.zip", if clean.is_empty() { "project" } else { clean })
}

const LARGE_EXPORTS_PER_HOUR: u32 = 4;
const LARGE_EXPORT_WINDOW_MS: u64 = 60 * 60 * 1000;

/// The two checks of a large export build (D-327.2), charged together or not at all.
fn large_export_checks(user_id: &str, ip: &str) -> [Check; 2] {
    [
        Check { key: format!("export-large-u:{user_id}"), limit: LARGE_EXPORTS_PER_HOUR, window_ms: LARGE_EXPORT_WINDOW_MS },
        Check { key: format!("export-large-ip:{ip}"), limit: LARGE_EXPORTS_PER_HOUR, window_ms: LARGE_EXPORT_WINDOW_MS },
    ]
}

/// 429 `export_rate` with Retry-After (D-327.2).
fn large_export_refusal(retry_after: u64) -> AppError {
    AppError::json_code(StatusCode::TOO_MANY_REQUESTS, "Too many large exports. Try again later.", "export_rate")
        .with_header(header::RETRY_AFTER, HeaderValue::from(retry_after))
}

fn large_export_charge(state: &AppState, user_id: &str, ip: &str) -> Result<(), AppError> {
    state.rate_limits.hit(&large_export_checks(user_id, ip)).map_err(large_export_refusal)
}

async fn export_zip(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response, AppError> {
    let s = authorize(&state, &headers, &id, Permission::Read).await?;
    let guard = UserGuard::acquire(&s.user_id)
        .ok_or_else(|| AppError::json(StatusCode::TOO_MANY_REQUESTS, "An export is already in progress."))?;
    let ip = ip_bucket(&client_ip(&headers, Some(peer), &state.config.trusted_proxies));
    let (st, i) = (state.storage.clone(), id.clone());
    let (total, count): (u64, u64) = blocking(move || {
        let entries = st.list_files(&i)?;
        Ok((entries.iter().map(|e| e.size_bytes).sum(), entries.len() as u64))
    })
    .await?;
    if total > EXPORT_MAX_BYTES {
        return Err(too_large("Project too large to export"));
    }
    // Reserve before building, with an estimate (D-326.4); the build then never meets a full budget.
    let limits = *STREAM_LIMITS;
    let estimate = total + 1024 * count + 64 * 1024;
    let (reservation, evicted) =
        StreamReservation::reserve_in(&STREAMS, &limits, &ip, estimate).map_err(StreamRefusal::error)?;
    // Large builds are rate-limited once the reservation holds; a refusal drops it (D-327.2).
    if total > limits.large_bytes {
        large_export_charge(&state, &s.user_id, &ip)?;
    }
    let permit = slot(&EXPORT_SLOTS, "exports").await?;
    state.collab.flush_project(&id).await;
    let project = load_project(&state, &id).await?;
    let (st, i) = (state.storage.clone(), id.clone());
    let (file, size) = blocking(move || build_export_file(&st, &i)).await?;
    // The slot covers only the build (D-325.1); the reservation covers the unlinked file.
    drop(permit);
    reservation.resize(&limits, size).map_err(StreamRefusal::error)?;
    let (tx, rx) = tokio::sync::mpsc::channel(4);
    tokio::spawn(produce_export_tracked(
        tokio::fs::File::from_std(file),
        tx,
        EXPORT_STALL,
        evicted,
        move |n| reservation.record(&limits, n),
        guard,
    ));
    let stream = futures_util::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|item| (item, rx)) });
    let mut res = Response::new(axum::body::Body::from_stream(stream));
    res.headers_mut().insert(header::CONTENT_LENGTH, HeaderValue::from(size));
    res.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/zip"));
    res.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&content_disposition(&archive_name(&project.name))).map_err(AppError::internal)?,
    );
    Ok(res)
}

fn zip_content_type(headers: &HeaderMap) -> bool {
    let Some(v) = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let essence = v.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    matches!(essence.as_str(), "application/zip" | "application/x-zip-compressed" | "application/octet-stream")
}

async fn import_zip(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>), AppError> {
    Ok((StatusCode::CREATED, Json(import(state, headers, q, body, read_archive_counted).await?)))
}

/// Makes a project of what `read` finds in the body. Returns it with what `read` adds.
pub async fn import(
    state: AppState,
    headers: HeaderMap,
    q: HashMap<String, String>,
    body: Bytes,
    read: impl FnOnce(&[u8], ImportLimits, &mut u64) -> Result<Archive, AppError> + Send + 'static,
) -> Result<Value, AppError> {
    check_same_origin(&headers, &state.config.cors_origin)?;
    let s = require_auth(&state, &headers).await?;
    if !zip_content_type(&headers) {
        return Err(AppError::json(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Expected a zip archive"));
    }
    let query_name = q.get("name").map(|n| js_trim(n)).filter(|n| !n.is_empty());
    if query_name.is_some_and(|n| n.chars().count() > 200) {
        return Err(bad("Name is too long"));
    }
    if s.is_guest && guest_at_project_limit(&state.db, &s.user_id).await? {
        return Err(guest_limit_error());
    }
    // The budget must hold the minimum charge before anything is decompressed (D-323.2). The
    // minimum is charged now and counted against the decompressed total below.
    state.write_budget.take(&s.user_id, s.is_guest, WRITE_MIN_CHARGE).map_err(refusal)?;
    let permit = slot(&IMPORT_SLOTS, "imports").await?;
    let limits = ImportLimits::for_caller(s.is_guest);
    let (budget, user) = (state.write_budget.clone(), s.user_id.clone());
    // The work goes on when the client leaves, so the slot and the charge go with it.
    let (archive, inflated, permit) = blocking(move || {
        let mut inflated = 0u64;
        let archive = read(&body, limits, &mut inflated).and_then(|archive| {
            // D-444.5, before anything is charged or written.
            archive.files.iter().try_for_each(|(path, _)| check_path_length(path))?;
            Ok(archive)
        });
        if archive.is_err() {
            // A refused archive still paid for what it inflated, beyond the minimum taken above.
            budget.drain(&user, s.is_guest, inflated.saturating_sub(WRITE_MIN_CHARGE));
        }
        Ok((archive?, inflated, permit))
    })
    .await?;
    let total: u64 = archive.files.iter().map(|(_, d)| d.len() as u64).sum();
    let mut dirs: BTreeSet<&str> = BTreeSet::new();
    for (path, _) in &archive.files {
        dirs.extend(path.match_indices('/').map(|(at, _)| &path[..at]));
    }
    // D-443.5: the quota prices every file and folder before the decompressed total is charged to the
    // write budget, so a refusal spends no more of the budget than the minimum already taken. The
    // reservation is held until the files and rows are written.
    let cost: u64 = archive
        .files
        .iter()
        .map(|(p, d)| crate::quota::write_cost(p, d.len() as u64, 0, true, 0))
        .sum::<u64>()
        .saturating_add(crate::quota::BLOCK.saturating_mul(dirs.len() as u64));
    let reservation = crate::quota::reserve(&state.db, &state.storage, &s.user_id, cost).await??;
    state
        .write_budget
        .take(&s.user_id, s.is_guest, total.max(inflated).saturating_sub(WRITE_MIN_CHARGE))
        .map_err(refusal)?;
    let name = match query_name {
        Some(n) => n.to_owned(),
        _ => archive.stripped.clone().unwrap_or_else(|| "Imported project".to_owned()),
    };
    let id = nanoid::nanoid!();
    let new = NewProject {
        id: id.clone(),
        name,
        owner_id: s.user_id,
        main_file: archive.main_file,
        copied_from_template: None,
        files: dirs
            .into_iter()
            .map(|dir| (dir.to_owned(), true, Some(0)))
            .chain(archive.files.iter().map(|(p, d)| (p.clone(), false, Some(d.len() as i64))))
            .collect(),
    };
    let files = archive.files;
    let project = create_with_files(&state, s.is_guest, new, move |st, id| {
        // Held until the files are written.
        let _held = (permit, reservation);
        files.iter().try_for_each(|(path, data)| st.write_file(id, path, data))
    })
    .await?;
    state.thumbnails.notify_project_changed(&id);
    let mut answer = project_value(&project)?;
    if let (Value::Object(answer), Value::Object(more)) = (&mut answer, archive.more) {
        answer.extend(more);
    }
    Ok(answer)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn err_msg(e: AppError) -> (u16, String) {
        match e {
            AppError::Json { status, body, .. } => (status.as_u16(), body["error"].as_str().unwrap_or("").to_owned()),
            AppError::Internal(m) => panic!("internal: {m}"),
        }
    }

    fn lim() -> ImportLimits {
        ImportLimits::for_caller(false)
    }

    /// Builds a zip with the crate's writer; `None` data = folder; `link` = symlink entry.
    fn zip_of(entries: &[(&str, Option<&[u8]>)]) -> Vec<u8> {
        let mut w = ZipWriter::new(Cursor::new(Vec::new()));
        let o = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for (name, data) in entries {
            match data {
                Some(d) => {
                    w.start_file(*name, o).unwrap();
                    w.write_all(d).unwrap();
                }
                None => w.add_directory(*name, o).unwrap(),
            }
        }
        w.finish().unwrap().into_inner()
    }

    fn read_err(entries: &[(&str, Option<&[u8]>)]) -> (u16, String) {
        err_msg(read_archive(&zip_of(entries), lim()).unwrap_err())
    }

    /// A server with one user, and that user's token.
    async fn signed_in() -> (tempfile::TempDir, AppState, String) {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().to_string_lossy().into_owned();
        let config = crate::config::Config::from_lookup(move |k| (k == "DATA_DIR").then(|| data.clone())).unwrap();
        let state = AppState::new(config).unwrap();
        let user = "INSERT INTO users (id, auth_provider_id, display_name) VALUES ('u1', 'p', 'U')";
        state.db.execute(user, []).await.unwrap();
        let jwt = crate::auth::jwt::sign_session(&state.config.jwt_secret, "u1", None, crate::auth::jwt::SESSION_TTL_SECS);
        (dir, state, jwt)
    }

    /// The work of an import doesn't stop when its client leaves, so the slot isn't free either.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_import_without_its_client_keeps_the_slot() {
        let (_dir, state, jwt) = signed_in().await;
        let headers = HeaderMap::from_iter([
            (header::COOKIE, format!("token={jwt}").parse().unwrap()),
            (header::CONTENT_TYPE, HeaderValue::from_static("application/zip")),
        ]);
        let (started, mut has_started) = tokio::sync::mpsc::unbounded_channel();
        let (go_on, wait) = std::sync::mpsc::channel::<()>();
        let read = move |_: &[u8], _: ImportLimits, _: &mut u64| {
            started.send(()).unwrap();
            let _ = wait.recv();
            Err(bad("no"))
        };
        let request = tokio::spawn(import(state, headers, HashMap::new(), Bytes::new(), read));
        has_started.recv().await.unwrap();
        request.abort();
        assert!(request.await.unwrap_err().is_cancelled());
        assert_eq!(IMPORT_SLOTS.available_permits(), 0);
        drop(go_on);
        drop(tokio::time::timeout(SLOT_WAIT, IMPORT_SLOTS.acquire()).await.unwrap().unwrap());
    }

    /// The project is deleted from the list while the import still writes its files; the second time the client
    /// that sent the archive is gone by then.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_project_deleted_during_its_import_leaves_no_folder() {
        use axum::body::Body;
        use axum::http::Request;
        use tower::ServiceExt;

        let (_dir, state, jwt) = signed_in().await;
        let app = crate::build_app(state.clone());
        let send = |method: &str, path: String, body: Vec<u8>| {
            let req = Request::builder()
                .method(method)
                .uri(path)
                .header("cookie", format!("token={jwt}"))
                .header("content-type", "application/zip")
                .body(Body::from(body))
                .unwrap();
            app.clone().oneshot(req)
        };

        let names: Vec<String> = (0..300).map(|i| format!("f{i}.typ")).collect();
        let entries: Vec<(&str, Option<&[u8]>)> = names.iter().map(|n| (n.as_str(), Some(b"x".as_slice()))).collect();
        for client_leaves in [false, true] {
            let import = tokio::spawn(send("POST", "/api/projects/import-zip".into(), zip_of(&entries)));
            let id: String = loop {
                let finished = import.is_finished();
                if let Some(id) = state.db.query_opt("SELECT id FROM projects", [], |r| r.get(0)).await.unwrap() {
                    break id;
                }
                assert!(!finished, "the import made no project");
                tokio::time::sleep(Duration::from_millis(1)).await;
            };
            if client_leaves {
                import.abort();
            }
            let deleted = send("DELETE", format!("/api/projects/{id}"), Vec::new()).await.unwrap();
            assert_eq!(deleted.status(), StatusCode::OK);
            if !client_leaves {
                assert_eq!(import.await.unwrap().unwrap().status(), StatusCode::CREATED);
            }
            assert!(!state.storage.project_dir(&id).unwrap().exists());
        }
    }

    struct Flag(Arc<std::sync::atomic::AtomicBool>);
    impl Drop for Flag {
        fn drop(&mut self) {
            self.0.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }

    fn temp_file_of(len: usize) -> tokio::fs::File {
        let mut f = tempfile::tempfile().unwrap();
        f.write_all(&vec![7u8; len]).unwrap();
        f.seek(SeekFrom::Start(0)).unwrap();
        tokio::fs::File::from_std(f)
    }

    #[tokio::test]
    async fn producer_ends_when_the_receiver_is_dropped() {
        let dropped = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (tx, rx) = tokio::sync::mpsc::channel(4);
        let task = tokio::spawn(produce_export(temp_file_of(2 * 1024 * 1024), tx, Duration::from_secs(30), Flag(dropped.clone())));
        drop(rx);
        tokio::time::timeout(Duration::from_secs(5), task).await.unwrap().unwrap();
        assert!(dropped.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[tokio::test]
    async fn producer_ends_after_the_stall_duration() {
        let dropped = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (tx, mut rx) = tokio::sync::mpsc::channel(4);
        let task = tokio::spawn(produce_export(temp_file_of(2 * 1024 * 1024), tx, Duration::from_millis(100), Flag(dropped.clone())));
        // Nothing is received: the channel fills (4 chunks), the next send stalls.
        tokio::time::timeout(Duration::from_secs(5), task).await.unwrap().unwrap();
        assert!(dropped.load(std::sync::atomic::Ordering::SeqCst));
        let mut n = 0;
        while rx.try_recv().is_ok() {
            n += 1;
        }
        assert_eq!(n, 4);
    }

    #[tokio::test]
    async fn producer_sends_a_fully_read_body_and_ends() {
        let dropped = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let len = 200 * 1024 + 5;
        let (tx, mut rx) = tokio::sync::mpsc::channel(4);
        let task = tokio::spawn(produce_export(temp_file_of(len), tx, Duration::from_millis(100), Flag(dropped.clone())));
        let mut got = 0;
        while let Some(chunk) = rx.recv().await {
            got += chunk.unwrap().len();
        }
        task.await.unwrap();
        assert_eq!(got, len);
        assert!(dropped.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn one_export_per_user() {
        static SET: std::sync::LazyLock<Mutex<HashSet<String>>> = std::sync::LazyLock::new(|| Mutex::new(HashSet::new()));
        let a = UserGuard::acquire_in(&SET, "u").unwrap();
        assert!(UserGuard::acquire_in(&SET, "u").is_none());
        assert!(UserGuard::acquire_in(&SET, "v").is_some());
        drop(a);
        assert!(UserGuard::acquire_in(&SET, "u").is_some());
    }

    const KIB: u64 = 1024;

    fn small_limits() -> StreamLimits {
        StreamLimits {
            budget: 100,
            per_ip: 60,
            protect: Duration::from_secs(10),
            evict_below: 10,
            rate_window: Duration::from_secs(2),
            grace: Duration::from_secs(10),
            // 0: the average-rate clause never applies unless a test turns it on.
            moving_floor: 0,
            large_bytes: 1000,
        }
    }

    /// Reserves `bytes` for `ip` and starts its stream at `at` (as after a build of the same size).
    fn streaming(r: &mut StreamRegistry, l: &StreamLimits, ip: &str, bytes: u64, at: Instant) -> (u64, tokio::sync::oneshot::Receiver<()>) {
        let (id, rx, ev) = r.reserve(l, ip, bytes, at).unwrap();
        assert!(ev.is_empty());
        r.resize(l, id, bytes, at).unwrap();
        (id, rx)
    }

    #[test]
    fn stream_registry_reserves_within_the_budget_and_releases() {
        let (l, t0) = (small_limits(), Instant::now());
        let mut r = StreamRegistry::default();
        let (a, _, ev) = r.reserve(&l, "1.1.1.1", 50, t0).unwrap();
        assert!(ev.is_empty());
        let (b, _, _) = r.reserve(&l, "2.2.2.2", 50, t0).unwrap();
        assert_eq!(r.total(), 100);
        r.release(a);
        assert_eq!((r.total(), r.reserved(a), r.reserved(b)), (50, None, Some(50)));
        r.release(b);
        assert_eq!(r.total(), 0);
    }

    #[test]
    fn stream_registry_refuses_per_ip_without_evicting() {
        let (l, t0) = (small_limits(), Instant::now());
        let mut r = StreamRegistry::default();
        let (slow, mut rx) = streaming(&mut r, &l, "9.9.9.9", 40, t0);
        let late = t0 + Duration::from_secs(60);
        streaming(&mut r, &l, "1.1.1.1", 50, late);
        // 50 + 20 > per_ip 60: refused for the address, though evicting the slow stream would fit.
        assert_eq!(r.reserve(&l, "1.1.1.1", 20, late).unwrap_err(), StreamRefusal::PerIp);
        assert_eq!(r.reserved(slow), Some(40));
        assert!(rx.try_recv().is_err());
        assert!(r.reserve(&l, "1.1.1.1", 10, late).is_ok());
    }

    #[test]
    fn stream_registry_full_of_protected_or_fast_streams_refuses_and_evicts_nothing() {
        let (l, t0) = (small_limits(), Instant::now());
        let mut r = StreamRegistry::default();
        let (fast, mut fast_rx) = streaming(&mut r, &l, "1.1.1.1", 50, t0);
        let now = t0 + Duration::from_secs(30);
        // A young (protected) slow stream.
        let (young, mut young_rx) = streaming(&mut r, &l, "2.2.2.2", 40, now - Duration::from_secs(5));
        // The old one delivers 40 bytes in the last 2 s: 20 B/s >= evict_below 10.
        r.record(&l, fast, 20, now - Duration::from_secs(1));
        r.record(&l, fast, 20, now);
        assert_eq!(r.reserve(&l, "3.3.3.3", 20, now).unwrap_err(), StreamRefusal::Busy);
        assert_eq!((r.reserved(fast), r.reserved(young)), (Some(50), Some(40)));
        assert!(fast_rx.try_recv().is_err() && young_rx.try_recv().is_err());
        // A building entry (never resized) is never evicted either, however old.
        let mut r = StreamRegistry::default();
        let (building, _, _) = r.reserve(&l, "1.1.1.1", 50, t0).unwrap();
        let (_, _, _) = r.reserve(&l, "2.2.2.2", 50, t0).unwrap();
        assert_eq!(r.reserve(&l, "3.3.3.3", 10, now).unwrap_err(), StreamRefusal::Busy);
        assert_eq!(r.reserved(building), Some(50));
    }

    #[test]
    fn stream_registry_evicts_exactly_the_slowest_needed() {
        let (l, t0) = (small_limits(), Instant::now());
        let mut r = StreamRegistry::default();
        let (a, mut a_rx) = streaming(&mut r, &l, "1.1.1.1", 30, t0);
        let (b, mut b_rx) = streaming(&mut r, &l, "2.2.2.2", 30, t0);
        let (c, mut c_rx) = streaming(&mut r, &l, "3.3.3.3", 30, t0);
        let now = t0 + Duration::from_secs(30);
        // Rates over the 2 s window: a 9 B/s, b 0 B/s, c 5 B/s (all below 10).
        r.record(&l, a, 18, now);
        r.record(&l, c, 10, now);
        // 90 + 40 = 130: 30 over the budget; b (the slowest) frees 30, enough.
        let (id, _, ev) = r.reserve(&l, "4.4.4.4", 40, now).unwrap();
        assert_eq!(ev, vec![Evicted { id: b, ip: "2.2.2.2".into(), bytes: 30, rate: 0 }]);
        assert_eq!((r.reserved(b), r.reserved(id), r.total()), (None, Some(40), 100));
        assert!(b_rx.try_recv().is_ok());
        assert!(a_rx.try_recv().is_err() && c_rx.try_recv().is_err());
        // 100 + 50: two more are needed, c (5 B/s) then a (9 B/s).
        let (_, _, ev) = r.reserve(&l, "5.5.5.5", 50, now).unwrap();
        assert_eq!(ev.iter().map(|e| e.id).collect::<Vec<_>>(), vec![c, a]);
        assert!(a_rx.try_recv().is_ok() && c_rx.try_recv().is_ok());
        assert_eq!(r.total(), 90);
        // A release after eviction is a no-op.
        r.release(b);
        assert_eq!(r.total(), 90);
    }

    #[test]
    fn stream_registry_never_chooses_a_fast_old_or_a_slow_young_stream() {
        let (l, t0) = (small_limits(), Instant::now());
        let mut r = StreamRegistry::default();
        let now = t0 + Duration::from_secs(30);
        let (fast, _) = streaming(&mut r, &l, "1.1.1.1", 40, t0);
        r.record(&l, fast, 20, now);
        let (young, _) = streaming(&mut r, &l, "2.2.2.2", 30, now - Duration::from_secs(9));
        let (slow, _) = streaming(&mut r, &l, "3.3.3.3", 30, t0);
        // Needs 30: only `slow` qualifies, though `young` is slower (0 B/s) and fast is larger.
        let (_, _, ev) = r.reserve(&l, "4.4.4.4", 30, now).unwrap();
        assert_eq!(ev.iter().map(|e| e.id).collect::<Vec<_>>(), vec![slow]);
        // Needs 30 again: nothing qualifies.
        assert_eq!(r.reserve(&l, "5.5.5.5", 30, now).unwrap_err(), StreamRefusal::Busy);
        assert!(r.reserved(fast).is_some() && r.reserved(young).is_some());
    }

    #[test]
    fn stream_registry_shrinks_and_grows_after_the_build() {
        let (l, t0) = (small_limits(), Instant::now());
        let mut r = StreamRegistry::default();
        let (a, _, _) = r.reserve(&l, "1.1.1.1", 60, t0).unwrap();
        r.resize(&l, a, 20, t0).unwrap();
        assert_eq!(r.total(), 20);
        let (_, _, _) = r.reserve(&l, "2.2.2.2", 60, t0).unwrap();
        // Growing a's 20 to 50 would make 110 > 100 with nothing evictable: refused, unchanged.
        assert_eq!(r.resize(&l, a, 50, t0).unwrap_err(), StreamRefusal::Busy);
        assert_eq!(r.reserved(a), Some(20));
        // Growing past the per-IP share is refused for the address.
        assert_eq!(r.resize(&l, a, 61, t0).unwrap_err(), StreamRefusal::PerIp);
        assert!(r.resize(&l, a, 40, t0).is_ok());
        assert_eq!(r.total(), 100);
        r.release(a);
        assert_eq!(r.resize(&l, a, 1, t0).unwrap_err(), StreamRefusal::Busy);
    }

    #[test]
    fn stream_rate_is_over_the_window_only() {
        let t0 = Instant::now();
        let w = Duration::from_secs(2);
        let now = t0 + Duration::from_secs(10);
        let mut s = VecDeque::new();
        assert_eq!(rate_of(&s, w, now), 0);
        s.push_back((t0, 1_000_000));
        assert_eq!(rate_of(&s, w, now), 0, "older than the window");
        s.push_back((now - Duration::from_millis(1500), 3000));
        s.push_back((now, 1000));
        assert_eq!(rate_of(&s, w, now), 2000);
        // record() drops what falls out of the window.
        let l = StreamLimits { rate_window: w, ..small_limits() };
        let mut r = StreamRegistry::default();
        let (id, _, _) = r.reserve(&l, "1.1.1.1", 1, t0).unwrap();
        r.record(&l, id, 5, t0);
        r.record(&l, id, 7, now);
        assert_eq!(r.entries[0].samples.len(), 1);
    }

    #[test]
    fn a_never_delivering_stream_past_grace_is_evicted_but_a_moving_one_is_not() {
        let l = StreamLimits { moving_floor: 10, ..small_limits() };
        let t0 = Instant::now();
        let mut r = StreamRegistry::default();
        // 12 s old: past grace (10 s), younger than protect (would need 60 s in real limits).
        let l = StreamLimits { protect: Duration::from_secs(60), ..l };
        let now = t0 + Duration::from_secs(12);
        let (never, _rx) = streaming(&mut r, &l, "1.1.1.1", 40, t0);
        let (moving, _rx2) = streaming(&mut r, &l, "2.2.2.2", 40, t0);
        // 600 bytes over 12 s = 50 B/s >= floor 10, though none of it in the last window.
        r.record(&l, moving, 600, t0 + Duration::from_secs(1));
        // Needs 30: only `never` qualifies.
        let (_, _, ev) = r.reserve(&l, "3.3.3.3", 30, now).unwrap();
        assert_eq!(ev.iter().map(|e| e.id).collect::<Vec<_>>(), vec![never]);
        assert!(r.reserved(moving).is_some());
        // The moving stream is spared, and a building entry never is a candidate.
        let (_b, _rxb, _) = r.reserve(&l, "4.4.4.4", 20, now).unwrap_or_else(|_| panic!("fits"));
        assert_eq!(r.reserve(&l, "5.5.5.5", 55, now).unwrap_err(), StreamRefusal::Busy);
        assert!(r.reserved(moving).is_some());
        // Younger than grace: never a candidate even with nothing delivered.
        let mut r2 = StreamRegistry::default();
        let (young, _rx3) = streaming(&mut r2, &l, "1.1.1.1", 60, now - Duration::from_secs(9));
        let (_, _, _) = r2.reserve(&l, "2.2.2.2", 40, now).unwrap();
        assert_eq!(r2.reserve(&l, "3.3.3.3", 40, now).unwrap_err(), StreamRefusal::Busy);
        assert!(r2.reserved(young).is_some());
    }

    #[test]
    fn large_export_builds_are_limited_per_user_and_per_ip() {
        use crate::security::rate_limit::FixedWindowStore;
        use std::sync::atomic::{AtomicU64, Ordering};
        let clock = Arc::new(AtomicU64::new(1_000));
        let c = clock.clone();
        let store = FixedWindowStore::with_clock(Box::new(move || c.load(Ordering::SeqCst)));
        for _ in 0..4 {
            store.hit(&large_export_checks("u1", "ip1")).unwrap();
        }
        let wait = store.hit(&large_export_checks("u1", "ip1")).unwrap_err();
        assert!(wait >= 1);
        // The refused call charged nothing on the IP: another user on ip2 is untouched.
        store.hit(&large_export_checks("u2", "ip2")).unwrap();
        // Two users on one IP: the IP's 4 are shared, the 5th is refused.
        for u in ["a", "b", "a", "b"] {
            store.hit(&large_export_checks(u, "ip3")).unwrap();
        }
        assert!(store.hit(&large_export_checks("c", "ip3")).is_err());
        // A window later it is free again.
        clock.store(1_000 + LARGE_EXPORT_WINDOW_MS + 1, Ordering::SeqCst);
        store.hit(&large_export_checks("u1", "ip1")).unwrap();
    }

    #[test]
    fn the_export_test_limits_hook_is_debug_only() {
        let get = |v: &'static str| move |k: &str| (k == EXPORT_TEST_LIMITS_ENV).then(|| v.to_string());
        let want = |l: StreamLimits| if cfg!(debug_assertions) { l } else { StreamLimits::DEFAULT };
        assert_eq!(test_stream_limits(|_| None), StreamLimits::DEFAULT);
        assert_eq!(StreamLimits::DEFAULT.budget, 1024 * 1024 * KIB);
        assert_eq!(StreamLimits::DEFAULT.per_ip, 256 * 1024 * KIB);
        assert_eq!(StreamLimits::DEFAULT.evict_below, 128 * KIB);
        assert_eq!(
            test_stream_limits(get("budget=26214400,per_ip=16777216,protect_ms=2000,evict_below=131072,window_ms=2000")),
            want(StreamLimits {
                budget: 26_214_400,
                per_ip: 16_777_216,
                protect: Duration::from_millis(2000),
                evict_below: 131_072,
                rate_window: Duration::from_millis(2000),
                ..StreamLimits::DEFAULT
            })
        );
        assert_eq!(StreamLimits::DEFAULT.grace, Duration::from_secs(10));
        assert_eq!(StreamLimits::DEFAULT.moving_floor, 32 * KIB);
        assert_eq!(StreamLimits::DEFAULT.large_bytes, 50 * 1024 * KIB);
        assert_eq!(
            test_stream_limits(get("grace_ms=2000,moving_floor=2097152,large_bytes=1048576")),
            want(StreamLimits {
                grace: Duration::from_millis(2000),
                moving_floor: 2_097_152,
                large_bytes: 1_048_576,
                ..StreamLimits::DEFAULT
            })
        );
        assert_eq!(
            test_stream_limits(get(" per_ip = 5 ,bogus=1,budget=x")),
            want(StreamLimits { per_ip: 5, ..StreamLimits::DEFAULT })
        );
        // The gate is a cfg in the source, not a runtime check.
        let src = include_str!("project_zip.rs");
        let body = &src[src.find("fn test_stream_limits(").unwrap()..src.find("/// The process's stream limits").unwrap()];
        assert!(body.contains("#[cfg(debug_assertions)]") && body.contains("#[cfg(not(debug_assertions))]"));
    }

    #[tokio::test]
    async fn producer_ends_on_eviction_and_reports_sent_chunks() {
        let dropped = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (tx, mut rx) = tokio::sync::mpsc::channel(4);
        let (ev_tx, ev_rx) = tokio::sync::oneshot::channel::<()>();
        let sent = Arc::new(Mutex::new(Vec::new()));
        let s2 = sent.clone();
        let task = tokio::spawn(produce_export_tracked(
            temp_file_of(2 * 1024 * 1024),
            tx,
            Duration::from_secs(30),
            ev_rx,
            move |n| s2.lock().unwrap().push(n),
            Flag(dropped.clone()),
        ));
        let first = rx.recv().await.unwrap().unwrap();
        assert_eq!(first.len(), 64 * 1024);
        ev_tx.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(5), task).await.unwrap().unwrap();
        assert!(dropped.load(std::sync::atomic::Ordering::SeqCst));
        let mut got = 1;
        while rx.recv().await.is_some() {
            got += 1;
        }
        assert!(got < 32, "the body ended early: {got} chunks");
        assert_eq!(sent.lock().unwrap().len(), got);
        assert!(sent.lock().unwrap().iter().all(|&n| n == 64 * KIB));
    }

    #[test]
    fn read_archive_reports_the_inflated_bytes() {
        let z = zip_of(&[("main.typ", Some(b"12345")), ("d/x.txt", Some(b"123"))]);
        let mut inflated = 0;
        let a = read_archive_counted(&z, lim(), &mut inflated).unwrap();
        let total: u64 = a.files.iter().map(|(_, d)| d.len() as u64).sum();
        assert_eq!((inflated, total), (8, 8));
        // A refused archive: one entry over the file cap inflates at most the cap plus one.
        let big = vec![0u8; GUEST_MAX_FILE_BYTES as usize + 1000];
        let z = zip_of(&[("g.bin", Some(&big))]);
        let mut inflated = 0;
        assert!(read_archive_counted(&z, ImportLimits::for_caller(true), &mut inflated).is_err());
        assert_eq!(inflated, GUEST_MAX_FILE_BYTES + 1);
        // Over the total cap: the entries read so far are all counted.
        let chunk = vec![0u8; 20 * 1024 * 1024];
        let entries: Vec<(String, Option<&[u8]>)> = (0..6).map(|i| (format!("f{i}.bin"), Some(chunk.as_slice()))).collect();
        let refs: Vec<(&str, Option<&[u8]>)> = entries.iter().map(|(n, d)| (n.as_str(), *d)).collect();
        let mut inflated = 0;
        assert!(read_archive_counted(&zip_of(&refs), lim(), &mut inflated).is_err());
        assert_eq!(inflated, 6 * 20 * 1024 * 1024);
    }

    #[test]
    fn segment_length_limit() {
        let long = "a".repeat(256);
        let ok = "b".repeat(255);
        assert!(check_entry_path(&format!("d/{ok}")).is_ok());
        assert!(check_entry_path(&format!("d/{long}")).is_err());
        assert_eq!(read_err(&[("main.typ", Some(b"x")), (&format!("d/{long}"), Some(b"y"))]).0, 400);
    }

    fn names(a: &Archive) -> Vec<&str> {
        a.files.iter().map(|(n, _)| n.as_str()).collect()
    }

    #[test]
    fn round_trip_build_then_read() {
        let t = SystemTime::now();
        let built = build_zip(&[
            ("z.txt".into(), Some(b"zz".to_vec()), t),
            ("sub".into(), None, t),
            ("sub/a.typ".into(), Some(b"= A".to_vec()), t),
            ("main.typ".into(), Some(b"= M".to_vec()), SystemTime::UNIX_EPOCH),
        ])
        .unwrap();
        let mut zip = ZipArchive::new(Cursor::new(built.clone())).unwrap();
        let listed: Vec<String> = (0..zip.len()).map(|i| zip.by_index(i).unwrap().name().unwrap().into_owned()).collect();
        assert_eq!(listed, ["main.typ", "sub/", "sub/a.typ", "z.txt"]);
        let a = read_archive(&built, lim()).unwrap();
        assert_eq!(a.stripped, None);
        assert_eq!(a.main_file, "main.typ");
        assert_eq!(
            a.files,
            vec![
                ("main.typ".to_owned(), b"= M".to_vec()),
                ("sub/a.typ".to_owned(), b"= A".to_vec()),
                ("z.txt".to_owned(), b"zz".to_vec())
            ]
        );
    }

    #[test]
    fn export_temp_file_is_gone_after_the_build() {
        let d = tempfile::tempdir().unwrap();
        let st = Storage::new(d.path());
        st.write_file("p", "main.typ", b"= M").unwrap();
        st.write_file("p", "sub/a.txt", b"aa").unwrap();
        let (mut file, size) = build_export_file(&st, "p").unwrap();
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes.len() as u64, size);
        let a = read_archive(&bytes, lim()).unwrap();
        assert_eq!(names(&a), ["main.typ", "sub/a.txt"]);
        let left: Vec<_> = std::fs::read_dir(d.path().join(WRITE_TMP_DIR)).unwrap().flatten().collect();
        assert!(left.is_empty(), "{left:?}");
    }

    #[test]
    fn strips_a_single_top_folder_only() {
        let one = read_archive(&zip_of(&[("top/", None), ("top/main.typ", Some(b"x")), ("top/d/b.txt", Some(b"y"))]), lim()).unwrap();
        assert_eq!(one.stripped.as_deref(), Some("top"));
        assert_eq!(names(&one), ["main.typ", "d/b.txt"]);
        assert_eq!(one.main_file, "main.typ");
        let two = read_archive(&zip_of(&[("a/main.typ", Some(b"x")), ("b/c.txt", Some(b"y"))]), lim()).unwrap();
        assert_eq!(two.stripped, None);
        assert_eq!(names(&two), ["a/main.typ", "b/c.txt"]);
        let root = read_archive(&zip_of(&[("a/main.typ", Some(b"x")), ("r.txt", Some(b"y"))]), lim()).unwrap();
        assert_eq!(root.stripped, None);
    }

    #[test]
    fn skips_macosx_ds_store_directories_and_symlinks() {
        let mut w = ZipWriter::new(Cursor::new(Vec::new()));
        let o = SimpleFileOptions::default();
        w.start_file("main.typ", o).unwrap();
        w.write_all(b"= x").unwrap();
        w.start_file("__MACOSX/._main.typ", o).unwrap();
        w.write_all(b"junk").unwrap();
        w.start_file("sub/.DS_Store", o).unwrap();
        w.write_all(b"junk").unwrap();
        w.start_file(".DS_Store", o).unwrap();
        w.write_all(b"junk").unwrap();
        w.add_directory("emptydir/", o).unwrap();
        w.add_symlink("link.typ", "/etc/passwd", o).unwrap();
        let a = read_archive(&w.finish().unwrap().into_inner(), lim()).unwrap();
        assert_eq!(names(&a), ["main.typ"]);
    }

    #[test]
    fn unsafe_paths_are_refused() {
        for bad_name in ["../x", "/x", "C:/x", "a/../b", "a/./b", "a//b"] {
            let (status, msg) = read_err(&[("ok.typ", Some(b"1")), (bad_name, Some(b"2"))]);
            assert_eq!((status, msg), (400, format!("Invalid path in archive: {bad_name}")), "{bad_name}");
        }
        let (status, msg) = read_err(&[("a\\..\\b", Some(b"2"))]);
        assert_eq!((status, msg), (400, "Invalid path in archive: a/../b".to_owned()));
    }

    #[test]
    fn duplicates_and_file_folder_clashes_are_refused() {
        // The writer refuses a repeated name: write "a.tyq" and patch it to "a.typ" (same length).
        let mut z = zip_of(&[("a.typ", Some(b"1")), ("b.txt", Some(b"2")), ("a.tyq", Some(b"3"))]);
        let mut n = 0;
        while let Some(at) = z.windows(5).position(|w| w == b"a.tyq") {
            z[at + 4] = b'p';
            n += 1;
        }
        assert_eq!(n, 2, "local and central headers");
        let (status, msg) = err_msg(read_archive(&z, lim()).unwrap_err());
        assert_eq!((status, msg), (400, "Duplicate path in archive: a.typ".to_owned()));
        let (status, msg) = read_err(&[("a", Some(b"1")), ("a/b.typ", Some(b"2"))]);
        assert_eq!((status, msg), (400, "Duplicate path in archive: a".to_owned()));
    }

    #[test]
    fn a_deflate_bomb_is_refused_by_the_counted_size() {
        let zeros = vec![0u8; 30 * 1024 * 1024];
        let z = zip_of(&[("big.bin", Some(&zeros))]);
        assert!(z.len() < 100 * 1024, "a bomb compresses small: {}", z.len());
        let said = (413, "big.bin is 30 MB; files can be up to 25 MB.".to_owned());
        assert_eq!(err_msg(read_archive(&z, lim()).unwrap_err()), said);
        // Guests have the guest message and code.
        let small = vec![0u8; GUEST_MAX_FILE_BYTES as usize + 1];
        let z = zip_of(&[("g.bin", Some(&small))]);
        match read_archive(&z, ImportLimits::for_caller(true)).unwrap_err() {
            AppError::Json { status, body, .. } => {
                assert_eq!(status.as_u16(), 413);
                assert_eq!(body["code"], "guest_file_limit");
            }
            _ => panic!(),
        }
        // Many files, each under the file cap, over the total cap.
        let chunk = vec![0u8; 20 * 1024 * 1024];
        let entries: Vec<(String, Option<&[u8]>)> = (0..6).map(|i| (format!("f{i}.bin"), Some(chunk.as_slice()))).collect();
        let refs: Vec<(&str, Option<&[u8]>)> = entries.iter().map(|(n, d)| (n.as_str(), *d)).collect();
        assert_eq!(err_msg(read_archive(&zip_of(&refs), lim()).unwrap_err()), (413, "Archive is too large".to_owned()));
    }

    #[test]
    fn the_entry_cap_applies() {
        let names: Vec<String> = (0..=IMPORT_MAX_ENTRIES).map(|i| format!("f{i}.txt")).collect();
        let entries: Vec<(&str, Option<&[u8]>)> = names.iter().map(|n| (n.as_str(), Some(&b""[..]))).collect();
        assert_eq!(read_err(&entries), (413, "Too many files in the archive".to_owned()));
    }

    #[test]
    fn main_file_choice() {
        let a = read_archive(&zip_of(&[("z/deep/x.typ", Some(b"1")), ("a.typ", Some(b"2")), ("main.typ", Some(b"3"))]), lim()).unwrap();
        assert_eq!(a.main_file, "main.typ");
        let a = read_archive(&zip_of(&[("d/deep/x.typ", Some(b"1")), ("e/b.typ", Some(b"2")), ("d/a.typ", Some(b"3")), ("r.txt", Some(b"4"))]), lim()).unwrap();
        assert_eq!(a.main_file, "d/a.typ");
        let a = read_archive(&zip_of(&[("b.typ", Some(b"1")), ("B.typ", Some(b"2"))]), lim()).unwrap();
        assert_eq!(a.main_file, "B.typ");
        assert_eq!(read_err(&[("a.txt", Some(b"1"))]), (400, "The archive has no .typ file".to_owned()));
        assert_eq!(read_err(&[("only/", None)]), (400, "The archive has no files".to_owned()));
    }

    #[test]
    fn not_a_zip_and_archive_names() {
        assert_eq!(err_msg(read_archive(b"hello", lim()).unwrap_err()), (400, "Not a zip archive".to_owned()));
        assert_eq!(archive_name("My/Essay: v2"), "My_Essay_ v2.zip");
        assert_eq!(archive_name("  "), "project.zip");
        assert_eq!(archive_name("\u{1F600}"), "_.zip");
    }
}
