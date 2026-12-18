//! Import, merging pull and push planning (routes/github.ts:57-259, 463-512).

use std::collections::{HashMap, HashSet};

use axum::http::StatusCode;
use serde_json::{json, Value};
use sha2::Sha256;
use sha1::{Digest, Sha1};

use super::staging::{apply_files, apply_full, download, Staging};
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
///
/// A `"truncated": true` answer is refused (D-415.4): acting on a partial list would delete files.
fn tree_items(tree: &serde_json::Value) -> Result<(Vec<TreeItem>, Vec<String>), AppError> {
    if tree.get("truncated").and_then(|t| t.as_bool()) == Some(true) {
        return Err(AppError::json(
            StatusCode::BAD_GATEWAY,
            "GitHub returned a partial file list for this repository; pulling it is not supported yet",
        ));
    }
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
    Ok((blobs, dirs))
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, AppError> + Send + 'static) -> Result<T, AppError> {
    tokio::task::spawn_blocking(f).await.map_err(AppError::internal)?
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
    let (blobs, dirs) = tree_items(&tree)?;
    let staging = Staging::new(&state.storage)?;
    let pairs: Vec<(String, String)> = blobs.iter().map(|b| (b.path.clone(), b.sha.clone())).collect();
    let sizes = download(gh, owner, repo, &pairs, &staging).await?;

    let changes = {
        let st = state.storage.clone();
        let pid = project_id.to_string();
        let blobs = blobs.clone();
        let dirs = dirs.clone();
        blocking(move || {
            let mut unchanged: HashSet<String> = HashSet::new();
            for b in &blobs {
                // D-415.5: any error reading the local path (a file where the remote has a folder)
                // means "changed".
                if matches!(st.file_size(&pid, &b.path), Ok(Some(_))) {
                    if let Ok(Some(bytes)) = st.read_bytes(&pid, &b.path) {
                        if git_blob_sha(&bytes) == b.sha {
                            unchanged.insert(b.path.clone());
                        }
                    }
                }
            }
            let mut changes = Vec::new();
            for b in blobs.iter().filter(|b| is_text(&b.path)) {
                let bytes = std::fs::read(staging.file_path(&b.path)?)?;
                changes.push(FileChange {
                    path: b.path.clone(),
                    diff_type: DiffType::Create,
                    old_content: None,
                    new_content: Some(String::from_utf8_lossy(&bytes).into_owned()),
                });
            }
            let paths: Vec<String> = blobs.iter().map(|b| b.path.clone()).collect();
            apply_full(&st, &pid, &staging, &paths, &dirs, &unchanged)?;
            Ok(changes)
        })
        .await?
    };

    let pid = project_id.to_string();
    let rows: Vec<(String, i64, bool)> = blobs
        .iter()
        .map(|b| (b.path.clone(), sizes.get(&b.path).copied().unwrap_or(0) as i64, false))
        .chain(dirs.iter().map(|d| (d.clone(), 0, true)))
        .collect();
    state
        .db
        .call(move |c| {
            let tx = c.transaction()?;
            tx.execute("DELETE FROM project_files WHERE project_id = ?1", [&pid])?;
            for (path, size, is_dir) in rows {
                tx.execute(
                    "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) VALUES (?1, ?2, ?3, ?4, ?5)",
                    rusqlite::params![nanoid::nanoid!(), pid, path, is_dir as i64, size],
                )?;
            }
            tx.commit()?;
            Ok(())
        })
        .await?;

    Ok((blobs.len(), changes))
}

pub struct MergePlan {
    pub writes: Vec<String>,
    pub deletes: Vec<String>,
    pub conflicts: Vec<String>,
}

/// D-411.1: per path, with b = base sha, r = remote sha, l = local sha.
pub fn plan_merge(
    base: &HashMap<String, String>,
    remote: &HashMap<String, String>,
    local: &HashMap<String, String>,
) -> MergePlan {
    let mut paths: Vec<&String> = base.keys().chain(remote.keys()).chain(local.keys()).collect();
    paths.sort();
    paths.dedup();
    let mut plan = MergePlan { writes: Vec::new(), deletes: Vec::new(), conflicts: Vec::new() };
    for p in paths {
        let (b, r, l) = (base.get(p), remote.get(p), local.get(p));
        if r == l {
            continue;
        }
        let local_changed = b != l;
        let remote_changed = b != r;
        if !remote_changed {
            continue;
        }
        if !local_changed {
            if r.is_some() {
                plan.writes.push(p.clone());
            } else {
                plan.deletes.push(p.clone());
            }
        } else {
            plan.conflicts.push(p.clone());
        }
    }
    plan
}

