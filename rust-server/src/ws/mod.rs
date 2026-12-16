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
}

impl Default for Collab {
    fn default() -> Self {
        Collab::new()
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
}
