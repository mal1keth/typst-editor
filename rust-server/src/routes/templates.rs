//! Public template routes, `/api/templates` (routes/templates.ts).

use std::net::SocketAddr;

use axum::extract::{ConnectInfo, OriginalUri, Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};

use crate::auth::session::find_session_user;
use crate::db::models::ProjectRow;
use crate::error::AppError;
use crate::guests::{create_guest_user, guest_at_project_limit, guest_limit_error, issue_guest_session};
use crate::http::cookies::with_cookies;
use crate::routes::project_read::{all_files_body, file_response, project_with_files};
use crate::security::rate_limit::guest_create_limit;
use crate::security::same_origin::check_same_origin;
use crate::state::AppState;
use crate::templates::{
    copy_template_for, find_template, is_valid_template_slug, list_templates, to_template_summary, CopyError,
};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/templates", get(list))
        .route("/api/templates/{slug}/project", get(project))
        .route("/api/templates/{slug}/files-all", get(files_all))
        .route("/api/templates/{slug}/files/", get(file))
        .route("/api/templates/{slug}/files/{*path}", get(file))
        .route("/api/templates/{slug}/thumbnail.png", get(thumbnail))
        .route("/api/templates/{slug}/copy", post(copy))
}

fn gone() -> AppError {
    AppError::json(StatusCode::NOT_FOUND, "This template is no longer available")
}

/// The visible template named by the slug, or GONE.
async fn template_for(state: &AppState, slug: &str) -> Result<ProjectRow, AppError> {
    if !is_valid_template_slug(slug) {
        return Err(gone());
    }
    find_template(&state.db, slug).await?.ok_or_else(gone)
}

async fn list(State(state): State<AppState>) -> Result<Json<Value>, AppError> {
    let templates = list_templates(&state.db).await?;
    Ok(Json(json!({ "templates": templates })))
}

async fn project(State(state): State<AppState>, Path(slug): Path<String>) -> Result<Json<Value>, AppError> {
    let template = template_for(&state, &slug).await?;
    let summary = to_template_summary(&template);
    let st = state.clone();
    let mut v = tokio::task::spawn_blocking(move || project_with_files(&st, &template))
        .await
        .map_err(AppError::internal)??;
    if let Value::Object(m) = &mut v {
        m.insert("ownerId".into(), Value::Null);
        m.insert("githubRepoFullName".into(), Value::Null);
        m.insert("githubBranch".into(), Value::Null);
        m.insert("githubLastSyncSha".into(), Value::Null);
        m.insert("permission".into(), json!("read"));
        m.insert("template".into(), serde_json::to_value(summary).map_err(AppError::internal)?);
    }
    Ok(Json(v))
}

async fn files_all(State(state): State<AppState>, Path(slug): Path<String>) -> Result<Json<Value>, AppError> {
    let template = template_for(&state, &slug).await?;
    Ok(Json(all_files_body(&state, &template.id).await?))
}

async fn file(State(state): State<AppState>, uri: OriginalUri) -> Result<Response, AppError> {
    // No Path extractor: axum would reject an undecodable tail itself (D-027); split the raw path.
    let (slug, tail) = uri
        .0
        .path()
        .strip_prefix("/api/templates/")
        .and_then(|r| r.split_once('/'))
        .map(|(s, rest)| (s.to_owned(), rest.strip_prefix("files/").unwrap_or("").to_owned()))
        .unwrap_or_default();
    let template = template_for(&state, &slug).await?;
    file_response(&state, &template.id, &tail).await
}

async fn thumbnail(State(state): State<AppState>, Path(slug): Path<String>) -> Result<Response, AppError> {
    let template = template_for(&state, &slug).await?;
    let slug = template.template_slug.clone().unwrap_or_default();
    let not_found = || AppError::json(StatusCode::NOT_FOUND, "Thumbnail not found");
    let file = state.thumbnails.thumbnail_file(&slug).map_err(|_| not_found())?;
    let png = tokio::fs::read(&file).await.map_err(|_| not_found())?;
    let headers = [(header::CONTENT_TYPE, "image/png"), (header::CACHE_CONTROL, "public, max-age=300")];
    Ok((headers, png).into_response())
}

/// Copy a template into the caller's account; a caller without a usable session gets a new
/// guest account, whose cookie is set only once the copy exists.
async fn copy(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(slug): Path<String>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    check_same_origin(&headers, &state.config.cors_origin)?;
    let template = template_for(&state, &slug).await?;
    let slug = template.template_slug.clone().unwrap_or_default();

    if let Some(s) = find_session_user(&state, &headers).await? {
        // Cheap pre-check; the authoritative check is in the copy's INSERT transaction (D-043).
        if s.is_guest && guest_at_project_limit(&state.db, &s.user_id).await? {
            return Err(guest_limit_error());
        }
        let project = copy_template_for(&state, &slug, &s.user_id, s.is_guest).await.map_err(copy_error)?;
        return Ok(copied(&project));
    }

    guest_create_limit(&state, &headers, Some(peer))?;

    let guest_id = create_guest_user(&state.db).await?;
    let project = match copy_template_for(&state, &slug, &guest_id, false).await {
        Ok(project) => project,
        Err(e) => {
            // Nothing references the new guest yet (copy_template cleans up after itself).
            let _ = state.db.execute("DELETE FROM users WHERE id = ?1", [guest_id]).await;
            return Err(copy_error(e));
        }
    };
    Ok(with_cookies(copied(&project), [issue_guest_session(&state.config, &guest_id)]))
}

fn copied(project: &ProjectRow) -> Response {
    (StatusCode::CREATED, Json(json!({ "projectId": project.id }))).into_response()
}

fn copy_error(e: CopyError) -> AppError {
    match e {
        CopyError::NotFound => gone(),
        CopyError::Other(e) => e,
    }
}