/// Git blob sha of every file (not folder) of the project.
pub fn local_shas(storage: &Storage, project_id: &str) -> Result<HashMap<String, String>, AppError> {
    let mut out = HashMap::new();
    for entry in storage.list_files(project_id)?.into_iter().filter(|e| !e.is_directory) {
        if let Some(bytes) = storage.read_bytes(project_id, &entry.path)? {
            out.insert(entry.path, git_blob_sha(&bytes));
        }
    }
    Ok(out)
}

fn blob_map(items: &[TreeItem]) -> HashMap<String, String> {
    items.iter().map(|b| (b.path.clone(), b.sha.clone())).collect()
}

/// The regular file's text; absent for a missing path or a folder (D-415).
fn read_old_text(storage: &Storage, project_id: &str, path: &str) -> Result<Option<String>, AppError> {
    match storage.file_size(project_id, path) {
        Ok(Some(_)) => storage.read_text(project_id, path),
        _ => Ok(None),
    }
}

/// Writes whose destination is a folder still holding local files after the planned deletes, or
/// whose ancestor is a local file the plan does not delete.
fn blocked_writes(plan: &MergePlan, local: &HashMap<String, String>) -> Vec<String> {
    let deleted: HashSet<&str> = plan.deletes.iter().map(String::as_str).collect();
    let mut out = Vec::new();
    for w in &plan.writes {
        let under = format!("{w}/");
        let mut blocked = local.keys().any(|k| k.starts_with(&under) && !deleted.contains(k.as_str()));
        if !blocked {
            let segs: Vec<&str> = w.split('/').collect();
            let mut prefix = String::new();
            for seg in segs.iter().take(segs.len().saturating_sub(1)) {
                if !prefix.is_empty() {
                    prefix.push('/');
                }
                prefix.push_str(seg);
                if local.contains_key(&prefix) && !deleted.contains(prefix.as_str()) {
                    blocked = true;
                    break;
                }
            }
        }
        if blocked {
            out.push(w.clone());
        }
    }
    out
}

pub struct MergePull {
    pub file_count: usize,
    pub changes: Vec<FileChange>,
    pub conflicts: Vec<String>,
}

