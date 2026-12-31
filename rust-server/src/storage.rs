//! Project files on disk under `<DATA_DIR>/projects/<id>/` (lib/storage.ts:81-199).
//! All synchronous; callers move tree walks and large I/O to `spawn_blocking`.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use crate::db::models::FileEntry;
use crate::error::AppError;
use crate::quota::{if_present, Quota};
use crate::security::paths::resolve_project_path;

/// `DATA_DIR/recovery/<id>/`: the shutdown's recovery files (D-076 amended, D-085).
pub const RECOVERY_DIR: &str = "recovery";

/// `DATA_DIR/pdf/<id>`: the copy a project's public PDF link shows (D-501). Outside the project's
/// directory, so it is in no file list, archive, push or history.
const PDF_DIR: &str = "pdf";

/// `DATA_DIR/.write-tmp/`: temp files of in-flight atomic writes (D-108.4). Not a project.
pub const WRITE_TMP_DIR: &str = ".write-tmp";

#[cfg(test)]
thread_local! {
    /// Test seam: fail after the temp file is written and before the rename.
    static FAIL_BEFORE_RENAME: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Removes everything inside `<data_dir>/.write-tmp/` (start-up, D-108.4). Best effort.
pub fn clear_write_tmp(data_dir: &Path) {
    let dir = data_dir.join(WRITE_TMP_DIR);
    let Ok(entries) = fs::read_dir(&dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let _ = if entry.file_type().is_ok_and(|t| t.is_dir()) { fs::remove_dir_all(&path) } else { fs::remove_file(&path) };
    }
}

/// Runs blocking work off the async threads.
pub async fn blocking<R: Send + 'static>(
    f: impl FnOnce() -> Result<R, AppError> + Send + 'static,
) -> Result<R, AppError> {
    tokio::task::spawn_blocking(f).await.map_err(AppError::internal)?
}

#[derive(Clone)]
pub struct Storage {
    data_dir: PathBuf,
    projects_dir: PathBuf,
    /// D-440: the account quota and free-disk guard every writer checks (off unless set with with_quota).
    quota: Quota,
}

impl Storage {
    pub fn new(data_dir: &Path) -> Storage {
        let projects_dir = data_dir.join("projects");
        let _ = fs::create_dir_all(&projects_dir);
        Storage { data_dir: data_dir.to_path_buf(), projects_dir, quota: Quota::disabled() }
    }

    /// This storage with `quota` (D-440); AppState::new sets it from the config.
    pub fn with_quota(mut self, quota: Quota) -> Storage {
        self.quota = quota;
        self
    }

    pub fn quota(&self) -> &Quota {
        &self.quota
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn projects_dir(&self) -> &Path {
        &self.projects_dir
    }

    pub fn project_dir(&self, id: &str) -> Result<PathBuf, AppError> {
        resolve_project_path(&self.projects_dir, id, None)
    }

    pub fn file_path(&self, id: &str, path: &str) -> Result<PathBuf, AppError> {
        resolve_project_path(&self.projects_dir, id, Some(path))
    }

    /// Runs `f` off the async threads with this storage, a project's id and a path in it.
    pub async fn with_path<R: Send + 'static>(
        &self,
        id: &str,
        path: &str,
        f: impl FnOnce(&Storage, &str, &str) -> Result<R, AppError> + Send + 'static,
    ) -> Result<R, AppError> {
        let (storage, id, path) = (self.clone(), id.to_owned(), path.to_owned());
        blocking(move || f(&storage, &id, &path)).await
    }

    /// How many folders above `path` do not exist yet.
    pub fn missing_parents(&self, id: &str, path: &str) -> Result<u64, AppError> {
        let root = self.project_dir(id)?;
        let full = self.file_path(id, path)?;
        Ok(full.ancestors().skip(1).take_while(|dir| *dir != root && !dir.exists()).count() as u64)
    }

    pub fn ensure_project_dir(&self, id: &str) -> Result<(), AppError> {
        fs::create_dir_all(self.project_dir(id)?)?;
        Ok(())
    }

