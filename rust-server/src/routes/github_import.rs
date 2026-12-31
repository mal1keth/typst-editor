//! D-523: imports in the background. A running import is a row of `github_imports`. The project comes into being
//! only at the end, with all its files, so nobody can open half of one. A failed import stays as a row with its error.

use std::collections::HashSet;

use axum::http::StatusCode;
use rusqlite::{params, TransactionBehavior};
use serde_json::{json, Value};

use super::github::{app_msg, client, no_repo_access, text_or, tree_blob_bytes, Repo};
use super::github_sync_routes::spawned;
use crate::error::AppError;
use crate::github::staging::{apply_full, download, Staging};
use crate::github::sync::{file_rows, on_disk, tree_items};
use crate::github::{str_of, Blob, GithubClient};
use crate::http::json::opt_str;
use crate::new_project::{check_project_limits, insert_file_rows};
use crate::state::AppState;

/// How many imports of one account run at a time.
const MAX_RUNNING: i64 = 3;

struct Import {
    id: String,
    user_id: String,
    name: String,
    main_file: String,
    full: String,
    branch: String,
    sha: String,
}

/// POST /import after the auth, input and token checks: what can be refused is refused here, then the files are
/// fetched on a task of their own.
pub(super) async fn start(state: AppState, user_id: String, token: String, body: Value) -> Result<Value, AppError> {
    let full = opt_str(&body, "repoFullName")?.unwrap_or("").to_string();
    let r = Repo::parse(&full);
    let gh = client(&state, &token);
    let repo_data = async { gh.get_repo(&r.owner, r.repo()?).await }.await.map_err(no_repo_access)?;
    let repo = r.repo()?;
    let default_branch = str_of(&repo_data, "default_branch").filter(|b| !b.is_empty()).unwrap_or("main");
    let branch = text_or(&body, "branch", default_branch)?;
    let sha = gh.branch_head(&r.owner, repo, &branch).await?;
    let tree = gh.get_tree(&r.owner, repo, &sha, "true").await?;
    let (blobs, dirs) = tree_items(&tree);
    let typ: Vec<&String> = blobs.iter().map(|(p, _)| p).filter(|p| p.ends_with(".typ")).collect();
    let main_file = typ.iter().find(|p| **p == "main.typ").or(typ.first()).map_or("main.typ", |p| p.as_str());
    let import = Import {
        id: nanoid::nanoid!(),
        user_id,
        name: text_or(&body, "projectName", repo)?,
        main_file: main_file.to_string(),
        full,
        branch,
        sha,
    };
    let answer = json!({
        "ok": true,
        "projectId": import.id,
        "projectName": import.name,
        "fileCount": blobs.len(),
        "typFileCount": typ.len(),
        "mainFile": main_file,
    });

    let reservation = crate::quota::reserve(&state.db, &state.storage, &import.user_id, tree_blob_bytes(&tree)).await??;
    let max_projects = state.storage.quota().max_projects();
    let (id, user, name, repo) = (import.id.clone(), import.user_id.clone(), import.name.clone(), import.full.clone());
    state
        .db
        .call(move |c| {
            let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
            // Running imports count as projects (`count_projects`).
            check_project_limits(&tx, &user, false, max_projects)?;
            let running = "SELECT COUNT(*) FROM github_imports WHERE user_id = ?1 AND error IS NULL";
            if tx.query_row(running, [&user], |r| r.get::<_, i64>(0))? >= MAX_RUNNING {
                let msg = "Too many imports at a time. Try again when one of them is done.";
                return Err(AppError::json(StatusCode::TOO_MANY_REQUESTS, msg));
            }
            let failed = "DELETE FROM github_imports WHERE user_id = ?1 AND repo = ?2 AND error IS NOT NULL";
            tx.execute(failed, [&user, &repo])?;
            tx.execute("INSERT INTO github_imports (id, user_id, name, repo) VALUES (?1, ?2, ?3, ?4)", [id, user, name, repo])?;
            tx.commit()?;
            Ok(())
        })
        .await?;

    tokio::spawn(async move {
        let id = import.id.clone();
        let (st, max) = (state.clone(), max_projects);
        // The reservation is held until the project is in the database.
        let done = spawned(async move {
            let _reservation = reservation;
            fetch(&st, &gh, import, blobs, dirs, max).await
        });
        if let Err(e) = done.await {
            tracing::warn!("Import {id} failed: {}", app_msg(&e));
            let shown = match e {
                AppError::Internal(_) => "Something went wrong on the server. Import it again.".to_string(),
                refused => app_msg(&refused),
            };
            fail(&state, id, shown).await;
        }
    });
    Ok(answer)
}

