//! D-206: deleted files stay deleted. A tombstone records a path deleted over HTTP, so a tab that
//! was offline at the delete cannot bring the file back with its restore. Best-effort persisted in
//! `DATA_DIR/.ws-deleted.jsonl` (one `{"p":project,"h":sha256-hex-of-path,"t":ms}` line per delete, D-227; old `"f":path` lines still load).

use std::collections::HashMap;
use std::io::{BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
#[cfg(test)]
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
#[cfg(not(test))]
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

/// Tombstones expire after 30 days.
pub const TTL_MS: u64 = 30 * 24 * 3600 * 1000;
/// At most this many are kept in all (D-225: the evicted one is the oldest of the project holding the most).
pub const MAX_ENTRIES: usize = 10_000;
/// D-225: at most this many per project (that project's oldest dropped), so one project's churn cannot
/// evict the others' tombstones.
pub const MAX_PER_PROJECT: usize = 1_000;
/// D-225: a (project, path) already recorded within this long is not appended again (its in-memory time is
/// refreshed), so repeated moves of one path do not grow the file.
pub const REFRESH_MS: u64 = 3_600_000;
/// D-225: once this many bytes were appended since the last rewrite, the file is rewritten from the map.
pub const COMPACT_BYTES: u64 = 8 * 1024 * 1024;
/// D-225: `load` reads at most this many bytes of the file (one WARN past it); never the whole of a huge file.
pub const LOAD_MAX_BYTES: u64 = 64 * 1024 * 1024;
const FILE_NAME: &str = ".ws-deleted.jsonl";
/// D-227 amendment: rounds of folding `pending` into the temp file outside the lock before the
/// final drain-and-rename under it, so a steady stream of records cannot keep the rename from happening.
const FOLD_ROUNDS: usize = 8;

type Hash = [u8; 32];

#[derive(Default)]
struct State {
    map: HashMap<(String, Hash), u64>,
    /// Entries per project (kept in step with `map`).
    counts: HashMap<String, usize>,
    file: Option<PathBuf>,
    /// Bytes appended since the file was last written whole.
    appended: u64,
    /// Lines recorded while a rewrite is in flight; the rewrite writes them to its temp file, or to the live file if it fails, before it clears `rewriting`.
    pending: Vec<String>,
}

#[derive(Default)]
pub struct Tombstones {
    state: Arc<Mutex<State>>,
    /// D-227: set while a rewrite runs (changed only with `state` locked); at most one in flight.
    rewriting: Arc<AtomicBool>,
    #[cfg(test)]
    hook: Arc<Hook>,
}

/// Test-only: slows the rewrite and counts how many run at once.
#[cfg(test)]
#[derive(Default)]
struct Hook {
    delay_ms: AtomicU64,
    active: AtomicUsize,
    max_active: AtomicUsize,
    started: AtomicUsize,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

/// D-227: SHA-256 of the canonical path.
fn hash_path(path: &str) -> Hash {
    use sha2::{Digest, Sha256};
    Sha256::digest(path.as_bytes()).into()
}

fn hex(h: &Hash) -> String {
    use std::fmt::Write as _;
    h.iter().fold(String::with_capacity(64), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    })
}

fn unhex(s: &str) -> Option<Hash> {
    if s.len() != 64 || !s.is_ascii() {
        return None;
    }
    let mut h = [0u8; 32];
    for (i, b) in h.iter_mut().enumerate() {
        *b = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).ok()?;
    }
    Some(h)
}

fn line(project_id: &str, h: &Hash, t: u64) -> String {
    serde_json::json!({ "p": project_id, "h": hex(h), "t": t }).to_string()
}

/// Write the snapshot to `tmp` (create + fsync); the caller renames.
fn write_snapshot(tmp: &Path, entries: &[(String, Hash, u64)]) -> std::io::Result<()> {
    let mut f = std::io::BufWriter::new(std::fs::File::create(tmp)?);
    for (p, h, t) in entries {
        writeln!(f, "{}", line(p, h, *t))?;
    }
    let f = f.into_inner().map_err(std::io::IntoInnerError::into_error)?;
    f.sync_all()
}

