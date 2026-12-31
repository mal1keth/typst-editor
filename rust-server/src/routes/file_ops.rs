//! Upload, move and duplicate routes (D-304 to D-307). The rules shared by the three: auth, then
//! write access (as put_file); paths validated as `resolve_project_path` does; one project guard
//! held as an `Arc` over flush, disk change and reload (D-301); `project_files` kept in step;
//! the thumbnails told after any disk change. The F1 rule (D-308) lives in projects.rs
//! `create_file`; the socket refusal of binary files (D-309) in ws/mod.rs.

use std::path::Path as FsPath;

use axum::extract::{OriginalUri, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{post, put};
use axum::{Json, Router};
use rusqlite::params;
use serde_json::{json, Value};

use crate::auth::session::authorize;
use crate::db::models::Permission;
use crate::error::AppError;
use crate::guests::{guest_write_limit_error, project_owner_is_guest};
use crate::history::{DiffType, EditSource, FileChange};
use crate::http::json::{field, js_trim, JsonBody, RawBody};
use crate::quota;
use crate::routes::project_read::file_not_found;
use crate::routes::projects::{bad, check_path_length, file_path_from, project_id_from_uri, record};
use crate::security::paths::assert_safe_relative_path;
use crate::security::write_budget::refusal;
use crate::state::AppState;
use crate::storage::blocking;
use crate::ws::canonical_path;

/// The longest path segment a file system takes (D-317.3).
const MAX_NAME_BYTES: usize = 255;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/projects/{project_id}/upload/", put(upload))
        .route("/api/projects/{project_id}/upload/{*path}", put(upload))
        .route("/api/projects/{project_id}/move", post(move_path))
        .route("/api/projects/{project_id}/duplicate", post(duplicate))
}

/// The 409 of D-304.
pub(crate) fn exists_conflict() -> AppError {
    AppError::json_code(StatusCode::CONFLICT, "A file or folder with that name already exists", "exists")
}

/// A path from the JSON body: a string, trimmed, one trailing "/" removed, non-empty and a safe
/// relative path. Anything else (absent, null, not a string, empty) is 400 "Path is required".
fn json_path(body: &Value, key: &str) -> Result<String, AppError> {
    let Some(Value::String(raw)) = field(body, key)? else {
        return Err(bad("Path is required"));
    };
    let t = js_trim(raw);
    let t = t.strip_suffix('/').unwrap_or(t);
    if t.is_empty() {
        return Err(bad("Path is required"));
    }
    assert_safe_relative_path(t)?;
    canonical_checked(t)
}

/// D-317.1 and .3: the canonical form of a validated path (empty -> "Path is required"), refused
/// when a segment is over 255 bytes ("Name too long").
fn canonical_checked(p: &str) -> Result<String, AppError> {
    let c = canonical_path(p);
    if c.is_empty() {
        return Err(bad("Path is required"));
    }
    if c.split('/').any(|seg| seg.len() > MAX_NAME_BYTES) {
        return Err(bad("Name too long"));
    }
    Ok(c)
}

/// Whether a regular file sits where a parent folder of `full` is needed (inside `project_dir`).
pub(crate) fn parent_blocked(project_dir: &FsPath, full: &FsPath) -> bool {
    full.ancestors()
        .skip(1)
        .take_while(|a| *a != project_dir && a.starts_with(project_dir))
        .any(|a| a.is_file())
}

/// Whether anything (file, folder, link) is at `full`.
fn occupied(full: &FsPath) -> bool {
    std::fs::symlink_metadata(full).is_ok()
}

/// `project_files` upsert of one file row.
pub(crate) async fn upsert_file_row(state: &AppState, id: &str, path: &str, size: i64) -> Result<(), AppError> {
    state
        .db
        .execute(
            "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) VALUES (?1, ?2, ?3, 0, ?4) \
             ON CONFLICT(project_id, path) DO UPDATE SET size_bytes = excluded.size_bytes, \
             last_modified = datetime('now')",
            (nanoid::nanoid!(), id.to_owned(), path.to_owned(), size),
        )
        .await?;
    Ok(())
}

