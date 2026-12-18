//! The GitHub flows that write project files (import, pull, auto-pull, push). Each runs in its own
//! spawned task so a dropped HTTP handler never cancels a half-done sync (disk and DB stay in step).

use std::collections::HashMap;
use std::future::Future;

use axum::http::{HeaderMap, StatusCode};
use base64::Engine;
use futures_util::stream::{StreamExt, TryStreamExt};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

use super::github::{
    app_msg, check_pull_quota, client, not_connected, ref_sha, set_sync, str_of, tree_blob_bytes, tree_blobs, user_token,
    PullExpect, Repo,
};
use crate::error::AppError;
use crate::github::push_line_endings::{is_text_path, match_remote_line_endings, PushFile};
use crate::github::sync::{full_import, merge_pull, plan_push, unpushed_before_pull};
use crate::github::{GithubClient, GithubError};
use crate::history::{record_edit, EditSource, RecordEdit};
use crate::http::json::{field, js_trim, opt_str, truthy};
use crate::state::AppState;

/// Run `f` to completion on its own task; a JoinError (panic) is a 500.
async fn spawned<T, F>(f: F) -> Result<T, AppError>
where
    T: Send + 'static,
    F: Future<Output = Result<T, AppError>> + Send + 'static,
{
    tokio::spawn(f).await.map_err(AppError::internal)?
}

pub(super) async fn run_pull(
    state: AppState,
    user_id: String,
    project_id: String,
    full: String,
    branch: String,
    token: String,
    expect: PullExpect,
) -> Result<Value, AppError> {
    spawned(async move {
        let r = Repo::parse(&full);
        let gh = client(&state, &token);
        let repo = r.repo()?;
        let sha = ref_sha(&gh.get_ref(&r.owner, repo, &format!("heads/{branch}")).await?)?;
        if expect.remote_sha.as_ref().is_some_and(|e| *e != sha) {
            return Err(AppError::Json {
                status: StatusCode::CONFLICT,
                body: json!({"error": "The repository changed since the preview", "remoteSha": sha}),
                headers: HeaderMap::new(),
            });
        }
        // D-301: flush, import and reload under one guard (shared with the flush, D-095).
        let guard = std::sync::Arc::new(state.project_locks.lock(&project_id).await);
        state.collab.flush_locked(&guard, &project_id, None).await;
        // D-415.1: re-read the head and the local files under the guard; nothing is written yet.
        let conflict = |msg: &str, head: &str| AppError::Json {
            status: StatusCode::CONFLICT,
            body: json!({"error": msg, "remoteSha": head}),
            headers: HeaderMap::new(),
        };
        let head = ref_sha(&gh.get_ref(&r.owner, repo, &format!("heads/{branch}")).await?)?;
        if head != sha {
            return Err(conflict("The repository changed since the preview", &head));
        }
        if let Some(want) = &expect.local {
            let pid = project_id.clone();
            let last_sync: Option<String> = state
                .db
                .call(move |c| {
                    Ok(c.query_row("SELECT github_last_sync_sha FROM projects WHERE id = ?1", [&pid], |r| r.get(0))?)
                })
                .await?;
            let last_sync = last_sync.filter(|s| !s.is_empty());
            let u = unpushed_before_pull(&state, &gh, &r.owner, repo, last_sync.as_deref(), &head, &project_id).await?;
            if u.token != *want {
                return Err(conflict("Your files changed since the preview", &head));
            }
        }
        // D-444.6: reserve the quota under the guard, after the checks above and before anything is
        // written; the reservation is held until the import has finished. A refusal writes nothing.
        let tree = gh.get_tree(&r.owner, repo, &sha, "true").await?;
        let reservation = check_pull_quota(&state, &project_id, &tree).await?;
        let imported = full_import(&state, &gh, &r.owner, repo, &sha, &project_id).await;
        drop(reservation);
        // D-319: a pull that succeeded reloads the open documents (D-300); one that failed
        // half-way has them write their live text back, so open tabs never change.
        if imported.is_ok() {
            state.collab.reload_locked(&guard, &project_id, None).await;
        } else {
            state.collab.rewrite_locked(&guard, &project_id, None).await;
        }
        let (file_count, changes) = imported?;
        state.thumbnails.notify_project_changed(&project_id);
        if !changes.is_empty() {
            let _ = record_edit(
                &state.db,
                RecordEdit {
                    project_id: project_id.clone(),
                    user_id: Some(user_id),
                    source: EditSource::GithubPull,
                    files: changes,
                    summary: Some(format!("Pulled {file_count} changed files from GitHub")),
                    new_group: false,
                },
            )
            .await;
        }
        set_sync(&state, &project_id, &sha).await?;
        Ok(json!({ "ok": true, "commitSha": sha, "fileCount": file_count }))
    })
    .await
}

