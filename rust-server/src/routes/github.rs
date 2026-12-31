//! GitHub routes (routes/github.ts:262-867). Router-level auth then noGuest (:25-27).

use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use tokio::sync::OwnedMutexGuard;

use crate::auth::session::{forbid_guest, require_auth, require_project_access, Session};
use crate::db::models::Permission;
use crate::error::AppError;
use super::github_import;
use super::github_sync_routes::{push_message, spawned, run_auto_pull, run_pull, run_pull_preview, run_push, run_push_preview, valid_branch_name, PushRequest};
use crate::github::{str_of, tree_entries, GithubClient, GithubError};
use crate::http::json::{field, js_trim, opt_str, parse_body, truthy, JsonBody, RawBody};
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
        .route("/api/github/projects/{project_id}/github/push/preview", get(push_preview))
        .route("/api/github/projects/{project_id}/github/status", get(status))
        .route("/api/github/projects/{project_id}/github/auto-pull", post(auto_pull))
        .route("/api/github/repos/{owner}/{repo}/check", get(check))
        .route("/api/github/repos/{owner}/{repo}/branches", get(list_branches))
        .route("/api/github/import", post(import))
        .route("/api/github/imports", get(imports))
        .route("/api/github/imports/{id}", delete(dismiss_import))
}

/// require_auth then forbid_guest, the router-level chain.
async fn authed(state: &AppState, headers: &HeaderMap) -> Result<Session, AppError> {
    let s = require_auth(state, headers).await?;
    forbid_guest(&s)?;
    Ok(s)
}

async fn authed_for(
    state: &AppState,
    headers: &HeaderMap,
    project_id: &str,
    permission: Permission,
) -> Result<Session, AppError> {
    let s = authed(state, headers).await?;
    require_project_access(state, &s, project_id, permission).await?;
    Ok(s)
}

fn not_linked() -> AppError {
    AppError::json(StatusCode::BAD_REQUEST, "Project not linked to GitHub")
}

pub(super) fn no_repo_access(e: GithubError) -> AppError {
    match e.refused() {
        Some(_) => e.into(),
        None => AppError::json(StatusCode::FORBIDDEN, "Cannot access repository"),
    }
}

/// users.github_access_token; empty or NULL is `None`.
pub(super) async fn user_token(state: &AppState, user_id: &str) -> Result<Option<String>, AppError> {
    let uid = user_id.to_string();
    let sql = "SELECT github_access_token FROM users WHERE id = ?1";
    let token: Option<Option<String>> = state.db.query_opt(sql, [uid], |r| r.get(0)).await?;
    Ok(token.flatten().filter(|s| !s.is_empty()))
}

/// The user's token, or the 400 of an account without one.
pub(super) async fn connected_token(state: &AppState, user_id: &str) -> Result<String, AppError> {
    let missing = || AppError::json(StatusCode::BAD_REQUEST, "GitHub not connected");
    user_token(state, user_id).await?.ok_or_else(missing)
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
        self.repo.as_deref().ok_or_else(|| GithubError::local("Empty value for parameter 'repo': undefined"))
    }
}

/// The repository a project is linked to; `branch` defaults to main.
pub(super) struct Linked {
    pub full: String,
    pub branch: String,
    pub last_sync: Option<String>,
}

/// D-521: takes the project's lock and reads its link again. 412 when it was linked to another repository or
/// branch while the request waited: the files here are no longer those of the branch it meant.
pub(super) async fn lock_linked(
    state: &AppState,
    project_id: &str,
    link: &Linked,
) -> Result<(Arc<OwnedMutexGuard<()>>, Linked), AppError> {
    let guard = state.lock_project(project_id).await?;
    match linked_repo(state, project_id).await? {
        Some(now) if now.full == link.full && now.branch == link.branch => Ok((guard, now)),
        _ => Err(switched()),
    }
}

fn switched() -> AppError {
    let msg = "The project was switched to another branch or repository meanwhile. Nothing was changed.";
    AppError::json(StatusCode::PRECONDITION_FAILED, msg)
}