fn snapshot(map: &HashMap<(String, Hash), u64>) -> Vec<(String, Hash, u64)> {
    let mut entries: Vec<_> = map.iter().map(|((p, h), t)| (p.clone(), *h, *t)).collect();
    entries.sort_by_key(|e| e.2);
    entries
}

fn tmp_of(file: &Path) -> PathBuf {
    file.with_file_name(format!("{FILE_NAME}.tmp"))
}

fn append_lines(path: &Path, lines: &[String]) -> std::io::Result<()> {
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(path)?;
    for l in lines {
        writeln!(f, "{l}")?;
    }
    f.sync_all()
}

/// The rewrite job (off the runtime thread; D-227 amendment): write the snapshot, then fold the lines recorded
/// meanwhile into the temp file outside the lock for at most `FOLD_ROUNDS` rounds. Then, holding the lock, drain
/// the rest, rename and clear the flag in one critical section, so no record lands between the rename and the
/// flag. On any failure everything folded or pending is appended to the live file.
fn run_rewrite(
    state: &Mutex<State>,
    flag: &AtomicBool,
    file: &Path,
    entries: &[(String, Hash, u64)],
    #[cfg(test)] hook: &Hook,
) {
    #[cfg(test)]
    {
        let n = hook.active.fetch_add(1, Ordering::SeqCst) + 1;
        hook.max_active.fetch_max(n, Ordering::SeqCst);
        hook.started.fetch_add(1, Ordering::SeqCst);
    }
    let tmp = tmp_of(file);
    let mut result = write_snapshot(&tmp, entries);
    #[cfg(test)]
    std::thread::sleep(std::time::Duration::from_millis(hook.delay_ms.load(Ordering::SeqCst)));
    let lock = || state.lock().unwrap_or_else(|p| p.into_inner());
    // Every line taken from `pending` for the temp file, so it can go to the live file if the rename never happens.
    let mut folded: Vec<String> = Vec::new();
    for _ in 0..FOLD_ROUNDS {
        if result.is_err() {
            break;
        }
        let lines = std::mem::take(&mut lock().pending);
        if lines.is_empty() {
            break;
        }
        result = append_lines(&tmp, &lines);
        folded.extend(lines);
    }
    // From here to the end the lock is held, so no record can land between the rename and clearing the flag.
    let mut s = lock();
    if result.is_ok() {
        let rest = std::mem::take(&mut s.pending);
        if !rest.is_empty() {
            result = append_lines(&tmp, &rest);
        }
        folded.extend(rest);
        if result.is_ok() {
            result = std::fs::rename(&tmp, file);
        }
    }
    let bytes = |lines: &[String]| lines.iter().map(|l| l.len() as u64 + 1).sum::<u64>();
    match result {
        Ok(()) => s.appended = bytes(&folded),
        Err(e) => {
            // The live file was not replaced: what went to the temp file, and anything still pending, goes to it.
            folded.extend(std::mem::take(&mut s.pending));
            if !folded.is_empty() {
                match append_lines(file, &folded) {
                    Ok(()) => s.appended += bytes(&folded),
                    Err(e2) => tracing::warn!("tombstones: could not append to {FILE_NAME}: {e2}"),
                }
            }
            tracing::warn!("tombstones: could not compact {FILE_NAME}: {e}");
        }
    }
    flag.store(false, Ordering::SeqCst);
    drop(s);
    #[cfg(test)]
    hook.active.fetch_sub(1, Ordering::SeqCst);
}

impl State {
    fn remove_key(&mut self, key: &(String, Hash)) {
        if self.map.remove(key).is_some() {
            if let Some(c) = self.counts.get_mut(&key.0) {
                *c -= 1;
                if *c == 0 {
                    self.counts.remove(&key.0);
                }
            }
        }
    }

