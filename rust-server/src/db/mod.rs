//! SQLite access: one connection behind a mutex, like Node's single better-sqlite3 handle (D-017).

pub mod models;
pub mod schema;
pub mod users;

use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use rusqlite::{Connection, OptionalExtension, Params, Row};

use crate::error::AppError;

#[derive(Clone)]
pub struct Db(Arc<Mutex<Connection>>);

impl Db {
    pub fn from_connection(conn: Connection) -> Db {
        Db(Arc::new(Mutex::new(conn)))
    }

    fn lock(&self) -> MutexGuard<'_, Connection> {
        // A panic in another closure must not take the database down with it.
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Run `f` on a blocking thread with the connection.
    pub async fn call<R: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Connection) -> Result<R, AppError> + Send + 'static,
    ) -> Result<R, AppError> {
        let db = self.clone();
        tokio::task::spawn_blocking(move || db.call_blocking(f))
            .await
            .map_err(AppError::internal)?
    }

    /// Run `f` on the current thread (for code already on a blocking thread).
    pub fn call_blocking<R>(
        &self,
        f: impl FnOnce(&mut Connection) -> Result<R, AppError>,
    ) -> Result<R, AppError> {
        let mut guard = self.lock();
        f(&mut guard)
    }

    /// Run one write statement; returns how many rows it changed.
    pub async fn execute(&self, sql: &'static str, params: impl Params + Send + 'static) -> Result<usize, AppError> {
        self.call(move |c| Ok(c.execute(sql, params)?)).await
    }

    /// The first row of a query, or `None` when there is none.
    pub async fn query_opt<T: Send + 'static>(
        &self,
        sql: &'static str,
        params: impl Params + Send + 'static,
        read: impl FnOnce(&Row<'_>) -> rusqlite::Result<T> + Send + 'static,
    ) -> Result<Option<T>, AppError> {
        self.call(move |c| Ok(c.prepare_cached(sql)?.query_row(params, read).optional()?)).await
    }
}

/// Create `data_dir` and `data_dir/projects`, open `data_dir/db.sqlite`, set the PRAGMAs and
/// bring the schema to the current shape.
pub fn open(data_dir: &Path) -> Result<Db, AppError> {
    std::fs::create_dir_all(data_dir.join("projects"))?;
    let conn = Connection::open(data_dir.join("db.sqlite"))?;
    conn.busy_timeout(Duration::from_millis(5000))?;
    conn.query_row("PRAGMA journal_mode = WAL", [], |row| row.get::<_, String>(0))?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    schema::migrate(&conn)?;
    Ok(Db::from_connection(conn))
}
