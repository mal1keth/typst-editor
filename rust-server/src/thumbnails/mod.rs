//! Implemented by R-16.

pub mod render;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use crate::config::Config;
use crate::db::Db;
use crate::error::AppError;
use crate::state::Shutdown;

#[derive(Clone)]
pub struct Thumbnails {
    config: Arc<Config>,
    #[allow(dead_code)]
    db: Db,
    #[allow(dead_code)]
    shutdown: Shutdown,
}

impl Thumbnails {
    pub fn new(config: Arc<Config>, db: Db, shutdown: Shutdown) -> Thumbnails {
        Thumbnails { config, db, shutdown }
    }

    pub async fn start(&self) {}

    pub fn notify_project_changed(&self, _project_id: &str) {}

    pub fn register_template_project(&self, _project_id: &str, _slug: &str) {}

    pub fn unregister_template_project(&self, _project_id: &str) {}

    pub fn schedule(&self, _slug: &str, _delay: Duration) {}

    pub fn thumbnail_file(&self, slug: &str) -> Result<PathBuf, AppError> {
        Ok(self.config.data_dir.join("thumbnails").join(format!("{slug}.png")))
    }
}
