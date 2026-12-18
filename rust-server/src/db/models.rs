//! Row models. They serialise to the JSON Node's Drizzle rows produce (camelCase keys, in column
//! order, SQLite 0/1 as booleans).

use rusqlite::{Connection, OptionalExtension, Row};
use serde::Serialize;

pub const PROJECT_COLUMNS: &str = "id, name, owner_id, main_file, github_repo_full_name, github_branch, \
    github_last_sync_sha, is_template, template_slug, template_category, template_description, \
    template_order, template_updated, copied_from_template, created_at, updated_at";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRow {
    pub id: String,
    pub name: String,
    pub owner_id: String,
    pub main_file: String,
    pub github_repo_full_name: Option<String>,
    pub github_branch: Option<String>,
    pub github_last_sync_sha: Option<String>,
    pub is_template: bool,
    pub template_slug: Option<String>,
    pub template_category: Option<String>,
    pub template_description: Option<String>,
    pub template_order: Option<i64>,
    pub template_updated: Option<String>,
    pub copied_from_template: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
}

impl ProjectRow {
    /// Read a row selected with `PROJECT_COLUMNS`.
    pub fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(ProjectRow {
            id: row.get(0)?,
            name: row.get(1)?,
            owner_id: row.get(2)?,
            main_file: row.get(3)?,
            github_repo_full_name: row.get(4)?,
            github_branch: row.get(5)?,
            github_last_sync_sha: row.get(6)?,
            is_template: row.get(7)?,
            template_slug: row.get(8)?,
            template_category: row.get(9)?,
            template_description: row.get(10)?,
            template_order: row.get(11)?,
            template_updated: row.get(12)?,
            copied_from_template: row.get(13)?,
            created_at: row.get(14)?,
            updated_at: row.get(15)?,
        })
    }
}

pub fn get_project(conn: &Connection, id: &str) -> rusqlite::Result<Option<ProjectRow>> {
    conn.query_row(
        &format!("SELECT {PROJECT_COLUMNS} FROM projects WHERE id = ?1"),
        [id],
        ProjectRow::from_row,
    )
    .optional()
}

pub const SHARE_LINK_COLUMNS: &str =
    "id, project_id, token, permission, created_by, expires_at, max_uses, use_count, is_active, created_at";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareLinkRow {
    pub id: String,
    pub project_id: String,
    pub token: String,
    pub permission: String,
    pub created_by: String,
    pub expires_at: Option<String>,
    pub max_uses: Option<i64>,
    pub use_count: Option<i64>,
    pub is_active: Option<bool>,
    pub created_at: Option<String>,
}

impl ShareLinkRow {
    /// Read a row selected with `SHARE_LINK_COLUMNS`.
    pub fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(ShareLinkRow {
            id: row.get(0)?,
            project_id: row.get(1)?,
            token: row.get(2)?,
            permission: row.get(3)?,
            created_by: row.get(4)?,
            expires_at: row.get(5)?,
            max_uses: row.get(6)?,
            use_count: row.get(7)?,
            is_active: row.get(8)?,
            created_at: row.get(9)?,
        })
    }
}

pub const COLLABORATOR_COLUMNS: &str = "id, project_id, user_id, permission, added_via_share_link, created_at";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollaboratorRow {
    pub id: String,
    pub project_id: String,
    pub user_id: String,
    pub permission: String,
    pub added_via_share_link: Option<String>,
    pub created_at: Option<String>,
}

impl CollaboratorRow {
    /// Read a row selected with `COLLABORATOR_COLUMNS`.
    pub fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(CollaboratorRow {
            id: row.get(0)?,
            project_id: row.get(1)?,
            user_id: row.get(2)?,
            permission: row.get(3)?,
            added_via_share_link: row.get(4)?,
            created_at: row.get(5)?,
        })
    }
}

pub const USER_COLUMNS: &str = "id, auth_provider, auth_provider_id, email, github_id, github_login, \
    display_name, avatar_url, github_access_token, password_hash, last_seen_at, created_at, updated_at";

/// Not `Serialize`: it holds the GitHub token and the password hash.
#[derive(Debug, Clone)]
pub struct UserRow {
    pub id: String,
    pub auth_provider: String,
    pub auth_provider_id: String,
    pub email: Option<String>,
    pub github_id: Option<i64>,
    pub github_login: Option<String>,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub github_access_token: Option<String>,
    pub password_hash: Option<String>,
    pub last_seen_at: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
}

