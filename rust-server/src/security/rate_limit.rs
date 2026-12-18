//! Fixed-window rate limits (middleware/rate-limit.ts).

use std::net::{IpAddr, Ipv6Addr, SocketAddr};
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

/// D-437: GitHub push, pull and the pull preview share one per-user limiter.
pub const GITHUB_SYNC_PER_MINUTE: u32 = 20;
pub const GITHUB_SYNC_PER_HOUR: u32 = 300;
const GITHUB_SYNC_MINUTE_MS: u64 = 60 * 1000;
const GITHUB_SYNC_HOUR_MS: u64 = 60 * 60 * 1000;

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

/// The per-IP key of every bucket (HTTP rate limits, reader bucket, socket caps, partial
/// budgets; D-130.2): IPv6 -> its /64 ("2001:db8:1:2::/64"); IPv4-mapped IPv6 -> the IPv4
/// address ("::ffff:1.2.3.4" -> "1.2.3.4"); IPv4 and non-IPs unchanged.
pub fn ip_bucket(ip: &str) -> String {
    let address = ip.split('%').next().unwrap_or(ip);
    let Ok(v6) = address.parse::<Ipv6Addr>() else {
        return ip.to_string();
    };
    if let Some(v4) = v6.to_ipv4_mapped() {
        return v4.to_string();
    }
    let g = v6.segments();
    format!("{:x}:{:x}:{:x}:{:x}::/64", g[0], g[1], g[2], g[3])
}

fn header_text<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

/// H5 (D-121.5): the peers whose X-Real-IP / X-Forwarded-For are believed (`TRUSTED_PROXIES`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustedProxies {
    nets: Vec<(IpAddr, u8)>,
}

impl TrustedProxies {
    /// `127.0.0.1,::1`: Caddy connects over loopback.
    pub const DEFAULT: &'static str = "127.0.0.1,::1";

    /// Comma-separated IPs or CIDRs (entries trimmed, empty ones skipped); a bad entry is an error.
    pub fn parse(raw: &str) -> Result<TrustedProxies, String> {
        let bad = |e: &str| format!("TRUSTED_PROXIES: invalid entry {e:?} (expected an IP or CIDR, comma-separated)");
        let mut nets = Vec::new();
        for entry in raw.split(',').map(str::trim).filter(|e| !e.is_empty()) {
            let (addr, bits) = match entry.split_once('/') {
                Some((a, b)) => (a, Some(b)),
                None => (entry, None),
            };
            let ip: IpAddr = addr.parse().map_err(|_| bad(entry))?;
            let max = if ip.is_ipv4() { 32 } else { 128 };
            let len = match bits {
                None => max,
                Some(b) if !b.is_empty() && b.bytes().all(|c| c.is_ascii_digit()) => {
                    b.parse::<u8>().ok().filter(|n| *n <= max).ok_or_else(|| bad(entry))?
                }
                Some(_) => return Err(bad(entry)),
            };
            nets.push((ip, len));
        }
        Ok(TrustedProxies { nets })
    }

    pub fn default_list() -> TrustedProxies {
        TrustedProxies::parse(Self::DEFAULT).expect("default TRUSTED_PROXIES parses")
    }

    pub fn contains(&self, peer: IpAddr) -> bool {
        let peer = peer.to_canonical();
        self.nets.iter().any(|(net, len)| match (net.to_canonical(), peer) {
            (IpAddr::V4(n), IpAddr::V4(p)) => prefix_eq(&n.octets(), &p.octets(), *len),
            (IpAddr::V6(n), IpAddr::V6(p)) => prefix_eq(&n.octets(), &p.octets(), *len),
            _ => false,
        })
    }
}

fn prefix_eq(a: &[u8], b: &[u8], len: u8) -> bool {
    let (full, rest) = (usize::from(len / 8), len % 8);
    if a[..full] != b[..full] {
        return false;
    }
    rest == 0 || (a[full] ^ b[full]) >> (8 - rest) == 0
}