    /// Drop `project_id`'s oldest entry.
    fn evict_oldest_of(&mut self, project_id: &str) {
        let oldest = self
            .map
            .iter()
            .filter(|((p, _), _)| p == project_id)
            .min_by_key(|(_, t)| **t)
            .map(|(k, _)| k.clone());
        if let Some(k) = oldest {
            self.remove_key(&k);
        }
    }

    fn insert(&mut self, project_id: &str, h: Hash, t: u64) {
        let key = (project_id.to_string(), h);
        if self.map.insert(key, t).is_none() {
            *self.counts.entry(project_id.to_string()).or_insert(0) += 1;
        }
        if self.counts.get(project_id).copied().unwrap_or(0) > MAX_PER_PROJECT {
            self.evict_oldest_of(project_id);
        }
        if self.map.len() > MAX_ENTRIES {
            let busiest = self.counts.iter().max_by(|a, b| a.1.cmp(b.1).then_with(|| b.0.cmp(a.0))).map(|(p, _)| p.clone());
            if let Some(p) = busiest {
                self.evict_oldest_of(&p);
            }
        }
    }
}

impl Tombstones {
    /// Tests: no file.
    pub fn in_memory() -> Self {
        Tombstones::default()
    }

    /// Read `DATA_DIR/.ws-deleted.jsonl`, dropping expired and invalid lines, then rewrite it
    /// compacted (temp file + rename). A missing file is empty.
    pub fn load(data_dir: &Path) -> Self {
        Self::load_at(data_dir, now_ms())
    }

