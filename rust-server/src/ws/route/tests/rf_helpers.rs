//! A world with real document actors, and yrs clients.

use super::*;
use crate::ws::pool::ApplyPool;
use crate::ws::wire::testing::{shown, update_frame};
use crate::ws::CollabDeps;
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
    real_with_pool(save_ms, test_limits, None).await
}

pub(super) async fn real_with_pool(save_ms: u64, test_limits: &str, pool: Option<ApplyPool>) -> Real {
    let (dir, state) = limited_state(save_ms, test_limits).await;
    let collab = Collab::new(CollabDeps { pool, ..collab_deps(&state) });
    Real { _dir: dir, state, collab }
}

/// A state with these settings, the seeded users, projects and links, and `main.typ` holding "hello".
pub(super) async fn limited_state(save_ms: u64, test_limits: &str) -> (tempfile::TempDir, AppState) {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().to_string_lossy().into_owned();
    let limits = test_limits.to_owned();
    let config = crate::config::Config::from_lookup(move |k| match k {
        "DATA_DIR" => Some(data.clone()),
        "YJS_SAVE_DEBOUNCE_MS" => Some(save_ms.to_string()),
        "YJS_TEST_LIMITS" => Some(limits.clone()),
        _ => None,
    })
    .unwrap();
    let state = AppState::new(config).unwrap();
    seed(&state).await;
    let root = state.storage.projects_dir().join(PROJECT);
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("main.typ"), "hello").unwrap();
    (dir, state)
}

impl Real {
    pub(super) async fn open(&self, raw_file: &str, session: &str) -> Client {
        self.open_as(raw_file, &format!("v=3&session={session}"), Some("owner")).await
    }
    /// Open `raw_file` with the raw `query`; `user` is the seeded user whose cookie is sent
    /// (none sends no cookie).
    pub(super) async fn open_as(&self, raw_file: &str, query: &str, user: Option<&str>) -> Client {
        let d = decide(&self.state, &format!("/ws/yjs/{PROJECT}/{raw_file}"), query, user).await;
        start(&self.collab, d)
    }
    pub(super) fn disk(&self) -> Option<String> {
        std::fs::read_to_string(self.state.storage.projects_dir().join(PROJECT).join("main.typ")).ok()
    }
}

pub(super) async fn next_json(c: &mut Client, kind: &str) -> Result<Value, (u16, String)> {
    loop {
        match tokio::time::timeout(Duration::from_secs(5), c.rx.recv()).await {
            Ok(Some(m @ (Message::Text(_) | Message::Binary(_)))) => {
                let v = match &m {
                    Message::Text(t) => serde_json::from_str(t.as_str()).unwrap(),
                    m => shown(m.to_owned().into_data().as_ref()),
                };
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

/// The whole of `d` as an update message.
pub(super) fn upd(d: &Doc, seq: u32) -> Message {
    Message::Binary(update_frame(&d.transact().encode_state_as_update_v1(&StateVector::default()), seq, None, None).into())
}
