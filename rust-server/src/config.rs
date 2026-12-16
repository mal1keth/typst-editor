//! Process configuration, read once at start-up (D-022). Nothing else reads the environment.

use std::path::PathBuf;
use std::time::Duration;

const DEV_FALLBACK_SECRET: &str = "dev-secret-change-in-production";
/// Placeholder values that have shipped in this repo; never valid in production.
const KNOWN_DEFAULT_SECRETS: [&str; 2] = [DEV_FALLBACK_SECRET, "change-me-in-production"];

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("{0}")]
    Invalid(String),
}

#[derive(Debug, Clone)]
pub struct Config {
    pub port: u16,
    pub is_production: bool,
    pub jwt_secret: String,
    pub data_dir: PathBuf,
    pub base_url: String,
    pub cors_origin: String,
    pub github_client_id: String,
    pub github_client_secret: String,
    pub github_oauth_url: String,
    pub github_api_url: String,
    pub web_dist: PathBuf,
    pub templates_dir: PathBuf,
    pub typst_font_dir: PathBuf,
    pub template_owner_github_login: Option<String>,
    pub typst_bin: String,
    pub guest_cleanup_first_run: Duration,
    pub guest_cleanup_interval: Duration,
    pub thumbnail_timeout: Duration,
    pub thumbnail_debounce: Duration,
    pub yjs_save_debounce: Duration,
    pub yjs_gc: Duration,
}

/// Decide which JWT secret to use (apps/server/src/lib/jwt.ts). In production a real secret
/// is required: missing, blank, or a known placeholder value is an error.
pub fn resolve_jwt_secret(is_production: bool, value: Option<&str>) -> Result<String, ConfigError> {
    let value = value.unwrap_or("");
    if is_production {
        if value.trim().is_empty() {
            return Err(ConfigError::Invalid(
                "JWT_SECRET must be set to a strong random value when NODE_ENV=production".into(),
            ));
        }
        if KNOWN_DEFAULT_SECRETS.contains(&value.trim()) {
            return Err(ConfigError::Invalid(
                "JWT_SECRET is set to a known placeholder value; set a strong random secret when NODE_ENV=production"
                    .into(),
            ));
        }
        return Ok(value.to_string());
    }
    Ok(if value.is_empty() { DEV_FALLBACK_SECRET.to_string() } else { value.to_string() })
}

/// The PORT the server listens on (also used by `--healthcheck`): leading digits, else 3000.
pub fn parse_port(raw: Option<&str>) -> u16 {
    let digits: String = raw
        .unwrap_or("")
        .trim_start()
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    digits.parse::<u16>().ok().filter(|p| *p != 0).unwrap_or(3000)
}

