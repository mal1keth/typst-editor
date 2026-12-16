//! Implemented by R-14.

use crate::error::AppError;
use crate::state::AppState;

#[derive(Debug, Clone, Default)]
pub struct SeedReport {
    pub created: Vec<String>,
    pub skipped: Vec<String>,
    pub invalid: Vec<String>,
}

pub async fn seed_templates(_state: &AppState) -> Result<SeedReport, AppError> {
    Ok(SeedReport::default())
}
