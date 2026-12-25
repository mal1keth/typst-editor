//! `POST /api/projects/import-latex`: a LaTeX project, as a zip or one `.tex` file, becomes a new Typst
//! project (docs/latex-import.md). All but the conversion is the zip import's (D-313).

use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, BufWriter, ErrorKind, Read, Write};
use std::process::{Command, Stdio};

use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use axum::{Json, Router};
use latex_import::{convert, Limits};
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;

use crate::error::AppError;
use crate::routes::project_zip::{import, unzip, Archive, ImportLimits};
use crate::routes::projects::bad;
use crate::state::AppState;

/// Tells the binary to be the process that converts.
pub const ARG: &str = "--convert-latex";

pub fn router() -> Router<AppState> {
    Router::new().route("/api/projects/import-latex", post(import_latex))
}

/// Answers with the project, and in `report` what the conversion could not do.
async fn import_latex(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>), AppError> {
    let (mut project, report) = import(state, headers, q, body, read_latex).await?;
    project["report"] = report.into();
    Ok((StatusCode::CREATED, Json(project)))
}

fn read_latex(bytes: &[u8], limits: ImportLimits, inflated: &mut u64) -> Result<Archive, AppError> {
    let (files, folder) = if bytes.starts_with(b"PK") {
        unzip(bytes, limits, inflated)?
    } else {
        (vec![("main.tex".to_owned(), bytes.to_vec())], None)
    };
    let failed = |why: io::Error| {
        tracing::warn!("A LaTeX conversion failed: {why}");
        bad("The document could not be converted")
    };
    let (answer, files) = convert_apart(&files, limits.max_file_bytes).map_err(failed)?;
    let (title, report) = answer.map_err(bad)?;
    Ok(Archive { files, stripped: title.or(folder), main_file: "main.typ".into(), report })
}

type Files = Vec<(String, Vec<u8>)>;
/// What the process answers before the files: the title and the report, or why there is none.
type Answer = Result<(Option<String>, Vec<String>), String>;

/// The converter reads untrusted input, so it runs in a process of its own: this binary with `ARG`,
/// which gets the files on stdin and answers on stdout.
fn convert_apart(files: &Files, max_file_bytes: u64) -> io::Result<(Answer, Files)> {
    let mut child = Command::new(std::env::current_exe()?)
        .arg(ARG)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // A panic message can quote the document.
        .stderr(Stdio::null())
        .spawn()?;
    // It reads everything before it answers, so neither side waits for the other.
    let sent = child.stdin.take().map_or(Ok(()), |pipe| send(pipe, &max_file_bytes, files));
    let answer = child.stdout.take().ok_or(ErrorKind::BrokenPipe.into()).and_then(receive);
    let status = child.wait()?;
    if !status.success() {
        return Err(io::Error::other(status.to_string()));
    }
    sent.and(answer)
}

/// The process's side.
pub fn run() -> i32 {
    // The kernel ends the process at either limit, whatever the converter does.
    for (what, most) in [(libc::RLIMIT_AS, 1 << 30), (libc::RLIMIT_CPU, 30), (libc::RLIMIT_CORE, 0)] {
        let limit = libc::rlimit { rlim_cur: most, rlim_max: most };
        // SAFETY: setrlimit only reads the struct it is given.
        if unsafe { libc::setrlimit(what, &limit) } != 0 {
            return 1;
        }
    }
    let work = || {
        let (max_file_bytes, files) = receive::<usize>(io::stdin().lock())?;
        let output_bytes = Limits::default().output_bytes.min(max_file_bytes);
        let (answer, files): (Answer, Files) = match convert(files, Limits { output_bytes, ..Limits::default() }) {
            Ok(done) => {
                let title = done.title.map(|t| t.chars().take(200).collect());
                (Ok((title, done.notes.iter().map(ToString::to_string).collect())), done.files)
            }
            Err(e) => (Err(e.to_string()), Vec::new()),
        };
        send(io::stdout().lock(), &answer, &files)
    };
    work().map_or(1, |()| 0)
}

/// One line of JSON with `head` and the files' paths and lengths, then the files.
fn send(to: impl Write, head: &impl Serialize, files: &Files) -> io::Result<()> {
    let mut to = BufWriter::new(to);
    let list: Vec<(&str, usize)> = files.iter().map(|(path, bytes)| (&path[..], bytes.len())).collect();
    serde_json::to_writer(&mut to, &(head, list))?;
    to.write_all(b"\n")?;
    files.iter().try_for_each(|(_, bytes)| to.write_all(bytes))?;
    to.flush()
}

fn receive<H: DeserializeOwned>(from: impl Read) -> io::Result<(H, Files)> {
    let mut from = BufReader::new(from);
    let mut line = Vec::new();
    from.read_until(b'\n', &mut line)?;
    let (head, list): (H, Vec<(String, usize)>) = serde_json::from_slice(&line)?;
    let files = list.into_iter().map(|(path, len)| {
        let mut bytes = vec![0; len];
        from.read_exact(&mut bytes).map(|()| (path, bytes))
    });
    Ok((head, files.collect::<io::Result<_>>()?))
}
