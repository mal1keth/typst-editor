//! GitHub routes (routes/github.ts:262-867). Router-level auth then noGuest (:25-27).

use std::collections::HashMap;

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine;
use futures_util::stream::{StreamExt, TryStreamExt};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

use crate::auth::session::{forbid_guest, require_auth, require_project_access, Session};
use crate::db::models::Permission;
use crate::error::AppError;
use crate::github::sync::{full_import as sync_full_import, incremental_pull as sync_incremental_pull, plan_push};
use crate::history::FileChange;
use crate::github::{GithubClient, GithubError};
use crate::history::{record_edit, EditSource, RecordEdit};
use crate::http::json::{field, js_trim, opt_str, truthy, JsonBody};
use crate::state::AppState;
use crate::time::now_iso;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/github/repos", get(list_repos))
        .route("/api/github/projects/{project_id}/github/link", post(link))
        .route("/api/github/projects/{project_id}/github/unlink", post(unlink))
        .route("/api/github/projects/{project_id}/github/pull", post(pull))
        .route("/api/github/projects/{project_id}/github/push", post(push))
        .route("/api/github/projects/{project_id}/github/status", get(status))
        .route("/api/github/projects/{project_id}/github/auto-pull", post(auto_pull))
        .route("/api/github/repos/{owner}/{repo}/check", get(check))
        .route("/api/github/import", post(import))
}

/// require_auth then forbid_guest, the router-level chain.
async fn authed(state: &AppState, headers: &HeaderMap) -> Result<Session, AppError> {
    let s = require_auth(state, headers).await?;
    forbid_guest(&s)?;
    Ok(s)
}

fn not_connected() -> AppError {
    AppError::json(StatusCode::BAD_REQUEST, "GitHub not connected")
}

/// users.github_access_token; empty or NULL is `None`.
async fn user_token(state: &AppState, user_id: &str) -> Result<Option<String>, AppError> {
    let uid = user_id.to_string();
    let t: Option<Option<String>> = state
        .db
        .call(move |c| {
            Ok(c.query_row("SELECT github_access_token FROM users WHERE id = ?1", [&uid], |r| r.get(0)).optional()?)
        })
        .await?;
    Ok(t.flatten().filter(|s| !s.is_empty()))
}

fn client(state: &AppState, token: &str) -> GithubClient {
    GithubClient::new(state.http.clone(), &state.config.github_api_url, token)
}

/// `full.split("/")` destructured: the first two parts. A missing repo part makes the first
/// GitHub call fail like Octokit's missing-parameter error.
struct Repo {
    owner: String,
    repo: Option<String>,
}

impl Repo {
    fn parse(full: &str) -> Repo {
        let mut it = full.split('/');
        Repo { owner: it.next().unwrap_or("").to_string(), repo: it.next().map(String::from) }
    }

    fn repo(&self) -> Result<&str, GithubError> {
        self.repo.as_deref().ok_or_else(|| GithubError {
            status: None,
            message: "Empty value for parameter 'repo': undefined".to_string(),
            data_message: None,
        })
    }
}

struct ProjectRow {
    repo_full_name: Option<String>,
    branch: Option<String>,
    last_sync_sha: Option<String>,
}

async fn project_row(state: &AppState, project_id: &str) -> Result<Option<ProjectRow>, AppError> {
    let pid = project_id.to_string();
    state
        .db
        .call(move |c| {
            Ok(c.query_row(
                "SELECT github_repo_full_name, github_branch, github_last_sync_sha FROM projects WHERE id = ?1",
                [&pid],
                |r| Ok(ProjectRow { repo_full_name: r.get(0)?, branch: r.get(1)?, last_sync_sha: r.get(2)? }),
            )
            .optional()?)
        })
        .await
}

/// A linked project's repo name (non-empty) and branch (default main).
fn linked(row: &Option<ProjectRow>) -> Option<(String, String, Option<String>)> {
    let r = row.as_ref()?;
    let full = r.repo_full_name.clone().filter(|s| !s.is_empty())?;
    let branch = r.branch.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| "main".to_string());
    Some((full, branch, r.last_sync_sha.clone().filter(|s| !s.is_empty())))
}

