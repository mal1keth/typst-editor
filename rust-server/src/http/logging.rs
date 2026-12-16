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

pub fn line_in(method: &str, path: &str) -> String {
    format!("<-- {method} {path}")
}

pub fn line_out(method: &str, path: &str, status: u16, elapsed: Duration) -> String {
    format!("--> {method} {path} {status} {}", format_elapsed(elapsed))
}

pub async fn log_requests(req: Request, next: Next) -> Response {
    let path = req.uri().path().to_string();
    if path == "/api/health" {
        return next.run(req).await;
    }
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
    fn line_text() {
        assert_eq!(line_in("GET", "/api/projects"), "<-- GET /api/projects");
        assert_eq!(
            line_out("POST", "/api/auth/login", 200, Duration::from_millis(3)),
            "--> POST /api/auth/login 200 3ms"
        );
    }
}
