//! Production static serving (app.ts:76-118): gallery page metadata, WEB_DIST files and the
//! SPA fallback.

use std::path::PathBuf;
use std::sync::{Arc, LazyLock};

use axum::body::Body;
use axum::extract::Request;
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use regex::Regex;
use tokio::sync::OnceCell;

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
        u8::from_str_radix(std::str::from_utf8(h).ok()?, 16).ok().filter(|_| b[i] == b'%')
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
    let end = t.bytes().take_while(u8::is_ascii_digit).count();
    t[..end].parse().ok()
}

fn accept_encodings(headers: &HeaderMap) -> Vec<String> {
    headers
        .get_all(header::ACCEPT_ENCODING)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(',').map(|t| t.trim().to_string()).collect::<Vec<_>>())
        .collect()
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
        let mut meta = meta?;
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
                if let Some(m) = stat_file(&sibling).await {
                    encoding = Some(token);
                    meta = m;
                    path = sibling;
                    break;
                }
            }
        }
        let size = meta.len();
        let mut builder = Response::builder().header(header::CONTENT_TYPE, ctype);
        if let Some(enc) = encoding {
            builder = builder.header(header::CONTENT_ENCODING, enc).header(header::VARY, "Accept-Encoding");
        }
        let range = req_headers.get(header::RANGE).and_then(|v| v.to_str().ok()).unwrap_or("");
        let is_head = method == Method::HEAD;
        let res = if is_head {
            builder.status(StatusCode::OK).header(header::CONTENT_LENGTH, size).body(Body::empty())
        } else {
            let data = tokio::fs::read(&path).await.ok()?;
            if range.is_empty() {
                builder.status(StatusCode::OK).header(header::CONTENT_LENGTH, size).body(Body::from(data))
            } else {
                let spec = range.replacen("bytes=", "", 1);
                let mut parts = spec.split('-');
                let start = parts.next().and_then(parse_int).unwrap_or(0);
                let mut end = parts.next().and_then(parse_int).filter(|n| *n != 0).unwrap_or(size.saturating_sub(1));
                if size < end.saturating_sub(start) + 1 {
                    end = size.saturating_sub(1);
                }
                if start > end || start >= size {
                    return Some(
                        Response::builder()
                            .status(StatusCode::RANGE_NOT_SATISFIABLE)
                            .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                            .body(Body::empty())
                            .ok()?,
                    );
                }
                let chunk = data[start as usize..=end as usize].to_vec();
                builder
                    .status(StatusCode::PARTIAL_CONTENT)
                    .header(header::ACCEPT_RANGES, "bytes")
                    .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"))
                    .header(header::CONTENT_LENGTH, chunk.len())
                    .body(Body::from(chunk))
            }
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
        if is_assets(&path) {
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
        if is_assets(path) || is_api_or_ws(path) {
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
