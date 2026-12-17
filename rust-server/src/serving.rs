//! Production static serving (app.ts:76-118): gallery page metadata, WEB_DIST files and the
//! SPA fallback.

use std::io::SeekFrom;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock};

use axum::body::Body;
use axum::extract::Request;
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use regex::Regex;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::sync::OnceCell;
use tokio_util::io::ReaderStream;

use crate::html_meta::{inject_meta, meta_for_path};
use crate::http;
use crate::state::AppState;

/// Hono's COMPRESSIBLE_CONTENT_TYPE_REGEX, copied verbatim from
/// node_modules/.pnpm/@hono+node-server@1.19.11_hono@4.12.5/node_modules/@hono/node-server/dist/serve-static.mjs
static COMPRESSIBLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\s*(?:text/[^;\s]+|application/(?:javascript|json|xml|xml-dtd|ecmascript|dart|postscript|rtf|tar|toml|vnd\.dart|vnd\.ms-fontobject|vnd\.ms-opentype|wasm|x-httpd-php|x-javascript|x-ns-proxy-autoconfig|x-sh|x-tar|x-virtualbox-hdd|x-virtualbox-ova|x-virtualbox-ovf|x-virtualbox-vbox|x-virtualbox-vdi|x-virtualbox-vhd|x-virtualbox-vmdk|x-www-form-urlencoded)|font/(?:otf|ttf)|image/(?:bmp|vnd\.adobe\.photoshop|vnd\.microsoft\.icon|vnd\.ms-dds|x-icon|x-ms-bmp)|message/rfc822|model/gltf-binary|x-shader/x-fragment|x-shader/x-vertex|[^;\s]+?\+(?:json|text|xml|yaml))(?:[;\s]|$)")
        .expect("compressible regex")
});

/// app.ts: /(^|[\\/])index\.html(\.br|\.gz)?$/ decides the no-cache onFound hook.
static INDEX_PATH: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(^|[\\/])index\.html(\.br|\.gz)?$").expect("index regex"));

/// app.ts: Vary already names accept-encoding or *.
static VARY_OK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(^|,)\s*(accept-encoding|\*)\s*(,|$)").expect("vary regex"));

/// Hono's base mime table (hono/utils/mime); text types get "; charset=utf-8".
fn mime_for(path: &str) -> Option<String> {
    let ext = path.rsplit_once('.')?.1;
    if ext.is_empty() || !ext.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return None;
    }
    let m = match ext {
        "aac" => "audio/aac",
        "avi" => "video/x-msvideo",
        "avif" => "image/avif",
        "av1" => "video/av1",
        "bin" => "application/octet-stream",
        "bmp" => "image/bmp",
        "css" => "text/css",
        "csv" => "text/csv",
        "eot" => "application/vnd.ms-fontobject",
        "epub" => "application/epub+zip",
        "gif" => "image/gif",
        "gz" => "application/gzip",
        "htm" | "html" => "text/html",
        "ico" => "image/x-icon",
        "ics" => "text/calendar",
        "jpeg" | "jpg" => "image/jpeg",
        "js" | "mjs" => "text/javascript",
        "json" | "map" => "application/json",
        "jsonld" => "application/ld+json",
        "mid" | "midi" => "audio/x-midi",
        "mp3" => "audio/mpeg",
        "mp4" => "video/mp4",
        "mpeg" => "video/mpeg",
        "oga" => "audio/ogg",
        "ogv" => "video/ogg",
        "ogx" => "application/ogg",
        "opus" => "audio/opus",
        "otf" => "font/otf",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "rtf" => "application/rtf",
        "svg" => "image/svg+xml",
        "tif" | "tiff" => "image/tiff",
        "ts" => "video/mp2t",
        "ttf" => "font/ttf",
        "txt" => "text/plain",
        "wasm" => "application/wasm",
        "webm" => "video/webm",
        "weba" => "audio/webm",
        "webmanifest" => "application/manifest+json",
        "webp" => "image/webp",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "xhtml" => "application/xhtml+xml",
        "xml" => "application/xml",
        "zip" => "application/zip",
        "3gp" => "video/3gpp",
        "3g2" => "video/3gpp2",
        "gltf" => "model/gltf+json",
        "glb" => "model/gltf-binary",
        _ => return None,
    };
    Some(if m.starts_with("text") { format!("{m}; charset=utf-8") } else { m.to_string() })
}