async fn fetch(
    state: &AppState,
    gh: &GithubClient,
    import: Import,
    blobs: Vec<Blob>,
    dirs: Vec<String>,
    max_projects: u64,
) -> Result<(), AppError> {
    let r = Repo::parse(&import.full);
    let staging = Staging::new(&state.storage)?;
    let sizes = download(gh, &r.owner, r.repo()?, &blobs, &staging).await?;
    let rows = file_rows(&blobs, &dirs, &sizes);
    let paths: Vec<String> = blobs.into_iter().map(|(path, _)| path).collect();
    on_disk(state, &import.id, move |st, id| apply_full(st, id, &staging, &paths, &dirs, &HashSet::new())).await?;
    state
        .db
        .call(move |c| {
            let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if tx.execute("DELETE FROM github_imports WHERE id = ?1 AND error IS NULL", [&import.id])? == 0 {
                return Err(AppError::internal("The import was stopped."));
            }
            check_project_limits(&tx, &import.user_id, false, max_projects)?;
            tx.execute(
                "INSERT INTO projects (id, name, owner_id, main_file, github_repo_full_name, github_branch, github_last_sync_sha) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![import.id, import.name, import.user_id, import.main_file, import.full, import.branch, import.sha],
            )?;
            // No history for the initial import: it is the baseline.
            insert_file_rows(&tx, &import.id, &rows)?;
            tx.commit()?;
            Ok(())
        })
        .await
}

/// Takes back the files of an import that has no project, and leaves its row with the error.
async fn fail(state: &AppState, id: String, error: String) {
    let project = state.db.query_opt("SELECT 1 FROM projects WHERE id = ?1", [id.clone()], |r| r.get::<_, i64>(0)).await;
    if matches!(project, Ok(None)) {
        let (storage, ids) = (state.storage.clone(), [id.clone()]);
        let _ = tokio::task::spawn_blocking(move || storage.remove_project_dirs(&ids)).await;
    }
    let sql = "UPDATE github_imports SET error = ?1 WHERE id = ?2";
    if let Err(e) = state.db.execute(sql, [error, id.clone()]).await {
        tracing::error!("Could not record that import {id} failed: {e}");
    }
}

/// At start: an import that still runs in the database was cut off with the server.
pub async fn end_interrupted(state: &AppState) -> Result<(), AppError> {
    let sql = "SELECT id FROM github_imports WHERE error IS NULL";
    let ids = state
        .db
        .call(move |c| Ok(c.prepare(sql)?.query_map([], |r| r.get(0))?.collect::<Result<Vec<String>, _>>()?))
        .await?;
    for id in ids {
        fail(state, id, "The server was restarted before it was done. Import it again.".into()).await;
    }
    Ok(())
}

/// The account's running and failed imports, newest first.
pub(super) async fn list(state: &AppState, user_id: String) -> Result<Vec<Value>, AppError> {
    let sql = "SELECT id, name, repo, error FROM github_imports WHERE user_id = ?1 ORDER BY rowid DESC";
    let row = |r: &rusqlite::Row<'_>| {
        let error: Option<String> = r.get(3)?;
        Ok(json!({ "id": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?, "repo": r.get::<_, String>(2)?, "error": error }))
    };
    state.db.call(move |c| Ok(c.prepare(sql)?.query_map([user_id], row)?.collect::<Result<_, _>>()?)).await
}

