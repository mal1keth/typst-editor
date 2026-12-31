use std::sync::Arc;

use axum::body::Body;
use axum::http::Request;
use http_body_util::BodyExt;
use tokio::sync::mpsc;
use tower::ServiceExt;

use super::*;
use crate::db::users::delete_user_rows;
use crate::ws::authorize::tests::{jwt, seed, state};
use crate::ws::types::Out;

const URI: &str = "/api/projects/proj1/comments";

/// The seed's project with a file: owner, writer, reader, stranger; links `wl` (write), `rl` (read).
async fn setup(dir: &std::path::Path) -> AppState {
    let st = state(dir);
    seed(&st).await;
    st.storage.write_file("proj1", "a/main.typ", b"some text").unwrap();
    st
}

async fn send(st: &AppState, user: &str, method: &str, uri: &str, body: Value) -> (u16, Value) {
    let mut req = Request::builder().method(method).uri(uri);
    if !user.is_empty() {
        req = req.header("authorization", format!("Bearer {}", jwt(st, user)));
    }
    let app = crate::routes::router().with_state(st.clone());
    let res = app.oneshot(req.body(Body::from(body.to_string())).unwrap()).await.unwrap();
    let status = res.status().as_u16();
    (status, serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes()).unwrap_or(Value::Null))
}

fn new_thread(body: &str) -> Value {
    json!({ "path": "a/main.typ", "anchor": { "lineage": "L", "start": [1, 5], "end": [1, 8] }, "words": ["some ", "text", ""], "body": body })
}

/// Starts a thread as `user` and returns its id.
async fn start(st: &AppState, user: &str) -> i64 {
    let (status, v) = send(st, user, "POST", URI, new_thread("first")).await;
    assert_eq!(status, 200, "{v}");
    v["threads"][0]["id"].as_i64().unwrap()
}

async fn reply(st: &AppState, user: &str, thread: i64) -> i64 {
    let (status, v) = send(st, user, "POST", URI, json!({ "thread": thread, "body": "reply" })).await;
    assert_eq!(status, 200, "{v}");
    v["threads"][0]["comments"].as_array().unwrap().last().unwrap()["id"].as_i64().unwrap()
}

async fn all(st: &AppState) -> Vec<Value> {
    send(st, "owner", "GET", URI, Value::Null).await.1["threads"].as_array().unwrap().clone()
}

async fn sql(st: &AppState, q: &'static str) {
    st.db.call(move |c| Ok(c.execute_batch(q)?)).await.unwrap();
}

#[tokio::test]
async fn only_those_who_may_edit_see_or_write_comments() {
    let dir = tempfile::tempdir().unwrap();
    let st = setup(dir.path()).await;
    let id = start(&st, "writer").await;
    for (user, link) in [("reader", ""), ("stranger", ""), ("", ""), ("", "rl"), ("reader", "rl"), ("", "ol"), ("", "off"), ("", "exp"), ("", "under")] {
        let q = if link.is_empty() { String::new() } else { format!("?shareToken={link}") };
        for (method, uri, body) in [
            ("GET", format!("{URI}{q}"), Value::Null),
            ("POST", format!("{URI}{q}"), new_thread("x")),
            ("POST", format!("{URI}{q}"), json!({ "thread": id, "body": "x" })),
            ("PATCH", format!("{URI}/{id}{q}"), json!({ "resolved": true, "seen": id })),
            ("DELETE", format!("{URI}/{id}{q}"), Value::Null),
        ] {
            let (status, v) = send(&st, user, method, &uri, body).await;
            assert_eq!((status, v), (403, json!({ "error": "Access denied" })), "{user} {link} {method}");
        }
    }
    // A write link without an account, and with one that has no other right.
    for user in ["", "stranger", "reader"] {
        assert_eq!(send(&st, user, "GET", &format!("{URI}?shareToken=wl"), Value::Null).await.0, 200);
    }
    // Removed from the project after the link was made: nothing any more, with the link too.
    sql(&st, "DELETE FROM collaborators WHERE user_id = 'writer'; \
              INSERT INTO collaborator_removals (project_id, user_id, removed_at) VALUES ('proj1', 'writer', '2999-01-01')").await;
    assert_eq!(send(&st, "writer", "GET", URI, Value::Null).await.0, 403);
    assert_eq!(send(&st, "writer", "GET", &format!("{URI}?shareToken=wl"), Value::Null).await.0, 403);
    assert_eq!(all(&st).await[0]["comments"][0]["author"], "Writer");
}

