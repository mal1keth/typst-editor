//! Template ownership, hand-over and the template queries (lib/templates.ts:110-142, 318-383).

pub mod seed;

pub use seed::{seed_templates, SeedReport};

use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde::Serialize;

use crate::config::Config;
use crate::db::models::{ProjectRow, PROJECT_COLUMNS};
use crate::db::Db;
use crate::error::AppError;
use crate::state::AppState;
use crate::time::now_iso;

pub const TEMPLATE_CATEGORIES: [&str; 4] = ["accounting", "legal", "internal", "personal"];

const MAX_SLUG_LENGTH: usize = 64;
const SYSTEM_PROVIDER: &str = "system";
const SYSTEM_PROVIDER_ID: &str = "templates";
const SYSTEM_DISPLAY_NAME: &str = "Templates";

/// `^[a-z0-9]+(-[a-z0-9]+)*$`, at most 64 characters, not a category name.
pub fn is_valid_template_slug(s: &str) -> bool {
    if s.is_empty() || s.len() > MAX_SLUG_LENGTH || TEMPLATE_CATEGORIES.contains(&s) {
        return false;
    }
    s.split('-')
        .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateSummary {
    pub slug: String,
    pub name: String,
    pub category: String,
    pub description: String,
    pub order: i64,
    pub updated: String,
    pub thumbnail_url: String,
}

pub fn to_template_summary(row: &ProjectRow) -> TemplateSummary {
    let slug = row.template_slug.clone().unwrap_or_default();
    TemplateSummary {
        name: row.name.clone(),
        category: row.template_category.clone().unwrap_or_default(),
        description: row.template_description.clone().unwrap_or_default(),
        order: row.template_order.unwrap_or(0),
        updated: row.template_updated.clone().unwrap_or_default(),
        thumbnail_url: format!("/api/templates/{slug}/thumbnail.png"),
        slug,
    }
}

/// Visible templates (`is_template = 1`), ordered by template_order, template_slug.
pub async fn list_templates(db: &Db) -> Result<Vec<TemplateSummary>, AppError> {
    db.call(|conn| {
        let mut stmt = conn.prepare(&format!(
            "SELECT {PROJECT_COLUMNS} FROM projects WHERE is_template = 1 AND template_slug IS NOT NULL \
             ORDER BY template_order ASC, template_slug ASC"
        ))?;
        let rows = stmt.query_map([], ProjectRow::from_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(to_template_summary(&row?));
        }
        Ok(out)
    })
    .await
}

fn find_template_blocking(conn: &rusqlite::Connection, slug: &str) -> rusqlite::Result<Option<ProjectRow>> {
    let row = conn
        .query_row(
            &format!("SELECT {PROJECT_COLUMNS} FROM projects WHERE template_slug = ?1 LIMIT 1"),
            [slug],
            ProjectRow::from_row,
        )
        .optional()?;
    Ok(row.filter(|r| r.is_template))
}

/// The template project with this slug, or None when there is none or it is hidden.
pub async fn find_template(db: &Db, slug: &str) -> Result<Option<ProjectRow>, AppError> {
    let slug = slug.to_string();
    db.call(move |conn| Ok(find_template_blocking(conn, &slug)?)).await
}

#[derive(Debug)]
pub enum CopyError {
    NotFound,
    Other(AppError),
}

impl From<AppError> for CopyError {
    fn from(e: AppError) -> Self {
        CopyError::Other(e)
    }
}

/// Copies the visible template `slug` into a new project owned by `owner_id`.
#[allow(clippy::result_large_err)] // AppError is large; boxing would touch every caller
pub async fn copy_template(state: &AppState, slug: &str, owner_id: &str) -> Result<ProjectRow, CopyError> {
    copy_template_for(state, slug, owner_id, false).await
}

/// As `copy_template`; `guest` makes the guest project cap part of the INSERT transaction
/// (D-043). The copy runs in its own task and completes even when the caller is dropped, so a
/// copied directory is never stranded without its row.
#[allow(clippy::result_large_err)] // AppError is large; boxing would touch every caller
pub async fn copy_template_for(
    state: &AppState,
    slug: &str,
    owner_id: &str,
    guest: bool,
) -> Result<ProjectRow, CopyError> {
    let (state, slug, owner_id) = (state.clone(), slug.to_string(), owner_id.to_string());
    tokio::spawn(async move { copy_template_inner(&state, &slug, &owner_id, guest).await })
        .await
        .map_err(|e| CopyError::Other(AppError::internal(format!("template copy task failed: {e}"))))?
}

/// D-444.9: the registered-account project count, run inside the INSERT's IMMEDIATE transaction.
/// Skipped for guests and when `limit` is 0; templates are not counted.
pub fn project_limit_in_tx(
    conn: &rusqlite::Connection,
    owner_id: &str,
    guest: bool,
    limit: u64,
) -> Result<(), AppError> {
    if guest || limit == 0 {
        return Ok(());
    }
    let provider: Option<String> = conn
        .query_row("SELECT auth_provider FROM users WHERE id = ?1", [owner_id], |r| r.get(0))
        .optional()?;
    if provider.as_deref() == Some("guest") {
        return Ok(());
    }
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM projects WHERE owner_id = ?1 AND is_template = 0",
        [owner_id],
        |r| r.get(0),
    )?;
    if (count.max(0) as u64) >= limit {
        return Err(crate::quota::Refusal::ProjectLimit { limit }.into_error());
    }
    Ok(())
}