pub async fn merge_pull(
    state: &AppState,
    gh: &GithubClient,
    owner: &str,
    repo: &str,
    old_sha: &str,
    new_sha: &str,
    project_id: &str,
) -> Result<MergePull, AppError> {
    let (new_tree, old_tree) = tokio::try_join!(
        gh.get_tree(owner, repo, new_sha, "true"),
        gh.get_tree(owner, repo, old_sha, "true"),
    )?;
    {
        let (st, pid) = (state.storage.clone(), project_id.to_string());
        blocking(move || st.ensure_project_dir(&pid)).await?;
    }
    let (new_blobs, new_dirs) = tree_items(&new_tree)?;
    let (old_blobs, _) = tree_items(&old_tree)?;
    let base = blob_map(&old_blobs);
    let remote = blob_map(&new_blobs);
    let local = {
        let (st, pid) = (state.storage.clone(), project_id.to_string());
        blocking(move || local_shas(&st, &pid)).await?
    };
    let plan = plan_merge(&base, &remote, &local);

    // D-415.2: all-or-nothing. Writes blocked by a local file or a non-empty folder are conflicts
    // too; any conflict means no download and no change.
    let mut conflicts = plan.conflicts.clone();
    conflicts.extend(blocked_writes(&plan, &local));
    conflicts.sort();
    conflicts.dedup();
    if !conflicts.is_empty() {
        return Ok(MergePull { file_count: 0, changes: vec![], conflicts });
    }

    // D-446.3: reserve what this merge adds (remote sizes against the local files it replaces) before
    // downloading; the reservation is held until the rows are updated below.
    let remote_sizes: HashMap<String, u64> = new_tree
        .get("tree")
        .and_then(|t| t.as_array())
        .into_iter()
        .flatten()
        .filter(|it| it.get("type").and_then(|v| v.as_str()) == Some("blob"))
        .filter_map(|it| {
            Some((it.get("path")?.as_str()?.to_string(), it.get("size").and_then(|s| s.as_u64()).unwrap_or(0)))
        })
        .collect();
    let (added, removed) = {
        let (st, pid) = (state.storage.clone(), project_id.to_string());
        let (writes, deletes, dirs) = (plan.writes.clone(), plan.deletes.clone(), new_dirs.clone());
        blocking(move || {
            let local_size = |p: &str| st.file_size(&pid, p).ok().flatten().unwrap_or(0);
            let mut added = 0u64;
            let mut removed = 0u64;
            for p in &writes {
                let old = local_size(p);
                let exists = local.contains_key(p);
                removed = removed.saturating_add(old);
                added = added.saturating_add(crate::quota::write_cost(
                    p,
                    remote_sizes.get(p).copied().unwrap_or(0),
                    old,
                    !exists,
                    0,
                ));
            }
            for p in &deletes {
                removed = removed.saturating_add(local_size(p));
            }
            let fresh = dirs.iter().filter(|d| !st.project_dir(&pid).map(|r| r.join(d).is_dir()).unwrap_or(false)).count();
            added = added.saturating_add(crate::quota::BLOCK.saturating_mul(fresh as u64));
            Ok((added, removed))
        })
        .await?
    };
    let _reservation =
        match crate::quota::reserve_project(&state.db, &state.storage, project_id, added, removed).await? {
            Ok(r) => r,
            Err(refusal) => return Err(refusal.into_error()),
        };

    let staging = Staging::new(&state.storage)?;
    let pairs: Vec<(String, String)> =
        plan.writes.iter().filter_map(|p| remote.get(p).map(|s| (p.clone(), s.clone()))).collect();
    let sizes = download(gh, owner, repo, &pairs, &staging).await?;

    let (skipped, changes, removed_dirs) = {
        let st = state.storage.clone();
        let pid = project_id.to_string();
        let (writes, deletes) = (plan.writes.clone(), plan.deletes.clone());
        blocking(move || {
            let mut old_texts: HashMap<String, Option<String>> = HashMap::new();
            let mut new_texts: HashMap<String, String> = HashMap::new();
            for p in writes.iter().filter(|p| is_text(p)) {
                old_texts.insert(p.clone(), read_old_text(&st, &pid, p)?);
                let bytes = std::fs::read(staging.file_path(p)?)?;
                new_texts.insert(p.clone(), String::from_utf8_lossy(&bytes).into_owned());
            }
            let mut deleted_old: Vec<(String, String)> = Vec::new();
            for p in deletes.iter().filter(|p| is_text(p)) {
                if let Some(old) = read_old_text(&st, &pid, p)? {
                    deleted_old.push((p.clone(), old));
                }
            }
            let skipped = apply_files(&st, &pid, &staging, &writes, &deletes)?;
            let mut changes: Vec<FileChange> = Vec::new();
            for p in writes.iter().filter(|p| is_text(p) && !skipped.contains(*p)) {
                let old = old_texts.remove(p).flatten();
                let new = new_texts.remove(p).unwrap_or_default();
                if old.as_deref() == Some(new.as_str()) {
                    continue;
                }
                changes.push(FileChange {
                    path: p.clone(),
                    diff_type: if old.is_some() { DiffType::Modify } else { DiffType::Create },
                    old_content: old,
                    new_content: Some(new),
                });
            }
            for (p, old) in deleted_old {
                changes.push(FileChange { path: p, diff_type: DiffType::Delete, old_content: Some(old), new_content: None });
            }
            let mut removed_dirs: Vec<String> = Vec::new();
            for p in &deletes {
                let mut prefix = String::new();
                let segs: Vec<&str> = p.split('/').collect();
                for seg in segs.iter().take(segs.len().saturating_sub(1)) {
                    if !prefix.is_empty() {
                        prefix.push('/');
                    }
                    prefix.push_str(seg);
                    if !st.project_dir(&pid)?.join(&prefix).is_dir() && !removed_dirs.contains(&prefix) {
                        removed_dirs.push(prefix.clone());
                    }
                }
            }
            Ok((skipped, changes, removed_dirs))
        })
        .await?
    };

    let mut conflicts = skipped.clone();
    conflicts.sort();
    conflicts.dedup();
    let applied: Vec<String> = plan.writes.iter().filter(|p| !skipped.contains(*p)).cloned().collect();
    let file_count = applied.len() + plan.deletes.len();

    let pid = project_id.to_string();
    let rows: Vec<(String, i64)> = applied.iter().map(|p| (p.clone(), sizes.get(p).copied().unwrap_or(0) as i64)).collect();
    let deletes = plan.deletes.clone();
    state
        .db
        .call(move |c| {
            let tx = c.transaction()?;
            for path in deletes.into_iter().chain(removed_dirs) {
                tx.execute("DELETE FROM project_files WHERE project_id = ?1 AND path = ?2", rusqlite::params![pid, path])?;
            }
            for (path, size) in rows {
                let existing: Option<String> = rusqlite::OptionalExtension::optional(tx.query_row(
                    "SELECT id FROM project_files WHERE project_id = ?1 AND path = ?2",
                    rusqlite::params![pid, path],
                    |r| r.get(0),
                ))?;
                match existing {
                    Some(id) => {
                        tx.execute(
                            "UPDATE project_files SET size_bytes = ?1, is_directory = 0 WHERE id = ?2",
                            rusqlite::params![size, id],
                        )?;
                    }
                    None => {
                        tx.execute(
                            "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) VALUES (?1, ?2, ?3, 0, ?4)",
                            rusqlite::params![nanoid::nanoid!(), pid, path, size],
                        )?;
                    }
                }
            }
            for dir in new_dirs {
                let exists: Option<String> = rusqlite::OptionalExtension::optional(tx.query_row(
                    "SELECT id FROM project_files WHERE project_id = ?1 AND path = ?2",
                    rusqlite::params![pid, dir],
                    |r| r.get(0),
                ))?;
                if exists.is_none() {
                    tx.execute(
                        "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) VALUES (?1, ?2, ?3, 1, 0)",
                        rusqlite::params![nanoid::nanoid!(), pid, dir],
                    )?;
                }
            }
            tx.commit()?;
            Ok(())
        })
        .await?;

    Ok(MergePull { file_count, changes, conflicts })
}

