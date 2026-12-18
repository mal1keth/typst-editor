//! GitHub REST client that sends what Octokit sends (D-029) and reports errors like
//! @octokit/request. No retries, no throttling.

#[cfg(test)]
pub mod fake;
pub mod push_line_endings;
pub mod staging;
pub mod sync;

use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use serde_json::{json, Value};

use crate::error::AppError;

/// Octokit's simple expansion keeps only the unreserved characters.
const ENCODE: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_').remove(b'~');

fn enc(s: &str) -> String {
    utf8_percent_encode(s, ENCODE).to_string()
}

#[derive(Debug, Clone)]
pub struct GithubError {
    pub status: Option<u16>,
    pub message: String,
    pub data_message: Option<String>,
}

impl std::fmt::Display for GithubError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for GithubError {}

impl From<GithubError> for AppError {
    fn from(e: GithubError) -> AppError {
        AppError::internal(e.message)
    }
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
                    Value::Null => "null".to_string(),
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
        let transport = |e: reqwest::Error| GithubError { status: None, message: e.to_string(), data_message: None };
        let resp = req.send().await.map_err(transport)?;
        let status = resp.status();
        let bytes = resp.bytes().await.map_err(transport)?;
        let text = String::from_utf8_lossy(&bytes).into_owned();
        let parsed: Result<Value, String> = match serde_json::from_str::<Value>(&text) {
            Ok(v) => Ok(v),
            Err(_) => Err(text),
        };
        if status.is_success() {
            return Ok(match parsed {
                Ok(v) => v,
                Err(t) => Value::String(t),
            });
        }
        let data_message = match &parsed {
            Ok(v) => v.get("message").and_then(|m| m.as_str()).map(String::from),
            Err(_) => None,
        };
        Err(GithubError {
            status: Some(status.as_u16()),
            message: to_error_message(&parsed),
            data_message,
        })
    }

    async fn get(&self, p: String) -> Result<Value, GithubError> {
        self.request(reqwest::Method::GET, &p, None).await
    }

    pub async fn list_repos(&self) -> Result<Value, GithubError> {
        self.get("/user/repos?sort=updated&per_page=50".to_string()).await
    }

    pub async fn get_repo(&self, owner: &str, repo: &str) -> Result<Value, GithubError> {
        self.get(format!("/repos/{}/{}", enc(owner), enc(repo))).await
    }

    pub async fn get_ref(&self, owner: &str, repo: &str, git_ref: &str) -> Result<Value, GithubError> {
        self.get(format!("/repos/{}/{}/git/ref/{}", enc(owner), enc(repo), enc(git_ref))).await
    }

    pub async fn get_tree(&self, owner: &str, repo: &str, sha: &str, recursive: &str) -> Result<Value, GithubError> {
        self.get(format!(
            "/repos/{}/{}/git/trees/{}?recursive={}",
            enc(owner),
            enc(repo),
            enc(sha),
            enc(recursive)
        ))
        .await
    }

    pub async fn get_blob(&self, owner: &str, repo: &str, sha: &str) -> Result<Value, GithubError> {
        self.get(format!("/repos/{}/{}/git/blobs/{}", enc(owner), enc(repo), enc(sha))).await
    }

    pub async fn get_commit(&self, owner: &str, repo: &str, sha: &str) -> Result<Value, GithubError> {
        self.get(format!("/repos/{}/{}/git/commits/{}", enc(owner), enc(repo), enc(sha))).await
    }

    pub async fn create_blob(&self, owner: &str, repo: &str, content_b64: &str) -> Result<Value, GithubError> {
        self.request(
            reqwest::Method::POST,
            &format!("/repos/{}/{}/git/blobs", enc(owner), enc(repo)),
            Some(json!({ "content": content_b64, "encoding": "base64" })),
        )
        .await
    }

    pub async fn create_tree(&self, owner: &str, repo: &str, tree: Value, base_tree: &str) -> Result<Value, GithubError> {
        self.request(
            reqwest::Method::POST,
            &format!("/repos/{}/{}/git/trees", enc(owner), enc(repo)),
            Some(json!({ "tree": tree, "base_tree": base_tree })),
        )
        .await
    }

    pub async fn create_commit(
        &self,
        owner: &str,
        repo: &str,
        message: &str,
        tree: &str,
        parents: &[String],
    ) -> Result<Value, GithubError> {
        self.request(
            reqwest::Method::POST,
            &format!("/repos/{}/{}/git/commits", enc(owner), enc(repo)),
            Some(json!({ "message": message, "tree": tree, "parents": parents })),
        )
        .await
    }

    pub async fn update_ref(&self, owner: &str, repo: &str, git_ref: &str, sha: &str) -> Result<Value, GithubError> {
        self.request(
            reqwest::Method::PATCH,
            &format!("/repos/{}/{}/git/refs/{}", enc(owner), enc(repo), enc(git_ref)),
            Some(json!({ "sha": sha })),
        )
        .await
    }
    pub async fn create_ref(&self, owner: &str, repo: &str, full_ref: &str, sha: &str) -> Result<Value, GithubError> {
        self.request(
            reqwest::Method::POST,
            &format!("/repos/{}/{}/git/refs", enc(owner), enc(repo)),
            Some(json!({ "ref": full_ref, "sha": sha })),
        )
        .await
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
        self.request(
            reqwest::Method::POST,
            &format!("/repos/{}/{}/pulls", enc(owner), enc(repo)),
            Some(json!({ "title": title, "head": head, "base": base, "body": body })),
        )
        .await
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
