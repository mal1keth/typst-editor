//! Request log in Hono logger() style (D-021): no query string, no /api/health.

use std::time::{Duration, Instant};

use axum::extract::Request;
use axum::middleware::Next;
use axum::response::Response;

pub fn format_elapsed(d: Duration) -> String {
    let ms = d.as_millis();
    if ms < 1000 {
        format!("{ms}ms")
    } else {
        format!("{}s", (d.as_secs_f64()).round() as u64)
    }
}

/// Phase C's `redactShareToken`: the token segment after `/s/`, `/pdf/`, `/api/shares/` and
/// `/api/shared/` is replaced by `[redacted]`.
pub fn redact_share_token(path: &str) -> String {
    for prefix in ["/s/", "/pdf/", "/api/shares/", "/api/shared/"] {
        if let Some(rest) = path.strip_prefix(prefix) {
            let end = rest.find('/').unwrap_or(rest.len());
            if end > 0 {
                return format!("{prefix}[redacted]{}", &rest[end..]);
            }
            return path.to_owned();
        }
    }
    path.to_owned()
}

pub fn line_in(method: &str, path: &str) -> String {
    format!("<-- {method} {path}")
}

pub fn line_out(method: &str, path: &str, status: u16, elapsed: Duration) -> String {
    format!("--> {method} {path} {status} {}", format_elapsed(elapsed))
}

pub async fn log_requests(req: Request, next: Next) -> Response {
    let raw = req.uri().path();
    if raw == "/api/health" {
        return next.run(req).await;
    }
    let path = redact_share_token(raw);
    let method = req.method().to_string();
    tracing::info!(target: "http", "{}", line_in(&method, &path));
    let start = Instant::now();
    let res = next.run(req).await;
    tracing::info!(target: "http", "{}", line_out(&method, &path, res.status().as_u16(), start.elapsed()));
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn elapsed_format() {
        assert_eq!(format_elapsed(Duration::from_millis(0)), "0ms");
        assert_eq!(format_elapsed(Duration::from_millis(999)), "999ms");
        assert_eq!(format_elapsed(Duration::from_millis(1000)), "1s");
        assert_eq!(format_elapsed(Duration::from_millis(1499)), "1s");
        assert_eq!(format_elapsed(Duration::from_millis(1500)), "2s");
    }

    #[test]
    fn share_tokens_are_redacted() {
        for (input, want) in [
            ("/s/TOKEN123", "/s/[redacted]"),
            ("/pdf/TOKEN123", "/pdf/[redacted]"),
            ("/api/shares/TOKEN123", "/api/shares/[redacted]"),
            ("/api/shares/TOKEN123/join", "/api/shares/[redacted]/join"),
            ("/api/shared/TOKEN123/project", "/api/shared/[redacted]/project"),
            ("/api/shared/TOKEN123/files-all", "/api/shared/[redacted]/files-all"),
            ("/api/shared/TOKEN123/files/main.typ", "/api/shared/[redacted]/files/main.typ"),
            ("/api/projects/abc", "/api/projects/abc"),
            ("/s/", "/s/"),
            ("/shared/x", "/shared/x"),
        ] {
            assert_eq!(redact_share_token(input), want);
        }
    }

    #[test]
    fn line_text() {
        assert_eq!(line_in("GET", "/api/projects"), "<-- GET /api/projects");
        assert_eq!(
            line_out("POST", "/api/auth/login", 200, Duration::from_millis(3)),
            "--> POST /api/auth/login 200 3ms"
        );
    }
}