async fn linked_repo(state: &AppState, project_id: &str) -> Result<Option<Linked>, AppError> {
    let row: Option<(Option<String>, Option<String>, Option<String>)> = state
        .db
        .query_opt(
            "SELECT github_repo_full_name, github_branch, github_last_sync_sha FROM projects WHERE id = ?1",
            [project_id.to_string()],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .await?;
    let set = |s: Option<String>| s.filter(|s| !s.is_empty());
    let Some((full, branch, last_sync)) = row else { return Ok(None) };
    Ok(set(full).map(|full| Linked {
        full,
        branch: set(branch).unwrap_or_else(|| "main".to_string()),
        last_sync: set(last_sync),
    }))
}

/// The project's files now are those of `sha` on `branch`.
pub(super) async fn set_sync(state: &AppState, project_id: &str, branch: &str, sha: &str) -> Result<(), AppError> {
    let sql = "UPDATE projects SET github_branch = ?1, github_last_sync_sha = ?2, updated_at = ?3 WHERE id = ?4";
    state.db.execute(sql, (branch.to_string(), sha.to_string(), now_iso(), project_id.to_string())).await?;
    Ok(())
}

/// The body's `key` when it is truthy, else `default`.
pub(super) fn text_or(body: &Value, key: &str, default: &str) -> Result<String, AppError> {
    let given = if truthy(field(body, key)?) { opt_str(body, key)? } else { None };
    Ok(given.unwrap_or(default).to_string())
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
    tree_entries(tree)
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
    Ok(crate::quota::reserve_project(&state.db, &state.storage, project_id, tree_blob_bytes(tree), removed).await??)
}

/// `?page=`, from 1.
fn page_of(q: &HashMap<String, String>) -> u32 {
    q.get("page").and_then(|p| p.parse().ok()).unwrap_or(1).max(1)
}

async fn list_repos(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, AppError> {
    let s = authed(&state, &headers).await?;
    let token = connected_token(&state, &s.user_id).await?;
    let data = client(&state, &token).list_repos(page_of(&q)).await?;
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

async fn list_branches(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo)): Path<(String, String)>,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, AppError> {
    let s = authed(&state, &headers).await?;
    let token = connected_token(&state, &s.user_id).await?;
    let data = client(&state, &token).list_branches(&owner, &repo, page_of(&q)).await.map_err(no_repo_access)?;
    Ok(Json(data.as_array().into_iter().flatten().filter_map(|b| b.get("name")).cloned().collect()))
}

async fn link(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    JsonBody(body): JsonBody,
) -> Result<Json<Value>, AppError> {
    let s = authed_for(&state, &headers, &project_id, Permission::Owner).await?;
    let token = connected_token(&state, &s.user_id).await?;
    let full = opt_str(&body, "repoFullName")?
        .ok_or_else(|| AppError::internal("TypeError: Cannot read properties of undefined (reading 'split')"))?
        .to_string();
    let branch = text_or(&body, "branch", "main")?;
    let r = Repo::parse(&full);
    let gh = client(&state, &token);
    async { gh.get_repo(&r.owner, r.repo()?).await }.await.map_err(no_repo_access)?;
    // A push, pull or auto-pull that runs still means the old link.
    let _guard = state.lock_project(&project_id).await?;
    let sql = "UPDATE projects SET github_last_sync_sha = CASE WHEN github_repo_full_name IS ?1 AND github_branch IS ?2 THEN github_last_sync_sha ELSE NULL END, \
               github_repo_full_name = ?1, github_branch = ?2, updated_at = ?3 WHERE id = ?4";
    state.db.execute(sql, (full.clone(), branch.clone(), now_iso(), project_id)).await?;
    Ok(Json(json!({ "ok": true, "repoFullName": full, "branch": branch })))
}

async fn unlink(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    authed_for(&state, &headers, &project_id, Permission::Owner).await?;
    let _guard = state.lock_project(&project_id).await?;
    let sql = "UPDATE projects SET github_repo_full_name = NULL, github_branch = NULL, github_last_sync_sha = NULL, updated_at = ?1 WHERE id = ?2";
    state.db.execute(sql, (now_iso(), project_id)).await?;
    Ok(Json(json!({ "ok": true })))
}

async fn status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let s = authed_for(&state, &headers, &project_id, Permission::Read).await?;
    let Some(Linked { full, branch, last_sync: local }) = linked_repo(&state, &project_id).await? else {
        return Ok(Json(json!({ "linked": false })));
    };
    let token = connected_token(&state, &s.user_id).await?;
    let r = Repo::parse(&full);
    let gh = client(&state, &token);
    let remote = async { gh.branch_head(&r.owner, r.repo()?, &branch).await }.await;
    Ok(Json(match remote {
        Ok(remote_sha) => json!({
            "linked": true,
            "repoFullName": full,
            "branch": branch,
            "localSha": local,
            "remoteSha": remote_sha,
            "inSync": local.as_ref() == Some(&remote_sha),
        }),
        Err(e) => {
            let error = e.refused().unwrap_or("Cannot reach repository");
            json!({ "linked": true, "repoFullName": full, "branch": branch, "error": error })
        }
    }))
}

/// What a pull and the two previews check first.
async fn ready_to_pull(
    state: &AppState,
    headers: &HeaderMap,
    project_id: &str,
) -> Result<(Session, Linked, String), AppError> {
    let s = authed_for(state, headers, project_id, Permission::Write).await?;
    let link = linked_repo(state, project_id).await?.ok_or_else(not_linked)?;
    github_sync_limit(state, &s.user_id)?;
    let token = connected_token(state, &s.user_id).await?;
    Ok((s, link, token))
}

async fn pull(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    RawBody(raw): RawBody,
) -> Result<Json<Value>, AppError> {
    let (s, link, token) = ready_to_pull(&state, &headers, &project_id).await?;
    let req = pull_request(&raw)?;
    if req.branch.as_ref().is_some_and(|b| *b != link.branch) {
        // Like linking.
        authed_for(&state, &headers, &project_id, Permission::Owner).await?;
    }
    Ok(Json(run_pull(state, s.user_id, project_id, link, token, req).await?))
}

/// D-410.3, D-415.1: what a pull body expects (`expectRemoteSha`, `expectLocal`), and the branch to switch to.
#[derive(Default)]
pub(super) struct PullRequest {
    pub branch: Option<String>,
    pub remote_sha: Option<String>,
    pub local: Option<String>,
}

/// A blank body or absent fields are None.
fn pull_request(raw: &[u8]) -> Result<PullRequest, AppError> {
    if raw.trim_ascii().is_empty() {
        return Ok(PullRequest::default());
    }
    let body = parse_body(raw)?;
    Ok(PullRequest {
        branch: opt_str(&body, "branch")?.filter(|b| !b.is_empty()).map(String::from),
        remote_sha: opt_str(&body, "expectRemoteSha")?.map(String::from),
        local: opt_str(&body, "expectLocal")?.map(String::from),
    })
}

async fn pull_preview(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Query(mut q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, AppError> {
    let (_, link, token) = ready_to_pull(&state, &headers, &project_id).await?;
    let branch = q.remove("branch").filter(|b| !b.is_empty());
    Ok(Json(run_pull_preview(state, project_id, link, branch, token).await?))
}

async fn push(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    JsonBody(body): JsonBody,
) -> Result<Json<Value>, AppError> {
    let s = authed_for(&state, &headers, &project_id, Permission::Write).await?;
    let message = push_message(&body)?;
    let new_branch = Some(js_trim(opt_str(&body, "newBranch")?.unwrap_or("")).to_string()).filter(|b| !b.is_empty());
    let open_pull_request = truthy(field(&body, "openPullRequest")?);
    let link = linked_repo(&state, &project_id).await?.ok_or_else(not_linked)?;
    github_sync_limit(&state, &s.user_id)?;
    if new_branch.as_deref().is_some_and(|nb| !valid_branch_name(nb)) {
        return Err(AppError::json(StatusCode::BAD_REQUEST, "Invalid branch name"));
    }
    // `branch`: the one the person pushing was shown.
    if opt_str(&body, "branch")?.is_some_and(|b| b != link.branch) {
        return Err(switched());
    }
    let req = PushRequest { message, new_branch, open_pull_request };
    Ok(Json(run_push(state, s.user_id, project_id, link, req).await?))
}

async fn push_preview(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let (_, link, token) = ready_to_pull(&state, &headers, &project_id).await?;
    Ok(Json(run_push_preview(state, project_id, link, token).await?))
}

async fn auto_pull(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let s = authed_for(&state, &headers, &project_id, Permission::Write).await?;
    let Some(link) = linked_repo(&state, &project_id).await? else {
        return Ok(Json(json!({ "pulled": false, "reason": "not-linked" })));
    };
    let Some(token) = user_token(&state, &s.user_id).await? else {
        return Ok(Json(json!({ "pulled": false, "reason": "no-github-token" })));
    };
    if link.last_sync.is_none() {
        return Ok(Json(json!({ "pulled": false, "reason": "never-synced" })));
    }
    Ok(Json(run_auto_pull(state, s.user_id, project_id, link, token).await?))
}

async fn check(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo)): Path<(String, String)>,
    Query(mut q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, AppError> {
    let s = authed(&state, &headers).await?;
    let token = connected_token(&state, &s.user_id).await?;
    let asked = q.remove("branch").filter(|b| !b.is_empty());
    let gh = client(&state, &token);
    let result: Result<Value, GithubError> = async {
        let repo_data = gh.get_repo(&owner, &repo).await?;
        let default_branch = repo_data.get("default_branch").cloned().unwrap_or(Value::Null);
        let branch = asked.unwrap_or_else(|| match &default_branch {
            Value::String(b) => b.clone(),
            other => other.to_string(),
        });
        let head = gh.branch_head(&owner, &repo, &branch).await?;
        let tree = gh.get_tree(&owner, &repo, &head, "true").await?;
        let blobs = || tree_entries(&tree).filter(|i| str_of(i, "type") == Some("blob"));
        let typ: Vec<&str> = blobs().filter_map(|i| str_of(i, "path")).filter(|p| p.ends_with(".typ")).collect();
        Ok(json!({
            "hasTypFiles": !typ.is_empty(),
            "typFiles": typ,
            "defaultBranch": default_branch,
            "totalFiles": blobs().count(),
        }))
    }
    .await;
    result.map(Json).map_err(no_repo_access)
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
    let token = connected_token(&state, &s.user_id).await?;
    // On a task of its own: a client that goes away must not leave a row that nothing works on.
    let answer = spawned(github_import::start(state, s.user_id, token, body)).await?;
    Ok((StatusCode::ACCEPTED, Json(answer)))
}

async fn imports(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Vec<Value>>, AppError> {
    let s = authed(&state, &headers).await?;
    Ok(Json(github_import::list(&state, s.user_id).await?))
}

async fn dismiss_import(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let s = authed(&state, &headers).await?;
    github_import::dismiss(&state, s.user_id, id).await?;
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pull_request_reads_the_body() {
        for blank in [&b""[..], b" \n\t ", b"{}"] {
            let e = pull_request(blank).unwrap();
            assert_eq!((e.remote_sha, e.local), (None, None));
        }
        let e = pull_request(br#"{"expectRemoteSha":"x","expectLocal":"y"}"#).unwrap();
        assert_eq!((e.remote_sha.as_deref(), e.local.as_deref()), (Some("x"), Some("y")));
        let e = pull_request(br#"{"expectLocal":"y"}"#).unwrap();
        assert_eq!((e.remote_sha, e.local.as_deref()), (None, Some("y")));
        match pull_request(b"{oops") {
            Err(AppError::Json { status, .. }) => assert_eq!(status, StatusCode::BAD_REQUEST),
            _ => panic!("expected 400"),
        }
    }
}
