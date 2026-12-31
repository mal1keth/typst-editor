//! GitHub downloads land in a staging folder under DATA_DIR/.write-tmp (cleared at start-up, D-108.4)
//! and move into the project only once complete (D-410, D-411).

use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use axum::http::StatusCode;
use base64::alphabet;
use base64::engine::{general_purpose::GeneralPurpose, DecodePaddingMode, GeneralPurposeConfig};
use base64::Engine;
use futures_util::stream::StreamExt;

use super::{Blob, GithubClient, GithubError};
use crate::error::AppError;
use crate::security::paths::{assert_safe_relative_path, resolve_project_path};
use crate::storage::Storage;

/// One download's folder, `<data_dir>/.write-tmp/gh-<id>/`; removed when dropped.
pub struct Staging {
    root: PathBuf,
}

impl Staging {
    pub fn new(storage: &Storage) -> Result<Staging, AppError> {
        let root = storage.data_dir().join(crate::storage::WRITE_TMP_DIR).join(format!("gh-{}", nanoid::nanoid!()));
        std::fs::create_dir_all(&root)?;
        Ok(Staging { root })
    }

    pub fn file_path(&self, rel: &str) -> Result<PathBuf, AppError> {
        assert_safe_relative_path(rel)?;
        let parts = Path::new(rel).components();
        if parts.clone().any(|c| !matches!(c, Component::Normal(_))) {
            return Err(AppError::invalid_path());
        }
        Ok(self.root.join(parts.as_path()))
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

pub fn decode_blob_content(content: &str) -> Result<Vec<u8>, AppError> {
    let cleaned: String = content.chars().filter(|c| !c.is_whitespace()).collect();
    let engine = GeneralPurpose::new(
        &alphabet::STANDARD,
        GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent),
    );
    engine.decode(cleaned.as_bytes()).map_err(AppError::internal)
}

/// A file that GitHub didn't send: the user is told, with GitHub's own words when it sent some.
fn not_sent(e: GithubError) -> AppError {
    if e.refused().is_some() {
        return e.into();
    }
    tracing::warn!("GitHub didn't send a file: {e}");
    let why = e.data_message.map_or(".".to_string(), |m| format!(": {}.", m.trim_end_matches('.')));
    AppError::json(StatusCode::INTERNAL_SERVER_ERROR, format!("GitHub didn't send all files{why} Try again later."))
}

/// Downloads `blobs`, five at a time, into `staging`; path -> byte length.
///
/// Drains every future instead of short-circuiting on the first error: dropping an in-flight
/// future does not cancel its `spawn_blocking` write, which would then create files inside the
/// staging folder after `Staging::drop` removed it. After the first failure the remaining blobs
/// return at once without a request; the ones already running finish before this returns.
pub async fn download(
    gh: &GithubClient,
    owner: &str,
    repo: &str,
    blobs: &[Blob],
    staging: &Staging,
) -> Result<HashMap<String, u64>, AppError> {
    let failed = Arc::new(AtomicBool::new(false));
    let results: Vec<Result<Option<(String, u64)>, AppError>> = futures_util::stream::iter(blobs.iter().cloned())
        .map(|(path, sha)| {
            let failed = failed.clone();
            async move {
                if failed.load(Ordering::SeqCst) {
                    return Ok(None);
                }
                let one = async {
                    let blob = gh.get_blob(owner, repo, &sha).await.map_err(not_sent)?;
                    let bytes = decode_blob_content(blob.get("content").and_then(|c| c.as_str()).unwrap_or(""))?;
                    let dest = staging.file_path(&path)?;
                    let len = bytes.len() as u64;
                    tokio::task::spawn_blocking(move || -> Result<(), AppError> {
                        if let Some(parent) = dest.parent() {
                            std::fs::create_dir_all(parent)?;
                        }
                        let mut f = std::fs::File::create(&dest)?;
                        f.write_all(&bytes)?;
                        f.sync_all()?;
                        Ok(())
                    })
                    .await
                    .map_err(AppError::internal)??;
                    Ok::<_, AppError>(len)
                };
                match one.await {
                    Ok(len) => Ok(Some((path, len))),
                    Err(e) => {
                        failed.store(true, Ordering::SeqCst);
                        Err(e)
                    }
                }
            }
        })
        .buffer_unordered(5)
        .collect::<Vec<_>>()
        .await;
    let mut out = HashMap::new();
    for r in results {
        if let Some((path, len)) = r? {
            out.insert(path, len);
        }
    }
    Ok(out)
}

/// Moves a complete download over the project: deletes what the remote lacks, renames staged
/// files into place (those in `unchanged` stay), creates the remote's folders.
pub fn apply_full(
    storage: &Storage,
    project_id: &str,
    staging: &Staging,
    files: &[String],
    dirs: &[String],
    unchanged: &HashSet<String>,
) -> Result<(), AppError> {
    storage.ensure_project_dir(project_id)?;
    let local = storage.list_files(project_id)?;
    let keep_files: HashSet<&str> = files.iter().map(String::as_str).collect();
    let keep_dirs: HashSet<&str> = dirs.iter().map(String::as_str).collect();
    for entry in local.iter().filter(|e| !e.is_directory) {
        if !keep_files.contains(entry.path.as_str()) {
            storage.delete(project_id, &entry.path)?;
        }
    }
    for entry in local.iter().filter(|e| e.is_directory) {
        if !keep_dirs.contains(entry.path.as_str()) {
            storage.delete(project_id, &entry.path)?;
        }
    }
    for path in files.iter().filter(|p| !unchanged.contains(*p)) {
        let dest = resolve_project_path(storage.projects_dir(), project_id, Some(path))?;
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::rename(staging.file_path(path)?, dest)?;
    }
    for dir in dirs {
        storage.create_dir(project_id, dir)?;
    }
    Ok(())
}

/// Every folder above `path`, shortest first: `a/b/c` gives `a`, `a/b`.
pub(super) fn parent_paths(path: &str) -> impl DoubleEndedIterator<Item = &str> {
    path.match_indices('/').map(|(i, _)| &path[..i])
}

fn dir_is_empty(dir: &Path) -> bool {
    std::fs::read_dir(dir).map(|mut d| d.next().is_none()).unwrap_or(false)
}

fn dir_has_files(dir: &Path) -> bool {
    match std::fs::read_dir(dir) {
        Ok(rd) => rd.flatten().any(|e| match e.file_type() {
            Ok(t) if t.is_dir() => dir_has_files(&e.path()),
            _ => true,
        }),
        Err(_) => true,
    }
}

/// Merge apply: deletes, then writes; returns the writes skipped because a local file or
/// folder blocks the path.
pub fn apply_files(
    storage: &Storage,
    project_id: &str,
    staging: &Staging,
    writes: &[String],
    deletes: &[String],
) -> Result<Vec<String>, AppError> {
    for path in deletes {
        storage.delete(project_id, path)?;
    }
    // D-415.4: folders a delete leaves empty go too, deepest first, never the project root.
    let root = storage.project_dir(project_id)?;
    for path in deletes {
        for parent in parent_paths(path).rev() {
            let dir = resolve_project_path(storage.projects_dir(), project_id, Some(parent))?;
            if dir == root || !dir.exists() {
                continue;
            }
            if !dir.is_dir() || !dir_is_empty(&dir) {
                break;
            }
            std::fs::remove_dir(&dir)?;
        }
    }
    let mut skipped = Vec::new();
    for path in writes {
        let dest = resolve_project_path(storage.projects_dir(), project_id, Some(path))?;
        let mut blocked = false;
        if dest.is_dir() {
            // An empty folder (no files anywhere inside) is replaced; one holding files blocks.
            if dir_has_files(&dest) {
                blocked = true;
            } else {
                std::fs::remove_dir_all(&dest)?;
            }
        }
        for parent in parent_paths(path) {
            let p = resolve_project_path(storage.projects_dir(), project_id, Some(parent))?;
            if p.exists() && !p.is_dir() {
                blocked = true;
                break;
            }
        }
        if blocked {
            skipped.push(path.clone());
            continue;
        }
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::rename(staging.file_path(path)?, dest)?;
    }
    Ok(skipped)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use crate::github::fake::FakeGithub;
    use crate::github::sync::git_blob_sha;
    use crate::state::AppState;

    #[tokio::test]
    async fn failed_download_leaves_no_write_behind() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = Config::from_lookup(|k| match k {
            "DATA_DIR" => Some(tmp.path().to_string_lossy().into_owned()),
            _ => None,
        })
        .unwrap();
        let st = AppState::new(cfg).unwrap();
        let fake = FakeGithub::start().await;
        let gh = GithubClient::new(st.http.clone(), &fake.url, "tok");
        fake.commit("main", &[("a.typ", b"AAA"), ("sub/b.typ", b"BBB")]);
        let sha_a = git_blob_sha(b"AAA");
        let sha_b = git_blob_sha(b"BBB");
        fake.fail("GET", &format!("/git/blobs/{sha_a}"), 404, "Blob gone");
        fake.delay("GET", &format!("/git/blobs/{sha_b}"), 300);
        let blobs = vec![("a.typ".to_string(), sha_a), ("sub/b.typ".to_string(), sha_b)];
        let staging = Staging::new(&st.storage).unwrap();
        assert!(download(&gh, "o", "r", &blobs, &staging).await.is_err());
        let b_path = staging.file_path("sub/b.typ").unwrap();
        assert!(b_path.exists(), "the slow blob is written before download returns");
        drop(staging);
        let tmp_dir = tmp.path().join(crate::storage::WRITE_TMP_DIR);
        let left = || {
            std::fs::read_dir(&tmp_dir)
                .map(|d| d.flatten().filter(|e| e.file_name().to_string_lossy().starts_with("gh-")).count())
                .unwrap_or(0)
        };
        assert_eq!(left(), 0);
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        assert_eq!(left(), 0);
    }
}
