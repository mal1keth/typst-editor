//! A per-user byte budget for file writes (D-322): token buckets of bytes keyed by user id.
//! Upload and duplicate charge it, so looping write-and-delete cannot churn the disk forever.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::http::{header, HeaderValue, StatusCode};

use crate::error::AppError;
use crate::guests::GUEST_MAX_PROJECT_BYTES;
use crate::security::rate_limit::RATE_LIMIT_MAX_KEYS;

const MIB: u64 = 1024 * 1024;
/// A signed-in user's bucket capacity in bytes.
pub const WRITE_BUDGET_BYTES: u64 = 256 * MIB;
/// A signed-in user's refill, bytes per hour.
pub const WRITE_REFILL_BYTES_PER_HOUR: u64 = 256 * MIB;
/// A guest's bucket capacity in bytes.
pub const GUEST_WRITE_BUDGET_BYTES: u64 = GUEST_MAX_PROJECT_BYTES;
/// A guest's refill, bytes per hour.
pub const GUEST_WRITE_REFILL_BYTES_PER_HOUR: u64 = GUEST_MAX_PROJECT_BYTES;
/// The least a write is charged, so many tiny writes are bounded too.
pub const WRITE_MIN_CHARGE: u64 = 64 * 1024;

const HOUR_MS: u128 = 3_600_000;
const MAX_KEY_PART: usize = 128;

struct Bucket {
    tokens: u64,
    /// Time (ms) up to which refill has been applied.
    at: u64,
    /// Remainder of the refill in byte-milliseconds (below one hour of ms), so slow refills are exact.
    frac: u128,
    guest: bool,
}

pub struct WriteBudget {
    buckets: Mutex<HashMap<String, Bucket>>,
    now: Box<dyn Fn() -> u64 + Send + Sync>,
}

impl Default for WriteBudget {
    fn default() -> Self {
        Self::new()
    }
}

