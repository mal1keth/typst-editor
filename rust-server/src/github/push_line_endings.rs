//! Push repair of CRLF files (N9, D-905, D-909; translated from
//! apps/server/src/lib/push-line-endings.ts @ d9c8aed).

use std::collections::HashMap;
use std::fmt::Display;
use std::future::Future;

use futures_util::stream::StreamExt;

use super::sync::git_blob_sha;
use crate::line_endings::{apply_eol, detect_eol, Eol};

/// A changed file of a push: its path and the bytes to upload (`PushFile`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushFile {
    pub path: String,
    pub content: Vec<u8>,
}

const MAX_IN_FLIGHT: usize = 5;

const TEXT_EXTS: &[&str] = &[
    ".typ", ".txt", ".md", ".bib", ".csv", ".json", ".yaml", ".yml", ".toml", ".xml", ".html", ".css", ".js", ".ts",
];

/// github.ts `isTextPath`.
pub fn is_text_path(path: &str) -> bool {
    let lower = path.to_lowercase();
    TEXT_EXTS.iter().any(|e| lower.ends_with(e))
}

/// Bytes as a latin1 string (`buf.toString("latin1")`): each byte is one char U+0000..U+00FF.
fn latin1_decode(bytes: &[u8]) -> String {
    bytes.iter().map(|&b| b as char).collect()
}

/// A latin1 string back to bytes (`Buffer.from(s, "latin1")`). Every char here came from
/// `latin1_decode` or is "\r"/"\n", so it fits in one byte.
fn latin1_encode(s: &str) -> Vec<u8> {
    s.chars().map(|c| c as u32 as u8).collect()
}

/// Whether the blob `remote_sha` is `local`, a text with LF only, with every line ending in CRLF.
pub fn is_crlf_of(local: &[u8], remote_sha: &str) -> bool {
    !local.contains(&b'\r')
        && local.contains(&b'\n')
        && git_blob_sha(&latin1_encode(&apply_eol(&latin1_decode(local), Eol::Crlf))) == remote_sha
}

