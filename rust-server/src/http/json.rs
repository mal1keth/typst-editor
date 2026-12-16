//! JSON request bodies and JS-semantics helpers (D-019).

use axum::body::Bytes;
use axum::extract::{FromRequest, Request};
use axum::http::StatusCode;
use serde_json::Value;

use crate::error::AppError;
use crate::state::AppState;

async fn read_all(req: Request) -> Result<Bytes, AppError> {
    use http_body_util::BodyExt;
    match req.into_body().collect().await {
        Ok(c) => Ok(c.to_bytes()),
        Err(e) => {
            let mut cur: Option<&(dyn std::error::Error + 'static)> = Some(&e);
            while let Some(err) = cur {
                if err.is::<http_body_util::LengthLimitError>() {
                    return Err(AppError::body_too_large());
                }
                cur = err.source();
            }
            Err(AppError::internal(e))
        }
    }
}

pub struct JsonBody(pub Value);
pub struct RawBody(pub Bytes);

impl FromRequest<AppState> for JsonBody {
    type Rejection = AppError;
    async fn from_request(req: Request, _state: &AppState) -> Result<Self, AppError> {
        let bytes = read_all(req).await?;
        serde_json::from_slice::<Value>(&bytes)
            .map(JsonBody)
            .map_err(|_| AppError::json(StatusCode::BAD_REQUEST, "Malformed JSON body"))
    }
}

impl FromRequest<AppState> for RawBody {
    type Rejection = AppError;
    async fn from_request(req: Request, _state: &AppState) -> Result<Self, AppError> {
        read_all(req).await.map(RawBody)
    }
}

/// `body.key` / `body?.key`: null body is a TypeError (500), other non-objects give undefined,
/// null values count as undefined.
pub fn field<'a>(body: &'a Value, key: &str) -> Result<Option<&'a Value>, AppError> {
    match body {
        Value::Null => Err(AppError::internal("TypeError: cannot read properties of null")),
        Value::Object(m) => Ok(m.get(key).filter(|v| !v.is_null())),
        _ => Ok(None),
    }
}

pub fn opt_str<'a>(body: &'a Value, key: &str) -> Result<Option<&'a str>, AppError> {
    match field(body, key)? {
        None => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.as_str())),
        Some(_) => Err(AppError::internal(format!("TypeError: {key} is not a string"))),
    }
}

pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::Number(n)) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(true),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

pub fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{FEFF}')
}

pub fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

pub fn js_to_lower(s: &str) -> String {
    s.to_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tmp_state() -> (AppState, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().to_string_lossy().into_owned();
        let config = crate::config::Config::from_lookup(move |k| (k == "DATA_DIR").then(|| data.clone())).unwrap();
        (AppState::new(config).unwrap(), dir)
    }

    fn req(body: axum::body::Body) -> Request {
        axum::http::Request::builder().method("POST").uri("/").body(body).unwrap()
    }

    #[tokio::test]
    async fn extractors() {
        let (st, _d) = tmp_state();
        let ok = JsonBody::from_request(req(axum::body::Body::from(r#"{"a":1}"#)), &st).await.unwrap();
        assert_eq!(ok.0, json!({"a":1}));
        for bad in ["", "{", "nope"] {
            let e = JsonBody::from_request(req(axum::body::Body::from(bad)), &st).await.err().unwrap();
            match e {
                AppError::Json { status, body, .. } => {
                    assert_eq!(status, StatusCode::BAD_REQUEST);
                    assert_eq!(body, json!({"error":"Malformed JSON body"}));
                }
                _ => panic!("expected json error"),
            }
        }
        let raw = RawBody::from_request(req(axum::body::Body::from("hi")), &st).await.ok().unwrap();
        assert_eq!(&raw.0[..], b"hi");
        let limited = axum::body::Body::new(http_body_util::Limited::new(axum::body::Body::from("0123456789"), 4));
        match JsonBody::from_request(req(limited), &st).await.err().unwrap() {
            AppError::Json { status, .. } => assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE),
            _ => panic!("expected 413"),
        }
    }

    #[test]
    fn field_cases() {
        assert!(field(&Value::Null, "a").is_err());
        assert!(field(&json!([1]), "a").unwrap().is_none());
        assert!(field(&json!("s"), "a").unwrap().is_none());
        assert!(field(&json!({"a":null}), "a").unwrap().is_none());
        assert!(field(&json!({}), "a").unwrap().is_none());
        assert_eq!(field(&json!({"a":0}), "a").unwrap(), Some(&json!(0)));
    }

    #[test]
    fn opt_str_cases() {
        assert_eq!(opt_str(&json!({"a":"x"}), "a").unwrap(), Some("x"));
        assert_eq!(opt_str(&json!({}), "a").unwrap(), None);
        assert_eq!(opt_str(&json!({"a":null}), "a").unwrap(), None);
        assert!(opt_str(&json!({"a":1}), "a").is_err());
        assert!(opt_str(&json!({"a":true}), "a").is_err());
        assert!(opt_str(&json!({"a":[]}), "a").is_err());
        assert!(opt_str(&Value::Null, "a").is_err());
    }

    #[test]
    fn truthy_cases() {
        assert!(!truthy(None));
        assert!(!truthy(Some(&json!(null))));
        assert!(!truthy(Some(&json!(false))));
        assert!(!truthy(Some(&json!(0))));
        assert!(!truthy(Some(&json!(0.0))));
        assert!(!truthy(Some(&json!(""))));
        assert!(truthy(Some(&json!(true))));
        assert!(truthy(Some(&json!(1))));
        assert!(truthy(Some(&json!("0"))));
        assert!(truthy(Some(&json!([]))));
        assert!(truthy(Some(&json!({}))));
    }

    #[test]
    fn js_string_helpers() {
        assert_eq!(js_trim("\u{FEFF} \u{00A0}\u{2003}a b\n\t\u{3000}"), "a b");
        assert_eq!(js_trim("\u{200B}x"), "\u{200B}x");
        assert_eq!(js_len("abc"), 3);
        assert_eq!(js_len("é"), 1);
        assert_eq!(js_len("😀"), 2);
        assert_eq!(js_to_lower("ÀBC"), "àbc");
    }
}
