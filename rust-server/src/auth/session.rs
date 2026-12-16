//! Sessions: token lookup, require_auth, guest gate and project access
//! (middleware/auth.ts, guest.ts, permissions.ts).

use axum::http::{header, HeaderMap, StatusCode};

use crate::auth::jwt::{verify_session, SessionClaims};
use crate::auth::last_seen::touch_last_seen;
use crate::db::models::Permission;
use crate::error::AppError;
use crate::http::cookies::{delete_cookie, get_cookie};
use crate::state::AppState;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Session {
    pub user_id: String,
    pub github_login: Option<String>,
    pub iat: Option<i64>,
    pub is_guest: bool,
}

/// Non-empty `token` cookie, else the Authorization header with its first `Bearer ` removed.
pub fn read_session_token(headers: &HeaderMap) -> Option<String> {
    if let Some(t) = get_cookie(headers, "token").filter(|t| !t.is_empty()) {
        return Some(t);
    }
    let raw = headers.get(header::AUTHORIZATION)?;
    let s: String = raw.as_bytes().iter().map(|&b| b as char).collect();
    let t = s.replacen("Bearer ", "", 1);
    (!t.is_empty()).then_some(t)
}

/// The session for verified claims, or None when their user row is gone.
async fn load_session(state: &AppState, claims: SessionClaims) -> Result<Option<Session>, AppError> {
    let id = claims.user_id.clone();
    let provider: Option<String> = state
        .db
        .call(move |c| {
            let mut stmt = c.prepare_cached("SELECT auth_provider FROM users WHERE id = ?1")?;
            let mut rows = stmt.query([id])?;
            Ok(match rows.next()? {
                Some(r) => Some(r.get::<_, String>(0)?),
                None => None,
            })
        })
        .await?;
    let Some(provider) = provider else { return Ok(None) };
    touch_last_seen(state, &claims.user_id).await;
    Ok(Some(Session {
        user_id: claims.user_id,
        github_login: claims.github_login,
        iat: claims.iat,
        is_guest: provider == "guest",
    }))
}

/// For routes open to everyone: the session for a valid token of an existing user, else None.
pub async fn find_session_user(state: &AppState, headers: &HeaderMap) -> Result<Option<Session>, AppError> {
    let Some(token) = read_session_token(headers) else { return Ok(None) };
    let Some(claims) = verify_session(&state.config.jwt_secret, &token) else { return Ok(None) };
    load_session(state, claims).await
}

pub async fn require_auth(state: &AppState, headers: &HeaderMap) -> Result<Session, AppError> {
    let Some(token) = read_session_token(headers) else {
        return Err(AppError::json(StatusCode::UNAUTHORIZED, "Unauthorized"));
    };
    let Some(claims) = verify_session(&state.config.jwt_secret, &token) else {
        return Err(AppError::json(StatusCode::UNAUTHORIZED, "Invalid token"));
    };
    match load_session(state, claims).await? {
        Some(s) => Ok(s),
        None => Err(AppError::json(StatusCode::UNAUTHORIZED, "Unauthorized")
            .with_header(header::SET_COOKIE, delete_cookie("token"))),
    }
}

pub fn forbid_guest(s: &Session) -> Result<(), AppError> {
    if s.is_guest {
        return Err(AppError::json_code(
            StatusCode::FORBIDDEN,
            "Sign in to use this feature",
            "guest_forbidden",
        ));
    }
    Ok(())
}

