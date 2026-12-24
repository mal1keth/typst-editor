//! Request-level security helpers.

pub mod body_limit;
pub mod content_disposition;
pub mod paths;
pub mod rate_limit;
pub mod same_origin;
pub mod write_budget;

/// `bytes` in lower-case hex.
pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
