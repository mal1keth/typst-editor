//! Fixed-window rate limits (middleware/rate-limit.ts).

use std::net::{Ipv6Addr, SocketAddr};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use indexmap::IndexMap;

use crate::error::AppError;
use crate::http::json::{js_to_lower, js_trim};
use crate::state::AppState;

const LOGIN_WINDOW_MS: u64 = 15 * 60 * 1000;
const LOGIN_IP_LIMIT: u32 = 10;
const LOGIN_EMAIL_LIMIT: u32 = 10;
const REGISTER_WINDOW_MS: u64 = 60 * 60 * 1000;
const REGISTER_IP_LIMIT: u32 = 10;
const SET_PASSWORD_WINDOW_MS: u64 = 15 * 60 * 1000;
const SET_PASSWORD_IP_LIMIT: u32 = 10;
const GUEST_CREATE_WINDOW_MS: u64 = 60 * 60 * 1000;
const GUEST_CREATE_IP_LIMIT: u32 = 10;

pub const SHARE_LINK_MINT_PER_HOUR: u32 = 60;
pub const SHARE_LINK_MINT_PER_DAY: u32 = 500;
const SHARE_MINT_HOUR_MS: u64 = 60 * 60 * 1000;
const SHARE_MINT_DAY_MS: u64 = 24 * 60 * 60 * 1000;

pub const RATE_LIMIT_MAX_KEYS: usize = 10_000;
const SWEEP_INTERVAL_MS: u64 = 60 * 1000;

#[derive(Debug, Clone)]
pub struct Check {
    pub key: String,
    pub limit: u32,
    pub window_ms: u64,
}

struct Entry {
    count: u32,
    reset_at: u64,
}

struct Inner {
    /// Insertion-ordered; an entry is re-inserted when its window restarts.
    entries: IndexMap<String, Entry>,
    next_sweep_at: u64,
}

pub struct FixedWindowStore {
    inner: Mutex<Inner>,
    now: Box<dyn Fn() -> u64 + Send + Sync>,
    max_keys: usize,
    sweep_interval_ms: u64,
}

impl Default for FixedWindowStore {
    fn default() -> Self {
        Self::new()
    }
}

impl FixedWindowStore {
    pub fn new() -> FixedWindowStore {
        Self::with_clock(Box::new(|| {
            SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
        }))
    }

    /// A store reading time (ms) from `now`; for tests.
    pub fn with_clock(now: Box<dyn Fn() -> u64 + Send + Sync>) -> FixedWindowStore {
        FixedWindowStore {
            inner: Mutex::new(Inner { entries: IndexMap::new(), next_sweep_at: 0 }),
            now,
            max_keys: RATE_LIMIT_MAX_KEYS,
            sweep_interval_ms: SWEEP_INTERVAL_MS,
        }
    }

    /// Override the key cap and sweep interval; for tests.
    pub fn with_limits(mut self, max_keys: usize, sweep_interval_ms: u64) -> FixedWindowStore {
        self.max_keys = max_keys;
        self.sweep_interval_ms = sweep_interval_ms;
        self
    }

    pub fn size(&self) -> usize {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).entries.len()
    }

    /// Err carries Retry-After in seconds. Charges every key only when all checks pass.
    pub fn hit(&self, checks: &[Check]) -> Result<(), u64> {
        let now = (self.now)();
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if now >= inner.next_sweep_at {
            self.sweep(&mut inner, now);
        }

        let mut retry_after_ms = 0u64;
        for c in checks {
            if let Some(e) = Self::live(&mut inner, &c.key, now) {
                if e.count >= c.limit {
                    retry_after_ms = retry_after_ms.max(e.reset_at - now);
                }
            }
        }
        if retry_after_ms > 0 {
            return Err(retry_after_ms.div_ceil(1000).max(1));
        }

        for c in checks {
            if let Some(e) = Self::live(&mut inner, &c.key, now) {
                e.count += 1;
            } else {
                self.make_room(&mut inner, now);
                inner.entries.insert(c.key.clone(), Entry { count: 1, reset_at: now + c.window_ms });
            }
        }
        Ok(())
    }

    fn live<'a>(inner: &'a mut Inner, key: &str, now: u64) -> Option<&'a mut Entry> {
        if inner.entries.get(key).is_some_and(|e| e.reset_at <= now) {
            inner.entries.shift_remove(key);
            return None;
        }
        inner.entries.get_mut(key)
    }

    fn sweep(&self, inner: &mut Inner, now: u64) {
        inner.entries.retain(|_, e| e.reset_at > now);
        inner.next_sweep_at = now + self.sweep_interval_ms;
    }

    fn make_room(&self, inner: &mut Inner, now: u64) {
        if inner.entries.len() < self.max_keys {
            return;
        }
        self.sweep(inner, now);
        while inner.entries.len() >= self.max_keys && !inner.entries.is_empty() {
            inner.entries.shift_remove_index(0);
        }
    }
}