/// Forgets a failed import.
pub(super) async fn dismiss(state: &AppState, user_id: String, id: String) -> Result<(), AppError> {
    let sql = "DELETE FROM github_imports WHERE id = ?1 AND user_id = ?2 AND error IS NOT NULL";
    state.db.execute(sql, [id, user_id]).await.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::fake::FakeGithub;
    use crate::github::sync::git_blob_sha;
    use crate::routes::github_sync_routes::tests::push_state;
    use std::time::Duration;

    async fn import(state: &AppState) -> Result<String, AppError> {
        let answer = start(state.clone(), "u1".into(), "tok".into(), json!({ "repoFullName": "o/r" })).await?;
        Ok(answer["projectId"].as_str().unwrap().to_string())
    }

    async fn imports(state: &AppState) -> Vec<Value> {
        list(state, "u1".into()).await.unwrap()
    }

    /// Waits until nothing runs; the errors that are left.
    async fn errors(state: &AppState) -> Vec<String> {
        loop {
            let now = imports(state).await;
            if now.iter().all(|i| !i["error"].is_null()) {
                return now.iter().map(|i| i["error"].as_str().unwrap().to_string()).collect();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    async fn projects(state: &AppState) -> i64 {
        state.db.call(|c| Ok(c.query_row("SELECT count(*) FROM projects", [], |r| r.get(0))?)).await.unwrap()
    }

    fn folders(state: &AppState) -> usize {
        std::fs::read_dir(state.storage.projects_dir()).map_or(0, |d| d.count())
    }

    #[tokio::test]
    async fn the_project_appears_only_when_it_is_whole() {
        let (tmp, fake) = (tempfile::tempdir().unwrap(), FakeGithub::start().await);
        let state = push_state(&fake, tmp.path()).await;
        let head = fake.commit("main", &[("a.typ", b"A"), ("d/b.typ", b"B")]);
        fake.delay("GET", &format!("/git/blobs/{}", git_blob_sha(b"B")), 300);
        let id = import(&state).await.unwrap();
        assert_eq!(imports(&state).await, [json!({ "id": id, "name": "r", "repo": "o/r", "error": null })]);
        assert_eq!((projects(&state).await, folders(&state)), (1, 0), "the row that was there before");
        dismiss(&state, "u1".into(), id.clone()).await.unwrap();
        assert_eq!(imports(&state).await.len(), 1, "a running import can't be dismissed");

        assert!(errors(&state).await.is_empty());
        let sql = "SELECT github_last_sync_sha, main_file FROM projects WHERE id = ?1";
        let row = state.db.query_opt(sql, [id.clone()], |r| Ok((r.get(0)?, r.get(1)?))).await.unwrap();
        assert_eq!(row, Some((head, "a.typ".to_string())));
        assert_eq!(state.storage.read_text(&id, "d/b.typ").unwrap().as_deref(), Some("B"));
    }

    #[tokio::test]
    async fn a_failed_import_leaves_only_its_error() {
        let (tmp, fake) = (tempfile::tempdir().unwrap(), FakeGithub::start().await);
        let state = push_state(&fake, tmp.path()).await;
        fake.commit("main", &[("a.typ", b"A"), ("b.typ", b"B")]);

        fake.fail("GET", &format!("/git/blobs/{}", git_blob_sha(b"B")), 403, "API rate limit exceeded for user ID 1.");
        import(&state).await.unwrap();
        assert_eq!(errors(&state).await, ["GitHub's limit on requests is used up for now. Try again later."]);
        assert_eq!((projects(&state).await, folders(&state)), (1, 0));
        fake.clear_failures();
        fake.fail("GET", "/git/blobs/", 500, "boom");
        import(&state).await.unwrap();
        assert_eq!(errors(&state).await, ["GitHub didn't send all files: boom. Try again later."]);
        fake.clear_failures();

        // The files are in place when their rows fail. The next import replaces the old error.
        let sql = |sql: &'static str| state.db.execute(sql, []);
        sql("CREATE TRIGGER no_rows BEFORE INSERT ON project_files BEGIN SELECT RAISE(ABORT, 'no'); END").await.unwrap();
        let id = import(&state).await.unwrap();
        assert_eq!(errors(&state).await, ["Something went wrong on the server. Import it again."]);
        assert_eq!((projects(&state).await, folders(&state)), (1, 0));
        dismiss(&state, "u2".into(), id.clone()).await.unwrap();
        assert_eq!(imports(&state).await.len(), 1, "somebody else's");
        dismiss(&state, "u1".into(), id).await.unwrap();
        assert!(imports(&state).await.is_empty());
        sql("DROP TRIGGER no_rows").await.unwrap();

        import(&state).await.unwrap();
        assert!(errors(&state).await.is_empty());
        assert_eq!((projects(&state).await, folders(&state)), (2, 1));
    }

    #[tokio::test]
    async fn a_restart_ends_what_was_running_and_removes_no_project() {
        let (tmp, fake) = (tempfile::tempdir().unwrap(), FakeGithub::start().await);
        let state = push_state(&fake, tmp.path()).await;
        for (id, error) in [("cut", None), ("p1", None), ("old", Some("no access"))] {
            let sql = "INSERT INTO github_imports (id, user_id, name, repo, error) VALUES (?1, 'u1', 'N', 'o/r', ?2)";
            state.db.execute(sql, (id, error)).await.unwrap();
            state.storage.write_file(id, "a.typ", b"A").unwrap();
        }
        end_interrupted(&state).await.unwrap();
        assert!(!state.storage.project_dir("cut").unwrap().exists());
        assert!(state.storage.project_dir("p1").unwrap().exists(), "p1 is a project");
        let errors: Vec<Value> = imports(&state).await.into_iter().map(|i| i["error"].clone()).collect();
        let cut = json!("The server was restarted before it was done. Import it again.");
        assert_eq!(errors, [json!("no access"), cut.clone(), cut]);
        assert_eq!(projects(&state).await, 1);
    }

    #[tokio::test]
    async fn only_so_many_at_a_time() {
        let (tmp, fake) = (tempfile::tempdir().unwrap(), FakeGithub::start().await);
        let state = push_state(&fake, tmp.path()).await;
        fake.commit("main", &[("a.typ", b"A")]);
        fake.delay("GET", "/git/blobs/", 1500);
        for _ in 0..MAX_RUNNING {
            import(&state).await.unwrap();
        }
        let refused = import(&state).await;
        assert!(matches!(refused, Err(AppError::Json { status: StatusCode::TOO_MANY_REQUESTS, .. })), "{refused:?}");
        let count = |c: &mut rusqlite::Connection| Ok(crate::db::users::count_projects(c, "u1")?);
        assert_eq!(state.db.call(count).await.unwrap(), 1 + MAX_RUNNING as u64, "running imports count as projects");
        assert!(errors(&state).await.is_empty());
        assert_eq!(state.db.call(count).await.unwrap(), 1 + MAX_RUNNING as u64);
    }
}
