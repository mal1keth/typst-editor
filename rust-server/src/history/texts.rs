//! The texts a history group starts from and ends with (D-503): compressed, each stored once per project.

use std::io::Write;

use flate2::write::{ZlibDecoder, ZlibEncoder};
use flate2::Compression;
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};

use crate::error::AppError;

pub type Hash = [u8; 32];

pub fn hash(text: &str) -> Hash {
    Sha256::digest(text.as_bytes()).into()
}

pub fn compress(text: &str) -> Result<Vec<u8>, AppError> {
    let mut z = ZlibEncoder::new(Vec::new(), Compression::new(3));
    z.write_all(text.as_bytes())?;
    Ok(z.finish()?)
}

pub fn expand(data: &[u8]) -> Result<String, AppError> {
    let mut z = ZlibDecoder::new(Vec::new());
    z.write_all(data)?;
    String::from_utf8(z.finish()?).map_err(AppError::internal)
}

pub fn id_of(conn: &Connection, project_id: &str, hash: &Hash) -> rusqlite::Result<Option<i64>> {
    conn.prepare_cached("SELECT id FROM history_texts WHERE project_id = ?1 AND hash = ?2")?
        .query_row(params![project_id, hash], |r| r.get(0))
        .optional()
}

pub fn insert(conn: &Connection, project_id: &str, hash: &Hash, data: &[u8]) -> rusqlite::Result<i64> {
    conn.prepare_cached("INSERT INTO history_texts (project_id, hash, data) VALUES (?1, ?2, ?3)")?
        .insert(params![project_id, hash, data])
}

/// The stored bytes of a text; None for no text.
pub fn load(conn: &Connection, id: Option<i64>) -> rusqlite::Result<Option<Vec<u8>>> {
    let Some(id) = id else { return Ok(None) };
    conn.prepare_cached("SELECT data FROM history_texts WHERE id = ?1")?.query_row([id], |r| r.get(0)).optional()
}

/// Deletes the text unless an entry still uses it; returns the bytes freed.
pub fn release(conn: &Connection, id: Option<i64>) -> rusqlite::Result<u64> {
    let freed: Option<i64> = conn
        .prepare_cached(
            "DELETE FROM history_texts WHERE id = ?1 \
             AND NOT EXISTS (SELECT 1 FROM edit_history_files WHERE before_id = ?1) \
             AND NOT EXISTS (SELECT 1 FROM edit_history_files WHERE after_id = ?1) RETURNING length(data)",
        )?
        .query_row([id], |r| r.get(0))
        .optional()?;
    Ok(freed.unwrap_or(0) as u64)
}