/// D-410.2: the local files a pull would replace or remove that changed since the last sync.
pub(super) async fn run_pull_preview(
    state: AppState,
    project_id: String,
    full: String,
    branch: String,
    last_sync: Option<String>,
    token: String,
) -> Result<Value, AppError> {
    spawned(async move {
        let failed = |m: String| AppError::json(StatusCode::INTERNAL_SERVER_ERROR, format!("Pull preview failed: {m}"));
        let gh_msg = |e: GithubError| failed(e.data_message.filter(|m| !m.is_empty()).unwrap_or(e.message));
        state.collab.flush_project(&project_id).await;
        let r = Repo::parse(&full);
        let gh = client(&state, &token);
        let repo = r.repo().map_err(gh_msg)?;
        let head = ref_sha(&gh.get_ref(&r.owner, repo, &format!("heads/{branch}")).await.map_err(gh_msg)?).map_err(gh_msg)?;
        let unpushed = unpushed_before_pull(&state, &gh, &r.owner, repo, last_sync.as_deref(), &head, &project_id)
            .await
            .map_err(|e| failed(app_msg(&e)))?;
        Ok(json!({ "remoteSha": head, "localSha": last_sync, "unpushed": unpushed.items, "localToken": unpushed.token }))
    })
    .await
}

pub(super) async fn run_auto_pull(
    state: AppState,
    user_id: String,
    project_id: String,
    full: String,
    branch: String,
    local: Option<String>,
    token: String,
) -> Result<Value, AppError> {
    spawned(async move {
        let r = Repo::parse(&full);
        let gh = client(&state, &token);
        Ok(match auto_pull_inner(&state, &gh, &r, &branch, local, &project_id, &user_id).await {
            Ok(v) => v,
            Err(msg) => json!({ "pulled": false, "reason": "error", "error": msg }),
        })
    })
    .await
}

async fn auto_pull_inner(
    state: &AppState,
    gh: &GithubClient,
    r: &Repo,
    branch: &str,
    local: Option<String>,
    project_id: &str,
    user_id: &str,
) -> Result<Value, String> {
    let gm = |e: GithubError| e.message;
    let am = |e: AppError| app_msg(&e);
    let repo = r.repo().map_err(gm)?;
    let remote = ref_sha(&gh.get_ref(&r.owner, repo, &format!("heads/{branch}")).await.map_err(gm)?).map_err(gm)?;
    if local.as_deref() == Some(remote.as_str()) {
        return Ok(json!({ "pulled": false, "reason": "in-sync" }));
    }
    // D-301: flush, import and reload under one guard (shared with the flush, D-095).
    let guard = std::sync::Arc::new(state.project_locks.lock(project_id).await);
    state.collab.flush_locked(&guard, project_id, None).await;
    // D-446.3: merge_pull reserves from its merge plan; a full import (no earlier sync) reserves here.
    let reservation = match &local {
        Some(_) => None,
        None => {
            let tree = gh.get_tree(&r.owner, repo, &remote, "true").await.map_err(gm)?;
            match check_pull_quota(state, project_id, &tree).await {
                Ok(r) => Some(r),
                Err(e) => {
                    tracing::warn!(project_id, "auto-pull skipped by the quota: {}", app_msg(&e));
                    return Err(app_msg(&e));
                }
            }
        }
    };
    let mut conflicts: Vec<String> = Vec::new();
    let imported = match &local {
        Some(old) => match merge_pull(state, gh, &r.owner, repo, old, &remote, project_id).await {
            Ok(m) => {
                conflicts = m.conflicts;
                Ok((m.file_count, m.changes))
            }
            Err(e) => Err(e),
        },
        None => full_import(state, gh, &r.owner, repo, &remote, project_id).await,
    };
    // D-319: a pull that succeeded reloads the open documents (D-300); one that failed half-way
    // has them write their live text back, so open tabs never change.
    if imported.is_ok() {
        state.collab.reload_locked(&guard, project_id, None).await;
    } else {
        state.collab.rewrite_locked(&guard, project_id, None).await;
    }
    drop(reservation);
    let (file_count, changes) = imported.map_err(am)?;
    state.thumbnails.notify_project_changed(project_id);
    if !changes.is_empty() {
        let _ = record_edit(
            &state.db,
            RecordEdit {
                project_id: project_id.to_string(),
                user_id: Some(user_id.to_string()),
                source: EditSource::GithubPull,
                files: changes,
                summary: Some(format!("Auto-pulled {file_count} changed files from GitHub")),
                new_group: false,
            },
        )
        .await;
    }
    // D-415.2: all-or-nothing; the old sync stays while files diverge.
    if conflicts.is_empty() {
        set_sync(state, project_id, &remote).await.map_err(am)?;
        Ok(json!({ "pulled": true, "commitSha": remote, "fileCount": file_count }))
    } else {
        Ok(json!({ "pulled": false, "reason": "diverged", "conflicts": conflicts }))
    }
}