async fn set_sync(state: &AppState, project_id: &str, sha: &str) -> Result<(), AppError> {
    let (pid, sha) = (project_id.to_string(), sha.to_string());
    state
        .db
        .call(move |c| {
            c.execute(
                "UPDATE projects SET github_last_sync_sha = ?1, updated_at = ?2 WHERE id = ?3",
                params![sha, now_iso(), pid],
            )?;
            Ok(())
        })
        .await
}

/// github::sync's futures are not provably Send (rustc "FnOnce is not general enough" on their
/// buffer_unordered closures), so drive them on a blocking thread instead of inside the handler.
async fn off_thread<T, Fut>(f: impl FnOnce() -> Fut + Send + 'static) -> Result<T, AppError>
where
    T: Send + 'static,
    Fut: std::future::Future<Output = Result<T, AppError>>,
{
    let h = tokio::runtime::Handle::current();
    tokio::task::spawn_blocking(move || h.block_on(f())).await.map_err(AppError::internal)?
}

type Pulled = (usize, Vec<FileChange>);

async fn full_import(state: &AppState, gh: &GithubClient, owner: &str, repo: &str, sha: &str, pid: &str) -> Result<Pulled, AppError> {
    let (st, gh, o, r, sh, p) = (state.clone(), gh.clone(), owner.to_string(), repo.to_string(), sha.to_string(), pid.to_string());
    off_thread(move || async move { sync_full_import(&st, &gh, &o, &r, &sh, &p).await }).await
}

async fn incremental_pull(
    state: &AppState,
    gh: &GithubClient,
    owner: &str,
    repo: &str,
    old: &str,
    new: &str,
    pid: &str,
) -> Result<Pulled, AppError> {
    let (st, gh, o, r) = (state.clone(), gh.clone(), owner.to_string(), repo.to_string());
    let (old, new, p) = (old.to_string(), new.to_string(), pid.to_string());
    off_thread(move || async move { sync_incremental_pull(&st, &gh, &o, &r, &old, &new, &p).await }).await
}

fn str_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(|x| x.as_str())
}

fn ref_sha(r: &Value) -> Result<String, GithubError> {
    r.get("object").and_then(|o| o.get("sha")).and_then(|s| s.as_str()).map(String::from).ok_or_else(|| GithubError {
        status: None,
        message: "Cannot read properties of undefined (reading 'sha')".to_string(),
        data_message: None,
    })
}

fn app_msg(e: &AppError) -> String {
    match e {
        AppError::Internal(s) => s.clone(),
        AppError::Json { body, .. } => str_of(body, "error").unwrap_or("").to_string(),
    }
}

/// Blob paths with their shas from a git tree answer.
fn tree_blobs(tree: &Value) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for it in tree.get("tree").and_then(|t| t.as_array()).into_iter().flatten() {
        if str_of(it, "type") == Some("blob") {
            if let (Some(p), Some(s)) = (str_of(it, "path").filter(|p| !p.is_empty()), str_of(it, "sha").filter(|s| !s.is_empty())) {
                out.push((p.to_string(), s.to_string()));
            }
        }
    }
    out
}

