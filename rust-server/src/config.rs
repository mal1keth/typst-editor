//! Process configuration, read once at start-up (D-022). Nothing else reads the environment.

use std::ffi::OsString;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

const DEV_FALLBACK_SECRET: &str = "dev-secret-change-in-production";
/// Placeholder values that have shipped in this repo; never valid in production.
const KNOWN_DEFAULT_SECRETS: [&str; 2] = [DEV_FALLBACK_SECRET, "change-me-in-production"];

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("{0}")]
    Invalid(String),
}

/// What a v2 update frame charges the session and identity budgets (`YJS_V2_CHARGE`, D-068.3).
/// The process-wide budget is charged the whole frame either way.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum V2Charge {
    /// `reduced` (default): reduce + estimate + apply, not the JSON parse and scan every honest
    /// whole-state frame pays; a frame with nothing new after reduction is charged in full.
    Reduced,
    /// `full`: parse + scan + reduce + estimate + apply (Phase C's strict posture).
    Full,
}

impl V2Charge {
    /// `reduced` or `full` after trimming; unset or empty is the default. Anything else is
    /// `None` (the caller warns and uses the default, as bad integers fall back).
    pub fn parse(value: Option<&str>) -> Option<V2Charge> {
        match value.map(js_trim) {
            None | Some("") | Some("reduced") => Some(V2Charge::Reduced),
            Some("full") => Some(V2Charge::Full),
            Some(_) => None,
        }
    }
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
    /// `ACCESS_SWEEP_MS` (D-405): how often the access sweeper runs; default 15000.
    pub access_sweep_ms: u64,
    pub thumbnail_timeout: Duration,
    pub thumbnail_debounce: Duration,
    pub yjs_save_debounce: Duration,
    pub yjs_gc: Duration,
    /// H5 (D-121.5): peers whose X-Real-IP is believed (`TRUSTED_PROXIES`).
    pub trusted_proxies: crate::security::rate_limit::TrustedProxies,
    /// C3's restore window (`YJS_RESTORE_WINDOW_MS`, D-055).
    pub yjs_restore_window: Duration,
    /// S1/S2's queued-bytes limit (`YJS_SYNC_BUFFER_BYTES`, D-055).
    pub yjs_sync_buffer_bytes: u64,
    /// The live documents' memory budget (`YJS_MEMORY_BUDGET_MB`, D-058.4; default 1536, D-068.2).
    pub yjs_memory_budget_mb: u64,
    /// The apply deadline (`YJS_APPLY_DEADLINE_MS`, D-082.1; default 600 ms, was 2,000 under D-068.1). Feeds
    /// `Limits::apply_deadline`.
    pub yjs_apply_deadline: Duration,
    /// What a v2 update frame charges the session and identity budgets (`YJS_V2_CHARGE`, D-068.3).
    pub yjs_v2_charge: V2Charge,
    /// Small apply-process slots as configured; 0 = auto, see [Config::apply_workers] (D-058.4).
    pub yjs_apply_workers: usize,
    /// `YJS_PROCESS_BUDGET_CORES` (D-070): 0 means auto (`available_parallelism`).
    pub yjs_process_budget_cores: usize,
    /// In-flight frame caps and the awareness bucket (D-080, D-090). Feed `Limits::defaults`.
    pub yjs_socket_inflight_bytes: u64,
    pub yjs_doc_inflight_bytes: u64,
    pub yjs_process_inflight_bytes: u64,
    pub yjs_awareness_burst_bytes: u64,
    pub yjs_awareness_refill_bytes: u64,
    /// D-094 (amended for NAT): the per-client-IP reader connect bucket (`YJS_READER_IP_BURST`,
    /// default 120; `YJS_READER_IP_REFILL_PER_S`, default 3) and the reader pool's share of the
    /// process bucket in percent (`YJS_READER_POOL_PCT`, default 25, at most 100). Integers >= 1
    /// (D-022/D-090). Feed `Limits::reader_*`.
    pub yjs_reader_ip_burst: u64,
    pub yjs_reader_ip_refill_per_s: u64,
    pub yjs_reader_pool_pct: u64,
    /// D-093.2: `YJS_LARGE_FRAME_MS`, the predicted apply (ms at 1×) above which a frame goes to the
    /// LARGE apply process (default 25; an integer >= 1, D-022/D-090). Feeds `Limits::large_frame_ms`.
    pub yjs_large_frame_ms: u64,
    /// Round-4 limits (D-101..D-123, L0): each an integer >= 1 by D-022/D-090 (bad or 0 warns and
    /// keeps the default). Defaults are the former constants. Feed `Limits::defaults` (WS) or the route (HTTP).
    /// `YJS_READER_MAX_MESSAGE_BYTES` (D-101); default 256 * 1024.
    pub yjs_reader_max_message_bytes: usize,
    /// `YJS_WS_READ_BUFFER_BYTES` (D-102); default 16 * 1024.
    pub yjs_ws_read_buffer_bytes: usize,
    /// `YJS_WS_FRAGMENT_BYTES` (D-102); default 32 * 1024.
    pub yjs_ws_fragment_bytes: usize,
    /// `YJS_SOCKET_OVERHEAD_BYTES` (D-102); default 48 * 1024.
    pub yjs_socket_overhead_bytes: u64,
    /// `YJS_PARTIAL_FREE_BYTES` (D-101); default 64 * 1024.
    pub yjs_partial_free_bytes: u64,
    /// `YJS_PARTIAL_BUDGET_BYTES` (D-101); default 256 * 1024 * 1024.
    pub yjs_partial_budget_bytes: u64,
    /// `YJS_PARTIAL_IP_BYTES` (D-121.2c); default 16 * 1024 * 1024.
    pub yjs_partial_ip_bytes: u64,
    /// `YJS_STALL_MIN_BYTES` (D-101/D-102); default 16 * 1024.
    pub yjs_stall_min_bytes: u64,
    /// `YJS_STALL_MS` (D-101/D-102); default 30000.
    pub yjs_stall_ms: Duration,
    /// `YJS_PARTIAL_MAX_MS` (D-121.2a); default 120000.
    pub yjs_partial_max_ms: Duration,
    /// `YJS_PARTIAL_EVICT_AGE_MS` (D-121.2b); default 2000.
    pub yjs_partial_evict_age_ms: Duration,
    /// `YJS_PARTIAL_PROGRESS_FLOOR_BYTES_PER_S` (D-134.1); default 32 * 1024.
    pub yjs_partial_progress_floor_bytes_per_s: u64,
    /// `YJS_MAX_SOCKETS_PER_IP` (D-104); default 256.
    pub yjs_max_sockets_per_ip: usize,
    /// `YJS_MAX_SOCKETS_PER_IDENTITY` (D-104); default 64.
    pub yjs_max_sockets_per_identity: usize,
    /// `YJS_MAX_SOCKETS_PER_PROJECT` (D-104); default 1000.
    pub yjs_max_sockets_per_project: usize,
    /// `YJS_READER_MISSING_DOCS` (D-104); default 4.
    pub yjs_reader_missing_docs: usize,
    /// `YJS_WRITER_MISSING_DOCS` (D-116); default 16.
    pub yjs_writer_missing_docs: usize,
    /// `YJS_MAX_DOCS_PER_IDENTITY` (D-104); default 64.
    pub yjs_max_docs_per_identity: usize,
    /// `YJS_MAX_DOCS_PER_SHARED_IDENTITY` (D-104); default 256.
    pub yjs_max_docs_per_shared_identity: usize,
    /// `YJS_MAX_LIVE_DOCS` (D-104); default 2000.
    pub yjs_max_live_docs: usize,
    /// `YJS_DOC_OVERHEAD_BYTES` (D-104); default 64 * 1024.
    pub yjs_doc_overhead_bytes: u64,
    /// `YJS_DOC_FAIR_SHARE_DIV` (D-116); default 8.
    pub yjs_doc_fair_share_div: usize,
    /// `YJS_DOC_HEADROOM_PCT` (D-116); default 90.
    pub yjs_doc_headroom_pct: u64,
    /// `YJS_DOC_LIGHT_USER_DOCS` (D-116); default 8.
    pub yjs_doc_light_user_docs: usize,
    /// `YJS_PRESENCE_COALESCE_ABOVE` (D-105); default 32.
    pub yjs_presence_coalesce_above: usize,
    /// `YJS_PRESENCE_FLUSH_MS` (D-105); default 250.
    pub yjs_presence_flush_ms: Duration,
    /// `YJS_INFLIGHT_LEDGER_WEIGHT` (D-117.1); default 8.
    pub yjs_inflight_ledger_weight: u64,
    /// `YJS_HISTORY_QUEUE_MAX` (D-108.2); default 64.
    pub yjs_history_queue_max: usize,
    /// `YJS_HISTORY_QUEUE_MAX_BYTES` (D-135); default 64 MiB.
    pub yjs_history_queue_max_bytes: usize,
    /// `YJS_HISTORY_PROCESS_MAX_BYTES` (D-209); default 128 MiB.
    pub yjs_history_process_max_bytes: usize,
    /// `YJS_TRIM_RELEASE_BYTES` (D-123); default 64 * 1024 * 1024.
    pub yjs_trim_release_bytes: u64,
    /// `YJS_TRIM_CHECK_MS` (D-221): how often the main process checks whether to trim; default 10000.
    pub yjs_trim_check_ms: Duration,
    /// `YJS_BINARY_FRAME_FACTOR` (D-216, D-222): the ledger charge factor of a binary frame; default 4.
    pub yjs_binary_frame_factor: u64,
    /// `YJS_SHED_LAG_MS` (D-220): lag-shedding threshold in ms; 0 (default) is off.
    pub yjs_shed_lag_ms: u64,
    /// `SHARE_LINK_MINT_PER_HOUR` (D-107); default 60.
    pub share_link_mint_per_hour: u32,
    /// `SHARE_LINK_MINT_PER_DAY` (D-107); default 500.
    pub share_link_mint_per_day: u32,
    /// `SHARE_LINK_MAX_ACTIVE` (D-107); default 100.
    pub share_link_max_active: u32,
    /// Rust-only test hook (`YJS_TEST_LIMITS`): comma-separated `field=value` overrides of
    /// `ws::limits::Limits`, applied by `Limits::from_config`. Default "".
    pub yjs_test_limits: String,
    /// `ACCOUNT_QUOTA_MB` (D-440): disk space all projects of one account may use, in MiB; 0 = off. Default 1024.
    pub account_quota_mb: u64,
    /// `MIN_FREE_DISK_MB` (D-440): writes that grow an account are refused while the data volume has less free
    /// space than this, in MiB; 0 = off. Default 256.
    pub min_free_disk_mb: u64,
    /// `HISTORY_PROJECT_MAX_MB` (D-443.2): edit-history budget of a registered account's project, in MiB; 0 = no pruning. Default 64.
    pub history_project_max_mb: u64,
    /// `HISTORY_GUEST_PROJECT_MAX_MB` (D-443.2): edit-history budget of a guest-owned project, in MiB; 0 = no pruning. Default 5.
    pub history_guest_project_max_mb: u64,
    /// `ACCOUNT_MAX_PROJECTS` (D-443.4): projects a registered account may own (templates not counted); 0 = off. Default 200.
    pub account_max_projects: u64,
    /// `QUOTA_LAND_WITHIN_MS` (D-446.9): how long a passed growing write counts as pending in the quota, in ms;
    /// values below 100 become 100. Default 30000.
    pub quota_land_within_ms: u64,
    /// `RECOVERY_OWNER_MAX_MB` (D-448.1): recovery-file bytes one account may keep under `DATA_DIR/recovery`, in MiB;
    /// 0 = no cap. Default 64.
    pub recovery_owner_max_mb: u64,
}