/// When the peer is in `trusted`: X-Real-IP, else the right-most X-Forwarded-For entry; else the
/// peer address; with no peer, "unknown" (the headers are never believed without a trusted peer).
pub fn client_ip(headers: &HeaderMap, peer: Option<SocketAddr>, trusted: &TrustedProxies) -> String {
    let Some(peer) = peer else { return "unknown".to_string() };
    if trusted.contains(peer.ip()) {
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
    }
    ip_bucket(&peer.ip().to_string())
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

fn ip_check(
    state: &AppState,
    prefix: &str,
    headers: &HeaderMap,
    peer: Option<SocketAddr>,
    limit: u32,
    window_ms: u64,
) -> Check {
    let ip = client_ip(headers, peer, &state.config.trusted_proxies);
    Check { key: format!("{prefix}:{}", bounded_key_part(&ip)), limit, window_ms }
}

/// D-107: per-account share-link minting, 60 per hour and 500 per day by default (`SHARE_LINK_MINT_PER_HOUR`, `SHARE_LINK_MINT_PER_DAY`). Call only once the
/// request has validated; both windows are charged together or not at all.
pub fn share_mint_limit(state: &AppState, user_id: &str) -> Result<(), AppError> {
    let key = bounded_key_part(user_id);
    let checks = [
        Check { key: format!("share-mint-h:{key}"), limit: state.config.share_link_mint_per_hour, window_ms: SHARE_MINT_HOUR_MS },
        Check { key: format!("share-mint-d:{key}"), limit: state.config.share_link_mint_per_day, window_ms: SHARE_MINT_DAY_MS },
    ];
    state
        .rate_limits
        .hit(&checks)
        .map_err(|s| refuse(s, "Too many share links created. Try again later."))
}

/// D-437: per-user GitHub push, pull and pull preview, 20 a minute and 300 an hour; both windows are charged together or not at all. Call it once the
/// caller's write access to the project is established and the project is linked (D-437.3), and before
/// any GitHub request. Auto-pull is not limited.
pub fn github_sync_limit(state: &AppState, user_id: &str) -> Result<(), AppError> {
    let key = bounded_key_part(user_id);
    let checks = [
        Check { key: format!("github-sync-m:{key}"), limit: GITHUB_SYNC_PER_MINUTE, window_ms: GITHUB_SYNC_MINUTE_MS },
        Check { key: format!("github-sync-h:{key}"), limit: GITHUB_SYNC_PER_HOUR, window_ms: GITHUB_SYNC_HOUR_MS },
    ];
    state
        .rate_limits
        .hit(&checks)
        .map_err(|s| refuse(s, "Too many GitHub requests. Try again shortly."))
}

pub fn login_limit(
    state: &AppState,
    headers: &HeaderMap,
    peer: Option<SocketAddr>,
    email: Option<&str>,
) -> Result<(), AppError> {
    let mut checks = vec![ip_check(state, "login-ip", headers, peer, LOGIN_IP_LIMIT, LOGIN_WINDOW_MS)];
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
    hit_rules(state, &[ip_check(state, "register-ip", headers, peer, REGISTER_IP_LIMIT, REGISTER_WINDOW_MS)])
}

pub fn set_password_limit(state: &AppState, headers: &HeaderMap, peer: Option<SocketAddr>) -> Result<(), AppError> {
    hit_rules(
        state,
        &[ip_check(state, "set-password-ip", headers, peer, SET_PASSWORD_IP_LIMIT, SET_PASSWORD_WINDOW_MS)],
    )
}

pub fn guest_create_limit(state: &AppState, headers: &HeaderMap, peer: Option<SocketAddr>) -> Result<(), AppError> {
    state
        .rate_limits
        .hit(&[ip_check(state, "guest-create-ip", headers, peer, GUEST_CREATE_IP_LIMIT, GUEST_CREATE_WINDOW_MS)])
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
        for ip in ["10.0.0.1", "unknown", "not an ip"] {
            assert_eq!(ip_bucket(ip), ip);
        }
        // D-130.2: IPv4-mapped IPv6 is keyed as IPv4 (was passed through unchanged).
        assert_eq!(ip_bucket("::FFFF:10.0.0.1"), "10.0.0.1");
    }

    /// D-130.2: every per-IP key is the /64 for IPv6, the address for IPv4, and IPv4 for an
    /// IPv4-mapped IPv6 address, whether it comes from the peer or a trusted X-Real-IP.
    #[test]
    fn d130_client_ip_keys_ipv6_by_slash64_and_mapped_as_ipv4() {
        let h = HeaderMap::new();
        let key = |peer: &str| client_ip(&h, Some(peer.parse().unwrap()), &tp());
        assert_eq!(key("[2001:db8:1:2::a]:1"), key("[2001:db8:1:2:ffff:eeee:dddd:cccc]:2"), "one /64 shares a key");
        assert_ne!(key("[2001:db8:1:2::a]:1"), key("[2001:db8:1:3::a]:1"), "different /64s don't");
        assert_eq!(key("1.2.3.4:1"), "1.2.3.4");
        assert_ne!(key("1.2.3.4:1"), key("1.2.3.5:1"));
        assert_eq!(key("[::ffff:1.2.3.4]:1"), key("1.2.3.4:1"), "IPv4-mapped is keyed as IPv4");
        let mut fwd = HeaderMap::new();
        fwd.insert("x-real-ip", "::ffff:1.2.3.4".parse().unwrap());
        assert_eq!(client_ip(&fwd, Some("127.0.0.1:1".parse().unwrap()), &tp()), "1.2.3.4");
        for mapped in ["::ffff:1.2.3.4", "::FFFF:1.2.3.4", "::ffff:102:304"] {
            assert_eq!(ip_bucket(mapped), "1.2.3.4");
        }
    }

    fn tp() -> TrustedProxies {
        TrustedProxies::default_list()
    }

    #[test]
    fn client_ip_sources() {
        let mut h = HeaderMap::new();
        let peer: SocketAddr = "127.0.0.1:1234".parse().unwrap();
        assert_eq!(client_ip(&h, Some(peer), &tp()), "127.0.0.1");
        assert_eq!(client_ip(&h, None, &tp()), "unknown");
        h.insert("x-forwarded-for", "1.1.1.1, 2.2.2.2 , ".parse().unwrap());
        assert_eq!(client_ip(&h, Some(peer), &tp()), "2.2.2.2");
        h.insert("x-real-ip", "  ".parse().unwrap());
        assert_eq!(client_ip(&h, Some(peer), &tp()), "2.2.2.2");
        h.insert("x-real-ip", " 3.3.3.3 ".parse().unwrap());
        assert_eq!(client_ip(&h, Some(peer), &tp()), "3.3.3.3");
    }

    #[test]
    fn forged_headers_from_an_untrusted_peer_are_ignored() {
        let mut h = HeaderMap::new();
        h.insert("x-real-ip", "6.6.6.6".parse().unwrap());
        h.insert("x-forwarded-for", "7.7.7.7".parse().unwrap());
        let peer: SocketAddr = "9.9.9.9:1234".parse().unwrap();
        assert_eq!(client_ip(&h, Some(peer), &tp()), "9.9.9.9");
        // No peer at all: never believed.
        assert_eq!(client_ip(&h, None, &tp()), "unknown");
        let trusted: SocketAddr = "[::1]:80".parse().unwrap();
        assert_eq!(client_ip(&h, Some(trusted), &tp()), "6.6.6.6");
        let mapped: SocketAddr = "[::ffff:127.0.0.1]:80".parse().unwrap();
        assert_eq!(client_ip(&h, Some(mapped), &tp()), "6.6.6.6");
    }

    #[test]
    fn trusted_proxies_parse_ips_and_cidrs() {
        let t = TrustedProxies::parse(" 10.0.0.0/8 , 192.168.1.5,fd00::/8 ").unwrap();
        assert!(t.contains("10.200.3.4".parse().unwrap()));
        assert!(t.contains("192.168.1.5".parse().unwrap()));
        assert!(!t.contains("192.168.1.6".parse().unwrap()));
        assert!(t.contains("fd12::1".parse().unwrap()));
        assert!(!t.contains("127.0.0.1".parse().unwrap()));
        assert!(!TrustedProxies::parse("").unwrap().contains("127.0.0.1".parse().unwrap()));
        assert!(TrustedProxies::parse("10.0.0.0/33").is_err());
        assert!(TrustedProxies::parse("nope").is_err());
        assert!(TrustedProxies::parse("1.2.3.4/x").is_err());
    }

    #[test]
    fn client_ip_joins_all_forwarded_for_lines() {
        let mut h = HeaderMap::new();
        h.append("x-forwarded-for", "attacker".parse().unwrap());
        h.append("x-forwarded-for", "1.2.3.4".parse().unwrap());
        let peer: SocketAddr = "127.0.0.1:1".parse().unwrap();
        assert_eq!(client_ip(&h, Some(peer), &tp()), "1.2.3.4");
    }

    #[test]
    fn http_rate_limit_keys_follow_the_peer_unless_it_is_trusted() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = crate::config::Config::from_lookup(|k| (k == "DATA_DIR").then(|| dir.path().display().to_string()))
            .unwrap();
        let state = AppState::new(cfg).unwrap();
        let mut h = HeaderMap::new();
        h.insert("x-real-ip", "6.6.6.6".parse().unwrap());
        let forged: SocketAddr = "9.9.9.9:1".parse().unwrap();
        let proxy: SocketAddr = "127.0.0.1:1".parse().unwrap();
        assert_eq!(ip_check(&state, "register-ip", &h, Some(forged), 10, 1000).key, "register-ip:9.9.9.9");
        assert_eq!(ip_check(&state, "register-ip", &h, Some(proxy), 10, 1000).key, "register-ip:6.6.6.6");
    }

    #[test]
    fn long_key_parts_are_hashed() {
        let mut h = HeaderMap::new();
        h.insert("x-real-ip", "1.2.3.4".parse().unwrap());
        let long_a = format!("{}@x.com", "a".repeat(10 * 1024));
        let long_b = format!("{}@x.com", "b".repeat(10 * 1024));
        let key = |email: &str| {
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
        let peer: SocketAddr = "127.0.0.1:1".parse().unwrap();
        let ip = client_ip(&h2, Some(peer), &tp());
        assert!(format!("register-ip:{}", bounded_key_part(&ip)).len() <= 150);
    }

    #[test]
    fn github_sync_limit_allows_twenty_a_minute_per_user() {
        let dir = std::env::temp_dir().join(format!("gh-sync-limit-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let data = dir.to_string_lossy().into_owned();
        let config = crate::config::Config::from_lookup(move |k| (k == "DATA_DIR").then(|| data.clone())).unwrap();
        let state = AppState::new(config).unwrap();
        for _ in 0..GITHUB_SYNC_PER_MINUTE {
            assert!(github_sync_limit(&state, "u1").is_ok());
        }
        assert!(github_sync_limit(&state, "u1").is_err(), "the 21st call in a minute is refused");
        assert!(github_sync_limit(&state, "u2").is_ok(), "another user has its own bucket");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
