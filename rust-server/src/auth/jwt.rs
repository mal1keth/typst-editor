//! Session and connect-GitHub tokens, byte-compatible with jose (D-024).

use jsonwebtoken::{decode, encode, Algorithm, DecodingKey, EncodingKey, Header, Validation};
use serde_json::{Map, Value};

use crate::time::now_millis;

pub const SESSION_TTL_SECS: i64 = 604_800;
pub const GUEST_TTL_SECS: i64 = 2_592_000;
pub const CONNECT_TTL_SECS: i64 = 600;

const CONNECT_GITHUB_PURPOSE: &str = "connect-github";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionClaims {
    pub user_id: String,
    pub github_login: Option<String>,
    pub iat: Option<i64>,
    /// The token's `exp` (integer seconds); None when absent or not an integer (D-405).
    pub exp: Option<i64>,
}

fn now_secs() -> i64 {
    now_millis().div_euclid(1000)
}

fn sign_map(secret: &str, claims: Map<String, Value>) -> String {
    let header = Header { typ: None, ..Header::new(Algorithm::HS256) };
    match EncodingKey::from_secret(secret.as_bytes()) {
        Ok(key) => encode(&header, &claims, &key).unwrap_or_default(),
        Err(_) => String::new(),
    }
}

fn session_map(user_id: &str, github_login: Option<&str>, iat: i64, exp: i64) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("userId".into(), Value::from(user_id));
    if let Some(l) = github_login {
        m.insert("githubLogin".into(), Value::from(l));
    }
    m.insert("iat".into(), Value::from(iat));
    m.insert("exp".into(), Value::from(exp));
    m
}

pub fn sign_session(secret: &str, user_id: &str, github_login: Option<&str>, ttl_secs: i64) -> String {
    let iat = now_secs();
    sign_map(secret, session_map(user_id, github_login, iat, iat + ttl_secs))
}

fn decode_claims(secret: &str, token: &str) -> Option<Map<String, Value>> {
    let mut v = Validation::new(Algorithm::HS256);
    v.leeway = 0;
    v.validate_exp = true;
    v.validate_nbf = true;
    v.validate_aud = false;
    v.required_spec_claims.clear();
    let key = DecodingKey::from_secret(secret.as_bytes()).ok()?;
    let data = decode::<Map<String, Value>>(token, &key, &v).ok()?;
    let m = data.claims;
    // jose: a token whose exp is not yet in the future (exp <= now) is expired.
    if let Some(exp) = m.get("exp") {
        if exp.as_f64()? <= now_secs() as f64 {
            return None;
        }
    }
    Some(m)
}

fn non_empty_str(m: &Map<String, Value>, key: &str) -> Option<String> {
    match m.get(key) {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => None,
    }
}

pub fn verify_session(secret: &str, token: &str) -> Option<SessionClaims> {
    let m = decode_claims(secret, token)?;
    if m.contains_key("purpose") {
        return None;
    }
    let user_id = non_empty_str(&m, "userId")?;
    let github_login = match m.get("githubLogin") {
        Some(Value::String(s)) => Some(s.clone()),
        _ => None,
    };
    let iat = m.get("iat").and_then(|v| v.as_f64()).map(|f| f.floor() as i64);
    let exp = m.get("exp").and_then(|v| v.as_i64());
    Some(SessionClaims { user_id, github_login, iat, exp })
}

/// A stable, non-secret stand-in for a session token: the first 32 hex characters of the SHA-256
/// of the token string (D-405).
pub fn token_id(token: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(token.as_bytes());
    digest.iter().take(16).map(|b| format!("{b:02x}")).collect()
}

pub fn sign_connect(secret: &str, user_id: &str, state: &str) -> String {
    let iat = now_secs();
    let mut m = Map::new();
    m.insert("userId".into(), Value::from(user_id));
    m.insert("state".into(), Value::from(state));
    m.insert("purpose".into(), Value::from(CONNECT_GITHUB_PURPOSE));
    m.insert("iat".into(), Value::from(iat));
    m.insert("exp".into(), Value::from(iat + CONNECT_TTL_SECS));
    sign_map(secret, m)
}