/// D-305.
async fn upload(
    State(state): State<AppState>,
    headers: HeaderMap,
    uri: OriginalUri,
    RawBody(bytes): RawBody,
) -> Result<(StatusCode, Json<Value>), AppError> {
    let id = project_id_from_uri(&uri);
    let s = authorize(&state, &headers, &id, Permission::Write).await?;
    let file_path = file_path_from(&uri, &id, "upload")?;
    state.storage.file_path(&id, &file_path)?;
    let file_path = canonical_checked(&file_path)?;
    // D-447.4: the destination obeys the same path limit as put_file.
    check_path_length(&file_path)?;
    let overwrite = uri.0.query().is_some_and(|q| {
        q.split('&').any(|kv| matches!(kv.split_once('='), Some(("overwrite", "1" | "true"))))
    });
    let guard = state.lock_project(&id).await?;
    state.collab.flush_locked(&guard, &id, Some(&file_path)).await;
    // D-434: the guest caps follow the project's owner; the write budget stays on the requester.
    let capped = project_owner_is_guest(&state.db, &id).await?;

    let size = bytes.len() as u64;
    let new_text = std::str::from_utf8(&bytes).ok().map(str::to_owned);
    // Path checks first (nothing written); the quota is asked next, then the budget and the write.
    let (existed, replaced, new_dirs) = state
        .storage
        .with_path(&id, &file_path, move |st, id, path| {
            let full = st.file_path(id, path)?;
            let meta = std::fs::metadata(&full).ok();
            let in_the_way = meta.as_ref().is_some_and(|m| m.is_dir() || !overwrite);
            if in_the_way || parent_blocked(&st.project_dir(id)?, &full) {
                return Err(exists_conflict());
            }
            Ok((meta.is_some(), meta.map_or(0, |m| m.len()), st.missing_parents(id, path)?))
        })
        .await?;
    // D-443.5: the account quota, before the budget so a refused write does not use it.
    let cost = quota::write_cost(&file_path, size, replaced, !existed, new_dirs);
    let file_cost = quota::file_cost(size, !existed, new_dirs);
    quota::ensure(quota::check_project_write_file(&state.db, &state.storage, &id, cost, replaced, file_cost).await?)?;
    let (budget, user, is_guest, keep_old) = (state.write_budget.clone(), s.user_id.clone(), s.is_guest, new_text.is_some());
    let old = state
        .storage
        .with_path(&id, &file_path, move |st, id, path| {
            if capped {
                guest_write_limit_error(st, id, path, size)?.map_or(Ok(()), Err)?;
            }
            // D-322.1.
            budget.take(&user, is_guest, size).map_err(refusal)?;
            let old = if existed && keep_old { st.read_bytes(id, path)? } else { None };
            st.write_file(id, path, &bytes)?;
            Ok(old.and_then(|old| String::from_utf8(old).ok()))
        })
        .await?;
    state.thumbnails.notify_project_changed(&id);
    // D-300: an open document takes uploaded text.
    state.collab.reload_locked(&guard, &id, Some(&file_path)).await;

    // An overwrite is recorded when both texts are known and differ.
    if new_text.is_some() && (!existed || (old.is_some() && old != new_text)) {
        let (source, diff_type) =
            if existed { (EditSource::Edit, DiffType::Modify) } else { (EditSource::FileCreate, DiffType::Create) };
        let change = FileChange { path: file_path.clone(), diff_type, old_content: old, new_content: new_text };
        // A group of its own, so that the text it replaces stays in the history (D-504.3).
        record(&state, &id, &s.user_id, source, Some(nanoid::nanoid!()), change).await;
    }
    upsert_file_row(&state, &id, &file_path, size as i64).await?;
    let status = if existed { StatusCode::OK } else { StatusCode::CREATED };
    Ok((status, Json(json!({ "ok": true, "path": file_path, "size": size }))))
}

