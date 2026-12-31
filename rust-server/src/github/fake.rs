//! A fake GitHub REST API for Stage C unit tests: one repository `o/r`.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use percent_encoding::percent_decode_str;
use serde_json::{json, Value};
use sha1::{Digest, Sha1};

use crate::github::sync::git_blob_sha;

const DOCS: &str = "https://docs.github.com/rest";

fn sha1_hex(s: &[u8]) -> String {
    Sha1::digest(s).iter().map(|b| format!("{b:02x}")).collect()
}

#[derive(Default)]
struct Inner {
    counter: u64,
    blobs: HashMap<String, Vec<u8>>,
    /// commit sha -> (root tree sha, parents)
    commits: HashMap<String, (String, Vec<String>)>,
    /// tree sha and commit sha -> full recursive entry list
    trees: HashMap<String, Vec<Value>>,
    branches: HashMap<String, String>,
    /// tree and commit shas whose list is cut before its last entry
    cut: Vec<String>,
    failures: Vec<(String, String, u16, String)>,
    delays: Vec<(String, String, u64)>,
    log: Vec<String>,
    created_blobs: Vec<Vec<u8>>,
    created_trees: Vec<Value>,
    created_commits: Vec<Value>,
    ref_updates: Vec<(String, String)>,
    created_refs: Vec<(String, String)>,
    pulls: Vec<Value>,
}

type Shared = Arc<Mutex<Inner>>;

pub struct FakeGithub {
    pub url: String,
    inner: Shared,
}

/// Full entry list for `files` (path -> (blob sha, size)); folders are keyed by `key`.
fn build_entries(files: &BTreeMap<String, (String, usize)>, key: &str) -> Vec<Value> {
    let mut all: BTreeMap<String, Value> = BTreeMap::new();
    for (path, (sha, size)) in files {
        let parts: Vec<&str> = path.split('/').collect();
        for n in 1..parts.len() {
            let dir = parts[..n].join("/");
            let dsha = sha1_hex(format!("dir:{key}:{dir}").as_bytes());
            all.insert(dir.clone(), json!({"path": dir, "mode": "040000", "type": "tree", "sha": dsha}));
        }
        all.insert(path.clone(), json!({"path": path, "mode": "100644", "type": "blob", "sha": sha, "size": size}));
    }
    all.into_values().collect()
}

fn blob_files(entries: &[Value]) -> BTreeMap<String, (String, usize)> {
    entries
        .iter()
        .filter(|e| e["type"] == "blob")
        .map(|e| {
            (
                e["path"].as_str().unwrap_or("").to_string(),
                (e["sha"].as_str().unwrap_or("").to_string(), e["size"].as_u64().unwrap_or(0) as usize),
            )
        })
        .collect()
}

impl FakeGithub {
    pub async fn start() -> FakeGithub {
        let inner: Shared = Arc::new(Mutex::new(Inner::default()));
        let app = Router::new().fallback(handler).with_state(inner.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        FakeGithub { url, inner }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap()
    }

    /// A commit holding exactly `files`; moves `branch`; returns its sha.
    pub fn commit(&self, branch: &str, files: &[(&str, &[u8])]) -> String {
        let mut g = self.lock();
        g.counter += 1;
        let commit = sha1_hex(format!("commit:{}", g.counter).as_bytes());
        let tree = sha1_hex(format!("tree:{commit}").as_bytes());
        let mut map = BTreeMap::new();
        for (path, bytes) in files {
            let sha = git_blob_sha(bytes);
            g.blobs.insert(sha.clone(), bytes.to_vec());
            map.insert(path.to_string(), (sha, bytes.len()));
        }
        let entries = build_entries(&map, &commit);
        let parents: Vec<String> = g.branches.get(branch).cloned().into_iter().collect();
        g.trees.insert(tree.clone(), entries.clone());
        g.trees.insert(commit.clone(), entries);
        g.commits.insert(commit.clone(), (tree, parents));
        g.branches.insert(branch.to_string(), commit.clone());
        commit
    }

    /// From now on the list of this commit's files lacks the last one and says so.
    pub fn cut(&self, commit: &str) {
        let tree = self.tree_of(commit);
        self.lock().cut.extend([commit.to_string(), tree]);
    }

    pub fn tree_of(&self, commit: &str) -> String {
        self.lock().commits.get(commit).map(|c| c.0.clone()).unwrap_or_default()
    }

    pub fn branch_sha(&self, branch: &str) -> Option<String> {
        self.lock().branches.get(branch).cloned()
    }

    pub fn fail(&self, method: &str, path_part: &str, status: u16, message: &str) {
        self.lock().failures.push((method.to_string(), path_part.to_string(), status, message.to_string()));
    }

    /// Requests matching like `fail` rules sleep `ms` before being answered normally.
    pub fn delay(&self, method: &str, path_part: &str, ms: u64) {
        self.lock().delays.push((method.to_string(), path_part.to_string(), ms));
    }

    pub fn clear_failures(&self) {
        let mut g = self.lock();
        g.failures.clear();
        g.delays.clear();
    }

    pub fn log(&self) -> Vec<String> {
        self.lock().log.clone()
    }

    pub fn created_blobs(&self) -> Vec<Vec<u8>> {
        self.lock().created_blobs.clone()
    }

    pub fn created_trees(&self) -> Vec<Value> {
        self.lock().created_trees.clone()
    }

    pub fn created_commits(&self) -> Vec<Value> {
        self.lock().created_commits.clone()
    }

    pub fn ref_updates(&self) -> Vec<(String, String)> {
        self.lock().ref_updates.clone()
    }

    pub fn created_refs(&self) -> Vec<(String, String)> {
        self.lock().created_refs.clone()
    }

    pub fn pulls(&self) -> Vec<Value> {
        self.lock().pulls.clone()
    }
}

fn reply(status: u16, v: Value) -> Response {
    (StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), Json(v)).into_response()
}