pub fn verify_connect(secret: &str, token: &str) -> Option<(String, String)> {
    let m = decode_claims(secret, token)?;
    if m.get("purpose") != Some(&Value::from(CONNECT_GITHUB_PURPOSE)) {
        return None;
    }
    Some((non_empty_str(&m, "userId")?, non_empty_str(&m, "state")?))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Generated once with apps/server/node_modules/jose (HS256, setIssuedAt(1700000000),
    // setExpirationTime(4000000000)) and the parity test secret.
    const SECRET: &str = "parity-test-secret-7f3c9a1e5b2d4c6a8e0f1a2b3c4d5e6f";
    const JOSE_SESSION: &str = "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ1c2VyLWFiYyIsImdpdGh1YkxvZ2luIjoib2N0byIsImlhdCI6MTcwMDAwMDAwMCwiZXhwIjo0MDAwMDAwMDAwfQ.5Dv_v7u8GFr9QZ-Hww6eCefSqbANsqO9KYPakVKnOq8";
    const JOSE_CONNECT: &str = "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ1c2VyLWFiYyIsInN0YXRlIjoic3QxIiwicHVycG9zZSI6ImNvbm5lY3QtZ2l0aHViIiwiaWF0IjoxNzAwMDAwMDAwLCJleHAiOjQwMDAwMDAwMDB9.rn0O6EAIqcDmI572c3LrV9taX7phChbgJydv-x30D5k";
    const JOSE_EXPIRED: &str = "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ1c2VyLWFiYyIsImlhdCI6MTcwMDAwMDAwMCwiZXhwIjoxNzAwMDAwMTAwfQ.Pf2wetfHE-VwiUKD8kF_w8yPy2hs2SgMD4TGU4998EY";
    const JOSE_NULL_PURPOSE: &str = "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ1c2VyLWFiYyIsInB1cnBvc2UiOm51bGwsImlhdCI6MTcwMDAwMDAwMCwiZXhwIjo0MDAwMDAwMDAwfQ.-w7FiE-w5dk-uzscZ_JdgJZNmSw7hQYaJz2S1JNUb4A";

    #[test]
    fn jose_session_token_verifies() {
        let c = verify_session(SECRET, JOSE_SESSION).unwrap();
        assert_eq!(c.user_id, "user-abc");
        assert_eq!(c.github_login.as_deref(), Some("octo"));
        assert_eq!(c.iat, Some(1_700_000_000));
    }

    #[test]
    fn our_token_is_byte_identical_to_jose() {
        // Same claims, same key order, same header: jose would produce exactly this token.
        let t = sign_map(SECRET, session_map("user-abc", Some("octo"), 1_700_000_000, 4_000_000_000));
        assert_eq!(t, JOSE_SESSION);
    }

    #[test]
    fn our_tokens_round_trip() {
        let t = sign_session(SECRET, "u1", None, SESSION_TTL_SECS);
        let c = verify_session(SECRET, &t).unwrap();
        assert_eq!((c.user_id.as_str(), c.github_login), ("u1", None));
        let iat = c.iat.unwrap();
        assert!((now_secs() - iat).abs() <= 2);
        assert!(verify_session("other-secret", &t).is_none());
        let g = sign_session(SECRET, "u1", Some("x"), GUEST_TTL_SECS);
        assert_eq!(verify_session(SECRET, &g).unwrap().github_login.as_deref(), Some("x"));
        let ct = sign_connect(SECRET, "u1", "st");
        assert_eq!(verify_connect(SECRET, &ct), Some(("u1".into(), "st".into())));
    }

    #[test]
    fn session_claims_carry_exp_and_token_id_is_stable() {
        let t = sign_session(SECRET, "u", None, 3600);
        let c = verify_session(SECRET, &t).unwrap();
        assert_eq!(c.exp, Some(c.iat.unwrap() + 3600));
        let id = token_id(&t);
        assert_eq!(id.len(), 32);
        assert!(id.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')));
        assert_eq!(id, token_id(&t));
        assert_ne!(id, token_id(&sign_session(SECRET, "other", None, 3600)));
    }

    #[test]
    fn connect_and_session_tokens_are_not_interchangeable() {
        assert!(verify_session(SECRET, JOSE_CONNECT).is_none());
        assert_eq!(verify_connect(SECRET, JOSE_CONNECT), Some(("user-abc".into(), "st1".into())));
        assert!(verify_connect(SECRET, JOSE_SESSION).is_none());
        assert!(verify_session(SECRET, &sign_connect(SECRET, "u", "s")).is_none());
    }

    #[test]
    fn expired_and_null_purpose_tokens_are_refused() {
        assert!(verify_session(SECRET, JOSE_EXPIRED).is_none());
        assert!(verify_session(SECRET, JOSE_NULL_PURPOSE).is_none());
        assert!(verify_session(SECRET, "garbage").is_none());
        let t = sign_map(SECRET, session_map("u", None, now_secs() - 10, now_secs()));
        assert!(verify_session(SECRET, &t).is_none());
        let t = sign_map(SECRET, session_map("", None, now_secs(), now_secs() + 100));
        assert!(verify_session(SECRET, &t).is_none());
    }
}