impl UserRow {
    /// Read a row selected with `USER_COLUMNS`.
    pub fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(UserRow {
            id: row.get(0)?,
            auth_provider: row.get(1)?,
            auth_provider_id: row.get(2)?,
            email: row.get(3)?,
            github_id: row.get(4)?,
            github_login: row.get(5)?,
            display_name: row.get(6)?,
            avatar_url: row.get(7)?,
            github_access_token: row.get(8)?,
            password_hash: row.get(9)?,
            last_seen_at: row.get(10)?,
            created_at: row.get(11)?,
            updated_at: row.get(12)?,
        })
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub path: String,
    pub is_directory: bool,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Permission {
    Read,
    Write,
    Admin,
    Owner,
}

impl Permission {
    pub fn rank(self) -> u8 {
        match self {
            Permission::Read => 1,
            Permission::Write => 2,
            Permission::Admin => 3,
            Permission::Owner => 4,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Permission::Read => "read",
            Permission::Write => "write",
            Permission::Admin => "admin",
            Permission::Owner => "owner",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "read" => Some(Permission::Read),
            "write" => Some(Permission::Write),
            "admin" => Some(Permission::Admin),
            "owner" => Some(Permission::Owner),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        crate::db::schema::migrate(&c).unwrap();
        c
    }

    #[test]
    fn project_row_serialises_like_drizzle() {
        let c = conn();
        c.execute_batch(
            "INSERT INTO users (id, auth_provider_id, display_name) VALUES ('u', 'u', 'U');
             INSERT INTO projects (id, name, owner_id, is_template, template_order) VALUES ('p', 'P', 'u', 1, 3);
             INSERT INTO share_links (id, project_id, token, created_by) VALUES ('l', 'p', 't', 'u');
             UPDATE share_links SET is_active = NULL;",
        )
        .unwrap();
        let p = get_project(&c, "p").unwrap().unwrap();
        let v = serde_json::to_value(&p).unwrap();
        let keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
        assert_eq!(
            keys,
            ["id", "name", "ownerId", "mainFile", "githubRepoFullName", "githubBranch", "githubLastSyncSha",
             "isTemplate", "templateSlug", "templateCategory", "templateDescription", "templateOrder",
             "templateUpdated", "copiedFromTemplate", "createdAt", "updatedAt"]
        );
        assert_eq!(v["isTemplate"], true);
        assert_eq!(v["templateOrder"], 3);
        assert_eq!(v["githubBranch"], "main");
        assert!(v["templateSlug"].is_null());
        assert!(get_project(&c, "nope").unwrap().is_none());

        let l = c
            .query_row(&format!("SELECT {SHARE_LINK_COLUMNS} FROM share_links"), [], ShareLinkRow::from_row)
            .unwrap();
        assert_eq!(serde_json::to_value(&l).unwrap()["isActive"], serde_json::Value::Null);
        c.execute("UPDATE share_links SET is_active = 0", []).unwrap();
        let l = c
            .query_row(&format!("SELECT {SHARE_LINK_COLUMNS} FROM share_links"), [], ShareLinkRow::from_row)
            .unwrap();
        assert_eq!(l.is_active, Some(false));
        assert_eq!(l.use_count, Some(0));
    }

    #[test]
    fn user_and_collaborator_rows_read() {
        let c = conn();
        c.execute_batch(
            "INSERT INTO users (id, auth_provider_id, display_name, last_seen_at) VALUES ('u', 'x', 'U', '2026-01-01T00:00:00.000Z');
             INSERT INTO projects (id, name, owner_id) VALUES ('p', 'P', 'u');
             INSERT INTO collaborators (id, project_id, user_id, permission) VALUES ('c', 'p', 'u', 'write');",
        )
        .unwrap();
        let u = c.query_row(&format!("SELECT {USER_COLUMNS} FROM users"), [], UserRow::from_row).unwrap();
        assert_eq!(u.auth_provider, "github");
        assert_eq!(u.last_seen_at.as_deref(), Some("2026-01-01T00:00:00.000Z"));
        let col = c
            .query_row(&format!("SELECT {COLLABORATOR_COLUMNS} FROM collaborators"), [], CollaboratorRow::from_row)
            .unwrap();
        let v = serde_json::to_value(&col).unwrap();
        assert_eq!(v["permission"], "write");
        assert!(v["addedViaShareLink"].is_null());
    }

    #[test]
    fn permission_ranks_and_parses() {
        assert!(Permission::Owner.rank() > Permission::Admin.rank());
        assert_eq!(Permission::Read.rank(), 1);
        assert_eq!(Permission::parse("admin"), Some(Permission::Admin));
        assert_eq!(Permission::parse("root"), None);
        assert_eq!(Permission::Write.as_str(), "write");
        let f = serde_json::to_value(FileEntry { path: "a".into(), is_directory: false, size_bytes: 5 }).unwrap();
        assert_eq!(f.to_string(), r#"{"path":"a","isDirectory":false,"sizeBytes":5}"#);
    }
}