enum PushErr {
    /// Answered as is (the 409 and the 400 are returned from inside the try block).
    App(AppError),
    /// Anything that failed inside the try block: 500 "Push failed: ...".
    Gh(GithubError),
}

impl From<GithubError> for PushErr {
    fn from(e: GithubError) -> Self {
        PushErr::Gh(e)
    }
}

impl From<AppError> for PushErr {
    fn from(e: AppError) -> Self {
        PushErr::Gh(GithubError { status: None, message: app_msg(&e), data_message: None })
    }
}

pub(super) struct PushRequest {
    pub message: String,
    pub new_branch: Option<String>,
    pub open_pull_request: bool,
}

/// A branch name a push may create (D-412): conservative subset of git's ref rules.
pub(super) fn valid_branch_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'/'))
        && !name.starts_with(['/', '-', '.'])
        && !name.ends_with(['/', '.'])
        && !name.ends_with(".lock")
        && !name.contains("..")
        && !name.contains("//")
        && !name.contains("/.")
        && name != "HEAD"
}

pub(super) async fn run_push(
    state: AppState,
    user_id: String,
    project_id: String,
    full: String,
    branch: String,
    last_sync: Option<String>,
    req: PushRequest,
) -> Result<Value, AppError> {
    spawned(async move {
        // The push reads files from disk: save open documents first.
        state.collab.flush_project(&project_id).await;
        let token = user_token(&state, &user_id).await?.ok_or_else(not_connected)?;
        let r = Repo::parse(&full);
        let gh = client(&state, &token);
        let _guard = state.project_locks.lock(&project_id).await;
        match push_inner(&state, &gh, &r, &branch, last_sync, &project_id, &req).await {
            Ok(v) => Ok(v),
            Err(PushErr::App(e)) => Err(e),
            Err(PushErr::Gh(e)) => {
                let msg = e.data_message.filter(|m| !m.is_empty()).unwrap_or(e.message);
                Err(AppError::json(StatusCode::INTERNAL_SERVER_ERROR, format!("Push failed: {msg}")))
            }
        }
    })
    .await
}

/// The commit message of a push body, trimmed; empty is a 400.
pub(super) fn push_message(body: &Value) -> Result<String, AppError> {
    let message = js_trim(opt_str(body, "commitMessage")?.unwrap_or("")).to_string();
    if message.is_empty() {
        return Err(AppError::json(StatusCode::BAD_REQUEST, "Commit message required"));
    }
    Ok(message)
}

