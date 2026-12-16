//! Import, incremental pull and push planning (routes/github.ts:57-259, 463-512).

use std::collections::{HashMap, HashSet};

use base64::alphabet;
use base64::engine::{general_purpose::GeneralPurpose, DecodePaddingMode, GeneralPurposeConfig};
use base64::Engine;
use futures_util::stream::{StreamExt, TryStreamExt};
use sha1::{Digest, Sha1};

use super::GithubClient;
use crate::db::models::FileEntry;
use crate::error::AppError;
use crate::history::{DiffType, FileChange};
use crate::state::AppState;
use crate::storage::Storage;

pub const TEXT_EXTS: &[&str] = &[
    ".typ", ".txt", ".md", ".bib", ".csv", ".json", ".yaml", ".yml", ".toml", ".xml", ".html", ".css", ".js", ".ts",
];

/// GitHub rejects blobs over ~100 MB; files above 50 MiB are skipped.
const PUSH_MAX_FILE_BYTES: u64 = 50 * 1024 * 1024;

fn is_text(path: &str) -> bool {
    let lower = path.to_lowercase();
    TEXT_EXTS.iter().any(|e| lower.ends_with(e))
}

pub fn git_blob_sha(bytes: &[u8]) -> String {
    let mut h = Sha1::new();
    h.update(format!("blob {}\0", bytes.len()).as_bytes());
    h.update(bytes);
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

#[derive(Clone)]
struct TreeItem {
    path: String,
    sha: String,
    is_blob: bool,
}

/// Blob entries (with path and sha) and tree entries (with path) of a git tree response.
fn tree_items(tree: &serde_json::Value) -> (Vec<TreeItem>, Vec<String>) {
    let mut blobs = Vec::new();
    let mut dirs = Vec::new();
    if let Some(items) = tree.get("tree").and_then(|t| t.as_array()) {
        for it in items {
            let ty = it.get("type").and_then(|v| v.as_str()).unwrap_or("");
            let path = it.get("path").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
            let sha = it.get("sha").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
            match (ty, path, sha) {
                ("blob", Some(p), Some(s)) => blobs.push(TreeItem { path: p.to_string(), sha: s.to_string(), is_blob: true }),
                ("tree", Some(p), _) => dirs.push(p.to_string()),
                _ => {}
            }
        }
    }
    let _ = blobs.iter().all(|b| b.is_blob);
    (blobs, dirs)
}

fn decode_b64(s: &str) -> Result<Vec<u8>, AppError> {
    let cleaned: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    let engine = GeneralPurpose::new(
        &alphabet::STANDARD,
        GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent),
    );
    engine.decode(cleaned.as_bytes()).map_err(AppError::internal)
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, AppError> + Send + 'static) -> Result<T, AppError> {
    tokio::task::spawn_blocking(f).await.map_err(AppError::internal)?
}

/// Fetch a blob, write it to disk, return (old text, new text, size).
async fn fetch_and_write(
    state: &AppState,
    gh: &GithubClient,
    owner: &str,
    repo: &str,
    item: &TreeItem,
    project_id: &str,
) -> Result<(Option<FileChange>, usize), AppError> {
    let text = is_text(&item.path);
    let old_content = if text {
        let st = state.storage.clone();
        let (pid, path) = (project_id.to_string(), item.path.clone());
        blocking(move || st.read_text(&pid, &path)).await?
    } else {
        None
    };
    let blob = gh.get_blob(owner, repo, &item.sha).await?;
    let b64 = blob.get("content").and_then(|c| c.as_str()).unwrap_or("");
    let content = decode_b64(b64)?;
    let size = content.len();
    let (st, pid, path) = (state.storage.clone(), project_id.to_string(), item.path.clone());
    let content = blocking(move || {
        st.write_file(&pid, &path, &content)?;
        Ok(content)
    })
    .await?;
    let change = if text {
        let new_content = String::from_utf8_lossy(&content).into_owned();
        if old_content.as_deref() != Some(new_content.as_str()) {
            Some(FileChange {
                path: item.path.clone(),
                diff_type: if old_content.is_some() { DiffType::Modify } else { DiffType::Create },
                old_content,
                new_content: Some(new_content),
            })
        } else {
            None
        }
    } else {
        None
    };
    Ok((change, size))
}