/// D-306.
async fn move_path(
    State(state): State<AppState>,
    headers: HeaderMap,
    uri: OriginalUri,
    JsonBody(body): JsonBody,
) -> Result<Json<Value>, AppError> {
    let id = project_id_from_uri(&uri);
    authorize(&state, &headers, &id, Permission::Write).await?;
    let from = json_path(&body, "from")?;
    let to = json_path(&body, "to")?;
    let from_full = state.storage.file_path(&id, &from)?;
    let to_full = state.storage.file_path(&id, &to)?;
    if from == to || from_full == to_full {
        return Err(bad("Source and destination are the same"));
    }
    if to.starts_with(&format!("{from}/")) || to_full.starts_with(&from_full) {
        return Err(bad("Cannot move a folder into itself"));
    }
    let guard = state.lock_project(&id).await?;
    state.collab.flush_locked(&guard, &id, Some(&from)).await;
    state.collab.flush_locked(&guard, &id, Some(&to)).await;

    let (source, target) = (from_full.clone(), to_full.clone());
    let new_dirs = state
        .storage
        .with_path(&id, &to, move |st, id, to| {
            if !occupied(&source) {
                return Err(file_not_found());
            }
            if occupied(&target) || parent_blocked(&st.project_dir(id)?, &target) {
                return Err(exists_conflict());
            }
            // D-446.2: the destination and every moved descendant pass the put_file path limit.
            check_path_length(to)?;
            if source.is_dir() {
                check_descendant_paths(&source, to)?;
            }
            st.missing_parents(id, to)
        })
        .await?;
    if new_dirs > 0 {
        quota::ensure(quota::check_project_write(&state.db, &state.storage, &id, quota::BLOCK * new_dirs, 0).await?)?;
    }
    blocking(move || {
        if let Some(parent) = to_full.parent() {
            std::fs::create_dir_all(parent).map_err(io_conflict)?;
        }
        std::fs::rename(&from_full, &to_full).map_err(io_conflict)?;
        Ok(())
    })
    .await?;
    state.thumbnails.notify_project_changed(&id);
    // The tab that moved it opens the new path; the old path's documents close.
    state.collab.moved(&id, &from, &to).await;
    state.collab.discard(&id, Some(&from)).await;
    state.collab.reload_locked(&guard, &id, Some(&to)).await;

    let (i, f, t) = (id.clone(), from.clone(), to.clone());
    let (main_file, comments) = state
        .db
        .call(move |c| {
            let tx = c.transaction()?;
            let comments = rewrite_rows(&tx, &i, &f, &t)?;
            let main: Option<String> =
                tx.query_row("SELECT main_file FROM projects WHERE id = ?1", [&i], |r| r.get(0))?;
            let main = main.unwrap_or_default();
            let moved = moved_main(&main, &f, &t);
            if moved != main {
                tx.execute("UPDATE projects SET main_file = ?1 WHERE id = ?2", params![moved, i])?;
            }
            tx.commit()?;
            Ok((moved, comments))
        })
        .await?;
    if comments {
        state.collab.presence().comments_changed(&id, None);
    }
    Ok(Json(json!({ "ok": true, "from": from, "to": to, "mainFile": main_file })))
}

/// Every path under the folder `dir`, once it sits at `dest`, passes the limit.
fn check_descendant_paths(dir: &FsPath, dest: &str) -> Result<(), AppError> {
    let mut stack = vec![(dir.to_path_buf(), dest.to_owned())];
    while let Some((d, rel)) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            let child = format!("{rel}/{}", e.file_name().to_string_lossy());
            check_path_length(&child)?;
            if e.file_type().is_ok_and(|t| t.is_dir()) {
                stack.push((e.path(), child));
            }
        }
    }
    Ok(())
}

/// A rename failure that means "the target is in the way" is the 409; others are 500s.
fn io_conflict(e: std::io::Error) -> AppError {
    use std::io::ErrorKind::{AlreadyExists, DirectoryNotEmpty, NotADirectory};
    if matches!(e.kind(), AlreadyExists | NotADirectory | DirectoryNotEmpty) {
        exists_conflict()
    } else {
        e.into()
    }
}

