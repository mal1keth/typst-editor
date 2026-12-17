//! Protocol v2 frames and message builders (plan §1: C1, C2, S1-S5). Implemented by WS-03.

/// A parsed client frame (C1, C2, C9).
#[derive(Debug, Clone, PartialEq)]
pub enum ClientFrame {
    /// Malformed, not an object, or an unknown type.
    Ignore,
    Update { data: Vec<u8>, base: Option<Vec<u8>>, seq: Option<f64>, ref_: Option<String>, bad_bytes: bool },
    Awareness { json: String, len: usize },
}

/// One entry of a `presence` message (S5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PresenceUser {
    pub user_id: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub anonymous: bool,
}

// Close codes.
pub const CLOSE_GOING_AWAY: u16 = 1001;
pub const CLOSE_POLICY: u16 = 1008;
pub const CLOSE_TOO_BIG: u16 = 1009;
pub const CLOSE_INTERNAL: u16 = 1011;
pub const CLOSE_TRY_AGAIN: u16 = 1013;

// Close reasons of §1.
pub const OUT_OF_DATE: &str = "This page is out of date. Reload it to keep editing.";
pub const UNAUTHORIZED: &str = "Unauthorized";
pub const MESSAGE_TOO_BIG: &str = "Message too big";
pub const FILE_NOT_FOUND: &str = "File not found";
pub const NOT_A_FILE: &str = "Not a file";
pub const CANNOT_OPEN: &str = "File cannot be opened";
pub const SEND_BUFFER_FULL: &str = "Too much data waiting to be sent; reconnect";
pub const TOO_MANY_RESTORES: &str = "Too many restores; reconnect";
pub const MALFORMED: &str = "Update could not be read";
pub const INCOMPLETE: &str = "Update refers to changes the server does not have";
pub const DOC_TOO_LARGE: &str = "Document too large. Sign in to store larger documents.";
pub const SAVE_FAILED: &str = "Could not save the file";

// Close reasons only Rust sends (§1, §2.6, §3).
pub const SHUTTING_DOWN: &str = "Server shutting down";
pub const FILE_DELETED: &str = "This file was deleted";
pub const NON_TEXT: &str = "Update changes something other than the file's text";
pub const OTHER_TAB: &str = "Update contains another tab's changes";
pub const SLOW_DOWN: &str = "Too many costly changes; slow down";
pub const DOC_COMPACTED: &str = "Document compacted; reconnect";

// Close reasons of §3.5.
pub const DOC_RESET: &str = "Document reset; reconnect";
pub const TOO_COSTLY: &str = "Update too costly to apply; reconnect";
pub const SERVER_BUSY: &str = "Server busy; reconnect";

/// Parse one client frame (C1, C2, C9).
pub fn parse_client_frame(_text: &str) -> ClientFrame {
    ClientFrame::Ignore
}

/// The bytes as a JSON array of numbers, like `JSON.stringify(Array.from(bytes))`.
pub fn bytes_json(_bytes: &[u8]) -> String {
    String::new()
}

/// S1.
pub fn sync_msg(
    _data_json: &str,
    _lineage: &str,
    _disk_hash: Option<&str>,
    _saved_seq: Option<f64>,
    _missing: bool,
    _read_only: bool,
) -> String {
    String::new()
}

/// S2.
pub fn update_msg(_update: &[u8]) -> String {
    String::new()
}

/// S3.
pub fn saved_msg(_lineage: &str, _disk_hash: Option<&str>, _seq: Option<f64>) -> String {
    String::new()
}

/// S4.
pub fn restored_msg(_replaced: bool) -> String {
    String::new()
}

/// S5.
pub fn presence_msg(_users: &[PresenceUser]) -> String {
    String::new()
}

/// A number printed like JavaScript's `String(n)`.
pub fn js_number(_n: f64) -> String {
    String::new()
}
