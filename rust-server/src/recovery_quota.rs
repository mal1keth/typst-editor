//! D-448: recovery files are bounded per owner. Before the final save of a document that the quota refused
//! or that failed to write is kept as a recovery file, `admit` checks the owner's recovery bytes against
//! `RECOVERY_OWNER_MAX_MB` and the free-disk and inode guard. Over the cap, or refused by the guard, the new
//! file is skipped; an existing recovery file is never deleted (D-448.6).

use std::path::Path;

use crate::db::Db;
use crate::error::AppError;
use crate::storage::Storage;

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

const REASON_LARGER: &str = "the file alone is larger than the owner's recovery cap";
const REASON_CAP: &str = "the owner's recovery files would pass the recovery cap (RECOVERY_OWNER_MAX_MB)";
const REASON_DISK: &str = "the free-disk guard refused it";

/// Blocking. Decides whether a recovery file of `bytes` bytes of `project_id` may be written (D-448.1, .6).
/// Over the owner's cap, or refused by the free-disk guard, the new file is skipped; an existing recovery
/// file is never deleted (a newer file holds only its own session's edits, not an older file's).
pub fn admit(
    db: &Db,
    storage: &Storage,
    project_id: &str,
    _file_path: &str,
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
    let owner_bytes: u64 = ids.iter().fold(0, |acc, id| acc.saturating_add(dir_bytes(&root.join(id))));
    if cap > 0 && bytes > cap {
        return Ok(Admit::Skip(REASON_LARGER));
    }
    if cap > 0 && owner_bytes.saturating_add(bytes) > cap {
        return Ok(Admit::Skip(REASON_CAP));
    }
    if quota.disk_guard_refuses(bytes) {
        return Ok(Admit::Skip(REASON_DISK));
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
        assert_eq!(admit(&db, &s, "rp1", "main.typ", 60).unwrap(), Admit::Write);
        assert!(dir.path().join("recovery/rp1/main.typ.10.typ").exists());
    }

    #[test]
    fn over_the_cap_skips_and_keeps_every_file_of_the_same_path() {
        let (dir, db, s) = setup(100);
        let a = put(dir.path(), "rp1", "main.typ.10.typ", 40);
        let b = put(dir.path(), "rp1", "main.typ.20.typ", 40);
        let c = put(dir.path(), "rp1", "main.typ.30.typ", 40);
        let other = put(dir.path(), "rp2", "x.typ.5.typ", 10);
        assert_eq!(admit(&db, &s, "rp1", "main.typ", 50).unwrap(), Admit::Skip(REASON_CAP));
        assert!(a.exists() && b.exists() && c.exists() && other.exists());
    }

    #[test]
    fn over_the_cap_with_only_other_paths_skips_and_deletes_nothing() {
        let (dir, db, s) = setup(100);
        let a = put(dir.path(), "rp1", "other.typ.10.typ", 60);
        let b = put(dir.path(), "rp2", "main.typ.11.typ", 30);
        let v = put(dir.path(), "rp3", "main.typ.12.typ", 500);
        assert_eq!(admit(&db, &s, "rp1", "main.typ", 50).unwrap(), Admit::Skip(REASON_CAP));
        assert!(a.exists() && b.exists() && v.exists());
    }

    #[test]
    fn a_file_larger_than_the_cap_is_skipped_without_deleting_anything() {
        let (dir, db, s) = setup(100);
        let a = put(dir.path(), "rp1", "main.typ.10.typ", 20);
        let b = put(dir.path(), "rp1", "main.typ.20.typ", 20);
        assert_eq!(admit(&db, &s, "rp1", "main.typ", 101).unwrap(), Admit::Skip(REASON_LARGER));
        assert!(a.exists() && b.exists());
    }

    #[test]
    fn cap_zero_never_refuses() {
        let (dir, db, s) = setup(0);
        let a = put(dir.path(), "rp1", "main.typ.10.typ", 5000);
        assert_eq!(admit(&db, &s, "rp1", "main.typ", 5000).unwrap(), Admit::Write);
        assert!(a.exists());
    }

    #[test]
    fn a_missing_project_writes() {
        let (_dir, db, s) = setup(1);
        assert_eq!(admit(&db, &s, "nope", "main.typ", 50).unwrap(), Admit::Write);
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
        assert_eq!(admit(&db, &s, "rp1", "main.typ", 50).unwrap(), Admit::Skip(REASON_DISK));
    }
}
