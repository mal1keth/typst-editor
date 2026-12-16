//! One thumbnail render through the Typst CLI (lib/thumbnails.ts:60-201, D-026).

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::Duration;

use regex::Regex;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::config::Config;
use crate::db::Db;
use crate::security::paths::resolve_project_path;
use crate::templates::{find_template, is_valid_template_slug};

pub const MAX_OUTPUT_BYTES: usize = 1024 * 1024;
const MAX_REASON_LINES: usize = 3;
const MAX_REASON_CHARS: usize = 300;
/// Largest PNG a render may produce; anything bigger counts as a failed render.
pub const MAX_THUMBNAIL_BYTES: u64 = 2 * 1024 * 1024;
const MAX_SCANNED_FILE_BYTES: u64 = 1024 * 1024;
const NO_NETWORK: &str = "http://127.0.0.1:9";

static MISSING_BINARY_LOGGED: AtomicBool = AtomicBool::new(false);

fn package_import_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#""@[A-Za-z0-9_-]+/"#).expect("valid regex"))
}

/// Why a render failed.
#[derive(Debug)]
pub enum RenderError {
    /// The binary does not exist.
    NotFound,
    /// Killed after the timeout (the timeout, for the message).
    TimedOut(Duration),
    /// The compiler exited non-zero.
    Typst { stderr: String, status: String },
    /// Anything else, with its message.
    Other(String),
}

fn other(msg: impl Into<String>) -> RenderError {
    RenderError::Other(msg.into())
}

/// `thumbnails/<slug>.png` directory of the data dir.
pub fn thumbnails_dir(config: &Config) -> PathBuf {
    config.data_dir.join("thumbnails")
}

/// A short, single-line reason for a failed render.
pub(crate) fn failure_reason(err: &RenderError) -> String {
    match err {
        RenderError::NotFound => "Typst CLI not found".to_string(),
        RenderError::Other(msg) => msg.clone(),
        RenderError::TimedOut(d) => {
            let ms = d.as_millis();
            if ms % 1000 == 0 {
                format!("timed out after {} s", ms / 1000)
            } else {
                format!("timed out after {} s", ms as f64 / 1000.0)
            }
        }
        RenderError::Typst { stderr, status } => {
            let lines: Vec<&str> =
                stderr.split('\n').map(str::trim).filter(|l| !l.is_empty()).take(MAX_REASON_LINES).collect();
            let reason =
                if lines.is_empty() { format!("typst exited with {status}") } else { lines.join(" / ") };
            if reason.chars().count() > MAX_REASON_CHARS {
                let cut: String = reason.chars().take(MAX_REASON_CHARS).collect();
                format!("{cut}…")
            } else {
                reason
            }
        }
    }
}

/// True the first time it is called for `flag`.
pub(crate) fn first_time(flag: &AtomicBool) -> bool {
    !flag.swap(true, Ordering::SeqCst)
}

/// Whether any .typ file under `dir` (recursively; symlinks not followed, files over
/// 1 MiB skipped) imports a Typst package.
pub(crate) fn imports_typst_package(dir: &Path) -> std::io::Result<bool> {
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let ft = entry.file_type()?;
        let path = entry.path();
        if ft.is_dir() {
            if imports_typst_package(&path)? {
                return Ok(true);
            }
        } else if ft.is_file() && entry.file_name().to_string_lossy().ends_with(".typ") {
            if entry.metadata()?.len() > MAX_SCANNED_FILE_BYTES {
                continue;
            }
            let bytes = std::fs::read(&path)?;
            if package_import_re().is_match(&String::from_utf8_lossy(&bytes)) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

async fn run_typst(
    config: &Config,
    args: &[String],
    cwd: &Path,
    package_dir: &Path,
) -> Result<(), RenderError> {
    // Emptied each time, so a package that somehow got cached is never reused.
    let _ = tokio::fs::remove_dir_all(package_dir).await;
    tokio::fs::create_dir_all(package_dir).await.map_err(|e| other(e.to_string()))?;

    let mut cmd = Command::new(&config.typst_bin);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .env("TYPST_PACKAGE_PATH", package_dir)
        .env("TYPST_PACKAGE_CACHE_PATH", package_dir);
    for k in ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"] {
        cmd.env(k, NO_NETWORK);
    }
    cmd.env("NO_PROXY", "").env("no_proxy", "");

    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            RenderError::NotFound
        } else {
            other(e.to_string())
        }
    })?;
    let mut stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");

    let work = async {
        let (mut out_len, mut err_buf) = (0usize, Vec::new());
        let (mut out_done, mut err_done) = (false, false);
        let (mut b1, mut b2) = (vec![0u8; 8192], vec![0u8; 8192]);
        let mut overflow = false;
        while !(out_done && err_done) {
            tokio::select! {
                r = stdout.read(&mut b1), if !out_done => match r {
                    Ok(0) | Err(_) => out_done = true,
                    Ok(n) => { out_len += n; if out_len > MAX_OUTPUT_BYTES { overflow = true; } }
                },
                r = stderr.read(&mut b2), if !err_done => match r {
                    Ok(0) | Err(_) => err_done = true,
                    Ok(n) => {
                        if err_buf.len() + n > MAX_OUTPUT_BYTES { overflow = true; }
                        else { err_buf.extend_from_slice(&b2[..n]); }
                    }
                },
            }
            if overflow {
                let _ = child.start_kill();
                let _ = child.wait().await;
                return Err(other(format!("typst output exceeded {MAX_OUTPUT_BYTES} bytes")));
            }
        }
        let status = child.wait().await.map_err(|e| other(e.to_string()))?;
        if status.success() {
            Ok(())
        } else {
            Err(RenderError::Typst {
                stderr: String::from_utf8_lossy(&err_buf).into_owned(),
                status: status.to_string(),
            })
        }
    };
    match tokio::time::timeout(config.thumbnail_timeout, work).await {
        Ok(r) => r,
        Err(_) => {
            let _ = child.start_kill();
            let _ = child.wait().await;
            Err(RenderError::TimedOut(config.thumbnail_timeout))
        }
    }
}