/// push-line-endings.ts `matchRemoteLineEndings` (D-905). For each file in `files` that is in
/// `remote_blobs` (path -> remote blob sha), for which `is_text(path)` is true, and whose content
/// has no 0x0D byte and at least one 0x0A byte: fetch the remote blob. If detect_eol of the remote
/// as latin1 is CRLF, convert the local bytes to CRLF (latin1 round trip, D-902). If the converted
/// bytes' git blob sha equals the remote sha, drop the file: it differs only in line endings.
/// Otherwise return it with the converted bytes. Any other file, a remote that is not CRLF, or a
/// failed fetch: returned with its bytes unchanged (a failed fetch is logged, D-909).
/// Returns the files in input order (minus dropped ones). At most 5 fetches in flight.
pub async fn match_remote_line_endings<F, Fut, E>(
    files: Vec<PushFile>,
    remote_blobs: &HashMap<String, String>,
    get_remote_blob: F,
    is_text: impl Fn(&str) -> bool,
) -> Vec<PushFile>
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<u8>, E>>,
    E: Display,
{
    let candidates: Vec<usize> = files
        .iter()
        .enumerate()
        .filter(|(_, f)| {
            remote_blobs.contains_key(&f.path)
                && is_text(&f.path)
                && !f.content.contains(&0x0d)
                && f.content.contains(&0x0a)
        })
        .map(|(i, _)| i)
        .collect();

    // idx -> None (drop) or Some(new bytes); untouched files keep their bytes.
    let get_remote_blob = &get_remote_blob;
    let files_ref = &files;
    let outcomes: Vec<(usize, Option<Option<Vec<u8>>>)> = futures_util::stream::iter(candidates)
        .map(|idx| async move {
            let f = &files_ref[idx];
            let remote_sha = &remote_blobs[&f.path];
            match get_remote_blob(remote_sha.clone()).await {
                Ok(remote) => {
                    if detect_eol(&latin1_decode(&remote)) != Eol::Crlf {
                        return (idx, None);
                    }
                    let crlf = latin1_encode(&apply_eol(&latin1_decode(&f.content), Eol::Crlf));
                    let out = if git_blob_sha(&crlf) == *remote_sha { None } else { Some(crlf) };
                    (idx, Some(out))
                }
                Err(e) => {
                    tracing::warn!(
                        "Push: could not read the remote copy of {} to match its line endings ({e}); pushing it as it is",
                        serde_json::Value::String(f.path.clone())
                    );
                    (idx, None)
                }
            }
        })
        .buffer_unordered(MAX_IN_FLIGHT)
        .collect()
        .await;

    let mut changes: HashMap<usize, Option<Vec<u8>>> =
        outcomes.into_iter().filter_map(|(i, o)| o.map(|o| (i, o))).collect();
    files
        .into_iter()
        .enumerate()
        .filter_map(|(i, f)| match changes.remove(&i) {
            None => Some(f),
            Some(None) => None,
            Some(Some(content)) => Some(PushFile { path: f.path, content }),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    fn pf(path: &str, content: &[u8]) -> PushFile {
        PushFile { path: path.into(), content: content.to_vec() }
    }

    fn store(blobs: &[&[u8]]) -> HashMap<String, Vec<u8>> {
        blobs.iter().map(|b| (git_blob_sha(b), b.to_vec())).collect()
    }

    #[tokio::test]
    async fn converts_drops_and_keeps() {
        let remote_crlf: &[u8] = b"l1\r\nl2\r\n";
        let remote_eol_only: &[u8] = b"a\r\nb\r\n";
        let remote_lf: &[u8] = b"a\nb\n";
        let blobs = store(&[remote_crlf, remote_eol_only, remote_lf]);
        let remote: HashMap<String, String> = [
            ("crlf.typ", remote_crlf),
            ("eol.typ", remote_eol_only),
            ("lf.typ", remote_lf),
            ("bin.png", remote_crlf),
            ("hascr.typ", remote_crlf),
            ("nolf.typ", remote_crlf),
        ]
        .iter()
        .map(|(p, b)| (p.to_string(), git_blob_sha(b)))
        .collect();
        let files = vec![
            pf("crlf.typ", b"l1\nL2\n"),
            pf("eol.typ", b"a\nb\n"),
            pf("lf.typ", b"a\nB\n"),
            pf("bin.png", b"x\ny\n"),
            pf("hascr.typ", b"x\r\ny\n"),
            pf("nolf.typ", b"xy"),
            pf("new.typ", b"n\n"),
        ];
        let fetched = Mutex::new(Vec::new());
        let out = match_remote_line_endings(
            files,
            &remote,
            |sha| {
                fetched.lock().unwrap().push(sha.clone());
                let b = blobs.get(&sha).cloned();
                async move { b.ok_or("404") }
            },
            is_text_path,
        )
        .await;
        assert_eq!(
            out,
            vec![
                pf("crlf.typ", b"l1\r\nL2\r\n"),
                pf("lf.typ", b"a\nB\n"),
                pf("bin.png", b"x\ny\n"),
                pf("hascr.typ", b"x\r\ny\n"),
                pf("nolf.typ", b"xy"),
                pf("new.typ", b"n\n"),
            ]
        );
        // only the three candidates were fetched
        assert_eq!(fetched.lock().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn latin1_round_trip_is_byte_exact() {
        // invalid UTF-8 and non-ASCII bytes survive the conversion
        let local: &[u8] = b"\xe9\xff\n\xc3\xa9\n";
        let remote_bytes: &[u8] = b"old\r\n";
        let remote: HashMap<String, String> = [("a.txt".to_string(), git_blob_sha(remote_bytes))].into();
        let out = match_remote_line_endings(
            vec![pf("a.txt", local)],
            &remote,
            |_| async move { Ok::<_, String>(remote_bytes.to_vec()) },
            is_text_path,
        )
        .await;
        assert_eq!(out, vec![pf("a.txt", b"\xe9\xff\r\n\xc3\xa9\r\n")]);
    }

    #[tokio::test]
    async fn failed_fetch_pushes_as_is() {
        let remote: HashMap<String, String> = [("a.typ".to_string(), "deadbeef".to_string())].into();
        let out = match_remote_line_endings(
            vec![pf("a.typ", b"a\nb\n")],
            &remote,
            |_| async move { Err::<Vec<u8>, _>("500") },
            is_text_path,
        )
        .await;
        assert_eq!(out, vec![pf("a.typ", b"a\nb\n")]);
    }

    #[tokio::test]
    async fn at_most_five_in_flight() {
        let remote_bytes: &[u8] = b"x\n";
        let n = 12;
        let files: Vec<PushFile> = (0..n).map(|i| pf(&format!("f{i}.typ"), b"y\n")).collect();
        let remote: HashMap<String, String> =
            (0..n).map(|i| (format!("f{i}.typ"), git_blob_sha(remote_bytes))).collect();
        let (live, peak) = (AtomicUsize::new(0), AtomicUsize::new(0));
        let out = match_remote_line_endings(
            files.clone(),
            &remote,
            |_| {
                let (live, peak) = (&live, &peak);
                async move {
                    let now = live.fetch_add(1, Ordering::SeqCst) + 1;
                    peak.fetch_max(now, Ordering::SeqCst);
                    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
                    live.fetch_sub(1, Ordering::SeqCst);
                    Ok::<_, String>(remote_bytes.to_vec())
                }
            },
            is_text_path,
        )
        .await;
        assert_eq!(out, files);
        assert_eq!(peak.load(Ordering::SeqCst), 5);
    }
}
