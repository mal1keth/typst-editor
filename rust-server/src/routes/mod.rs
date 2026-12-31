//! Route groups, one module per Node route file. Each `router()` declares full paths.

pub mod auth;
pub mod comments;
pub mod file_ops;
pub mod github;
pub mod github_import;
pub mod github_sync_routes;
pub mod guest;
pub mod health;
pub mod history;
pub mod import_latex;
pub mod oauth;
pub mod pdf_link;
pub mod project_read;
pub mod project_zip;
pub mod projects;
pub mod share;
pub mod templates;

use axum::Router;

use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .merge(health::router())
        .merge(auth::router())
        .merge(oauth::router())
        .merge(guest::router())
        .merge(projects::router())
        .merge(file_ops::router())
        .merge(project_zip::router())
        .merge(import_latex::router())
        .merge(history::router())
        .merge(comments::router())
        .merge(share::router())
        .merge(pdf_link::router())
        .merge(github::router())
        .merge(templates::router())
        .merge(crate::ws::router())
}