use crate::http::json::{is_js_space, js_trim};

/// Decide which JWT secret to use (apps/server/src/lib/jwt.ts). In production a real secret
/// is required: missing, blank, or a known placeholder value is an error.
pub fn resolve_jwt_secret(is_production: bool, value: Option<&str>) -> Result<String, ConfigError> {
    let value = value.unwrap_or("");
    if is_production {
        if js_trim(value).is_empty() {
            return Err(ConfigError::Invalid(
                "JWT_SECRET must be set to a strong random value when NODE_ENV=production".into(),
            ));
        }
        if KNOWN_DEFAULT_SECRETS.contains(&js_trim(value)) {
            return Err(ConfigError::Invalid(
                "JWT_SECRET is set to a known placeholder value; set a strong random secret when NODE_ENV=production"
                    .into(),
            ));
        }
        return Ok(value.to_string());
    }
    Ok(if value.is_empty() { DEV_FALLBACK_SECRET.to_string() } else { value.to_string() })
}

/// PORT like Node's `parseInt(process.env.PORT || "3000")`: unset or empty is 3000, else strict.
/// Used by the server and by `--healthcheck`.
pub fn port_from_env(raw: Option<&str>) -> Result<u16, ConfigError> {
    match raw {
        None | Some("") => Ok(3000),
        Some(r) => parse_port_strict(r),
    }
}

const PORT_ERROR: &str = "PORT must be a number between 0 and 65535";

/// Parse PORT like Node's `parseInt(raw, 10)`: leading whitespace, optional sign, leading
/// decimal digits, the rest ignored. NaN or outside 0..=65535 is an error.
pub fn parse_port_strict(raw: &str) -> Result<u16, ConfigError> {
    let err = || ConfigError::Invalid(PORT_ERROR.into());
    let rest = raw.trim_start_matches(is_js_space);
    let (negative, rest) = match rest.as_bytes().first() {
        Some(b'-') => (true, &rest[1..]),
        Some(b'+') => (false, &rest[1..]),
        _ => (false, rest),
    };
    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
    if digits.is_empty() {
        return Err(err());
    }
    let n: u64 = digits.parse().map_err(|_| err())?;
    if n == 0 {
        return Ok(0);
    }
    if negative {
        return Err(err());
    }
    u16::try_from(n).map_err(|_| err())
}

