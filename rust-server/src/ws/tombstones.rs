//! D-206: deleted files stay deleted. A tombstone records a path deleted over HTTP, so a tab that
//! was offline at the delete cannot bring the file back with its restore. Best-effort persisted in
//! `DATA_DIR/.ws-deleted.jsonl` (one `{"p":project,"f":path,"t":ms}` line per delete).

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Tombstones expire after 30 days.
pub const TTL_MS: u64 = 30 * 24 * 3600 * 1000;
/// At most this many are kept (the oldest dropped).
pub const MAX_ENTRIES: usize = 10_000;
const FILE_NAME: &str = ".ws-deleted.jsonl";

#[derive(Default)]
struct State {
    map: HashMap<(String, String), u64>,
    file: Option<PathBuf>,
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
    fn insert(&mut self, project_id: &str, path: &str, t: u64) {
        self.map.insert((project_id.to_string(), path.to_string()), t);
        if self.map.len() > MAX_ENTRIES {
            if let Some(oldest) = self.map.iter().min_by_key(|(_, t)| **t).map(|(k, _)| k.clone()) {
                self.map.remove(&oldest);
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
        let mut state = State { map: HashMap::new(), file: Some(file.clone()) };
        if let Ok(text) = std::fs::read_to_string(&file) {
            for l in text.lines() {
                let Ok(v) = serde_json::from_str::<serde_json::Value>(l) else { continue };
                let (Some(p), Some(f), Some(t)) = (v["p"].as_str(), v["f"].as_str(), v["t"].as_u64()) else { continue };
                if now.saturating_sub(t) >= TTL_MS {
                    continue;
                }
                let key = (p.to_string(), f.to_string());
                if state.map.get(&key).is_none_or(|old| *old < t) {
                    state.insert(p, f, t);
                }
            }
            let mut entries: Vec<_> = state.map.iter().collect();
            entries.sort_by_key(|(_, t)| **t);
            let body: String = entries.iter().map(|((p, f), t)| line(p, f, **t) + "\n").collect();
            let tmp = data_dir.join(format!("{FILE_NAME}.tmp"));
            if let Err(e) = std::fs::write(&tmp, body).and_then(|()| std::fs::rename(&tmp, &file)) {
                tracing::warn!("tombstones: could not compact {FILE_NAME}: {e}");
            }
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
        s.insert(project_id, path, t);
        if let Some(file) = &s.file {
            let r = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(file)
                .and_then(|mut f| writeln!(f, "{}", line(project_id, path, t)));
            if let Err(e) = r {
                tracing::warn!("tombstones: could not append to {FILE_NAME}: {e}");
            }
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
        self.lock().map.retain(|(p, _), _| p != project_id);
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
            t.record_at("p", &format!("f{i}"), 10 + i);
        }
        assert!(!t.covers_at("p", "f0", 20));
        assert!(t.covers_at("p", "f1", 20));
        assert!(t.covers_at("p", &format!("f{MAX_ENTRIES}"), 20));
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
}
