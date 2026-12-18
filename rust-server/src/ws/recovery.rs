//! D-202: the in-memory index of the recovery files the startup scan found
//! (`DATA_DIR/recovery/<projectId>/`, D-085), kept per (project, canonical path), newest first.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

/// At most this many timestamps are listed in a sync.
pub const MAX_LISTED: usize = 8;
/// A recovery file over this many bytes is not sent (`tooLarge`).
pub const MAX_SEND_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoveryEntry {
    pub project_id: String,
    pub path: String,
    pub at_ms: u64,
    pub file: PathBuf,
    pub sidecar: Option<PathBuf>,
}

#[derive(Default)]
pub struct RecoveryIndex {
    map: Mutex<HashMap<(String, String), Vec<RecoveryEntry>>>,
}

impl RecoveryIndex {
    pub fn new(entries: Vec<RecoveryEntry>) -> Self {
        RecoveryIndex { map: Mutex::new(Self::group(entries)) }
    }

    /// Replace the whole index (the startup scan's result reaches an index already shared).
    pub fn load(&self, entries: Vec<RecoveryEntry>) {
        *self.lock() = Self::group(entries);
    }

    fn group(entries: Vec<RecoveryEntry>) -> HashMap<(String, String), Vec<RecoveryEntry>> {
        let mut map: HashMap<(String, String), Vec<RecoveryEntry>> = HashMap::new();
        for e in entries {
            map.entry((e.project_id.clone(), e.path.clone())).or_default().push(e);
        }
        for v in map.values_mut() {
            v.sort_by_key(|a| std::cmp::Reverse(a.at_ms));
        }
        map
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<(String, String), Vec<RecoveryEntry>>> {
        self.map.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Newest first, at most `MAX_LISTED`.
    pub fn list(&self, project_id: &str, path: &str) -> Vec<u64> {
        let map = self.lock();
        map.get(&(project_id.to_owned(), path.to_owned()))
            .map(|v| v.iter().take(MAX_LISTED).map(|e| e.at_ms).collect())
            .unwrap_or_default()
    }

    pub fn get(&self, project_id: &str, path: &str, at_ms: u64) -> Option<RecoveryEntry> {
        let map = self.lock();
        map.get(&(project_id.to_owned(), path.to_owned()))?.iter().find(|e| e.at_ms == at_ms).cloned()
    }

    pub fn remove(&self, project_id: &str, path: &str, at_ms: u64) -> Option<RecoveryEntry> {
        let mut map = self.lock();
        let key = (project_id.to_owned(), path.to_owned());
        let v = map.get_mut(&key)?;
        let i = v.iter().position(|e| e.at_ms == at_ms)?;
        let e = v.remove(i);
        if v.is_empty() {
            map.remove(&key);
        }
        Some(e)
    }

    pub fn remove_project(&self, project_id: &str) {
        self.lock().retain(|(p, _), _| p != project_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn e(p: &str, path: &str, at: u64) -> RecoveryEntry {
        RecoveryEntry {
            project_id: p.into(),
            path: path.into(),
            at_ms: at,
            file: PathBuf::from(format!("{at}.typ")),
            sidecar: None,
        }
    }

    #[test]
    fn lists_newest_first() {
        let idx = RecoveryIndex::new(vec![e("p", "a.typ", 5), e("p", "a.typ", 9), e("p", "a.typ", 7), e("p", "b.typ", 1)]);
        assert_eq!(idx.list("p", "a.typ"), vec![9, 7, 5]);
        assert_eq!(idx.list("p", "b.typ"), vec![1]);
        assert!(idx.list("p", "c.typ").is_empty());
        assert!(idx.list("q", "a.typ").is_empty());
    }

    #[test]
    fn lists_at_most_eight() {
        let idx = RecoveryIndex::new((1..=12).map(|i| e("p", "a.typ", i)).collect());
        assert_eq!(idx.list("p", "a.typ"), vec![12, 11, 10, 9, 8, 7, 6, 5]);
        // Entries past the cap are still retrievable.
        assert!(idx.get("p", "a.typ", 1).is_some());
    }

    #[test]
    fn get_and_remove() {
        let idx = RecoveryIndex::new(vec![e("p", "a.typ", 5), e("p", "a.typ", 9)]);
        assert_eq!(idx.get("p", "a.typ", 5), Some(e("p", "a.typ", 5)));
        assert_eq!(idx.get("p", "a.typ", 6), None);
        assert_eq!(idx.remove("p", "a.typ", 9), Some(e("p", "a.typ", 9)));
        assert_eq!(idx.remove("p", "a.typ", 9), None);
        assert_eq!(idx.list("p", "a.typ"), vec![5]);
        assert!(idx.remove("p", "a.typ", 5).is_some());
        assert!(idx.list("p", "a.typ").is_empty());
    }

    #[test]
    fn remove_project_drops_only_that_project() {
        let idx = RecoveryIndex::new(vec![e("p", "a.typ", 5), e("p", "b.typ", 6), e("q", "a.typ", 7)]);
        idx.remove_project("p");
        assert!(idx.list("p", "a.typ").is_empty());
        assert!(idx.list("p", "b.typ").is_empty());
        assert_eq!(idx.list("q", "a.typ"), vec![7]);
    }
}
