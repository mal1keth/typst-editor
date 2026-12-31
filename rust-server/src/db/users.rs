//! Queries about one account, and the user deletion shared by claim and cleanup.

use rusqlite::{params, Connection, OptionalExtension, Transaction};

/// Whether the account is a guest; `None` when there is no such user.
pub fn is_guest(conn: &Connection, user_id: &str) -> rusqlite::Result<Option<bool>> {
    conn.prepare_cached("SELECT auth_provider = 'guest' FROM users WHERE id = ?1")?
        .query_row([user_id], |r| r.get(0))
        .optional()
}

/// How many projects count against the account's project limit: templates do not.
pub fn count_projects(conn: &Connection, owner_id: &str) -> rusqlite::Result<u64> {
    // An import that runs is a project soon.
    let sql = "SELECT (SELECT COUNT(*) FROM projects WHERE owner_id = ?1 AND is_template = 0) \
               + (SELECT COUNT(*) FROM github_imports WHERE user_id = ?1 AND error IS NULL)";
    let n: i64 = conn.query_row(sql, [owner_id], |r| r.get(0))?;
    Ok(n as u64)
}

/// Delete a user and everything that would block the delete, inside `tx`: their projects (with
/// the rows that cascade from them), their collaborator rows, the share links they created
/// elsewhere (collaborators who joined through one keep their access) and their name on other
/// projects' history. Returns the deleted project ids; their directories are the caller's.
pub fn delete_user_rows(tx: &Transaction, user_id: &str) -> rusqlite::Result<Vec<String>> {
    let project_ids: Vec<String> = tx
        .prepare("SELECT id FROM projects WHERE owner_id = ?1")?
        .query_map([user_id], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;

    // collaborators.added_via_share_link does not cascade: unlink first.
    tx.execute(
        "UPDATE collaborators SET added_via_share_link = NULL WHERE added_via_share_link IN \
         (SELECT id FROM share_links WHERE created_by = ?1 OR project_id IN \
          (SELECT id FROM projects WHERE owner_id = ?1))",
        params![user_id],
    )?;

    tx.execute("DELETE FROM projects WHERE owner_id = ?1", params![user_id])?;
    tx.execute("DELETE FROM collaborators WHERE user_id = ?1", params![user_id])?;
    tx.execute("DELETE FROM share_links WHERE created_by = ?1", params![user_id])?;
    tx.execute("UPDATE edit_history SET user_id = NULL WHERE user_id = ?1", params![user_id])?;
    tx.execute("DELETE FROM users WHERE id = ?1", params![user_id])?;
    Ok(project_ids)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn setup() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        crate::db::schema::migrate(&conn).unwrap();
        for u in ["alice", "bob", "carol"] {
            conn.execute(
                "INSERT INTO users (id, auth_provider_id, display_name) VALUES (?1, ?1, ?1)",
                params![u],
            )
            .unwrap();
        }
        conn
    }

    fn count(conn: &Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    fn delete(conn: &mut Connection, id: &str) -> Vec<String> {
        let tx = conn.transaction().unwrap();
        let ids = delete_user_rows(&tx, id).unwrap();
        tx.commit().unwrap();
        ids
    }

    #[test]
    fn cascade_deletes_user_data_and_keeps_others() {
        let mut conn = setup();
        conn.execute_batch(
            "INSERT INTO projects (id, name, owner_id) VALUES ('pa', 'A', 'alice'), ('pb', 'B', 'bob');
             INSERT INTO project_files (id, project_id, path) VALUES ('fa', 'pa', 'main.typ'), ('fb', 'pb', 'main.typ');
             INSERT INTO share_links (id, project_id, token, created_by) VALUES
               ('la', 'pa', 'ta', 'alice'), ('lb', 'pb', 'tb', 'bob'), ('lab', 'pb', 'tab', 'alice');
             INSERT INTO collaborators (id, project_id, user_id, added_via_share_link) VALUES
               ('c1', 'pa', 'carol', 'la'),
               ('c2', 'pb', 'carol', 'lab'),
               ('c3', 'pb', 'alice', NULL),
               ('c4', 'pb', 'bob', NULL);
             INSERT INTO edit_history (id, project_id, user_id, group_id) VALUES
               ('h1', 'pb', 'alice', 'g1'), ('h2', 'pb', 'bob', 'g2'), ('h3', 'pa', 'alice', 'g3');
             INSERT INTO edit_history_files (id, history_id, file_path) VALUES ('hf1', 'h1', 'main.typ'), ('hf3', 'h3', 'main.typ');",
        )
        .unwrap();

        assert_eq!(delete(&mut conn, "alice"), vec!["pa".to_string()]);

        assert_eq!(count(&conn, "SELECT COUNT(*) FROM users WHERE id='alice'"), 0);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM users"), 2);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM projects WHERE id='pa'"), 0);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM projects WHERE id='pb'"), 1);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM project_files"), 1);
        // Alice's links (on both projects) are gone, Bob's stays.
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM share_links"), 1);
        // Collaborators who joined through a deleted link keep access, link reference cleared.
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM collaborators WHERE id='c2' AND added_via_share_link IS NULL"), 1);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM collaborators WHERE user_id='carol'"), 1);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM collaborators WHERE user_id='alice'"), 0);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM collaborators WHERE id='c4'"), 1);
        // A collaborator row on the deleted user's own project goes with the project.
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM collaborators WHERE id='c1'"), 0);
        // History on other projects is kept with user_id NULL; the deleted project's cascades.
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM edit_history WHERE id='h1' AND user_id IS NULL"), 1);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM edit_history WHERE id='h2' AND user_id='bob'"), 1);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM edit_history WHERE id='h3'"), 0);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM edit_history_files"), 1);
    }

    #[test]
    fn unknown_user_is_a_no_op() {
        let mut conn = setup();
        conn.execute_batch("INSERT INTO projects (id, name, owner_id) VALUES ('pb', 'B', 'bob')").unwrap();
        assert!(delete(&mut conn, "nobody").is_empty());
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM users"), 3);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM projects"), 1);
    }
}