#[allow(clippy::result_large_err)] // AppError is large; boxing would touch every caller
async fn push_inner(
    state: &AppState,
    gh: &GithubClient,
    r: &Repo,
    branch: &str,
    last_sync: Option<String>,
    project_id: &str,
    req: &PushRequest,
) -> Result<Value, PushErr> {
    let message = req.message.as_str();
    let new_branch = req.new_branch.as_deref();
    let repo = r.repo()?;
    let owner = r.owner.as_str();
    let head = ref_sha(&gh.get_ref(owner, repo, &format!("heads/{branch}")).await?)?;
    let parent = if let Some(nb) = new_branch {
        match gh.get_ref(owner, repo, &format!("heads/{nb}")).await {
            Ok(_) => {
                return Err(PushErr::App(AppError::Json {
                    status: StatusCode::CONFLICT,
                    body: json!({ "error": "Branch already exists", "branch": nb }),
                    headers: HeaderMap::new(),
                }))
            }
            Err(e) if e.status == Some(404) => {}
            Err(e) => return Err(PushErr::Gh(e)),
        }
        last_sync.unwrap_or_else(|| head.clone())
    } else {
        match last_sync {
            None => {
                // D-415.3
                return Err(PushErr::App(AppError::Json {
                    status: StatusCode::CONFLICT,
                    body: json!({
                        "error": "This project has not been pulled from GitHub yet. Pull first, or push to a new branch.",
                        "localSha": null,
                        "remoteSha": head
                    }),
                    headers: HeaderMap::new(),
                }));
            }
            Some(local) if local != head => {
                return Err(PushErr::App(AppError::Json {
                    status: StatusCode::CONFLICT,
                    body: json!({ "error": "Remote has new commits. Pull first.", "localSha": local, "remoteSha": head }),
                    headers: HeaderMap::new(),
                }));
            }
            Some(_) => {}
        }
        head
    };
    let parent_commit = gh.get_commit(owner, repo, &parent).await?;
    let base_tree = parent_commit
        .get("tree")
        .and_then(|t| str_of(t, "sha"))
        .ok_or_else(|| GithubError { status: None, message: "Cannot read properties of undefined (reading 'sha')".into(), data_message: None })?
        .to_string();
    let remote_tree = gh.get_tree(owner, repo, &base_tree, "1").await?;
    let remote: HashMap<String, String> = tree_blobs(&remote_tree).into_iter().collect();

    let (st, pid, rb) = (state.storage.clone(), project_id.to_string(), remote.clone());
    let plan = tokio::task::spawn_blocking(move || plan_push(&st, &pid, &rb))
        .await
        .map_err(AppError::internal)??;

    // The changed files' bytes, read once (github.ts reads them while planning); a file gone
    // since the plan is not pushed.
    let (st, pid, paths) =
        (state.storage.clone(), project_id.to_string(), plan.changed.iter().map(|f| f.path.clone()).collect::<Vec<_>>());
    let changed: Vec<PushFile> = tokio::task::spawn_blocking(move || {
        let mut out = Vec::with_capacity(paths.len());
        for path in paths {
            if let Some(content) = st.read_bytes(&pid, &path)? {
                out.push(PushFile { path, content });
            }
        }
        Ok::<_, AppError>(out)
    })
    .await
    .map_err(AppError::internal)??;
    // D-905: restore the CRLF style of files whose remote copy is CRLF.
    let to_push = match_remote_line_endings(
        changed,
        &remote,
        |sha| async move {
            let blob = gh.get_blob(owner, repo, &sha).await.map_err(|e| e.status.map_or("Error".to_string(), |s| s.to_string()))?;
            let b64 = blob.get("content").and_then(|c| c.as_str()).unwrap_or("");
            let cleaned: String = b64.chars().filter(|c| !c.is_whitespace()).collect();
            base64::engine::general_purpose::STANDARD
                .decode(cleaned.as_bytes())
                .map_err(|_| "Error".to_string())
        },
        is_text_path,
    )
    .await;

    if to_push.is_empty() && plan.deleted.is_empty() {
        return Err(PushErr::App(AppError::json(StatusCode::BAD_REQUEST, "Nothing to push — all files match remote.")));
    }

    let changed_count = to_push.len();
    let entries: Vec<Value> = futures_util::stream::iter(to_push)
        .map(|file| async move {
            let b64 = base64::engine::general_purpose::STANDARD.encode(&file.content);
            let blob = gh.create_blob(owner, repo, &b64).await?;
            Ok::<_, PushErr>(json!({ "path": file.path, "mode": "100644", "type": "blob", "sha": blob.get("sha") }))
        })
        .buffered(5)
        .try_collect()
        .await?;
    let mut tree_entries: Vec<Value> = entries;
    for dp in &plan.deleted {
        tree_entries.push(json!({ "path": dp, "mode": "100644", "type": "blob", "sha": null }));
    }
    let tree = gh.create_tree(owner, repo, Value::Array(tree_entries), &base_tree).await?;
    let tree_sha = str_of(&tree, "sha").unwrap_or("").to_string();
    let commit = gh.create_commit(owner, repo, message, &tree_sha, std::slice::from_ref(&parent)).await?;
    let commit_sha = str_of(&commit, "sha").unwrap_or("").to_string();
    if let Some(nb) = new_branch {
        gh.create_ref(owner, repo, &format!("refs/heads/{nb}"), &commit_sha).await?;
    } else {
        gh.update_ref(owner, repo, &format!("heads/{branch}"), &commit_sha).await?;
        set_sync(state, project_id, &commit_sha).await?;
    }
    let mut out = json!({
        "ok": true,
        "commitSha": commit_sha,
        "changedFiles": changed_count,
        "deletedFiles": plan.deleted.len(),
    });
    if !plan.skipped.is_empty() {
        out["skippedFiles"] = json!(plan.skipped);
    }
    if let Some(nb) = new_branch {
        out["branch"] = json!(nb);
        if req.open_pull_request {
            let title: String = message.lines().next().unwrap_or("").chars().take(256).collect();
            match gh.create_pull(owner, repo, &title, nb, branch, "Pushed from Typst Editor.").await {
                Ok(pr) => {
                    out["pullRequestUrl"] = pr.get("html_url").cloned().unwrap_or(Value::Null);
                    out["pullRequestNumber"] = pr.get("number").cloned().unwrap_or(Value::Null);
                }
                Err(e) => {
                    out["pullRequestError"] = json!(e.data_message.filter(|m| !m.is_empty()).unwrap_or(e.message));
                }
            }
        }
    }
    Ok(out)
}

