//! GitHub REST client that sends what Octokit sends (D-029) and reports errors like
//! @octokit/request. No retries, no throttling.

#[cfg(test)]
pub mod fake;
pub mod push_line_endings;
pub mod staging;
pub mod sync;

use axum::http::StatusCode;
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use serde_json::{json, Value};

use crate::error::AppError;

/// Octokit's simple expansion keeps only the unreserved characters.
const ENCODE: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_').remove(b'~');

fn enc(s: &str) -> String {
    utf8_percent_encode(s, ENCODE).to_string()
}

fn repo_path(owner: &str, repo: &str) -> String {
    format!("/repos/{}/{}", enc(owner), enc(repo))
}

/// D-524: said instead of using a file list that GitHub cut short.
const CUT_LIST: &str =
    "GitHub lists only part of this repository, because it has too many files. It can't be imported or synced.";

#[derive(Debug, Clone)]
pub struct GithubError {
    pub status: Option<u16>,
    pub message: String,
    pub data_message: Option<String>,
}

impl GithubError {
    /// A failure that is not an answer from GitHub.
    pub fn local(message: impl Into<String>) -> GithubError {
        GithubError { status: None, message: message.into(), data_message: None }
    }

    /// What to tell the user when GitHub refuses every request, whatever it was for.
    pub fn refused(&self) -> Option<&'static str> {
        match self.status {
            Some(401) => Some("GitHub no longer accepts this connection. Reconnect GitHub in your account settings."),
            Some(403 | 429) if self.message.contains("rate limit") => {
                Some("GitHub's limit on requests is used up for now. Try again later.")
            }
            None if self.message == CUT_LIST => Some(CUT_LIST),
            _ => None,
        }
    }

    /// GitHub's own message when it sent one.
    pub fn detail(self) -> String {
        if let Some(refused) = self.refused() {
            return refused.to_string();
        }
        self.data_message.filter(|m| !m.is_empty()).unwrap_or(self.message)
    }
}

impl std::fmt::Display for GithubError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for GithubError {}

impl From<GithubError> for AppError {
    fn from(e: GithubError) -> AppError {
        match e.refused() {
            Some(refused) => AppError::json(StatusCode::BAD_GATEWAY, refused),
            None => AppError::internal(e.message),
        }
    }
}

pub fn str_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(|x| x.as_str())
}

/// The sha a git ref answer points at.
pub fn ref_sha(r: &Value) -> Result<String, GithubError> {
    r.get("object")
        .and_then(|o| str_of(o, "sha"))
        .map(String::from)
        .ok_or_else(|| GithubError::local("Cannot read properties of undefined (reading 'sha')"))
}

/// The entries of a git tree answer.
pub fn tree_entries(tree: &Value) -> impl Iterator<Item = &Value> {
    tree.get("tree").and_then(|t| t.as_array()).into_iter().flatten()
}

/// A file of a git tree: its path and its blob sha.
pub type Blob = (String, String);

pub fn tree_blobs(tree: &Value) -> Vec<Blob> {
    let text = |it, key| str_of(it, key).filter(|s| !s.is_empty()).map(String::from);
    tree_entries(tree)
        .filter(|it| str_of(it, "type") == Some("blob"))
        .filter_map(|it| Some((text(it, "path")?, text(it, "sha")?)))
        .collect()
}

/// @octokit/request toErrorMessage for a parsed response body (`Err` = body was not JSON).
pub fn to_error_message(data: &Result<Value, String>) -> String {
    match data {
        Err(text) => text.clone(),
        Ok(Value::String(s)) => s.clone(),
        Ok(v @ Value::Object(map)) => {
            if let Some(msg) = map.get("message") {
                let msg = match msg {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                };
                let suffix = match map.get("documentation_url") {
                    Some(Value::String(u)) => format!(" - {u}"),
                    Some(Value::Null) | None => String::new(),
                    Some(other) => format!(" - {other}"),
                };
                match map.get("errors") {
                    Some(Value::Array(errs)) => {
                        let joined: Vec<String> = errs.iter().map(|e| e.to_string()).collect();
                        format!("{msg}: {}{suffix}", joined.join(", "))
                    }
                    _ => format!("{msg}{suffix}"),
                }
            } else {
                format!("Unknown error: {v}")
            }
        }
        Ok(v) => format!("Unknown error: {v}"),
    }
}

#[derive(Clone)]
pub struct GithubClient {
    http: reqwest::Client,
    base: String,
    token: String,
}

impl GithubClient {
    pub fn new(http: reqwest::Client, api_base: &str, token: &str) -> GithubClient {
        GithubClient {
            http,
            base: api_base.trim_end_matches('/').to_string(),
            token: token.to_string(),
        }
    }

