//! D-448: recovery files are bounded per owner. Before the final save of a document that the quota refused
//! or that failed to write is kept as a recovery file, `admit` checks the owner's recovery bytes against
//! `RECOVERY_OWNER_MAX_MB` and the free-disk and inode guard.

use std::path::Path;

use crate::db::Db;
use crate::error::AppError;
use crate::storage::Storage;
use crate::ws::recovery::RecoveryIndex;

/// What `admit` decided for one recovery file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Admit {
    Write,
    /// Not written; the reason is logged by the caller.
    Skip(&'static str),
}

/// Held from the admission through the write of a recovery file: two documents of one owner unloading
/// together would otherwise both be admitted against the same bytes and together pass the cap. Rare path,
/// so one lock for the process.
pub fn write_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    &LOCK
}

/// The stem of `file_path`'s recovery file names (`<stem>.<unix-ms>.typ`), as `write_recovery_file` builds
/// it (ws/doc/save.rs `recovery_stem`: `%` -> `%25`, `/` -> `%2F`; over 150 B: `%h` and 32 hex digits of the SHA-256).
fn stem_of(file_path: &str) -> String {
    let encoded = file_path.replace('%', "%25").replace('/', "%2F");
    if encoded.len() <= 150 {
        return encoded;
    }
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(file_path.as_bytes());
    let hex: String = digest.iter().take(16).map(|b| format!("{b:02x}")).collect();
    format!("%h{hex}")
}

/// The timestamp of a recovery file name (`<stem>.<ms>.typ|.path`), with the stem.
fn name_ms(name: &str) -> Option<(&str, u64)> {
    let stem = name.strip_suffix(".typ").or_else(|| name.strip_suffix(".path"))?;
    let (stem, ms) = stem.rsplit_once('.')?;
    Some((stem, ms.parse().ok()?))
}

