//! Who may open a `/ws/yjs` socket, and with what permission (H4).
//!
//! Translated from Node v2's authorize.ts (`RANK`, `higher` au:18-24, `authorizeWsConnection`
//! au:39-112) with Phase C's minter identity (PA:17, :69, :110-113, :117; PY:608), keyed per link
//! (D-086, replacing D-077). The budget identity comes from the final permission, the user and the
//! matched link:
//!
//! | socket | identity | parent (budget.rs) |
//! |---|---|---|
//! | permission ≥ Write, a user | `user:<userId>` | none |
//! | permission ≥ Write, anonymous (link ≥ Write) | `links:<minter>:<linkId>` | `links:<minter>` |
//! | permission Read, a user | `read:user:<userId>` | none |
//! | permission Read, anonymous | `read:link:<linkId>` | none |
//!
//! Holders of one link share its identity (the link is the unit of trust); a minter's links share
//! a parent capped at 4× (D-086.2); read sockets never share a writer's identity (D-086.3).

use std::path::Path;

use rusqlite::OptionalExtension;

use super::types::{Permission, WsUser};
use crate::auth::jwt::{token_id, verify_session};
use crate::db::models::{ShareLinkRow, SHARE_LINK_COLUMNS};
use crate::db::Db;
use crate::error::AppError;
use crate::security::paths::{is_valid_project_id, resolve_project_path};
use crate::time::{now_millis, parse_js_date};

/// An authorized socket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WsAuth {
    pub permission: Permission,
    /// The token's user, even when only the share link gave the permission.
    pub user: Option<WsUser>,
    /// Budget identity (D-086, see the module doc): `user:<userId>` / `links:<minter>:<linkId>`
    /// for writers, `read:user:<userId>` / `read:link:<linkId>` for readers.
    pub identity: String,
    /// The share link that raised the permission above the user's own (D-079); None when the
    /// permission came from the user alone.
    pub link_id: Option<String>,
    /// The sign-in that authorized the socket, `(token_id, exp)`; closed when it is logged out or
    /// expires (D-405).
    pub session: Option<(String, i64)>,
}

/// `higher`: the higher permission; None loses to anything.
fn higher(a: Option<Permission>, b: Option<Permission>) -> Option<Permission> {
    match (a, b) {
        (None, b) => b,
        (a, None) => a,
        (Some(a), Some(b)) => Some(if b > a { b } else { a }),
    }
}

fn parse_permission(s: &str) -> Option<Permission> {
    match s {
        "read" => Some(Permission::Read),
        "write" => Some(Permission::Write),
        "admin" => Some(Permission::Admin),
        "owner" => Some(Permission::Owner),
        _ => None,
    }
}

/// authorize.ts's link check: active, this project, `!expiresAt || new Date(expiresAt) >= now`
/// (an unparseable date compares false, so it fails). A capped link (`max_uses` set and not 0) is
/// an invitation used only by joining, so it never raises a socket's permission (D-404).
pub(crate) fn link_ok(link: &ShareLinkRow, project_id: &str, now_ms: i64) -> bool {
    if link.is_active != Some(true) || link.project_id != project_id {
        return false;
    }
    if let Some(exp) = link.expires_at.as_deref().filter(|e| !e.is_empty()) {
        match parse_js_date(exp) {
            Some(d) if d.timestamp_millis() >= now_ms => {}
            _ => return false,
        }
    }
    link.max_uses.filter(|m| *m != 0).is_none()
}