#[tokio::test]
async fn an_id_of_another_project_is_not_found() {
    let dir = tempfile::tempdir().unwrap();
    let st = setup(dir.path()).await;
    let id = start(&st, "owner").await;
    let other = "/api/projects/proj2/comments";
    assert_eq!(send(&st, "owner", "GET", &format!("{other}?thread={id}"), Value::Null).await.1["threads"], json!([]));
    assert_eq!(send(&st, "owner", "POST", other, json!({ "thread": id, "body": "x" })).await.0, 404);
    assert_eq!(send(&st, "owner", "PATCH", &format!("{other}/{id}"), json!({ "body": "x" })).await.0, 404);
    assert_eq!(send(&st, "owner", "DELETE", &format!("{other}/{id}"), Value::Null).await.0, 404);
    assert_eq!(all(&st).await[0]["comments"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn a_thread_is_answered_resolved_and_reopened() {
    let dir = tempfile::tempdir().unwrap();
    let st = setup(dir.path()).await;
    let id = start(&st, "writer").await;
    let uri = format!("{URI}/{id}");
    let answer = reply(&st, "owner", id).await;
    // Whoever has not seen the reply can't resolve the thread away.
    let (status, v) = send(&st, "writer", "PATCH", &uri, json!({ "resolved": true, "seen": id })).await;
    assert_eq!((status, &v["code"]), (409, &json!("new_reply")));
    let (status, v) = send(&st, "writer", "PATCH", &uri, json!({ "resolved": true, "seen": answer })).await;
    assert_eq!((status, &v["threads"][0]["resolved"]), (200, &json!(true)));
    reply(&st, "owner", id).await;
    let threads = all(&st).await;
    assert_eq!((threads.len(), &threads[0]["resolved"]), (1, &json!(false)), "a reply reopens");
    let authors: Vec<_> = threads[0]["comments"].as_array().unwrap().iter().map(|c| (c["author"].clone(), c["mine"].clone())).collect();
    assert_eq!(json!(authors), json!([["Writer", false], ["Owner", true], ["Owner", true]]));
    assert_eq!(threads[0]["anchor"], json!({ "lineage": "L", "start": [1, 5], "end": [1, 8] }));
    assert_eq!(threads[0]["words"], json!(["some ", "text", ""]));

    let anchor = json!({ "lineage": "M", "start": [2, 0], "end": [2, 3] });
    let place = json!({ "anchor": anchor, "words": ["some ", "new text", ""] });
    let (_, v) = send(&st, "owner", "PATCH", &uri, place.clone()).await;
    assert_eq!((&v["threads"][0]["anchor"], &v["threads"][0]["words"]), (&place["anchor"], &place["words"]));
    assert_eq!(send(&st, "owner", "PATCH", &uri, json!({ "anchor": anchor, "words": ["", "", ""] })).await.0, 400);
}

#[tokio::test]
async fn who_may_change_and_delete() {
    let dir = tempfile::tempdir().unwrap();
    let st = setup(dir.path()).await;
    let id = start(&st, "writer").await;
    let uri = |id: i64| format!("{URI}/{id}");
    assert_eq!(send(&st, "owner", "PATCH", &uri(id), json!({ "body": "x" })).await.0, 403);
    let (_, v) = send(&st, "writer", "PATCH", &uri(id), json!({ "body": " <b>better</b> " })).await;
    let first = &v["threads"][0]["comments"][0];
    assert_eq!((&first["body"], &first["edited"]), (&json!("<b>better</b>"), &json!(true)));

    let link = format!("{URI}?shareToken=wl");
    let (_, v) = send(&st, "", "POST", &link, json!({ "thread": id, "body": "visitor" })).await;
    let visitor = &v["threads"][0]["comments"][1];
    assert_eq!((&visitor["author"], &visitor["mine"]), (&json!("Someone with the share link"), &json!(false)));
    let visitor = visitor["id"].as_i64().unwrap();
    // Visitors can't be told apart, so none may touch another's.
    let as_visitor = format!("{}?shareToken=wl", uri(visitor));
    assert_eq!(send(&st, "", "PATCH", &as_visitor, json!({ "body": "x" })).await.0, 403);
    assert_eq!(send(&st, "", "DELETE", &as_visitor, Value::Null).await.0, 403);
    // The thread has somebody else's reply.
    assert_eq!(send(&st, "writer", "DELETE", &uri(id), Value::Null).await.0, 403);
    assert_eq!(send(&st, "owner", "DELETE", &uri(visitor), Value::Null).await.0, 200);
    reply(&st, "writer", id).await;
    let (status, v) = send(&st, "writer", "DELETE", &uri(id), Value::Null).await;
    assert_eq!((status, &v["threads"]), (200, &json!([])));
    assert!(all(&st).await.is_empty(), "its replies went with it");
    assert_eq!(send(&st, "writer", "POST", URI, json!({ "thread": id, "body": "late" })).await.0, 404);
    assert!(start(&st, "writer").await > id, "an id is not used again");
}

#[tokio::test]
async fn what_the_browser_sends_is_checked() {
    let dir = tempfile::tempdir().unwrap();
    let st = setup(dir.path()).await;
    let with = |key: &str, v: Value| {
        let mut t = new_thread("x");
        t[key] = v;
        t
    };
    let anchor = |lineage: &str, start: Value| json!({ "lineage": lineage, "start": start, "end": [1, 2] });
    for (bad, want) in [
        (with("body", json!(" \n")), 400),
        (with("body", json!("é".repeat(2001))), 400),
        (with("body", json!(7)), 400),
        (with("path", json!("../main.typ")), 400),
        (with("path", json!("gone.typ")), 404),
        (with("path", json!("a")), 404),
        (with("anchor", anchor("", json!([1, 2]))), 400),
        (with("anchor", anchor(&"L".repeat(65), json!([1, 2]))), 400),
        (with("anchor", anchor("L", json!([1, 1u64 << 53]))), 400),
        (with("anchor", anchor("L", json!([-1, 2]))), 400),
        (with("anchor", anchor("L", json!([1]))), 400),
        (with("words", json!(["", "", ""])), 400),
        (with("words", json!(["", "w".repeat(2001), ""])), 400),
        (with("words", json!(["b".repeat(65), "w", ""])), 400),
        (json!({}), 400),
        (Value::Null, 400),
    ] {
        let (status, v) = send(&st, "owner", "POST", URI, bad.clone()).await;
        assert_eq!(status, want, "{bad} {v}");
    }
    assert!(all(&st).await.is_empty());
    let id = start(&st, "owner").await;
    let answer = reply(&st, "owner", id).await;
    assert_eq!(send(&st, "owner", "PATCH", &format!("{URI}/{answer}"), json!({ "resolved": true, "seen": answer })).await.0, 400);
    assert_eq!(send(&st, "owner", "POST", URI, json!({ "thread": answer, "body": "x" })).await.0, 404);
    assert_eq!(send(&st, "owner", "POST", URI, with("body", json!("é".repeat(2000)))).await.0, 200);
}

#[tokio::test]
async fn a_new_thread_waits_for_a_move_of_its_file() {
    let dir = tempfile::tempdir().unwrap();
    let st = setup(dir.path()).await;
    let moving = st.lock_project("proj1").await.unwrap();
    let sent = tokio::spawn({
        let st = st.clone();
        async move { send(&st, "writer", "POST", URI, new_thread("x")).await.0 }
    });
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    std::fs::rename(dir.path().join("projects/proj1/a"), dir.path().join("projects/proj1/b")).unwrap();
    drop(moving);
    assert_eq!(sent.await.unwrap(), 404);
    assert!(all(&st).await.is_empty());
}

#[tokio::test]
async fn numbers_are_limited_and_count_as_storage() {
    let dir = tempfile::tempdir().unwrap();
    let st = setup(dir.path()).await;
    let before = crate::quota::walk_usage(&st.db, &st.storage, "owner").unwrap();
    sql(&st, "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500) \
              INSERT INTO comments (project_id, user_id, body, created_at, path, anchor, words) \
              SELECT 'proj1', NULL, 'éé', '', 'a/main.typ', '{}', '[]' FROM n").await;
    let used = crate::quota::walk_usage(&st.db, &st.storage, "owner").unwrap() - before;
    assert_eq!(used, 500 * (ROW_BYTES + 4 + 2));
    // Visitors have used up theirs; the others have not.
    let (status, v) = send(&st, "", "POST", &format!("{URI}?shareToken=wl"), new_thread("x")).await;
    assert_eq!((status, &v["code"]), (403, &json!("comment_limit")));
    let (status, _) = send(&st, "guest", "POST", &format!("{URI}?shareToken=wl"), new_thread("x")).await;
    assert_eq!(status, 403, "a guest account doesn't get around that");
    start(&st, "writer").await;
    sql(&st, "UPDATE comments SET user_id = 'owner' WHERE id <= 250; \
              INSERT INTO comments (project_id, user_id, body, created_at, path, anchor, words) \
              SELECT 'proj1', 'reader', body, '', path, anchor, words FROM comments WHERE id <= 499").await;
    assert_eq!(send(&st, "writer", "POST", URI, new_thread("x")).await.0, 403, "1,000 in all");
}

#[tokio::test]
async fn they_follow_the_file_the_project_and_the_account() {
    let dir = tempfile::tempdir().unwrap();
    let st = setup(dir.path()).await;
    let id = start(&st, "writer").await;
    let (status, _) = send(&st, "owner", "POST", "/api/projects/proj1/duplicate", json!({ "from": "a/main.typ" })).await;
    assert_eq!(status, 201);
    for (from, to) in [("a", "b"), ("b/main.typ", "new.typ")] {
        let (status, _) = send(&st, "owner", "POST", "/api/projects/proj1/move", json!({ "from": from, "to": to })).await;
        assert_eq!(status, 200);
    }
    let threads = all(&st).await;
    assert_eq!((threads.len(), &threads[0]["path"]), (1, &json!("new.typ")), "moved twice, not copied");

    st.db
        .call(|c| {
            let tx = c.transaction()?;
            delete_user_rows(&tx, "writer")?;
            Ok(tx.commit()?)
        })
        .await
        .unwrap();
    assert_eq!(all(&st).await[0]["comments"][0]["author"], "Someone with the share link");
    reply(&st, "owner", id).await;
    assert_eq!(send(&st, "owner", "DELETE", "/api/projects/proj1", Value::Null).await.0, 200);
    let left = st.db.call(|c| Ok(c.query_row("SELECT COUNT(*) FROM comments", [], |r| r.get::<_, i64>(0))?)).await.unwrap();
    assert_eq!(left, 0);
}

#[tokio::test]
async fn a_guest_who_signs_in_keeps_theirs() {
    let dir = tempfile::tempdir().unwrap();
    let st = setup(dir.path()).await;
    // The guest came with the write link.
    assert_eq!(send(&st, "guest", "POST", &format!("{URI}?shareToken=wl"), new_thread("x")).await.0, 200);
    assert_eq!(all(&st).await[0]["comments"][0]["author"], "Guest");
    crate::claim::claim_guest_projects(&st, "guest", "stranger").await.unwrap();
    assert_eq!(all(&st).await[0]["comments"][0]["author"], "Stranger");
}

#[tokio::test]
async fn sockets_that_may_edit_hear_of_a_change_and_view_links_do_not() {
    let dir = tempfile::tempdir().unwrap();
    let st = setup(dir.path()).await;
    let join = |id: u64, project: &str, writes: bool| {
        let (tx, rx) = mpsc::unbounded_channel();
        let now = std::time::Instant::now();
        st.collab.presence().join(project, id, None, writes, tx, Arc::default(), None, Default::default(), None, now);
        rx
    };
    let (mut editor, mut viewer, mut elsewhere) = (join(1, "proj1", true), join(2, "proj1", false), join(3, "proj2", true));
    let id = start(&st, "owner").await;
    send(&st, "owner", "POST", "/api/projects/proj1/move", json!({ "from": "a", "to": "b" })).await;
    let heard = |rx: &mut mpsc::UnboundedReceiver<Out>| {
        let mut texts = Vec::new();
        while let Ok(Out::Text(t)) = rx.try_recv() {
            if t.contains("comments") {
                texts.push(t.to_string());
            }
        }
        texts
    };
    assert_eq!(heard(&mut editor), [format!(r#"{{"type":"comments","thread":{id}}}"#), r#"{"type":"comments","thread":null}"#.into()]);
    assert!(heard(&mut viewer).is_empty() && heard(&mut elsewhere).is_empty());
}