fn not_found() -> Response {
    reply(404, json!({"message": "Not Found"}))
}

async fn handler(State(st): State<Shared>, method: Method, uri: Uri, body: Bytes) -> Response {
    let wait = {
        let g = st.lock().unwrap();
        g.delays.iter().find(|(m, p, _)| m == method.as_str() && uri.path().contains(p.as_str())).map(|d| d.2)
    };
    if let Some(ms) = wait {
        tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
    }
    answer(st, method, uri, body)
}

fn answer(st: Shared, method: Method, uri: Uri, body: Bytes) -> Response {
    let path = uri.path().to_string();
    let query = uri.query().map(String::from);
    let mut g = st.lock().unwrap();
    g.log.push(match &query {
        Some(q) => format!("{method} {path}?{q}"),
        None => format!("{method} {path}"),
    });
    if let Some((_, _, status, message)) =
        g.failures.iter().find(|(m, p, _, _)| m == method.as_str() && path.contains(p.as_str()))
    {
        return reply(*status, json!({"message": message, "documentation_url": DOCS}));
    }
    let rest = if path == "/repos/o/r" {
        ""
    } else if let Some(r) = path.strip_prefix("/repos/o/r/") {
        r
    } else {
        return not_found();
    };
    let json_body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let decode = |s: &str| percent_decode_str(s).decode_utf8_lossy().into_owned();

    if method == Method::GET {
        if rest.is_empty() {
            return reply(
                200,
                json!({"name":"r","full_name":"o/r","owner":{"login":"o"},"private":false,"default_branch":"main"}),
            );
        }
        if let Some(r) = rest.strip_prefix("git/ref/") {
            let r = decode(r);
            return match r.strip_prefix("heads/").and_then(|b| g.branches.get(b)) {
                Some(sha) => reply(200, json!({"ref": format!("refs/{r}"), "object": {"sha": sha, "type": "commit"}})),
                None => not_found(),
            };
        }
        if let Some(sha) = rest.strip_prefix("git/trees/") {
            let Some(entries) = g.trees.get(&decode(sha)) else { return not_found() };
            let cut = g.cut.contains(&decode(sha));
            let recursive = query.as_deref().is_some_and(|q| q.split('&').any(|p| p.split('=').next() == Some("recursive")));
            let list: Vec<Value> = entries
                .iter()
                .filter(|e| recursive || !e["path"].as_str().unwrap_or("").contains('/'))
                .take(entries.len() - usize::from(cut))
                .cloned()
                .collect();
            return reply(200, json!({"sha": decode(sha), "tree": list, "truncated": cut}));
        }
        if let Some(sha) = rest.strip_prefix("git/blobs/") {
            let sha = decode(sha);
            let Some(bytes) = g.blobs.get(&sha) else { return not_found() };
            let b64 = STANDARD.encode(bytes);
            let mut content = String::new();
            for chunk in b64.as_bytes().chunks(60) {
                content.push_str(std::str::from_utf8(chunk).unwrap_or(""));
                content.push('\n');
            }
            return reply(200, json!({"sha": sha, "size": bytes.len(), "encoding": "base64", "content": content}));
        }
        if let Some(sha) = rest.strip_prefix("git/commits/") {
            let sha = decode(sha);
            let Some((tree, parents)) = g.commits.get(&sha) else { return not_found() };
            let ps: Vec<Value> = parents.iter().map(|p| json!({"sha": p})).collect();
            return reply(200, json!({"sha": sha, "tree": {"sha": tree}, "parents": ps}));
        }
        return not_found();
    }

    if method == Method::POST && rest == "git/blobs" {
        let content = json_body["content"].as_str().unwrap_or("");
        let cleaned: String = content.chars().filter(|c| !c.is_whitespace()).collect();
        let Ok(bytes) = STANDARD.decode(cleaned.as_bytes()) else {
            return reply(422, json!({"message": "Invalid base64", "documentation_url": DOCS}));
        };
        let sha = git_blob_sha(&bytes);
        g.blobs.insert(sha.clone(), bytes.clone());
        g.created_blobs.push(bytes);
        return reply(201, json!({"sha": sha}));
    }
    if method == Method::POST && rest == "git/trees" {
        let mut files = match json_body["base_tree"].as_str().and_then(|b| g.trees.get(b)) {
            Some(entries) => blob_files(entries),
            None => BTreeMap::new(),
        };
        for item in json_body["tree"].as_array().cloned().unwrap_or_default() {
            let path = item["path"].as_str().unwrap_or("").to_string();
            match item["sha"].as_str() {
                None => {
                    files.remove(&path);
                }
                Some(sha) => {
                    let size = g.blobs.get(sha).map_or(0, |b| b.len());
                    files.insert(path, (sha.to_string(), size));
                }
            }
        }
        let mut raw = b"newtree:".to_vec();
        raw.extend_from_slice(&body);
        let tree = sha1_hex(&raw);
        let entries = build_entries(&files, &tree);
        g.trees.insert(tree.clone(), entries);
        g.created_trees.push(json_body);
        return reply(201, json!({"sha": tree}));
    }
    if method == Method::POST && rest == "git/commits" {
        let mut raw = b"newcommit:".to_vec();
        raw.extend_from_slice(&body);
        let sha = sha1_hex(&raw);
        let tree = json_body["tree"].as_str().unwrap_or("").to_string();
        let parents: Vec<String> = json_body["parents"]
            .as_array()
            .map(|a| a.iter().filter_map(|p| p.as_str().map(String::from)).collect())
            .unwrap_or_default();
        if let Some(entries) = g.trees.get(&tree).cloned() {
            g.trees.insert(sha.clone(), entries);
        }
        g.commits.insert(sha.clone(), (tree.clone(), parents.clone()));
        g.created_commits.push(json!({"sha": sha, "tree": tree, "parents": parents, "message": json_body["message"]}));
        return reply(201, json!({"sha": sha, "tree": {"sha": tree}}));
    }
    if method == Method::PATCH {
        if let Some(r) = rest.strip_prefix("git/refs/") {
            let r = decode(r);
            let sha = json_body["sha"].as_str().unwrap_or("").to_string();
            let Some(b) = r.strip_prefix("heads/") else { return not_found() };
            g.branches.insert(b.to_string(), sha.clone());
            g.ref_updates.push((r.clone(), sha.clone()));
            return reply(200, json!({"ref": format!("refs/{r}"), "object": {"sha": sha}}));
        }
    }
    if method == Method::POST && rest == "git/refs" {
        let full = json_body["ref"].as_str().unwrap_or("").to_string();
        let sha = json_body["sha"].as_str().unwrap_or("").to_string();
        let Some(b) = full.strip_prefix("refs/heads/") else {
            return reply(422, json!({"message": "Invalid reference", "documentation_url": DOCS}));
        };
        if g.branches.contains_key(b) {
            return reply(422, json!({"message": "Reference already exists", "documentation_url": DOCS}));
        }
        g.branches.insert(b.to_string(), sha.clone());
        g.created_refs.push((full.clone(), sha.clone()));
        return reply(201, json!({"ref": full, "object": {"sha": sha}}));
    }
    if method == Method::POST && rest == "pulls" {
        g.pulls.push(json_body);
        let number = g.pulls.len();
        return reply(201, json!({"number": number, "html_url": format!("https://github.com/o/r/pull/{number}")}));
    }
    not_found()
}