/// `project_files` of a move: rows at or under `to` go, rows at or under `from` take the new prefix, as do
/// comments (D-540); true if there were any of those.
fn rewrite_rows(tx: &rusqlite::Transaction<'_>, id: &str, from: &str, to: &str) -> Result<bool, AppError> {
    let (from_prefix, to_prefix) = (format!("{from}/"), format!("{to}/"));
    tx.execute(
        "DELETE FROM project_files WHERE project_id = ?1 AND \
         (path = ?2 OR substr(path, 1, length(?3)) = ?3)",
        params![id, to, to_prefix],
    )?;
    let mut moved = 0;
    for table in ["project_files", "comments"] {
        moved = tx.execute(
            &format!(
                "UPDATE {table} SET path = ?2 || substr(path, length(?3) + 1) WHERE project_id = ?1 AND \
                 (path = ?3 OR substr(path, 1, length(?4)) = ?4)"
            ),
            params![id, to, from, from_prefix],
        )?;
    }
    Ok(moved > 0)
}

/// The main file after moving `from` to `to`.
fn moved_main(main: &str, from: &str, to: &str) -> String {
    if main == from {
        to.to_owned()
    } else if let Some(rest) = main.strip_prefix(&format!("{from}/")) {
        format!("{to}/{rest}")
    } else {
        main.to_owned()
    }
}

/// "<stem> copy<.ext>" for `n == 1`, "<stem> copy <n><.ext>" after, in `from`'s folder. The name
/// splits at its last "."; a name without one, or starting with one, has no extension.
fn copy_name(from: &str, n: u32) -> String {
    let (dir, name) = match from.rsplit_once('/') {
        Some((d, f)) => (format!("{d}/"), f),
        None => (String::new(), from),
    };
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => name.split_at(i),
        _ => (name, ""),
    };
    if n <= 1 {
        format!("{dir}{stem} copy{ext}")
    } else {
        format!("{dir}{stem} copy {n}{ext}")
    }
}

/// The first free copy name (of 99), by `taken`.
fn pick_copy_name(from: &str, taken: impl Fn(&str) -> bool) -> Option<String> {
    (1..=99)
        .map(|n| copy_name(from, n))
        .filter(|c| c.rsplit('/').next().is_some_and(|last| last.len() <= MAX_NAME_BYTES))
        .find(|c| !taken(c))
}

