//! Implemented by R-04.

use std::path::{Path, PathBuf};

/// Project files on disk under `<DATA_DIR>/projects/<id>/`.
#[derive(Clone)]
pub struct Storage {
    #[allow(dead_code)]
    data_dir: PathBuf,
}

impl Storage {
    pub fn new(data_dir: &Path) -> Storage {
        Storage { data_dir: data_dir.to_path_buf() }
    }
}