fn bounded_key_part(part: &str) -> String {
    if part.len() <= MAX_KEY_PART {
        return part.to_string();
    }
    use sha1::{Digest, Sha1};
    let mut out = String::from("#");
    for b in Sha1::digest(part.as_bytes()).iter() {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn limits(guest: bool) -> (u64, u64) {
    if guest {
        (GUEST_WRITE_BUDGET_BYTES, GUEST_WRITE_REFILL_BYTES_PER_HOUR)
    } else {
        (WRITE_BUDGET_BYTES, WRITE_REFILL_BYTES_PER_HOUR)
    }
}

impl Bucket {
    fn refill(&mut self, now: u64, cap: u64, per_hour: u64) {
        if now > self.at {
            let add = (now - self.at) as u128 * per_hour as u128 + self.frac;
            let whole = add / HOUR_MS;
            self.frac = add % HOUR_MS;
            self.tokens = (self.tokens as u128 + whole).min(cap as u128) as u64;
        }
        self.at = self.at.max(now);
        if self.tokens >= cap {
            self.frac = 0;
        }
    }
}

impl WriteBudget {
    pub fn new() -> WriteBudget {
        Self::with_clock(Box::new(|| {
            SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
        }))
    }

    /// A budget reading time (ms) from `now`; for tests.
    pub fn with_clock(now: Box<dyn Fn() -> u64 + Send + Sync>) -> WriteBudget {
        WriteBudget { buckets: Mutex::new(HashMap::new()), now }
    }

    /// Charge `max(bytes, WRITE_MIN_CHARGE)`. Err(retry_after_secs, at least 1) when the bucket
    /// holds less; nothing is charged then.
    pub fn take(&self, user_id: &str, guest: bool, bytes: u64) -> Result<(), u64> {
        let (cap, per_hour) = limits(guest);
        let charge = bytes.max(WRITE_MIN_CHARGE);
        let now = (self.now)();
        let key = bounded_key_part(user_id);
        let mut map = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
        if !map.contains_key(&key) && map.len() >= RATE_LIMIT_MAX_KEYS {
            // A bucket refilled to capacity equals no entry.
            map.retain(|_, b| {
                let (c, r) = limits(b.guest);
                b.refill(now, c, r);
                b.tokens < c
            });
            if map.len() >= RATE_LIMIT_MAX_KEYS {
                return Err(60);
            }
        }
        let b = map.entry(key).or_insert(Bucket { tokens: cap, at: now, frac: 0, guest });
        b.refill(now, cap, per_hour);
        if b.tokens >= charge {
            b.tokens -= charge;
            return Ok(());
        }
        let missing = (charge - b.tokens) as u128;
        let need = (missing * HOUR_MS).saturating_sub(b.frac);
        let ms = need.div_ceil(per_hour as u128);
        Err((ms.div_ceil(1000) as u64).max(1))
    }

    /// Charge `min(available, bytes)` and never refuse (D-325.3): a refused import still pays for
    /// what it inflated. Unlike `take`, there is no minimum charge. A user with no bucket has paid
    /// nothing yet (an import always `take`s first), so nothing is drained.
    pub fn drain(&self, user_id: &str, guest: bool, bytes: u64) {
        let (cap, per_hour) = limits(guest);
        let now = (self.now)();
        let key = bounded_key_part(user_id);
        let mut map = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(b) = map.get_mut(&key) {
            b.refill(now, cap, per_hour);
            b.tokens -= b.tokens.min(bytes);
        }
    }
}

/// The 429 of D-322: code "write_budget" and a Retry-After header.
pub fn refusal(retry_after: u64) -> AppError {
    AppError::json_code(
        StatusCode::TOO_MANY_REQUESTS,
        "Too much data written recently. Try again later.",
        "write_budget",
    )
    .with_header(header::RETRY_AFTER, HeaderValue::from(retry_after))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    fn clocked() -> (WriteBudget, Arc<AtomicU64>) {
        let t = Arc::new(AtomicU64::new(1_000_000));
        let t2 = t.clone();
        (WriteBudget::with_clock(Box::new(move || t2.load(Ordering::SeqCst))), t)
    }

    #[test]
    fn full_bucket_then_refusal_charges_nothing() {
        let (w, t) = clocked();
        assert_eq!(w.take("u", false, WRITE_BUDGET_BYTES), Ok(()));
        // 1 MiB missing at 256 MiB/hour: 3600/256 = 14.06 s, rounded up to 15.
        assert_eq!(w.take("u", false, MIB), Err(15));
        assert_eq!(w.take("u", false, MIB), Err(15));
        t.fetch_add(15_000, Ordering::SeqCst);
        assert_eq!(w.take("u", false, MIB), Ok(()));
    }

    #[test]
    fn minimum_charge_and_retry_floor() {
        let (w, _) = clocked();
        assert_eq!(w.take("g", true, GUEST_WRITE_BUDGET_BYTES - WRITE_MIN_CHARGE), Ok(()));
        // A 1-byte write is charged 64 KiB: exactly what is left.
        assert_eq!(w.take("g", true, 1), Ok(()));
        let r = w.take("g", true, 1).unwrap_err();
        assert!(r >= 1);
        // 64 KiB of 20 MiB per hour is 11.25 s.
        assert_eq!(r, 12);
    }

    #[test]
    fn guests_use_the_guest_capacity() {
        let (w, _) = clocked();
        assert!(w.take("g", true, GUEST_WRITE_BUDGET_BYTES + 1).is_err());
        assert_eq!(w.take("g", true, GUEST_WRITE_BUDGET_BYTES), Ok(()));
        assert!(w.take("s", false, GUEST_WRITE_BUDGET_BYTES + 1).is_ok());
    }

    #[test]
    fn refill_over_time_is_capped() {
        let (w, t) = clocked();
        assert_eq!(w.take("g", true, GUEST_WRITE_BUDGET_BYTES), Ok(()));
        t.fetch_add(1_800_000, Ordering::SeqCst);
        assert_eq!(w.take("g", true, GUEST_WRITE_BUDGET_BYTES / 2), Ok(()));
        assert!(w.take("g", true, MIB).is_err());
        t.fetch_add(10 * 3_600_000, Ordering::SeqCst);
        assert_eq!(w.take("g", true, GUEST_WRITE_BUDGET_BYTES), Ok(()));
        assert!(w.take("g", true, MIB).is_err());
    }

    #[test]
    fn drain_charges_what_is_available_and_never_refuses() {
        let (w, _) = clocked();
        assert_eq!(w.take("u", true, MIB), Ok(()));
        w.drain("u", true, 5 * MIB);
        assert_eq!(w.take("u", true, GUEST_WRITE_BUDGET_BYTES - 6 * MIB), Ok(()));
        assert!(w.take("u", true, WRITE_MIN_CHARGE).is_err());
        // More than is left: drains to zero, no panic, the next take is refused.
        w.drain("u", true, 100 * MIB);
        assert!(w.take("u", true, WRITE_MIN_CHARGE).is_err());
    }

    #[test]
    fn key_bound() {
        let (w, t) = clocked();
        for i in 0..RATE_LIMIT_MAX_KEYS {
            assert_eq!(w.take(&format!("k{i}"), true, MIB), Ok(()));
        }
        assert_eq!(w.take("new", true, MIB), Err(60));
        // Existing keys still work.
        assert_eq!(w.take("k0", true, MIB), Ok(()));
        // Everything refills to capacity: the full buckets are dropped and a new key fits.
        t.fetch_add(3_600_000, Ordering::SeqCst);
        assert_eq!(w.take("new", true, MIB), Ok(()));
    }
}
