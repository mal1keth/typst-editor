//! Import, merging pull and push planning (routes/github.ts:57-259, 463-512).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::future::Future;
use std::sync::Arc;

use axum::http::StatusCode;
use rusqlite::params;
use serde_json::{json, Value};
use sha2::Sha256;
use sha1::{Digest, Sha1};
use tokio::sync::OwnedMutexGuard;

use super::push_line_endings::is_text_path;
use super::staging::{apply_files, apply_full, download, parent_paths, Staging};
use super::{str_of, tree_blobs, tree_entries, Blob, GithubClient};
use crate::db::models::FileEntry;
use crate::error::AppError;
use crate::history::{file_changes, not_kept, record_edit, DiffType, EditSource, FileChange, RecordEdit};
use crate::new_project::{insert_file_rows, FileRow};
use crate::state::AppState;
use crate::storage::{blocking, Storage};

/// GitHub rejects blobs over ~100 MB; files above 50 MiB are skipped.
const PUSH_MAX_FILE_BYTES: u64 = 50 * 1024 * 1024;

pub fn git_blob_sha(bytes: &[u8]) -> String {
    let mut h = Sha1::new();
    h.update(format!("blob {}\0", bytes.len()).as_bytes());
    h.update(bytes);
    crate::security::hex(&h.finalize())
}

/// The files and the folder paths of a git tree response.
///
/// A `"truncated": true` answer is refused (D-415.4): acting on a partial list would delete files.
pub fn tree_items(tree: &Value) -> Result<(Vec<Blob>, Vec<String>), AppError> {
    if tree.get("truncated").and_then(|t| t.as_bool()) == Some(true) {
        return Err(AppError::json(
            StatusCode::BAD_GATEWAY,
            "GitHub returned a partial file list for this repository; pulling it is not supported yet",
        ));
    }
    let dirs = tree_entries(tree)
        .filter(|it| str_of(it, "type") == Some("tree"))
        .filter_map(|it| str_of(it, "path").filter(|p| !p.is_empty()).map(String::from))
        .collect();
    Ok((tree_blobs(tree), dirs))
}

/// Runs `f` on the project's files, off the async threads.
pub async fn on_disk<T: Send + 'static>(
    state: &AppState,
    project_id: &str,
    f: impl FnOnce(&Storage, &str) -> Result<T, AppError> + Send + 'static,
) -> Result<T, AppError> {
    let (storage, project_id) = (state.storage.clone(), project_id.to_string());
    blocking(move || f(&storage, &project_id)).await
}

/// The `project_files` rows of a downloaded commit.
pub fn file_rows(blobs: &[Blob], dirs: &[String], sizes: &HashMap<String, u64>) -> Vec<FileRow> {
    blobs
        .iter()
        .map(|(path, _)| (path.clone(), false, Some(sizes.get(path).copied().unwrap_or(0) as i64)))
        .chain(dirs.iter().map(|d| (d.clone(), true, Some(0))))
        .collect()
}

/// The history entry of a pull, if it changed any text; best effort.
pub async fn record_pull(state: &AppState, project_id: &str, user_id: &str, files: Vec<FileChange>, summary: Option<String>) {
    let edit = RecordEdit {
        project_id: project_id.to_string(),
        user_id: Some(user_id.to_string()),
        source: EditSource::GithubPull,
        files,
        summary,
        new_group: false,
    };
    if let Err(e) = record_edit(&state.db, edit, None).await {
        tracing::warn!("Could not record the pull of {project_id} in its history: {e}");
    }
}