async fn list_repos(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, AppError> {
    let s = authed(&state, &headers).await?;
    let token = user_token(&state, &s.user_id).await?.ok_or_else(not_connected)?;
    let data = client(&state, &token).list_repos().await?;
    let out: Vec<Value> = data
        .as_array()
        .ok_or_else(|| AppError::internal("repos is not an array"))?
        .iter()
        .map(|r| {
            json!({
                "fullName": r.get("full_name"),
                "name": r.get("name"),
                "owner": r.get("owner").and_then(|o| o.get("login")),
                "private": r.get("private"),
                "defaultBranch": r.get("default_branch"),
            })
        })
        .collect();
    Ok(Json(Value::Array(out)))
}

async fn link(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    JsonBody(body): JsonBody,
) -> Result<Json<Value>, AppError> {
    let s = authed(&state, &headers).await?;
    require_project_access(&state, &s, &project_id, Permission::Owner).await?;
    let token = user_token(&state, &s.user_id).await?.ok_or_else(not_connected)?;
    let full = opt_str(&body, "repoFullName")?
        .ok_or_else(|| AppError::internal("TypeError: Cannot read properties of undefined (reading 'split')"))?
        .to_string();
    let branch = if truthy(field(&body, "branch")?) {
        opt_str(&body, "branch")?.unwrap_or("main").to_string()
    } else {
        "main".to_string()
    };
    let r = Repo::parse(&full);
    let gh = client(&state, &token);
    let accessible = match r.repo() {
        Ok(repo) => gh.get_repo(&r.owner, repo).await.is_ok(),
        Err(_) => false,
    };
    if !accessible {
        return Err(AppError::json(StatusCode::FORBIDDEN, "Cannot access repository"));
    }
    let (pid, f, b) = (project_id, full.clone(), branch.clone());
    state
        .db
        .call(move |c| {
            c.execute(
                "UPDATE projects SET github_repo_full_name = ?1, github_branch = ?2, updated_at = ?3 WHERE id = ?4",
                params![f, b, now_iso(), pid],
            )?;
            Ok(())
        })
        .await?;
    Ok(Json(json!({ "ok": true, "repoFullName": full, "branch": branch })))
}

async fn unlink(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let s = authed(&state, &headers).await?;
    require_project_access(&state, &s, &project_id, Permission::Owner).await?;
    state
        .db
        .call(move |c| {
            c.execute(
                "UPDATE projects SET github_repo_full_name = NULL, github_branch = NULL, github_last_sync_sha = NULL, updated_at = ?1 WHERE id = ?2",
                params![now_iso(), project_id],
            )?;
            Ok(())
        })
        .await?;
    Ok(Json(json!({ "ok": true })))
}

async fn pull(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let s = authed(&state, &headers).await?;
    require_project_access(&state, &s, &project_id, Permission::Write).await?;
    let row = project_row(&state, &project_id).await?;
    let Some((full, branch, _)) = linked(&row) else {
        return Err(AppError::json(StatusCode::BAD_REQUEST, "Project not linked to GitHub"));
    };
    let token = user_token(&state, &s.user_id).await?.ok_or_else(not_connected)?;
    let r = Repo::parse(&full);
    let gh = client(&state, &token);
    let repo = r.repo()?;
    let sha = ref_sha(&gh.get_ref(&r.owner, repo, &format!("heads/{branch}")).await?)?;
    let (file_count, changes) = full_import(&state, &gh, &r.owner, repo, &sha, &project_id).await?;
    state.thumbnails.notify_project_changed(&project_id);
    if !changes.is_empty() {
        let _ = record_edit(
            &state.db,
            RecordEdit {
                project_id: project_id.clone(),
                user_id: Some(s.user_id.clone()),
                source: EditSource::GithubPull,
                files: changes,
                summary: Some(format!("Pulled {file_count} changed files from GitHub")),
                new_group: false,
            },
        )
        .await;
    }
    set_sync(&state, &project_id, &sha).await?;
    Ok(Json(json!({ "ok": true, "commitSha": sha, "fileCount": file_count })))
}

async fn push(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    JsonBody(body): JsonBody,
) -> Result<Json<Value>, AppError> {
    let s = authed(&state, &headers).await?;
    require_project_access(&state, &s, &project_id, Permission::Write).await?;
    let message = js_trim(opt_str(&body, "commitMessage")?.unwrap_or("")).to_string();
    if message.is_empty() {
        return Err(AppError::json(StatusCode::BAD_REQUEST, "Commit message required"));
    }
    let row = project_row(&state, &project_id).await?;
    let Some((full, branch, last_sync)) = linked(&row) else {
        return Err(AppError::json(StatusCode::BAD_REQUEST, "Project not linked to GitHub"));
    };
    // The push reads files from disk: save open documents first.
    state.collab.flush_project(&project_id).await;
    let token = user_token(&state, &s.user_id).await?.ok_or_else(not_connected)?;
    let r = Repo::parse(&full);
    let gh = client(&state, &token);
    match push_inner(&state, &gh, &r, &branch, last_sync, &project_id, &message).await {
        Ok(v) => Ok(v),
        Err(PushErr::App(e)) => Err(e),
        Err(PushErr::Gh(e)) => {
            let msg = e.data_message.filter(|m| !m.is_empty()).unwrap_or(e.message);
            Err(AppError::json(StatusCode::INTERNAL_SERVER_ERROR, format!("Push failed: {msg}")))
        }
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

async fn push_inner(
    state: &AppState,
    gh: &GithubClient,
    r: &Repo,
    branch: &str,
    last_sync: Option<String>,
    project_id: &str,
    message: &str,
) -> Result<Json<Value>, PushErr> {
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

    let (st, pid) = (state.storage.clone(), project_id.to_string());
    let plan = tokio::task::spawn_blocking(move || plan_push(&st, &pid, &remote))
        .await
        .map_err(|e| AppError::internal(e))??;
    if plan.changed.is_empty() && plan.deleted.is_empty() {
        return Err(PushErr::App(AppError::json(StatusCode::BAD_REQUEST, "Nothing to push — all files match remote.")));
    }

    let paths: Vec<String> = plan.changed.iter().map(|f| f.path.clone()).collect();
    let entries: Vec<Option<Value>> = futures_util::stream::iter(paths)
        .map(|path| {
            let (st, pid) = (state.storage.clone(), project_id.to_string());
            async move {
                let p = path.clone();
                let content = tokio::task::spawn_blocking(move || st.read_bytes(&pid, &p))
                    .await
                    .map_err(|e| AppError::internal(e))??;
                let Some(content) = content else { return Ok::<_, PushErr>(None) };
                let b64 = base64::engine::general_purpose::STANDARD.encode(&content);
                let blob = gh.create_blob(owner, repo, &b64).await?;
                Ok(Some(json!({ "path": path, "mode": "100644", "type": "blob", "sha": blob.get("sha") })))
            }
        })
        .buffered(5)
        .try_collect()
        .await?;
    let mut tree_entries: Vec<Value> = entries.into_iter().flatten().collect();
    for dp in &plan.deleted {
        tree_entries.push(json!({ "path": dp, "mode": "100644", "type": "blob", "sha": null }));
    }
    let tree = gh.create_tree(owner, repo, Value::Array(tree_entries), &base_tree).await?;
    let tree_sha = str_of(&tree, "sha").unwrap_or("").to_string();
    let commit = gh.create_commit(owner, repo, message, &tree_sha, &[parent.clone()]).await?;
    let commit_sha = str_of(&commit, "sha").unwrap_or("").to_string();
    gh.update_ref(owner, repo, &format!("heads/{branch}"), &commit_sha).await?;
    set_sync(state, project_id, &commit_sha).await?;
    let mut out = json!({
        "ok": true,
        "commitSha": commit_sha,
        "changedFiles": plan.changed.len(),
        "deletedFiles": plan.deleted.len(),
    });
    if !plan.skipped.is_empty() {
        out["skippedFiles"] = json!(plan.skipped);
    }
    Ok(Json(out))
}

async fn status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let s = authed(&state, &headers).await?;
    require_project_access(&state, &s, &project_id, Permission::Read).await?;
    let row = project_row(&state, &project_id).await?;
    let Some((full, branch, _)) = linked(&row) else {
        return Ok(Json(json!({ "linked": false })));
    };
    let token = user_token(&state, &s.user_id).await?.ok_or_else(not_connected)?;
    let r = Repo::parse(&full);
    let gh = client(&state, &token);
    let remote = async {
        let repo = r.repo()?;
        ref_sha(&gh.get_ref(&r.owner, repo, &format!("heads/{branch}")).await?)
    }
    .await;
    Ok(Json(match remote {
        Ok(remote_sha) => {
            let local = row.as_ref().and_then(|r| r.last_sync_sha.clone());
            json!({
                "linked": true,
                "repoFullName": full,
                "branch": branch,
                "localSha": local,
                "remoteSha": remote_sha,
                "inSync": local.as_deref() == Some(remote_sha.as_str()),
            })
        }
        Err(_) => json!({ "linked": true, "repoFullName": full, "branch": branch, "error": "Cannot reach repository" }),
    }))
}

async fn auto_pull(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let s = authed(&state, &headers).await?;
    require_project_access(&state, &s, &project_id, Permission::Write).await?;
    let row = project_row(&state, &project_id).await?;
    let Some((full, branch, local)) = linked(&row) else {
        return Ok(Json(json!({ "pulled": false, "reason": "not-linked" })));
    };
    let Some(token) = user_token(&state, &s.user_id).await? else {
        return Ok(Json(json!({ "pulled": false, "reason": "no-github-token" })));
    };
    let r = Repo::parse(&full);
    let gh = client(&state, &token);
    match auto_pull_inner(&state, &gh, &r, &branch, local, &project_id, &s.user_id).await {
        Ok(v) => Ok(Json(v)),
        Err(msg) => Ok(Json(json!({ "pulled": false, "reason": "error", "error": msg }))),
    }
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
    let (file_count, changes) = match &local {
        Some(old) => incremental_pull(state, gh, &r.owner, repo, old, &remote, project_id).await,
        None => full_import(state, gh, &r.owner, repo, &remote, project_id).await,
    }
    .map_err(am)?;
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

async fn check(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let s = authed(&state, &headers).await?;
    let token = user_token(&state, &s.user_id).await?.ok_or_else(not_connected)?;
    let gh = client(&state, &token);
    let result: Result<Value, GithubError> = async {
        let repo_data = gh.get_repo(&owner, &repo).await?;
        let default_branch = repo_data.get("default_branch").cloned().unwrap_or(Value::Null);
        let branch = match &default_branch {
            Value::String(b) => b.clone(),
            Value::Null => "null".to_string(),
            other => other.to_string(),
        };
        let git_ref = gh.get_ref(&owner, &repo, &format!("heads/{branch}")).await?;
        let tree = gh.get_tree(&owner, &repo, &ref_sha(&git_ref)?, "true").await?;
        let items = tree.get("tree").and_then(|t| t.as_array()).cloned().unwrap_or_default();
        let blobs = || items.iter().filter(|i| str_of(i, "type") == Some("blob"));
        let typ: Vec<&str> = blobs().filter_map(|i| str_of(i, "path")).filter(|p| p.ends_with(".typ")).collect();
        Ok(json!({
            "hasTypFiles": !typ.is_empty(),
            "typFiles": typ,
            "defaultBranch": default_branch,
            "totalFiles": blobs().count(),
        }))
    }
    .await;
    match result {
        Ok(v) => Ok(Json(v)),
        Err(_) => Err(AppError::json(StatusCode::FORBIDDEN, "Cannot access repository")),
    }
}

async fn import(
    State(state): State<AppState>,
    headers: HeaderMap,
    JsonBody(body): JsonBody,
) -> Result<(StatusCode, Json<Value>), AppError> {
    let s = authed(&state, &headers).await?;
    if !truthy(field(&body, "repoFullName")?) {
        return Err(AppError::json(StatusCode::BAD_REQUEST, "Repository full name is required"));
    }
    let token = user_token(&state, &s.user_id).await?.ok_or_else(not_connected)?;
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
    let main_file = if typ.is_empty() || typ.iter().any(|p| p == "main.typ") { "main.typ".to_string() } else { typ[0].clone() };
    let project_id = nanoid::nanoid!();
    let project_name = if truthy(field(&body, "projectName")?) {
        opt_str(&body, "projectName")?.unwrap_or(repo).to_string()
    } else {
        repo.to_string()
    };
    let (pid, name, uid, mf, f, b) =
        (project_id.clone(), project_name.clone(), s.user_id.clone(), main_file.clone(), full, branch);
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
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "ok": true,
            "projectId": project_id,
            "projectName": project_name,
            "fileCount": file_count,
            "typFileCount": typ.len(),
            "mainFile": main_file,
        })),
    ))
}
