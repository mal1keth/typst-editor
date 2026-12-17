#![allow(dead_code)]
//! Shared helpers of the review-fix tests (copied from the review's repro patch).

use super::*;
use serde_json::Value;
use yrs::updates::decoder::Decode;
use yrs::{Doc, OffsetKind, Options, ReadTxn, StateVector, Transact, Update};

pub(super) struct Real {
    pub(super) _dir: tempfile::TempDir,
    pub(super) state: AppState,
    pub(super) collab: Collab,
}

pub(super) async fn real(save_ms: u64) -> Real {
    real_with(save_ms, "").await
}

/// As `real`, with `YJS_TEST_LIMITS` set to `test_limits`.
pub(super) async fn real_with(save_ms: u64, test_limits: &str) -> Real {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().to_string_lossy().into_owned();
    let debounce = save_ms.to_string();
    let limits = test_limits.to_owned();
    let config = crate::config::Config::from_lookup(move |k| match k {
        "DATA_DIR" => Some(data.clone()),
        "YJS_SAVE_DEBOUNCE_MS" => Some(debounce.clone()),
        "YJS_TEST_LIMITS" => Some(limits.clone()),
        _ => None,
    })
    .unwrap();
    let state = AppState::new(config).unwrap();
    seed(&state).await;
    let root = state.storage.projects_dir().join(PROJECT);
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("main.typ"), "hello").unwrap();
    let deps = CollabDeps {
        config: state.config.clone(),
        db: state.db.clone(),
        storage: state.storage.clone(),
        thumbnails: state.thumbnails.clone(),
        locks: state.project_locks.clone(),
        shutdown: state.shutdown.clone(),
        pool: None,
    };
    let collab = Collab::new(deps);
    Real { _dir: dir, state, collab }
}

impl Real {
    pub(super) async fn open(&self, raw_file: &str, session: &str) -> Client {
        self.open_as(raw_file, &format!("v=2&session={session}"), Some("owner")).await
    }
    /// Open `raw_file` with the raw `query`; `user` is the seeded user whose cookie is sent
    /// (none sends no cookie).
    pub(super) async fn open_as(&self, raw_file: &str, query: &str, user: Option<&str>) -> Client {
        let mut headers = HeaderMap::new();
        if let Some(u) = user {
            headers.insert(COOKIE, format!("token={}", jwt(&self.state, u)).parse().unwrap());
        }
        let d = prepare(&self.state, &format!("/ws/yjs/{PROJECT}/{raw_file}"), Some(query), &headers, None).await;
        start(&self.collab, d)
    }
    pub(super) fn disk(&self) -> Option<String> {
        std::fs::read_to_string(self.state.storage.projects_dir().join(PROJECT).join("main.typ")).ok()
    }
}

pub(super) async fn next_json(c: &mut Client, kind: &str) -> Result<Value, (u16, String)> {
    loop {
        match tokio::time::timeout(Duration::from_secs(5), c.rx.recv()).await {
            Ok(Some(Message::Text(t))) => {
                let v: Value = serde_json::from_str(t.as_str()).unwrap();
                if v["type"] == kind {
                    return Ok(v);
                }
            }
            Ok(Some(Message::Close(Some(f)))) => return Err((f.code, f.reason.as_str().to_owned())),
            Ok(other) => return Err((0, format!("{other:?}"))),
            Err(_) => return Err((0, "timeout".into())),
        }
    }
}

pub(super) fn ydoc(sync: &Value, id: u64) -> (Doc, yrs::TextRef) {
    let mut o = Options::with_client_id(yrs::block::ClientID::new(id));
    o.offset_kind = OffsetKind::Utf16;
    let d = Doc::with_options(o);
    let t = d.get_or_insert_text("content");
    let bytes: Vec<u8> = sync["data"].as_array().unwrap().iter().map(|n| n.as_u64().unwrap() as u8).collect();
    d.transact_mut().apply_update(Update::decode_v1(&bytes).unwrap()).unwrap();
    (d, t)
}

pub(super) fn upd(d: &Doc, seq: u32) -> String {
    let b = d.transact().encode_state_as_update_v1(&StateVector::default());
    format!(r#"{{"type":"update","data":{},"seq":{seq}}}"#, crate::ws::protocol::bytes_json(&b))
}

pub(super) fn vu(out: &mut Vec<u8>, mut n: u64) {
    loop {
        let b = (n & 0x7f) as u8;
        n >>= 7;
        if n == 0 {
            out.push(b);
            break;
        }
        out.push(b | 0x80);
    }
}