#[allow(clippy::result_large_err)] // AppError is large; boxing would touch every caller
async fn copy_template_inner(
    state: &AppState,
    slug: &str,
    owner_id: &str,
    guest: bool,
) -> Result<ProjectRow, CopyError> {
    let template = find_template(&state.db, slug).await?.ok_or(CopyError::NotFound)?;
    let storage = state.storage.clone();
    if let Some(r) = crate::quota::check_project_count(&state.db, &storage, owner_id, 1).await? {
        return Err(CopyError::Other(r.into_error()));
    }
    let slug = slug.to_string();
    let owner_id = owner_id.to_string();
    let project_id = nanoid::nanoid!();
    let pid = project_id.clone();
    let template_id = template.id.clone();
    // D-043: the template's guard covers the file-row read and the directory copy, never the
    // insert into the new project. No other project's guard is awaited while it is held.
    // Shared with the flush (D-095): a save never outlives it unguarded.
    let template_guard = std::sync::Arc::new(state.project_locks.lock(&template.id).await);
    state.collab.flush_locked(&template_guard, &template.id, None).await;
    // D-440: the copy counts against the new owner's account quota and the free-disk guard.
    let template_bytes = {
        let (st, id) = (storage.clone(), template.id.clone());
        tokio::task::spawn_blocking(move || st.project_dir_size(&id))
            .await
            .map_err(|e| CopyError::Other(AppError::internal(format!("template copy task failed: {e}"))))??
    };
    if let Some(r) = crate::quota::check_owner_write(&state.db, &storage, &owner_id, template_bytes, 0).await? {
        return Err(CopyError::Other(r.into_error()));
    }
    let file_rows: Vec<(String, bool, Option<i64>)> = state
        .db
        .call(move |conn| {
            let mut stmt =
                conn.prepare("SELECT path, is_directory, size_bytes FROM project_files WHERE project_id = ?1")?;
            let rows = stmt.query_map([&template_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Option<bool>>(1)?.unwrap_or(false), r.get(2)?))
            })?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
        .await?;
    // Copy the directory on a blocking thread, outside the DB mutex.
    {
        let (storage, from, to) = (storage.clone(), template.id.clone(), pid.clone());
        tokio::task::spawn_blocking(move || storage.copy_project_dir(&from, &to))
            .await
            .map_err(|e| CopyError::Other(AppError::internal(format!("template copy task failed: {e}"))))??;
    }
    drop(template_guard);
    let max_projects = storage.quota().max_projects();
    let result = state
        .db
        .call(move |conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            project_limit_in_tx(&tx, &owner_id, guest, max_projects)?;
            if guest {
                let owned: i64 =
                    tx.query_row("SELECT count(*) FROM projects WHERE owner_id = ?1", [&owner_id], |r| r.get(0))?;
                if owned >= crate::guests::GUEST_PROJECT_LIMIT {
                    return Err(crate::guests::guest_limit_error());
                }
            }
            tx.execute(
                "INSERT INTO projects (id, name, owner_id, main_file, copied_from_template) \
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![pid, template.name, owner_id, template.main_file, slug],
            )?;
            for (path, is_dir, size) in &file_rows {
                tx.execute(
                    "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) \
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![nanoid::nanoid!(), pid, path, is_dir, size],
                )?;
            }
            tx.commit()?;
            crate::db::models::get_project(conn, &pid)?.ok_or_else(|| AppError::internal("copied project vanished"))
        })
        .await;
    if result.is_err() {
        // Blocking removal of the partial copy stays off the async runtime.
        let _ = tokio::task::spawn_blocking(move || storage.delete_project_dir(&project_id)).await;
    }
    result.map_err(CopyError::Other)
}

