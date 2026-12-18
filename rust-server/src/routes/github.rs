//! GitHub routes (routes/github.ts:262-867). Router-level auth then noGuest (:25-27).

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

use crate::auth::session::{forbid_guest, require_auth, require_project_access, Session};
use crate::db::models::Permission;
use crate::error::AppError;
use super::github_sync_routes::{push_message, run_auto_pull, run_import, run_pull, run_pull_preview, run_push, valid_branch_name, PushRequest};
use crate::github::{GithubClient, GithubError};
use crate::http::json::{field, js_trim, opt_str, parse_js_json, truthy, JsonBody, RawBody};
use crate::security::rate_limit::github_sync_limit;
use crate::state::AppState;
use crate::time::now_iso;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/github/repos", get(list_repos))
        .route("/api/github/projects/{project_id}/github/link", post(link))
        .route("/api/github/projects/{project_id}/github/unlink", post(unlink))
        .route("/api/github/projects/{project_id}/github/pull", post(pull))
        .route("/api/github/projects/{project_id}/github/pull/preview", get(pull_preview))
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

pub(super) fn not_connected() -> AppError {
    AppError::json(StatusCode::BAD_REQUEST, "GitHub not connected")
}

/// users.github_access_token; empty or NULL is `None`.
pub(super) async fn user_token(state: &AppState, user_id: &str) -> Result<Option<String>, AppError> {
    let uid = user_id.to_string();
    let t: Option<Option<String>> = state
        .db
        .call(move |c| {
            Ok(c.query_row("SELECT github_access_token FROM users WHERE id = ?1", [&uid], |r| r.get(0)).optional()?)
        })
        .await?;
    Ok(t.flatten().filter(|s| !s.is_empty()))
}

pub(super) fn client(state: &AppState, token: &str) -> GithubClient {
    GithubClient::new(state.http.clone(), &state.config.github_api_url, token)
}

/// `full.split("/")` destructured: the first two parts. A missing repo part makes the first
/// GitHub call fail like Octokit's missing-parameter error.
pub(super) struct Repo {
    pub(super) owner: String,
    repo: Option<String>,
}

impl Repo {
    pub(super) fn parse(full: &str) -> Repo {
        let mut it = full.split('/');
        Repo { owner: it.next().unwrap_or("").to_string(), repo: it.next().map(String::from) }
    }