/// IPv6 -> its /64 ("2001:db8:1:2::/64"); IPv4, IPv4-mapped IPv6 and non-IPs unchanged.
pub fn ip_bucket(ip: &str) -> String {
    let address = ip.split('%').next().unwrap_or(ip);
    let Ok(v6) = address.parse::<Ipv6Addr>() else {
        return ip.to_string();
    };
    let g = v6.segments();
    if g[..5].iter().all(|x| *x == 0) && g[5] == 0xffff {
        return ip.to_string();
    }
    format!("{:x}:{:x}:{:x}:{:x}::/64", g[0], g[1], g[2], g[3])
}

fn header_text<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

/// X-Real-IP, else the right-most X-Forwarded-For entry, else the socket, else "unknown".
pub fn client_ip(headers: &HeaderMap, peer: Option<SocketAddr>) -> String {
    if let Some(real) = header_text(headers, "x-real-ip").map(js_trim) {
        if !real.is_empty() {
            return ip_bucket(real);
        }
    }
    let lines: Vec<&str> =
        headers.get_all("x-forwarded-for").iter().filter_map(|v| v.to_str().ok()).collect();
    if !lines.is_empty() {
        let xff = lines.join(", ");
        if let Some(last) = xff.split(',').map(js_trim).rfind(|s| !s.is_empty()) {
            return ip_bucket(last);
        }
    }
    if let Some(peer) = peer {
        return ip_bucket(&peer.ip().to_string());
    }
    "unknown".to_string()
}

fn refuse(retry_after: u64, msg: &str) -> AppError {
    AppError::json(StatusCode::TOO_MANY_REQUESTS, msg)
        .with_header(header::RETRY_AFTER, HeaderValue::from(retry_after))
}

fn hit_rules(state: &AppState, checks: &[Check]) -> Result<(), AppError> {
    state
        .rate_limits
        .hit(checks)
        .map_err(|s| refuse(s, "Too many requests. Please try again later."))
}

const MAX_KEY_PART: usize = 128;

