//! Implemented by R-14.

pub mod seed;

pub use seed::{seed_templates, SeedReport};

use crate::state::AppState;

pub async fn hand_over_templates_if_owner(_state: &AppState, _user_id: &str, _github_login: &str) {}