/// Blocking. Decides whether a recovery file of `bytes` bytes for `file_path` of `project_id` may be written
/// (D-448.1, .2). Over the owner's cap, the owner's oldest recovery files of the same project and path are
/// deleted first (and dropped from `registry`); other paths' files are never touched.
pub fn admit(
    db: &Db,
    storage: &Storage,
    registry: Option<&RecoveryIndex>,
    project_id: &str,
    file_path: &str,
    bytes: u64,
) -> Result<Admit, AppError> {
    let pid = project_id.to_owned();
    let ids = db.call_blocking(move |conn| {
        let mut stmt = conn.prepare(
            "SELECT id FROM projects WHERE owner_id = (SELECT owner_id FROM projects WHERE id = ?1)",
        )?;
        let ids = stmt.query_map([&pid], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
        Ok(ids)
    })?;
    // A missing project has no owner: nothing to account.
    if !ids.iter().any(|i| i == project_id) {
        return Ok(Admit::Write);
    }
    let quota = storage.quota();
    let cap = quota.recovery_cap_bytes();
    let root = storage.data_dir().join(crate::storage::RECOVERY_DIR);
    let mut owner_bytes: u64 = ids.iter().fold(0, |acc, id| acc.saturating_add(dir_bytes(&root.join(id))));
    if cap > 0 && bytes > cap {
        return Ok(Admit::Skip("larger than the recovery cap"));
    }
    if cap > 0 && owner_bytes.saturating_add(bytes) > cap {
        let dir = root.join(project_id);
        let stem = stem_of(file_path);
        // Every file of this path, grouped by its timestamp (a hashed name has a `.path` sidecar too).
        let mut files: Vec<(u64, std::path::PathBuf, u64)> = Vec::new();
        if let Ok(rd) = std::fs::read_dir(&dir) {
            for e in rd.flatten() {
                let name = e.file_name();
                let Some((s, ms)) = name.to_str().and_then(name_ms) else { continue };
                if s != stem {
                    continue;
                }
                let Ok(md) = std::fs::symlink_metadata(e.path()) else { continue };
                if md.is_file() {
                    files.push((ms, e.path(), md.len()));
                }
            }
        }
        let mut times: Vec<u64> = files.iter().map(|f| f.0).collect();
        times.sort_unstable();
        times.dedup();
        for ms in times {
            if owner_bytes.saturating_add(bytes) <= cap {
                break;
            }
            for (_, path, len) in files.iter().filter(|f| f.0 == ms) {
                match std::fs::remove_file(path) {
                    Ok(()) => owner_bytes = owner_bytes.saturating_sub(*len),
                    Err(e) => tracing::warn!("Recovery: could not delete {} to stay within the recovery cap: {e}", path.display()),
                }
            }
            if let Some(index) = registry {
                index.remove(project_id, file_path, ms);
            }
            tracing::warn!(
                "Recovery: deleted the recovery file of {file_path:?} in project {project_id} dated {ms} (the owner is over the recovery cap; a newer file replaces it)"
            );
        }
        if owner_bytes.saturating_add(bytes) > cap {
            return Ok(Admit::Skip("recovery cap"));
        }
    }
    if quota.disk_guard_refuses(bytes) {
        return Ok(Admit::Skip("low disk"));
    }
    Ok(Admit::Write)
}

/// The summed size of the regular files in `dir` (tolerant: a missing or unreadable entry counts 0).
fn dir_bytes(dir: &Path) -> u64 {
    let Ok(rd) = std::fs::read_dir(dir) else { return 0 };
    rd.flatten()
        .filter_map(|e| std::fs::symlink_metadata(e.path()).ok())
        .filter(|m| m.is_file())
        .fold(0u64, |acc, m| acc.saturating_add(m.len()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::quota::Quota;
    use std::path::PathBuf;

    fn setup(cap: u64) -> (tempfile::TempDir, Db, Storage) {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::open(dir.path()).unwrap();
        let storage = Storage::new(dir.path()).with_quota(Quota::new(0, 0, 0, dir.path()).with_recovery_cap(cap));
        db.call_blocking(|c| {
            c.execute_batch(
                "INSERT INTO users (id, auth_provider_id, display_name) VALUES ('u','u','U'),('v','v','V');
                 INSERT INTO projects (id, name, owner_id) VALUES ('rp1','P','u'),('rp2','P','u'),('rp3','P','v');",
            )?;
            Ok(())
        })
        .unwrap();
        for id in ["rp1", "rp2", "rp3"] {
            storage.write_file(id, "main.typ", b"x").unwrap();
        }
        (dir, db, storage)
    }

    fn put(dir: &Path, project: &str, name: &str, n: usize) -> PathBuf {
        let d = dir.join("recovery").join(project);
        std::fs::create_dir_all(&d).unwrap();
        let p = d.join(name);
        std::fs::write(&p, vec![b'r'; n]).unwrap();
        p
    }

    #[test]
    fn within_the_cap_writes() {
        let (dir, db, s) = setup(100);
        put(dir.path(), "rp1", "main.typ.10.typ", 30);
        assert_eq!(admit(&db, &s, None, "rp1", "main.typ", 60).unwrap(), Admit::Write);
        assert!(dir.path().join("recovery/rp1/main.typ.10.typ").exists());
    }

    #[test]
    fn over_the_cap_deletes_older_files_of_the_same_path_oldest_first() {
        let (dir, db, s) = setup(100);
        let a = put(dir.path(), "rp1", "main.typ.10.typ", 40);
        let b = put(dir.path(), "rp1", "main.typ.20.typ", 40);
        let c = put(dir.path(), "rp1", "main.typ.30.typ", 40);
        let other = put(dir.path(), "rp2", "x.typ.5.typ", 10);
        let idx = RecoveryIndex::new(
            [10u64, 20, 30]
                .iter()
                .map(|&at| crate::ws::recovery::RecoveryEntry {
                    project_id: "rp1".into(),
                    path: "main.typ".into(),
                    at_ms: at,
                    file: dir.path().join(format!("recovery/rp1/main.typ.{at}.typ")),
                    sidecar: None,
                })
                .collect(),
        );
        // 130 bytes held + 50 > 100: delete 10 (-> 90 + 50 > 100), then 20 (-> 50 + 50 = 100): stop.
        assert_eq!(admit(&db, &s, Some(&idx), "rp1", "main.typ", 50).unwrap(), Admit::Write);
        assert!(!a.exists() && !b.exists());
        assert!(c.exists() && other.exists());
        assert_eq!(idx.list("rp1", "main.typ"), vec![30]);
    }

    #[test]
    fn over_the_cap_with_only_other_paths_skips_and_deletes_nothing() {
        let (dir, db, s) = setup(100);
        let a = put(dir.path(), "rp1", "other.typ.10.typ", 60);
        let b = put(dir.path(), "rp2", "main.typ.11.typ", 30);
        let v = put(dir.path(), "rp3", "main.typ.12.typ", 500);
        assert_eq!(admit(&db, &s, None, "rp1", "main.typ", 50).unwrap(), Admit::Skip("recovery cap"));
        assert!(a.exists() && b.exists() && v.exists());
    }

    #[test]
    fn a_file_larger_than_the_cap_is_skipped_without_deleting_anything() {
        let (dir, db, s) = setup(100);
        let a = put(dir.path(), "rp1", "main.typ.10.typ", 20);
        let b = put(dir.path(), "rp1", "main.typ.20.typ", 20);
        let idx = RecoveryIndex::new(
            [10u64, 20]
                .iter()
                .map(|&at| crate::ws::recovery::RecoveryEntry {
                    project_id: "rp1".into(),
                    path: "main.typ".into(),
                    at_ms: at,
                    file: dir.path().join(format!("recovery/rp1/main.typ.{at}.typ")),
                    sidecar: None,
                })
                .collect(),
        );
        assert_eq!(
            admit(&db, &s, Some(&idx), "rp1", "main.typ", 101).unwrap(),
            Admit::Skip("larger than the recovery cap")
        );
        assert!(a.exists() && b.exists());
        assert_eq!(idx.list("rp1", "main.typ"), vec![20, 10]);
    }

    #[test]
    fn cap_zero_never_refuses() {
        let (dir, db, s) = setup(0);
        let a = put(dir.path(), "rp1", "main.typ.10.typ", 5000);
        assert_eq!(admit(&db, &s, None, "rp1", "main.typ", 5000).unwrap(), Admit::Write);
        assert!(a.exists());
    }

    #[test]
    fn a_missing_project_writes() {
        let (_dir, db, s) = setup(1);
        assert_eq!(admit(&db, &s, None, "nope", "main.typ", 50).unwrap(), Admit::Write);
    }

    #[test]
    fn low_disk_skips() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::open(dir.path()).unwrap();
        let s = Storage::new(dir.path()).with_quota(Quota::new(0, u64::MAX / 2, 0, dir.path()));
        db.call_blocking(|c| {
            c.execute_batch(
                "INSERT INTO users (id, auth_provider_id, display_name) VALUES ('u','u','U');
                 INSERT INTO projects (id, name, owner_id) VALUES ('rp1','P','u');",
            )?;
            Ok(())
        })
        .unwrap();
        assert_eq!(admit(&db, &s, None, "rp1", "main.typ", 50).unwrap(), Admit::Skip("low disk"));
    }

    /// The stem and the timestamp parse follow what `write_recovery_file` names, plain and hashed.
    #[test]
    fn names_follow_write_recovery_file() {
        let (dir, _db, _s) = setup(0);
        let long = format!("{}/a%b.typ", "d".repeat(200));
        for path in ["a/b%c.typ", long.as_str()] {
            let p = crate::ws::doc::write_recovery_file(dir.path(), "rp1", path, "t").unwrap();
            let (stem, ms) = name_ms(p.file_name().unwrap().to_str().unwrap()).unwrap();
            assert_eq!(stem, stem_of(path));
            assert!(ms > 0);
        }
    }
}