/// The variable part of a key, bounded: over 128 bytes it becomes `#` + hex SHA-1.
fn bounded_key_part(part: &str) -> String {
    if part.len() <= MAX_KEY_PART {
        return part.to_string();
    }
    use sha1::{Digest, Sha1};
    let digest = Sha1::digest(part.as_bytes());
    let mut out = String::with_capacity(41);
    out.push('#');
    for b in digest.iter() {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn ip_check(prefix: &str, headers: &HeaderMap, peer: Option<SocketAddr>, limit: u32, window_ms: u64) -> Check {
    Check { key: format!("{prefix}:{}", bounded_key_part(&client_ip(headers, peer))), limit, window_ms }
}

/// D-107: per-account share-link minting, 60 per hour and 500 per day. Call only once the
/// request has validated; both windows are charged together or not at all.
pub fn share_mint_limit(state: &AppState, user_id: &str) -> Result<(), AppError> {
    let key = bounded_key_part(user_id);
    let checks = [
        Check { key: format!("share-mint-h:{key}"), limit: SHARE_LINK_MINT_PER_HOUR, window_ms: SHARE_MINT_HOUR_MS },
        Check { key: format!("share-mint-d:{key}"), limit: SHARE_LINK_MINT_PER_DAY, window_ms: SHARE_MINT_DAY_MS },
    ];
    state
        .rate_limits
        .hit(&checks)
        .map_err(|s| refuse(s, "Too many share links created. Try again later."))
}

pub fn login_limit(
    state: &AppState,
    headers: &HeaderMap,
    peer: Option<SocketAddr>,
    email: Option<&str>,
) -> Result<(), AppError> {
    let mut checks = vec![ip_check("login-ip", headers, peer, LOGIN_IP_LIMIT, LOGIN_WINDOW_MS)];
    if let Some(email) = email {
        let email = js_to_lower(js_trim(email));
        if !email.is_empty() {
            checks.push(Check {
                key: format!("login-email:{}", bounded_key_part(&email)),
                limit: LOGIN_EMAIL_LIMIT,
                window_ms: LOGIN_WINDOW_MS,
            });
        }
    }
    hit_rules(state, &checks)
}

pub fn register_limit(state: &AppState, headers: &HeaderMap, peer: Option<SocketAddr>) -> Result<(), AppError> {
    hit_rules(state, &[ip_check("register-ip", headers, peer, REGISTER_IP_LIMIT, REGISTER_WINDOW_MS)])
}

pub fn set_password_limit(state: &AppState, headers: &HeaderMap, peer: Option<SocketAddr>) -> Result<(), AppError> {
    hit_rules(
        state,
        &[ip_check("set-password-ip", headers, peer, SET_PASSWORD_IP_LIMIT, SET_PASSWORD_WINDOW_MS)],
    )
}

pub fn guest_create_limit(state: &AppState, headers: &HeaderMap, peer: Option<SocketAddr>) -> Result<(), AppError> {
    state
        .rate_limits
        .hit(&[ip_check("guest-create-ip", headers, peer, GUEST_CREATE_IP_LIMIT, GUEST_CREATE_WINDOW_MS)])
        .map_err(|s| refuse(s, "Too many new documents from your network. Try again later or sign in."))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    fn clocked(start: u64) -> (FixedWindowStore, Arc<AtomicU64>) {
        let t = Arc::new(AtomicU64::new(start));
        let t2 = t.clone();
        (FixedWindowStore::with_clock(Box::new(move || t2.load(Ordering::SeqCst))), t)
    }

    fn chk(key: &str, limit: u32, window_ms: u64) -> Check {
        Check { key: key.into(), limit, window_ms }
    }

    #[test]
    fn window_expiry_restores_access() {
        let (s, t) = clocked(1_000);
        let w = 15 * 60 * 1000;
        for _ in 0..10 {
            assert!(s.hit(&[chk("k", 10, w)]).is_ok());
        }
        t.store(1_000 + w - 1_000, Ordering::SeqCst);
        assert_eq!(s.hit(&[chk("k", 10, w)]), Err(1));
        t.store(1_000 + w, Ordering::SeqCst);
        assert!(s.hit(&[chk("k", 10, w)]).is_ok());
    }

    #[test]
    fn retry_after_rounds_up_and_charges_only_on_success() {
        let (s, t) = clocked(0);
        assert!(s.hit(&[chk("a", 1, 10_500)]).is_ok());
        assert_eq!(s.hit(&[chk("a", 1, 10_500), chk("b", 5, 1000)]), Err(11));
        // "b" was not charged by the refused request.
        assert_eq!(s.size(), 1);
        t.store(10_499, Ordering::SeqCst);
        assert_eq!(s.hit(&[chk("a", 1, 10_500)]), Err(1));
    }

    #[test]
    fn store_prunes_expired() {
        let (s, t) = clocked(0);
        let s = s.with_limits(10_000, 1_000);
        for i in 0..50 {
            s.hit(&[chk(&format!("k{i}"), 5, 1_000)]).unwrap();
        }
        assert_eq!(s.size(), 50);
        t.store(5_000, Ordering::SeqCst);
        s.hit(&[chk("fresh", 5, 1_000)]).unwrap();
        assert_eq!(s.size(), 1);
    }

    #[test]
    fn store_max_keys() {
        let s = FixedWindowStore::new().with_limits(10, 60_000);
        for i in 0..100 {
            s.hit(&[chk(&format!("k{i}"), 5, 60_000)]).unwrap();
        }
        assert!(s.size() <= 10);
        // Oldest evicted first: the newest key is still tracked.
        for _ in 0..4 {
            s.hit(&[chk("k99", 5, 60_000)]).unwrap();
        }
        assert!(s.hit(&[chk("k99", 5, 60_000)]).is_err());
    }

    #[test]
    fn ip_bucket_ipv6_slash64() {
        assert_eq!(ip_bucket("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
        assert_eq!(ip_bucket("2001:DB8:1:2:ffff::1"), "2001:db8:1:2::/64");
        assert_eq!(ip_bucket("2001:0db8:0001:0002::"), "2001:db8:1:2::/64");
        assert_eq!(ip_bucket("2001:db8::1"), "2001:db8:0:0::/64");
        assert_eq!(ip_bucket("::1"), "0:0:0:0::/64");
        assert_eq!(ip_bucket("fe80::1%eth0"), "fe80:0:0:0::/64");
    }

    #[test]
    fn ip_bucket_passthrough() {
        for ip in ["10.0.0.1", "::ffff:1.2.3.4", "::FFFF:10.0.0.1", "::ffff:102:304", "unknown", "not an ip"] {
            assert_eq!(ip_bucket(ip), ip);
        }
    }

    #[test]
    fn client_ip_sources() {
        let mut h = HeaderMap::new();
        let peer: SocketAddr = "9.9.9.9:1234".parse().unwrap();
        assert_eq!(client_ip(&h, Some(peer)), "9.9.9.9");
        assert_eq!(client_ip(&h, None), "unknown");
        h.insert("x-forwarded-for", "1.1.1.1, 2.2.2.2 , ".parse().unwrap());
        assert_eq!(client_ip(&h, Some(peer)), "2.2.2.2");
        h.insert("x-real-ip", "  ".parse().unwrap());
        assert_eq!(client_ip(&h, Some(peer)), "2.2.2.2");
        h.insert("x-real-ip", " 3.3.3.3 ".parse().unwrap());
        assert_eq!(client_ip(&h, Some(peer)), "3.3.3.3");
    }

    #[test]
    fn client_ip_joins_all_forwarded_for_lines() {
        let mut h = HeaderMap::new();
        h.append("x-forwarded-for", "attacker".parse().unwrap());
        h.append("x-forwarded-for", "1.2.3.4".parse().unwrap());
        assert_eq!(client_ip(&h, None), "1.2.3.4");
        let c = ip_check("register-ip", &h, None, 10, 1000);
        assert_eq!(c.key, "register-ip:1.2.3.4");
    }

    #[test]
    fn long_key_parts_are_hashed() {
        let mut h = HeaderMap::new();
        h.insert("x-real-ip", "1.2.3.4".parse().unwrap());
        let long_a = format!("{}@x.com", "a".repeat(10 * 1024));
        let long_b = format!("{}@x.com", "b".repeat(10 * 1024));
        let key = |email: &str| {
            let state_checks = vec![ip_check("login-ip", &h, None, 10, 1000)];
            let _ = state_checks;
            format!("login-email:{}", bounded_key_part(email))
        };
        let (ka, kb) = (key(&long_a), key(&long_b));
        assert_ne!(ka, kb);
        assert!(ka.len() <= 150 && kb.len() <= 150);
        assert!(ka.starts_with("login-email:#"));
        assert_eq!(key("bob@example.com"), "login-email:bob@example.com");
        let exact = "e".repeat(128);
        assert_eq!(bounded_key_part(&exact), exact);
        assert_ne!(bounded_key_part(&"e".repeat(129)), "e".repeat(129));
        let mut h2 = HeaderMap::new();
        h2.insert("x-real-ip", "9".repeat(5000).parse().unwrap());
        assert!(ip_check("register-ip", &h2, None, 10, 1000).key.len() <= 150);
    }
}