/// The pull preview (D-410.2): local files a pull would replace or remove that changed since
/// the last sync.
pub struct Unpushed {
    pub items: Vec<Value>,
    pub token: String,
}

/// D-415.1: lowercase hex SHA-256 of the JSON array `[[path, action, localSha], ...]`.
pub fn unpushed_token(items: &[(String, String, String)]) -> String {
    use sha2::Digest;
    let rows: Vec<[&str; 3]> = items.iter().map(|(p, a, l)| [p.as_str(), a.as_str(), l.as_str()]).collect();
    let json = serde_json::to_string(&rows).unwrap_or_default();
    Sha256::digest(json.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

pub async fn unpushed_before_pull(
    state: &AppState,
    gh: &GithubClient,
    owner: &str,
    repo: &str,
    last_sync: Option<&str>,
    head: &str,
    project_id: &str,
) -> Result<Unpushed, AppError> {
    let head_tree = gh.get_tree(owner, repo, head, "true").await?;
    let remote = blob_map(&tree_items(&head_tree)?.0);
    let base = match last_sync {
        Some(sha) => match gh.get_tree(owner, repo, sha, "true").await {
            Ok(t) => Some(blob_map(&tree_items(&t)?.0)),
            Err(_) => None,
        },
        None => None,
    };
    let local = {
        let (st, pid) = (state.storage.clone(), project_id.to_string());
        blocking(move || local_shas(&st, &pid)).await?
    };
    let mut paths: Vec<&String> = local.keys().collect();
    paths.sort();
    let mut out = Vec::new();
    let mut rows: Vec<(String, String, String)> = Vec::new();
    for p in paths {
        let l = &local[p];
        if remote.get(p) == Some(l) {
            continue;
        }
        if let Some(base) = &base {
            if base.get(p) == Some(l) {
                continue;
            }
        }
        let action = if remote.contains_key(p) { "update" } else { "delete" };
        out.push(json!({"path": p, "action": action}));
        rows.push((p.clone(), action.to_string(), l.clone()));
    }
    Ok(Unpushed { items: out, token: unpushed_token(&rows) })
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
    use base64::Engine;
    use serde_json::json;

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

    use crate::github::fake::FakeGithub;
    use std::os::unix::fs::MetadataExt;

    async fn fake_state(dir: &std::path::Path) -> (AppState, FakeGithub, GithubClient) {
        let st = state(dir);
        st.db
            .call(|c| {
                c.execute_batch("PRAGMA foreign_keys = OFF;")?;
                Ok(())
            })
            .await
            .unwrap();
        let fake = FakeGithub::start().await;
        let gh = GithubClient::new(st.http.clone(), &fake.url, "tok");
        (st, fake, gh)
    }

    fn sha_map(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs.iter().map(|(p, s)| (p.to_string(), s.to_string())).collect()
    }

    #[tokio::test]
    async fn full_import_failure_changes_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let (st, fake, gh) = fake_state(tmp.path()).await;
        let pid = "p1";
        let c1 = fake.commit("main", &[("a.typ", b"A"), ("b.typ", b"B")]);
        full_import(&st, &gh, "o", "r", &c1, pid).await.unwrap();
        st.storage.write_file(pid, "a.typ", b"LOCAL").unwrap();
        st.storage.write_file(pid, "mine.typ", b"mine").unwrap();
        let before = files(&st, pid).await;
        let c2 = fake.commit("main", &[("a.typ", b"A2"), ("b.typ", b"B2")]);
        fake.fail("GET", &format!("/git/blobs/{}", git_blob_sha(b"B2")), 404, "Blob gone");
        assert!(full_import(&st, &gh, "o", "r", &c2, pid).await.is_err());
        assert_eq!(st.storage.read_text(pid, "a.typ").unwrap().as_deref(), Some("LOCAL"));
        assert_eq!(st.storage.read_text(pid, "b.typ").unwrap().as_deref(), Some("B"));
        assert_eq!(st.storage.read_text(pid, "mine.typ").unwrap().as_deref(), Some("mine"));
        assert_eq!(files(&st, pid).await, before);
        let tmp_dir = tmp.path().join(crate::storage::WRITE_TMP_DIR);
        let left = std::fs::read_dir(&tmp_dir).map(|d| d.flatten().filter(|e| e.file_name().to_string_lossy().starts_with("gh-")).count()).unwrap_or(0);
        assert_eq!(left, 0);
    }

    #[tokio::test]
    async fn full_import_keeps_matching_file_in_place() {
        let tmp = tempfile::tempdir().unwrap();
        let (st, fake, gh) = fake_state(tmp.path()).await;
        let pid = "p1";
        let c1 = fake.commit("main", &[("a.typ", b"A"), ("b.typ", b"B")]);
        st.storage.write_file(pid, "a.typ", b"A").unwrap();
        let path = st.storage.project_dir(pid).unwrap().join("a.typ");
        let ino = std::fs::metadata(&path).unwrap().ino();
        let (n, changes) = full_import(&st, &gh, "o", "r", &c1, pid).await.unwrap();
        assert_eq!(n, 2);
        assert_eq!(std::fs::metadata(&path).unwrap().ino(), ino);
        assert!(changes.iter().any(|c| c.path == "a.typ" && c.diff_type == DiffType::Create));
        assert_eq!(changes.len(), 2);
    }

    #[test]
    fn plan_merge_table() {
        let check = |b: &[(&str, &str)], r: &[(&str, &str)], l: &[(&str, &str)], w: &[&str], d: &[&str], c: &[&str]| {
            let plan = plan_merge(&sha_map(b), &sha_map(r), &sha_map(l));
            assert_eq!(plan.writes, w);
            assert_eq!(plan.deletes, d);
            assert_eq!(plan.conflicts, c);
        };
        check(&[("a", "1")], &[("a", "1")], &[("a", "1")], &[], &[], &[]);
        check(&[("a", "1")], &[("a", "1")], &[("a", "2")], &[], &[], &[]);
        check(&[("a", "1")], &[("a", "2")], &[("a", "1")], &["a"], &[], &[]);
        check(&[("a", "1")], &[("a", "2")], &[("a", "3")], &[], &[], &["a"]);
        check(&[("a", "1")], &[("a", "1")], &[], &[], &[], &[]);
        check(&[("a", "1")], &[], &[("a", "3")], &[], &[], &["a"]);
        check(&[], &[("a", "1")], &[], &["a"], &[], &[]);
        check(&[("a", "1")], &[], &[("a", "1")], &[], &["a"], &[]);
        check(&[], &[], &[("a", "1")], &[], &[], &[]);
        check(&[("a", "1")], &[("a", "2")], &[("a", "2")], &[], &[], &[]);
    }

    fn blob_gets(fake: &FakeGithub) -> usize {
        fake.log().iter().filter(|l| l.starts_with("GET ") && l.contains("/git/blobs/")).count()
    }

    #[tokio::test]
    async fn merge_pull_keeps_local_work() {
        let tmp = tempfile::tempdir().unwrap();
        let (st, fake, gh) = fake_state(tmp.path()).await;
        let pid = "p1";
        let c1 = fake.commit("main", &[("a.typ", b"A"), ("b.typ", b"B"), ("notes.md", b"N")]);
        full_import(&st, &gh, "o", "r", &c1, pid).await.unwrap();
        st.storage.write_file(pid, "notes.md", b"N local").unwrap();
        st.storage.write_file(pid, "scratch.typ", b"s").unwrap();
        let c2 = fake.commit("main", &[("a.typ", b"A2"), ("notes.md", b"N"), ("new.typ", b"NEW")]);
        let before = blob_gets(&fake);
        let m = merge_pull(&st, &gh, "o", "r", &c1, &c2, pid).await.unwrap();
        assert_eq!(m.file_count, 3);
        assert!(m.conflicts.is_empty());
        assert_eq!(blob_gets(&fake) - before, 2);
        assert_eq!(st.storage.read_text(pid, "notes.md").unwrap().as_deref(), Some("N local"));
        assert_eq!(st.storage.read_text(pid, "scratch.typ").unwrap().as_deref(), Some("s"));
        assert_eq!(st.storage.read_text(pid, "a.typ").unwrap().as_deref(), Some("A2"));
        assert_eq!(st.storage.read_text(pid, "new.typ").unwrap().as_deref(), Some("NEW"));
        assert!(st.storage.read_text(pid, "b.typ").unwrap().is_none());
        assert!(m.changes.iter().any(|c| c.path == "a.typ" && c.diff_type == DiffType::Modify));
        assert!(m.changes.iter().any(|c| c.path == "new.typ" && c.diff_type == DiffType::Create));
        assert!(m.changes.iter().any(|c| c.path == "b.typ" && c.diff_type == DiffType::Delete));
        let rows: Vec<String> = files(&st, pid).await.into_iter().map(|f| f.0).collect();
        assert_eq!(rows, vec!["a.typ", "new.typ", "notes.md"]);
    }

    #[tokio::test]
    async fn merge_pull_reports_conflicts() {
        let tmp = tempfile::tempdir().unwrap();
        let (st, fake, gh) = fake_state(tmp.path()).await;
        let pid = "p1";
        let c1 = fake.commit("main", &[("a.typ", b"A"), ("d.typ", b"D")]);
        full_import(&st, &gh, "o", "r", &c1, pid).await.unwrap();
        st.storage.write_file(pid, "a.typ", b"A mine").unwrap();
        st.storage.write_file(pid, "d.typ", b"D mine").unwrap();
        st.storage.write_file(pid, "dir", b"a file").unwrap();
        let c2 = fake.commit("main", &[("a.typ", b"A theirs"), ("dir/x.typ", b"X")]);
        let m = merge_pull(&st, &gh, "o", "r", &c1, &c2, pid).await.unwrap();
        assert_eq!(m.conflicts, vec!["a.typ", "d.typ", "dir/x.typ"]);
        assert_eq!(m.file_count, 0);
        assert_eq!(st.storage.read_text(pid, "a.typ").unwrap().as_deref(), Some("A mine"));
        assert_eq!(st.storage.read_text(pid, "d.typ").unwrap().as_deref(), Some("D mine"));
        assert_eq!(st.storage.read_text(pid, "dir").unwrap().as_deref(), Some("a file"));
    }

    #[tokio::test]
    async fn unpushed_preview() {
        let tmp = tempfile::tempdir().unwrap();
        let (st, fake, gh) = fake_state(tmp.path()).await;
        let pid = "p1";
        let c1 = fake.commit("main", &[("a.typ", b"A"), ("b.typ", b"B")]);
        full_import(&st, &gh, "o", "r", &c1, pid).await.unwrap();
        st.storage.write_file(pid, "a.typ", b"A local").unwrap();
        st.storage.write_file(pid, "n.typ", b"new").unwrap();
        let c2 = fake.commit("main", &[("a.typ", b"A"), ("b.typ", b"B2")]);
        let got = unpushed_before_pull(&st, &gh, "o", "r", Some(&c1), &c2, pid).await.unwrap().items;
        assert_eq!(got, vec![json!({"path": "a.typ", "action": "update"}), json!({"path": "n.typ", "action": "delete"})]);
        let all = unpushed_before_pull(&st, &gh, "o", "r", None, &c2, pid).await.unwrap().items;
        assert_eq!(
            all,
            vec![
                json!({"path": "a.typ", "action": "update"}),
                json!({"path": "b.typ", "action": "update"}),
                json!({"path": "n.typ", "action": "delete"})
            ]
        );
        assert!(fake.log().iter().all(|l| l.starts_with("GET ")));
    }

    #[test]
    fn truncated_tree_is_refused() {
        let err = tree_items(&json!({"truncated": true, "tree": [{"path":"a","type":"blob","sha":"1"}]})).err().unwrap();
        match err {
            AppError::Json { status, body, .. } => {
                assert_eq!(status, StatusCode::BAD_GATEWAY);
                assert_eq!(
                    body["error"],
                    "GitHub returned a partial file list for this repository; pulling it is not supported yet"
                );
            }
            other => panic!("unexpected {other}"),
        }
        assert!(tree_items(&json!({"truncated": false, "tree": []})).is_ok());
    }

    #[tokio::test]
    async fn unpushed_token_behaviour() {
        let tmp = tempfile::tempdir().unwrap();
        let (st, fake, gh) = fake_state(tmp.path()).await;
        let pid = "p1";
        let c1 = fake.commit("main", &[("a.typ", b"A")]);
        full_import(&st, &gh, "o", "r", &c1, pid).await.unwrap();
        let none = unpushed_before_pull(&st, &gh, "o", "r", Some(&c1), &c1, pid).await.unwrap();
        assert!(none.items.is_empty());
        assert_eq!(none.token, unpushed_token(&[]));
        st.storage.write_file(pid, "a.typ", b"A1").unwrap();
        let one = unpushed_before_pull(&st, &gh, "o", "r", Some(&c1), &c1, pid).await.unwrap();
        let again = unpushed_before_pull(&st, &gh, "o", "r", Some(&c1), &c1, pid).await.unwrap();
        assert_eq!(one.items.len(), 1);
        assert_eq!(one.token, again.token);
        assert_ne!(one.token, none.token);
        st.storage.write_file(pid, "a.typ", b"A2").unwrap();
        let two = unpushed_before_pull(&st, &gh, "o", "r", Some(&c1), &c1, pid).await.unwrap();
        assert_ne!(one.token, two.token);
        assert_eq!(one.token.len(), 64);
    }

    #[tokio::test]
    async fn merge_pull_is_all_or_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let (st, fake, gh) = fake_state(tmp.path()).await;
        let pid = "p1";
        let c1 = fake.commit("main", &[("a.typ", b"A1"), ("b.typ", b"B1")]);
        full_import(&st, &gh, "o", "r", &c1, pid).await.unwrap();
        st.storage.write_file(pid, "b.typ", b"B local").unwrap();
        let c2 = fake.commit("main", &[("a.typ", b"A2"), ("b.typ", b"B2")]);
        let before = blob_gets(&fake);
        let m = merge_pull(&st, &gh, "o", "r", &c1, &c2, pid).await.unwrap();
        assert_eq!(m.conflicts, vec!["b.typ"]);
        assert_eq!(m.file_count, 0);
        assert!(m.changes.is_empty());
        assert_eq!(blob_gets(&fake), before);
        assert_eq!(st.storage.read_text(pid, "a.typ").unwrap().as_deref(), Some("A1"));
        assert_eq!(st.storage.read_text(pid, "b.typ").unwrap().as_deref(), Some("B local"));
    }

    #[tokio::test]
    async fn merge_pull_folder_becomes_file() {
        let tmp = tempfile::tempdir().unwrap();
        let (st, fake, gh) = fake_state(tmp.path()).await;
        let pid = "p1";
        let c1 = fake.commit("main", &[("x/1.typ", b"ONE")]);
        full_import(&st, &gh, "o", "r", &c1, pid).await.unwrap();
        let c2 = fake.commit("main", &[("x", b"FILE")]);
        let m = merge_pull(&st, &gh, "o", "r", &c1, &c2, pid).await.unwrap();
        assert!(m.conflicts.is_empty());
        assert_eq!(m.file_count, 2);
        let x = st.storage.project_dir(pid).unwrap().join("x");
        assert!(x.is_file());
        assert_eq!(std::fs::read(&x).unwrap(), b"FILE");
        assert_eq!(files(&st, pid).await, vec![("x".to_string(), false)]);
    }

    #[tokio::test]
    async fn merge_pull_file_becomes_folder_and_empty_folder_is_replaced() {
        let tmp = tempfile::tempdir().unwrap();
        let (st, fake, gh) = fake_state(tmp.path()).await;
        let pid = "p1";
        let c1 = fake.commit("main", &[("y", b"FILE")]);
        full_import(&st, &gh, "o", "r", &c1, pid).await.unwrap();
        st.storage.create_dir(pid, "e.typ").unwrap();
        let c2 = fake.commit("main", &[("y/a.typ", b"A"), ("e.typ", b"E")]);
        let m = merge_pull(&st, &gh, "o", "r", &c1, &c2, pid).await.unwrap();
        assert!(m.conflicts.is_empty(), "{:?}", m.conflicts);
        let dir = st.storage.project_dir(pid).unwrap();
        assert_eq!(std::fs::read(dir.join("y/a.typ")).unwrap(), b"A");
        assert_eq!(std::fs::read(dir.join("e.typ")).unwrap(), b"E");
    }

    #[tokio::test]
    async fn merge_pull_blocked_by_local_folder_writes_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let (st, fake, gh) = fake_state(tmp.path()).await;
        let pid = "p1";
        let c1 = fake.commit("main", &[("a.typ", b"A1")]);
        full_import(&st, &gh, "o", "r", &c1, pid).await.unwrap();
        st.storage.write_file(pid, "docs/n.typ", b"mine").unwrap();
        let c2 = fake.commit("main", &[("a.typ", b"A2"), ("docs", b"remote file")]);
        let before = blob_gets(&fake);
        let m = merge_pull(&st, &gh, "o", "r", &c1, &c2, pid).await.unwrap();
        assert_eq!(m.conflicts, vec!["docs"]);
        assert_eq!(m.file_count, 0);
        assert_eq!(blob_gets(&fake), before);
        assert_eq!(st.storage.read_text(pid, "a.typ").unwrap().as_deref(), Some("A1"));
        assert_eq!(st.storage.read_text(pid, "docs/n.typ").unwrap().as_deref(), Some("mine"));
    }

    #[tokio::test]
    async fn full_import_local_file_where_remote_has_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let (st, fake, gh) = fake_state(tmp.path()).await;
        let pid = "p1";
        st.storage.write_file(pid, "appendix", b"local file").unwrap();
        let c1 = fake.commit("main", &[("appendix/a.typ", b"A")]);
        full_import(&st, &gh, "o", "r", &c1, pid).await.unwrap();
        let dir = st.storage.project_dir(pid).unwrap();
        assert_eq!(std::fs::read(dir.join("appendix/a.typ")).unwrap(), b"A");
    }
}