/// POST /import after the auth, input and token checks. Returns the 201 body.
pub(super) async fn run_import(state: AppState, user_id: String, token: String, body: Value) -> Result<Value, AppError> {
    spawned(async move {
        let full = opt_str(&body, "repoFullName")?.unwrap_or("").to_string();
        let r = Repo::parse(&full);
        let gh = client(&state, &token);
        let repo_data = match r.repo() {
            Ok(repo) => gh.get_repo(&r.owner, repo).await.ok(),
            Err(_) => None,
        };
        let Some(repo_data) = repo_data else {
            return Err(AppError::json(StatusCode::FORBIDDEN, "Cannot access repository"));
        };
        let repo = r.repo()?;
        let branch = if truthy(field(&body, "branch")?) {
            opt_str(&body, "branch")?.unwrap_or("main").to_string()
        } else {
            str_of(&repo_data, "default_branch").filter(|b| !b.is_empty()).unwrap_or("main").to_string()
        };
        let sha = ref_sha(&gh.get_ref(&r.owner, repo, &format!("heads/{branch}")).await?)?;
        let tree = gh.get_tree(&r.owner, repo, &sha, "true").await?;
        let typ: Vec<String> = tree_blobs(&tree).into_iter().map(|(p, _)| p).filter(|p| p.ends_with(".typ")).collect();
        let main_file =
            if typ.is_empty() || typ.iter().any(|p| p == "main.typ") { "main.typ".to_string() } else { typ[0].clone() };
        let reservation = match crate::quota::reserve(&state.db, &state.storage, &user_id, tree_blob_bytes(&tree)).await? {
            Ok(r) => r,
            Err(refusal) => return Err(refusal.into_error()),
        };
        let project_id = nanoid::nanoid!();
        let project_name = if truthy(field(&body, "projectName")?) {
            opt_str(&body, "projectName")?.unwrap_or(repo).to_string()
        } else {
            repo.to_string()
        };
        let (pid, name, uid, mf, f, b) =
            (project_id.clone(), project_name.clone(), user_id, main_file.clone(), full, branch);
        let max_projects = state.storage.quota().max_projects();
        let refused = state
            .db
            .call(move |c| {
                // D-444.9: the project count runs in the transaction that inserts the row.
                let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                if max_projects > 0 {
                    let provider: Option<String> = tx
                        .query_row("SELECT auth_provider FROM users WHERE id = ?1", [&uid], |r| r.get(0))
                        .optional()?;
                    let count: i64 = tx.query_row(
                        "SELECT COUNT(*) FROM projects WHERE owner_id = ?1 AND is_template = 0",
                        [&uid],
                        |r| r.get(0),
                    )?;
                    if provider.as_deref() != Some("guest") && (count.max(0) as u64).saturating_add(1) > max_projects {
                        return Ok(Some(crate::quota::Refusal::ProjectLimit { limit: max_projects }));
                    }
                }
                tx.execute(
                    "INSERT INTO projects (id, name, owner_id, main_file, github_repo_full_name, github_branch) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![pid, name, uid, mf, f, b],
                )?;
                tx.commit()?;
                Ok(None)
            })
            .await?;
        if let Some(refusal) = refused {
            return Err(refusal.into_error());
        }
        let _guard = state.project_locks.lock(&project_id).await;
        // No history for the initial import: it is the baseline.
        let (file_count, _) = full_import(&state, &gh, &r.owner, repo, &sha, &project_id).await?;
        drop(reservation);
        let (pid, sha2) = (project_id.clone(), sha);
        state
            .db
            .call(move |c| {
                c.execute("UPDATE projects SET github_last_sync_sha = ?1 WHERE id = ?2", params![sha2, pid])?;
                Ok(())
            })
            .await?;
        Ok(json!({
            "ok": true,
            "projectId": project_id,
            "projectName": project_name,
            "fileCount": file_count,
            "typFileCount": typ.len(),
            "mainFile": main_file,
        }))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use axum::{http::Uri, Router};
    use base64::engine::general_purpose::STANDARD;
    use std::time::Duration;

    async fn mock() -> String {
        let app = Router::new().fallback(|uri: Uri| async move {
            let p = uri.path().to_string();
            if p.contains("/git/blobs/") {
                if p.ends_with("/b1") {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
                let body = if p.ends_with("/a1") { "A" } else { "B" };
                axum::Json(json!({"content": STANDARD.encode(body), "encoding": "base64"}))
            } else if p.contains("/git/trees/") {
                axum::Json(json!({"tree": [
                    {"path":"a.typ","type":"blob","sha":"a1"},
                    {"path":"b.typ","type":"blob","sha":"b1"},
                ]}))
            } else if p.contains("/git/ref/") {
                axum::Json(json!({"object": {"sha": "c1"}}))
            } else {
                axum::Json(json!({"default_branch": "main"}))
            }
        });
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn import_survives_a_dropped_handler() {
        let tmp = tempfile::tempdir().unwrap();
        let api = mock().await;
        let cfg = Config::from_lookup(|k| match k {
            "DATA_DIR" => Some(tmp.path().to_string_lossy().into_owned()),
            "GITHUB_API_URL" => Some(api.clone()),
            _ => None,
        })
        .unwrap();
        let state = AppState::new(cfg).unwrap();
        state
            .db
            .call(|c| {
                c.execute(
                    "INSERT INTO users (id, auth_provider_id, display_name) VALUES ('u1', 'p', 'U')",
                    [],
                )?;
                Ok(())
            })
            .await
            .unwrap();
        let body = json!({ "repoFullName": "o/r" });
        // The "handler" is dropped by the timeout while the slow second file is still in flight.
        let res = tokio::time::timeout(
            Duration::from_millis(200),
            run_import(state.clone(), "u1".into(), "tok".into(), body),
        )
        .await;
        assert!(res.is_err(), "the call must still be running when it is dropped");
        tokio::time::sleep(Duration::from_millis(1200)).await;
        let (pid, sha): (String, Option<String>) = state
            .db
            .call(|c| {
                Ok(c.query_row("SELECT id, github_last_sync_sha FROM projects", [], |r| Ok((r.get(0)?, r.get(1)?)))?)
            })
            .await
            .unwrap();
        assert_eq!(sha.as_deref(), Some("c1"));
        assert_eq!(state.storage.read_text(&pid, "a.typ").unwrap().as_deref(), Some("A"));
        assert_eq!(state.storage.read_text(&pid, "b.typ").unwrap().as_deref(), Some("B"));
    }

    async fn push_state(fake: &crate::github::fake::FakeGithub, tmp: &std::path::Path) -> AppState {
        let cfg = Config::from_lookup(|k| match k {
            "DATA_DIR" => Some(tmp.to_string_lossy().into_owned()),
            "GITHUB_API_URL" => Some(fake.url.clone()),
            _ => None,
        })
        .unwrap();
        let state = AppState::new(cfg).unwrap();
        state
            .db
            .call(|c| {
                c.execute(
                    "INSERT INTO users (id, auth_provider_id, display_name, github_access_token) VALUES ('u1', 'p', 'U', 'tok')",
                    [],
                )?;
                c.execute(
                    "INSERT INTO projects (id, name, owner_id, github_repo_full_name, github_branch) VALUES ('p1', 'P', 'u1', 'o/r', 'main')",
                    [],
                )?;
                Ok(())
            })
            .await
            .unwrap();
        state
    }

    fn req(branch: Option<&str>, pr: bool) -> PushRequest {
        PushRequest { message: "Edit things\nmore".into(), new_branch: branch.map(String::from), open_pull_request: pr }
    }

    /// The fake's main sits at c2 (moved); the last sync was c1. Returns (c1, c2).
    async fn moved(fake: &crate::github::fake::FakeGithub, state: &AppState) -> (String, String) {
        let c1 = fake.commit("main", &[("a.typ", b"one")]);
        let c2 = fake.commit("main", &[("a.typ", b"one"), ("b.typ", b"theirs")]);
        let c1b = c1.clone();
        state
            .db
            .call(move |c| {
                c.execute("UPDATE projects SET github_last_sync_sha = ?1 WHERE id = 'p1'", [&c1b])?;
                Ok(())
            })
            .await
            .unwrap();
        state.storage.write_file("p1", "a.typ", b"mine").unwrap();
        (c1, c2)
    }

    async fn push(state: &AppState, r: PushRequest) -> Result<Value, AppError> {
        run_push(state.clone(), "u1".into(), "p1".into(), "o/r".into(), "main".into(), last_sync_of(state).await, r).await
    }

    async fn last_sync_of(state: &AppState) -> Option<String> {
        state
            .db
            .call(|c| Ok(c.query_row("SELECT github_last_sync_sha FROM projects WHERE id = 'p1'", [], |r| r.get(0))?))
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn push_to_new_branch_parents_on_last_sync() {
        let fake = crate::github::fake::FakeGithub::start().await;
        let tmp = tempfile::tempdir().unwrap();
        let state = push_state(&fake, tmp.path()).await;
        let (c1, _c2) = moved(&fake, &state).await;
        let body = push(&state, req(Some("feat/x"), false)).await.unwrap();
        assert_eq!(body["branch"], "feat/x");
        assert_eq!(body["ok"], true);
        let commits = fake.created_commits();
        assert_eq!(commits.len(), 1);
        assert_eq!(commits[0]["parents"], json!([c1]));
        assert_eq!(fake.created_trees()[0]["base_tree"], json!(fake.tree_of(&c1)));
        let sha = commits[0]["sha"].as_str().unwrap().to_string();
        assert_eq!(fake.created_refs(), vec![("refs/heads/feat/x".to_string(), sha)]);
        assert!(fake.ref_updates().is_empty());
        assert_eq!(last_sync_of(&state).await.as_deref(), Some(c1.as_str()));
        assert!(body.get("pullRequestUrl").is_none());
    }

    #[tokio::test]
    async fn push_to_new_branch_opens_a_pull_request() {
        let fake = crate::github::fake::FakeGithub::start().await;
        let tmp = tempfile::tempdir().unwrap();
        let state = push_state(&fake, tmp.path()).await;
        moved(&fake, &state).await;
        let body = push(&state, req(Some("feat/y"), true)).await.unwrap();
        let pulls = fake.pulls();
        assert_eq!(pulls.len(), 1);
        assert_eq!(pulls[0]["title"], "Edit things");
        assert_eq!(pulls[0]["head"], "feat/y");
        assert_eq!(pulls[0]["base"], "main");
        assert_eq!(body["pullRequestNumber"], 1);
        assert!(body["pullRequestUrl"].as_str().unwrap().contains("/pull/1"));

        fake.fail("POST", "/pulls", 422, "Validation Failed");
        let body = push(&state, req(Some("feat/z"), true)).await.unwrap();
        assert_eq!(body["pullRequestError"], "Validation Failed");
        assert!(body.get("pullRequestUrl").is_none());
        assert!(fake.branch_sha("feat/z").is_some());
    }

    #[tokio::test]
    async fn push_to_an_existing_branch_is_a_conflict() {
        let fake = crate::github::fake::FakeGithub::start().await;
        let tmp = tempfile::tempdir().unwrap();
        let state = push_state(&fake, tmp.path()).await;
        moved(&fake, &state).await;
        match push(&state, req(Some("main"), false)).await {
            Err(AppError::Json { status, body, .. }) => {
                assert_eq!(status, StatusCode::CONFLICT);
                assert_eq!(body, json!({"error": "Branch already exists", "branch": "main"}));
            }
            _ => panic!("expected a 409"),
        }
        assert!(fake.created_blobs().is_empty());
    }

    #[tokio::test]
    async fn push_without_new_branch_still_conflicts() {
        let fake = crate::github::fake::FakeGithub::start().await;
        let tmp = tempfile::tempdir().unwrap();
        let state = push_state(&fake, tmp.path()).await;
        let (c1, c2) = moved(&fake, &state).await;
        match push(&state, req(None, false)).await {
            Err(AppError::Json { status, body, .. }) => {
                assert_eq!(status, StatusCode::CONFLICT);
                assert_eq!(
                    body,
                    json!({"error": "Remote has new commits. Pull first.", "localSha": c1, "remoteSha": c2})
                );
            }
            _ => panic!("expected a 409"),
        }
    }

    #[tokio::test]
    async fn never_synced_plain_push_is_a_conflict() {
        let fake = crate::github::fake::FakeGithub::start().await;
        let tmp = tempfile::tempdir().unwrap();
        let state = push_state(&fake, tmp.path()).await;
        let head = fake.commit("main", &[("a.typ", b"one")]);
        state.storage.write_file("p1", "a.typ", b"mine").unwrap();
        match push(&state, req(None, false)).await {
            Err(AppError::Json { status, body, .. }) => {
                assert_eq!(status, StatusCode::CONFLICT);
                assert_eq!(
                    body,
                    json!({
                        "error": "This project has not been pulled from GitHub yet. Pull first, or push to a new branch.",
                        "localSha": null,
                        "remoteSha": head
                    })
                );
            }
            _ => panic!("expected a 409"),
        }
        assert!(!fake.log().iter().any(|l| l.starts_with("POST")));
        // A new branch still works, parented on the head.
        let body = push(&state, req(Some("feat/n"), false)).await.unwrap();
        assert_eq!(body["branch"], "feat/n");
        assert_eq!(fake.created_commits()[0]["parents"], json!([head]));
    }

    async fn preview_token(state: &AppState, last_sync: Option<String>) -> String {
        let v = run_pull_preview(state.clone(), "p1".into(), "o/r".into(), "main".into(), last_sync, "tok".into())
            .await
            .unwrap();
        v["localToken"].as_str().unwrap().to_string()
    }

    async fn pull(state: &AppState, local: Option<String>) -> Result<Value, AppError> {
        run_pull(
            state.clone(),
            "u1".into(),
            "p1".into(),
            "o/r".into(),
            "main".into(),
            "tok".into(),
            PullExpect { remote_sha: None, local },
        )
        .await
    }

    #[tokio::test]
    async fn pull_checks_the_local_token_under_the_guard() {
        let fake = crate::github::fake::FakeGithub::start().await;
        let tmp = tempfile::tempdir().unwrap();
        let state = push_state(&fake, tmp.path()).await;
        let (c1, c2) = moved(&fake, &state).await;
        let token = preview_token(&state, Some(c1.clone())).await;
        // A local edit after the preview.
        state.storage.write_file("p1", "a.typ", b"edited later").unwrap();
        match pull(&state, Some(token.clone())).await {
            Err(AppError::Json { status, body, .. }) => {
                assert_eq!(status, StatusCode::CONFLICT);
                assert_eq!(body, json!({"error": "Your files changed since the preview", "remoteSha": c2}));
            }
            _ => panic!("expected a 409"),
        }
        assert_eq!(state.storage.read_text("p1", "a.typ").unwrap().as_deref(), Some("edited later"));
        assert!(state.storage.read_text("p1", "b.typ").unwrap().is_none());
        // The token shown for the current files is accepted.
        let fresh = preview_token(&state, Some(c1)).await;
        assert_ne!(fresh, token);
        let body = pull(&state, Some(fresh)).await.unwrap();
        assert_eq!(body["ok"], true);
        assert_eq!(state.storage.read_text("p1", "b.typ").unwrap().as_deref(), Some("theirs"));
    }

    #[tokio::test]
    async fn auto_pull_with_a_conflict_is_diverged_and_downloads_nothing() {
        let fake = crate::github::fake::FakeGithub::start().await;
        let tmp = tempfile::tempdir().unwrap();
        let state = push_state(&fake, tmp.path()).await;
        let (c1, _c2) = moved(&fake, &state).await; // local a.typ "mine", remote a.typ unchanged
        let c3 = fake.commit("main", &[("a.typ", b"theirs-a"), ("b.typ", b"theirs")]);
        let body = run_auto_pull(
            state.clone(),
            "u1".into(),
            "p1".into(),
            "o/r".into(),
            "main".into(),
            Some(c1.clone()),
            "tok".into(),
        )
        .await
        .unwrap();
        assert_eq!(body, json!({"pulled": false, "reason": "diverged", "conflicts": ["a.typ"]}));
        assert!(!fake.log().iter().any(|l| l.contains("/git/blobs/")));
        assert_eq!(state.storage.read_text("p1", "a.typ").unwrap().as_deref(), Some("mine"));
        assert_eq!(last_sync_of(&state).await.as_deref(), Some(c1.as_str()));
        let _ = c3;
    }

    #[test]
    fn branch_names() {
        for ok in ["main", "typst-editor/2026-12-18-1430", "feature/x_y.z"] {
            assert!(valid_branch_name(ok), "{ok}");
        }
        let long = "a".repeat(101);
        for bad in ["", "a..b", "/a", "a/", "-a", ".a", "a.", "a.lock", "a//b", "a/.b", "a b", "a~b", "HEAD", long.as_str()] {
            assert!(!valid_branch_name(bad), "{bad}");
        }
    }
}
