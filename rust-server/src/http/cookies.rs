//! Cookie strings serialised like Hono's setCookie/deleteCookie/getCookie.

use axum::http::{header, HeaderMap, HeaderValue};
use axum::response::Response;
use crate::http::json::js_trim;
use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};

/// encodeURIComponent keeps A-Z a-z 0-9 - _ . ! ~ * ' ( )
const URI_COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

#[derive(Debug, Clone, Default)]
pub struct CookieOpts {
    pub max_age: Option<i64>,
    pub http_only: bool,
    pub secure: bool,
    pub same_site_lax: bool,
}

pub fn set_cookie(name: &str, value: &str, opts: &CookieOpts) -> HeaderValue {
    let mut s = format!("{name}={}", utf8_percent_encode(value, URI_COMPONENT));
    if let Some(n) = opts.max_age {
        s.push_str(&format!("; Max-Age={n}"));
    }
    s.push_str("; Path=/");
    if opts.http_only {
        s.push_str("; HttpOnly");
    }
    if opts.secure {
        s.push_str("; Secure");
    }
    if opts.same_site_lax {
        s.push_str("; SameSite=Lax");
    }
    HeaderValue::from_str(&s).unwrap_or_else(|_| HeaderValue::from_static(""))
}

pub fn delete_cookie(name: &str) -> HeaderValue {
    HeaderValue::from_str(&format!("{name}=; Max-Age=0; Path=/")).unwrap_or_else(|_| HeaderValue::from_static(""))
}

/// `res` with a Set-Cookie header added for each of `cookies`.
pub fn with_cookies(mut res: Response, cookies: impl IntoIterator<Item = HeaderValue>) -> Response {
    for c in cookies {
        res.headers_mut().append(header::SET_COOKIE, c);
    }
    res
}

/// Hono's `validCookieValueRegEx`: /^[ !#-:<-[\]-~]*$/
fn valid_cookie_value(v: &str) -> bool {
    v.chars().all(|c| matches!(c, ' ' | '!' | '#'..=':' | '<'..='[' | ']'..='~'))
}

/// Like Hono's cookie `parse` for one name: every Cookie header is decoded as latin1 and joined
/// with "; ", pairs with an invalid value are skipped, the first valid match is percent-decoded.
pub fn get_cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    let joined = headers
        .get_all(header::COOKIE)
        .iter()
        .map(|v| v.as_bytes().iter().map(|&b| b as char).collect::<String>())
        .collect::<Vec<_>>()
        .join("; ");
    for pair in joined.split(';') {
        let pair = js_trim(pair);
        let Some(eq) = pair.find('=') else { continue };
        if js_trim(&pair[..eq]) != name {
            continue;
        }
        let mut v = js_trim(&pair[eq + 1..]);
        if v.starts_with('"') && v.ends_with('"') {
            v = if v.len() >= 2 { &v[1..v.len() - 1] } else { "" };
        }
        if !valid_cookie_value(v) {
            continue;
        }
        if v.contains('%') {
            return Some(match percent_decode_str(v).decode_utf8() {
                Ok(d) => d.into_owned(),
                Err(_) => v.to_string(),
            });
        }
        return Some(v.to_string());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: HeaderValue) -> String {
        v.to_str().unwrap().to_string()
    }

    #[test]
    fn session_cookies() {
        let o = CookieOpts { max_age: Some(604800), http_only: true, secure: false, same_site_lax: true };
        assert_eq!(s(set_cookie("token", "a.b-c", &o)), "token=a.b-c; Max-Age=604800; Path=/; HttpOnly; SameSite=Lax");
        let o = CookieOpts { secure: true, ..o };
        assert_eq!(
            s(set_cookie("token", "a.b-c", &o)),
            "token=a.b-c; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax"
        );
    }

    #[test]
    fn guest_claimed_and_delete() {
        let o = CookieOpts { max_age: Some(2592000), http_only: true, secure: false, same_site_lax: true };
        assert_eq!(s(set_cookie("token", "x", &o)), "token=x; Max-Age=2592000; Path=/; HttpOnly; SameSite=Lax");
        let o = CookieOpts { max_age: Some(120), http_only: false, secure: false, same_site_lax: true };
        assert_eq!(s(set_cookie("claimed", "a b/c", &o)), "claimed=a%20b%2Fc; Max-Age=120; Path=/; SameSite=Lax");
        assert_eq!(s(delete_cookie("token")), "token=; Max-Age=0; Path=/");
    }

    #[test]
    fn parse() {
        let mut h = HeaderMap::new();
        h.insert(header::COOKIE, HeaderValue::from_static("a=1; token=\"x%20y\" ;b=%zz; token=second"));
        assert_eq!(get_cookie(&h, "token").as_deref(), Some("x y"));
        assert_eq!(get_cookie(&h, "b").as_deref(), Some("%zz"));
        assert_eq!(get_cookie(&h, "tok"), None);
        assert_eq!(get_cookie(&HeaderMap::new(), "a"), None);
    }

    #[test]
    fn parse_like_hono() {
        let get = |hs: &[&[u8]], n: &str| {
            let mut h = HeaderMap::new();
            for v in hs {
                h.append(header::COOKIE, HeaderValue::from_bytes(v).unwrap());
            }
            get_cookie(&h, n)
        };
        assert_eq!(get(&[b"x=\xe9\xe9; token=ok"], "token").as_deref(), Some("ok"));
        assert_eq!(get(&[b"a=1", b"token=two"], "token").as_deref(), Some("two"));
        assert_eq!(get(&[b"token=a\\b; token=good"], "token").as_deref(), Some("good"));
        assert_eq!(get(&[b"token =x"], "token").as_deref(), Some("x"));
        assert_eq!(get(&[b"token=\xe9"], "token"), None);
    }
}