    async fn request(
        &self,
        method: reqwest::Method,
        path_and_query: &str,
        body: Option<Value>,
    ) -> Result<Value, GithubError> {
        let url = format!("{}{}", self.base, path_and_query);
        let mut req = self
            .http
            .request(method, url)
            .header("authorization", format!("token {}", self.token))
            .header("accept", "application/vnd.github.v3+json")
            .header("user-agent", "typst-editor")
            .header("x-github-api-version", "2022-11-28");
        if let Some(b) = body {
            req = req.json(&b);
        }
        let transport = |e: reqwest::Error| GithubError::local(e.to_string());
        let resp = req.send().await.map_err(transport)?;
        let status = resp.status();
        let bytes = resp.bytes().await.map_err(transport)?;
        let text = String::from_utf8_lossy(&bytes).into_owned();
        let parsed = serde_json::from_str::<Value>(&text).map_err(|_| text);
        if status.is_success() {
            return Ok(parsed.unwrap_or_else(Value::String));
        }
        Err(GithubError {
            status: Some(status.as_u16()),
            message: to_error_message(&parsed),
            data_message: parsed.ok().and_then(|v| str_of(&v, "message").map(String::from)),
        })
    }

    async fn get(&self, p: String) -> Result<Value, GithubError> {
        self.request(reqwest::Method::GET, &p, None).await
    }

    async fn post(&self, p: String, body: Value) -> Result<Value, GithubError> {
        self.request(reqwest::Method::POST, &p, Some(body)).await
    }

    /// One page of at most 100, the most GitHub gives; the first is 1.
    pub async fn list_repos(&self, page: u32) -> Result<Value, GithubError> {
        self.get(format!("/user/repos?sort=updated&per_page=100&page={page}")).await
    }

    /// One page of at most 100, like `list_repos`.
    pub async fn list_branches(&self, owner: &str, repo: &str, page: u32) -> Result<Value, GithubError> {
        self.get(format!("{}/branches?per_page=100&page={page}", repo_path(owner, repo))).await
    }

    pub async fn get_repo(&self, owner: &str, repo: &str) -> Result<Value, GithubError> {
        self.get(repo_path(owner, repo)).await
    }

    pub async fn get_ref(&self, owner: &str, repo: &str, git_ref: &str) -> Result<Value, GithubError> {
        self.get(format!("{}/git/ref/{}", repo_path(owner, repo), enc(git_ref))).await
    }

    /// The commit a branch points at.
    pub async fn branch_head(&self, owner: &str, repo: &str, branch: &str) -> Result<String, GithubError> {
        ref_sha(&self.get_ref(owner, repo, &format!("heads/{branch}")).await?)
    }

    /// Every file and folder of a commit. A list that GitHub cut short is an error: a file that is missing from it
    /// would count as deleted.
    pub async fn get_tree(&self, owner: &str, repo: &str, sha: &str, recursive: &str) -> Result<Value, GithubError> {
        let path = format!("{}/git/trees/{}?recursive={}", repo_path(owner, repo), enc(sha), enc(recursive));
        let tree = self.get(path).await?;
        match tree.get("truncated") {
            Some(Value::Bool(true)) => Err(GithubError::local(CUT_LIST)),
            _ => Ok(tree),
        }
    }

    pub async fn get_blob(&self, owner: &str, repo: &str, sha: &str) -> Result<Value, GithubError> {
        self.get(format!("{}/git/blobs/{}", repo_path(owner, repo), enc(sha))).await
    }

    pub async fn get_commit(&self, owner: &str, repo: &str, sha: &str) -> Result<Value, GithubError> {
        self.get(format!("{}/git/commits/{}", repo_path(owner, repo), enc(sha))).await
    }

    pub async fn create_blob(&self, owner: &str, repo: &str, content_b64: &str) -> Result<Value, GithubError> {
        let body = json!({ "content": content_b64, "encoding": "base64" });
        self.post(format!("{}/git/blobs", repo_path(owner, repo)), body).await
    }

    pub async fn create_tree(&self, owner: &str, repo: &str, tree: Value, base_tree: &str) -> Result<Value, GithubError> {
        let body = json!({ "tree": tree, "base_tree": base_tree });
        self.post(format!("{}/git/trees", repo_path(owner, repo)), body).await
    }

    pub async fn create_commit(
        &self,
        owner: &str,
        repo: &str,
        message: &str,
        tree: &str,
        parents: &[String],
    ) -> Result<Value, GithubError> {
        let body = json!({ "message": message, "tree": tree, "parents": parents });
        self.post(format!("{}/git/commits", repo_path(owner, repo)), body).await
    }