/// Makes the project what the commit holds. What that replaces or removes goes into the history first (D-511.1), by
/// the user and with the verb of `record`, which has the project's guard too; None records nothing.
pub async fn full_import(
    state: &AppState,
    gh: &GithubClient,
    owner: &str,
    repo: &str,
    commit_sha: &str,
    project_id: &str,
    record: Option<(&Arc<OwnedMutexGuard<()>>, &str, &str)>,
) -> Result<usize, AppError> {
    let tree = gh.get_tree(owner, repo, commit_sha, "true").await?;
    let (blobs, dirs) = tree_items(&tree)?;
    let before = on_disk(state, project_id, local_shas).await?;
    let staging = Staging::new(&state.storage)?;
    let sizes = download(gh, owner, repo, &blobs, &staging).await?;
    let file_count = blobs.len();
    let rows = file_rows(&blobs, &dirs, &sizes);

    let recorded = record.is_some();
    if let Some((guard, ..)) = record {
        // What was typed during the download.
        state.collab.flush_locked(guard, project_id, None).await;
    }
    if on_disk(state, project_id, local_shas).await? != before {
        let msg = "Your files changed while the ones from GitHub were downloaded. Nothing was replaced.";
        return Err(AppError::json_body(StatusCode::CONFLICT, json!({ "error": msg, "remoteSha": commit_sha })));
    }
    let (staging, paths, unchanged, (changes, skipped)) = on_disk(state, project_id, move |st, pid| {
        let mut unchanged: HashSet<String> = HashSet::new();
        for (path, sha) in &blobs {
            // D-415.5: any error reading the local path (a file where the remote has a folder)
            // means "changed".
            if matches!(st.file_size(pid, path), Ok(Some(_))) {
                if let Ok(Some(bytes)) = st.read_bytes(pid, path) {
                    if git_blob_sha(&bytes) == *sha {
                        unchanged.insert(path.clone());
                    }
                }
            }
        }
        let paths: Vec<String> = blobs.into_iter().map(|(path, _)| path).collect();
        let mut files = Vec::new();
        if recorded {
            let incoming: HashSet<&String> = paths.iter().collect();
            let local = st.list_files(pid)?.into_iter().filter(|f| !f.is_directory).map(|f| f.path);
            files.extend(local.filter(|p| !incoming.contains(p)).map(|p| (p, None)));
            for path in paths.iter().filter(|p| !unchanged.contains(*p)) {
                files.push((path.clone(), Some(staging.file_path(path)?)));
            }
        }
        let changes = file_changes(st, pid, files);
        Ok((staging, paths, unchanged, changes))
    })
    .await?;
    if let Some((_, user_id, verb)) = record {
        let summary = format!("{verb} {file_count} changed files from GitHub");
        record_pull(state, project_id, user_id, changes, not_kept(Some(summary), skipped)).await;
    }
    // Until the caller records the new sync, the files may be half of one commit and half of another. If it ends
    // here, the project counts as never pulled, so that no push or auto-pull takes them for the last sync's.
    let unsynced = "UPDATE projects SET github_last_sync_sha = NULL WHERE id = ?1";
    state.db.execute(unsynced, [project_id.to_string()]).await?;
    on_disk(state, project_id, move |st, pid| apply_full(st, pid, &staging, &paths, &dirs, &unchanged)).await?;

    let pid = project_id.to_string();
    state
        .db
        .call(move |c| {
            let tx = c.transaction()?;
            tx.execute("DELETE FROM project_files WHERE project_id = ?1", [&pid])?;
            insert_file_rows(&tx, &pid, &rows)?;
            tx.commit()?;
            Ok(())
        })
        .await?;

    Ok(file_count)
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
    let paths: BTreeSet<&String> = base.keys().chain(remote.keys()).chain(local.keys()).collect();
    let mut plan = MergePlan { writes: Vec::new(), deletes: Vec::new(), conflicts: Vec::new() };
    for p in paths {
        let (b, r, l) = (base.get(p), remote.get(p), local.get(p));
        if r == l || r == b {
            continue;
        }
        let list = if b != l {
            &mut plan.conflicts
        } else if r.is_some() {
            &mut plan.writes
        } else {
            &mut plan.deletes
        };
        list.push(p.clone());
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
    let stays = |path: &str| !deleted.contains(path);
    let is_blocked = |w: &&String| {
        let under = format!("{w}/");
        local.keys().any(|k| k.starts_with(&under) && stays(k))
            || parent_paths(w).any(|dir| local.contains_key(dir) && stays(dir))
    };
    plan.writes.iter().filter(is_blocked).cloned().collect()
}

fn all_conflicts(plan: &MergePlan, local: &HashMap<String, String>) -> Vec<String> {
    let all: BTreeSet<String> = plan.conflicts.iter().cloned().chain(blocked_writes(plan, local)).collect();
    all.into_iter().collect()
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
    (old_sha, new_sha): (&str, &str),
    project_id: &str,
    save_open: impl Future<Output = ()>,
) -> Result<MergePull, AppError> {
    let (new_tree, old_tree) = tokio::try_join!(
        gh.get_tree(owner, repo, new_sha, "true"),
        gh.get_tree(owner, repo, old_sha, "true"),
    )?;
    on_disk(state, project_id, |st, pid| st.ensure_project_dir(pid)).await?;
    let (new_blobs, new_dirs) = tree_items(&new_tree)?;
    let (old_blobs, _) = tree_items(&old_tree)?;
    let base = HashMap::from_iter(old_blobs);
    let remote = HashMap::from_iter(new_blobs);
    let local = on_disk(state, project_id, local_shas).await?;
    let plan = plan_merge(&base, &remote, &local);

    // D-415.2: all-or-nothing. Writes blocked by a local file or a non-empty folder are conflicts
    // too; any conflict means no download and no change.
    let conflicts = all_conflicts(&plan, &local);
    if !conflicts.is_empty() {
        return Ok(MergePull { file_count: 0, changes: vec![], conflicts });
    }

    // D-446.3: reserve what this merge adds (remote sizes against the local files it replaces) before
    // downloading; the reservation is held until the rows are updated below.
    let remote_sizes: HashMap<String, u64> = tree_entries(&new_tree)
        .filter(|it| str_of(it, "type") == Some("blob"))
        .filter_map(|it| Some((str_of(it, "path")?.to_string(), it.get("size").and_then(|s| s.as_u64()).unwrap_or(0))))
        .collect();
    let (writes, deletes, dirs) = (plan.writes.clone(), plan.deletes.clone(), new_dirs.clone());
    let (added, removed) = on_disk(state, project_id, move |st, pid| {
        let local_size = |p: &str| st.file_size(pid, p).ok().flatten().unwrap_or(0);
        let (mut added, mut removed) = (0u64, 0u64);
        for p in &writes {
            let old = local_size(p);
            let new = remote_sizes.get(p).copied().unwrap_or(0);
            removed = removed.saturating_add(old);
            added = added.saturating_add(crate::quota::write_cost(p, new, old, !local.contains_key(p), 0));
        }
        for p in &deletes {
            removed = removed.saturating_add(local_size(p));
        }
        let root = st.project_dir(pid)?;
        let fresh = dirs.iter().filter(|d| !root.join(d).is_dir()).count();
        added = added.saturating_add(crate::quota::BLOCK.saturating_mul(fresh as u64));
        Ok((added, removed))
    })
    .await?;
    let _reservation = crate::quota::reserve_project(&state.db, &state.storage, project_id, added, removed).await??;

    let staging = Staging::new(&state.storage)?;
    let pairs: Vec<(String, String)> =
        plan.writes.iter().filter_map(|p| remote.get(p).map(|s| (p.clone(), s.clone()))).collect();
    let sizes = download(gh, owner, repo, &pairs, &staging).await?;
    // What was typed during the download counts as well.
    save_open.await;
    let local = on_disk(state, project_id, local_shas).await?;
    let conflicts = all_conflicts(&plan_merge(&base, &remote, &local), &local);
    if !conflicts.is_empty() {
        return Ok(MergePull { file_count: 0, changes: vec![], conflicts });
    }

    let (writes, deletes) = (plan.writes.clone(), plan.deletes.clone());
    let (skipped, changes, removed_dirs) = on_disk(state, project_id, move |st, pid| {
        // The old and new texts are read before anything is applied.
        let mut written: Vec<(String, Option<String>, String)> = Vec::new();
        for p in writes.iter().filter(|p| is_text_path(p)) {
            let old = read_old_text(st, pid, p)?;
            let bytes = std::fs::read(staging.file_path(p)?)?;
            written.push((p.clone(), old, String::from_utf8_lossy(&bytes).into_owned()));
        }
        let mut deleted: Vec<FileChange> = Vec::new();
        for p in deletes.iter().filter(|p| is_text_path(p)) {
            if let Some(old) = read_old_text(st, pid, p)? {
                deleted.push(FileChange {
                    path: p.clone(),
                    diff_type: DiffType::Delete,
                    old_content: Some(old),
                    new_content: None,
                });
            }
        }
        let skipped = apply_files(st, pid, &staging, &writes, &deletes)?;
        let mut changes: Vec<FileChange> = written
            .into_iter()
            .filter(|(p, old, new)| !skipped.contains(p) && old.as_ref() != Some(new))
            .map(|(path, old, new)| FileChange {
                path,
                diff_type: if old.is_some() { DiffType::Modify } else { DiffType::Create },
                old_content: old,
                new_content: Some(new),
            })
            .collect();
        changes.extend(deleted);
        let root = st.project_dir(pid)?;
        let removed_dirs: BTreeSet<String> = deletes
            .iter()
            .flat_map(|p| parent_paths(p))
            .filter(|dir| !root.join(dir).is_dir())
            .map(String::from)
            .collect();
        Ok((skipped, changes, removed_dirs))
    })
    .await?;

    let rows: Vec<(String, i64)> = plan
        .writes
        .iter()
        .filter(|p| !skipped.contains(*p))
        .map(|p| (p.clone(), sizes.get(p).copied().unwrap_or(0) as i64))
        .collect();
    let file_count = rows.len() + plan.deletes.len();
    let pid = project_id.to_string();
    state
        .db
        .call(move |c| {
            let tx = c.transaction()?;
            for path in plan.deletes.into_iter().chain(removed_dirs) {
                tx.execute("DELETE FROM project_files WHERE project_id = ?1 AND path = ?2", params![pid, path])?;
            }
            for (path, size) in rows {
                tx.execute(
                    "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) VALUES (?1, ?2, ?3, 0, ?4) \
                     ON CONFLICT(project_id, path) DO UPDATE SET size_bytes = excluded.size_bytes, is_directory = 0",
                    params![nanoid::nanoid!(), pid, path, size],
                )?;
            }
            for dir in new_dirs {
                tx.execute(
                    "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) VALUES (?1, ?2, ?3, 1, 0) \
                     ON CONFLICT(project_id, path) DO NOTHING",
                    params![nanoid::nanoid!(), pid, dir],
                )?;
            }
            tx.commit()?;
            Ok(())
        })
        .await?;

    Ok(MergePull { file_count, changes, conflicts: skipped })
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
    let json = serde_json::to_string(items).unwrap_or_default();
    crate::security::hex(&Sha256::digest(json.as_bytes()))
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
    let remote: HashMap<String, String> = tree_items(&head_tree)?.0.into_iter().collect();
    let base: Option<HashMap<String, String>> = match last_sync {
        Some(sha) => match gh.get_tree(owner, repo, sha, "true").await {
            Ok(t) => Some(HashMap::from_iter(tree_items(&t)?.0)),
            Err(_) => None,
        },
        None => None,
    };
    let local: BTreeMap<String, String> = on_disk(state, project_id, local_shas).await?.into_iter().collect();
    let mut rows: Vec<(String, String, String)> = Vec::new();
    for (path, sha) in local {
        let synced = base.as_ref().is_some_and(|b| b.get(&path) == Some(&sha));
        if synced || remote.get(&path) == Some(&sha) {
            continue;
        }
        let action = if remote.contains_key(&path) { "update" } else { "delete" };
        rows.push((path, action.to_string(), sha));
    }
    let items = rows.iter().map(|(path, action, _)| json!({ "path": path, "action": action })).collect();
    Ok(Unpushed { items, token: unpushed_token(&rows) })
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
        if remote_blobs.get(&file.path) == Some(&git_blob_sha(&content)) {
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
    use std::future::ready;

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

        let n = full_import(&st, &gh, "o", "r", "c1", pid, None).await.unwrap();
        assert_eq!(n, 3);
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
        full_import(&st, &gh, "o", "r", &c1, pid, None).await.unwrap();
        st.storage.write_file(pid, "a.typ", b"LOCAL").unwrap();
        st.storage.write_file(pid, "mine.typ", b"mine").unwrap();
        let before = files(&st, pid).await;
        let c2 = fake.commit("main", &[("a.typ", b"A2"), ("b.typ", b"B2")]);
        fake.fail("GET", &format!("/git/blobs/{}", git_blob_sha(b"B2")), 404, "Blob gone");
        assert!(full_import(&st, &gh, "o", "r", &c2, pid, None).await.is_err());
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
        let n = full_import(&st, &gh, "o", "r", &c1, pid, None).await.unwrap();
        assert_eq!(n, 2);
        assert_eq!(std::fs::metadata(&path).unwrap().ino(), ino);
    }

    /// D-511: what a full pull replaces or removes is in the history; what it leaves alone is not.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_full_pull_records_the_texts_it_replaces_and_removes() {
        let _g = crate::history::test_lock();
        let tmp = tempfile::tempdir().unwrap();
        let (st, fake, gh) = fake_state(tmp.path()).await;
        st.db
            .call(|c| {
                Ok(c.execute_batch(
                    "INSERT INTO users (id, auth_provider_id, display_name) VALUES ('u', 'u', 'U'); \
                     INSERT INTO projects (id, name, owner_id) VALUES ('p1', 'P', 'u')",
                )?)
            })
            .await
            .unwrap();
        for (path, bytes) in [("a.typ", &b"mine\n"[..]), ("same.typ", b"same\n"), ("only/here.tex", b"local\n"), ("latin.tex", b"caf\xe9\n"), ("x.png", b"\xff1")] {
            st.storage.write_file("p1", path, bytes).unwrap();
        }
        let c1 = fake.commit("main", &[("a.typ", b"theirs\n"), ("same.typ", b"same\n"), ("new.typ", b"new\n"), ("x.png", b"\xff2")]);
        let guard = Arc::new(st.project_locks.lock("p1").await);
        full_import(&st, &gh, "o", "r", &c1, "p1", Some((&guard, "u", "Pulled"))).await.unwrap();
        let (rows, texts) = st
            .db
            .call(|c| {
                let sql = "SELECT f.file_path, f.diff_type, h.summary, h.source, h.user_id FROM edit_history_files f \
                           JOIN edit_history h ON h.id = f.history_id ORDER BY f.rowid";
                let mut st = c.prepare(sql)?;
                let row = |r: &rusqlite::Row<'_>| (0..5).map(|i| r.get(i)).collect::<Result<Vec<String>, _>>();
                let rows = st.query_map([], row)?.collect::<Result<Vec<_>, _>>()?;
                Ok((rows, crate::history::kept_texts(c)))
            })
            .await
            .unwrap();
        let text = |t: &str| Some(t.to_owned());
        assert_eq!(texts, [(None, None), (text("local\n"), None), (text("mine\n"), text("theirs\n")), (None, text("new\n"))]);
        let row = |path: &str, kind: &str| [path, kind, "Pulled 4 changed files from GitHub (large change, 1 KiB not kept)", "github_pull", "u"].map(String::from).to_vec();
        assert_eq!(rows, [row("latin.tex", "delete"), row("only/here.tex", "delete"), row("a.typ", "modify"), row("new.typ", "create")]);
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
        full_import(&st, &gh, "o", "r", &c1, pid, None).await.unwrap();
        st.storage.write_file(pid, "notes.md", b"N local").unwrap();
        st.storage.write_file(pid, "scratch.typ", b"s").unwrap();
        let c2 = fake.commit("main", &[("a.typ", b"A2"), ("notes.md", b"N"), ("new.typ", b"NEW")]);
        let before = blob_gets(&fake);
        let m = merge_pull(&st, &gh, "o", "r", (&c1, &c2), pid, ready(())).await.unwrap();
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
        full_import(&st, &gh, "o", "r", &c1, pid, None).await.unwrap();
        st.storage.write_file(pid, "a.typ", b"A mine").unwrap();
        st.storage.write_file(pid, "d.typ", b"D mine").unwrap();
        st.storage.write_file(pid, "dir", b"a file").unwrap();
        let c2 = fake.commit("main", &[("a.typ", b"A theirs"), ("dir/x.typ", b"X")]);
        let m = merge_pull(&st, &gh, "o", "r", (&c1, &c2), pid, ready(())).await.unwrap();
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
        full_import(&st, &gh, "o", "r", &c1, pid, None).await.unwrap();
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
        full_import(&st, &gh, "o", "r", &c1, pid, None).await.unwrap();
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
        full_import(&st, &gh, "o", "r", &c1, pid, None).await.unwrap();
        st.storage.write_file(pid, "b.typ", b"B local").unwrap();
        let c2 = fake.commit("main", &[("a.typ", b"A2"), ("b.typ", b"B2")]);
        let before = blob_gets(&fake);
        let m = merge_pull(&st, &gh, "o", "r", (&c1, &c2), pid, ready(())).await.unwrap();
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
        full_import(&st, &gh, "o", "r", &c1, pid, None).await.unwrap();
        let c2 = fake.commit("main", &[("x", b"FILE")]);
        let m = merge_pull(&st, &gh, "o", "r", (&c1, &c2), pid, ready(())).await.unwrap();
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
        full_import(&st, &gh, "o", "r", &c1, pid, None).await.unwrap();
        st.storage.create_dir(pid, "e.typ").unwrap();
        let c2 = fake.commit("main", &[("y/a.typ", b"A"), ("e.typ", b"E")]);
        let m = merge_pull(&st, &gh, "o", "r", (&c1, &c2), pid, ready(())).await.unwrap();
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
        full_import(&st, &gh, "o", "r", &c1, pid, None).await.unwrap();
        st.storage.write_file(pid, "docs/n.typ", b"mine").unwrap();
        let c2 = fake.commit("main", &[("a.typ", b"A2"), ("docs", b"remote file")]);
        let before = blob_gets(&fake);
        let m = merge_pull(&st, &gh, "o", "r", (&c1, &c2), pid, ready(())).await.unwrap();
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
        full_import(&st, &gh, "o", "r", &c1, pid, None).await.unwrap();
        let dir = st.storage.project_dir(pid).unwrap();
        assert_eq!(std::fs::read(dir.join("appendix/a.typ")).unwrap(), b"A");
    }
}
