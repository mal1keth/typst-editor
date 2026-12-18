//! The GitHub flows that write project files (import, pull, auto-pull, push). Each runs in its own
//! spawned task so a dropped HTTP handler never cancels a half-done sync (disk and DB stay in step).

use std::collections::HashMap;
use std::future::Future;

use axum::http::{HeaderMap, StatusCode};
use base64::Engine;
use futures_util::stream::{StreamExt, TryStreamExt};
use rusqlite::params;
use serde_json::{json, Value};

use super::github::{app_msg, client, not_connected, ref_sha, set_sync, str_of, tree_blobs, user_token, Repo};
use crate::error::AppError;
use crate::github::push_line_endings::{is_text_path, match_remote_line_endings, PushFile};
use crate::github::sync::{full_import, incremental_pull, plan_push};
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
) -> Result<Value, AppError> {
    spawned(async move {
        let r = Repo::parse(&full);
        let gh = client(&state, &token);
        let repo = r.repo()?;
        let sha = ref_sha(&gh.get_ref(&r.owner, repo, &format!("heads/{branch}")).await?)?;
        // D-301: flush, import and reload under one guard (shared with the flush, D-095).
        let guard = std::sync::Arc::new(state.project_locks.lock(&project_id).await);
        state.collab.flush_locked(&guard, &project_id, None).await;
        let imported = full_import(&state, &gh, &r.owner, repo, &sha, &project_id).await;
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
    let imported = match &local {
        Some(old) => incremental_pull(state, gh, &r.owner, repo, old, &remote, project_id).await,
        None => full_import(state, gh, &r.owner, repo, &remote, project_id).await,
    };
    // D-319: a pull that succeeded reloads the open documents (D-300); one that failed half-way
    // has them write their live text back, so open tabs never change.
    if imported.is_ok() {
        state.collab.reload_locked(&guard, project_id, None).await;
    } else {
        state.collab.rewrite_locked(&guard, project_id, None).await;
    }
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
    set_sync(state, project_id, &remote).await.map_err(am)?;
    Ok(json!({ "pulled": true, "commitSha": remote, "fileCount": file_count }))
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

pub(super) async fn run_push(
    state: AppState,
    user_id: String,
    project_id: String,
    full: String,
    branch: String,
    last_sync: Option<String>,
    message: String,
) -> Result<Value, AppError> {
    spawned(async move {
        // The push reads files from disk: save open documents first.
        state.collab.flush_project(&project_id).await;
        let token = user_token(&state, &user_id).await?.ok_or_else(not_connected)?;
        let r = Repo::parse(&full);
        let gh = client(&state, &token);
        let _guard = state.project_locks.lock(&project_id).await;
        match push_inner(&state, &gh, &r, &branch, last_sync, &project_id, &message).await {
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
    message: &str,
) -> Result<Value, PushErr> {
    let repo = r.repo()?;
    let owner = r.owner.as_str();
    let parent = ref_sha(&gh.get_ref(owner, repo, &format!("heads/{branch}")).await?)?;
    if let Some(local) = last_sync.filter(|l| *l != parent) {
        return Err(PushErr::App(AppError::Json {
            status: StatusCode::CONFLICT,
            body: json!({ "error": "Remote has new commits. Pull first.", "localSha": local, "remoteSha": parent }),
            headers: HeaderMap::new(),
        }));
    }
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
    gh.update_ref(owner, repo, &format!("heads/{branch}"), &commit_sha).await?;
    set_sync(state, project_id, &commit_sha).await?;
    let mut out = json!({
        "ok": true,
        "commitSha": commit_sha,
        "changedFiles": changed_count,
        "deletedFiles": plan.deleted.len(),
    });
    if !plan.skipped.is_empty() {
        out["skippedFiles"] = json!(plan.skipped);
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
        let project_id = nanoid::nanoid!();
        let project_name = if truthy(field(&body, "projectName")?) {
            opt_str(&body, "projectName")?.unwrap_or(repo).to_string()
        } else {
            repo.to_string()
        };
        let (pid, name, uid, mf, f, b) =
            (project_id.clone(), project_name.clone(), user_id, main_file.clone(), full, branch);
        state
            .db
            .call(move |c| {
                c.execute(
                    "INSERT INTO projects (id, name, owner_id, main_file, github_repo_full_name, github_branch) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![pid, name, uid, mf, f, b],
                )?;
                Ok(())
            })
            .await?;
        let _guard = state.project_locks.lock(&project_id).await;
        // No history for the initial import: it is the baseline.
        let (file_count, _) = full_import(&state, &gh, &r.owner, repo, &sha, &project_id).await?;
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
}
