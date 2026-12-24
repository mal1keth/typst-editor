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

/// `JSON.parse(utf8 decode)`: one leading BOM stripped, invalid UTF-8 lossy, and `\uD800`-`\uDFFF`
/// escapes that are not a valid high+low pair become U+FFFD (a lone surrogate written as UTF-8).
pub fn parse_js_json(bytes: &[u8]) -> Result<Value, serde_json::Error> {
    let text = String::from_utf8_lossy(bytes);
    let text = text.strip_prefix('\u{FEFF}').unwrap_or(&text);
    serde_json::from_str(&fix_lone_surrogates(text))
}

/// A request body that must be JSON; anything else is the 400 every route answers.
pub fn parse_body(bytes: &[u8]) -> Result<Value, AppError> {
    parse_js_json(bytes).map_err(|_| AppError::json(StatusCode::BAD_REQUEST, "Malformed JSON body"))
}

fn hex4(b: &[u8]) -> Option<u32> {
    if b.len() < 4 || !b[..4].iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    u32::from_str_radix(std::str::from_utf8(&b[..4]).ok()?, 16).ok()
}

pub fn fix_lone_surrogates(text: &str) -> std::borrow::Cow<'_, str> {
    if !text.contains("\\u") {
        return text.into();
    }
    let b = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let (mut i, mut start) = (0, 0);
    while i < b.len() {
        if b[i] != b'\\' {
            i += 1;
            continue;
        }
        if b.get(i + 1) == Some(&b'u') {
            if let Some(cu) = hex4(&b[i + 2..]) {
                if (0xD800..=0xDFFF).contains(&cu) {
                    let low = (cu < 0xDC00 && b.get(i + 6) == Some(&b'\\') && b.get(i + 7) == Some(&b'u'))
                        .then(|| hex4(&b[i + 8..]))
                        .flatten()
                        .filter(|l| (0xDC00..=0xDFFF).contains(l));
                    out.push_str(&text[start..i]);
                    if low.is_some() {
                        out.push_str(&text[i..i + 12]);
                        i += 12;
                    } else {
                        out.push('\u{FFFD}');
                        i += 6;
                    }
                    start = i;
                    continue;
                }
            }
        }
        i += 2; // skip the escaped character
    }
    out.push_str(&text[start..]);
    out.into()
}

pub struct JsonBody(pub Value);
pub struct RawBody(pub Bytes);

impl FromRequest<AppState> for JsonBody {
    type Rejection = AppError;
    async fn from_request(req: Request, _state: &AppState) -> Result<Self, AppError> {
        parse_body(&read_all(req).await?).map(JsonBody)
    }
}

impl FromRequest<AppState> for RawBody {
    type Rejection = AppError;
    async fn from_request(req: Request, _state: &AppState) -> Result<Self, AppError> {
        read_all(req).await.map(RawBody)
    }
}

/// `body.key` / `body?.key` (D-041): absent key or non-object body is `None` (undefined), a JSON
/// null is `Some(Value::Null)`. A null body is a TypeError (500).
pub fn field<'a>(body: &'a Value, key: &str) -> Result<Option<&'a Value>, AppError> {
    match body {
        Value::Null => Err(AppError::internal("TypeError: cannot read properties of null")),
        Value::Object(m) => Ok(m.get(key)),
        _ => Ok(None),
    }
}

/// A string field; absent or null gives `None`, any other type is a TypeError (500).
pub fn opt_str<'a>(body: &'a Value, key: &str) -> Result<Option<&'a str>, AppError> {
    match field(body, key)? {
        None | Some(Value::Null) => Ok(None),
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

/// JS `String.prototype.trim` set: Unicode White_Space minus U+0085, plus U+FEFF (D-041).
pub fn is_js_space(c: char) -> bool {
    matches!(c,
        '\u{9}'..='\u{D}' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'..='\u{200A}'
        | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}')
}

pub fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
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
        assert_eq!(field(&json!({"a":null}), "a").unwrap(), Some(&Value::Null));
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
        assert_eq!(js_trim("\u{0085}"), "\u{0085}");
        assert_eq!(js_trim("\u{FEFF} x "), "x");
        assert_eq!(js_len("abc"), 3);
        assert_eq!(js_len("é"), 1);
        assert_eq!(js_len("😀"), 2);
        assert_eq!(js_to_lower("ÀBC"), "àbc");
    }

    #[test]
    fn js_json_parse() {
        assert_eq!(parse_js_json(b"\xEF\xBB\xBF{\"a\":1}").unwrap(), json!({"a":1}));
        assert!(parse_js_json(b"\xEF\xBB\xBF\xEF\xBB\xBF{}").is_err());
        assert_eq!(parse_js_json(b"{\"a\":\"x\xFFy\"}").unwrap(), json!({"a":"x\u{FFFD}y"}));
        assert_eq!(parse_js_json(br#"{"a":"\uD800"}"#).unwrap(), json!({"a":"\u{FFFD}"}));
        assert_eq!(parse_js_json(br#"{"a":"\uDC00x\uD800\u0041"}"#).unwrap(), json!({"a":"\u{FFFD}x\u{FFFD}A"}));
        assert_eq!(parse_js_json(br#"{"a":"\uD83D\uDE00"}"#).unwrap(), json!({"a":"\u{1F600}"}));
        assert_eq!(parse_js_json(br#"{"a":"\\uD800"}"#).unwrap(), json!({"a":"\\uD800"}));
        assert_eq!(parse_js_json(br#"{"a":"\uDE00\uD83D"}"#).unwrap(), json!({"a":"\u{FFFD}\u{FFFD}"}));
    }
}