pub async fn require_project_access(
    state: &AppState,
    s: &Session,
    project_id: &str,
    min: Permission,
) -> Result<Permission, AppError> {
    if project_id.is_empty() {
        return Err(AppError::json(StatusCode::BAD_REQUEST, "Project ID required"));
    }
    let (pid, uid) = (project_id.to_owned(), s.user_id.clone());
    let (owner, collab) = state
        .db
        .call(move |c| {
            let owner: Option<String> = c
                .query_row("SELECT owner_id FROM projects WHERE id = ?1", [&pid], |r| r.get(0))
                .map(Some)
                .or_else(|e| match e {
                    rusqlite::Error::QueryReturnedNoRows => Ok(None),
                    e => Err(e),
                })?;
            let Some(owner) = owner else { return Ok((None, None)) };
            if owner == uid {
                return Ok((Some(owner), None));
            }
            let collab: Option<String> = c
                .query_row(
                    "SELECT permission FROM collaborators WHERE project_id = ?1 AND user_id = ?2",
                    [&pid, &uid],
                    |r| r.get(0),
                )
                .map(Some)
                .or_else(|e| match e {
                    rusqlite::Error::QueryReturnedNoRows => Ok(None),
                    e => Err(e),
                })?;
            Ok((Some(owner), collab))
        })
        .await?;
    let Some(owner) = owner else {
        return Err(AppError::json(StatusCode::NOT_FOUND, "Project not found"));
    };
    if owner == s.user_id {
        return Ok(Permission::Owner);
    }
    if min == Permission::Owner {
        return Err(AppError::json(StatusCode::FORBIDDEN, "Owner access required"));
    }
    let Some(perm) = collab else {
        return Err(AppError::json(StatusCode::FORBIDDEN, "Access denied"));
    };
    let perm = Permission::parse(&perm).unwrap_or(Permission::Read);
    if perm.rank() < min.rank() {
        return Err(AppError::json(StatusCode::FORBIDDEN, "Insufficient permissions"));
    }
    Ok(perm)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::jwt::{sign_connect, sign_session, SESSION_TTL_SECS};
    use crate::config::Config;

    fn state(dir: &std::path::Path) -> AppState {
        let data = dir.to_string_lossy().into_owned();
        AppState::new(Config::from_lookup(move |k| (k == "DATA_DIR").then(|| data.clone())).unwrap()).unwrap()
    }

    async fn sql(st: &AppState, q: &'static str) {
        st.db.call(move |c| Ok(c.execute_batch(q)?)).await.unwrap();
    }

    fn bearer(st: &AppState, uid: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        let t = sign_session(&st.config.jwt_secret, uid, None, SESSION_TTL_SECS);
        h.insert(header::AUTHORIZATION, format!("Bearer {t}").parse().unwrap());
        h
    }

    fn status(e: &AppError) -> (u16, String) {
        match e {
            AppError::Json { status, body, .. } => (status.as_u16(), body["error"].as_str().unwrap().into()),
            _ => panic!("internal"),
        }
    }

    #[test]
    fn token_reading() {
        let mut h = HeaderMap::new();
        assert_eq!(read_session_token(&h), None);
        h.insert(header::AUTHORIZATION, "Bearer abc".parse().unwrap());
        assert_eq!(read_session_token(&h).as_deref(), Some("abc"));
        h.insert(header::COOKIE, "token=zzz".parse().unwrap());
        assert_eq!(read_session_token(&h).as_deref(), Some("zzz"));
        h.insert(header::COOKIE, "token=".parse().unwrap());
        assert_eq!(read_session_token(&h).as_deref(), Some("abc"));
        h.remove(header::COOKIE);
        h.insert(header::AUTHORIZATION, "Bearer ".parse().unwrap());
        assert_eq!(read_session_token(&h), None);
    }

    #[tokio::test]
    async fn require_auth_flow() {
        let dir = tempfile::tempdir().unwrap();
        let st = state(dir.path());
        sql(&st, "INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('g','guest','g','G'), ('h','github','h','H')").await;
        let e = require_auth(&st, &HeaderMap::new()).await.unwrap_err();
        assert_eq!(status(&e), (401, "Unauthorized".into()));
        let mut bad = HeaderMap::new();
        bad.insert(header::AUTHORIZATION, "Bearer nope".parse().unwrap());
        assert_eq!(status(&require_auth(&st, &bad).await.unwrap_err()), (401, "Invalid token".into()));
        let mut conn = HeaderMap::new();
        let ct = sign_connect(&st.config.jwt_secret, "g", "s");
        conn.insert(header::AUTHORIZATION, format!("Bearer {ct}").parse().unwrap());
        assert_eq!(status(&require_auth(&st, &conn).await.unwrap_err()).1, "Invalid token");
        let g = require_auth(&st, &bearer(&st, "g")).await.unwrap();
        assert!(g.is_guest);
        assert!(forbid_guest(&g).is_err());
        let h = require_auth(&st, &bearer(&st, "h")).await.unwrap();
        assert!(!h.is_guest && forbid_guest(&h).is_ok());
        // Missing user row: 401 and the cookie is cleared; find_session_user says None.
        let gone = bearer(&st, "ghost");
        match require_auth(&st, &gone).await.unwrap_err() {
            AppError::Json { status, headers, .. } => {
                assert_eq!(status, 401);
                assert_eq!(headers.get(header::SET_COOKIE).unwrap(), "token=; Max-Age=0; Path=/");
            }
            _ => panic!(),
        }
        assert_eq!(find_session_user(&st, &gone).await.unwrap(), None);
        assert!(st.last_seen.len() == 2, "only existing users touch last-seen");
    }

    #[tokio::test]
    async fn project_access_levels() {
        let dir = tempfile::tempdir().unwrap();
        let st = state(dir.path());
        sql(&st, "INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('o','github','o','O'),('r','github','r','R'),('x','github','x','X');
                  INSERT INTO projects (id, name, owner_id) VALUES ('p','P','o');
                  INSERT INTO collaborators (id, project_id, user_id, permission) VALUES ('c1','p','r','read')").await;
        let s = |id: &str| Session { user_id: id.into(), github_login: None, iat: None, is_guest: false };
        assert_eq!(require_project_access(&st, &s("o"), "p", Permission::Owner).await.unwrap(), Permission::Owner);
        assert_eq!(require_project_access(&st, &s("r"), "p", Permission::Read).await.unwrap(), Permission::Read);
        let e = |r: Result<Permission, AppError>| status(&r.unwrap_err());
        assert_eq!(e(require_project_access(&st, &s("r"), "p", Permission::Write).await), (403, "Insufficient permissions".into()));
        assert_eq!(e(require_project_access(&st, &s("r"), "p", Permission::Owner).await), (403, "Owner access required".into()));
        assert_eq!(e(require_project_access(&st, &s("x"), "p", Permission::Read).await), (403, "Access denied".into()));
        assert_eq!(e(require_project_access(&st, &s("x"), "nope", Permission::Read).await), (404, "Project not found".into()));
    }
}
