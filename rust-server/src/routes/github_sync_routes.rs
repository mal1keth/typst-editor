//! The GitHub flows that write project files (import, pull, auto-pull, push). Each runs in its own
//! spawned task so a dropped HTTP handler never cancels a half-done sync (disk and DB stay in step).

use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;

use axum::http::StatusCode;
use base64::Engine;
use futures_util::stream::{StreamExt, TryStreamExt};
use rusqlite::params;
use serde_json::{json, Value};
use tokio::sync::OwnedMutexGuard;

use super::github::{
    app_msg, check_pull_quota, client, connected_token, lock_linked, no_repo_access, set_sync, text_or, tree_blob_bytes, Linked,
    PullRequest, Repo,
};
use crate::error::AppError;
use crate::github::push_line_endings::{is_crlf_of, is_text_path, match_remote_line_endings, PushFile};
use crate::github::staging::decode_blob_content;
use crate::github::sync::{full_import, merge_pull, on_disk, plan_push, record_pull, unpushed_before_pull, MergePull};
use crate::github::{str_of, tree_blobs, tree_entries, GithubClient, GithubError};
use crate::history::text_diffs;
use crate::http::json::{js_trim, opt_str};
use crate::new_project::{check_project_limits, remove_new_project};
use crate::state::AppState;

/// Run `f` to completion on its own task; a JoinError (panic) is a 500.
async fn spawned<T, F>(f: F) -> Result<T, AppError>
where
    T: Send + 'static,
    F: Future<Output = Result<T, AppError>> + Send + 'static,
{
    tokio::spawn(f).await.map_err(AppError::internal)?
}

fn conflict(body: Value) -> AppError {
    AppError::json_body(StatusCode::CONFLICT, body)
}

/// D-319: a pull that succeeded reloads the open documents (D-300); one that failed half-way has
/// them write their live text back, so open tabs never change.
async fn settle_open_documents(state: &AppState, guard: &Arc<OwnedMutexGuard<()>>, project_id: &str, pulled: bool) {
    if pulled {
        state.collab.reload_locked(guard, project_id, None).await;
    } else {
        state.collab.rewrite_locked(guard, project_id, None).await;
    }
}

pub(super) async fn run_pull(
    state: AppState,
    user_id: String,
    project_id: String,
    link: Linked,
    token: String,
    req: PullRequest,
) -> Result<Value, AppError> {
    spawned(async move {
        let r = Repo::parse(&link.full);
        let branch = req.branch.as_ref().unwrap_or(&link.branch);
        let gh = client(&state, &token);
        let repo = r.repo()?;
        let changed = |msg: &str, head: &str| conflict(json!({ "error": msg, "remoteSha": head }));
        let sha = gh.branch_head(&r.owner, repo, branch).await?;
        if req.remote_sha.as_ref().is_some_and(|e| *e != sha) {
            return Err(changed("The repository changed since the preview", &sha));
        }
        // D-301: flush, import and reload under one guard (shared with the flush, D-095).
        let (guard, link) = lock_linked(&state, &project_id, &link).await?;
        state.collab.flush_locked(&guard, &project_id, None).await;
        // D-415.1: re-read the head and the local files under the guard; nothing is written yet.
        let head = gh.branch_head(&r.owner, repo, branch).await?;
        if head != sha {
            return Err(changed("The repository changed since the preview", &head));
        }
        if let Some(want) = &req.local {
            let pushed = pushed_commit(&gh, &r.owner, repo, &link, branch).await;
            let u = unpushed_before_pull(&state, &gh, &r.owner, repo, pushed, &head, &project_id).await?;
            if u.token != *want {
                return Err(changed("Your files changed since the preview", &head));
            }
        }
        // D-444.6: reserve the quota under the guard, after the checks above and before anything is
        // written; the reservation is held until the import has finished. A refusal writes nothing.
        let tree = gh.get_tree(&r.owner, repo, &sha, "true").await?;
        let reservation = check_pull_quota(&state, &project_id, &tree).await?;
        let imported = full_import(&state, &gh, &r.owner, repo, &sha, &project_id, Some((&guard, &user_id, "Pulled"))).await;
        drop(reservation);
        settle_open_documents(&state, &guard, &project_id, imported.is_ok()).await;
        let file_count = imported?;
        state.thumbnails.notify_project_changed(&project_id);
        set_sync(&state, &project_id, branch, &sha).await?;
        Ok(json!({ "ok": true, "commitSha": sha, "fileCount": file_count }))
    })
    .await
}

/// The commit whose files count as pushed: the last sync. Not when the project leaves a branch that is gone from
/// GitHub, because its commits may soon be as well.
async fn pushed_commit<'a>(gh: &GithubClient, owner: &str, repo: &str, link: &'a Linked, to: &str) -> Option<&'a str> {
    if to != link.branch && gh.branch_head(owner, repo, &link.branch).await.is_err() {
        return None;
    }
    link.last_sync.as_deref()
}