    fn load_at(data_dir: &Path, now: u64) -> Self {
        let file = data_dir.join(FILE_NAME);
        let mut state = State { file: Some(file.clone()), ..State::default() };
        if let Ok(f) = std::fs::File::open(&file) {
            if f.metadata().is_ok_and(|m| m.len() > LOAD_MAX_BYTES) {
                tracing::warn!("tombstones: {FILE_NAME} is over {LOAD_MAX_BYTES} bytes; only its start is read");
            }
            let mut reader = std::io::BufReader::new(f.take(LOAD_MAX_BYTES));
            let mut buf = Vec::new();
            loop {
                buf.clear();
                match reader.read_until(b'\n', &mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
                let Ok(v) = serde_json::from_slice::<serde_json::Value>(&buf) else { continue };
                let (Some(p), Some(t)) = (v["p"].as_str(), v["t"].as_u64()) else { continue };
                let h = match (v["h"].as_str(), v["f"].as_str()) {
                    (Some(h), _) => unhex(h),
                    (None, Some(f)) => Some(hash_path(f)),
                    _ => None,
                };
                let Some(h) = h else { continue };
                if now.saturating_sub(t) >= TTL_MS {
                    continue;
                }
                let key = (p.to_string(), h);
                if state.map.get(&key).is_none_or(|old| *old < t) {
                    state.insert(p, h, t);
                }
            }
            // Start-up, before anything serves: written inline, in the new format.
            let tmp = tmp_of(&file);
            let r = write_snapshot(&tmp, &snapshot(&state.map)).and_then(|()| std::fs::rename(&tmp, &file));
            match r {
                Ok(()) => state.appended = 0,
                Err(e) => tracing::warn!("tombstones: could not compact {FILE_NAME}: {e}"),
            }
        }
        Tombstones { state: Arc::new(Mutex::new(state)), ..Tombstones::default() }
    }

    /// Replace this index's contents with `other`'s (state.rs fills the Collab's default one).
    pub fn adopt(&self, other: Tombstones) {
        let new = std::mem::take(&mut *other.lock());
        *self.lock() = new;
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Record a delete of `path` (canonical) in `project_id`; best effort on disk.
    pub fn record(&self, project_id: &str, path: &str) {
        self.record_at(project_id, path, now_ms());
    }

    fn record_at(&self, project_id: &str, path: &str, t: u64) {
        let h = hash_path(path);
        let mut s = self.lock();
        let key = (project_id.to_string(), h);
        if let Some(old) = s.map.get(&key).copied() {
            if t.saturating_sub(old) < REFRESH_MS && t >= old {
                s.map.insert(key, t);
                return;
            }
        }
        s.insert(project_id, h, t);
        let Some(file) = s.file.clone() else { return };
        let text = line(project_id, &h, t);
        if self.rewriting.load(Ordering::SeqCst) {
            // The rewrite folds this line in before its rename.
            s.pending.push(text);
            return;
        }
        let r = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&file)
            .and_then(|mut f| writeln!(f, "{text}"));
        match r {
            Ok(()) => {
                s.appended += text.len() as u64 + 1;
                if s.appended > COMPACT_BYTES {
                    self.start_rewrite(&s, file);
                }
            }
            Err(e) => tracing::warn!("tombstones: could not append to {FILE_NAME}: {e}"),
        }
    }

    /// D-227: snapshot under the lock (held by the caller), write elsewhere; at most one in flight.
    fn start_rewrite(&self, s: &State, file: PathBuf) {
        if self.rewriting.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() {
            return;
        }
        let entries = snapshot(&s.map);
        let state = Arc::clone(&self.state);
        let flag = Arc::clone(&self.rewriting);
        #[cfg(test)]
        let hook = Arc::clone(&self.hook);
        let job = move || {
            run_rewrite(
                &state,
                &flag,
                &file,
                &entries,
                #[cfg(test)]
                &hook,
            );
        };
        match tokio::runtime::Handle::try_current() {
            Ok(h) => {
                drop(h.spawn_blocking(job));
            }
            Err(_) => {
                drop(std::thread::spawn(job));
            }
        }
    }

    /// Whether `path` or an ancestor folder is recorded and not expired.
    pub fn covers(&self, project_id: &str, path: &str) -> bool {
        self.covers_at(project_id, path, now_ms())
    }

    fn covers_at(&self, project_id: &str, path: &str, now: u64) -> bool {
        // Hash outside the lock; the same prefixes as before (the path, then each ancestor folder).
        let mut hashes = Vec::new();
        let mut cur = path;
        loop {
            hashes.push(hash_path(cur));
            match cur.rfind('/') {
                Some(i) => cur = &cur[..i],
                None => break,
            }
        }
        let s = self.lock();
        let project = project_id.to_string();
        hashes.into_iter().any(|h| s.map.get(&(project.clone(), h)).is_some_and(|t| now.saturating_sub(*t) < TTL_MS))
    }

    /// Forget the project's tombstones (the project was deleted). The file keeps its lines until
    /// the next start-up compaction; they cannot match a deleted project's path unless the id
    /// is reused, which ids never are.
    pub fn remove_project(&self, project_id: &str) {
        let mut s = self.lock();
        s.map.retain(|(p, _), _| p != project_id);
        s.counts.remove(project_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The pre-D-227 line format.
    fn old_line(project_id: &str, path: &str, t: u64) -> String {
        serde_json::json!({ "p": project_id, "f": path, "t": t }).to_string()
    }

    /// Wait for an in-flight rewrite to finish.
    fn wait_idle(t: &Tombstones) {
        let start = std::time::Instant::now();
        while t.rewriting.load(Ordering::SeqCst) {
            assert!(start.elapsed().as_secs() < 30, "rewrite never finished");
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
    }

    #[test]
    fn records_and_covers_a_path_and_its_descendants() {
        let t = Tombstones::in_memory();
        assert!(!t.covers("p", "a/b.typ"));
        t.record("p", "a");
        assert!(t.covers("p", "a"));
        assert!(t.covers("p", "a/b.typ"));
        assert!(t.covers("p", "a/b/c.typ"));
        assert!(!t.covers("p", "ab/c.typ"));
        assert!(!t.covers("q", "a/b.typ"));
        t.record("p", "main.typ");
        assert!(t.covers("p", "main.typ"));
        assert!(!t.covers("p", "main.typ2"));
    }

    #[test]
    fn expired_tombstones_do_not_cover() {
        let t = Tombstones::in_memory();
        t.record_at("p", "a.typ", 1_000);
        assert!(t.covers_at("p", "a.typ", 1_000 + TTL_MS - 1));
        assert!(!t.covers_at("p", "a.typ", 1_000 + TTL_MS));
    }

    #[test]
    fn the_oldest_are_dropped_past_the_cap() {
        let t = Tombstones::in_memory();
        for i in 0..=MAX_ENTRIES as u64 {
            t.record_at(&format!("p{}", i % 20), &format!("f{i}"), 10 + i);
        }
        assert!(!t.covers_at("p0", "f0", 20));
        assert!(t.covers_at("p1", "f1", 20));
        assert!(t.covers_at(&format!("p{}", MAX_ENTRIES % 20), &format!("f{MAX_ENTRIES}"), 20));
        assert_eq!(t.lock().map.len(), MAX_ENTRIES);
    }

    #[test]
    fn remove_project_drops_only_that_project() {
        let t = Tombstones::in_memory();
        t.record("p", "a");
        t.record("q", "a");
        t.remove_project("p");
        assert!(!t.covers("p", "a"));
        assert!(t.covers("q", "a"));
    }

    #[test]
    fn load_drops_expired_and_invalid_lines_and_compacts() {
        let dir = tempfile::tempdir().unwrap();
        let now = 10 * TTL_MS;
        let body = format!(
            "{}\n{}\nnot json\n{{\"p\":\"p\"}}\n{}\n",
            old_line("p", "old.typ", now - TTL_MS),
            old_line("p", "keep.typ", now - 5),
            line("p", &hash_path("keep.typ"), now - 2),
        );
        std::fs::write(dir.path().join(FILE_NAME), body).unwrap();
        let t = Tombstones::load_at(dir.path(), now);
        assert!(t.covers_at("p", "keep.typ", now));
        assert!(!t.covers_at("p", "old.typ", now));
        let text = std::fs::read_to_string(dir.path().join(FILE_NAME)).unwrap();
        assert_eq!(text.lines().count(), 1);
        assert!(text.contains(&hex(&hash_path("keep.typ"))) && text.contains(&(now - 2).to_string()));
        assert!(!text.contains("keep.typ"));
        assert!(!dir.path().join(format!("{FILE_NAME}.tmp")).exists());
        // Records append and survive a reload.
        t.record_at("p", "new.typ", now);
        let again = Tombstones::load_at(dir.path(), now);
        assert!(again.covers_at("p", "new.typ", now) && again.covers_at("p", "keep.typ", now));
    }

    #[test]
    fn a_missing_file_is_empty() {
        let dir = tempfile::tempdir().unwrap();
        let t = Tombstones::load(dir.path());
        assert!(!t.covers("p", "a"));
        t.record("p", "a");
        assert!(Tombstones::load(dir.path()).covers("p", "a"));
    }

    fn file_of(dir: &Path) -> PathBuf {
        dir.join(FILE_NAME)
    }

    #[test]
    fn a_fresh_key_is_not_appended_again() {
        let dir = tempfile::tempdir().unwrap();
        let t = Tombstones::load_at(dir.path(), 1_000);
        t.record_at("p", "a.typ", 1_000);
        t.record_at("p", "a.typ", 1_000 + REFRESH_MS - 1);
        assert_eq!(std::fs::read_to_string(file_of(dir.path())).unwrap().lines().count(), 1);
        // The refresh moved the in-memory time.
        assert!(t.covers_at("p", "a.typ", 1_000 + REFRESH_MS - 1 + TTL_MS - 1));
        t.record_at("p", "a.typ", 1_000 + 2 * REFRESH_MS);
        assert_eq!(std::fs::read_to_string(file_of(dir.path())).unwrap().lines().count(), 2);
    }

    #[test]
    fn the_file_is_rewritten_past_compact_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let t = Tombstones::load_at(dir.path(), 1_000);
        // A long project id makes each line big (paths no longer do).
        let long = "d".repeat(1024 * 1024);
        let mut size_before_rewrite = 0;
        for i in 0..20u64 {
            t.record_at(&long, "a.typ", 1_000 + i * REFRESH_MS);
            wait_idle(&t);
            let size = std::fs::metadata(file_of(dir.path())).unwrap().len();
            assert!(size <= COMPACT_BYTES + 2 * long.len() as u64);
            if size < size_before_rewrite {
                // Rewritten: one line for the one key.
                assert!(size < 2 * long.len() as u64 + 100);
                assert!(!dir.path().join(format!("{FILE_NAME}.tmp")).exists());
                return;
            }
            size_before_rewrite = size;
        }
        panic!("the file was never rewritten");
    }

    #[test]
    fn a_long_path_costs_the_same_as_a_short_one() {
        let dir = tempfile::tempdir().unwrap();
        let t = Tombstones::load_at(dir.path(), 1_000);
        t.record_at("p", "a.typ", 1_000);
        let short = std::fs::metadata(file_of(dir.path())).unwrap().len();
        let long = format!("{}.typ", "d/".repeat(1_500));
        assert_eq!(long.len(), 3_004);
        t.record_at("p", &long, 1_000);
        let both = std::fs::metadata(file_of(dir.path())).unwrap().len();
        assert_eq!(both - short, short);
        assert!(t.covers_at("p", &long, 1_000));
    }

    #[test]
    fn ancestors_are_covered_by_hash() {
        let t = Tombstones::in_memory();
        t.record("p", "dir/sub");
        assert!(t.lock().map.contains_key(&("p".to_string(), hash_path("dir/sub"))));
        assert!(t.covers("p", "dir/sub/deep/x.typ"));
        assert!(!t.covers("p", "dir/subx/x.typ"));
        assert!(!t.covers("p", "dir"));
    }

    #[test]
    fn an_old_format_file_loads_and_covers_its_paths() {
        let dir = tempfile::tempdir().unwrap();
        let now = 5 * TTL_MS;
        std::fs::write(file_of(dir.path()), format!("{}\n", old_line("p", "gone/dir", now - 10))).unwrap();
        let t = Tombstones::load_at(dir.path(), now);
        assert!(t.covers_at("p", "gone/dir/a.typ", now));
        let text = std::fs::read_to_string(file_of(dir.path())).unwrap();
        assert!(text.contains("\"h\"") && !text.contains("\"f\""));
    }

    #[test]
    fn covers_does_not_wait_for_a_rewrite_and_only_one_runs() {
        let dir = tempfile::tempdir().unwrap();
        let t = Tombstones::load_at(dir.path(), 1_000);
        t.hook.delay_ms.store(600, Ordering::SeqCst);
        let long = "d".repeat(1024 * 1024);
        let mut i = 0u64;
        while !t.rewriting.load(Ordering::SeqCst) {
            t.record_at(&long, "a.typ", 1_000 + i * REFRESH_MS);
            i += 1;
            assert!(i < 40, "no rewrite started");
        }
        let start = std::time::Instant::now();
        assert!(t.covers_at(&long, "a.typ", 1_000 + i * REFRESH_MS));
        // Records during the rewrite are not lost and start no second rewrite.
        t.record_at("q", "during.typ", 1_000 + i * REFRESH_MS);
        t.record_at(&long, "a.typ", 1_000 + (i + 1) * REFRESH_MS + 1);
        assert!(start.elapsed().as_millis() < 300, "covers/record waited for the rewrite");
        wait_idle(&t);
        assert_eq!(t.hook.max_active.load(Ordering::SeqCst), 1);
        assert_eq!(t.hook.started.load(Ordering::SeqCst), 1);
        let again = Tombstones::load_at(dir.path(), 1_000 + 100 * REFRESH_MS);
        assert!(again.covers_at("q", "during.typ", 1_000 + 100 * REFRESH_MS));
        assert!(again.covers_at(&long, "a.typ", 1_000 + 100 * REFRESH_MS));
    }

    #[test]
    fn records_made_during_a_rewrite_reach_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let t = Tombstones::load_at(dir.path(), 1_000);
        t.hook.delay_ms.store(300, Ordering::SeqCst);
        let long = "d".repeat(1024 * 1024);
        let mut i = 0u64;
        while !t.rewriting.load(Ordering::SeqCst) {
            t.record_at(&long, "a.typ", 1_000 + i * REFRESH_MS);
            i += 1;
            assert!(i < 40, "no rewrite started");
        }
        let start = std::time::Instant::now();
        while t.hook.started.load(Ordering::SeqCst) == 0 {
            assert!(start.elapsed().as_secs() < 5, "rewrite never started");
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        let now = 1_000 + i * REFRESH_MS;
        for k in 0..20 {
            t.record_at("q", &format!("during{k}.typ"), now);
        }
        wait_idle(&t);
        assert!(t.lock().pending.is_empty());
        assert!(!t.rewriting.load(Ordering::SeqCst));
        t.record_at("q", "after.typ", now);
        let again = Tombstones::load_at(dir.path(), now);
        for k in 0..20 {
            assert!(again.covers_at("q", &format!("during{k}.typ"), now), "during{k}.typ lost");
        }
        assert!(again.covers_at("q", "after.typ", now));
    }

    #[test]
    fn a_huge_file_loads_only_its_start_and_is_rewritten() {
        let dir = tempfile::tempdir().unwrap();
        let now = 10 * TTL_MS;
        let mut f = std::io::BufWriter::new(std::fs::File::create(file_of(dir.path())).unwrap());
        let long = "x".repeat(1024 * 1024);
        let lines = (LOAD_MAX_BYTES / (1024 * 1024)) as usize + 8;
        for i in 0..lines {
            writeln!(f, "{}", old_line("p", &format!("{i}/{long}"), now - 10)).unwrap();
        }
        drop(f);
        assert!(std::fs::metadata(file_of(dir.path())).unwrap().len() > LOAD_MAX_BYTES);
        let t = Tombstones::load_at(dir.path(), now);
        assert!(t.covers_at("p", &format!("0/{long}"), now));
        assert!(!t.covers_at("p", &format!("{}/{long}", lines - 1), now));
        let n = t.lock().map.len();
        assert!(n >= 1 && n < lines);
        let size = std::fs::metadata(file_of(dir.path())).unwrap().len();
        assert!(size <= LOAD_MAX_BYTES);
        assert_eq!(std::fs::read_to_string(file_of(dir.path())).unwrap().lines().count(), n);
    }

    #[test]
    fn caps_are_per_project_and_a_busy_project_cannot_evict_a_small_one() {
        let t = Tombstones::in_memory();
        for i in 0..=MAX_PER_PROJECT as u64 {
            t.record_at("p", &format!("f{i}"), 10 + i);
        }
        assert_eq!(t.lock().map.len(), MAX_PER_PROJECT);
        assert!(!t.covers_at("p", "f0", 5_000));
        assert!(t.covers_at("p", "f1", 5_000));
        // A small project's entry (the oldest of all) survives the busy ones filling the global cap.
        let t = Tombstones::in_memory();
        t.record_at("small", "keep.typ", 1);
        let mut i = 0u64;
        while t.lock().map.len() < MAX_ENTRIES {
            t.record_at(&format!("busy{}", i % 10), &format!("f{i}"), 100 + i);
            i += 1;
        }
        for j in 0..5_000u64 {
            t.record_at("busy0", &format!("churn{j}"), 100_000 + j);
        }
        assert!(t.covers_at("small", "keep.typ", 5_000));
        assert!(t.lock().map.len() <= MAX_ENTRIES);
    }
}
