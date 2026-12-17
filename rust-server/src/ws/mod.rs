//! `/ws/yjs` protocol v2 (rust-server/docs/ws-port-plan.md). The interface contract is §5.1;
//! the registry and actors are implemented by WS-08.

pub mod budget;
pub mod ceilings;
pub mod cost;
// SWARM-PATCH(WS-08b): declare the document actor (doc.rs, frames.rs); WS-08a owns this file.
pub mod doc;
pub mod ipc;
pub mod limits;
pub mod mirror;
pub mod persist;
pub mod pool;
pub mod protocol;
pub mod scan;
pub mod sessions;
pub mod types;
pub mod validate;
pub mod worker;

use std::sync::Arc;

use axum::Router;
use tokio::sync::OwnedMutexGuard;

use crate::config::Config;
use crate::db::Db;
use crate::locks::ProjectLocks;
use crate::state::{AppState, Shutdown};
use crate::storage::Storage;
use crate::thumbnails::Thumbnails;

/// Everything Collab needs from the process.
pub struct CollabDeps {
    pub config: Arc<Config>,
    pub db: Db,
    pub storage: Storage,
    pub thumbnails: Thumbnails,
    pub locks: ProjectLocks,
    pub shutdown: Shutdown,
    pub pool: Option<pool::ApplyPool>,
}

/// The live documents of this process.
#[derive(Clone)]
pub struct Collab {
    #[allow(dead_code)] // read once WS-08 implements the registry
    deps: Arc<CollabDeps>,
}

impl Collab {
    pub fn new(deps: CollabDeps) -> Collab {
        Collab { deps: Arc::new(deps) }
    }

    /// Save every dirty document (shutdown, D-025).
    pub async fn flush_all(&self) {}

    /// Save the project's dirty documents; the caller holds no project guard (L6, §2.6).
    pub async fn flush_project(&self, _project_id: &str) {}

    /// Save the dirty documents of `path` (a file, or everything under `path + "/"`; the whole
    /// project when `None`) under the caller's project guard (§2.6).
    pub async fn flush_locked(&self, _guard: &OwnedMutexGuard<()>, _project_id: &str, _path: Option<&str>) {}

    /// The document's text if it is open and dirty, else `None` (read the disk) (§2.6).
    pub async fn live_text(&self, _project_id: &str, _file_path: &str) -> Option<String> {
        None
    }

    /// Drop the documents of `path` (file or directory; the whole project when `None`) without
    /// saving; their sockets get 1008 "This file was deleted" (§2.6).
    pub async fn discard(&self, _project_id: &str, _path: Option<&str>) {}
}

/// `/ws/yjs/...`; empty until WS-08, so `/ws/*` stays a 404 (D-009).
pub fn router() -> Router<AppState> {
    Router::new()
}
