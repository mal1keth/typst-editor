//! D-206: deleted files stay deleted. A tombstone records a path deleted over HTTP, so a tab that
//! was offline at the delete cannot bring the file back with its restore. Best-effort persisted in
//! `DATA_DIR/.ws-deleted.jsonl` (one `{"p":project,"f":path,"t":ms}` line per delete).

use std::collections::HashMap;
use std::io::{BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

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

#[derive(Default)]
struct State {
    map: HashMap<(String, String), u64>,
    /// Entries per project (kept in step with `map`).
    counts: HashMap<String, usize>,
    file: Option<PathBuf>,
    /// Bytes appended since the file was last written whole.
    appended: u64,
}

#[derive(Default)]
pub struct Tombstones {
    state: Mutex<State>,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

fn line(project_id: &str, path: &str, t: u64) -> String {
    serde_json::json!({ "p": project_id, "f": path, "t": t }).to_string()
}

impl State {
    fn remove_key(&mut self, key: &(String, String)) {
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

    fn insert(&mut self, project_id: &str, path: &str, t: u64) {
        let key = (project_id.to_string(), path.to_string());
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

    /// Write the whole map to the file (temp file in the same directory, fsync, rename); best effort.
    fn rewrite(&mut self) {
        let Some(file) = self.file.clone() else { return };
        let mut entries: Vec<_> = self.map.iter().collect();
        entries.sort_by_key(|(_, t)| **t);
        let tmp = file.with_file_name(format!("{FILE_NAME}.tmp"));
        let write = || -> std::io::Result<()> {
            let mut f = std::io::BufWriter::new(std::fs::File::create(&tmp)?);
            for ((p, path), t) in &entries {
                writeln!(f, "{}", line(p, path, **t))?;
            }
            let f = f.into_inner().map_err(std::io::IntoInnerError::into_error)?;
            f.sync_all()?;
            std::fs::rename(&tmp, &file)
        };
        match write() {
            Ok(()) => self.appended = 0,
            Err(e) => tracing::warn!("tombstones: could not compact {FILE_NAME}: {e}"),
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
                let (Some(p), Some(f), Some(t)) = (v["p"].as_str(), v["f"].as_str(), v["t"].as_u64()) else { continue };
                if now.saturating_sub(t) >= TTL_MS {
                    continue;
                }
                let key = (p.to_string(), f.to_string());
                if state.map.get(&key).is_none_or(|old| *old < t) {
                    state.insert(p, f, t);
                }
            }
            state.rewrite();
        }
        Tombstones { state: Mutex::new(state) }
    }

    /// Replace this index's contents with `other`'s (state.rs fills the Collab's default one).
    pub fn adopt(&self, other: Tombstones) {
        let new = other.state.into_inner().unwrap_or_else(|p| p.into_inner());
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
        let mut s = self.lock();
        let key = (project_id.to_string(), path.to_string());
        if let Some(old) = s.map.get(&key).copied() {
            if t.saturating_sub(old) < REFRESH_MS && t >= old {
                s.map.insert(key, t);
                return;
            }
        }
        s.insert(project_id, path, t);
        let Some(file) = s.file.clone() else { return };
        let text = line(project_id, path, t);
        let r = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&file)
            .and_then(|mut f| writeln!(f, "{text}"));
        match r {
            Ok(()) => {
                s.appended += text.len() as u64 + 1;
                if s.appended > COMPACT_BYTES {
                    s.rewrite();
                }
            }
            Err(e) => tracing::warn!("tombstones: could not append to {FILE_NAME}: {e}"),
        }
    }

    /// Whether `path` or an ancestor folder is recorded and not expired.
    pub fn covers(&self, project_id: &str, path: &str) -> bool {
        self.covers_at(project_id, path, now_ms())
    }

    fn covers_at(&self, project_id: &str, path: &str, now: u64) -> bool {
        let s = self.lock();
        let mut cur = path;
        loop {
            if let Some(t) = s.map.get(&(project_id.to_string(), cur.to_string())) {
                if now.saturating_sub(*t) < TTL_MS {
                    return true;
                }
            }
            match cur.rfind('/') {
                Some(i) => cur = &cur[..i],
                None => return false,
            }
        }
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
            line("p", "old.typ", now - TTL_MS),
            line("p", "keep.typ", now - 5),
            line("p", "keep.typ", now - 2),
        );
        std::fs::write(dir.path().join(FILE_NAME), body).unwrap();
        let t = Tombstones::load_at(dir.path(), now);
        assert!(t.covers_at("p", "keep.typ", now));
        assert!(!t.covers_at("p", "old.typ", now));
        let text = std::fs::read_to_string(dir.path().join(FILE_NAME)).unwrap();
        assert_eq!(text.lines().count(), 1);
        assert!(text.contains("keep.typ") && text.contains(&(now - 2).to_string()));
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
        let long = "d/".repeat(512 * 1024);
        let mut size_before_rewrite = 0;
        for i in 0..20u64 {
            t.record_at("p", &long, 1_000 + i * REFRESH_MS);
            let size = std::fs::metadata(file_of(dir.path())).unwrap().len();
            assert!(size <= COMPACT_BYTES + 2 * long.len() as u64);
            if size < size_before_rewrite {
                // Rewritten: one line for the one key.
                assert!(size < 2 * long.len() as u64 + 100);
                return;
            }
            size_before_rewrite = size;
        }
        panic!("the file was never rewritten");
    }

    #[test]
    fn a_huge_file_loads_only_its_start_and_is_rewritten() {
        let dir = tempfile::tempdir().unwrap();
        let now = 10 * TTL_MS;
        let mut f = std::io::BufWriter::new(std::fs::File::create(file_of(dir.path())).unwrap());
        let long = "x".repeat(1024 * 1024);
        let lines = (LOAD_MAX_BYTES / (1024 * 1024)) as usize + 8;
        for i in 0..lines {
            writeln!(f, "{}", line("p", &format!("{i}/{long}"), now - 10)).unwrap();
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