async fn render_inner(
    config: &Config,
    db: &Db,
    slug: &str,
    tmp_out: &mut Option<PathBuf>,
) -> Result<bool, RenderError> {
    let template = match find_template(db, slug).await {
        Ok(Some(t)) => t,
        Ok(None) => return Ok(false),
        Err(e) => return Err(other(format!("{e:?}"))),
    };
    let projects_dir = config.data_dir.join("projects");
    let dir = resolve_project_path(&projects_dir, &template.id, None).map_err(|_| other("invalid path"))?;
    resolve_project_path(&projects_dir, &template.id, Some(&template.main_file))
        .map_err(|_| other("invalid path"))?;
    if !dir.exists() {
        return Err(other("the project directory is missing"));
    }
    let scan_dir = dir.clone();
    let imports = tokio::task::spawn_blocking(move || imports_typst_package(&scan_dir))
        .await
        .map_err(|e| other(e.to_string()))?
        .map_err(|e| other(e.to_string()))?;
    if imports {
        return Err(other("template imports a Typst package"));
    }

    let thumbs = thumbnails_dir(config);
    let out_file = thumbs.join(format!("{slug}.png"));
    tokio::fs::create_dir_all(&thumbs).await.map_err(|e| other(e.to_string()))?;
    let tmp = thumbs.join(format!(".{slug}.{}.tmp.png", nanoid::nanoid!(8)));
    *tmp_out = Some(tmp.clone());

    let args: Vec<String> = [
        "compile",
        "--root",
        &dir.to_string_lossy(),
        "--font-path",
        &config.typst_font_dir.to_string_lossy(),
        "--ignore-system-fonts",
        "--format",
        "png",
        "--pages",
        "1",
        "--ppi",
        "50",
        &template.main_file,
        &tmp.to_string_lossy(),
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    run_typst(config, &args, &dir, &thumbs.join(".typst-packages")).await?;

    let meta = tokio::fs::metadata(&tmp).await.map_err(|_| other("the compiler wrote no output"))?;
    if meta.len() > MAX_THUMBNAIL_BYTES {
        return Err(other(format!(
            "the output is {} bytes, over the {MAX_THUMBNAIL_BYTES}-byte limit",
            meta.len()
        )));
    }
    tokio::fs::rename(&tmp, &out_file).await.map_err(|e| other(e.to_string()))?;
    *tmp_out = None;
    Ok(true)
}

/// Renders the first page of the visible template `slug` to its thumbnail file. Renders to
/// a temp file beside it and renames into place only on success. Returns false on any
/// failure (logged; a missing binary only once per process); never panics.
pub async fn render_thumbnail(config: &Config, db: &Db, slug: &str) -> bool {
    if !is_valid_template_slug(slug) {
        return false;
    }
    let mut tmp_out: Option<PathBuf> = None;
    let result = render_inner(config, db, slug, &mut tmp_out).await;
    if let Some(tmp) = tmp_out {
        let _ = tokio::fs::remove_file(&tmp).await;
    }
    match result {
        Ok(ok) => ok,
        Err(RenderError::NotFound) => {
            if first_time(&MISSING_BINARY_LOGGED) {
                tracing::warn!(
                    "Thumbnails: Typst CLI not found ({}); template thumbnails will not be rendered",
                    config.typst_bin
                );
            }
            false
        }
        Err(e) => {
            tracing::warn!("Thumbnails: rendering {slug} failed: {}", failure_reason(&e));
            false
        }
    }
}
