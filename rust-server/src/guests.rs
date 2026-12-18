//! Guest accounts: limits, errors, creation and session cookies (lib/guest.ts, lib/auth-cookie.ts).

use axum::http::{HeaderValue, StatusCode};

use crate::auth::jwt::{sign_session, GUEST_TTL_SECS, SESSION_TTL_SECS};
use crate::auth::session::Session;
use crate::config::Config;
use crate::db::Db;
use crate::error::AppError;
use crate::http::cookies::{set_cookie, CookieOpts};
use crate::storage::Storage;
use crate::time::now_millis;
use rusqlite::OptionalExtension;

pub const GUEST_PROJECT_LIMIT: i64 = 20;
pub const GUEST_MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;
pub const GUEST_MAX_PROJECT_BYTES: u64 = 20 * 1024 * 1024;
pub const GUEST_MAX_IDLE_DAYS: i64 = 30;

pub const GUEST_FILE_TOO_LARGE: &str = "File too large. Sign in to upload larger files.";
pub const GUEST_DOCUMENT_TOO_LARGE: &str = "Document too large. Sign in to store larger documents.";

/// A guest slides to a fresh token once theirs is over a day old.
const GUEST_REISSUE_AFTER_S: f64 = 24.0 * 60.0 * 60.0;

pub fn guest_limit_error() -> AppError {
    AppError::json_code(StatusCode::FORBIDDEN, "Sign in to create more documents", "guest_limit")
}

/// Whether this guest already owns GUEST_PROJECT_LIMIT projects.
pub async fn guest_at_project_limit(db: &Db, user_id: &str) -> Result<bool, AppError> {
    let id = user_id.to_owned();
    let owned: i64 = db
        .call(move |c| Ok(c.query_row("SELECT count(*) FROM projects WHERE owner_id = ?1", [id], |r| r.get(0))?))
        .await?;
    Ok(owned >= GUEST_PROJECT_LIMIT)
}

/// The 413 to send if a guest's write of `new_bytes` to `file_path` breaks a storage limit.
/// The project total counts the file being replaced out and the new content in.
pub fn guest_write_limit_error(
    storage: &Storage,
    project_id: &str,
    file_path: &str,
    new_bytes: u64,
) -> Result<Option<AppError>, AppError> {
    if new_bytes > GUEST_MAX_FILE_BYTES {
        return Ok(Some(AppError::json_code(
            StatusCode::PAYLOAD_TOO_LARGE,
            GUEST_FILE_TOO_LARGE,
            "guest_file_limit",
        )));
    }
    let replaced = storage.file_size(project_id, file_path)?.unwrap_or(0);
    let total = storage.project_dir_size(project_id)?.saturating_add(history_bytes(storage, project_id)?);
    if (total.saturating_sub(replaced) as u128) + (new_bytes as u128) > GUEST_MAX_PROJECT_BYTES as u128 {
        return Ok(Some(AppError::json_code(
            StatusCode::PAYLOAD_TOO_LARGE,
            GUEST_DOCUMENT_TOO_LARGE,
            "guest_project_limit",
        )));
    }
    Ok(None)
}