/// `authorizeWsConnection`: `Ok(None)` denies. Allowed when the project id is valid, the path is
/// safe (computed only, no filesystem access), the project exists, and either the token's user
/// owns or collaborates on it, or the share link is usable for it; the higher permission wins.
/// Connecting does not use the link up.
pub async fn authorize_ws(
    db: &Db,
    jwt_secret: &str,
    projects_dir: &Path,
    project_id: &str,
    file_path: &str,
    token: Option<&str>,
    share_token: Option<&str>,
) -> Result<Option<WsAuth>, AppError> {
    if !is_valid_project_id(project_id) {
        return Ok(None);
    }
    if resolve_project_path(projects_dir, project_id, Some(file_path)).is_err() {
        return Ok(None);
    }
    // `if (token)` / `if (shareToken)`: empty strings count as absent.
    let claims = token.filter(|t| !t.is_empty()).and_then(|t| verify_session(jwt_secret, t));
    let token = token.map(str::to_owned);
    let share_token = share_token.filter(|t| !t.is_empty()).map(str::to_owned);
    let project_id = project_id.to_owned();
    let now_ms = now_millis();
    db.call(move |c| {
        let owner: Option<String> = c
            .query_row("SELECT owner_id FROM projects WHERE id = ?1", [&project_id], |r| r.get(0))
            .optional()?;
        let Some(owner) = owner else { return Ok(None) };

        let mut permission = None;
        let mut user = None;
        let mut session = None;
        if let Some(claims) = claims {
            let row: Option<(String, String, Option<String>)> = c
                .query_row(
                    "SELECT id, display_name, avatar_url FROM users WHERE id = ?1",
                    [&claims.user_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;
            if let Some((user_id, display_name, avatar_url)) = row {
                if owner == user_id {
                    permission = Some(Permission::Owner);
                } else {
                    let collab: Option<String> = c
                        .query_row(
                            "SELECT permission FROM collaborators WHERE project_id = ?1 AND user_id = ?2",
                            [&project_id, &user_id],
                            |r| r.get(0),
                        )
                        .optional()?;
                    permission = collab.as_deref().and_then(parse_permission);
                }
                user = Some(WsUser { user_id, display_name, avatar_url });
                session = token.as_deref().zip(claims.exp).map(|(t, exp)| (token_id(t), exp));
            }
        }

        // The matched link (id, minter), kept apart from `link_id` (D-079: only a link that
        // raised the permission is revoked with it).
        let mut matched = None;
        let mut link_id = None;
        if let Some(share_token) = share_token {
            let link = c
                .query_row(
                    &format!("SELECT {SHARE_LINK_COLUMNS} FROM share_links WHERE token = ?1"),
                    [&share_token],
                    ShareLinkRow::from_row,
                )
                .optional()?;
            if let Some(link) = link.filter(|l| link_ok(l, &project_id, now_ms)) {
                // D-408.1: a verified user removed from this project after the link was made
                // gets nothing from it (the same test as join_tx); anonymous holders are unaffected.
                let removed = match &user {
                    Some(u) => c
                        .query_row(
                            "SELECT 1 FROM collaborator_removals r JOIN share_links l ON l.id = ?3 WHERE r.project_id = ?1 AND r.user_id = ?2 AND julianday(l.created_at) <= julianday(r.removed_at)",
                            [&project_id, &u.user_id, &link.id],
                            |_| Ok(()),
                        )
                        .optional()?
                        .is_some(),
                    None => false,
                };
                if !removed {
                let link_permission = parse_permission(&link.permission);
                if link_permission > permission {
                    link_id = Some(link.id.clone());
                }
                permission = higher(permission, link_permission);
                matched = Some((link.id, link.created_by));
                }
            }
        }

        let Some(permission) = permission else { return Ok(None) };
        // Phase C's `userInfo?.userId ?? shareMinterId`, keyed per link and split by permission
        // (D-086); a permission always has a user or a link.
        let read = permission == Permission::Read;
        let identity = match (&user, matched) {
            (Some(u), _) if read => format!("read:user:{}", u.user_id),
            (Some(u), _) => format!("user:{}", u.user_id),
            (None, Some((id, _))) if read => format!("read:link:{id}"),
            (None, Some((id, minter))) => format!("links:{minter}:{id}"),
            (None, None) => return Ok(None),
        };
        Ok(Some(WsAuth { permission, user, identity, link_id, session }))
    })
    .await
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::auth::jwt::sign_session;
    use crate::config::Config;
    use crate::state::AppState;

    pub(crate) const PROJECT: &str = "proj1";

    pub(crate) fn state(dir: &Path) -> AppState {
        let data = dir.to_string_lossy().into_owned();
        let config = Config::from_lookup(move |k| (k == "DATA_DIR").then(|| data.clone())).unwrap();
        AppState::new(config).unwrap()
    }

    /// owner (real), writer and reader (collaborators), stranger, guest (owns OTHER's twin
    /// `guestproj`); links: rl (read), wl (write), ol (OTHER), off (inactive), exp (expired),
    /// fut (not yet expired), max (at maxUses), under (under maxUses), bad (unparseable date).
    pub(crate) async fn seed(state: &AppState) {
        state
            .db
            .call(|c| {
                c.execute_batch(
                    "INSERT INTO users (id, auth_provider, auth_provider_id, display_name, avatar_url) VALUES
                       ('owner', 'local', 'o', 'Owner', 'https://a/o.png'),
                       ('writer', 'local', 'w', 'Writer', NULL),
                       ('reader', 'local', 'r', 'Reader', NULL),
                       ('stranger', 'local', 's', 'Stranger', NULL),
                       ('guest', 'guest', 'g', 'Guest', NULL);
                     INSERT INTO projects (id, name, owner_id) VALUES
                       ('proj1', 'P', 'owner'), ('proj2', 'Q', 'owner'), ('guestproj', 'G', 'guest');
                     INSERT INTO collaborators (id, project_id, user_id, permission) VALUES
                       ('c1', 'proj1', 'writer', 'write'), ('c2', 'proj1', 'reader', 'read');
                     INSERT INTO share_links (id, project_id, token, permission, created_by, expires_at, max_uses, use_count, is_active) VALUES
                       ('l1', 'proj1', 'rl', 'read', 'owner', NULL, NULL, 0, 1),
                       ('l2', 'proj1', 'wl', 'write', 'writer', NULL, NULL, 0, 1),
                       ('l3', 'proj2', 'ol', 'read', 'owner', NULL, NULL, 0, 1),
                       ('l4', 'proj1', 'off', 'read', 'owner', NULL, NULL, 0, 0),
                       ('l5', 'proj1', 'exp', 'read', 'owner', '2000-01-01T00:00:00.000Z', NULL, 0, 1),
                       ('l6', 'proj1', 'fut', 'read', 'owner', '2999-01-01T00:00:00.000Z', NULL, 0, 1),
                       ('l7', 'proj1', 'max', 'read', 'owner', NULL, 2, 2, 1),
                       ('l8', 'proj1', 'under', 'read', 'owner', NULL, 2, 1, 1),
                       ('l9', 'proj1', 'bad', 'read', 'owner', 'not a date', NULL, 0, 1);",
                )?;
                Ok(())
            })
            .await
            .unwrap();
    }

    pub(crate) fn jwt(state: &AppState, user: &str) -> String {
        sign_session(&state.config.jwt_secret, user, None, 3600)
    }

    async fn auth(s: &AppState, project: &str, path: &str, token: Option<&str>, share: Option<&str>) -> Option<WsAuth> {
        authorize_ws(&s.db, &s.config.jwt_secret, s.storage.projects_dir(), project, path, token, share).await.unwrap()
    }

    fn perm(a: &Option<WsAuth>) -> Option<Permission> {
        a.as_ref().map(|a| a.permission)
    }

    #[tokio::test]
    async fn users_get_their_permission() {
        let dir = tempfile::tempdir().unwrap();
        let s = state(dir.path());
        seed(&s).await;
        let owner = auth(&s, PROJECT, "main.typ", Some(&jwt(&s, "owner")), None).await.unwrap();
        assert_eq!(owner.permission, Permission::Owner);
        assert_eq!(
            owner.user,
            Some(WsUser { user_id: "owner".into(), display_name: "Owner".into(), avatar_url: Some("https://a/o.png".into()) })
        );
        assert_eq!(owner.identity, "user:owner");
        assert_eq!(perm(&auth(&s, PROJECT, "main.typ", Some(&jwt(&s, "writer")), None).await), Some(Permission::Write));
        let reader = auth(&s, PROJECT, "main.typ", Some(&jwt(&s, "reader")), None).await.unwrap();
        assert_eq!((reader.permission, reader.identity.as_str()), (Permission::Read, "read:user:reader"));
        // Denied: a stranger, no credentials, a garbage JWT, a user that does not exist, empty
        // credentials, a project that does not exist.
        assert_eq!(auth(&s, PROJECT, "main.typ", Some(&jwt(&s, "stranger")), None).await, None);
        assert_eq!(auth(&s, PROJECT, "main.typ", None, None).await, None);
        assert_eq!(auth(&s, PROJECT, "main.typ", Some("not-a-jwt"), None).await, None);
        assert_eq!(auth(&s, PROJECT, "main.typ", Some(&jwt(&s, "ghost")), None).await, None);
        assert_eq!(auth(&s, PROJECT, "main.typ", Some(""), Some("")).await, None);
        assert_eq!(auth(&s, "doesNotExist123", "main.typ", Some(&jwt(&s, "owner")), None).await, None);
        let expired = sign_session(&s.config.jwt_secret, "owner", None, -60);
        assert_eq!(auth(&s, PROJECT, "main.typ", Some(&expired), None).await, None);
        let forged = sign_session("another-secret-of-sufficient-length-0000", "owner", None, 3600);
        assert_eq!(auth(&s, PROJECT, "main.typ", Some(&forged), None).await, None);
    }

    #[tokio::test]
    async fn share_links_give_their_permission_and_the_minter_identity() {
        let dir = tempfile::tempdir().unwrap();
        let s = state(dir.path());
        seed(&s).await;
        // tau's shareMinterId asserts: anonymous + read, anonymous + write, invalid JWT + read.
        // D-086: a read link is `read:link:<linkId>`, a write link `links:<minter>:<linkId>`.
        let r = auth(&s, PROJECT, "main.typ", None, Some("rl")).await;
        assert_eq!(
            r,
            Some(WsAuth { permission: Permission::Read, user: None, identity: "read:link:l1".into(), link_id: Some("l1".into()), session: None })
        );
        let w = auth(&s, PROJECT, "main.typ", None, Some("wl")).await;
        assert_eq!(
            w,
            Some(WsAuth { permission: Permission::Write, user: None, identity: "links:writer:l2".into(), link_id: Some("l2".into()), session: None })
        );
        let r = auth(&s, PROJECT, "main.typ", Some("expired.or.invalid"), Some("rl")).await;
        assert_eq!(
            r,
            Some(WsAuth { permission: Permission::Read, user: None, identity: "read:link:l1".into(), link_id: Some("l1".into()), session: None })
        );

        // D-404: a capped link ("max", "under") never raises a permission, under its limit or not.
        for bad in ["ol", "nope", "off", "exp", "max", "under", "bad"] {
            assert_eq!(auth(&s, PROJECT, "main.typ", None, Some(bad)).await, None, "{bad}");
        }
        for good in ["fut"] {
            assert_eq!(perm(&auth(&s, PROJECT, "main.typ", None, Some(good)).await), Some(Permission::Read), "{good}");
        }
        // Connecting does not use the link up.
        let uses: i64 = s
            .db
            .call(|c| Ok(c.query_row("SELECT use_count FROM share_links WHERE token = 'under'", [], |r| r.get(0))?))
            .await
            .unwrap();
        assert_eq!(uses, 1);

        // A stranger with a valid read link keeps its user info and its own (read) identity.
        let st = auth(&s, PROJECT, "main.typ", Some(&jwt(&s, "stranger")), Some("rl")).await.unwrap();
        assert_eq!((st.permission, st.identity.as_str()), (Permission::Read, "read:user:stranger"));
        assert_eq!(st.user.unwrap().display_name, "Stranger");
        assert_eq!(auth(&s, PROJECT, "main.typ", Some(&jwt(&s, "stranger")), Some("ol")).await, None);
        // The higher permission wins.
        assert_eq!(perm(&auth(&s, PROJECT, "main.typ", Some(&jwt(&s, "reader")), Some("wl")).await), Some(Permission::Write));
        assert_eq!(perm(&auth(&s, PROJECT, "main.typ", Some(&jwt(&s, "writer")), Some("rl")).await), Some(Permission::Write));
        assert_eq!(perm(&auth(&s, PROJECT, "main.typ", Some(&jwt(&s, "owner")), Some("rl")).await), Some(Permission::Owner));
    }

    /// D-405: the sign-in that authorized the socket, `(token_id, exp)`; none for a link alone.
    /// D-408.1: a removed user's own sign-in does not raise through a link made before the removal.
    #[tokio::test]
    async fn d408_a_removed_user_gets_nothing_from_an_older_link() {
        let dir = tempfile::tempdir().unwrap();
        let s = state(dir.path());
        seed(&s).await;
        s.db
            .call(|c| {
                c.execute_batch(
                    "INSERT INTO collaborator_removals (project_id, user_id, removed_at) VALUES ('proj1', 'stranger', datetime('now', '+1 hour'));",
                )?;
                Ok(())
            })
            .await
            .unwrap();
        let st = jwt(&s, "stranger");
        assert_eq!(auth(&s, PROJECT, "main.typ", Some(&st), Some("rl")).await, None);
        assert_eq!(auth(&s, PROJECT, "main.typ", Some(&st), Some("wl")).await, None);
        // Anonymous holders of the same link still get it.
        assert_eq!(perm(&auth(&s, PROJECT, "main.typ", None, Some("rl")).await), Some(Permission::Read));
        // A link made after the removal works: the removal is an hour back.
        s.db
            .call(|c| {
                c.execute_batch(
                    "UPDATE collaborator_removals SET removed_at = datetime('now', '-1 hour');
                     UPDATE share_links SET created_at = datetime('now') WHERE id = 'l1';",
                )?;
                Ok(())
            })
            .await
            .unwrap();
        assert_eq!(perm(&auth(&s, PROJECT, "main.typ", Some(&st), Some("rl")).await), Some(Permission::Read));
    }

    #[tokio::test]
    async fn the_session_is_the_verified_token_of_an_existing_user() {
        let dir = tempfile::tempdir().unwrap();
        let s = state(dir.path());
        seed(&s).await;
        let t = jwt(&s, "owner");
        let exp = crate::auth::jwt::verify_session(&s.config.jwt_secret, &t).unwrap().exp.unwrap();
        let a = auth(&s, PROJECT, "main.typ", Some(&t), None).await.unwrap();
        assert_eq!(a.session, Some((token_id(&t), exp)));
        // A stranger with a link keeps its token's session; a link alone has none.
        let st = jwt(&s, "stranger");
        assert!(auth(&s, PROJECT, "main.typ", Some(&st), Some("rl")).await.unwrap().session.is_some());
        assert_eq!(auth(&s, PROJECT, "main.typ", None, Some("rl")).await.unwrap().session, None);
        assert_eq!(auth(&s, PROJECT, "main.typ", Some("not-a-jwt"), Some("rl")).await.unwrap().session, None);
    }

    /// D-086: the identity follows the final permission, the user and the matched link.
    #[tokio::test]
    async fn d086_identity_table() {
        let dir = tempfile::tempdir().unwrap();
        let s = state(dir.path());
        seed(&s).await;
        let id = |a: Option<WsAuth>| a.map(|a| (a.permission, a.identity, a.link_id));
        let (reader, owner, stranger) = (jwt(&s, "reader"), jwt(&s, "owner"), jwt(&s, "stranger"));
        type Case<'a> = (Option<&'a str>, Option<&'a str>, Permission, &'a str, Option<&'a str>);
        let cases: [Case; 7] = [
            (None, Some("rl"), Permission::Read, "read:link:l1", Some("l1")),
            (None, Some("wl"), Permission::Write, "links:writer:l2", Some("l2")),
            (Some("bad.jwt.token"), Some("rl"), Permission::Read, "read:link:l1", Some("l1")),
            (Some(&stranger), Some("rl"), Permission::Read, "read:user:stranger", Some("l1")),
            (Some(&reader), None, Permission::Read, "read:user:reader", None),
            (Some(&reader), Some("wl"), Permission::Write, "user:reader", Some("l2")),
            (Some(&owner), None, Permission::Owner, "user:owner", None),
        ];
        for (token, share, p, identity, link) in cases {
            assert_eq!(
                id(auth(&s, PROJECT, "main.typ", token, share).await),
                Some((p, identity.to_owned(), link.map(str::to_owned))),
                "{token:?} {share:?}"
            );
        }
        // The owner's socket that merely carries a link keeps its own identity, and no link_id.
        assert_eq!(
            id(auth(&s, PROJECT, "main.typ", Some(&owner), Some("rl")).await),
            Some((Permission::Owner, "user:owner".to_owned(), None))
        );
    }

    #[tokio::test]
    async fn ids_and_paths_are_checked_first() {
        let dir = tempfile::tempdir().unwrap();
        let s = state(dir.path());
        seed(&s).await;
        let owner = jwt(&s, "owner");
        for bad in ["../", "../x", "a/b", "..", "", "..\\x", &"x".repeat(65)] {
            assert_eq!(auth(&s, bad, "main.typ", Some(&owner), Some("rl")).await, None, "{bad}");
        }
        for bad in ["../../db.sqlite", "a/../../x", "/etc/passwd", "a\0b", "..\\x", "..", ""] {
            assert_eq!(auth(&s, PROJECT, bad, Some(&owner), None).await, None, "{bad:?}");
        }
        assert!(auth(&s, PROJECT, "notes..old.typ", Some(&owner), None).await.is_some());
        assert!(auth(&s, PROJECT, "dir/sub file é.typ", Some(&owner), None).await.is_some());
    }
}