/// D-410.2: the local files a pull would replace or remove that changed since the last sync.
pub(super) async fn run_pull_preview(
    state: AppState,
    project_id: String,
    link: Linked,
    branch: Option<String>,
    token: String,
) -> Result<Value, AppError> {
    spawned(async move {
        let failed = |m: String| AppError::json(StatusCode::INTERNAL_SERVER_ERROR, format!("Pull preview failed: {m}"));
        let gh_msg = |e: GithubError| failed(e.detail());
        state.collab.flush_project(&project_id).await;
        let r = Repo::parse(&link.full);
        let branch = branch.as_ref().unwrap_or(&link.branch);
        let gh = client(&state, &token);
        let repo = r.repo().map_err(gh_msg)?;
        let head = gh.branch_head(&r.owner, repo, branch).await.map_err(gh_msg)?;
        let pushed = pushed_commit(&gh, &r.owner, repo, &link, branch).await;
        let unpushed = unpushed_before_pull(&state, &gh, &r.owner, repo, pushed, &head, &project_id)
            .await
            .map_err(|e| failed(app_msg(&e)))?;
        Ok(json!({ "remoteSha": head, "localSha": link.last_sync, "unpushed": unpushed.items, "localToken": unpushed.token }))
    })
    .await
}

pub(super) async fn run_auto_pull(
    state: AppState,
    user_id: String,
    project_id: String,
    link: Linked,
    token: String,
) -> Result<Value, AppError> {
    spawned(async move {
        let r = Repo::parse(&link.full);
        let gh = client(&state, &token);
        Ok(match auto_pull_inner(&state, &gh, &r, &link, &project_id, &user_id).await {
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
    link: &Linked,
    project_id: &str,
    user_id: &str,
) -> Result<Value, String> {
    let gm = |e: GithubError| app_msg(&e.into());
    let am = |e: AppError| app_msg(&e);
    let repo = r.repo().map_err(gm)?;
    let remote = gh.branch_head(&r.owner, repo, &link.branch).await.map_err(gm)?;
    if link.last_sync.as_ref() == Some(&remote) {
        return Ok(json!({ "pulled": false, "reason": "in-sync" }));
    }
    // D-301: flush, import and reload under one guard (shared with the flush, D-095).
    let (guard, now) = lock_linked(state, project_id, link).await.map_err(am)?;
    let Some(old) = link.last_sync.as_ref().filter(|old| now.last_sync.as_ref() == Some(old)) else {
        // A pull or a push finished meanwhile, so `remote` may be older than the files here.
        return Ok(json!({ "pulled": false, "reason": "in-sync" }));
    };
    state.collab.flush_locked(&guard, project_id, None).await;
    // D-446.3: merge_pull reserves the quota from its merge plan.
    let save_open = state.collab.flush_locked(&guard, project_id, None);
    let pulled = merge_pull(state, gh, &r.owner, repo, (old, &remote), project_id, save_open).await;
    settle_open_documents(state, &guard, project_id, pulled.is_ok()).await;
    let MergePull { file_count, changes, conflicts } = pulled.map_err(am)?;
    state.thumbnails.notify_project_changed(project_id);
    let summary = format!("Auto-pulled {file_count} changed files from GitHub");
    record_pull(state, project_id, user_id, changes, Some(summary)).await;
    // D-415.2: all-or-nothing; the old sync stays while files diverge.
    if conflicts.is_empty() {
        set_sync(state, project_id, &link.branch, &remote).await.map_err(am)?;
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
        PushErr::Gh(GithubError::local(app_msg(&e)))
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
    link: Linked,
    req: PushRequest,
) -> Result<Value, AppError> {
    spawned(async move {
        // The push reads files from disk: save open documents first.
        state.collab.flush_project(&project_id).await;
        let token = connected_token(&state, &user_id).await?;
        let r = Repo::parse(&link.full);
        let gh = client(&state, &token);
        // Without this check a push would find no local files and delete every file in the repository.
        let (_guard, link) = lock_linked(&state, &project_id, &link).await?;
        match push_inner(&state, &gh, &r, &link.branch, link.last_sync, &project_id, &req).await {
            Ok(v) => Ok(v),
            Err(PushErr::App(e)) => Err(e),
            Err(PushErr::Gh(e)) => {
                Err(AppError::json(StatusCode::INTERNAL_SERVER_ERROR, format!("Push failed: {}", e.detail())))
            }
        }
    })
    .await
}

/// How many files the preview of a push compares, and how large each side and all of them may be: the old text of
/// each is a request to GitHub.
const COMPARED_FILES: usize = 100;
const COMPARED_BYTES: u64 = 256 * 1024;
const COMPARED_TOTAL: u64 = 8 * 1024 * 1024;

/// A file of a push's preview. A side is None when it isn't compared: too large, not text, or past the first files.
struct PushedFile {
    path: String,
    kind: &'static str,
    large: bool,
    old: Option<String>,
    new: Option<String>,
}

fn text_of(bytes: Vec<u8>) -> Option<String> {
    String::from_utf8(bytes).ok().filter(|t| !t.contains('\0'))
}

/// D-522: what a push would send, against the commit it would be based on.
pub(super) async fn run_push_preview(
    state: AppState,
    project_id: String,
    link: Linked,
    token: String,
) -> Result<Value, AppError> {
    spawned(async move {
        state.collab.flush_project(&project_id).await;
        let gh = client(&state, &token);
        let failed = |e: AppError| {
            AppError::json(StatusCode::INTERNAL_SERVER_ERROR, format!("Could not list the changes: {}", app_msg(&e)))
        };
        push_preview(&state, &gh, &project_id, &link).await.map_err(failed)
    })
    .await
}

async fn push_preview(state: &AppState, gh: &GithubClient, project_id: &str, link: &Linked) -> Result<Value, AppError> {
    let r = Repo::parse(&link.full);
    let (owner, repo) = (r.owner.as_str(), r.repo()?);
    let base = match &link.last_sync {
        Some(sha) => sha.clone(),
        None => gh.branch_head(owner, repo, &link.branch).await?,
    };
    let tree = gh.get_tree(owner, repo, &base, "1").await.map_err(|e| match e.status {
        Some(404) => AppError::internal("the last synced commit is gone from GitHub. Pull first."),
        _ => e.into(),
    })?;
    let sizes: HashMap<String, u64> =
        tree_entries(&tree).filter_map(|e| Some((str_of(e, "path")?.to_string(), e.get("size")?.as_u64()?))).collect();
    let remote: HashMap<String, String> = tree_blobs(&tree).into_iter().collect();

    let shas = remote.clone();
    let (mut files, skipped) = on_disk(state, project_id, move |st, pid| {
        let plan = plan_push(st, pid, &shas)?;
        let mut files = Vec::new();
        let mut room = COMPARED_TOTAL;
        // Whether the file is too large to compare, and whether it is among those that are compared.
        let mut look = |before: usize, path: &str, local: u64| {
            let old = sizes.get(path).copied().unwrap_or(0);
            let large = local.max(old) > COMPARED_BYTES || local + old > room;
            let compare = !large && before < COMPARED_FILES;
            if compare {
                room -= local + old;
            }
            (large, compare)
        };
        for f in plan.changed {
            let sha = shas.get(&f.path);
            if let Some(sha) = sha.filter(|_| is_text_path(&f.path)) {
                // A push leaves this one out (D-905).
                if st.read_bytes(pid, &f.path)?.is_some_and(|bytes| is_crlf_of(&bytes, sha)) {
                    continue;
                }
            }
            let (large, compare) = look(files.len(), &f.path, f.size_bytes);
            let new = if compare { st.read_bytes(pid, &f.path)?.and_then(text_of) } else { None };
            let kind = if sha.is_some() { "modify" } else { "create" };
            files.push(PushedFile { path: f.path, kind, large, old: None, new });
        }
        for path in plan.deleted {
            let (large, compare) = look(files.len(), &path, 0);
            files.push(PushedFile { path, kind: "delete", large, old: None, new: compare.then(String::new) });
        }
        Ok((files, plan.skipped))
    })
    .await?;

    let remote = &remote;
    let compared = files.iter_mut().filter(|f| f.new.is_some());
    futures_util::stream::iter(compared.map(Ok::<_, AppError>))
        .try_for_each_concurrent(5, |f| async move {
            f.old = match remote.get(&f.path) {
                None => Some(String::new()),
                Some(sha) => match gh.get_blob(owner, repo, sha).await {
                    Ok(blob) => decode_blob_content(str_of(&blob, "content").unwrap_or("")).ok().and_then(text_of),
                    Err(e) if e.refused().is_some() => return Err(AppError::from(e)),
                    // The push does without it as well; the file is listed without a diff.
                    Err(_) => None,
                },
            };
            Ok(())
        })
        .await?;

    let lf = |side: &mut Option<String>| side.take().map(|text| if text.contains('\r') { text.replace("\r\n", "\n") } else { text });
    let texts: Vec<_> = files.iter_mut().map(|f| Some((f.path.clone(), lf(&mut f.old)?, lf(&mut f.new)?))).collect();
    let compared: Vec<bool> = texts.iter().map(Option::is_some).collect();
    // A busy server shows the list without diffs.
    let diffs = text_diffs(texts).await.ok();
    let files: Vec<Value> = files
        .iter()
        .enumerate()
        .map(|(i, f)| {
            let diff = diffs.as_ref().and_then(|d| d[i].as_ref());
            let too_large = f.large || compared[i] && diffs.is_some() && diff.is_none();
            json!({ "path": f.path, "diffType": f.kind, "unifiedDiff": diff, "tooLarge": too_large })
        })
        .collect();
    Ok(json!({ "files": files, "skipped": skipped }))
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
    let head = gh.branch_head(owner, repo, branch).await?;
    let parent = if let Some(nb) = new_branch {
        match gh.get_ref(owner, repo, &format!("heads/{nb}")).await {
            Ok(_) => {
                return Err(PushErr::App(conflict(json!({ "error": "Branch already exists", "branch": nb }))));
            }
            Err(e) if e.status == Some(404) => {}
            Err(e) => return Err(PushErr::Gh(e)),
        }
        last_sync.unwrap_or_else(|| head.clone())
    } else {
        match last_sync {
            None => {
                // D-415.3
                return Err(PushErr::App(conflict(json!({
                    "error": "This project has not been pulled from GitHub yet. Pull first, or push to a new branch.",
                    "localSha": null,
                    "remoteSha": head,
                }))));
            }
            Some(local) if local != head => {
                return Err(PushErr::App(conflict(json!({
                    "error": "Remote has new commits. Pull first.",
                    "localSha": local,
                    "remoteSha": head,
                }))));
            }
            Some(_) => {}
        }
        head
    };
    let parent_commit = gh.get_commit(owner, repo, &parent).await?;
    let base_tree = parent_commit
        .get("tree")
        .and_then(|t| str_of(t, "sha"))
        .ok_or_else(|| GithubError::local("Cannot read properties of undefined (reading 'sha')"))?
        .to_string();
    let remote_tree = gh.get_tree(owner, repo, &base_tree, "1").await?;
    let remote: HashMap<String, String> = tree_blobs(&remote_tree).into_iter().collect();

    let shas = remote.clone();
    let plan = on_disk(state, project_id, move |st, pid| plan_push(st, pid, &shas)).await?;

    // The changed files' bytes, read once; a file gone since the plan is not pushed.
    let paths: Vec<String> = plan.changed.into_iter().map(|f| f.path).collect();
    let changed: Vec<PushFile> = on_disk(state, project_id, move |st, pid| {
        let mut out = Vec::with_capacity(paths.len());
        for path in paths {
            if let Some(content) = st.read_bytes(pid, &path)? {
                out.push(PushFile { path, content });
            }
        }
        Ok(out)
    })
    .await?;
    // D-905: restore the CRLF style of files whose remote copy is CRLF.
    let to_push = match_remote_line_endings(
        changed,
        &remote,
        |sha| async move {
            let blob = gh.get_blob(owner, repo, &sha).await.map_err(|e| e.status.map_or("Error".to_string(), |s| s.to_string()))?;
            decode_blob_content(str_of(&blob, "content").unwrap_or("")).map_err(|_| "Error".to_string())
        },
        is_text_path,
    )
    .await;

    if to_push.is_empty() && plan.deleted.is_empty() {
        return Err(PushErr::App(AppError::json(StatusCode::BAD_REQUEST, "Nothing to push — all files match remote.")));
    }

    let changed_count = to_push.len();
    let mut tree_entries: Vec<Value> = futures_util::stream::iter(to_push)
        .map(|file| async move {
            let b64 = base64::engine::general_purpose::STANDARD.encode(&file.content);
            let blob = gh.create_blob(owner, repo, &b64).await?;
            Ok::<_, PushErr>(json!({ "path": file.path, "mode": "100644", "type": "blob", "sha": blob.get("sha") }))
        })
        .buffered(5)
        .try_collect()
        .await?;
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
        set_sync(state, project_id, branch, &commit_sha).await?;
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
                    out["pullRequestError"] = json!(e.detail());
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
        let repo_data = async { gh.get_repo(&r.owner, r.repo()?).await }.await.map_err(no_repo_access)?;
        let repo = r.repo()?;
        let default_branch = str_of(&repo_data, "default_branch").filter(|b| !b.is_empty()).unwrap_or("main");
        let branch = text_or(&body, "branch", default_branch)?;
        let sha = gh.branch_head(&r.owner, repo, &branch).await?;
        let tree = gh.get_tree(&r.owner, repo, &sha, "true").await?;
        let typ: Vec<String> = tree_blobs(&tree).into_iter().map(|(p, _)| p).filter(|p| p.ends_with(".typ")).collect();
        let main_file =
            if typ.is_empty() || typ.iter().any(|p| p == "main.typ") { "main.typ".to_string() } else { typ[0].clone() };
        let reservation = crate::quota::reserve(&state.db, &state.storage, &user_id, tree_blob_bytes(&tree)).await??;
        let project_id = nanoid::nanoid!();
        let project_name = text_or(&body, "projectName", repo)?;
        let (pid, name, uid, mf, f, b) =
            (project_id.clone(), project_name.clone(), user_id, main_file.clone(), full, branch);
        let max_projects = state.storage.quota().max_projects();
        // Taken before the project is in the list, so deleting it waits for its files.
        let _guard = state.project_locks.lock(&project_id).await;
        state
            .db
            .call(move |c| {
                // D-444.9: the project count runs in the transaction that inserts the row.
                let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                check_project_limits(&tx, &uid, false, max_projects)?;
                tx.execute(
                    "INSERT INTO projects (id, name, owner_id, main_file, github_repo_full_name, github_branch) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![pid, name, uid, mf, f, b],
                )?;
                tx.commit()?;
                Ok(())
            })
            .await?;
        // No history for the initial import: it is the baseline.
        let imported = full_import(&state, &gh, &r.owner, repo, &sha, &project_id, None).await;
        if imported.is_err() {
            remove_new_project(&state, project_id.clone()).await;
        }
        let file_count = imported?;
        drop(reservation);
        let sql = "UPDATE projects SET github_last_sync_sha = ?1 WHERE id = ?2";
        state.db.execute(sql, (sha, project_id.clone())).await?;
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

    #[tokio::test]
    async fn a_failed_import_leaves_no_project() {
        let tmp = tempfile::tempdir().unwrap();
        let fake = crate::github::fake::FakeGithub::start().await;
        let state = push_state(&fake, tmp.path()).await;
        fake.commit("main", &[("a.typ", b"A"), ("b.typ", b"B")]);
        let import = || run_import(state.clone(), "u1".into(), "tok".into(), json!({ "repoFullName": "o/r" }));
        let projects = || async {
            state.db.call(|c| Ok(c.query_row("SELECT count(*) FROM projects", [], |r| r.get::<_, i64>(0))?)).await.unwrap()
        };
        let folders = || std::fs::read_dir(state.storage.projects_dir()).unwrap().count();
        let sql = |sql: &'static str| state.db.execute(sql, []);

        let sha_b = crate::github::sync::git_blob_sha(b"B");
        fake.fail("GET", &format!("/git/blobs/{sha_b}"), 404, "Blob gone");
        assert!(import().await.is_err(), "a download fails");
        assert_eq!((projects().await, folders()), (1, 0), "only the row that was there before");
        fake.clear_failures();

        // The files are on disk when their rows fail.
        sql("CREATE TRIGGER no_rows BEFORE INSERT ON project_files BEGIN SELECT RAISE(ABORT, 'no'); END").await.unwrap();
        assert!(import().await.is_err(), "the file rows fail");
        assert_eq!((projects().await, folders()), (1, 0));
        sql("DROP TRIGGER no_rows").await.unwrap();

        import().await.unwrap();
        assert_eq!(folders(), 1);
        assert_eq!(projects().await, 2);
    }

    /// What is saved while a pull or an auto-pull downloads is not replaced.
    #[tokio::test]
    async fn work_saved_during_a_download_is_kept() {
        let tmp = tempfile::tempdir().unwrap();
        let fake = crate::github::fake::FakeGithub::start().await;
        let state = push_state(&fake, tmp.path()).await;
        let old = fake.commit("main", &[("a.typ", b"one"), ("b.typ", b"b")]);
        fake.commit("main", &[("a.typ", b"two"), ("b.typ", b"b")]);
        fake.delay("GET", &format!("/git/blobs/{}", crate::github::sync::git_blob_sha(b"two")), 300);
        let edit = |path: &'static str, text: &'static [u8]| {
            let storage = state.storage.clone();
            async move {
                tokio::time::sleep(Duration::from_millis(150)).await;
                storage.write_file("p1", path, text).unwrap();
            }
        };
        state.db.execute("UPDATE projects SET github_last_sync_sha = ?1", [old.clone()]).await.unwrap();
        state.storage.write_file("p1", "a.typ", b"one").unwrap();
        state.storage.write_file("p1", "b.typ", b"b").unwrap();

        let (pull, ()) = tokio::join!(switch(&state, link("main", Some(&old)), None), edit("a.typ", b"typed"));
        assert!(matches!(pull, Err(AppError::Json { status: StatusCode::CONFLICT, .. })), "{pull:?}");
        assert_eq!(state.storage.read_text("p1", "a.typ").unwrap().as_deref(), Some("typed"));
        assert_eq!(synced(&state).await, ("main".into(), Some(old.clone())));

        state.storage.write_file("p1", "a.typ", b"one").unwrap();
        let (auto, ()) = tokio::join!(auto_pull(&state, link("main", Some(&old))), edit("a.typ", b"typed"));
        assert_eq!(auto.unwrap(), json!({ "pulled": false, "reason": "diverged", "conflicts": ["a.typ"] }));
        assert_eq!(state.storage.read_text("p1", "a.typ").unwrap().as_deref(), Some("typed"));

        // An auto-pull leaves b.typ alone, so that one may change.
        state.storage.write_file("p1", "a.typ", b"one").unwrap();
        let (auto, ()) = tokio::join!(auto_pull(&state, link("main", Some(&old))), edit("b.typ", b"typed"));
        assert_eq!(auto.unwrap()["pulled"], true);
        assert_eq!(state.storage.read_text("p1", "a.typ").unwrap().as_deref(), Some("two"));
        assert_eq!(state.storage.read_text("p1", "b.typ").unwrap().as_deref(), Some("typed"));
    }

    /// D-511: what a switch replaces and removes is in the history.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_switch_records_what_it_replaces() {
        let _g = crate::history::test_lock();
        let tmp = tempfile::tempdir().unwrap();
        let fake = crate::github::fake::FakeGithub::start().await;
        let state = push_state(&fake, tmp.path()).await;
        let old = fake.commit("main", &[("a.typ", b"main"), ("only-main.typ", b"m")]);
        fake.commit("other", &[("a.typ", b"other")]);
        state.storage.write_file("p1", "a.typ", b"main").unwrap();
        state.storage.write_file("p1", "only-main.typ", b"m").unwrap();
        state.db.execute("UPDATE projects SET github_last_sync_sha = ?1", [old.clone()]).await.unwrap();
        switch(&state, link("main", Some(&old)), Some("other")).await.unwrap();
        let texts = state.db.call(|c| Ok(crate::history::kept_texts(c))).await.unwrap();
        let text = |t: &str| Some(t.to_owned());
        assert_eq!(texts, [(text("m"), None), (text("main"), text("other"))]);
    }

    /// The project is deleted while a pull, an auto-pull and a push wait for its lock.
    #[tokio::test]
    async fn sync_of_a_deleted_project_touches_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let fake = crate::github::fake::FakeGithub::start().await;
        let state = push_state(&fake, tmp.path()).await;
        let c1 = fake.commit("main", &[("a.typ", b"one")]);
        let c2 = fake.commit("main", &[("a.typ", b"two")]);
        let guard = state.project_locks.lock("p1").await;
        let pull = switch(&state, link("main", Some(&c1)), None);
        let auto = auto_pull(&state, link("main", Some(&c1)));
        let push = run_push(state.clone(), "u1".into(), "p1".into(), link("main", Some(&c2)), req(None, false));
        let delete = async {
            tokio::time::sleep(Duration::from_millis(200)).await;
            state.db.execute("DELETE FROM projects", []).await.unwrap();
            drop(guard);
        };
        let (pull, auto, push, ()) = tokio::join!(pull, auto, push, delete);
        for answer in [pull, push] {
            assert!(matches!(answer, Err(AppError::Json { status: StatusCode::NOT_FOUND, .. })), "{answer:?}");
        }
        assert_eq!(auto.unwrap(), json!({ "pulled": false, "reason": "error", "error": "Project not found" }));
        assert_eq!(fake.branch_sha("main"), Some(c2), "nothing was pushed");
        assert!(!state.storage.project_dir("p1").unwrap().exists());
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
        let link = link("main", last_sync_of(state).await.as_deref());
        run_push(state.clone(), "u1".into(), "p1".into(), link, r).await
    }

    fn link(branch: &str, last_sync: Option<&str>) -> Linked {
        Linked { full: "o/r".into(), branch: branch.into(), last_sync: last_sync.map(String::from) }
    }

    async fn auto_pull(state: &AppState, link: Linked) -> Result<Value, AppError> {
        run_auto_pull(state.clone(), "u1".into(), "p1".into(), link, "tok".into()).await
    }

    /// A pull with `to` as the branch of its body.
    async fn switch(state: &AppState, link: Linked, to: Option<&str>) -> Result<Value, AppError> {
        let req = PullRequest { branch: to.map(String::from), ..Default::default() };
        run_pull(state.clone(), "u1".into(), "p1".into(), link, "tok".into(), req).await
    }

    /// The branch and last sync the database has.
    async fn synced(state: &AppState) -> (String, Option<String>) {
        let sql = "SELECT github_branch, github_last_sync_sha FROM projects WHERE id = 'p1'";
        state.db.query_opt(sql, [], |r| Ok((r.get(0)?, r.get(1)?))).await.unwrap().unwrap()
    }

    /// D-521: a push, an auto-pull and a pull meant for the old branch wait while the project is switched to another.
    #[tokio::test]
    async fn what_waits_for_a_switch_does_not_touch_the_old_branch_or_the_files() {
        let tmp = tempfile::tempdir().unwrap();
        let fake = crate::github::fake::FakeGithub::start().await;
        let state = push_state(&fake, tmp.path()).await;
        let old = fake.commit("main", &[("a.typ", b"main")]);
        let new = fake.commit("feat/ü", &[("a.typ", b"feature"), ("b.typ", b"b")]);
        state.storage.write_file("p1", "a.typ", b"main").unwrap();
        state.db.execute("UPDATE projects SET github_last_sync_sha = ?1", [old.clone()]).await.unwrap();

        // The switch has the lock while it downloads; the others ask meanwhile.
        fake.delay("GET", "/git/blobs/", 600);
        let later = || tokio::time::sleep(Duration::from_millis(200));
        let (switched, push, auto, pull) = tokio::join!(
            switch(&state, link("main", Some(&old)), Some("feat/ü")),
            async { later().await; run_push(state.clone(), "u1".into(), "p1".into(), link("main", Some(&old)), req(None, false)).await },
            async { later().await; fake.commit("main", &[("a.typ", b"newer")]); auto_pull(&state, link("main", Some(&old))).await },
            async { later().await; switch(&state, link("main", Some(&old)), None).await },
        );
        assert_eq!(switched.unwrap()["commitSha"], new);
        for refused in [push, pull] {
            assert!(matches!(refused, Err(AppError::Json { status: StatusCode::PRECONDITION_FAILED, .. })), "{refused:?}");
        }
        assert_eq!(auto.unwrap()["pulled"], false);
        assert!(fake.created_blobs().is_empty() && fake.ref_updates().is_empty(), "nothing was pushed");
        assert_eq!(state.storage.read_text("p1", "a.typ").unwrap().as_deref(), Some("feature"));
        assert_eq!(synced(&state).await, ("feat/ü".into(), Some(new)));
    }

    /// An auto-pull that read an older head than the pull it waited for.
    #[tokio::test]
    async fn an_auto_pull_never_goes_back_to_an_older_commit() {
        let tmp = tempfile::tempdir().unwrap();
        let fake = crate::github::fake::FakeGithub::start().await;
        let state = push_state(&fake, tmp.path()).await;
        let c1 = fake.commit("main", &[("a.typ", b"one")]);
        fake.commit("main", &[("a.typ", b"two")]);
        state.db.execute("UPDATE projects SET github_last_sync_sha = ?1", [c1.clone()]).await.unwrap();
        let guard = state.project_locks.lock("p1").await;
        let meanwhile = async {
            tokio::time::sleep(Duration::from_millis(200)).await;
            state.storage.write_file("p1", "a.typ", b"three").unwrap();
            state.db.execute("UPDATE projects SET github_last_sync_sha = 'c3'", []).await.unwrap();
            drop(guard);
        };
        let (auto, ()) = tokio::join!(auto_pull(&state, link("main", Some(&c1))), meanwhile);
        assert_eq!(auto.unwrap(), json!({ "pulled": false, "reason": "in-sync" }));
        assert_eq!(state.storage.read_text("p1", "a.typ").unwrap().as_deref(), Some("three"));
        assert_eq!(synced(&state).await.1.as_deref(), Some("c3"));
    }

    #[tokio::test]
    async fn a_failed_switch_stays_on_the_old_branch() {
        let tmp = tempfile::tempdir().unwrap();
        let fake = crate::github::fake::FakeGithub::start().await;
        let state = push_state(&fake, tmp.path()).await;
        let old = fake.commit("main", &[("a.typ", b"main")]);
        fake.commit("other", &[("a.typ", b"other")]);
        state.storage.write_file("p1", "a.typ", b"main").unwrap();
        state.db.execute("UPDATE projects SET github_last_sync_sha = ?1", [old.clone()]).await.unwrap();
        let to_other = || switch(&state, link("main", Some(&old)), Some("other"));

        assert!(switch(&state, link("main", Some(&old)), Some("gone")).await.is_err());
        fake.fail("GET", "/git/blobs/", 500, "boom");
        assert!(to_other().await.is_err());
        assert_eq!(synced(&state).await, ("main".into(), Some(old.clone())), "nothing was written");
        fake.clear_failures();

        // The files are in place when their rows fail: they are no longer those of `old`, so no plain push.
        state.db.execute("CREATE TRIGGER no_rows BEFORE INSERT ON project_files BEGIN SELECT RAISE(ABORT, 'no'); END", []).await.unwrap();
        assert!(to_other().await.is_err());
        assert_eq!(synced(&state).await, ("main".into(), None));
        assert!(matches!(push(&state, req(None, false)).await, Err(AppError::Json { status: StatusCode::CONFLICT, .. })));
        assert_eq!(fake.branch_sha("main"), Some(old));
    }

    /// Only what isn't on GitHub is asked about, unless the branch it was pushed to is gone.
    #[tokio::test]
    async fn the_question_before_a_switch() {
        let tmp = tempfile::tempdir().unwrap();
        let fake = crate::github::fake::FakeGithub::start().await;
        let state = push_state(&fake, tmp.path()).await;
        let old = fake.commit("main", &[("a.typ", b"main"), ("b.typ", b"b")]);
        fake.commit("other", &[("a.typ", b"other")]);
        for (path, text) in [("a.typ", "main"), ("b.typ", "b"), ("mine.typ", "mine")] {
            state.storage.write_file("p1", path, text.as_bytes()).unwrap();
        }
        let asked = || async {
            let link = link("main", Some(&old));
            let v = run_pull_preview(state.clone(), "p1".into(), link, Some("other".into()), "tok".into()).await.unwrap();
            v["unpushed"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap().to_string()).collect::<Vec<_>>()
        };
        assert_eq!(asked().await, ["mine.typ"]);
        fake.fail("GET", "/git/ref/heads%2Fmain", 404, "Not Found");
        assert_eq!(asked().await, ["a.typ", "b.typ", "mine.typ"]);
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

    #[tokio::test]
    async fn the_preview_lists_what_a_push_sends() {
        let fake = crate::github::fake::FakeGithub::start().await;
        let tmp = tempfile::tempdir().unwrap();
        let state = push_state(&fake, tmp.path()).await;
        let big = vec![b'x'; COMPARED_BYTES as usize + 1];
        let (lf, crlf) = ("x\n".repeat(200_000), "x\r\n".repeat(200_000));
        let sync = fake.commit("main", &[
            ("eol.csv", crlf.as_bytes()), ("same.typ", b"same\n"), ("a.typ", b"one\ntwo\n"), ("crlf.typ", b"1\r\n2\r\n"), ("eol.typ", b"1\r\n2\r\n"),
            ("gone/x.tex", b"gone\n"), ("pic.png", b"\0one"), ("big.csv", &big),
        ]);
        fake.commit("main", &[("a.typ", b"moved on\n")]);
        for (path, bytes) in [
            ("eol.csv", lf.as_bytes()), ("same.typ", b"same\n"), ("a.typ", b"one\n2\n"), ("crlf.typ", b"1\n3\n"), ("eol.typ", b"1\n2\n"),
            ("pic.png", b"\0two"), ("big.csv", b"small\n"), ("n\u{fc}/new.typ", b"new\n"), ("huge.csv", &big), ("empty.typ", b""),
        ] {
            state.storage.write_file("p1", path, bytes).unwrap();
        }
        state.db.execute("UPDATE projects SET github_last_sync_sha = ?1", [sync.clone()]).await.unwrap();
        let link = || link("main", Some(&sync));
        let preview = run_push_preview(state.clone(), "p1".into(), link(), "tok".into()).await.unwrap();
        let files = preview["files"].as_array().unwrap();
        let mut shown: Vec<(&str, &str, bool)> = files
            .iter()
            .map(|f| (f["path"].as_str().unwrap(), f["diffType"].as_str().unwrap(), f["tooLarge"].as_bool().unwrap()))
            .collect();
        shown.sort();
        let expected = [
            ("a.typ", "modify", false), ("big.csv", "modify", true), ("crlf.typ", "modify", false), ("empty.typ", "create", false),
            ("gone/x.tex", "delete", false), ("huge.csv", "create", true), ("n\u{fc}/new.typ", "create", false), ("pic.png", "modify", false),
        ];
        assert_eq!(shown, expected);
        let diff = |path: &str| files.iter().find(|f| f["path"] == path).unwrap()["unifiedDiff"].as_str();
        assert!(diff("a.typ").unwrap().ends_with("@@ -1,2 +1,2 @@\n one\n-two\n+2\n"));
        assert!(diff("crlf.typ").unwrap().ends_with(" 1\n-2\n+3\n"));
        assert!(diff("gone/x.tex").unwrap().ends_with("-gone\n"));
        assert!(diff("n\u{fc}/new.typ").unwrap().ends_with("+new\n"));
        assert_eq!((diff("pic.png"), diff("big.csv"), diff("huge.csv")), (None, None, None));
        assert!(!fake.log().iter().any(|l| !l.starts_with("GET")), "nothing was sent");

        // A file GitHub doesn't send is listed without its difference.
        fake.fail("GET", &format!("/git/blobs/{}", crate::github::sync::git_blob_sha(b"one\ntwo\n")), 500, "boom");
        let again = run_push_preview(state.clone(), "p1".into(), link(), "tok".into()).await.unwrap();
        assert_eq!(again["files"].as_array().unwrap().iter().filter(|f| f["unifiedDiff"].is_null()).count(), 4);
        fake.clear_failures();
        let gone = run_push_preview(state.clone(), "p1".into(), self::link("main", Some("gone")), "tok".into()).await;
        assert!(app_msg(&gone.unwrap_err()).ends_with("gone from GitHub. Pull first."));

        // The push sends exactly these.
        let push = run_push(state.clone(), "u1".into(), "p1".into(), link(), req(Some("b"), false)).await.unwrap();
        assert_eq!((push["changedFiles"].as_u64(), push["deletedFiles"].as_u64()), (Some(7), Some(1)));
    }

    #[tokio::test]
    async fn the_preview_compares_only_the_first_files() {
        let fake = crate::github::fake::FakeGithub::start().await;
        let tmp = tempfile::tempdir().unwrap();
        let state = push_state(&fake, tmp.path()).await;
        let paths: Vec<String> = (0..COMPARED_FILES + 20).map(|i| format!("f{i:03}.typ")).collect();
        let sync = fake.commit("main", &paths.iter().map(|p| (p.as_str(), &b"old\n"[..])).collect::<Vec<_>>());
        for p in &paths[..COMPARED_FILES - 10] {
            state.storage.write_file("p1", p, b"new\n").unwrap();
        }
        let preview = run_push_preview(state.clone(), "p1".into(), link("main", Some(&sync)), "tok".into()).await.unwrap();
        let files = preview["files"].as_array().unwrap();
        assert_eq!(files.len(), paths.len());
        assert_eq!(files.iter().filter(|f| f["unifiedDiff"].is_string()).count(), COMPARED_FILES);
        assert_eq!(fake.log().iter().filter(|l| l.contains("/git/blobs/")).count(), COMPARED_FILES);
    }

    /// D-524: b.typ is missing from the cut list, not from the repository.
    #[tokio::test]
    async fn nothing_works_with_a_cut_file_list() {
        let fake = crate::github::fake::FakeGithub::start().await;
        let tmp = tempfile::tempdir().unwrap();
        let state = push_state(&fake, tmp.path()).await;
        let old = fake.commit("main", &[("a.typ", b"a"), ("b.typ", b"b")]);
        fake.commit("main", &[("a.typ", b"a2"), ("b.typ", b"b")]);
        for (path, text) in [("a.typ", b"a"), ("b.typ", b"b")] {
            state.storage.write_file("p1", path, text).unwrap();
        }
        state.db.execute("UPDATE projects SET github_last_sync_sha = ?1", [old.clone()]).await.unwrap();
        let link = || link("main", Some(&old));
        let pull_preview = || run_pull_preview(state.clone(), "p1".into(), link(), None, "tok".into());
        // Only the older of the two lists is cut.
        fake.cut(&old);
        let mut answers = vec![auto_pull(&state, link()).await, pull_preview().await];
        fake.cut(&fake.commit("main", &[("a.typ", b"a3"), ("b.typ", b"b")]));
        answers.push(auto_pull(&state, link()).await);
        answers.push(switch(&state, link(), None).await);
        answers.push(pull_preview().await);
        answers.push(run_push_preview(state.clone(), "p1".into(), link(), "tok".into()).await);
        answers.push(run_push(state.clone(), "u1".into(), "p1".into(), link(), req(Some("b"), false)).await);
        for (i, answer) in answers.iter().enumerate() {
            let said = match answer {
                Ok(v) => v.to_string(),
                Err(e) => app_msg(e),
            };
            assert!(said.contains("GitHub lists only part of this repository"), "{i}: {said}");
        }
        assert!(fake.log().iter().all(|l| l.starts_with("GET ")), "nothing was sent");
        assert_eq!(state.storage.read_text("p1", "a.typ").unwrap().as_deref(), Some("a"));
        assert_eq!(state.storage.read_text("p1", "b.typ").unwrap().as_deref(), Some("b"));
    }

    async fn preview_token(state: &AppState, last_sync: Option<String>) -> String {
        let link = link("main", last_sync.as_deref());
        let v = run_pull_preview(state.clone(), "p1".into(), link, None, "tok".into()).await.unwrap();
        v["localToken"].as_str().unwrap().to_string()
    }

    async fn pull(state: &AppState, local: Option<String>) -> Result<Value, AppError> {
        let req = PullRequest { local, ..Default::default() };
        run_pull(state.clone(), "u1".into(), "p1".into(), link("main", None), "tok".into(), req).await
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
        let body = auto_pull(&state, link("main", Some(&c1))).await.unwrap();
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