/// D-307.
async fn duplicate(
    State(state): State<AppState>,
    headers: HeaderMap,
    uri: OriginalUri,
    JsonBody(body): JsonBody,
) -> Result<(StatusCode, Json<Value>), AppError> {
    let id = project_id_from_uri(&uri);
    let s = authorize(&state, &headers, &id, Permission::Write).await?;
    let from = json_path(&body, "from")?;
    let explicit_to = match field(&body, "to")? {
        None | Some(Value::Null) => None,
        Some(_) => Some(json_path(&body, "to")?),
    };
    state.storage.file_path(&id, &from)?;
    if let Some(t) = &explicit_to {
        state.storage.file_path(&id, t)?;
    }
    let guard = state.lock_project(&id).await?;
    // The copy gets the live text.
    state.collab.flush_locked(&guard, &id, Some(&from)).await;
    if let Some(t) = &explicit_to {
        state.collab.flush_locked(&guard, &id, Some(t)).await;
    }
    // D-434: the guest caps follow the project's owner; the write budget stays on the requester.
    let capped = project_owner_is_guest(&state.db, &id).await?;
    let (to, data, new_dirs) = state
        .storage
        .with_path(&id, &from, move |st, id, from| {
            let source = std::fs::metadata(st.file_path(id, from)?).map_err(|_| file_not_found())?;
            if source.is_dir() {
                return Err(bad("Only files can be duplicated"));
            }
            let taken = |p: &str| st.file_path(id, p).map_or(true, |full| occupied(&full));
            let to = match explicit_to {
                Some(to) if taken(&to) => return Err(exists_conflict()),
                Some(to) => to,
                None => pick_copy_name(from, taken).ok_or_else(exists_conflict)?,
            };
            // D-447.4: the destination obeys the same path limit as put_file.
            check_path_length(&to)?;
            if parent_blocked(&st.project_dir(id)?, &st.file_path(id, &to)?) {
                return Err(exists_conflict());
            }
            let data = st.read_bytes(id, from)?.ok_or_else(file_not_found)?;
            if capped {
                guest_write_limit_error(st, id, &to, data.len() as u64)?.map_or(Ok(()), Err)?;
            }
            let new_dirs = st.missing_parents(id, &to)?;
            Ok((to, data, new_dirs))
        })
        .await?;
    // D-443.5: the copy's cost (its file, one block per folder it creates) is reserved until it is done.
    let size = data.len() as u64;
    let cost = quota::write_cost(&to, size, 0, true, new_dirs);
    let file_cost = quota::file_cost(size, true, new_dirs);
    let _reservation = quota::reserve_project_file(&state.db, &state.storage, &id, cost, 0, file_cost).await??;
    let (budget, user, is_guest) = (state.write_budget.clone(), s.user_id.clone(), s.is_guest);
    state
        .storage
        .with_path(&id, &to, move |st, id, to| {
            budget.take(&user, is_guest, size).map_err(refusal)?;
            st.write_file(id, to, &data)
        })
        .await?;
    state.thumbnails.notify_project_changed(&id);
    state.collab.reload_locked(&guard, &id, Some(&to)).await;
    // D-322.3: no history entry; the copied text is already in the source's history.
    upsert_file_row(&state, &id, &to, size as i64).await?;
    Ok((StatusCode::CREATED, Json(json!({ "ok": true, "path": to }))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::jwt::{sign_session, SESSION_TTL_SECS};
    use crate::state::tests::test_state;
    use axum::body::Body;
    use axum::http::Request;
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    async fn setup(st: &AppState) {
        st.db
            .call(|c| {
                c.execute_batch(
                    "INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('u','github','u','U'); \
                     INSERT INTO projects (id, name, owner_id, main_file) VALUES ('p','P','u','main.typ')",
                )?;
                Ok(())
            })
            .await
            .unwrap();
        st.storage.ensure_project_dir("p").unwrap();
    }

    async fn rows(st: &AppState, paths: &[&str]) {
        for p in paths {
            let p = p.to_string();
            st.db
                .call(move |c| {
                    c.execute(
                        "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) VALUES (?1, 'p', ?2, 0, 1)",
                        params![nanoid::nanoid!(), p],
                    )?;
                    Ok(())
                })
                .await
                .unwrap();
        }
    }

    async fn paths(st: &AppState) -> Vec<String> {
        st.db
            .call(|c| {
                let mut q = c.prepare("SELECT path FROM project_files WHERE project_id = 'p' ORDER BY path")?;
                let v = q.query_map([], |r| r.get(0))?.collect::<Result<Vec<String>, _>>()?;
                Ok(v)
            })
            .await
            .unwrap()
    }

    async fn send(st: &AppState, method: &str, uri: &str, body: Vec<u8>) -> (u16, Value) {
        let token = sign_session(&st.config.jwt_secret, "u", None, SESSION_TTL_SECS);
        let req = Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(Body::from(body))
            .unwrap();
        let res = super::super::router().with_state(st.clone()).oneshot(req).await.unwrap();
        let status = res.status().as_u16();
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    async fn post_json(st: &AppState, uri: &str, v: Value) -> (u16, Value) {
        send(st, "POST", uri, v.to_string().into_bytes()).await
    }

    #[test]
    fn copy_names() {
        let free = |taken: &'static [&'static str]| move |c: &str| taken.contains(&c);
        assert_eq!(pick_copy_name("a.typ", free(&[])).unwrap(), "a copy.typ");
        assert_eq!(pick_copy_name("a.typ", free(&["a copy.typ"])).unwrap(), "a copy 2.typ");
        assert_eq!(pick_copy_name("README", free(&[])).unwrap(), "README copy");
        assert_eq!(pick_copy_name(".hidden", free(&[])).unwrap(), ".hidden copy");
        assert_eq!(pick_copy_name("dir/x.tar.gz", free(&[])).unwrap(), "dir/x.tar copy.gz");
        assert_eq!(pick_copy_name("a.typ", |_| true), None);
    }

    #[test]
    fn canonical_and_length_checks() {
        assert_eq!(canonical_checked("./a//b/").unwrap(), "a/b");
        assert!(canonical_checked("./").is_err());
        assert!(canonical_checked(&format!("d/{}", "a".repeat(255))).is_ok());
        assert!(canonical_checked(&format!("d/{}", "a".repeat(256))).is_err());
        assert!(canonical_checked(&format!("{}/x", "é".repeat(128))).is_err());
        let long = format!("{}.typ", "n".repeat(247));
        assert_eq!(pick_copy_name(&long, |_| false), None);
        assert!(pick_copy_name(&format!("{}.typ", "n".repeat(240)), |_| false).is_some());
    }

    #[tokio::test]
    async fn duplicate_picks_names_in_turn() {
        let dir = tempfile::tempdir().unwrap();
        let st = test_state(dir.path());
        setup(&st).await;
        st.storage.write_file("p", "a.typ", b"hello").unwrap();
        let (s1, b1) = post_json(&st, "/api/projects/p/duplicate", json!({ "from": "a.typ" })).await;
        assert_eq!((s1, b1["path"].as_str()), (201, Some("a copy.typ")));
        let (s2, b2) = post_json(&st, "/api/projects/p/duplicate", json!({ "from": "a.typ" })).await;
        assert_eq!((s2, b2["path"].as_str()), (201, Some("a copy 2.typ")));
        assert_eq!(st.storage.read_text("p", "a copy 2.typ").unwrap().as_deref(), Some("hello"));
        let (s3, b3) = post_json(&st, "/api/projects/p/duplicate", json!({ "from": "a.typ", "to": "a copy.typ" })).await;
        assert_eq!((s3, b3["code"].as_str()), (409, Some("exists")));
        st.storage.create_dir("p", "d").unwrap();
        let (s4, _) = post_json(&st, "/api/projects/p/duplicate", json!({ "from": "d" })).await;
        assert_eq!(s4, 400);
    }

    #[tokio::test]
    async fn folder_move_rewrites_only_its_rows() {
        let dir = tempfile::tempdir().unwrap();
        let st = test_state(dir.path());
        setup(&st).await;
        st.storage.write_file("p", "d/x.typ", b"x").unwrap();
        st.storage.write_file("p", "d2/y.typ", b"y").unwrap();
        rows(&st, &["d", "d/x.typ", "d2/y.typ"]).await;
        let (s, b) = post_json(&st, "/api/projects/p/move", json!({ "from": "d", "to": "e/" })).await;
        assert_eq!(s, 200, "{b}");
        assert_eq!(b["mainFile"], "main.typ");
        assert_eq!(paths(&st).await, vec!["d2/y.typ", "e", "e/x.typ"]);
        assert_eq!(st.storage.read_text("p", "e/x.typ").unwrap().as_deref(), Some("x"));
        assert!(st.storage.read_text("p", "d/x.typ").unwrap().is_none());
    }

    #[tokio::test]
    async fn main_file_follows_a_move() {
        let dir = tempfile::tempdir().unwrap();
        let st = test_state(dir.path());
        setup(&st).await;
        st.storage.write_file("p", "main.typ", b"m").unwrap();
        let (_, b) = post_json(&st, "/api/projects/p/move", json!({ "from": "main.typ", "to": "src/main2.typ" })).await;
        assert_eq!(b["mainFile"], "src/main2.typ");
        let (_, b) = post_json(&st, "/api/projects/p/move", json!({ "from": "src", "to": "lib" })).await;
        assert_eq!(b["mainFile"], "lib/main2.typ");
        assert_eq!(moved_main("other.typ", "src", "lib"), "other.typ");
        assert_eq!(moved_main("src2/a.typ", "src", "lib"), "src2/a.typ");
    }

    #[tokio::test]
    async fn move_refusals() {
        let dir = tempfile::tempdir().unwrap();
        let st = test_state(dir.path());
        setup(&st).await;
        st.storage.write_file("p", "d/x.typ", b"x").unwrap();
        st.storage.write_file("p", "o.typ", b"o").unwrap();
        let mv = |f: &'static str, t: &'static str| json!({ "from": f, "to": t });
        let (s, b) = post_json(&st, "/api/projects/p/move", mv("d", "d/sub")).await;
        assert_eq!((s, b["error"].as_str()), (400, Some("Cannot move a folder into itself")));
        let (s, b) = post_json(&st, "/api/projects/p/move", mv("d", "d")).await;
        assert_eq!((s, b["error"].as_str()), (400, Some("Source and destination are the same")));
        let (s, _) = post_json(&st, "/api/projects/p/move", mv("nope", "z")).await;
        assert_eq!(s, 404);
        let (s, b) = post_json(&st, "/api/projects/p/move", mv("d", "o.typ")).await;
        assert_eq!((s, b["code"].as_str()), (409, Some("exists")));
        assert!(st.storage.read_text("p", "d/x.typ").unwrap().is_some());
        let (s, _) = post_json(&st, "/api/projects/p/move", json!({ "from": 1, "to": "z" })).await;
        assert_eq!(s, 400);
    }

    /// D-511: every text of the folder can be put back; the folder beside it is not touched.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_deleted_folder_leaves_its_texts_in_the_history() {
        let _g = crate::history::test_lock();
        let dir = tempfile::tempdir().unwrap();
        let st = test_state(dir.path());
        setup(&st).await;
        for (path, bytes) in [("ch/one.typ", &b"one\n"[..]), ("ch/a/two.tex", b"two\n"), ("ch/logo.png", b"\x89PNG\xff"), ("ch2/x.typ", b"x\n")] {
            st.storage.write_file("p", path, bytes).unwrap();
        }
        assert_eq!(send(&st, "DELETE", "/api/projects/p/files/ch", Vec::new()).await.0, 200);
        assert_eq!(st.storage.list_files("p").unwrap().len(), 2);
        let (_, groups) = send(&st, "GET", "/api/projects/p/history", Vec::new()).await;
        assert_eq!((groups.as_array().unwrap().len(), &groups[0]["summary"]), (1, &json!("Deleted the folder ch")));
        let paths: Vec<&str> = groups[0]["changedFiles"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap()).collect();
        assert_eq!(paths, ["ch/a/two.tex", "ch/logo.png", "ch/one.typ"]);

        let uri = format!("/api/projects/p/history/group/{}", groups[0]["groupId"].as_str().unwrap());
        let (_, group) = send(&st, "GET", &uri, Vec::new()).await;
        for (i, path, text) in [(0, "ch/a/two.tex", "two\n"), (2, "ch/one.typ", "one\n")] {
            let body = json!({ "path": path, "text": group["entries"][i]["before"] });
            assert_eq!(post_json(&st, "/api/projects/p/history/revert", body).await.0, 200);
            assert_eq!(st.storage.read_text("p", path).unwrap().as_deref(), Some(text));
        }
    }

    #[tokio::test]
    async fn upload_never_replaces_without_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let st = test_state(dir.path());
        setup(&st).await;
        let (s, b) = send(&st, "PUT", "/api/projects/p/upload/img/a.bin", vec![0, 159, 146, 150]).await;
        assert_eq!((s, b["size"].as_i64()), (201, Some(4)));
        let (s, b) = send(&st, "PUT", "/api/projects/p/upload/img/a.bin", vec![1]).await;
        assert_eq!((s, b["code"].as_str()), (409, Some("exists")));
        assert_eq!(st.storage.read_bytes("p", "img/a.bin").unwrap().unwrap(), vec![0, 159, 146, 150]);
        let (s, _) = send(&st, "PUT", "/api/projects/p/upload/img/a.bin?overwrite=1", vec![1]).await;
        assert_eq!(s, 200);
        assert_eq!(st.storage.read_bytes("p", "img/a.bin").unwrap().unwrap(), vec![1]);
        let (s, _) = send(&st, "PUT", "/api/projects/p/upload/img?overwrite=1", vec![1]).await;
        assert_eq!(s, 409);
        let (s, _) = send(&st, "PUT", "/api/projects/p/upload/img/a.bin/deeper", vec![1]).await;
        assert_eq!(s, 409);
    }
}