pub async fn full_import(
    state: &AppState,
    gh: &GithubClient,
    owner: &str,
    repo: &str,
    commit_sha: &str,
    project_id: &str,
) -> Result<(usize, Vec<FileChange>), AppError> {
    let tree = gh.get_tree(owner, repo, commit_sha, "true").await?;
    let (blobs, dirs) = tree_items(&tree);

    {
        let (st, pid) = (state.storage.clone(), project_id.to_string());
        blocking(move || {
            st.delete_project_dir(&pid)?;
            st.ensure_project_dir(&pid)
        })
        .await?;
    }
    {
        let pid = project_id.to_string();
        state
            .db
            .call(move |c| {
                c.execute("DELETE FROM project_files WHERE project_id = ?1", [&pid])?;
                Ok(())
            })
            .await?;
    }

    let results: Vec<Option<FileChange>> = futures_util::stream::iter(blobs.iter().cloned())
        .map(|item| {
            let (state, gh) = (state.clone(), gh.clone());
            let (owner, repo, project_id) = (owner.to_string(), repo.to_string(), project_id.to_string());
            async move {
            let (change, size) = fetch_and_write(&state, &gh, &owner, &repo, &item, &project_id).await?;
            let (pid, path) = (project_id, item.path);
            state
                .db
                .call(move |c| {
                    c.execute(
                        "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) VALUES (?1, ?2, ?3, 0, ?4)",
                        rusqlite::params![nanoid::nanoid!(), pid, path, size as i64],
                    )?;
                    Ok(())
                })
                .await?;
            Ok::<_, AppError>(change)
            }
        })
        .buffer_unordered(5)
        .try_collect()
        .await?;
    let changes: Vec<FileChange> = results.into_iter().flatten().collect();

    for dir in dirs {
        let pid = project_id.to_string();
        state
            .db
            .call(move |c| {
                c.execute(
                    "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) VALUES (?1, ?2, ?3, 1, 0)",
                    rusqlite::params![nanoid::nanoid!(), pid, dir],
                )?;
                Ok(())
            })
            .await?;
    }

    Ok((blobs.len(), changes))
}

pub async fn incremental_pull(
    state: &AppState,
    gh: &GithubClient,
    owner: &str,
    repo: &str,
    old_sha: &str,
    new_sha: &str,
    project_id: &str,
) -> Result<(usize, Vec<FileChange>), AppError> {
    let (new_tree, old_tree) = tokio::try_join!(
        gh.get_tree(owner, repo, new_sha, "true"),
        gh.get_tree(owner, repo, old_sha, "true"),
    )?;
    {
        let (st, pid) = (state.storage.clone(), project_id.to_string());
        blocking(move || st.ensure_project_dir(&pid)).await?;
    }
    let (new_blobs, new_dirs) = tree_items(&new_tree);
    let (old_blob_items, _) = tree_items(&old_tree);
    let mut old_blobs: HashMap<String, String> = HashMap::new();
    let mut old_order: Vec<String> = Vec::new();
    for b in old_blob_items {
        if old_blobs.insert(b.path.clone(), b.sha).is_none() {
            old_order.push(b.path);
        }
    }

    let changed: Vec<TreeItem> = new_blobs
        .iter()
        .filter(|b| old_blobs.get(&b.path).map(|s| s.as_str()) != Some(b.sha.as_str()))
        .cloned()
        .collect();
    let new_paths: HashSet<String> = new_blobs.iter().map(|b| b.path.clone()).collect();
    let deleted: Vec<String> = old_order.into_iter().filter(|p| !new_paths.contains(p)).collect();

    let results: Vec<Option<FileChange>> = futures_util::stream::iter(changed.clone())
        .map(|item| {
            let (state, gh) = (state.clone(), gh.clone());
            let (owner, repo, project_id) = (owner.to_string(), repo.to_string(), project_id.to_string());
            async move {
            let (change, size) = fetch_and_write(&state, &gh, &owner, &repo, &item, &project_id).await?;
            let (pid, path) = (project_id, item.path);
            state
                .db
                .call(move |c| {
                    let existing: Option<String> = rusqlite::OptionalExtension::optional(c.query_row(
                        "SELECT id FROM project_files WHERE project_id = ?1 AND path = ?2",
                        rusqlite::params![pid, path],
                        |r| r.get(0),
                    ))?;
                    match existing {
                        Some(id) => {
                            c.execute("UPDATE project_files SET size_bytes = ?1 WHERE id = ?2", rusqlite::params![size as i64, id])?;
                        }
                        None => {
                            c.execute(
                                "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) VALUES (?1, ?2, ?3, 0, ?4)",
                                rusqlite::params![nanoid::nanoid!(), pid, path, size as i64],
                            )?;
                        }
                    }
                    Ok(())
                })
                .await?;
            Ok::<_, AppError>(change)
            }
        })
        .buffer_unordered(5)
        .try_collect()
        .await?;
    let mut changes: Vec<FileChange> = results.into_iter().flatten().collect();

    for dir in new_dirs {
        let pid = project_id.to_string();
        state
            .db
            .call(move |c| {
                let exists: Option<String> = rusqlite::OptionalExtension::optional(c.query_row(
                    "SELECT id FROM project_files WHERE project_id = ?1 AND path = ?2",
                    rusqlite::params![pid, dir],
                    |r| r.get(0),
                ))?;
                if exists.is_none() {
                    c.execute(
                        "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) VALUES (?1, ?2, ?3, 1, 0)",
                        rusqlite::params![nanoid::nanoid!(), pid, dir],
                    )?;
                }
                Ok(())
            })
            .await?;
    }

    for del in &deleted {
        let (st, pid, path) = (state.storage.clone(), project_id.to_string(), del.clone());
        let old = blocking(move || {
            let old = st.read_text(&pid, &path)?;
            st.delete(&pid, &path)?;
            Ok(old)
        })
        .await?;
        if let Some(old) = old {
            changes.push(FileChange { path: del.clone(), diff_type: DiffType::Delete, old_content: Some(old), new_content: None });
        }
        delete_row(state, project_id, del).await?;
    }

    // Orphan sweep: disk files that are not in the remote tree.
    let disk = {
        let (st, pid) = (state.storage.clone(), project_id.to_string());
        blocking(move || st.list_files(&pid)).await?
    };
    for file in disk {
        if file.is_directory || new_paths.contains(&file.path) {
            continue;
        }
        let (st, pid, path) = (state.storage.clone(), project_id.to_string(), file.path.clone());
        blocking(move || st.delete(&pid, &path).map(|_| ())).await?;
        delete_row(state, project_id, &file.path).await?;
    }

    Ok((changed.len() + deleted.len(), changes))
}

