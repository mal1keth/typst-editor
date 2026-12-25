//! The public link to a project's PDF (D-501): one stored copy per project, compiled in the browser of
//! someone who manages its links. The link opens that file and nothing else.

use std::net::SocketAddr;

use axum::body::Body;
use axum::extract::{ConnectInfo, Path, State};
use axum::http::{header, HeaderMap, HeaderName, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use rusqlite::{OptionalExtension, Row};
use serde_json::{json, Value};
use tokio_util::io::ReaderStream;

use crate::error::AppError;
use crate::http::fallback_404;
use crate::http::json::RawBody;
use crate::quota;
use crate::routes::share::{new_token, require_admin};
use crate::security::content_disposition::content_disposition;
use crate::security::rate_limit::pdf_read_limit;
use crate::security::write_budget::refusal;
use crate::state::AppState;
use crate::storage::blocking;
use crate::time::now_iso;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/projects/{project_id}/pdf-link", get(show).post(store).put(store).delete(remove))
        .route("/pdf/{token}", get(open_pdf))
}

fn link_json(row: &Row) -> rusqlite::Result<Value> {
    Ok(json!({ "token": row.get::<_, String>(0)?, "updatedAt": row.get::<_, String>(1)? }))
}

/// The project's link, or null.
async fn show(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<String>) -> Result<Json<Value>, AppError> {
    require_admin(&state, &headers, &id).await?;
    let sql = "SELECT token, updated_at FROM pdf_links WHERE project_id = ?1";
    Ok(Json(state.db.query_opt(sql, [id], link_json).await?.unwrap_or(Value::Null)))
}

/// Stores the body as the project's PDF. POST makes the link if there is none; PUT only updates one. The
/// body limit of every `/api/` request (10 MiB) is the size limit.
async fn store(
    State(state): State<AppState>,
    method: Method,
    headers: HeaderMap,
    Path(id): Path<String>,
    RawBody(pdf): RawBody,
) -> Result<Json<Value>, AppError> {
    let s = require_admin(&state, &headers, &id).await?;
    if !pdf.starts_with(b"%PDF-") {
        return Err(AppError::json(StatusCode::BAD_REQUEST, "This is not a PDF"));
    }
    let guard = state.lock_project(&id).await?;
    // An update from a dialog left open must not make a removed link again.
    let linked = state.db.query_opt("SELECT 1 FROM pdf_links WHERE project_id = ?1", [id.clone()], |_| Ok(())).await?;
    if method == Method::PUT && linked.is_none() {
        return Err(AppError::json(StatusCode::NOT_FOUND, "This PDF link was removed"));
    }
    let (size, old) = (pdf.len() as u64, state.storage.pdf_size(&id)?);
    let added = quota::file_cost(size, old.is_none(), 0);
    quota::ensure(quota::check_project_write(&state.db, &state.storage, &id, added, old.unwrap_or(0)).await?)?;
    state.write_budget.take(&s.user_id, s.is_guest, size).map_err(refusal)?;
    let link = blocking(move || {
        // Held until the write is done, even when the client leaves.
        let _guard = guard;
        state.storage.write_pdf(&id, &pdf)?;
        state.db.call_blocking(|c| {
            Ok(c.query_row(
                "INSERT INTO pdf_links (project_id, token, updated_at) VALUES (?1, ?2, ?3) \
                 ON CONFLICT (project_id) DO UPDATE SET updated_at = excluded.updated_at RETURNING token, updated_at",
                [&id, &new_token(), &now_iso()],
                link_json,
            )?)
        })
    })
    .await?;
    Ok(Json(link))
}

async fn remove(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<String>) -> Result<Json<Value>, AppError> {
    require_admin(&state, &headers, &id).await?;
    let guard = state.lock_project(&id).await?;
    blocking(move || {
        let _guard = guard;
        state.db.call_blocking(|c| Ok(c.execute("DELETE FROM pdf_links WHERE project_id = ?1", [&id])?))?;
        state.storage.delete_pdf(&id)
    })
    .await?;
    Ok(Json(json!({ "ok": true })))
}

