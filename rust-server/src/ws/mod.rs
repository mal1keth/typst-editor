//! Implemented by R-19.

use axum::Router;

use crate::state::AppState;

#[derive(Clone)]
pub struct Collab {}

impl Collab {
    pub fn new() -> Collab {
        Collab {}
    }

    pub async fn flush_all(&self) {}

    // SWARM-PATCH(R-13): D-039 push flushes open docs first; no-op until R-19 implements it.
    pub async fn flush_project(&self, _project_id: &str) {}
}

impl Default for Collab {
    fn default() -> Self {
        Collab::new()
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
}