async fn delete_row(state: &AppState, project_id: &str, path: &str) -> Result<(), AppError> {
    let (pid, path) = (project_id.to_string(), path.to_string());
    state
        .db
        .call(move |c| {
            c.execute("DELETE FROM project_files WHERE project_id = ?1 AND path = ?2", rusqlite::params![pid, path])?;
            Ok(())
        })
        .await
}

pub struct PushPlan {
    pub changed: Vec<FileEntry>,
    pub deleted: Vec<String>,
    pub skipped: Vec<String>,
}

pub fn plan_push(
    storage: &Storage,
    project_id: &str,
    remote_blobs: &HashMap<String, String>,
) -> Result<PushPlan, AppError> {
    let mut changed = Vec::new();
    let mut skipped = Vec::new();
    let mut local_paths: HashSet<String> = HashSet::new();
    for file in storage.list_files(project_id)?.into_iter().filter(|f| !f.is_directory) {
        local_paths.insert(file.path.clone());
        if file.size_bytes > PUSH_MAX_FILE_BYTES {
            skipped.push(file.path);
            continue;
        }
        let Some(content) = storage.read_bytes(project_id, &file.path)? else { continue };
        if remote_blobs.get(&file.path).map(|s| s.as_str()) == Some(git_blob_sha(&content).as_str()) {
            continue;
        }
        changed.push(file);
    }
    let mut deleted: Vec<String> = remote_blobs.keys().filter(|p| !local_paths.contains(*p)).cloned().collect();
    deleted.sort();
    Ok(PushPlan { changed, deleted, skipped })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use axum::{extract::Path, routing::get, Json, Router};
    use base64::engine::general_purpose::STANDARD;
    use serde_json::{json, Value};

    #[test]
    fn blob_sha() {
        assert_eq!(git_blob_sha(b""), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
        assert_eq!(git_blob_sha(b"hello\n"), "ce013625030ba8dba906f756967f9e9ca394464a");
    }

    async fn mock() -> String {
        // commit "c1": a.typ, b.typ, dir/; commit "c2": a.typ changed, b.typ removed, c.typ added
        let app = Router::new()
            .route(
                "/repos/o/r/git/trees/{sha}",
                get(|Path(sha): Path<String>| async move {
                    let t = if sha == "c1" {
                        json!([
                            {"path":"a.typ","type":"blob","sha":"a1"},
                            {"path":"b.typ","type":"blob","sha":"b1"},
                            {"path":"dir","type":"tree","sha":"d"},
                            {"path":"dir/u.typ","type":"blob","sha":"u1"},
                        ])
                    } else {
                        json!([
                            {"path":"a.typ","type":"blob","sha":"a2"},
                            {"path":"c.typ","type":"blob","sha":"c1b"},
                            {"path":"dir","type":"tree","sha":"d"},
                            {"path":"dir/u.typ","type":"blob","sha":"u1"},
                        ])
                    };
                    Json(json!({"sha": sha, "tree": t}))
                }),
            )
            .route(
                "/repos/o/r/git/blobs/{sha}",
                get(|Path(sha): Path<String>| async move {
                    let body = match sha.as_str() {
                        "a1" => "A1",
                        "b1" => "B1",
                        "a2" => "A2",
                        "c1b" => "C",
                        _ => "U",
                    };
                    Json(json!({"content": format!("{}\n", STANDARD.encode(body)), "encoding": "base64"}))
                }),
            );
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        format!("http://{addr}")
    }

    fn state(dir: &std::path::Path) -> AppState {
        let cfg = Config::from_lookup(|k| match k {
            "DATA_DIR" => Some(dir.to_string_lossy().into_owned()),
            _ => None,
        })
        .unwrap();
        AppState::new(cfg).unwrap()
    }

    async fn files(state: &AppState, pid: &str) -> Vec<(String, bool)> {
        let pid = pid.to_string();
        state
            .db
            .call(move |c| {
                let mut s = c.prepare("SELECT path, is_directory FROM project_files WHERE project_id = ?1 ORDER BY path")?;
                let rows = s.query_map([&pid], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? != 0)))?;
                Ok(rows.collect::<Result<Vec<_>, _>>()?)
            })
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn import_and_pull() {
        let tmp = tempfile::tempdir().unwrap();
        let st = state(tmp.path());
        let pid = "proj1";
        st.db
            .call(|c| {
                c.execute_batch(
                    "PRAGMA foreign_keys = OFF; INSERT INTO project_files (id, project_id, path) VALUES ('x','proj1','stale.typ');",
                )?;
                Ok(())
            })
            .await
            .unwrap();
        st.storage.write_file(pid, "stale.typ", b"old").unwrap();
        let gh = GithubClient::new(st.http.clone(), &mock().await, "tok");

        let (n, changes) = full_import(&st, &gh, "o", "r", "c1", pid).await.unwrap();
        assert_eq!(n, 3);
        assert_eq!(changes.len(), 3);
        assert!(changes.iter().all(|c| c.diff_type == DiffType::Create && c.old_content.is_none()));
        assert!(st.storage.read_text(pid, "stale.typ").unwrap().is_none());
        assert_eq!(
            files(&st, pid).await,
            vec![("a.typ".into(), false), ("b.typ".into(), false), ("dir".into(), true), ("dir/u.typ".into(), false)]
        );

        // local edit to an unchanged file, a local-only orphan
        st.storage.write_file(pid, "dir/u.typ", b"LOCAL").unwrap();
        st.storage.write_file(pid, "orphan.typ", b"o").unwrap();
        let (n, changes) = incremental_pull(&st, &gh, "o", "r", "c1", "c2", pid).await.unwrap();
        assert_eq!(n, 3); // a changed, c added, b deleted
        assert_eq!(st.storage.read_text(pid, "dir/u.typ").unwrap().as_deref(), Some("LOCAL"));
        assert_eq!(st.storage.read_text(pid, "a.typ").unwrap().as_deref(), Some("A2"));
        assert_eq!(st.storage.read_text(pid, "c.typ").unwrap().as_deref(), Some("C"));
        assert!(st.storage.read_text(pid, "b.typ").unwrap().is_none());
        assert!(st.storage.read_text(pid, "orphan.typ").unwrap().is_none());
        assert!(changes.iter().any(|c| c.path == "b.typ" && c.diff_type == DiffType::Delete));
        assert!(changes.iter().any(|c| c.path == "a.typ" && c.diff_type == DiffType::Modify));
        let _: Value = json!(null);
        assert_eq!(
            files(&st, pid).await,
            vec![("a.typ".into(), false), ("c.typ".into(), false), ("dir".into(), true), ("dir/u.typ".into(), false)]
        );
    }

    #[test]
    fn push_plan() {
        let tmp = tempfile::tempdir().unwrap();
        let storage = Storage::new(tmp.path());
        storage.write_file("p", "same.txt", b"hello\n").unwrap();
        storage.write_file("p", "new.txt", b"x").unwrap();
        let mut remote = HashMap::new();
        remote.insert("same.txt".to_string(), git_blob_sha(b"hello\n"));
        remote.insert("gone.txt".to_string(), "abc".to_string());
        let plan = plan_push(&storage, "p", &remote).unwrap();
        assert_eq!(plan.changed.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), vec!["new.txt"]);
        assert_eq!(plan.deleted, vec!["gone.txt".to_string()]);
        assert!(plan.skipped.is_empty());
    }
}