/// Whether `login` is TEMPLATE_OWNER_GITHUB_LOGIN (case-insensitive).
pub fn is_template_owner_login(config: &Config, login: &str) -> bool {
    match &config.template_owner_github_login {
        Some(owner) if !owner.is_empty() => login.to_lowercase() == owner.to_lowercase(),
        _ => false,
    }
}

fn find_system_user(conn: &rusqlite::Connection) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT id FROM users WHERE auth_provider = ?1 AND auth_provider_id = ?2 LIMIT 1",
        [SYSTEM_PROVIDER, SYSTEM_PROVIDER_ID],
        |r| r.get(0),
    )
    .optional()
}

/// The configured owner's user id, else the system user "Templates" (created on first use).
pub async fn resolve_template_owner_id(state: &AppState) -> Result<String, AppError> {
    let owner_login = state.config.template_owner_github_login.clone().filter(|l| !l.is_empty());
    state
        .db
        .call(move |conn| {
            if let Some(login) = owner_login {
                let owner: Option<String> = conn
                    .query_row(
                        "SELECT id FROM users WHERE lower(github_login) = ?1 LIMIT 1",
                        [login.to_lowercase()],
                        |r| r.get(0),
                    )
                    .optional()?;
                if let Some(id) = owner {
                    return Ok(id);
                }
            }
            if let Some(id) = find_system_user(conn)? {
                return Ok(id);
            }
            let id = nanoid::nanoid!();
            conn.execute(
                "INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES (?1, ?2, ?3, ?4)",
                params![id, SYSTEM_PROVIDER, SYSTEM_PROVIDER_ID, SYSTEM_DISPLAY_NAME],
            )?;
            Ok(id)
        })
        .await
}

/// Moves every template the system user owns to `user_id`. Returns how many moved.
pub async fn hand_over_templates(db: &Db, user_id: &str) -> Result<usize, AppError> {
    let user_id = user_id.to_string();
    db.call(move |conn| {
        let system = match find_system_user(conn)? {
            Some(id) if id != user_id => id,
            _ => return Ok(0),
        };
        Ok(conn.execute(
            "UPDATE projects SET owner_id = ?1, updated_at = ?2 WHERE owner_id = ?3 AND template_slug IS NOT NULL",
            params![user_id, now_iso(), system],
        )?)
    })
    .await
}