    pub(super) fn repo(&self) -> Result<&str, GithubError> {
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

pub(super) async fn set_sync(state: &AppState, project_id: &str, sha: &str) -> Result<(), AppError> {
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

pub(super) fn str_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(|x| x.as_str())
}

pub(super) fn ref_sha(r: &Value) -> Result<String, GithubError> {
    r.get("object").and_then(|o| o.get("sha")).and_then(|s| s.as_str()).map(String::from).ok_or_else(|| GithubError {
        status: None,
        message: "Cannot read properties of undefined (reading 'sha')".to_string(),
        data_message: None,
    })
}

pub(super) fn app_msg(e: &AppError) -> String {
    match e {
        AppError::Internal(s) => s.clone(),
        AppError::Json { body, .. } => str_of(body, "error").unwrap_or("").to_string(),
    }
}

/// D-444.4: what writing a git tree adds: `quota::write_cost(path, size, true, 0)` for every blob (an entry
/// without `size` counts 0 bytes, text blobs count twice) plus one block per folder entry.
pub(super) fn tree_blob_bytes(tree: &Value) -> u64 {
    tree.get("tree")
        .and_then(|t| t.as_array())
        .into_iter()
        .flatten()
        .map(|it| match str_of(it, "type") {
            Some("blob") => crate::quota::write_cost(
                str_of(it, "path").unwrap_or(""),
                it.get("size").and_then(|s| s.as_u64()).unwrap_or(0),
                0,
                true,
                0,
            ),
            Some("tree") => crate::quota::BLOCK,
            _ => 0,
        })
        .fold(0u64, |a, b| a.saturating_add(b))
}

/// D-444.6: reserve the quota for a pull into an existing project (added = the tree's cost, removed = the
/// project's current size). Call under the project guard, before anything is written, and keep the
/// Reservation until the pull has finished.
pub(super) async fn check_pull_quota(
    state: &AppState,
    project_id: &str,
    tree: &Value,
) -> Result<crate::quota::Reservation, AppError> {
    let removed = state.storage.project_dir_size(project_id).unwrap_or(0);
    match crate::quota::reserve_project(&state.db, &state.storage, project_id, tree_blob_bytes(tree), removed).await? {
        Ok(reservation) => Ok(reservation),
        Err(r) => Err(r.into_error()),
    }
}

/// Blob paths with their shas from a git tree answer.
pub(super) fn tree_blobs(tree: &Value) -> Vec<(String, String)> {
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
                "UPDATE projects SET github_last_sync_sha = CASE WHEN github_repo_full_name IS ?1 AND github_branch IS ?2 THEN github_last_sync_sha ELSE NULL END, \
                 github_repo_full_name = ?1, github_branch = ?2, updated_at = ?3 WHERE id = ?4",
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

async fn pull(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    RawBody(raw): RawBody,
) -> Result<Json<Value>, AppError> {
    let s = authed(&state, &headers).await?;
    github_sync_limit(&state, &s.user_id)?;
    require_project_access(&state, &s, &project_id, Permission::Write).await?;
    let row = project_row(&state, &project_id).await?;
    let Some((full, branch, _)) = linked(&row) else {
        return Err(AppError::json(StatusCode::BAD_REQUEST, "Project not linked to GitHub"));
    };
    let token = user_token(&state, &s.user_id).await?.ok_or_else(not_connected)?;
    let expect = pull_expect(&raw)?;
    Ok(Json(run_pull(state, s.user_id, project_id, full, branch, token, expect).await?))
}

/// D-410.3, D-415.1: what a pull body expects (`expectRemoteSha`, `expectLocal`).
pub(super) struct PullExpect {
    pub remote_sha: Option<String>,
    pub local: Option<String>,
}

/// A blank body or absent fields are None.
fn pull_expect(raw: &[u8]) -> Result<PullExpect, AppError> {
    if raw.trim_ascii().is_empty() {
        return Ok(PullExpect { remote_sha: None, local: None });
    }
    let body = parse_js_json(raw).map_err(|_| AppError::json(StatusCode::BAD_REQUEST, "Malformed JSON body"))?;
    Ok(PullExpect {
        remote_sha: opt_str(&body, "expectRemoteSha")?.map(String::from),
        local: opt_str(&body, "expectLocal")?.map(String::from),
    })
}

async fn pull_preview(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let s = authed(&state, &headers).await?;
    github_sync_limit(&state, &s.user_id)?;
    require_project_access(&state, &s, &project_id, Permission::Write).await?;
    let row = project_row(&state, &project_id).await?;
    let Some((full, branch, last_sync)) = linked(&row) else {
        return Err(AppError::json(StatusCode::BAD_REQUEST, "Project not linked to GitHub"));
    };
    let token = user_token(&state, &s.user_id).await?.ok_or_else(not_connected)?;
    Ok(Json(run_pull_preview(state, project_id, full, branch, last_sync, token).await?))
}

async fn push(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    JsonBody(body): JsonBody,
) -> Result<Json<Value>, AppError> {
    let s = authed(&state, &headers).await?;
    github_sync_limit(&state, &s.user_id)?;
    require_project_access(&state, &s, &project_id, Permission::Write).await?;
    let message = push_message(&body)?;
    let new_branch = Some(js_trim(opt_str(&body, "newBranch")?.unwrap_or("")).to_string()).filter(|b| !b.is_empty());
    let open_pull_request = truthy(field(&body, "openPullRequest")?);
    let row = project_row(&state, &project_id).await?;
    let Some((full, branch, last_sync)) = linked(&row) else {
        return Err(AppError::json(StatusCode::BAD_REQUEST, "Project not linked to GitHub"));
    };
    if new_branch.as_deref().is_some_and(|nb| !valid_branch_name(nb)) {
        return Err(AppError::json(StatusCode::BAD_REQUEST, "Invalid branch name"));
    }
    let req = PushRequest { message, new_branch, open_pull_request };
    Ok(Json(run_push(state, s.user_id, project_id, full, branch, last_sync, req).await?))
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
    if local.is_none() {
        return Ok(Json(json!({ "pulled": false, "reason": "never-synced" })));
    }
    Ok(Json(run_auto_pull(state, s.user_id, project_id, full, branch, local, token).await?))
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
    Ok((StatusCode::CREATED, Json(run_import(state, s.user_id, token, body).await?)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pull_expect_reads_the_body() {
        for blank in [&b""[..], b" \n\t ", b"{}"] {
            let e = pull_expect(blank).unwrap();
            assert_eq!((e.remote_sha, e.local), (None, None));
        }
        let e = pull_expect(br#"{"expectRemoteSha":"x","expectLocal":"y"}"#).unwrap();
        assert_eq!((e.remote_sha.as_deref(), e.local.as_deref()), (Some("x"), Some("y")));
        let e = pull_expect(br#"{"expectLocal":"y"}"#).unwrap();
        assert_eq!((e.remote_sha, e.local.as_deref()), (None, Some("y")));
        match pull_expect(b"{oops") {
            Err(AppError::Json { status, .. }) => assert_eq!(status, StatusCode::BAD_REQUEST),
            _ => panic!("expected 400"),
        }
    }
}