/// The file itself, for anyone with the link. Every token that opens nothing gets the same 404.
async fn open_pdf(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(token): Path<String>,
) -> Result<Response, AppError> {
    pdf_read_limit(&state, &headers, Some(peer))?;
    let storage = state.storage.clone();
    // Opened while the database is held, so a token removed meanwhile cannot open the next link's file.
    let found = state
        .db
        .call(move |c| {
            let sql = "SELECT p.id, p.name FROM pdf_links l JOIN projects p ON p.id = l.project_id WHERE l.token = ?1";
            let row: Option<(String, String)> =
                c.query_row(sql, [token], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
            let Some((id, name)) = row else { return Ok(None) };
            Ok(storage.open_pdf(&id)?.map(|(file, len)| (file, len, name)))
        })
        .await?;
    let Some((file, len, name)) = found else { return Ok(fallback_404().await) };
    let shown = content_disposition(&format!("{name}.pdf")).replacen("attachment", "inline", 1);
    let headers = [
        (header::CONTENT_TYPE, "application/pdf".to_owned()),
        (header::CONTENT_LENGTH, len.to_string()),
        (header::CONTENT_DISPOSITION, shown),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_owned()),
        // A copy kept by a browser or proxy would outlive removing the link.
        (header::CACHE_CONTROL, "no-store".to_owned()),
        // The address is the secret: links inside the PDF must not pass it on.
        (header::REFERRER_POLICY, "no-referrer".to_owned()),
        (HeaderName::from_static("x-robots-tag"), "noindex".to_owned()),
    ];
    Ok((headers, Body::from_stream(ReaderStream::new(tokio::fs::File::from_std(file)))).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::jwt::{sign_session, SESSION_TTL_SECS};
    use crate::config::Config;
    use axum::body::Bytes;
    use axum::http::Request;
    use http_body_util::BodyExt;
    use std::io::Read;
    use tower::ServiceExt;

    const LINK: &str = "/api/projects/p/pdf-link";

    /// `owner` owns project `p`, `admin` and `writer` collaborate on it.
    async fn setup(dir: &std::path::Path) -> AppState {
        let data = dir.to_string_lossy().into_owned();
        let config = Config::from_lookup(move |k| match k {
            "DATA_DIR" => Some(data.clone()),
            "ACCOUNT_QUOTA_MB" => Some("1".to_owned()),
            _ => None,
        });
        let st = AppState::new(config.unwrap()).unwrap();
        st.db
            .call(|c| {
                for u in ["owner", "admin", "writer", "stranger", "guest"] {
                    c.execute("INSERT INTO users (id, auth_provider_id, display_name) VALUES (?1, ?1, ?1)", [u])?;
                }
                Ok(c.execute_batch(
                    "INSERT INTO projects (id, name, owner_id) VALUES ('p', 'Résumé \"1\"', 'owner');
                     INSERT INTO collaborators (id, project_id, user_id, permission) VALUES
                       ('c1', 'p', 'admin', 'admin'), ('c2', 'p', 'writer', 'write');",
                )?)
            })
            .await
            .unwrap();
        st.storage.write_file("p", "main.typ", b"secret source").unwrap();
        st
    }

    async fn send(st: &AppState, method: &str, uri: &str, user: &str, body: &[u8]) -> (u16, HeaderMap, Bytes) {
        let mut req = Request::builder().method(method).uri(uri).body(Body::from(body.to_vec())).unwrap();
        if !user.is_empty() {
            let token = sign_session(&st.config.jwt_secret, user, None, SESSION_TTL_SECS);
            req.headers_mut().insert(header::AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
        }
        req.extensions_mut().insert(ConnectInfo(SocketAddr::from(([192, 0, 2, 1], 1))));
        let res = crate::build_app(st.clone()).oneshot(req).await.unwrap();
        let (parts, body) = res.into_parts();
        (parts.status.as_u16(), parts.headers, body.collect().await.unwrap().to_bytes())
    }

    /// Stores `pdf` as the owner; the link's address.
    async fn publish(st: &AppState, pdf: &[u8]) -> String {
        let (status, _, body) = send(st, "POST", LINK, "owner", pdf).await;
        assert_eq!(status, 200, "{body:?}");
        let link: Value = serde_json::from_slice(&body).unwrap();
        format!("/pdf/{}", link["token"].as_str().unwrap())
    }

    #[tokio::test]
    async fn the_link_opens_only_the_pdf_until_it_is_removed() {
        let dir = tempfile::tempdir().unwrap();
        let st = setup(dir.path()).await;
        assert_eq!(send(&st, "GET", LINK, "owner", b"").await.2, "null");
        let url = publish(&st, b"%PDF-1.7 one").await;

        let (status, headers, body) = send(&st, "GET", &url, "", b"").await;
        assert_eq!((status, &body[..]), (200, &b"%PDF-1.7 one"[..]));
        let mut names: Vec<_> = headers.iter().map(|(k, v)| format!("{k}: {}", v.to_str().unwrap())).collect();
        names.sort();
        assert_eq!(
            names,
            [
                "access-control-allow-credentials: true",
                "cache-control: no-store",
                "content-disposition: inline; filename=\"R_sum_ 1.pdf\"; filename*=UTF-8''R%C3%A9sum%C3%A9%20%221%22.pdf",
                "content-length: 12",
                "content-type: application/pdf",
                "referrer-policy: no-referrer",
                "vary: Origin",
                "x-content-type-options: nosniff",
                "x-robots-tag: noindex",
            ]
        );

        // An update, by any admin, keeps the address.
        assert_eq!(send(&st, "PUT", LINK, "admin", b"%PDF-1.7 two").await.0, 200);
        assert_eq!(send(&st, "GET", &url, "", b"").await.2, "%PDF-1.7 two");
        let shown: Value = serde_json::from_slice(&send(&st, "GET", LINK, "admin", b"").await.2).unwrap();
        assert_eq!(format!("/pdf/{}", shown["token"].as_str().unwrap()), url);

        assert_eq!(send(&st, "DELETE", LINK, "owner", b"").await.0, 200);
        assert_eq!(st.storage.pdf_size("p").unwrap(), None);
        let removed = send(&st, "GET", &url, "", b"").await;
        assert_eq!((removed.0, &removed.2[..]), (404, &b"404 Not Found"[..]));
        assert_eq!(removed, send(&st, "GET", "/pdf/never-existed", "", b"").await);

        // An update does not bring it back.
        assert_eq!(send(&st, "PUT", LINK, "admin", b"%PDF-1.7 late").await.0, 404);
        assert_eq!(st.storage.pdf_size("p").unwrap(), None);

        // Made again: a new address, and the old one stays dead.
        let again = publish(&st, b"%PDF-1.7 three").await;
        assert_ne!(again, url);
        assert_eq!(send(&st, "GET", &url, "", b"").await.0, 404);
    }

    #[tokio::test]
    async fn only_people_who_manage_share_links_may_touch_it() {
        let dir = tempfile::tempdir().unwrap();
        let st = setup(dir.path()).await;
        st.db.execute("UPDATE users SET auth_provider = 'guest' WHERE id = 'guest'", []).await.unwrap();
        st.db
            .execute("INSERT INTO projects (id, name, owner_id) VALUES ('g', 'G', 'guest')", [])
            .await
            .unwrap();
        for method in ["GET", "POST", "PUT", "DELETE"] {
            for (user, uri, want) in [
                ("", LINK, 401),
                ("writer", LINK, 403),
                ("stranger", LINK, 403),
                ("guest", "/api/projects/g/pdf-link", 403),
            ] {
                assert_eq!(send(&st, method, uri, user, b"%PDF-1.7").await.0, want, "{method} {uri} {user}");
            }
        }
        assert_eq!(st.storage.pdf_size("p").unwrap(), None);
    }

    #[tokio::test]
    async fn refuses_what_is_not_a_pdf_or_too_large() {
        let dir = tempfile::tempdir().unwrap();
        let st = setup(dir.path()).await;
        let mut large = b"%PDF-1.7".to_vec();
        large.resize(crate::security::body_limit::MAX_REQUEST_BODY_BYTES + 1, 0);
        for (body, want) in [(&b""[..], 400), (b"<html>%PDF-1.7", 400), (&large, 413)] {
            assert_eq!(send(&st, "POST", LINK, "owner", body).await.0, want);
        }
        assert_eq!(st.storage.pdf_size("p").unwrap(), None);
        assert_eq!(send(&st, "GET", LINK, "owner", b"").await.2, "null");
    }

    #[tokio::test]
    async fn counts_against_the_quota_and_the_write_budget_but_is_no_project_file() {
        let dir = tempfile::tempdir().unwrap();
        let st = setup(dir.path()).await;
        let usage = || quota::walk_usage(&st.db, &st.storage, "owner").unwrap();
        let before = usage();
        let mut pdf = b"%PDF-1.7".to_vec();
        pdf.resize(600 * 1024, 0);
        let url = publish(&st, &pdf).await;
        assert_eq!(usage(), before + pdf.len() as u64);
        let files: Vec<_> = st.storage.list_files("p").unwrap().into_iter().map(|f| f.path).collect();
        assert_eq!(files, ["main.typ"]);
        let history = st.db.query_opt("SELECT 1 FROM edit_history", [], |_| Ok(())).await.unwrap();
        assert!(history.is_none());

        // Over the 1 MB quota of this test: the old copy stays.
        pdf.resize(1100 * 1024, 0);
        let (status, _, body) = send(&st, "PUT", LINK, "owner", &pdf).await;
        assert_eq!(status, 413);
        assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["code"], quota::QUOTA_CODE);
        assert_eq!(send(&st, "GET", &url, "", b"").await.2.len(), 600 * 1024);

        pdf.truncate(600 * 1024);
        while st.write_budget.take("owner", false, 1).is_ok() {}
        let (status, _, body) = send(&st, "PUT", LINK, "owner", &pdf).await;
        assert_eq!(status, 429);
        assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["code"], "write_budget");
    }

    #[test]
    fn a_reader_keeps_the_whole_old_file_during_an_update() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::storage::Storage::new(dir.path());
        storage.write_pdf("p", b"%PDF-old").unwrap();
        let (mut file, len) = storage.open_pdf("p").unwrap().unwrap();
        storage.write_pdf("p", b"%PDF-newer").unwrap();
        let mut read = Vec::new();
        file.read_to_end(&mut read).unwrap();
        assert_eq!((len, &read[..]), (8, &b"%PDF-old"[..]));
        assert_eq!(storage.pdf_size("p").unwrap(), Some(10));
    }

    #[tokio::test]
    async fn an_upload_waiting_for_the_lock_does_not_bring_a_deleted_projects_pdf_back() {
        let dir = tempfile::tempdir().unwrap();
        let st = setup(dir.path()).await;
        let url = publish(&st, b"%PDF-1.7").await;
        let guard = st.project_locks.lock("p").await;
        let waiting = st.clone();
        let upload = tokio::spawn(async move { send(&waiting, "PUT", LINK, "owner", b"%PDF-late").await.0 });
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert!(!upload.is_finished());
        st.db.execute("DELETE FROM projects", []).await.unwrap();
        st.storage.delete_pdf("p").unwrap();
        drop(guard);
        assert_eq!(upload.await.unwrap(), 404);
        assert_eq!(st.storage.pdf_size("p").unwrap(), None);
        assert_eq!(send(&st, "GET", &url, "", b"").await.0, 404);
    }

    #[tokio::test]
    async fn deleting_the_project_or_its_owners_account_removes_link_and_file() {
        for account in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let st = setup(dir.path()).await;
            let url = publish(&st, b"%PDF-1.7").await;
            if account {
                let ids = st
                    .db
                    .call(|c| {
                        let tx = c.transaction()?;
                        let ids = crate::db::users::delete_user_rows(&tx, "owner")?;
                        tx.commit()?;
                        Ok(ids)
                    })
                    .await
                    .unwrap();
                crate::cleanup::remove_and_discard(&st, &ids).await;
            } else {
                assert_eq!(send(&st, "DELETE", "/api/projects/p", "owner", b"").await.0, 200);
            }
            assert_eq!(send(&st, "GET", &url, "", b"").await.0, 404);
            assert_eq!(st.storage.pdf_size("p").unwrap(), None);
            assert!(st.db.query_opt("SELECT 1 FROM pdf_links", [], |_| Ok(())).await.unwrap().is_none());
        }
    }

    #[tokio::test]
    async fn anonymous_reads_are_limited_per_address() {
        let dir = tempfile::tempdir().unwrap();
        let st = setup(dir.path()).await;
        for _ in 0..300 {
            assert_eq!(send(&st, "GET", "/pdf/x", "", b"").await.0, 404);
        }
        let (status, headers, _) = send(&st, "GET", "/pdf/x", "", b"").await;
        assert_eq!(status, 429);
        assert!(headers.contains_key(header::RETRY_AFTER));
    }
}