    pub fn write_file(&self, id: &str, path: &str, content: &[u8]) -> Result<(), AppError> {
        let full = self.file_path(id, path)?;
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent)?;
        }
        self.write_atomic(&full, content)?;
        Ok(())
    }

    /// D-108.4: temp file in `<data_dir>/.write-tmp/` (same filesystem), old mode copied, fsync, rename,
    /// fsync the directory. The temp file is removed on any error.
    pub(crate) fn write_atomic(&self, full: &Path, content: &[u8]) -> std::io::Result<()> {
        use std::io::Write;
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let tmp_dir = self.data_dir.join(WRITE_TMP_DIR);
        fs::create_dir_all(&tmp_dir)?;
        let tmp = tmp_dir.join(format!("{}-{}.tmp", std::process::id(), COUNTER.fetch_add(1, Ordering::Relaxed)));
        let result = (|| {
            let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
            if let Ok(meta) = fs::metadata(full) {
                let _ = file.set_permissions(meta.permissions());
            }
            file.write_all(content)?;
            file.sync_all()?;
            drop(file);
            #[cfg(test)]
            if FAIL_BEFORE_RENAME.with(|f| f.get()) {
                return Err(std::io::Error::other("injected failure before rename"));
            }
            fs::rename(&tmp, full)
        })();
        if let Err(e) = result {
            let _ = fs::remove_file(&tmp);
            return Err(e);
        }
        #[cfg(unix)]
        if let Some(parent) = full.parent() {
            fs::File::open(parent)?.sync_all()?;
        }
        Ok(())
    }

    /// Lossy UTF-8, like readFileSync(..., "utf-8"). None when nothing exists there.
    pub fn read_text(&self, id: &str, path: &str) -> Result<Option<String>, AppError> {
        Ok(self.read_bytes(id, path)?.map(|b| String::from_utf8_lossy(&b).into_owned()))
    }

    pub fn read_bytes(&self, id: &str, path: &str) -> Result<Option<Vec<u8>>, AppError> {
        let full = self.file_path(id, path)?;
        if !full.exists() {
            return Ok(None);
        }
        Ok(Some(fs::read(full)?))
    }

    /// Size of the regular file at `path`; None when absent or not a regular file.
    pub fn file_size(&self, id: &str, path: &str) -> Result<Option<u64>, AppError> {
        let full = self.file_path(id, path)?;
        match fs::metadata(full) {
            Ok(m) => Ok(m.is_file().then_some(m.len())),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// Names the contents of the file at `path`: another file there, or a write to it, gives another version.
    pub fn file_version(&self, id: &str, path: &str) -> Result<Option<String>, AppError> {
        use std::os::unix::fs::MetadataExt;
        match fs::metadata(self.file_path(id, path)?) {
            Ok(m) => Ok(Some(format!("{:x}-{:x}-{:x}{:08x}", m.ino(), m.len(), m.mtime(), m.mtime_nsec()))),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// Deletes a file or a directory (recursively). false when nothing exists there.
    pub fn delete(&self, id: &str, path: &str) -> Result<bool, AppError> {
        let full = self.file_path(id, path)?;
        if !full.exists() {
            return Ok(false);
        }
        if fs::metadata(&full)?.is_dir() {
            fs::remove_dir_all(&full)?;
        } else {
            fs::remove_file(&full)?;
        }
        Ok(true)
    }

    pub fn create_dir(&self, id: &str, path: &str) -> Result<(), AppError> {
        fs::create_dir_all(self.file_path(id, path)?)?;
        Ok(())
    }

    pub fn delete_project_dir(&self, id: &str) -> Result<(), AppError> {
        let dir = self.project_dir(id)?;
        if dir.exists() {
            fs::remove_dir_all(dir)?;
        }
        Ok(())
    }

    /// Deletes `DATA_DIR/recovery/<id>/` with the project's recovery files (D-085.4); nothing
    /// there is fine.
    pub fn delete_recovery_dir(&self, id: &str) -> Result<(), AppError> {
        let dir = resolve_project_path(&self.data_dir.join(RECOVERY_DIR), id, None)?;
        if dir.exists() {
            fs::remove_dir_all(dir)?;
        }
        Ok(())
    }

    fn pdf_path(&self, id: &str) -> Result<PathBuf, AppError> {
        resolve_project_path(&self.data_dir.join(PDF_DIR), id, None)
    }

    pub fn write_pdf(&self, id: &str, content: &[u8]) -> Result<(), AppError> {
        fs::create_dir_all(self.data_dir.join(PDF_DIR))?;
        Ok(self.write_atomic(&self.pdf_path(id)?, content)?)
    }

    /// The stored PDF and its size; None when there is none.
    pub fn open_pdf(&self, id: &str) -> Result<Option<(fs::File, u64)>, AppError> {
        let Some(file) = if_present(fs::File::open(self.pdf_path(id)?))? else { return Ok(None) };
        let len = file.metadata()?.len();
        Ok(Some((file, len)))
    }

    pub fn pdf_size(&self, id: &str) -> Result<Option<u64>, AppError> {
        Ok(if_present(fs::metadata(self.pdf_path(id)?))?.map(|m| m.len()))
    }

    pub fn delete_pdf(&self, id: &str) -> Result<(), AppError> {
        if_present(fs::remove_file(self.pdf_path(id)?))?;
        Ok(())
    }

    /// Byte-for-byte copy; the source must exist and the target must not.
    pub fn copy_project_dir(&self, from: &str, to: &str) -> Result<(), AppError> {
        let src = self.project_dir(from)?;
        let dst = self.project_dir(to)?;
        if !src.exists() {
            return Err(AppError::internal(format!("Project directory {from} does not exist")));
        }
        if dst.exists() {
            return Err(AppError::internal(format!("Project directory {to} already exists")));
        }
        if let Err(e) = copy_tree(&src, &dst) {
            let _ = fs::remove_dir_all(&dst);
            return Err(e.into());
        }
        Ok(())
    }

    /// Every file and directory, recursively, following symlinks. Empty when no directory.
    pub fn list_files(&self, id: &str) -> Result<Vec<FileEntry>, AppError> {
        let dir = self.project_dir(id)?;
        if !dir.exists() {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();
        walk(&dir, "", &mut out)?;
        Ok(out)
    }

    pub fn project_dir_size(&self, id: &str) -> Result<u64, AppError> {
        Ok(self.list_files(id)?.iter().map(|e| e.size_bytes).sum())
    }

    /// Best-effort removal for deleted projects; never fails.
    pub fn remove_project_dirs(&self, ids: &[String]) {
        for id in ids {
            if let Err(e) = self.delete_project_dir(id) {
                tracing::warn!("Could not remove the directory of deleted project {id}: {e}");
            }
            if let Err(e) = self.delete_recovery_dir(id) {
                tracing::warn!("Could not remove the recovery files of deleted project {id}: {e}");
            }
            if let Err(e) = self.delete_pdf(id) {
                tracing::warn!("Could not remove the PDF of deleted project {id}: {e}");
            }
        }
    }
}

fn walk(current: &Path, prefix: &str, out: &mut Vec<FileEntry>) -> Result<(), AppError> {
    let mut names: Vec<String> = Vec::new();
    for item in fs::read_dir(current)? {
        names.push(item?.file_name().to_string_lossy().into_owned());
    }
    names.sort();
    for name in names {
        let full = current.join(&name);
        let rel = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
        let meta = fs::metadata(&full)?;
        let is_dir = meta.is_dir();
        out.push(FileEntry {
            path: rel.clone(),
            is_directory: is_dir,
            size_bytes: if is_dir { 0 } else { meta.len() },
        });
        if is_dir {
            walk(&full, &rel, out)?;
        }
    }
    Ok(())
}

/// Symlinks are copied as links (same target text), never followed.
fn copy_tree(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for item in fs::read_dir(src)? {
        let item = item?;
        let from = item.path();
        let to = dst.join(item.file_name());
        let ft = fs::symlink_metadata(&from)?.file_type();
        if ft.is_symlink() {
            std::os::unix::fs::symlink(fs::read_link(&from)?, &to)?;
        } else if ft.is_dir() {
            copy_tree(&from, &to)?;
        } else {
            fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (Storage, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        (Storage::new(dir.path()), dir)
    }

    fn tmp_entries(d: &tempfile::TempDir) -> Vec<String> {
        match fs::read_dir(d.path().join(WRITE_TMP_DIR)) {
            Ok(rd) => rd.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect(),
            Err(_) => Vec::new(),
        }
    }

    #[cfg(unix)]
    #[test]
    fn write_replaces_the_file_atomically() {
        use std::os::unix::fs::MetadataExt;
        let (s, d) = store();
        s.write_file("p", "a.typ", b"old").unwrap();
        let path = s.project_dir("p").unwrap().join("a.typ");
        let before = fs::metadata(&path).unwrap().ino();
        s.write_file("p", "a.typ", b"new").unwrap();
        assert_ne!(fs::metadata(&path).unwrap().ino(), before, "a write must rename a new file into place");
        assert_eq!(fs::read(&path).unwrap(), b"new");
        assert!(tmp_entries(&d).is_empty());
    }

    #[test]
    fn failure_between_temp_write_and_rename_keeps_old_content() {
        let (s, d) = store();
        s.write_file("p", "a.typ", b"old").unwrap();
        FAIL_BEFORE_RENAME.with(|f| f.set(true));
        let r = s.write_file("p", "a.typ", b"new");
        FAIL_BEFORE_RENAME.with(|f| f.set(false));
        assert!(r.is_err());
        assert_eq!(s.read_text("p", "a.typ").unwrap().as_deref(), Some("old"));
        assert!(tmp_entries(&d).is_empty(), "{:?}", tmp_entries(&d));
    }

    #[cfg(unix)]
    #[test]
    fn write_keeps_the_old_mode() {
        use std::os::unix::fs::PermissionsExt;
        let (s, _d) = store();
        s.write_file("p", "a.typ", b"old").unwrap();
        let path = s.project_dir("p").unwrap().join("a.typ");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        s.write_file("p", "a.typ", b"new").unwrap();
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o7777, 0o640);
    }

    #[test]
    fn startup_clears_write_tmp() {
        let d = tempfile::tempdir().unwrap();
        let tmp = d.path().join(WRITE_TMP_DIR);
        fs::create_dir_all(tmp.join("sub")).unwrap();
        fs::write(tmp.join("1.tmp"), b"x").unwrap();
        fs::write(tmp.join("sub/2.tmp"), b"x").unwrap();
        clear_write_tmp(d.path());
        assert!(tmp.is_dir());
        assert_eq!(fs::read_dir(&tmp).unwrap().count(), 0);
        clear_write_tmp(&d.path().join("missing")); // nothing to clear: no panic
    }

    #[test]
    fn rejects_bad_project_ids() {
        let (s, _d) = store();
        let long = "x".repeat(200);
        for id in ["../x", "a/b", "", "..", "abc%2F", ".", "a\\b", "a b", "a\0b", long.as_str()] {
            assert!(s.project_dir(id).is_err(), "{id:?}");
            assert!(s.write_file(id, "f.typ", b"x").is_err(), "{id:?}");
            assert!(s.read_text(id, "f.typ").is_err(), "{id:?}");
        }
    }

    #[test]
    fn rejects_traversal_project_ids() {
        let (s, d) = store();
        assert!(s.read_text("..", "x").is_err());
        assert!(s.ensure_project_dir("../escaped").is_err());
        assert!(s.list_files("..").is_err());
        assert!(!d.path().parent().unwrap().join("escaped").exists());
    }

    #[test]
    fn file_roundtrip_and_delete() {
        let (s, _d) = store();
        s.write_file("p", "a/b.typ", "héllo".as_bytes()).unwrap();
        assert_eq!(s.read_text("p", "a/b.typ").unwrap().as_deref(), Some("héllo"));
        assert_eq!(s.read_text("p", "nope").unwrap(), None);
        assert_eq!(s.file_size("p", "a/b.typ").unwrap(), Some(6));
        assert_eq!(s.file_size("p", "a").unwrap(), None);
        assert_eq!(s.file_size("p", "zzz").unwrap(), None);
        s.write_file("p", "bin", &[0xff, 0xfe]).unwrap();
        assert_eq!(s.read_text("p", "bin").unwrap().as_deref(), Some("\u{FFFD}\u{FFFD}"));
        s.write_file("p", "notes..old.typ", b"1").unwrap();
        assert!(s.read_bytes("p", "notes..old.typ").unwrap().is_some());
        assert!(s.delete("p", "a").unwrap());
        assert!(!s.delete("p", "a").unwrap());
        assert!(s.read_text("p", "a/b.typ").unwrap().is_none());
        assert!(s.write_file("p", "../x", b"x").is_err());
    }

    #[test]
    fn list_files_and_size() {
        let (s, _d) = store();
        assert!(s.list_files("p").unwrap().is_empty());
        s.write_file("p", "a/b.typ", b"12345").unwrap();
        s.write_file("p", "c.typ", b"123").unwrap();
        s.create_dir("p", "empty").unwrap();
        let files = s.list_files("p").unwrap();
        let paths: Vec<_> = files.iter().map(|f| (f.path.as_str(), f.is_directory, f.size_bytes)).collect();
        assert_eq!(
            paths,
            vec![("a", true, 0), ("a/b.typ", false, 5), ("c.typ", false, 3), ("empty", true, 0)]
        );
        assert_eq!(s.project_dir_size("p").unwrap(), 8);
        assert_eq!(s.project_dir_size("missing").unwrap(), 0);
    }

    #[test]
    fn copy_project_dir_byte_exact() {
        let (s, _d) = store();
        s.write_file("src", "a/b.bin", &[0, 1, 2, 255]).unwrap();
        s.write_file("src", "t.typ", b"hi").unwrap();
        s.create_dir("src", "empty/deeper").unwrap();
        s.copy_project_dir("src", "dst").unwrap();
        assert_eq!(s.read_bytes("dst", "a/b.bin").unwrap().unwrap(), vec![0, 1, 2, 255]);
        assert_eq!(s.read_text("dst", "t.typ").unwrap().as_deref(), Some("hi"));
        assert!(s.project_dir("dst").unwrap().join("empty/deeper").is_dir());
    }

    #[test]
    fn copy_project_dir_refuses_existing_target() {
        let (s, _d) = store();
        s.write_file("src", "a.typ", b"new").unwrap();
        s.write_file("dst", "keep.typ", b"old").unwrap();
        assert!(s.copy_project_dir("src", "dst").is_err());
        assert_eq!(s.read_text("dst", "keep.typ").unwrap().as_deref(), Some("old"));
        assert!(s.read_text("dst", "a.typ").unwrap().is_none());
    }

    #[test]
    fn copy_project_dir_refuses_missing_source_and_bad_ids() {
        let (s, _d) = store();
        assert!(s.copy_project_dir("missing", "dst").is_err());
        assert!(!s.project_dir("dst").unwrap().exists());
        s.ensure_project_dir("src").unwrap();
        assert!(s.copy_project_dir("../src", "dst").is_err());
        assert!(s.copy_project_dir("src", "../dst").is_err());
    }

    #[test]
    fn remove_project_dirs_never_fails() {
        let (s, _d) = store();
        s.write_file("p", "a", b"1").unwrap();
        s.remove_project_dirs(&["p".to_string(), "../bad".to_string(), "missing".to_string()]);
        assert!(!s.project_dir("p").unwrap().exists());
    }

    #[cfg(unix)]
    #[test]
    fn list_files_follows_symlinks() {
        let (s, d) = store();
        s.write_file("p", "real/x.typ", b"abc").unwrap();
        std::os::unix::fs::symlink(d.path().join("projects/p/real"), d.path().join("projects/p/link")).unwrap();
        let paths: Vec<_> = s.list_files("p").unwrap().into_iter().map(|f| f.path).collect();
        assert!(paths.contains(&"link/x.typ".to_string()));
    }

    #[test]
    fn copy_project_dir_copies_symlinks_as_links() {
        let (s, d) = store();
        let outside = d.path().join("outside.txt");
        fs::write(&outside, b"secret").unwrap();
        s.write_file("src", "a.typ", b"x").unwrap();
        let sd = s.project_dir("src").unwrap();
        std::os::unix::fs::symlink(".", sd.join("loop")).unwrap();
        std::os::unix::fs::symlink(&outside, sd.join("out")).unwrap();
        s.copy_project_dir("src", "dst").unwrap();
        let dd = s.project_dir("dst").unwrap();
        assert!(fs::symlink_metadata(dd.join("loop")).unwrap().file_type().is_symlink());
        assert_eq!(fs::read_link(dd.join("loop")).unwrap(), Path::new("."));
        assert!(fs::symlink_metadata(dd.join("out")).unwrap().file_type().is_symlink());
        assert_eq!(fs::read_link(dd.join("out")).unwrap(), outside);
        assert_eq!(fs::read(dd.join("a.typ")).unwrap(), b"x");
    }

    #[test]
    fn copy_project_dir_failure_removes_partial_target() {
        use std::os::unix::fs::PermissionsExt;
        let (s, _d) = store();
        s.write_file("src", "a.typ", b"x").unwrap();
        s.write_file("src", "locked.typ", b"y").unwrap();
        let locked = s.project_dir("src").unwrap().join("locked.typ");
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let unreadable = fs::File::open(&locked).is_err();
        let res = s.copy_project_dir("src", "dst");
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o644)).unwrap();
        if unreadable {
            assert!(res.is_err());
            assert!(!s.project_dir("dst").unwrap().exists());
        }
    }
}