impl Config {
    pub fn from_env() -> Result<Config, ConfigError> {
        Config::from_lookup(|name| std::env::var(name).ok())
    }

    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Result<Config, ConfigError> {
        let text = |name: &str, default: &str| -> String {
            get(name).filter(|v| !v.is_empty()).unwrap_or_else(|| default.to_string())
        };
        // Like apps/server/src/lib/env.ts envInt: all ASCII digits after trimming, else the default.
        let int_ms = |name: &str, default: u64| -> Duration {
            let ms = get(name)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()))
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(default);
            Duration::from_millis(ms)
        };
        // Like envUrl: trailing slashes removed, unset or empty -> default.
        let url = |name: &str, default: &str| -> String {
            match get(name).filter(|v| !v.is_empty()) {
                Some(v) => v.trim_end_matches('/').to_string(),
                None => default.to_string(),
            }
        };
        // Like path.resolve(process.cwd(), raw).
        let path = |name: &str, default: &str| -> Result<PathBuf, ConfigError> {
            let raw = text(name, default);
            std::path::absolute(&raw)
                .map_err(|e| ConfigError::Invalid(format!("cannot resolve {name} ({raw}): {e}")))
        };

        let is_production = get("NODE_ENV").as_deref() == Some("production");
        let jwt_secret = resolve_jwt_secret(is_production, get("JWT_SECRET").as_deref())?;

        Ok(Config {
            port: parse_port(get("PORT").as_deref()),
            is_production,
            jwt_secret,
            data_dir: path("DATA_DIR", "data")?,
            base_url: text("BASE_URL", "http://localhost:5173"),
            cors_origin: text("CORS_ORIGIN", "http://localhost:5173"),
            github_client_id: text("GITHUB_CLIENT_ID", ""),
            github_client_secret: text("GITHUB_CLIENT_SECRET", ""),
            github_oauth_url: url("GITHUB_OAUTH_URL", "https://github.com"),
            github_api_url: url("GITHUB_API_URL", "https://api.github.com"),
            web_dist: path("WEB_DIST", "../web/dist")?,
            templates_dir: path("TEMPLATES_DIR", "../../templates")?,
            typst_font_dir: path("TYPST_FONT_DIR", "../web/public/fonts/typst")?,
            template_owner_github_login: get("TEMPLATE_OWNER_GITHUB_LOGIN").filter(|v| !v.is_empty()),
            typst_bin: text("TYPST_BIN", "typst"),
            guest_cleanup_first_run: int_ms("GUEST_CLEANUP_FIRST_RUN_MS", 300_000),
            guest_cleanup_interval: int_ms("GUEST_CLEANUP_INTERVAL_MS", 86_400_000),
            thumbnail_timeout: int_ms("THUMBNAIL_TIMEOUT_MS", 20_000),
            thumbnail_debounce: int_ms("THUMBNAIL_DEBOUNCE_MS", 30_000),
            yjs_save_debounce: int_ms("YJS_SAVE_DEBOUNCE_MS", 5_000),
            yjs_gc: int_ms("YJS_GC_MS", 60_000),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn cfg(pairs: &[(&str, &str)]) -> Result<Config, ConfigError> {
        let map: HashMap<String, String> =
            pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        Config::from_lookup(move |k| map.get(k).cloned())
    }
    fn prod(secret: Option<&str>) -> Result<Config, ConfigError> {
        match secret {
            Some(s) => cfg(&[("NODE_ENV", "production"), ("JWT_SECRET", s)]),
            None => cfg(&[("NODE_ENV", "production")]),
        }
    }
    fn msg(r: Result<Config, ConfigError>) -> String {
        r.err().map(|e| e.to_string()).unwrap_or_default()
    }

    #[test]
    fn production_requires_secret() {
        assert!(msg(prod(None)).contains("JWT_SECRET"));
        assert!(msg(prod(Some(""))).contains("JWT_SECRET"));
        assert!(msg(prod(Some("   "))).contains("JWT_SECRET"));
        assert_eq!(
            msg(prod(None)),
            "JWT_SECRET must be set to a strong random value when NODE_ENV=production"
        );
    }

    #[test]
    fn production_rejects_known_defaults() {
        for known in ["dev-secret-change-in-production", "change-me-in-production"] {
            assert_eq!(
                msg(prod(Some(known))),
                "JWT_SECRET is set to a known placeholder value; set a strong random secret when NODE_ENV=production"
            );
        }
    }

    #[test]
    fn production_accepts_real_secret() {
        let c = prod(Some("a-long-random-production-secret")).unwrap();
        assert_eq!(c.jwt_secret, "a-long-random-production-secret");
        assert!(c.is_production);
    }

    #[test]
    fn dev_falls_back_and_uses_given_secret() {
        assert_eq!(cfg(&[("NODE_ENV", "development")]).unwrap().jwt_secret, "dev-secret-change-in-production");
        assert_eq!(cfg(&[]).unwrap().jwt_secret, "dev-secret-change-in-production");
        assert_eq!(
            cfg(&[("NODE_ENV", "development"), ("JWT_SECRET", "x")]).unwrap().jwt_secret,
            "x"
        );
    }

    #[test]
    fn defaults() {
        let c = cfg(&[]).unwrap();
        assert_eq!(c.port, 3000);
        assert!(!c.is_production);
        assert_eq!(c.base_url, "http://localhost:5173");
        assert_eq!(c.cors_origin, "http://localhost:5173");
        assert_eq!(c.github_client_id, "");
        assert_eq!(c.github_oauth_url, "https://github.com");
        assert_eq!(c.github_api_url, "https://api.github.com");
        assert_eq!(c.typst_bin, "typst");
        assert_eq!(c.template_owner_github_login, None);
        assert_eq!(c.guest_cleanup_first_run, Duration::from_millis(300_000));
        assert_eq!(c.guest_cleanup_interval, Duration::from_millis(86_400_000));
        assert_eq!(c.thumbnail_timeout, Duration::from_millis(20_000));
        assert_eq!(c.thumbnail_debounce, Duration::from_millis(30_000));
        assert_eq!(c.yjs_save_debounce, Duration::from_millis(5_000));
        assert_eq!(c.yjs_gc, Duration::from_millis(60_000));
        let cwd = std::env::current_dir().unwrap();
        assert_eq!(c.data_dir, cwd.join("data"));
        assert!(c.web_dist.is_absolute() && c.web_dist.ends_with("../web/dist"));
        assert!(c.templates_dir.ends_with("../../templates"));
        assert!(c.typst_font_dir.ends_with("../web/public/fonts/typst"));
    }

    #[test]
    fn env_int_parsing() {
        let d = |k: &str, v: &str| cfg(&[(k, v)]).unwrap();
        assert_eq!(d("THUMBNAIL_TIMEOUT_MS", " 150 ").thumbnail_timeout, Duration::from_millis(150));
        assert_eq!(d("THUMBNAIL_TIMEOUT_MS", "0").thumbnail_timeout, Duration::ZERO);
        for bad in ["", "abc", "-5", "1.5", "12ms", "1e3"] {
            assert_eq!(d("THUMBNAIL_TIMEOUT_MS", bad).thumbnail_timeout, Duration::from_millis(20_000), "{bad}");
        }
        assert_eq!(d("YJS_GC_MS", "7").yjs_gc, Duration::from_millis(7));
        assert_eq!(d("GUEST_CLEANUP_FIRST_RUN_MS", "9").guest_cleanup_first_run, Duration::from_millis(9));
    }

    #[test]
    fn env_url_parsing() {
        let c = cfg(&[("GITHUB_OAUTH_URL", "http://127.0.0.1:9///"), ("GITHUB_API_URL", "http://x/api/")]).unwrap();
        assert_eq!(c.github_oauth_url, "http://127.0.0.1:9");
        assert_eq!(c.github_api_url, "http://x/api");
        let c = cfg(&[("GITHUB_OAUTH_URL", ""), ("GITHUB_API_URL", "")]).unwrap();
        assert_eq!(c.github_oauth_url, "https://github.com");
        assert_eq!(c.github_api_url, "https://api.github.com");
    }

    #[test]
    fn port_data_dir_and_owner() {
        let c = cfg(&[("PORT", "8081"), ("DATA_DIR", "/tmp/xyz"), ("TEMPLATE_OWNER_GITHUB_LOGIN", "me")]).unwrap();
        assert_eq!(c.port, 8081);
        assert_eq!(c.data_dir, PathBuf::from("/tmp/xyz"));
        assert_eq!(c.template_owner_github_login.as_deref(), Some("me"));
        assert_eq!(parse_port(Some("8080abc")), 8080);
        assert_eq!(parse_port(Some("nope")), 3000);
        assert_eq!(parse_port(None), 3000);
        let c = cfg(&[("TEMPLATE_OWNER_GITHUB_LOGIN", "")]).unwrap();
        assert_eq!(c.template_owner_github_login, None);
    }
}
