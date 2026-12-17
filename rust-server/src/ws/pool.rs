//! The apply process pool (plan §2.5). Implemented by WS-04.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct PoolConfig {
    pub exe: PathBuf,
    pub small_slots: usize,
    pub apply_deadline: Duration,
    pub job_deadline: Duration,
    pub load_deadline: Duration,
    pub large_structs: u64,
    pub quarantine_for: Duration,
    pub idle_drop: Duration,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ApplyOutcome {
    Applied { pending: bool, structs: u64, apply_ms: f64, job_ms: f64 },
    Error { job_ms: f64 },
    /// The process holds no mirror of this document: reload it.
    Missing,
    Killed { job_ms: f64 },
    Busy { job_ms: f64 },
}

#[derive(Debug, Clone, PartialEq)]
pub enum LoadOutcome {
    Loaded { structs: u64, ms: f64 },
    Failed(String),
    Killed { ms: f64 },
}

/// Worker processes, spawned lazily on first use.
#[derive(Debug, Clone)]
pub struct ApplyPool {
    #[allow(dead_code)] // read once WS-04 implements the pool
    config: Arc<PoolConfig>,
}

impl ApplyPool {
    pub fn new(config: PoolConfig) -> ApplyPool {
        ApplyPool { config: Arc::new(config) }
    }

    pub async fn load(&self, _doc: u64, _structs_hint: u64, _update: Arc<[u8]>) -> LoadOutcome {
        LoadOutcome::Failed("apply pool not implemented".to_owned())
    }

    pub async fn apply(&self, _doc: u64, _update: Arc<[u8]>) -> ApplyOutcome {
        ApplyOutcome::Missing
    }

    pub async fn drop_doc(&self, _doc: u64) {}

    pub async fn shutdown(&self) {}
}