/// Every variable `from_lookup` reads.
const ENV_NAMES: [&str; 84] = [
    "PORT", "NODE_ENV", "JWT_SECRET", "DATA_DIR", "BASE_URL", "CORS_ORIGIN", "GITHUB_CLIENT_ID",
    "GITHUB_CLIENT_SECRET", "GITHUB_OAUTH_URL", "GITHUB_API_URL", "WEB_DIST", "TEMPLATES_DIR",
    "TYPST_FONT_DIR", "TEMPLATE_OWNER_GITHUB_LOGIN", "TYPST_BIN", "GUEST_CLEANUP_FIRST_RUN_MS",
    "GUEST_CLEANUP_INTERVAL_MS", "THUMBNAIL_TIMEOUT_MS",
    "THUMBNAIL_DEBOUNCE_MS", "YJS_SAVE_DEBOUNCE_MS", "YJS_GC_MS", "YJS_RESTORE_WINDOW_MS",
    "YJS_SYNC_BUFFER_BYTES", "YJS_MEMORY_BUDGET_MB", "YJS_APPLY_WORKERS",
    "YJS_APPLY_DEADLINE_MS", "YJS_V2_CHARGE", "YJS_PROCESS_BUDGET_CORES", "YJS_TEST_LIMITS",
    "YJS_SOCKET_INFLIGHT_BYTES", "YJS_DOC_INFLIGHT_BYTES", "YJS_PROCESS_INFLIGHT_BYTES",
    "YJS_AWARENESS_BURST_BYTES", "YJS_AWARENESS_REFILL_BYTES",
    "YJS_READER_IP_BURST", "YJS_READER_IP_REFILL_PER_S", "YJS_READER_POOL_PCT",
    "YJS_LARGE_FRAME_MS", "TRUSTED_PROXIES",
    "YJS_READER_MAX_MESSAGE_BYTES",
    "YJS_WS_READ_BUFFER_BYTES",
    "YJS_WS_FRAGMENT_BYTES",
    "YJS_SOCKET_OVERHEAD_BYTES",
    "YJS_PARTIAL_FREE_BYTES",
    "YJS_PARTIAL_BUDGET_BYTES",
    "YJS_PARTIAL_IP_BYTES",
    "YJS_STALL_MIN_BYTES",
    "YJS_STALL_MS",
    "YJS_PARTIAL_MAX_MS",
    "YJS_PARTIAL_EVICT_AGE_MS",
    "YJS_PARTIAL_PROGRESS_FLOOR_BYTES_PER_S",
    "YJS_MAX_SOCKETS_PER_IP",
    "YJS_MAX_SOCKETS_PER_IDENTITY",
    "YJS_MAX_SOCKETS_PER_PROJECT",
    "YJS_READER_MISSING_DOCS",
    "YJS_WRITER_MISSING_DOCS",
    "YJS_MAX_DOCS_PER_IDENTITY",
    "YJS_MAX_DOCS_PER_SHARED_IDENTITY",
    "YJS_MAX_LIVE_DOCS",
    "YJS_DOC_OVERHEAD_BYTES",
    "YJS_DOC_FAIR_SHARE_DIV",
    "YJS_DOC_HEADROOM_PCT",
    "YJS_DOC_LIGHT_USER_DOCS",
    "YJS_PRESENCE_COALESCE_ABOVE",
    "YJS_PRESENCE_FLUSH_MS",
    "YJS_INFLIGHT_LEDGER_WEIGHT",
    "YJS_HISTORY_QUEUE_MAX",
    "YJS_HISTORY_QUEUE_MAX_BYTES",
    "YJS_HISTORY_PROCESS_MAX_BYTES",
    "YJS_TRIM_RELEASE_BYTES",
    "SHARE_LINK_MINT_PER_HOUR",
    "SHARE_LINK_MINT_PER_DAY",
    "SHARE_LINK_MAX_ACTIVE",
    "ACCESS_SWEEP_MS",
    "YJS_TRIM_CHECK_MS",
    "YJS_BINARY_FRAME_FACTOR",
    "YJS_SHED_LAG_MS",
    "ACCOUNT_QUOTA_MB",
    "MIN_FREE_DISK_MB",
    "HISTORY_PROJECT_MAX_MB",
    "HISTORY_GUEST_PROJECT_MAX_MB",
    "ACCOUNT_MAX_PROJECTS",
    "QUOTA_LAND_WITHIN_MS",
    "RECOVERY_OWNER_MAX_MB",
];

/// `YJS_APPLY_WORKERS=0` (auto): min(2, cores - 1), at least 1 (D-058.4).
pub fn auto_apply_workers(cores: usize) -> usize {
    cores.saturating_sub(1).clamp(1, 2)
}

/// A variable that is set but not valid UTF-8 is a config error naming it.
fn check_utf8(get_os: impl Fn(&str) -> Option<OsString>) -> Result<(), ConfigError> {
    for name in ENV_NAMES.iter() {
        if let Some(v) = get_os(name) {
            if v.to_str().is_none() {
                return Err(ConfigError::Invalid(format!("{name} is not valid UTF-8")));
            }
        }
    }
    Ok(())
}

/// Like Node's `path.resolve(cwd, raw)`: absolute, then lexically normalised.
fn resolve_path(cwd: &Path, raw: &str) -> PathBuf {
    let joined = cwd.join(raw); // an absolute `raw` replaces cwd
    let mut out = PathBuf::from("/");
    for comp in joined.components() {
        match comp {
            Component::Normal(seg) => out.push(seg),
            Component::ParentDir => {
                out.pop();
            }
            _ => {}
        }
    }
    out
}

/// D-431: CORS_ORIGIN as browsers send `Origin`. Node compares the raw value, so a trailing slash never matched.
pub fn normalize_origin(raw: &str) -> String {
    let t = raw.trim().trim_end_matches('/');
    if t.is_empty() {
        return "http://localhost:5173".to_string();
    }
    if t == "*" {
        return "*".to_string();
    }
    if let Ok(url) = reqwest::Url::parse(t) {
        if (url.scheme() == "http" || url.scheme() == "https")
            && url.username().is_empty()
            && url.password().is_none()
            && url.path() == "/"
            && url.query().is_none()
            && url.fragment().is_none()
        {
            return url.origin().ascii_serialization();
        }
    }
    tracing::warn!("CORS_ORIGIN={raw:?} is not an origin like https://host[:port]; browsers' Origin headers will not match it");
    t.to_string()
}