/// Whether the project's owner is a guest account; false when the project does not exist.
/// D-434: the guest storage caps follow the project's owner on every write path, as the WebSocket save does.
pub async fn project_owner_is_guest(db: &Db, project_id: &str) -> Result<bool, AppError> {
    let id = project_id.to_owned();
    db.call(move |c| {
        let provider: Option<String> = c
            .query_row(
                "SELECT u.auth_provider FROM projects p INNER JOIN users u ON u.id = p.owner_id WHERE p.id = ?1",
                [id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(provider.as_deref() == Some("guest"))
    })
    .await
}

/// The project's edit-history bytes (D-443.3), read through a short-lived read-only connection to the
/// database in the data directory (callers hold only the storage). No database file: 0.
fn history_bytes(storage: &Storage, project_id: &str) -> Result<u64, AppError> {
    let path = storage.data_dir().join("db.sqlite");
    if !path.exists() {
        return Ok(0);
    }
    let conn = rusqlite::Connection::open_with_flags(
        &path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(std::time::Duration::from_millis(5000))?;
    Ok(crate::history::project_history_bytes(&conn, project_id)?)
}

/// Create a guest account (a real users row) and return its id.
pub async fn create_guest_user(db: &Db) -> Result<String, AppError> {
    let id = nanoid::nanoid!();
    let (i, p) = (id.clone(), nanoid::nanoid!());
    db.call(move |c| {
        c.execute(
            "INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES (?1, 'guest', ?2, 'Guest')",
            rusqlite::params![i, p],
        )?;
        Ok(())
    })
    .await?;
    Ok(id)
}

/// The `token` Set-Cookie value: 7 days, or 30 for guests.
pub fn session_cookie(config: &Config, jwt: &str, guest: bool) -> HeaderValue {
    let ttl = if guest { GUEST_TTL_SECS } else { SESSION_TTL_SECS };
    set_cookie(
        "token",
        jwt,
        &CookieOpts { max_age: Some(ttl), http_only: true, secure: config.is_production, same_site_lax: true },
    )
}

/// A fresh 30-day guest token as a cookie.
pub fn issue_guest_session(config: &Config, user_id: &str) -> HeaderValue {
    let jwt = sign_session(&config.jwt_secret, user_id, None, GUEST_TTL_SECS);
    session_cookie(config, &jwt, true)
}

/// For a guest whose token is over a day old (or has no iat): the renewed cookie.
pub fn slide_guest_session(config: &Config, s: &Session) -> Option<HeaderValue> {
    let due = match s.iat {
        None => true,
        Some(iat) => now_millis() as f64 / 1000.0 - iat as f64 > GUEST_REISSUE_AFTER_S,
    };
    (s.is_guest && due).then(|| issue_guest_session(config, &s.user_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(prod: bool) -> Config {
        Config::from_lookup(move |k| match k {
            "NODE_ENV" if prod => Some("production".into()),
            "JWT_SECRET" => Some("a-real-secret".into()),
            _ => None,
        })
        .unwrap()
    }

    #[test]
    fn cookies_and_sliding() {
        assert_eq!(
            session_cookie(&cfg(false), "t", false).to_str().unwrap(),
            "token=t; Max-Age=604800; Path=/; HttpOnly; SameSite=Lax"
        );
        let g = session_cookie(&cfg(true), "t", true);
        assert!(g.to_str().unwrap().contains("Max-Age=2592000") && g.to_str().unwrap().contains("; Secure"));
        let now = now_millis() / 1000;
        let s = |guest, iat| Session { user_id: "u".into(), github_login: None, iat, is_guest: guest };
        let c = cfg(false);
        assert!(slide_guest_session(&c, &s(true, None)).is_some());
        assert!(slide_guest_session(&c, &s(true, Some(now - 86_401))).is_some());
        assert!(slide_guest_session(&c, &s(true, Some(now - 3600))).is_none());
        assert!(slide_guest_session(&c, &s(false, None)).is_none());
    }

    #[test]
    fn write_limits() {
        let dir = tempfile::tempdir().unwrap();
        let st = Storage::new(dir.path());
        st.ensure_project_dir("p").unwrap();
        let body = |e: Option<AppError>| match e.unwrap() {
            AppError::Json { status, body, .. } => (status.as_u16(), body["code"].as_str().unwrap().to_owned()),
            _ => panic!(),
        };
        assert_eq!(body(guest_write_limit_error(&st, "p", "a.typ", GUEST_MAX_FILE_BYTES + 1).unwrap()), (413, "guest_file_limit".into()));
        assert!(guest_write_limit_error(&st, "p", "a.typ", GUEST_MAX_FILE_BYTES).unwrap().is_none());
        for i in 0..4 {
            st.write_file("p", &format!("f{i}.bin"), &vec![0u8; GUEST_MAX_FILE_BYTES as usize]).unwrap();
        }
        // 20 MiB used: replacing one of the files with the same size fits, a new file does not.
        assert!(guest_write_limit_error(&st, "p", "f0.bin", GUEST_MAX_FILE_BYTES).unwrap().is_none());
        assert_eq!(body(guest_write_limit_error(&st, "p", "new.typ", 1).unwrap()), (413, "guest_project_limit".into()));
    }

    #[test]
    fn history_bytes_count_toward_the_project_cap() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::open(dir.path()).unwrap();
        let st = Storage::new(dir.path());
        st.ensure_project_dir("gp").unwrap();
        db.call_blocking(|c| {
            c.execute("INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('g', 'guest', 'g', 'G')", [])?;
            c.execute("INSERT INTO projects (id, name, owner_id) VALUES ('gp', 'P', 'g')", [])?;
            Ok(())
        })
        .unwrap();
        for i in 0..3 {
            st.write_file("gp", &format!("f{i}.bin"), &vec![0u8; GUEST_MAX_FILE_BYTES as usize]).unwrap();
        }
        // 15 MiB of files: a 1 MiB file still fits.
        assert!(guest_write_limit_error(&st, "gp", "new.typ", 1 << 20).unwrap().is_none());
        db.call_blocking(|c| {
            c.execute("INSERT INTO edit_history (id, project_id, source, group_id) VALUES ('h', 'gp', 'edit', 'g')", [])?;
            c.execute(
                "INSERT INTO edit_history_files (id, history_id, file_path, diff_type, unified_diff) VALUES ('hf', 'h', 'a.typ', 'modify', ?1)",
                [&"x".repeat(5 << 20)],
            )?;
            Ok(())
        })
        .unwrap();
        // The history was written around record_edit: drop the count cached by the check above.
        crate::history::forget_project_history_bytes("gp");
        // Files (15 MiB) plus history (5 MiB) already use the whole cap.
        match guest_write_limit_error(&st, "gp", "new.typ", 1).unwrap().unwrap() {
            AppError::Json { status, body, .. } => {
                assert_eq!((status.as_u16(), body["code"].as_str().unwrap()), (413, "guest_project_limit"));
            }
            _ => panic!(),
        }
    }

    #[tokio::test]
    async fn guest_creation_and_limit() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().to_string_lossy().into_owned();
        let st = crate::state::AppState::new(Config::from_lookup(move |k| (k == "DATA_DIR").then(|| data.clone())).unwrap()).unwrap();
        let id = create_guest_user(&st.db).await.unwrap();
        assert_eq!(id.len(), 21);
        assert!(!guest_at_project_limit(&st.db, &id).await.unwrap());
        let i = id.clone();
        st.db
            .call(move |c| {
                for n in 0..GUEST_PROJECT_LIMIT {
                    c.execute("INSERT INTO projects (id, name, owner_id) VALUES (?1, 'p', ?2)", rusqlite::params![format!("p{n}"), i])?;
                }
                Ok(())
            })
            .await
            .unwrap();
        assert!(guest_at_project_limit(&st.db, &id).await.unwrap());
        match guest_limit_error() {
            AppError::Json { status, body, .. } => {
                assert_eq!(status, 403);
                assert_eq!(body["code"], "guest_limit");
            }
            _ => panic!(),
        }
    }

    #[tokio::test]
    async fn project_owner_lookup() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().to_string_lossy().into_owned();
        let st = crate::state::AppState::new(Config::from_lookup(move |k| (k == "DATA_DIR").then(|| data.clone())).unwrap()).unwrap();
        st.db
            .call(|c| {
                c.execute("INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('g', 'guest', 'g', 'G')", [])?;
                c.execute("INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('u', 'local', 'u', 'U')", [])?;
                c.execute("INSERT INTO projects (id, name, owner_id) VALUES ('pg', 'p', 'g')", [])?;
                c.execute("INSERT INTO projects (id, name, owner_id) VALUES ('pu', 'p', 'u')", [])?;
                Ok(())
            })
            .await
            .unwrap();
        assert!(project_owner_is_guest(&st.db, "pg").await.unwrap());
        assert!(!project_owner_is_guest(&st.db, "pu").await.unwrap());
        assert!(!project_owner_is_guest(&st.db, "missing").await.unwrap());
    }
}