/// Hands the system user's templates to `user_id` when `github_login` is the template owner.
/// Logs and never fails.
pub async fn hand_over_templates_if_owner(state: &AppState, user_id: &str, github_login: &str) {
    if !is_template_owner_login(&state.config, github_login) {
        return;
    }
    match hand_over_templates(&state.db, user_id).await {
        Ok(n) if n > 0 => tracing::info!("Templates: handed {n} template(s) to {github_login}"),
        Ok(_) => {}
        Err(e) => tracing::error!("Templates: hand-over failed: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(crate) fn test_state(dir: &std::path::Path) -> AppState {
        let data = dir.to_string_lossy().into_owned();
        let config = Config::from_lookup(move |k| (k == "DATA_DIR").then(|| data.clone())).unwrap();
        AppState::new(config).unwrap()
    }

    #[test]
    fn slug_validation() {
        for s in ["gst-tax-invoice", "nda", "a1-b2", &"x".repeat(64)] {
            assert!(is_valid_template_slug(s), "{s}");
        }
        for s in [
            "", "Bad_Slug", "-a", "a-", "a--b", "a b", "../x", &"x".repeat(65), "accounting", "legal", "internal", "personal",
        ] {
            assert!(!is_valid_template_slug(s), "{s}");
        }
    }

    fn insert_user(c: &rusqlite::Connection, id: &str, provider: &str, pid: &str, login: Option<&str>) {
        c.execute(
            "INSERT INTO users (id, auth_provider, auth_provider_id, github_login, display_name) VALUES (?1, ?2, ?3, ?4, 'n')",
            params![id, provider, pid, login],
        )
        .unwrap();
    }

    fn insert_project(c: &rusqlite::Connection, id: &str, owner: &str, slug: Option<&str>) {
        c.execute(
            "INSERT INTO projects (id, name, owner_id, is_template, template_slug, template_order) VALUES (?1, 'p', ?2, ?3, ?4, 1)",
            params![id, owner, slug.is_some(), slug],
        )
        .unwrap();
    }

    fn seed_template_dir(state: &AppState) {
        let st = state.storage.clone();
        st.ensure_project_dir("tpl").unwrap();
        for n in 0..50 {
            st.write_file("tpl", &format!("f{n}.typ"), b"hello").unwrap();
        }
    }

    fn project_dirs(state: &AppState) -> Vec<String> {
        std::fs::read_dir(state.storage.projects_dir())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect()
    }

    #[tokio::test]
    async fn copy_is_refused_over_the_owners_quota() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().to_string_lossy().into_owned();
        let config = Config::from_lookup(move |k| match k {
            "DATA_DIR" => Some(data.clone()),
            "ACCOUNT_QUOTA_MB" => Some("1".into()),
            _ => None,
        })
        .unwrap();
        let state = AppState::new(config).unwrap();
        seed_template_dir(&state);
        state
            .db
            .call(|c| {
                insert_user(c, "tu", "system", "t", None);
                insert_user(c, "u", "local", "u", None);
                insert_user(c, "v", "local", "v", None);
                insert_project(c, "tpl", "tu", Some("tpl-slug"));
                insert_project(c, "full", "u", None);
                Ok(())
            })
            .await
            .unwrap();
        state.storage.write_file("full", "big.bin", &vec![0u8; 1024 * 1024 - 100]).unwrap();
        match copy_template(&state, "tpl-slug", "u").await {
            Err(CopyError::Other(AppError::Json { status, body, .. })) => {
                assert_eq!(status, axum::http::StatusCode::PAYLOAD_TOO_LARGE);
                assert_eq!(body["code"], "quota_exceeded");
            }
            _ => panic!("expected a quota refusal"),
        }
        assert_eq!(project_dirs(&state).len(), 2);
        assert!(copy_template(&state, "tpl-slug", "v").await.is_ok());
    }

    #[tokio::test]
    async fn guest_cap_holds_under_concurrent_copies() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed_template_dir(&state);
        state
            .db
            .call(|c| {
                insert_user(c, "tu", "system", "t", None);
                insert_user(c, "g", "guest", "g", None);
                insert_project(c, "tpl", "tu", Some("tpl-slug"));
                for n in 0..19 {
                    c.execute("INSERT INTO projects (id, name, owner_id) VALUES (?1, 'p', 'g')", [format!("p{n}")])?;
                }
                Ok(())
            })
            .await
            .unwrap();
        let mut tasks = Vec::new();
        for _ in 0..10 {
            let st = state.clone();
            tasks.push(tokio::spawn(async move { copy_template_for(&st, "tpl-slug", "g", true).await }));
        }
        let mut ok = 0;
        for t in tasks {
            match t.await.unwrap() {
                Ok(_) => ok += 1,
                Err(CopyError::Other(AppError::Json { status, body, .. })) => {
                    assert_eq!(status, axum::http::StatusCode::FORBIDDEN);
                    assert_eq!(body["code"], "guest_limit");
                }
                Err(CopyError::Other(e)) => panic!("{e:?}"),
                Err(CopyError::NotFound) => panic!("template vanished"),
            }
        }
        assert_eq!(ok, 1);
        let owned: i64 = state
            .db
            .call(|c| Ok(c.query_row("SELECT count(*) FROM projects WHERE owner_id = 'g'", [], |r| r.get(0))?))
            .await
            .unwrap();
        assert_eq!(owned, 20);
        // Failed copies leave no directory behind: the template and the one copy.
        assert_eq!(project_dirs(&state).len(), 2);
    }

    #[tokio::test]
    async fn dropped_copy_runs_to_completion() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        seed_template_dir(&state);
        state
            .db
            .call(|c| {
                insert_user(c, "tu", "system", "t", None);
                insert_project(c, "tpl", "tu", Some("tpl-slug"));
                Ok(())
            })
            .await
            .unwrap();
        let st = state.clone();
        // Drop the handler future as soon as the new directory appears (mid-copy).
        tokio::select! {
            _ = copy_template_for(&st, "tpl-slug", "tu", false) => {}
            _ = async {
                while project_dirs(&state).len() < 2 {
                    tokio::time::sleep(std::time::Duration::from_micros(200)).await;
                }
            } => {}
        }
        let mut rows = 0i64;
        for _ in 0..100 {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            rows = state
                .db
                .call(|c| Ok(c.query_row("SELECT count(*) FROM projects WHERE copied_from_template IS NOT NULL", [], |r| r.get(0))?))
                .await
                .unwrap();
            if rows > 0 {
                break;
            }
        }
        let dirs = project_dirs(&state).len();
        assert!((rows == 1 && dirs == 2) || (rows == 0 && dirs == 1), "rows={rows} dirs={dirs}");
        assert_eq!(rows, 1, "the copy must finish after the caller is dropped");
    }

    #[tokio::test]
    async fn hand_over_counts() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        let system = resolve_template_owner_id(&state).await.unwrap();
        assert_eq!(resolve_template_owner_id(&state).await.unwrap(), system);
        let sys = system.clone();
        state
            .db
            .call(move |c| {
                insert_user(c, "u1", "github", "1", Some("Me"));
                insert_user(c, "u2", "github", "2", Some("other"));
                insert_project(c, "t1", &sys, Some("one"));
                insert_project(c, "t2", &sys, Some("two"));
                insert_project(c, "plain", &sys, None);
                insert_project(c, "o1", "u2", Some("three"));
                Ok(())
            })
            .await
            .unwrap();
        assert_eq!(hand_over_templates(&state.db, "u1").await.unwrap(), 2);
        assert_eq!(hand_over_templates(&state.db, "u1").await.unwrap(), 0);
        // Handing to the system user itself is a no-op.
        assert_eq!(hand_over_templates(&state.db, &system).await.unwrap(), 0);
        let owners: Vec<(String, String)> = state
            .db
            .call(|c| {
                let mut s = c.prepare("SELECT id, owner_id FROM projects ORDER BY id")?;
                let r = s.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
                Ok(r.collect::<rusqlite::Result<_>>()?)
            })
            .await
            .unwrap();
        let o = |id: &str| owners.iter().find(|(i, _)| i == id).unwrap().1.clone();
        assert_eq!(o("t1"), "u1");
        assert_eq!(o("t2"), "u1");
        assert_eq!(o("plain"), system);
        assert_eq!(o("o1"), "u2");
    }

    #[tokio::test]
    async fn owner_resolution_prefers_configured_login() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().to_string_lossy().into_owned();
        let config = Config::from_lookup(move |k| match k {
            "DATA_DIR" => Some(data.clone()),
            "TEMPLATE_OWNER_GITHUB_LOGIN" => Some("MeOwner".to_string()),
            _ => None,
        })
        .unwrap();
        let state = AppState::new(config).unwrap();
        assert!(is_template_owner_login(&state.config, "meowner"));
        assert!(!is_template_owner_login(&state.config, "x"));
        let system = resolve_template_owner_id(&state).await.unwrap();
        state.db.call(|c| {
            insert_user(c, "own", "github", "9", Some("meOWNER"));
            Ok(())
        }).await.unwrap();
        assert_eq!(resolve_template_owner_id(&state).await.unwrap(), "own");
        assert_ne!(system, "own");
    }
}