    pub async fn update_ref(&self, owner: &str, repo: &str, git_ref: &str, sha: &str) -> Result<Value, GithubError> {
        let path = format!("{}/git/refs/{}", repo_path(owner, repo), enc(git_ref));
        self.request(reqwest::Method::PATCH, &path, Some(json!({ "sha": sha }))).await
    }

    pub async fn create_ref(&self, owner: &str, repo: &str, full_ref: &str, sha: &str) -> Result<Value, GithubError> {
        self.post(format!("{}/git/refs", repo_path(owner, repo)), json!({ "ref": full_ref, "sha": sha })).await
    }

    pub async fn create_pull(
        &self,
        owner: &str,
        repo: &str,
        title: &str,
        head: &str,
        base: &str,
        body: &str,
    ) -> Result<Value, GithubError> {
        let body = json!({ "title": title, "head": head, "base": base, "body": body });
        self.post(format!("{}/pulls", repo_path(owner, repo)), body).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::fake::FakeGithub;

    fn client(fake: &FakeGithub) -> GithubClient {
        GithubClient::new(reqwest::Client::new(), &fake.url, "tok")
    }

    #[tokio::test]
    async fn create_ref_and_pull() {
        let fake = FakeGithub::start().await;
        let sha = fake.commit("main", &[("a.typ", b"A")]);
        let c = client(&fake);
        let r = c.create_ref("o", "r", "refs/heads/x", &sha).await.unwrap();
        assert_eq!(r["ref"], "refs/heads/x");
        assert_eq!(fake.branch_sha("x"), Some(sha.clone()));
        let e = c.create_ref("o", "r", "refs/heads/x", &sha).await.unwrap_err();
        assert_eq!(e.status, Some(422));
        let p = c.create_pull("o", "r", "T", "x", "main", "B").await.unwrap();
        assert_eq!(p["number"], 1);
        assert_eq!(p["html_url"], "https://github.com/o/r/pull/1");
        assert_eq!(fake.pulls()[0]["head"], "x");
    }

    #[tokio::test]
    async fn fake_round_trip_and_failures() {
        let fake = FakeGithub::start().await;
        let commit = fake.commit("main", &[("a.typ", b"A"), ("d/b.typ", b"B")]);
        let c = client(&fake);
        let r = c.get_ref("o", "r", "heads/main").await.unwrap();
        assert_eq!(r["object"]["sha"], commit.as_str());
        let tree = fake.tree_of(&commit);
        let t = c.get_tree("o", "r", &tree, "true").await.unwrap();
        let items = t["tree"].as_array().unwrap();
        assert_eq!(items.iter().filter(|i| i["type"] == "blob").count(), 2);
        assert!(items.iter().any(|i| i["type"] == "tree" && i["path"] == "d"));
        let url = format!("{}/repos/o/r/git/trees/{tree}", fake.url);
        let shallow: Value = reqwest::get(url).await.unwrap().json().await.unwrap();
        assert!(shallow["tree"].as_array().unwrap().iter().all(|i| !i["path"].as_str().unwrap().contains('/')));
        let blob = items.iter().find(|i| i["path"] == "d/b.typ").unwrap();
        let b = c.get_blob("o", "r", blob["sha"].as_str().unwrap()).await.unwrap();
        assert_eq!(b["content"], "Qg==\n");
        assert_eq!(c.get_repo("x", "y").await.unwrap_err().status, Some(404));
        fake.fail("GET", "/git/ref/", 503, "boom");
        let e = c.get_ref("o", "r", "heads/main").await.unwrap_err();
        assert_eq!(e.status, Some(503));
        assert_eq!(e.data_message.as_deref(), Some("boom"));
        fake.clear_failures();
        assert!(c.get_ref("o", "r", "heads/main").await.is_ok());
    }

    #[test]
    fn ref_encoding() {
        assert_eq!(enc("heads/main"), "heads%2Fmain");
        assert_eq!(enc("a-b.c_d~e"), "a-b.c_d~e");
        assert_eq!(enc("a b"), "a%20b");
    }

    #[test]
    fn error_messages() {
        let m = |v: Value| to_error_message(&Ok(v));
        assert_eq!(m(json!({"message": "Not Found"})), "Not Found");
        assert_eq!(
            m(json!({"message": "Not Found", "documentation_url": "https://d"})),
            "Not Found - https://d"
        );
        assert_eq!(
            m(json!({"message": "Bad", "errors": [{"a": 1}, "x"], "documentation_url": "u"})),
            "Bad: {\"a\":1}, \"x\" - u"
        );
        assert_eq!(m(json!({"foo": 1})), "Unknown error: {\"foo\":1}");
        assert_eq!(m(json!("plain")), "plain");
        assert_eq!(to_error_message(&Err("<html>".into())), "<html>");
    }
}
