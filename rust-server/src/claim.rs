//! Guest claiming on sign-in (apps/server/src/lib/claim.ts).

use axum::http::{HeaderMap, HeaderValue};
use rusqlite::{params, Connection, TransactionBehavior};

use crate::auth::jwt::verify_session;
use crate::db::users::{count_projects, delete_user_rows, is_guest};
use crate::error::AppError;
use crate::http::cookies::{get_cookie, set_cookie, CookieOpts};
use crate::quota::walk_usage;
use crate::state::AppState;

/// Tells the web app how many documents were moved (read by script).
const CLAIMED_COOKIE_MAX_AGE: i64 = 120;

pub struct Claimed {
    pub moved: usize,
    pub set_cookie: Option<HeaderValue>,
}

/// Move a guest's projects and edit history to `user_id` and delete the guest, in one
/// transaction. Only a guest is ever claimed: unless `guest_id` is an existing user with auth
/// provider "guest", distinct from `user_id`, nothing changes and 0 is returned. Returns the
/// number of projects moved.
pub async fn claim_guest_projects(
    state: &AppState,
    guest_id: &str,
    user_id: &str,
) -> Result<usize, AppError> {
    if guest_id == user_id {
        return Ok(0);
    }
    // D-446.7: claims into one account run one at a time, across the limit check and the move.
    let _account = state.storage.quota().lock_owner(user_id).await;
    let (g, u) = (guest_id.to_owned(), user_id.to_owned());
    if claim_would_pass_limits(state, &g, &u).await? {
        return Ok(0);
    }
    let max_projects = state.storage.quota().max_projects();
    let (moved, removed, links) = state
        .db
        .call(move |c| {
            let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if !may_claim(&tx, &g, &u)? {
                return Ok((0, Vec::new(), Vec::new()));
            }
            // D-446.7: count again inside the transaction; past the project limit, move nothing.
            if max_projects > 0 {
                let (guest_count, user_count) = project_counts(&tx, &g, &u)?;
                if guest_count > 0 && user_count.saturating_add(guest_count) > max_projects {
                    tracing::warn!(
                        "Claim: not moving the guest's documents: guest {g} has {guest_count} projects, account {u} has {user_count} (limit {max_projects}) at the move"
                    );
                    return Ok((0, Vec::new(), Vec::new()));
                }
            }
            let moved = tx.execute(
                "UPDATE projects SET owner_id = ?1 WHERE owner_id = ?2",
                params![u, g],
            )?;
            tx.execute(
                "UPDATE edit_history SET user_id = ?1 WHERE user_id = ?2",
                params![u, g],
            )?;
            tx.execute(
                "UPDATE edit_history_editors SET user_id = ?1 WHERE user_id = ?2",
                params![u, g],
            )?;
            tx.execute("UPDATE comments SET user_id = ?1 WHERE user_id = ?2", params![u, g])?;
            // The guest's share links, which delete_user_rows deletes: revoked below (D-079).
            let links = tx
                .prepare("SELECT project_id, id FROM share_links WHERE created_by = ?1")?
                .query_map([&g], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            // The guest owns nothing now, so this deletes no projects.
            let removed = delete_user_rows(&tx, &g)?;
            tx.commit()?;
            Ok((moved, removed, links))
        })
        .await?;
    // Deleted links are revoked like any other (D-079, review M-h): their open sockets close 1013.
    for (project_id, link_id) in &links {
        state.collab.revoke_link(project_id, link_id);
    }
    crate::cleanup::remove_and_discard(state, &removed).await;
    Ok(moved)
}

/// Only a guest's documents are ever claimed, and only by an account that is not a guest.
fn may_claim(conn: &Connection, guest_id: &str, user_id: &str) -> rusqlite::Result<bool> {
    Ok(is_guest(conn, guest_id)? == Some(true) && is_guest(conn, user_id)? == Some(false))
}

/// (every project of the guest, the account's projects that count against its limit).
fn project_counts(
    conn: &Connection,
    guest_id: &str,
    user_id: &str,
) -> rusqlite::Result<(u64, u64)> {
    let guest: i64 = conn.query_row(
        "SELECT COUNT(*) FROM projects WHERE owner_id = ?1",
        [guest_id],
        |r| r.get(0),
    )?;
    Ok((guest as u64, count_projects(conn, user_id)?))
}

/// D-444.8, read-only: true when `user_id` is a registered account and `guest_id` a guest whose projects would
/// take it past `ACCOUNT_MAX_PROJECTS` or its quota. The caller then moves nothing.
async fn claim_would_pass_limits(
    state: &AppState,
    guest_id: &str,
    user_id: &str,
) -> Result<bool, AppError> {
    let q = state.storage.quota();
    let (max_projects, quota_on) = (q.max_projects(), q.enabled() && q.limit_bytes() > 0);
    if max_projects == 0 && !quota_on {
        return Ok(false);
    }
    let (g, u) = (guest_id.to_owned(), user_id.to_owned());
    let counts = state
        .db
        .call(move |c| {
            Ok(if may_claim(c, &g, &u)? {
                Some(project_counts(c, &g, &u)?)
            } else {
                None
            })
        })
        .await?;
    let Some((guest_count, user_count)) = counts.filter(|(guest, _)| *guest > 0) else {
        return Ok(false);
    };
    let mut over = max_projects > 0 && user_count.saturating_add(guest_count) > max_projects;
    let mut usage = None;
    if !over && quota_on {
        let (db, storage, g, u) = (
            state.db.clone(),
            state.storage.clone(),
            guest_id.to_owned(),
            user_id.to_owned(),
        );
        let (user_bytes, guest_bytes) = tokio::task::spawn_blocking(move || {
            Ok::<_, AppError>((
                walk_usage(&db, &storage, &u)?,
                walk_usage(&db, &storage, &g)?,
            ))
        })
        .await
        .map_err(|e| AppError::internal(format!("claim quota check failed: {e}")))??;
        over = user_bytes.saturating_add(guest_bytes) > q.limit_bytes();
        usage = Some((user_bytes, guest_bytes));
    }
    if over {
        tracing::warn!(
            "Claim: not moving the guest's documents: guest {guest_id} has {guest_count} projects, account {user_id} has {user_count} (limit {max_projects}), usage {usage:?} bytes (quota {} bytes)",
            q.limit_bytes()
        );
    }
    Ok(over)
}

/// On sign-in as `user_id`: if the request's `token` cookie is a valid session for a guest,
/// claim that guest's projects and, when any moved, set the `claimed=<n>` cookie. Never fails:
/// on error the guest is left as it was and sign-in goes on.
pub async fn claim_from_request(state: &AppState, headers: &HeaderMap, user_id: &str) -> Claimed {
    let moved = try_claim(state, headers, user_id)
        .await
        .unwrap_or_else(|e| {
            tracing::error!("Claim: could not move guest documents on sign-in: {e}");
            0
        });
    let opts = CookieOpts {
        max_age: Some(CLAIMED_COOKIE_MAX_AGE),
        http_only: false,
        secure: state.config.is_production,
        same_site_lax: true,
    };
    Claimed {
        moved,
        set_cookie: (moved > 0).then(|| set_cookie("claimed", &moved.to_string(), &opts)),
    }
}

async fn try_claim(
    state: &AppState,
    headers: &HeaderMap,
    user_id: &str,
) -> Result<usize, AppError> {
    // Node's readAuthCookie reads only the `token` cookie (no Authorization header here).
    let Some(token) = get_cookie(headers, "token").filter(|t| !t.is_empty()) else {
        return Ok(0);
    };
    let Some(claims) = verify_session(&state.config.jwt_secret, &token) else {
        return Ok(0);
    };
    claim_guest_projects(state, &claims.user_id, user_id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::tests::test_state as state;
    use crate::auth::jwt::{sign_session, GUEST_TTL_SECS};
    use crate::config::Config;

    async fn sql(st: &AppState, q: &'static str) {
        st.db.call(move |c| Ok(c.execute_batch(q)?)).await.unwrap();
    }

    async fn count(st: &AppState, q: &'static str) -> i64 {
        st.db
            .call(move |c| Ok(c.query_row(q, [], |r| r.get(0))?))
            .await
            .unwrap()
    }

    async fn seed(st: &AppState) {
        sql(
            st,
            "INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES
               ('g1', 'guest', 'g1', 'Guest'), ('u1', 'email', 'u1', 'User'), ('g2', 'guest', 'g2', 'Guest');
             INSERT INTO projects (id, name, owner_id) VALUES ('p1', 'A', 'g1'), ('p2', 'B', 'g1');
             INSERT INTO edit_history (id, project_id, user_id, group_id) VALUES ('h1', 'p1', 'g1', 'x');
             INSERT INTO edit_history_editors VALUES ('h1', 'g1');",
        )
        .await;
    }

    #[tokio::test]
    async fn claim_noop_cases() {
        let dir = tempfile::tempdir().unwrap();
        let st = state(dir.path());
        seed(&st).await;
        assert_eq!(claim_guest_projects(&st, "g1", "g1").await.unwrap(), 0);
        assert_eq!(claim_guest_projects(&st, "nobody", "u1").await.unwrap(), 0);
        assert_eq!(claim_guest_projects(&st, "u1", "g1").await.unwrap(), 0);
        assert_eq!(claim_guest_projects(&st, "g1", "g2").await.unwrap(), 0);
        assert_eq!(claim_guest_projects(&st, "g1", "ghost").await.unwrap(), 0);
        assert_eq!(
            count(&st, "SELECT count(*) FROM projects WHERE owner_id = 'g1'").await,
            2
        );
        assert_eq!(claim_guest_projects(&st, "g1", "u1").await.unwrap(), 2);
        assert_eq!(
            count(&st, "SELECT count(*) FROM projects WHERE owner_id = 'u1'").await,
            2
        );
        assert_eq!(
            count(
                &st,
                "SELECT count(*) FROM edit_history WHERE user_id = 'u1'"
            )
            .await,
            1
        );
        assert_eq!(count(&st, "SELECT count(*) FROM edit_history_editors WHERE user_id = 'u1'").await, 1);
        assert_eq!(
            count(&st, "SELECT count(*) FROM users WHERE id = 'g1'").await,
            0
        );
        assert_eq!(claim_guest_projects(&st, "g1", "u1").await.unwrap(), 0);
    }

    fn headers_for(st: &AppState, user: &str) -> HeaderMap {
        let jwt = sign_session(&st.config.jwt_secret, user, None, GUEST_TTL_SECS);
        let mut h = HeaderMap::new();
        h.insert(
            "cookie",
            HeaderValue::from_str(&format!("token={jwt}")).unwrap(),
        );
        h
    }

    #[tokio::test]
    async fn claim_from_request_sets_cookie() {
        let dir = tempfile::tempdir().unwrap();
        let st = state(dir.path());
        seed(&st).await;
        let none = claim_from_request(&st, &HeaderMap::new(), "u1").await;
        assert!(none.moved == 0 && none.set_cookie.is_none());
        let c = claim_from_request(&st, &headers_for(&st, "g1"), "u1").await;
        assert_eq!(c.moved, 2);
        assert_eq!(
            c.set_cookie.unwrap().to_str().unwrap(),
            "claimed=2; Max-Age=120; Path=/; SameSite=Lax"
        );
    }

    #[tokio::test]
    async fn sign_in_still_succeeds_and_nothing_moves_when_claiming_fails() {
        let dir = tempfile::tempdir().unwrap();
        let st = state(dir.path());
        seed(&st).await;
        sql(
            &st,
            "CREATE TRIGGER fail_claim BEFORE UPDATE OF owner_id ON projects BEGIN SELECT RAISE(ABORT, 'boom'); END",
        )
        .await;
        let c = claim_from_request(&st, &headers_for(&st, "g1"), "u1").await;
        assert!(c.moved == 0 && c.set_cookie.is_none());
        assert_eq!(
            count(&st, "SELECT count(*) FROM projects WHERE owner_id = 'g1'").await,
            2
        );
        assert_eq!(
            count(&st, "SELECT count(*) FROM users WHERE id = 'g1'").await,
            1
        );
        assert_eq!(
            count(
                &st,
                "SELECT count(*) FROM edit_history WHERE user_id = 'g1'"
            )
            .await,
            1
        );
    }

    /// Review M-h (D-079): the share links claiming deletes with the guest are revoked, so the
    /// sockets they raised close; a link of another user stays.
    #[tokio::test]
    async fn claim_revokes_the_guests_deleted_links() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::Arc;
        use tokio_util::sync::CancellationToken;
        let dir = tempfile::tempdir().unwrap();
        let st = state(dir.path());
        seed(&st).await;
        sql(
            &st,
            "INSERT INTO share_links (id, project_id, token, permission, created_by) VALUES
               ('lg', 'p1', 'tg', 'write', 'g1'), ('lu', 'p1', 'tu', 'write', 'u1');",
        )
        .await;
        let join = |conn_id: u64, link: &str| {
            let (out, _rx) = tokio::sync::mpsc::unbounded_channel();
            let token = CancellationToken::new();
            st.collab.presence().join(
                "p1",
                conn_id,
                None,
                true,
                out,
                Arc::new(AtomicUsize::new(0)),
                Some(link.to_owned()),
                token.clone(),
                None,
                std::time::Instant::now(),
            );
            token
        };
        let (by_guest, by_user) = (join(1, "lg"), join(2, "lu"));
        assert_eq!(claim_guest_projects(&st, "g1", "u1").await.unwrap(), 2);
        assert_eq!(
            count(&st, "SELECT count(*) FROM share_links WHERE id = 'lg'").await,
            0
        );
        assert!(
            by_guest.is_cancelled(),
            "the deleted link's socket stays open"
        );
        assert!(!by_user.is_cancelled());
        // A socket joining later on the deleted link is refused too (D-088.1).
        assert!(join(3, "lg").is_cancelled());
    }

    fn limited_state(dir: &std::path::Path, extra: (&'static str, &'static str)) -> AppState {
        let data = dir.to_string_lossy().into_owned();
        AppState::new(
            Config::from_lookup(move |k| match k {
                "DATA_DIR" => Some(data.clone()),
                k if k == extra.0 => Some(extra.1.to_owned()),
                _ => None,
            })
            .unwrap(),
        )
        .unwrap()
    }

    #[tokio::test]
    async fn claim_within_limits_moves() {
        let dir = tempfile::tempdir().unwrap();
        let st = limited_state(dir.path(), ("ACCOUNT_MAX_PROJECTS", "2"));
        seed(&st).await;
        assert_eq!(claim_guest_projects(&st, "g1", "u1").await.unwrap(), 2);
        assert_eq!(
            count(&st, "SELECT count(*) FROM users WHERE id = 'g1'").await,
            0
        );
    }

    #[tokio::test]
    async fn claim_past_the_project_limit_moves_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let st = limited_state(dir.path(), ("ACCOUNT_MAX_PROJECTS", "2"));
        seed(&st).await;
        sql(
            &st,
            "INSERT INTO projects (id, name, owner_id) VALUES ('p3', 'C', 'u1')",
        )
        .await;
        // The history bytes are cached per project (D-444.2); the row above bypassed it.
        crate::history::forget_project_history_bytes("p2");
        assert_eq!(claim_guest_projects(&st, "g1", "u1").await.unwrap(), 0);
        assert_eq!(
            count(&st, "SELECT count(*) FROM projects WHERE owner_id = 'g1'").await,
            2
        );
        assert_eq!(
            count(&st, "SELECT count(*) FROM users WHERE id = 'g1'").await,
            1
        );
        assert_eq!(
            count(
                &st,
                "SELECT count(*) FROM edit_history WHERE user_id = 'g1'"
            )
            .await,
            1
        );
        let c = claim_from_request(&st, &headers_for(&st, "g1"), "u1").await;
        assert!(c.moved == 0 && c.set_cookie.is_none());
    }

    #[tokio::test]
    async fn claim_past_the_quota_moves_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let st = limited_state(dir.path(), ("ACCOUNT_QUOTA_MB", "1"));
        seed(&st).await;
        st.db
            .call(|c| {
                let big = "x".repeat(2 * 1024 * 1024);
                c.execute(
                    "INSERT INTO edit_history (id, project_id, user_id, group_id, summary) VALUES ('h2', 'p2', 'g1', 'y', ?1)",
                    [big],
                )?;
                Ok(())
            })
            .await
            .unwrap();
        assert_eq!(claim_guest_projects(&st, "g1", "u1").await.unwrap(), 0);
        assert_eq!(
            count(&st, "SELECT count(*) FROM projects WHERE owner_id = 'g1'").await,
            2
        );
        assert_eq!(
            count(&st, "SELECT count(*) FROM users WHERE id = 'g1'").await,
            1
        );
    }

    #[tokio::test]
    async fn concurrent_claims_into_one_account_at_the_edge_move_one_guest() {
        let dir = tempfile::tempdir().unwrap();
        let st = limited_state(dir.path(), ("ACCOUNT_MAX_PROJECTS", "2"));
        seed(&st).await;
        sql(
            &st,
            "INSERT INTO projects (id, name, owner_id) VALUES ('p9', 'Z', 'g2')",
        )
        .await;
        let (a, b) = tokio::join!(
            claim_guest_projects(&st, "g1", "u1"),
            claim_guest_projects(&st, "g2", "u1")
        );
        let (a, b) = (a.unwrap(), b.unwrap());
        assert_eq!(a + b, 2, "exactly one guest moves: {a} {b}");
        assert_eq!(
            count(&st, "SELECT count(*) FROM projects WHERE owner_id = 'u1'").await,
            2
        );
        assert_eq!(
            count(&st, "SELECT count(*) FROM users WHERE id IN ('g1','g2')").await,
            1
        );
    }
}
