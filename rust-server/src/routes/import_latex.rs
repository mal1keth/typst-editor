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

use crate::auth::session::require_auth;
use crate::error::AppError;
use crate::routes::project_zip::{import, unzip, Archive, Files, ImportLimits, UserGuard};
use crate::routes::projects::bad;
use crate::state::AppState;

/// Tells the binary to be the process that converts.
pub const ARG: &str = "--convert-latex";

pub fn router() -> Router<AppState> {
    Router::new().route("/api/projects/import-latex", post(import_latex))
}

/// Answers with the project, and in `report` what the conversion could not do or changed.
async fn import_latex(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>), AppError> {
    // One user's conversions, which take seconds, don't fill the queue all imports wait in.
    let user = require_auth(&state, &headers).await?.user_id;
    let guard = UserGuard::importing(&user)
        .ok_or_else(|| AppError::json(StatusCode::TOO_MANY_REQUESTS, "An import is already in progress."))?;
    let read = move |bytes: &[u8], limits: ImportLimits, inflated: &mut u64| {
        let _held = guard;
        read_latex(bytes, limits, inflated)
    };
    let (mut project, report) = import(state, headers, q, body, read).await?;
    project["report"] = report.into();
    Ok((StatusCode::CREATED, Json(project)))
}

fn read_latex(bytes: &[u8], limits: ImportLimits, inflated: &mut u64) -> Result<Archive, AppError> {
    let (files, folder) = if bytes.starts_with(b"PK") {
        // Only the entries cited are kept, so a bibliography may be larger than what is stored.
        let max_bib_bytes = if limits.guest { limits.max_bib_bytes } else { Limits::default().bib_bytes as u64 };
        unzip(bytes, ImportLimits { max_bib_bytes, ..limits }, inflated)?
    } else {
        (vec![("main.tex".to_owned(), bytes.to_vec())], None)
    };
    let (answer, files) = convert_apart(files, limits)?;
    let (title, report) = answer.map_err(bad)?;
    // What came in was within the limits; what the macros made of it may not be.
    let size = |bytes: &Vec<u8>| bytes.len() as u64;
    if let Some((path, bytes)) = files.iter().find(|(_, bytes)| size(bytes) > limits.max_file_bytes) {
        return Err(limits.file_error(path, size(bytes)));
    }
    if files.iter().map(|(_, bytes)| size(bytes)).sum::<u64>() > limits.max_total_bytes {
        return Err(limits.total_error());
    }
    let main_file = files.first().map(|f| f.0.clone()).unwrap_or_default();
    Ok(Archive { files, stripped: title.or(folder), main_file, report })
}

/// What the process answers before the files: the title and the report, or why there is none.
type Answer = Result<(Option<String>, Vec<String>), String>;

/// The converter reads untrusted input, so it runs in a process of its own: this binary with `ARG`,
/// which gets the files on stdin and answers on stdout.
fn convert_apart(files: Files, limits: ImportLimits) -> Result<(Answer, Files), AppError> {
    let mut child = Command::new(std::env::current_exe().map_err(AppError::internal)?)
        .arg(ARG)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // A panic message can quote the document.
        .stderr(Stdio::null())
        .spawn()
        .map_err(AppError::internal)?;
    // It reads everything before it answers, so neither side waits for the other.
    let sent = child.stdin.take().map_or(Ok(()), |pipe| send(pipe, &(limits.max_file_bytes, limits.max_total_bytes), &files));
    drop(files);
    // Twice the limit: enough to tell the user what is too large, and an end to whatever is sent.
    let most = 2 * limits.max_total_bytes;
    let answer = child.stdout.take().ok_or(ErrorKind::BrokenPipe.into()).and_then(|pipe| receive(pipe.take(most)));
    let status = child.wait().map_err(AppError::internal)?;
    match sent.and(answer) {
        Ok(answer) if status.success() => Ok(answer),
        other => {
            // Not the error's text, which can quote the document.
            tracing::warn!("A LaTeX conversion failed: {status}, {:?}", other.err().map(|e| e.kind()));
            Err(bad("The document could not be converted"))
        }
    }
}

/// The process's side.
pub fn run() -> i32 {
    // The kernel ends the process at either limit, whatever the converter does.
    for (what, most) in [(libc::RLIMIT_AS, 1 << 30), (libc::RLIMIT_CPU, 30), (libc::RLIMIT_CORE, 0)] {
        let limit = libc::rlimit { rlim_cur: most, rlim_max: most };
        // SAFETY: setrlimit only reads the struct it is given.
        // macOS has no limit on the address space.
        if unsafe { libc::setrlimit(what, &limit) } != 0 && cfg!(target_os = "linux") {
            return 1;
        }
    }
    let work = || {
        let ((max_file_bytes, max_total_bytes), files) = receive::<(usize, usize)>(io::stdin().lock())?;
        let limits = Limits::default();
        let output_bytes = limits.output_bytes.min(max_file_bytes);
        // What is left over is for the template and the report.
        let total_bytes = limits.total_bytes.min(max_total_bytes) - (1 << 20);
        let (answer, files): (Answer, Files) = match convert(files, Limits { output_bytes, total_bytes, ..limits }) {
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
        // Room is made as the bytes come, not for the length that was announced.
        let mut bytes = Vec::new();
        match from.by_ref().take(len as u64).read_to_end(&mut bytes)? {
            n if n == len => Ok((path, bytes)),
            _ => Err(ErrorKind::UnexpectedEof.into()),
        }
    });
    Ok((head, files.collect::<io::Result<_>>()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_answer_shorter_than_it_says_is_refused() {
        let files = vec![("a".to_owned(), b"xy".to_vec())];
        let mut sent = Vec::new();
        send(&mut sent, &1, &files).unwrap();
        assert_eq!(receive::<u8>(&sent[..]).unwrap(), (1, files));
        assert!(receive::<u8>(&sent[..sent.len() - 1]).is_err());
        assert!(receive::<u8>(format!("[1,[[\"a\",{}]]]\nxy", usize::MAX).as_bytes()).is_err());
    }
}