#[derive(Clone)]
struct Serving {
    state: AppState,
    index_path: PathBuf,
    index_cache: Arc<OnceCell<String>>,
}

fn is_api_or_ws(path: &str) -> bool {
    path == "/api" || path.starts_with("/api/") || path.starts_with("/ws/")
}

fn is_assets(path: &str) -> bool {
    path == "/assets" || path.starts_with("/assets/")
}

fn html(body: String) -> Response {
    (StatusCode::OK, [(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=UTF-8"))], body)
        .into_response()
}

/// JS decodeURI with @hono/node-server's tryDecodeURI fallback: escapes of reserved characters
/// and of invalid UTF-8 stay as written.
fn try_decode_uri(s: &str) -> String {
    let b = s.as_bytes();
    let hex = |i: usize| -> Option<u8> {
        let h = b.get(i + 1..i + 3)?;
        if b[i] != b'%' || !h.iter().all(u8::is_ascii_hexdigit) {
            return None;
        }
        u8::from_str_radix(std::str::from_utf8(h).ok()?, 16).ok()
    };
    let mut out = String::new();
    let mut i = 0;
    while i < b.len() {
        let Some(first) = hex(i) else {
            let ch = s[i..].chars().next().unwrap_or('\u{FFFD}');
            out.push(ch);
            i += ch.len_utf8();
            continue;
        };
        let len = match first {
            0x00..=0x7f => 1,
            0xc0..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf7 => 4,
            _ => 0,
        };
        let mut bytes = vec![first];
        for k in 1..len {
            match hex(i + 3 * k) {
                Some(c) if c & 0xc0 == 0x80 => bytes.push(c),
                _ => break,
            }
        }
        match std::str::from_utf8(&bytes) {
            Ok(t) if len > 0 && bytes.len() == len => {
                let c = t.chars().next().unwrap_or('\u{FFFD}');
                if len == 1 && ";/?:@&=+$,#".contains(c) {
                    out.push_str(&s[i..i + 3]);
                } else {
                    out.push(c);
                }
                i += 3 * len;
            }
            _ => {
                out.push_str(&s[i..i + 3]);
                i += 3;
            }
        }
    }
    out
}

fn has_dotdot(filename: &str) -> bool {
    filename.split(['/', '\\']).any(|seg| seg == "..")
}

/// Leading-digits parseInt, as JS: None when there are none.
fn parse_int(s: &str) -> Option<u64> {
    let t = s.trim_start();
    let t = t.strip_prefix('+').unwrap_or(t);
    let end = t.bytes().take_while(u8::is_ascii_digit).count();
    if end == 0 {
        return None;
    }
    Some(t[..end].parse().unwrap_or(u64::MAX))
}

fn accept_encodings(headers: &HeaderMap) -> Vec<String> {
    headers
        .get_all(header::ACCEPT_ENCODING)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(',').map(|t| t.trim().to_string()).collect::<Vec<_>>())
        .collect()
}

/// Hono's range parsing, clamped so it can never underflow or index past the end.
/// None means 416. Node answers 500 for these; 416 is a recorded intentional difference.
fn parse_range(range: &str, size: u64) -> Option<(u64, u64)> {
    if size == 0 {
        return None;
    }
    let spec = range.replacen("bytes=", "", 1);
    let mut parts = spec.split('-');
    let start = parts.next().and_then(parse_int).unwrap_or(0);
    let end = parts.next().and_then(parse_int).filter(|n| *n != 0).unwrap_or(size - 1);
    let end = end.min(size - 1);
    if start >= size || start > end {
        return None;
    }
    Some((start, end))
}

/// Streams `len` bytes from the file's current position in 64 KiB chunks.
fn stream_body(file: tokio::fs::File, len: u64) -> Body {
    Body::from_stream(ReaderStream::with_capacity(file.take(len), 64 * 1024))
}

async fn stat_file(path: &std::path::Path) -> Option<std::fs::Metadata> {
    tokio::fs::metadata(path).await.ok()
}

impl Serving {
    /// @hono/node-server serveStatic with precompressed: true and the index.html onFound hook.
    /// `rel` is the decoded request path (or "index.html" for the SPA fallback).
    async fn serve_file(&self, req_headers: &HeaderMap, method: &Method, rel: &str) -> Option<Response> {
        let mut path = self.state.config.web_dist.join(rel.trim_start_matches('/'));
        let mut meta = stat_file(&path).await;
        if meta.as_ref().is_some_and(|m| m.is_dir()) {
            path = path.join("index.html");
            meta = stat_file(&path).await;
        }
        meta?;
        let path_str = path.to_string_lossy().into_owned();
        let mime = mime_for(&path_str);
        let ctype = mime.clone().unwrap_or_else(|| "application/octet-stream".to_string());
        let mut encoding: Option<&str> = None;
        if mime.as_deref().is_none_or(|m| COMPRESSIBLE.is_match(m)) {
            let accepted = accept_encodings(req_headers);
            for (token, ext) in [("br", ".br"), ("zstd", ".zst"), ("gzip", ".gz")] {
                if !accepted.iter().any(|a| a == token) {
                    continue;
                }
                let sibling = PathBuf::from(format!("{path_str}{ext}"));
                if stat_file(&sibling).await.is_some() {
                    encoding = Some(token);
                    path = sibling;
                    break;
                }
            }
        }
        // One open handle: size, is-file and the streamed bytes all come from it.
        let mut file = tokio::fs::File::open(&path).await.ok()?;
        let meta = file.metadata().await.ok()?;
        if !meta.is_file() {
            return None;
        }
        let size = meta.len();
        let mut builder = Response::builder().header(header::CONTENT_TYPE, ctype);
        if let Some(enc) = encoding {
            builder = builder.header(header::CONTENT_ENCODING, enc).header(header::VARY, "Accept-Encoding");
        }
        let range = req_headers.get(header::RANGE).and_then(|v| v.to_str().ok()).unwrap_or("");
        let is_head = method == Method::HEAD;
        // Range applies only to GET (RFC 9110 14.2): HEAD ignores it.
        let res = if range.is_empty() || is_head {
            let body = if is_head { Body::empty() } else { stream_body(file, size) };
            builder.status(StatusCode::OK).header(header::CONTENT_LENGTH, size).body(body)
        } else {
            let (start, end) = match parse_range(range, size) {
                Some(r) => r,
                None => {
                    return Some(
                        Response::builder()
                            .status(StatusCode::RANGE_NOT_SATISFIABLE)
                            .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                            .body(Body::empty())
                            .ok()?,
                    );
                }
            };
            let len = end - start + 1;
            let body = if is_head {
                Body::empty()
            } else {
                file.seek(SeekFrom::Start(start)).await.ok()?;
                stream_body(file, len)
            };
            builder
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"))
                .header(header::CONTENT_LENGTH, len)
                .body(body)
        };
        let mut res = res.ok()?;
        if INDEX_PATH.is_match(&path.to_string_lossy()) {
            res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
        }
        Some(res)
    }

    async fn static_files(&self, req: Request) -> Response {
        let method = req.method().clone();
        let path = req.uri().path().to_string();
        if method != Method::GET && method != Method::HEAD {
            return http::fallback_404().await;
        }
        let mut res = self.resolve(req.headers(), &method, &path).await;
        if is_assets(&try_decode_uri(&path)) {
            Self::asset_headers(&mut res);
        }
        res
    }

    async fn resolve(&self, headers: &HeaderMap, method: &Method, path: &str) -> Response {
        let filename = try_decode_uri(path);
        if !has_dotdot(&filename) {
            if let Some(res) = self.serve_file(headers, method, &filename).await {
                return res;
            }
        }
        // A missing hashed asset must be a real 404, not the SPA's index.html.
        if is_assets(&filename) || is_api_or_ws(path) {
            return http::fallback_404().await;
        }
        match self.serve_file(headers, method, "index.html").await {
            Some(res) => res,
            None => http::fallback_404().await,
        }
    }

    /// app.ts `/assets/*` middleware: content-hashed files never change.
    fn asset_headers(res: &mut Response) {
        let status = res.status();
        if status == StatusCode::OK || status == StatusCode::NOT_MODIFIED {
            res.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=31536000, immutable"),
            );
            let vary = res
                .headers()
                .get_all(header::VARY)
                .iter()
                .filter_map(|v| v.to_str().ok())
                .collect::<Vec<_>>()
                .join(", ");
            if !VARY_OK.is_match(&vary) {
                res.headers_mut().append(header::VARY, HeaderValue::from_static("Accept-Encoding"));
            }
        } else if status == StatusCode::NOT_FOUND {
            res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        }
    }

    async fn index_html(&self) -> Option<&String> {
        self.index_cache
            .get_or_try_init(|| async { tokio::fs::read(&self.index_path).await.map(|b| String::from_utf8_lossy(&b).into_owned()) })
            .await
            .ok()
    }
}

/// Gallery pages: the page's title and description injected into index.html; anything else
/// (no metadata, failed lookup, unreadable index.html) falls through to the static files.
async fn page_meta(s: Serving, req: Request) -> Response {
    let meta = match meta_for_path(&s.state.db, req.uri().path()).await {
        Ok(meta) => meta,
        Err(err) => {
            tracing::error!("Page metadata lookup failed: {err}");
            return s.static_files(req).await;
        }
    };
    let Some(meta) = meta else { return s.static_files(req).await };
    match s.index_html().await {
        Some(index) => {
            // index.html must be revalidated on every visit: it names the hashed assets.
            let mut res = html(inject_meta(index, &meta));
            res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            res
        }
        None => s.static_files(req).await,
    }
}

pub fn apply(router: Router<AppState>, state: &AppState) -> Router<AppState> {
    if !state.config.is_production {
        return router.fallback(http::fallback_404);
    }
    let index_path = state.config.web_dist.join("index.html");
    let serving = Serving { state: state.clone(), index_path, index_cache: Arc::new(OnceCell::new()) };
    let meta = |s: Serving| get(move |req: Request| page_meta(s.clone(), req));
    router
        .route("/", meta(serving.clone()))
        .route("/templates", meta(serving.clone()))
        .route("/templates/", meta(serving.clone()))
        .route("/templates/{*rest}", meta(serving.clone()))
        .fallback(move |req: Request| {
            let s = serving.clone();
            async move { s.static_files(req).await }
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;

    fn serving(data: &std::path::Path, dist: &std::path::Path) -> Serving {
        let (d, w) = (data.to_string_lossy().into_owned(), dist.to_string_lossy().into_owned());
        let config = Config::from_lookup(move |k| match k {
            "DATA_DIR" => Some(d.clone()),
            "WEB_DIST" => Some(w.clone()),
            _ => None,
        })
        .unwrap();
        let state = AppState::new(config).unwrap();
        Serving { state, index_path: dist.join("index.html"), index_cache: Arc::new(OnceCell::new()) }
    }

    async fn get(s: &Serving, rel: &str, range: Option<&str>) -> (StatusCode, HeaderMap, Vec<u8>) {
        let mut h = HeaderMap::new();
        if let Some(r) = range {
            h.insert(header::RANGE, HeaderValue::from_str(r).unwrap());
        }
        let res = s.serve_file(&h, &Method::GET, rel).await.expect("served");
        let (parts, body) = res.into_parts();
        let bytes = axum::body::to_bytes(body, usize::MAX).await.unwrap().to_vec();
        (parts.status, parts.headers, bytes)
    }

    fn content_range(h: &HeaderMap) -> String {
        h.get(header::CONTENT_RANGE).unwrap().to_str().unwrap().to_string()
    }

    #[tokio::test]
    async fn range_end_equal_to_size_is_clamped() {
        let (data, dist) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        std::fs::write(dist.path().join("a.bin"), b"0123456789").unwrap();
        let s = serving(data.path(), dist.path());
        let (st, h, body) = get(&s, "a.bin", Some("bytes=1-10")).await;
        assert_eq!(st, StatusCode::PARTIAL_CONTENT);
        assert_eq!(content_range(&h), "bytes 1-9/10");
        assert_eq!(h.get(header::CONTENT_LENGTH).unwrap(), "9");
        assert_eq!(body, b"123456789");
    }

    #[tokio::test]
    async fn huge_range_end_is_clamped() {
        let (data, dist) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        std::fs::write(dist.path().join("a.bin"), b"0123456789").unwrap();
        let s = serving(data.path(), dist.path());
        let (st, h, body) = get(&s, "a.bin", Some("bytes=0-18446744073709551615")).await;
        assert_eq!(st, StatusCode::PARTIAL_CONTENT);
        assert_eq!(content_range(&h), "bytes 0-9/10");
        assert_eq!(body, b"0123456789");
    }

    async fn head(s: &Serving, rel: &str, range: &str) -> (StatusCode, HeaderMap, Vec<u8>) {
        let mut h = HeaderMap::new();
        h.insert(header::RANGE, HeaderValue::from_str(range).unwrap());
        let res = s.serve_file(&h, &Method::HEAD, rel).await.expect("served");
        let (parts, body) = res.into_parts();
        let bytes = axum::body::to_bytes(body, usize::MAX).await.unwrap().to_vec();
        (parts.status, parts.headers, bytes)
    }

    #[tokio::test]
    async fn head_ignores_range() {
        let (data, dist) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        std::fs::write(dist.path().join("a.bin"), b"0123456789").unwrap();
        let s = serving(data.path(), dist.path());
        let (st, h, body) = head(&s, "a.bin", "bytes=0-0").await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(h.get(header::CONTENT_LENGTH).unwrap(), "10");
        assert!(h.get(header::CONTENT_RANGE).is_none());
        assert!(body.is_empty());
    }

    #[tokio::test]
    async fn head_range_on_empty_file_is_200() {
        let (data, dist) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        std::fs::write(dist.path().join("e.bin"), b"").unwrap();
        let s = serving(data.path(), dist.path());
        let (st, h, body) = head(&s, "e.bin", "bytes=0-").await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(h.get(header::CONTENT_LENGTH).unwrap(), "0");
        assert!(body.is_empty());
    }

    #[tokio::test]
    async fn oversized_range_start_is_416() {
        let (data, dist) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        std::fs::write(dist.path().join("a.bin"), b"0123456789").unwrap();
        let s = serving(data.path(), dist.path());
        let (st, h, _) = get(&s, "a.bin", Some("bytes=99999999999999999999-")).await;
        assert_eq!(st, StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(content_range(&h), "bytes */10");
    }

    #[tokio::test]
    async fn range_on_empty_file_is_416() {
        let (data, dist) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        std::fs::write(dist.path().join("e.bin"), b"").unwrap();
        let s = serving(data.path(), dist.path());
        let (st, h, body) = get(&s, "e.bin", Some("bytes=0-")).await;
        assert_eq!(st, StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(content_range(&h), "bytes */0");
        assert!(body.is_empty());
    }

    #[tokio::test]
    async fn plus_sign_range_start_is_accepted() {
        let (data, dist) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        std::fs::write(dist.path().join("a.bin"), b"0123456789").unwrap();
        let s = serving(data.path(), dist.path());
        let (st, h, body) = get(&s, "a.bin", Some("bytes=+5-")).await;
        assert_eq!(st, StatusCode::PARTIAL_CONTENT);
        assert_eq!(content_range(&h), "bytes 5-9/10");
        assert_eq!(body, b"56789");
        assert_eq!(parse_int("+5"), Some(5));
    }

    #[test]
    fn percent_plus_hex_is_not_decoded() {
        assert_eq!(try_decode_uri("/a%+0b"), "/a%+0b");
        assert_eq!(try_decode_uri("/%61b"), "/ab");
    }

    #[tokio::test]
    async fn large_file_streams_whole_and_across_chunk_boundary() {
        let (data, dist) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let content: Vec<u8> = (0..210_000u32).map(|i| (i.wrapping_mul(2654435761) >> 13) as u8).collect();
        std::fs::write(dist.path().join("big.bin"), &content).unwrap();
        let s = serving(data.path(), dist.path());
        let (st, h, body) = get(&s, "big.bin", None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(h.get(header::CONTENT_LENGTH).unwrap(), "210000");
        assert!(body == content);
        let (st, h, body) = get(&s, "big.bin", Some("bytes=65000-140000")).await;
        assert_eq!(st, StatusCode::PARTIAL_CONTENT);
        assert_eq!(content_range(&h), "bytes 65000-140000/210000");
        assert!(body == content[65000..=140000]);
    }
}