impl Config {
    pub fn from_env() -> Result<Config, ConfigError> {
        check_utf8(|name| std::env::var_os(name))?;
        Config::from_lookup(|name| std::env::var_os(name).and_then(|v| v.into_string().ok()))
    }

    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Result<Config, ConfigError> {
        let text = |name: &str, default: &str| -> String {
            get(name).filter(|v| !v.is_empty()).unwrap_or_else(|| default.to_string())
        };
        // Like apps/server/src/lib/env.ts envInt: all ASCII digits after trimming, else the default.
        let int = |name: &str, default: u64| -> u64 {
            get(name)
                .map(|v| js_trim(&v).to_string())
                .filter(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()))
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(default)
        };
        // D-090: an integer >= 1 by D-022's rules; unset is the default, 0 or invalid warns and is the default.
        let int_pos = |name: &str, default: u64| -> u64 {
            match get(name) {
                None => default,
                Some(raw) => match int(name, 0) {
                    0 => {
                        tracing::warn!("{name}={raw:?} is not an integer >= 1; using {default}");
                        default
                    }
                    n => n,
                },
            }
        };
        let int_usize = |name: &str, default: usize| -> usize {
            usize::try_from(int_pos(name, default as u64)).unwrap_or(usize::MAX)
        };
        let int_ms = |name: &str, default: u64| -> Duration { Duration::from_millis(int(name, default)) };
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
            let cwd = std::env::current_dir()
                .map_err(|e| ConfigError::Invalid(format!("cannot resolve {name} ({raw}): {e}")))?;
            Ok(resolve_path(&cwd, &raw))
        };

        let is_production = get("NODE_ENV").as_deref() == Some("production");
        let v2_charge_raw = get("YJS_V2_CHARGE");
        let yjs_v2_charge = V2Charge::parse(v2_charge_raw.as_deref()).unwrap_or_else(|| {
            tracing::warn!(
                "YJS_V2_CHARGE={:?} is not \"reduced\" or \"full\"; using \"reduced\"",
                v2_charge_raw.as_deref().unwrap_or_default()
            );
            V2Charge::Reduced
        });
        // D-070: an integer >= 1 by D-022's rules; anything else warns and means auto (0).
        let cores_raw = get("YJS_PROCESS_BUDGET_CORES");
        let yjs_process_budget_cores = match cores_raw.as_deref() {
            None => 0,
            Some(raw) => {
                let t = js_trim(raw);
                match t.bytes().all(|b| b.is_ascii_digit()).then(|| t.parse::<usize>().ok()).flatten() {
                    Some(n) if n >= 1 => n,
                    _ => {
                        tracing::warn!(
                            "YJS_PROCESS_BUDGET_CORES={raw:?} is not an integer >= 1; using the machine's cores"
                        );
                        0
                    }
                }
            }
        };
        let jwt_secret = resolve_jwt_secret(is_production, get("JWT_SECRET").as_deref())?;

        Ok(Config {
            port: port_from_env(get("PORT").as_deref())?,
            is_production,
            jwt_secret,
            data_dir: path("DATA_DIR", "data")?,
            base_url: text("BASE_URL", "http://localhost:5173"),
            cors_origin: normalize_origin(&text("CORS_ORIGIN", "http://localhost:5173")),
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
            access_sweep_ms: int_pos("ACCESS_SWEEP_MS", 15_000),
            thumbnail_timeout: int_ms("THUMBNAIL_TIMEOUT_MS", 20_000),
            thumbnail_debounce: int_ms("THUMBNAIL_DEBOUNCE_MS", 30_000),
            yjs_save_debounce: int_ms("YJS_SAVE_DEBOUNCE_MS", 5_000),
            yjs_gc: int_ms("YJS_GC_MS", 60_000),
            trusted_proxies: crate::security::rate_limit::TrustedProxies::parse(
                &get("TRUSTED_PROXIES").unwrap_or_else(|| crate::security::rate_limit::TrustedProxies::DEFAULT.to_string()),
            )
            .map_err(ConfigError::Invalid)?,
            yjs_restore_window: int_ms("YJS_RESTORE_WINDOW_MS", 10_000),
            yjs_sync_buffer_bytes: int("YJS_SYNC_BUFFER_BYTES", 8_388_608),
            yjs_memory_budget_mb: int("YJS_MEMORY_BUDGET_MB", 1536),
            yjs_apply_workers: usize::try_from(int("YJS_APPLY_WORKERS", 0)).unwrap_or(0),
            yjs_apply_deadline: int_ms("YJS_APPLY_DEADLINE_MS", 600),
            yjs_v2_charge,
            yjs_process_budget_cores,
            yjs_socket_inflight_bytes: int_pos("YJS_SOCKET_INFLIGHT_BYTES", 16 * 1024 * 1024),
            yjs_doc_inflight_bytes: int_pos("YJS_DOC_INFLIGHT_BYTES", 32 * 1024 * 1024),
            yjs_process_inflight_bytes: int_pos("YJS_PROCESS_INFLIGHT_BYTES", 256 * 1024 * 1024),
            yjs_awareness_burst_bytes: int_pos("YJS_AWARENESS_BURST_BYTES", 8 * 1024 * 1024),
            yjs_awareness_refill_bytes: int_pos("YJS_AWARENESS_REFILL_BYTES", 64 * 1024),
            yjs_reader_ip_burst: int_pos("YJS_READER_IP_BURST", 120),
            yjs_reader_ip_refill_per_s: int_pos("YJS_READER_IP_REFILL_PER_S", 3),
            yjs_reader_pool_pct: int_pos("YJS_READER_POOL_PCT", 25).min(100),
            yjs_large_frame_ms: int_pos("YJS_LARGE_FRAME_MS", 25),
            yjs_reader_max_message_bytes: int_usize("YJS_READER_MAX_MESSAGE_BYTES", 256 * 1024),
            yjs_ws_read_buffer_bytes: int_usize("YJS_WS_READ_BUFFER_BYTES", 16 * 1024),
            yjs_ws_fragment_bytes: int_usize("YJS_WS_FRAGMENT_BYTES", 32 * 1024),
            yjs_socket_overhead_bytes: int_pos("YJS_SOCKET_OVERHEAD_BYTES", 48 * 1024),
            yjs_partial_free_bytes: int_pos("YJS_PARTIAL_FREE_BYTES", 64 * 1024),
            yjs_partial_budget_bytes: int_pos("YJS_PARTIAL_BUDGET_BYTES", 256 * 1024 * 1024),
            yjs_partial_ip_bytes: int_pos("YJS_PARTIAL_IP_BYTES", 16 * 1024 * 1024),
            yjs_stall_min_bytes: int_pos("YJS_STALL_MIN_BYTES", 16 * 1024),
            yjs_stall_ms: Duration::from_millis(int_pos("YJS_STALL_MS", 30_000)),
            yjs_partial_max_ms: Duration::from_millis(int_pos("YJS_PARTIAL_MAX_MS", 120_000)),
            yjs_partial_evict_age_ms: Duration::from_millis(int_pos("YJS_PARTIAL_EVICT_AGE_MS", 2_000)),
            yjs_partial_progress_floor_bytes_per_s: int_pos("YJS_PARTIAL_PROGRESS_FLOOR_BYTES_PER_S", 32 * 1024),
            yjs_max_sockets_per_ip: int_usize("YJS_MAX_SOCKETS_PER_IP", 256),
            yjs_max_sockets_per_identity: int_usize("YJS_MAX_SOCKETS_PER_IDENTITY", 64),
            yjs_max_sockets_per_project: int_usize("YJS_MAX_SOCKETS_PER_PROJECT", 1_000),
            yjs_reader_missing_docs: int_usize("YJS_READER_MISSING_DOCS", 4),
            yjs_writer_missing_docs: int_usize("YJS_WRITER_MISSING_DOCS", 16),
            yjs_max_docs_per_identity: int_usize("YJS_MAX_DOCS_PER_IDENTITY", 64),
            yjs_max_docs_per_shared_identity: int_usize("YJS_MAX_DOCS_PER_SHARED_IDENTITY", 256),
            yjs_max_live_docs: int_usize("YJS_MAX_LIVE_DOCS", 2_000),
            yjs_doc_overhead_bytes: int_pos("YJS_DOC_OVERHEAD_BYTES", 64 * 1024),
            yjs_doc_fair_share_div: int_usize("YJS_DOC_FAIR_SHARE_DIV", 8),
            yjs_doc_headroom_pct: int_pos("YJS_DOC_HEADROOM_PCT", 90).min(100),
            yjs_doc_light_user_docs: int_usize("YJS_DOC_LIGHT_USER_DOCS", 8),
            yjs_presence_coalesce_above: int_usize("YJS_PRESENCE_COALESCE_ABOVE", 32),
            yjs_presence_flush_ms: Duration::from_millis(int_pos("YJS_PRESENCE_FLUSH_MS", 250)),
            yjs_inflight_ledger_weight: int_pos("YJS_INFLIGHT_LEDGER_WEIGHT", 8),
            yjs_history_queue_max: int_usize("YJS_HISTORY_QUEUE_MAX", 64),
            yjs_history_queue_max_bytes: int_usize("YJS_HISTORY_QUEUE_MAX_BYTES", 64 * 1024 * 1024),
            yjs_history_process_max_bytes: int_usize("YJS_HISTORY_PROCESS_MAX_BYTES", 128 * 1024 * 1024),
            yjs_trim_release_bytes: int_pos("YJS_TRIM_RELEASE_BYTES", 64 * 1024 * 1024),
            yjs_trim_check_ms: Duration::from_millis(int_pos("YJS_TRIM_CHECK_MS", 10_000)),
            yjs_binary_frame_factor: int_pos("YJS_BINARY_FRAME_FACTOR", 4),
            yjs_shed_lag_ms: int("YJS_SHED_LAG_MS", 0),
            share_link_mint_per_hour: int_pos("SHARE_LINK_MINT_PER_HOUR", 60).min(u64::from(u32::MAX)) as u32,
            share_link_mint_per_day: int_pos("SHARE_LINK_MINT_PER_DAY", 500).min(u64::from(u32::MAX)) as u32,
            share_link_max_active: int_pos("SHARE_LINK_MAX_ACTIVE", 100).min(u64::from(u32::MAX)) as u32,
            yjs_test_limits: get("YJS_TEST_LIMITS").unwrap_or_default(),
            account_quota_mb: int("ACCOUNT_QUOTA_MB", 1024),
            min_free_disk_mb: int("MIN_FREE_DISK_MB", 256),
            history_project_max_mb: int("HISTORY_PROJECT_MAX_MB", 64),
            history_guest_project_max_mb: int("HISTORY_GUEST_PROJECT_MAX_MB", 5),
            account_max_projects: int("ACCOUNT_MAX_PROJECTS", 200),
            quota_land_within_ms: int("QUOTA_LAND_WITHIN_MS", 30_000).max(100),
            recovery_owner_max_mb: int("RECOVERY_OWNER_MAX_MB", 64),
        })
    }

    /// D-070: the multiplier of the process budget, `YJS_PROCESS_BUDGET_CORES` or this machine's cores.
    pub fn process_budget_cores(&self) -> usize {
        match self.yjs_process_budget_cores {
            0 => std::thread::available_parallelism().map_or(1, |n| n.get()),
            n => n,
        }
    }

    /// Small apply-process slots: `YJS_APPLY_WORKERS`, or [auto_apply_workers] of this machine's
    /// cores when it is 0.
    pub fn apply_workers(&self) -> usize {
        match self.yjs_apply_workers {
            0 => auto_apply_workers(std::thread::available_parallelism().map_or(1, |n| n.get())),
            n => n,
        }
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
    #[test]
    fn cors_origin_is_normalised() {
        let cases = [
            ("https://app.example/", "https://app.example"),
            ("https://app.example///", "https://app.example"),
            (" HTTPS://App.Example:443/ ", "https://app.example"),
            ("http://localhost:5173", "http://localhost:5173"),
            ("http://localhost:80/", "http://localhost"),
            ("http://127.0.0.1:3000/", "http://127.0.0.1:3000"),
            ("*", "*"),
            ("/", "http://localhost:5173"),
            ("https://app.example/path/", "https://app.example/path"),
            ("not a url", "not a url"),
        ];
        for (input, expected) in cases {
            assert_eq!(normalize_origin(input), expected, "input {input:?}");
        }
        let c = cfg(&[("CORS_ORIGIN", "https://app.example/")]).unwrap();
        assert_eq!(c.cors_origin, "https://app.example");
        assert_eq!(cfg(&[]).unwrap().cors_origin, "http://localhost:5173");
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
    fn process_budget_cores_parses_by_d022() {
        assert_eq!(cfg(&[]).unwrap().yjs_process_budget_cores, 0);
        assert_eq!(cfg(&[("YJS_PROCESS_BUDGET_CORES", " 6 ")]).unwrap().process_budget_cores(), 6);
        for bad in ["0", "-1", "2.5", "x", "", "1e1"] {
            assert_eq!(cfg(&[("YJS_PROCESS_BUDGET_CORES", bad)]).unwrap().yjs_process_budget_cores, 0, "{bad}");
        }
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
        assert!(c.web_dist.is_absolute());
        assert_eq!(c.web_dist, resolve_path(&cwd, "../web/dist"));
        assert!(!c.web_dist.to_string_lossy().contains(".."));
        assert_eq!(c.templates_dir, resolve_path(&cwd, "../../templates"));
        assert_eq!(c.typst_font_dir, resolve_path(&cwd, "../web/public/fonts/typst"));
    }

    #[test]
    fn env_int_parsing() {
        let d = |k: &str, v: &str| cfg(&[(k, v)]).unwrap();
        assert_eq!(d("THUMBNAIL_TIMEOUT_MS", " 150 ").thumbnail_timeout, Duration::from_millis(150));
        assert_eq!(d("THUMBNAIL_TIMEOUT_MS", "0").thumbnail_timeout, Duration::ZERO);
        assert_eq!(d("YJS_GC_MS", "\u{FEFF}5\u{3000}").yjs_gc, Duration::from_millis(5));
        assert_eq!(d("YJS_GC_MS", "\u{0085}5").yjs_gc, Duration::from_millis(60_000));
        for bad in ["", "abc", "-5", "1.5", "12ms", "1e3"] {
            assert_eq!(d("THUMBNAIL_TIMEOUT_MS", bad).thumbnail_timeout, Duration::from_millis(20_000), "{bad}");
        }
        assert_eq!(d("YJS_GC_MS", "7").yjs_gc, Duration::from_millis(7));
        assert_eq!(d("GUEST_CLEANUP_FIRST_RUN_MS", "9").guest_cleanup_first_run, Duration::from_millis(9));
        assert_eq!(cfg(&[]).unwrap().access_sweep_ms, 15_000);
        assert_eq!(d("ACCESS_SWEEP_MS", " 250 ").access_sweep_ms, 250);
        assert_eq!(d("ACCESS_SWEEP_MS", "abc").access_sweep_ms, 15_000);
        assert_eq!(d("ACCESS_SWEEP_MS", "0").access_sweep_ms, 15_000);
    }

    #[test]
    fn yjs_hooks_defaults_and_parsing() {
        let c = cfg(&[]).unwrap();
        assert_eq!(c.yjs_restore_window, Duration::from_millis(10_000));
        assert_eq!(c.yjs_sync_buffer_bytes, 8_388_608);
        assert_eq!(c.yjs_memory_budget_mb, 1536);
        assert_eq!(c.yjs_apply_workers, 0);
        let c = cfg(&[
            ("YJS_RESTORE_WINDOW_MS", " 250 "),
            ("YJS_SYNC_BUFFER_BYTES", "4096"),
            ("YJS_MEMORY_BUDGET_MB", "\u{FEFF}64"),
            ("YJS_APPLY_WORKERS", "3"),
        ])
        .unwrap();
        assert_eq!(c.yjs_restore_window, Duration::from_millis(250));
        assert_eq!(c.yjs_sync_buffer_bytes, 4096);
        assert_eq!(c.yjs_memory_budget_mb, 64);
        assert_eq!(c.yjs_apply_workers, 3);
        assert_eq!(c.apply_workers(), 3);
        for bad in ["", "abc", "-5", "1.5", "2k", "1e3", "99999999999999999999999"] {
            let c = cfg(&[
                ("YJS_RESTORE_WINDOW_MS", bad),
                ("YJS_SYNC_BUFFER_BYTES", bad),
                ("YJS_MEMORY_BUDGET_MB", bad),
                ("YJS_APPLY_WORKERS", bad),
            ])
            .unwrap();
            assert_eq!(c.yjs_restore_window, Duration::from_millis(10_000), "{bad}");
            assert_eq!(c.yjs_sync_buffer_bytes, 8_388_608, "{bad}");
            assert_eq!(c.yjs_memory_budget_mb, 1536, "{bad}");
            assert_eq!(c.yjs_apply_workers, 0, "{bad}");
        }
        assert_eq!(cfg(&[("YJS_RESTORE_WINDOW_MS", "0")]).unwrap().yjs_restore_window, Duration::ZERO);
    }

    // D-090: the in-flight caps and the awareness bucket: default, valid, and bad (0 included).
    #[test]
    fn d090_inflight_env_default_valid_and_bad() {
        let names = [
            "YJS_SOCKET_INFLIGHT_BYTES",
            "YJS_DOC_INFLIGHT_BYTES",
            "YJS_PROCESS_INFLIGHT_BYTES",
            "YJS_AWARENESS_BURST_BYTES",
            "YJS_AWARENESS_REFILL_BYTES",
        ];
        let get = |c: &Config| {
            [
                c.yjs_socket_inflight_bytes,
                c.yjs_doc_inflight_bytes,
                c.yjs_process_inflight_bytes,
                c.yjs_awareness_burst_bytes,
                c.yjs_awareness_refill_bytes,
            ]
        };
        let defaults = [16 << 20, 32 << 20, 256 << 20, 8 << 20, 64 * 1024];
        assert_eq!(get(&cfg(&[]).unwrap()), defaults);
        for (i, name) in names.iter().enumerate() {
            let mut want = defaults;
            want[i] = 4096;
            assert_eq!(get(&cfg(&[(name, " 4096 ")]).unwrap()), want, "{name}");
            for bad in ["", "0", "abc", "-5", "1.5", "2k", "1e3", "99999999999999999999999"] {
                assert_eq!(get(&cfg(&[(name, bad)]).unwrap()), defaults, "{name}={bad}");
            }
        }
    }

    // D-094 (amended): the reader gate's env vars: default, valid, and bad (0 included); the pool
    // share is at most 100%.
    #[test]
    fn d094_reader_gate_env_default_valid_and_bad() {
        let names = ["YJS_READER_IP_BURST", "YJS_READER_IP_REFILL_PER_S", "YJS_READER_POOL_PCT"];
        let get = |c: &Config| [c.yjs_reader_ip_burst, c.yjs_reader_ip_refill_per_s, c.yjs_reader_pool_pct];
        let defaults = [120, 3, 25];
        assert_eq!(get(&cfg(&[]).unwrap()), defaults);
        for (i, name) in names.iter().enumerate() {
            let mut want = defaults;
            want[i] = 40;
            assert_eq!(get(&cfg(&[(name, " 40 ")]).unwrap()), want, "{name}");
            for bad in ["", "0", "abc", "-5", "1.5", "2k", "99999999999999999999999"] {
                assert_eq!(get(&cfg(&[(name, bad)]).unwrap()), defaults, "{name}={bad}");
            }
        }
        assert_eq!(cfg(&[("YJS_READER_POOL_PCT", "250")]).unwrap().yjs_reader_pool_pct, 100);
    }

    // L0 (D-101..D-123): each round-4 variable's default (the former constant), a valid value, and
    // bad values (0 included), which warn and keep the default (D-022/D-090).
    #[test]
    fn l0_round4_env_default_valid_and_bad() {
        type Row = (&'static str, u64, Box<dyn Fn(&Config) -> u64>);
        let rows: Vec<Row> = vec![
            ("YJS_READER_MAX_MESSAGE_BYTES", 256 * 1024, Box::new(|c: &Config| c.yjs_reader_max_message_bytes as u64)),
            ("YJS_WS_READ_BUFFER_BYTES", 16 * 1024, Box::new(|c: &Config| c.yjs_ws_read_buffer_bytes as u64)),
            ("YJS_WS_FRAGMENT_BYTES", 32 * 1024, Box::new(|c: &Config| c.yjs_ws_fragment_bytes as u64)),
            ("YJS_SOCKET_OVERHEAD_BYTES", 48 * 1024, Box::new(|c: &Config| c.yjs_socket_overhead_bytes)),
            ("YJS_PARTIAL_FREE_BYTES", 64 * 1024, Box::new(|c: &Config| c.yjs_partial_free_bytes)),
            ("YJS_PARTIAL_BUDGET_BYTES", 256 * 1024 * 1024, Box::new(|c: &Config| c.yjs_partial_budget_bytes)),
            ("YJS_PARTIAL_IP_BYTES", 16 * 1024 * 1024, Box::new(|c: &Config| c.yjs_partial_ip_bytes)),
            ("YJS_STALL_MIN_BYTES", 16 * 1024, Box::new(|c: &Config| c.yjs_stall_min_bytes)),
            ("YJS_STALL_MS", 30_000, Box::new(|c: &Config| c.yjs_stall_ms.as_millis() as u64)),
            ("YJS_PARTIAL_MAX_MS", 120_000, Box::new(|c: &Config| c.yjs_partial_max_ms.as_millis() as u64)),
            ("YJS_PARTIAL_EVICT_AGE_MS", 2_000, Box::new(|c: &Config| c.yjs_partial_evict_age_ms.as_millis() as u64)),
            ("YJS_PARTIAL_PROGRESS_FLOOR_BYTES_PER_S", 32 * 1024, Box::new(|c: &Config| c.yjs_partial_progress_floor_bytes_per_s)),
            ("YJS_MAX_SOCKETS_PER_IP", 256, Box::new(|c: &Config| c.yjs_max_sockets_per_ip as u64)),
            ("YJS_MAX_SOCKETS_PER_IDENTITY", 64, Box::new(|c: &Config| c.yjs_max_sockets_per_identity as u64)),
            ("YJS_MAX_SOCKETS_PER_PROJECT", 1_000, Box::new(|c: &Config| c.yjs_max_sockets_per_project as u64)),
            ("YJS_READER_MISSING_DOCS", 4, Box::new(|c: &Config| c.yjs_reader_missing_docs as u64)),
            ("YJS_WRITER_MISSING_DOCS", 16, Box::new(|c: &Config| c.yjs_writer_missing_docs as u64)),
            ("YJS_MAX_DOCS_PER_IDENTITY", 64, Box::new(|c: &Config| c.yjs_max_docs_per_identity as u64)),
            ("YJS_MAX_DOCS_PER_SHARED_IDENTITY", 256, Box::new(|c: &Config| c.yjs_max_docs_per_shared_identity as u64)),
            ("YJS_MAX_LIVE_DOCS", 2_000, Box::new(|c: &Config| c.yjs_max_live_docs as u64)),
            ("YJS_DOC_OVERHEAD_BYTES", 64 * 1024, Box::new(|c: &Config| c.yjs_doc_overhead_bytes)),
            ("YJS_DOC_FAIR_SHARE_DIV", 8, Box::new(|c: &Config| c.yjs_doc_fair_share_div as u64)),
            ("YJS_DOC_HEADROOM_PCT", 90, Box::new(|c: &Config| c.yjs_doc_headroom_pct)),
            ("YJS_DOC_LIGHT_USER_DOCS", 8, Box::new(|c: &Config| c.yjs_doc_light_user_docs as u64)),
            ("YJS_PRESENCE_COALESCE_ABOVE", 32, Box::new(|c: &Config| c.yjs_presence_coalesce_above as u64)),
            ("YJS_PRESENCE_FLUSH_MS", 250, Box::new(|c: &Config| c.yjs_presence_flush_ms.as_millis() as u64)),
            ("YJS_INFLIGHT_LEDGER_WEIGHT", 8, Box::new(|c: &Config| c.yjs_inflight_ledger_weight)),
            ("YJS_HISTORY_QUEUE_MAX", 64, Box::new(|c: &Config| c.yjs_history_queue_max as u64)),
            ("YJS_HISTORY_QUEUE_MAX_BYTES", 64 * 1024 * 1024, Box::new(|c: &Config| c.yjs_history_queue_max_bytes as u64)),
            ("YJS_HISTORY_PROCESS_MAX_BYTES", 128 * 1024 * 1024, Box::new(|c: &Config| c.yjs_history_process_max_bytes as u64)),
            ("YJS_TRIM_RELEASE_BYTES", 64 * 1024 * 1024, Box::new(|c: &Config| c.yjs_trim_release_bytes)),
            ("YJS_TRIM_CHECK_MS", 10_000, Box::new(|c: &Config| c.yjs_trim_check_ms.as_millis() as u64)),
            ("YJS_BINARY_FRAME_FACTOR", 4, Box::new(|c: &Config| c.yjs_binary_frame_factor)),
            ("SHARE_LINK_MINT_PER_HOUR", 60, Box::new(|c: &Config| u64::from(c.share_link_mint_per_hour))),
            ("SHARE_LINK_MINT_PER_DAY", 500, Box::new(|c: &Config| u64::from(c.share_link_mint_per_day))),
            ("SHARE_LINK_MAX_ACTIVE", 100, Box::new(|c: &Config| u64::from(c.share_link_max_active))),
        ];
        assert_eq!(rows.len(), 36);
        let base = cfg(&[]).unwrap();
        for (name, default, get) in &rows {
            assert_eq!(get(&base), *default, "{name} default");
            assert_eq!(get(&cfg(&[(name, " 40 ")]).unwrap()), 40, "{name} valid");
            for bad in ["", "0", "abc", "-5", "1.5", "2k", "99999999999999999999999"] {
                assert_eq!(get(&cfg(&[(name, bad)]).unwrap()), *default, "{name}={bad}");
                assert!(ENV_NAMES.contains(name));
            }
        }
        assert_eq!(cfg(&[("YJS_DOC_HEADROOM_PCT", "250")]).unwrap().yjs_doc_headroom_pct, 100);
    }

    // D-220: YJS_SHED_LAG_MS, 0 is valid (off).
    #[test]
    fn d220_shed_lag_env() {
        assert_eq!(cfg(&[]).unwrap().yjs_shed_lag_ms, 0);
        assert_eq!(cfg(&[("YJS_SHED_LAG_MS", " 40 ")]).unwrap().yjs_shed_lag_ms, 40);
        assert_eq!(cfg(&[("YJS_SHED_LAG_MS", "0")]).unwrap().yjs_shed_lag_ms, 0);
        assert_eq!(cfg(&[("YJS_SHED_LAG_MS", "x")]).unwrap().yjs_shed_lag_ms, 0);
    }

    // D-440, D-443: quota, free-disk guard, history budgets and project limit.
    #[test]
    fn quota_settings() {
        let c = cfg(&[]).unwrap();
        assert_eq!((c.account_quota_mb, c.min_free_disk_mb), (1024, 256));
        assert_eq!((c.history_project_max_mb, c.history_guest_project_max_mb, c.account_max_projects), (64, 5, 200));
        let c = cfg(&[("ACCOUNT_QUOTA_MB", " 5 "), ("HISTORY_PROJECT_MAX_MB", "7"), ("ACCOUNT_MAX_PROJECTS", "3")]).unwrap();
        assert_eq!((c.account_quota_mb, c.history_project_max_mb, c.account_max_projects), (5, 7, 3));
        let c = cfg(&[
            ("ACCOUNT_QUOTA_MB", "0"),
            ("MIN_FREE_DISK_MB", "0"),
            ("HISTORY_PROJECT_MAX_MB", "0"),
            ("HISTORY_GUEST_PROJECT_MAX_MB", "0"),
            ("ACCOUNT_MAX_PROJECTS", "0"),
        ])
        .unwrap();
        assert_eq!(
            (c.account_quota_mb, c.min_free_disk_mb, c.history_project_max_mb, c.history_guest_project_max_mb, c.account_max_projects),
            (0, 0, 0, 0, 0)
        );
        let c = cfg(&[("MIN_FREE_DISK_MB", "abc"), ("HISTORY_GUEST_PROJECT_MAX_MB", "-1")]).unwrap();
        assert_eq!((c.min_free_disk_mb, c.history_guest_project_max_mb), (256, 5));
        assert_eq!(cfg(&[]).unwrap().quota_land_within_ms, 30_000);
        assert_eq!(cfg(&[("QUOTA_LAND_WITHIN_MS", "1500")]).unwrap().quota_land_within_ms, 1500);
        assert_eq!(cfg(&[("QUOTA_LAND_WITHIN_MS", "5")]).unwrap().quota_land_within_ms, 100);
        assert_eq!(cfg(&[("QUOTA_LAND_WITHIN_MS", "abc")]).unwrap().quota_land_within_ms, 30_000);
        assert!(ENV_NAMES.contains(&"QUOTA_LAND_WITHIN_MS"));
        assert_eq!(cfg(&[]).unwrap().recovery_owner_max_mb, 64);
        assert_eq!(cfg(&[("RECOVERY_OWNER_MAX_MB", "0")]).unwrap().recovery_owner_max_mb, 0);
        assert_eq!(cfg(&[("RECOVERY_OWNER_MAX_MB", "5")]).unwrap().recovery_owner_max_mb, 5);
        assert!(ENV_NAMES.contains(&"RECOVERY_OWNER_MAX_MB"));
        for n in ["ACCOUNT_QUOTA_MB", "MIN_FREE_DISK_MB", "HISTORY_PROJECT_MAX_MB", "HISTORY_GUEST_PROJECT_MAX_MB", "ACCOUNT_MAX_PROJECTS"] {
            assert!(ENV_NAMES.contains(&n));
        }
    }

    // D-068, tunable on the VPS: each variable's default, a valid value and bad values.
    #[test]
    fn d068_tunables_default_valid_and_bad() {
        let c = cfg(&[]).unwrap();
        assert_eq!(c.yjs_apply_deadline, Duration::from_millis(600));
        assert_eq!(c.yjs_memory_budget_mb, 1536);
        assert_eq!(c.yjs_v2_charge, V2Charge::Reduced);
        let c = cfg(&[("YJS_APPLY_DEADLINE_MS", " 750 "), ("YJS_MEMORY_BUDGET_MB", "4096"), ("YJS_V2_CHARGE", " full ")])
            .unwrap();
        assert_eq!(c.yjs_apply_deadline, Duration::from_millis(750));
        assert_eq!(c.yjs_memory_budget_mb, 4096);
        assert_eq!(c.yjs_v2_charge, V2Charge::Full);
        assert_eq!(cfg(&[("YJS_V2_CHARGE", "reduced")]).unwrap().yjs_v2_charge, V2Charge::Reduced);
        assert_eq!(cfg(&[("YJS_V2_CHARGE", "")]).unwrap().yjs_v2_charge, V2Charge::Reduced);
        for bad in ["", "abc", "-5", "1.5", "2k", "1e3", "99999999999999999999999"] {
            let c = cfg(&[("YJS_APPLY_DEADLINE_MS", bad), ("YJS_MEMORY_BUDGET_MB", bad)]).unwrap();
            assert_eq!(c.yjs_apply_deadline, Duration::from_millis(600), "{bad}");
            assert_eq!(c.yjs_memory_budget_mb, 1536, "{bad}");
        }
        // A bad mode falls back to the default (with a warning), as bad integers do.
        for bad in ["FULL", "Reduced", "strict", "fullx", "0"] {
            assert_eq!(cfg(&[("YJS_V2_CHARGE", bad)]).unwrap().yjs_v2_charge, V2Charge::Reduced, "{bad}");
        }
    }

    #[test]
    fn apply_workers_auto() {
        assert_eq!(auto_apply_workers(0), 1);
        assert_eq!(auto_apply_workers(1), 1);
        assert_eq!(auto_apply_workers(2), 1);
        assert_eq!(auto_apply_workers(3), 2);
        assert_eq!(auto_apply_workers(10), 2);
        let auto = cfg(&[("YJS_APPLY_WORKERS", "0")]).unwrap().apply_workers();
        assert!((1..=2).contains(&auto));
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
        assert_eq!(port_from_env(Some("8080abc")).unwrap(), 8080);
        assert!(port_from_env(Some("nope")).is_err());
        assert_eq!(port_from_env(None).unwrap(), 3000);
        assert_eq!(port_from_env(Some("")).unwrap(), 3000);
        let c = cfg(&[("TEMPLATE_OWNER_GITHUB_LOGIN", "")]).unwrap();
        assert_eq!(c.template_owner_github_login, None);
    }

    #[test]
    fn non_utf8_env_is_an_error() {
        use std::os::unix::ffi::OsStringExt;
        let bad = |name: &'static str| {
            move |n: &str| (n == name).then(|| OsString::from_vec(vec![0x66, 0xff, 0x6f]))
        };
        assert_eq!(check_utf8(bad("DATA_DIR")).unwrap_err().to_string(), "DATA_DIR is not valid UTF-8");
        assert_eq!(check_utf8(bad("PORT")).unwrap_err().to_string(), "PORT is not valid UTF-8");
        assert!(check_utf8(|_| None).is_ok());
        assert!(check_utf8(|n| (n == "PORT").then(|| OsString::from("3000"))).is_ok());
    }

    #[test]
    fn lexical_normalisation() {
        assert_eq!(resolve_path(Path::new("/x"), "/srv/link/../data"), PathBuf::from("/srv/data"));
        assert_eq!(resolve_path(Path::new("/x"), "a/./b/"), PathBuf::from("/x/a/b"));
        assert_eq!(resolve_path(Path::new("/x"), "/../.."), PathBuf::from("/"));
        assert_eq!(resolve_path(Path::new("/x/y"), "../web/dist"), PathBuf::from("/x/web/dist"));
        assert_eq!(cfg(&[("DATA_DIR", "/srv/link/../data/")]).unwrap().data_dir, PathBuf::from("/srv/data"));
    }

    #[test]
    fn js_trim_set() {
        assert_eq!(
            msg(prod(Some("\u{FEFF}change-me-in-production"))),
            "JWT_SECRET is set to a known placeholder value; set a strong random secret when NODE_ENV=production"
        );
        assert!(msg(prod(Some("\u{FEFF}"))).starts_with("JWT_SECRET must be set"));
        assert!(msg(prod(Some("\u{3000}\u{2028}"))).starts_with("JWT_SECRET must be set"));
        assert_eq!(prod(Some("\u{0085}")).unwrap().jwt_secret, "\u{0085}");
    }

    #[test]
    fn port_parsing() {
        assert_eq!(cfg(&[("PORT", "3001")]).unwrap().port, 3001);
        assert_eq!(cfg(&[("PORT", " 42abc")]).unwrap().port, 42);
        assert_eq!(cfg(&[("PORT", "0")]).unwrap().port, 0);
        assert_eq!(cfg(&[]).unwrap().port, 3000);
        assert_eq!(cfg(&[("PORT", "")]).unwrap().port, 3000);
        for bad in ["web", "70000", "-1", " ", "99999999999999999999999"] {
            assert_eq!(msg(cfg(&[("PORT", bad)])), "PORT must be a number between 0 and 65535", "{bad}");
        }
    }

    #[test]
    fn trusted_proxies_default_is_loopback_and_bad_entries_fail_start_up() {
        let c = cfg(&[]).unwrap();
        assert!(c.trusted_proxies.contains("127.0.0.1".parse().unwrap()));
        assert!(c.trusted_proxies.contains("::1".parse().unwrap()));
        assert!(!c.trusted_proxies.contains("10.0.0.1".parse().unwrap()));
        let c = cfg(&[("TRUSTED_PROXIES", "10.0.0.0/8, 172.16.0.1")]).unwrap();
        assert!(c.trusted_proxies.contains("10.1.2.3".parse().unwrap()));
        assert!(!c.trusted_proxies.contains("127.0.0.1".parse().unwrap()));
        assert!(msg(cfg(&[("TRUSTED_PROXIES", "10.0.0.0/99")])).contains("TRUSTED_PROXIES"));
        assert!(msg(cfg(&[("TRUSTED_PROXIES", "caddy")])).contains("TRUSTED_PROXIES"));
    }
}
