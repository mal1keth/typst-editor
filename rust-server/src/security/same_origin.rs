//! Cross-site refusal for session-cookie routes (middleware/same-origin.ts:29-43).

use axum::http::{header, HeaderMap, StatusCode};

use crate::error::AppError;

fn host_of(origin: &str) -> Option<String> {
    let url = reqwest::Url::parse(origin).ok()?;
    let host = url.host_str()?;
    Some(match url.port() {
        Some(p) => format!("{host}:{p}"),
        None => host.to_string(),
    })
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).map(|v| v.to_str().unwrap_or("\u{0}invalid"))
}

pub fn check_same_origin(headers: &HeaderMap, cors_origin: &str) -> Result<(), AppError> {
    let site = header_str(headers, "sec-fetch-site");
    let origin = header_str(headers, "origin");
    let allowed = if let Some(site) = site {
        site == "same-origin"
    } else if let Some(origin) = origin {
        let host = header_str(headers, header::HOST.as_str()).filter(|h| !h.is_empty());
        origin == cors_origin || host.is_some_and(|h| host_of(origin).as_deref() == Some(h))
    } else {
        true
    };
    if allowed {
        Ok(())
    } else {
        Err(AppError::json(StatusCode::FORBIDDEN, "Cross-site request refused"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn h(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut m = HeaderMap::new();
        for (k, v) in pairs {
            m.insert(
                axum::http::HeaderName::from_bytes(k.as_bytes()).unwrap(),
                v.parse().unwrap(),
            );
        }
        m
    }

    const APP: &str = "http://localhost:5173";

    #[test]
    fn rules() {
        assert!(check_same_origin(&h(&[]), APP).is_ok());
        assert!(check_same_origin(&h(&[("sec-fetch-site", "same-origin")]), APP).is_ok());
        for s in ["cross-site", "same-site", "none"] {
            assert!(check_same_origin(&h(&[("sec-fetch-site", s)]), APP).is_err());
        }
        // Sec-Fetch-Site wins over Origin.
        assert!(check_same_origin(&h(&[("sec-fetch-site", "cross-site"), ("origin", APP)]), APP).is_err());
        assert!(check_same_origin(&h(&[("origin", APP)]), APP).is_ok());
        assert!(check_same_origin(&h(&[("origin", "https://evil.test")]), APP).is_err());
        assert!(check_same_origin(&h(&[("origin", "https://x.test"), ("host", "x.test")]), APP).is_ok());
        assert!(check_same_origin(&h(&[("origin", "https://x.test:8443"), ("host", "x.test:8443")]), APP).is_ok());
        assert!(check_same_origin(&h(&[("origin", "null"), ("host", "x.test")]), APP).is_err());
    }
}
