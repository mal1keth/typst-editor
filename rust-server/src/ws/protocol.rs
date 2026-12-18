//! Protocol v2 frames and message builders (plan §1: C1, C2, S1-S5). Implemented by WS-03.
//!
//! Translated from Node v2's yjs-server.ts: the frame handler's parse (:808-814, :843, :884,
//! :892) and the messages it sends (`sendSync` :754-769, `broadcastUpdate` :788-791,
//! `sendSaved` :312-314, `restored` :906, `broadcastPresence` :698). The builders print what
//! `JSON.stringify` prints for the same values.

use std::fmt::Write as _;

use serde::de::{Deserialize, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};

/// A parsed client frame (C1, C2, C9).
#[derive(Debug, Clone, PartialEq)]
pub enum ClientFrame {
    /// Malformed, not an object, or an unknown type.
    Ignore,
    Update { data: Vec<u8>, base: Option<Vec<u8>>, seq: Option<f64>, ref_: Option<String>, bad_bytes: bool },
    Awareness { json: String, len: usize },
    /// An awareness frame over the size limit: dropped, never parsed into a `Value` (D-078).
    AwarenessTooBig { len: usize },
    /// D-202: `{type: "recovery", op: "get"|"discard", at}`.
    Recovery { op: RecoveryOp, at: u64 },
}

/// D-202: what a `recovery` frame asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecoveryOp {
    Get,
    Discard,
}

/// One entry of a `presence` message (S5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PresenceUser {
    pub user_id: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub anonymous: bool,
}

// Close codes.
pub const CLOSE_GOING_AWAY: u16 = 1001;
pub const CLOSE_POLICY: u16 = 1008;
pub const CLOSE_TOO_BIG: u16 = 1009;
pub const CLOSE_INTERNAL: u16 = 1011;
pub const CLOSE_TRY_AGAIN: u16 = 1013;

// Close reasons of §1.
pub const OUT_OF_DATE: &str = "This page is out of date. Reload it to keep editing.";
pub const UNAUTHORIZED: &str = "Unauthorized";
pub const MESSAGE_TOO_BIG: &str = "Message too big";
pub const FILE_NOT_FOUND: &str = "File not found";
pub const NOT_A_FILE: &str = "Not a file";
pub const NOT_A_TEXT_FILE: &str = "This file is not a text file";
pub const CANNOT_OPEN: &str = "File cannot be opened";
pub const SEND_BUFFER_FULL: &str = "Too much data waiting to be sent; reconnect";
pub const TOO_MANY_RESTORES: &str = "Too many restores; reconnect";
pub const MALFORMED: &str = "Update could not be read";
pub const INCOMPLETE: &str = "Update refers to changes the server does not have";
pub const DOC_TOO_LARGE: &str = "Document too large. Sign in to store larger documents.";
pub const SAVE_FAILED: &str = "Could not save the file";

// Close reasons only Rust sends (§1, §2.6, §3).
pub const SHUTTING_DOWN: &str = "Server shutting down";
pub const FILE_DELETED: &str = "This file was deleted";
pub const NON_TEXT: &str = "Update changes something other than the file's text";
pub const OTHER_TAB: &str = "Update contains another tab's changes";
pub const TOO_MANY_CLIENTS: &str = "Update adds changes from too many clients";
pub const CLAIMS_EVICTED: &str = "This tab used too many client ids; reload the page";
pub const STRUCTURAL_LIMIT: &str = "Update exceeds a structural limit";
pub const SLOW_DOWN: &str = "Too many costly changes; slow down";
pub const DOC_COMPACTED: &str = "Document compacted; reconnect";
pub const SERVER_ERROR: &str = "Server error; reconnect";
pub const ACCESS_CHANGED: &str = "Access changed; reconnect";

// Close reasons of §3.5.
pub const DOC_RESET: &str = "Document reset; reconnect";
pub const TOO_COSTLY: &str = "Update too costly to apply; reconnect";
/// D-133: to the sender of a refused frame that reset the document (every other socket gets
/// DOC_RESET), so the web client counts only refusals of its own frame.
pub const TOO_COSTLY_RESET: &str = "Update too costly to apply; document reset";
/// D-207: to the sender of a frame refused by the HARD ceiling or the memory budget (whether or
/// not the document was reset); never counted by the web client's W-1.
pub const SIZE_LIMIT: &str = "Document too large; reconnect";
pub const SERVER_BUSY: &str = "Server busy; reconnect";

/// The `type` of a text frame when it is a JSON object whose `type` is a string (v3 uses it to
/// refuse a text frame of type "update"). Same parse as `parse_client_frame`: a BOM, bad JSON
/// or a non-object is `None`; duplicate keys: the last wins.
pub fn frame_type(text: &str) -> Option<String> {
    if text.starts_with('\u{FEFF}') {
        return None;
    }
    let top = match serde_json::from_str::<Top>(text) {
        Ok(top) => top,
        Err(_) if text.contains("\\u") => {
            serde_json::from_str::<Top>(&crate::http::json::fix_lone_surrogates(text)).ok()?
        }
        Err(_) => return None,
    };
    let Top::Object(m) = top else { return None };
    match m.kind {
        Loose::Str(t) => Some(t),
        _ => None,
    }
}

/// Parse one client frame (C1, C2, C9).
///
/// `JSON.parse(text)`; anything but an object whose `type` is "update" or "awareness" is
/// `Ignore`. An update needs `data` to be an array and `base` absent or an array; their numbers
/// become bytes as `new Uint8Array(array)` makes them (ToUint8), and any element that is not a
/// number sets `bad_bytes` (PROPOSED D-056). `seq` is kept when it is a number, `ref` when it is
/// a string. Duplicate keys: the last wins. An awareness frame is re-serialised as
/// `JSON.stringify(msg)` does; `len` is the frame's length in bytes. Read-only senders are the
/// caller's to drop. An awareness frame longer than `max_awareness` bytes is `AwarenessTooBig`,
/// decided before any `Value` is built (C1, D-071).
pub fn parse_client_frame(text: &str, max_awareness: usize) -> ClientFrame {
    // JSON.parse refuses a byte order mark (it is not JSON whitespace).
    if text.starts_with('\u{FEFF}') {
        return ClientFrame::Ignore;
    }
    let top = match serde_json::from_str::<Top>(text) {
        Ok(top) => top,
        // serde_json refuses lone surrogate escapes, which JSON.parse accepts.
        Err(_) if text.contains("\\u") => {
            match serde_json::from_str::<Top>(&crate::http::json::fix_lone_surrogates(text)) {
                Ok(top) => top,
                Err(_) => return ClientFrame::Ignore,
            }
        }
        Err(_) => return ClientFrame::Ignore,
    };
    let Top::Object(m) = top else { return ClientFrame::Ignore };
    match m.kind {
        Loose::Str(t) if t == "update" => {
            let Some(Bytes::Array(data, bad_data)) = m.data else { return ClientFrame::Ignore };
            let (base, bad_base) = match m.base {
                None => (None, false),
                Some(Bytes::Array(b, bad)) => (Some(b), bad),
                Some(Bytes::NotArray) => return ClientFrame::Ignore,
            };
            let seq = match m.seq {
                Loose::Num(n) => Some(n),
                _ => None,
            };
            let ref_ = match m.ref_ {
                Loose::Str(s) => Some(s),
                _ => None,
            };
            ClientFrame::Update { data, base, seq, ref_, bad_bytes: bad_data || bad_base }
        }
        Loose::Str(t) if t == "awareness" && text.len() > max_awareness => {
            ClientFrame::AwarenessTooBig { len: text.len() }
        }
        Loose::Str(t) if t == "awareness" => match crate::http::json::parse_js_json(text.as_bytes()) {
            Ok(v) => {
                let mut json = String::new();
                write_js_value(&mut json, &v);
                ClientFrame::Awareness { json, len: text.len() }
            }
            Err(_) => ClientFrame::Ignore,
        },
        Loose::Str(t) if t == "recovery" => {
            let op = match m.op {
                Loose::Str(o) if o == "get" => RecoveryOp::Get,
                Loose::Str(o) if o == "discard" => RecoveryOp::Discard,
                _ => return ClientFrame::Ignore,
            };
            match m.at {
                Loose::Num(n) if n >= 0.0 && n.fract() == 0.0 && n <= 9_007_199_254_740_992.0 => {
                    ClientFrame::Recovery { op, at: n as u64 }
                }
                _ => ClientFrame::Ignore,
            }
        }
        _ => ClientFrame::Ignore,
    }
}

/// JavaScript's ToUint8: NaN and ±Infinity are 0, else truncate and take the value mod 2⁸.
pub fn to_uint8(n: f64) -> u8 {
    if !n.is_finite() {
        return 0;
    }
    n.trunc().rem_euclid(256.0) as u8
}

/// The frame's top level, as far as the protocol reads it.
enum Top {
    NotObject,
    Object(Fields),
}

#[derive(Default)]
struct Fields {
    kind: Loose,
    data: Option<Bytes>,
    base: Option<Bytes>,
    seq: Loose,
    ref_: Loose,
    op: Loose,
    at: Loose,
}

/// A value read only for its type: a number, a string, or anything else.
#[derive(Default)]
enum Loose {
    #[default]
    Other,
    Num(f64),
    Str(String),
}

/// `data` or `base`: an array of bytes (and whether an element was not a number), or not an array.
enum Bytes {
    NotArray,
    Array(Vec<u8>, bool),
}

/// One element of a byte array.
enum Elem {
    Num(f64),
    Other,
}

/// Implements the visitor methods of every JSON value but the ones listed, as `$v`.
macro_rules! others {
    ($v:expr) => {
        fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
            Ok($v)
        }
        fn visit_unit<E>(self) -> Result<Self::Value, E> {
            Ok($v)
        }
    };
}
macro_rules! not_num_str {
    ($v:expr) => {
        others!($v);
        fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
            Ok($v)
        }
        fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
            Ok($v)
        }
        fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
            Ok($v)
        }
        fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
            Ok($v)
        }
    };
}
macro_rules! not_container {
    ($v:expr) => {
        fn visit_seq<A: SeqAccess<'de>>(self, mut a: A) -> Result<Self::Value, A::Error> {
            while a.next_element::<IgnoredAny>()?.is_some() {}
            Ok($v)
        }
        fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> Result<Self::Value, A::Error> {
            while a.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
            Ok($v)
        }
    };
}
macro_rules! numbers {
    ($f:expr) => {
        fn visit_i64<E>(self, n: i64) -> Result<Self::Value, E> {
            Ok($f(n as f64))
        }
        fn visit_u64<E>(self, n: u64) -> Result<Self::Value, E> {
            Ok($f(n as f64))
        }
        fn visit_f64<E>(self, n: f64) -> Result<Self::Value, E> {
            Ok($f(n))
        }
    };
}

struct TopV;
impl<'de> Visitor<'de> for TopV {
    type Value = Top;
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("JSON")
    }
    not_num_str!(Top::NotObject);
    fn visit_seq<A: SeqAccess<'de>>(self, mut a: A) -> Result<Top, A::Error> {
        while a.next_element::<IgnoredAny>()?.is_some() {}
        Ok(Top::NotObject)
    }
    fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> Result<Top, A::Error> {
        let mut f = Fields::default();
        while let Some(key) = a.next_key::<String>()? {
            match key.as_str() {
                "type" => f.kind = a.next_value()?,
                "data" => f.data = Some(a.next_value()?),
                "base" => f.base = Some(a.next_value()?),
                "seq" => f.seq = a.next_value()?,
                "ref" => f.ref_ = a.next_value()?,
                "op" => f.op = a.next_value()?,
                "at" => f.at = a.next_value()?,
                _ => {
                    a.next_value::<IgnoredAny>()?;
                }
            }
        }
        Ok(Top::Object(f))
    }
}
impl<'de> Deserialize<'de> for Top {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(TopV)
    }
}

struct LooseV;
impl<'de> Visitor<'de> for LooseV {
    type Value = Loose;
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("JSON")
    }
    others!(Loose::Other);
    not_container!(Loose::Other);
    numbers!(Loose::Num);
    fn visit_str<E>(self, s: &str) -> Result<Loose, E> {
        Ok(Loose::Str(s.to_owned()))
    }
    fn visit_string<E>(self, s: String) -> Result<Loose, E> {
        Ok(Loose::Str(s))
    }
}
impl<'de> Deserialize<'de> for Loose {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(LooseV)
    }
}

struct ElemV;
impl<'de> Visitor<'de> for ElemV {
    type Value = Elem;
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("JSON")
    }
    others!(Elem::Other);
    not_container!(Elem::Other);
    numbers!(Elem::Num);
    fn visit_str<E>(self, _: &str) -> Result<Elem, E> {
        Ok(Elem::Other)
    }
}
impl<'de> Deserialize<'de> for Elem {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(ElemV)
    }
}

struct BytesV;
impl<'de> Visitor<'de> for BytesV {
    type Value = Bytes;
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("JSON")
    }
    not_num_str!(Bytes::NotArray);
    fn visit_seq<A: SeqAccess<'de>>(self, mut a: A) -> Result<Bytes, A::Error> {
        let (mut out, mut bad) = (Vec::new(), false);
        while let Some(e) = a.next_element::<Elem>()? {
            out.push(match e {
                Elem::Num(n) => to_uint8(n),
                Elem::Other => {
                    bad = true;
                    0
                }
            });
        }
        Ok(Bytes::Array(out, bad))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> Result<Bytes, A::Error> {
        while a.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
        Ok(Bytes::NotArray)
    }
}
impl<'de> Deserialize<'de> for Bytes {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(BytesV)
    }
}

/// `s` as `JSON.stringify` writes a string.
pub(crate) fn write_js_str(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            c if c < ' ' => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// A number as `JSON.stringify` writes it: `null` when it is not finite.
pub(crate) fn write_js_num(out: &mut String, n: f64) {
    if n.is_finite() {
        out.push_str(&js_number(n));
    } else {
        out.push_str("null");
    }
}

/// Whether `key` is an array index, which JavaScript objects list first, in ascending order.
fn array_index(key: &str) -> Option<u32> {
    if key.is_empty() || (key.len() > 1 && key.starts_with('0')) || !key.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    key.parse::<u32>().ok().filter(|&i| i != u32::MAX)
}

/// `JSON.stringify(JSON.parse(..))` of a parsed value.
fn write_js_value(out: &mut String, v: &serde_json::Value) {
    use serde_json::Value;
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => write_js_num(out, n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => write_js_str(out, s),
        Value::Array(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_js_value(out, x);
            }
            out.push(']');
        }
        Value::Object(m) => {
            let mut keys: Vec<(&String, &Value)> = m.iter().collect();
            // Array indexes first, ascending; the other keys keep their order (stable sort).
            keys.sort_by_key(|(k, _)| array_index(k).map_or((1, 0), |i| (0, i)));
            out.push('{');
            for (i, (k, x)) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_js_str(out, k);
                out.push(':');
                write_js_value(out, x);
            }
            out.push('}');
        }
    }
}

/// The bytes as a JSON array of numbers, like `JSON.stringify(Array.from(bytes))`.
pub fn bytes_json(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(2 + bytes.len() * 4);
    out.push('[');
    for (i, b) in bytes.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let _ = write!(out, "{b}");
    }
    out.push(']');
    out
}

/// S1: `{type: "sync", data, lineage, diskHash?, savedSeq?, missing?: true, readOnly?: true}`;
/// `data_json` is `bytes_json` of the document's state. The whole message, as Node writes it: the
/// reference the split form (`sync_head` + data + `SYNC_TAIL`) is checked against.
#[cfg(test)]
pub fn sync_msg(
    data_json: &str,
    lineage: &str,
    disk_hash: Option<&str>,
    saved_seq: Option<f64>,
    missing: bool,
    read_only: bool,
) -> String {
    let mut out = String::with_capacity(data_json.len() + 128);
    out.push_str(r#"{"type":"sync","data":"#);
    out.push_str(data_json);
    out.push_str(r#","lineage":"#);
    write_js_str(&mut out, lineage);
    if let Some(h) = disk_hash {
        out.push_str(r#","diskHash":"#);
        write_js_str(&mut out, h);
    }
    if let Some(n) = saved_seq {
        out.push_str(r#","savedSeq":"#);
        write_js_num(&mut out, n);
    }
    if missing {
        out.push_str(r#","missing":true"#);
    }
    if read_only {
        out.push_str(r#","readOnly":true"#);
    }
    out.push('}');
    out
}

/// D-121.4 (H4): S1 split for a shared payload. The per-socket head holds every field but `data`,
/// then `"data":`; the document's cached `bytes_json` follows (one shared `Arc<str>`), then
/// `SYNC_TAIL`. Joined, it is the same JSON value as `sync_msg` (key order aside).
pub fn sync_head(
    lineage: &str,
    disk_hash: Option<&str>,
    saved_seq: Option<f64>,
    missing: bool,
    read_only: bool,
    ack_applied: bool,
    recovery: &[u64],
) -> String {
    let mut out = String::with_capacity(128);
    out.push_str(r#"{"type":"sync","lineage":"#);
    write_js_str(&mut out, lineage);
    if let Some(h) = disk_hash {
        out.push_str(r#","diskHash":"#);
        write_js_str(&mut out, h);
    }
    if let Some(n) = saved_seq {
        out.push_str(r#","savedSeq":"#);
        write_js_num(&mut out, n);
    }
    if missing {
        out.push_str(r#","missing":true"#);
    }
    if read_only {
        out.push_str(r#","readOnly":true"#);
    }
    if ack_applied {
        // D-203: Rust only; the client may rely on `applied` frames on this socket.
        out.push_str(r#","ackApplied":true"#);
    }
    if !recovery.is_empty() {
        // D-202: the recovery files' timestamps, newest first.
        out.push_str(r#","recovery":["#);
        for (i, at) in recovery.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            let _ = write!(out, "{at}");
        }
        out.push(']');
    }
    out.push_str(r#","data":"#);
    out
}

/// What closes a sync after its `data` (`sync_head`).
pub const SYNC_TAIL: &str = "}";

/// S2: `{type: "update", data}`.
pub fn update_msg(update: &[u8]) -> String {
    format!(r#"{{"type":"update","data":{}}}"#, bytes_json(update))
}

/// D-204: the relay of what a restore integrated: `{type: "update", data, restore: true, replaced}`.
pub fn restore_update_msg(update: &[u8], replaced: bool) -> String {
    format!(r#"{{"type":"update","data":{},"restore":true,"replaced":{replaced}}}"#, bytes_json(update))
}

/// D-203: `{type: "applied", seq}`: a writer's update with this seq was applied (or changed nothing).
pub fn applied_msg(seq: f64) -> String {
    let mut out = String::from(r#"{"type":"applied","seq":"#);
    write_js_num(&mut out, seq);
    out.push('}');
    out
}

/// S3: `{type: "saved", lineage, diskHash?, seq?}`.
pub fn saved_msg(lineage: &str, disk_hash: Option<&str>, seq: Option<f64>) -> String {
    let mut out = String::from(r#"{"type":"saved","lineage":"#);
    write_js_str(&mut out, lineage);
    if let Some(h) = disk_hash {
        out.push_str(r#","diskHash":"#);
        write_js_str(&mut out, h);
    }
    if let Some(n) = seq {
        out.push_str(r#","seq":"#);
        write_js_num(&mut out, n);
    }
    out.push('}');
    out
}

/// S4: `{type: "restored", replaced}`.
pub fn restored_msg(replaced: bool) -> String {
    format!(r#"{{"type":"restored","replaced":{replaced}}}"#)
}

/// S5: `{type: "presence", users: [{userId, displayName, avatarUrl, anonymous?: true}]}`.
pub fn presence_msg(users: &[PresenceUser]) -> String {
    let mut out = String::from(r#"{"type":"presence","users":["#);
    for (i, u) in users.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(r#"{"userId":"#);
        write_js_str(&mut out, &u.user_id);
        out.push_str(r#","displayName":"#);
        write_js_str(&mut out, &u.display_name);
        out.push_str(r#","avatarUrl":"#);
        match &u.avatar_url {
            Some(a) => write_js_str(&mut out, a),
            None => out.push_str("null"),
        }
        if u.anonymous {
            out.push_str(r#","anonymous":true"#);
        }
        out.push('}');
    }
    out.push_str("]}");
    out
}

/// A number printed like JavaScript's `String(n)` (Number::toString, ECMA-262 §6.1.6.1.20).
pub fn js_number(n: f64) -> String {
    if n.is_nan() {
        return "NaN".into();
    }
    if n.is_infinite() {
        return if n > 0.0 { "Infinity" } else { "-Infinity" }.into();
    }
    if n == 0.0 {
        return "0".into();
    }
    if n < 0.0 {
        return format!("-{}", js_number(-n));
    }
    // Rust's `{:e}` prints the shortest digits that round-trip, as JavaScript picks them.
    let e = format!("{n:e}");
    let (mantissa, exp) = e.split_once('e').unwrap_or((&e, "0"));
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let p = exp.parse::<i32>().unwrap_or(0) + 1;
    if k <= p && p <= 21 {
        format!("{digits}{}", "0".repeat((p - k) as usize))
    } else if 0 < p && p <= 21 {
        format!("{}.{}", &digits[..p as usize], &digits[p as usize..])
    } else if -6 < p && p <= 0 {
        format!("0.{}{digits}", "0".repeat((-p) as usize))
    } else {
        let sign = if p > 0 { '+' } else { '-' };
        let (first, rest) = digits.split_at(1);
        let dot = if rest.is_empty() { "" } else { "." };
        format!("{first}{dot}{rest}e{sign}{}", (p - 1).abs())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn update(data: &[u8], base: Option<&[u8]>, seq: Option<f64>, ref_: Option<&str>, bad_bytes: bool) -> ClientFrame {
        let (data, base, ref_) = (data.to_vec(), base.map(<[u8]>::to_vec), ref_.map(str::to_owned));
        ClientFrame::Update { data, base, seq, ref_, bad_bytes }
    }

    #[test]
    fn frame_type_table() {
        assert_eq!(frame_type(r#"{"type":"update"}"#).as_deref(), Some("update"));
        assert_eq!(frame_type(r#"{"type":"x","type":"update"}"#).as_deref(), Some("update"));
        assert_eq!(frame_type(r#"{"type":"update","type":"y"}"#).as_deref(), Some("y"));
        assert_eq!(frame_type(r#" {"type":"awareness","a":[1]} "#).as_deref(), Some("awareness"));
        assert_eq!(frame_type(r#"{"type":5}"#), None);
        assert_eq!(frame_type(r#"{"a":1}"#), None);
        assert_eq!(frame_type("[1]"), None);
        assert_eq!(frame_type("nope"), None);
        assert_eq!(frame_type("\u{FEFF}{\"type\":\"update\"}"), None);
    }

    #[test]
    fn update_frames() {
        let p = |t: &str| parse_client_frame(t, usize::MAX);
        assert_eq!(p(r#"{"type":"update","data":[1,2,255]}"#), update(&[1, 2, 255], None, None, None, false));
        assert_eq!(
            p(r#" {"seq":7,"ref":"h","base":[0],"data":[],"type":"update"} "#),
            update(&[], Some(&[0]), Some(7.0), Some("h"), false)
        );
        // seq only as a number, ref only as a string.
        assert_eq!(p(r#"{"type":"update","data":[],"seq":"7","ref":5}"#), update(&[], None, None, None, false));
        assert_eq!(p(r#"{"type":"update","data":[],"seq":1.5e3}"#), update(&[], None, Some(1500.0), None, false));
        // Duplicate keys: the last wins.
        assert_eq!(p(r#"{"type":"x","data":5,"type":"update","data":[3]}"#), update(&[3], None, None, None, false));
        // Non-number elements (PROPOSED D-056), in data or base.
        assert_eq!(p(r#"{"type":"update","data":[1,"2",null,[3],{}]}"#), update(&[1, 0, 0, 0, 0], None, None, None, true));
        assert_eq!(p(r#"{"type":"update","data":[1],"base":[true]}"#), update(&[1], Some(&[0]), None, None, true));
        // A lone surrogate escape, which JSON.parse accepts.
        assert_eq!(p(r#"{"type":"update","data":[],"ref":"\ud800"}"#), update(&[], None, None, Some("\u{FFFD}"), false));
    }

    #[test]
    fn ignored_frames() {
        for text in [
            "", "nope", "null", "5", r#""update""#, "[1]", "\u{FEFF}{\"type\":\"update\",\"data\":[]}",
            r#"{"type":"update"}"#, r#"{"type":"update","data":{"0":1}}"#, r#"{"type":"update","data":"ab"}"#,
            r#"{"type":"update","data":[],"base":null}"#, r#"{"type":"update","data":[],"base":5}"#,
            r#"{"type":"Update","data":[]}"#, r#"{"type":"sync","data":[]}"#, r#"{"data":[]}"#,
            r#"{"type":"update","data":[]} x"#, r#"{"type":"update","data":[1,]}"#, r#"{"type":["update"],"data":[]}"#,
        ] {
            assert_eq!(parse_client_frame(text, usize::MAX), ClientFrame::Ignore, "{text}");
        }
    }

    #[test]
    fn to_uint8_table() {
        // new Uint8Array([n])[0], from Node.
        for (n, b) in [
            (0.0, 0), (1.0, 1), (255.0, 255), (256.0, 0), (257.0, 1), (-1.0, 255), (-255.0, 1), (-256.0, 0),
            (-257.0, 255), (1.9, 1), (-1.9, 255), (255.99, 255), (4294967297.0, 1), (1e20, 0), (-1e20, 0),
            (9007199254740994.0, 2), (1e308, 0), (f64::NAN, 0), (f64::INFINITY, 0), (f64::NEG_INFINITY, 0), (-0.0, 0),
        ] {
            assert_eq!(to_uint8(n), b, "{n}");
        }
        let f = parse_client_frame(r#"{"type":"update","data":[256,-1,1.9,-1.9,1e20,4294967297,100000000000000000000000]}"#, usize::MAX);
        assert_eq!(f, update(&[0, 255, 1, 255, 0, 1, 0], None, None, None, false));
    }

    #[test]
    fn awareness_is_reserialised_like_json_stringify() {
        let text = r#"{"type":"awareness","b":1.0,"2":[1e2,-0,"xA"],"1":{"z":null,"0":true},"a":2,"b":3,"4294967295":0,"01":1}"#;
        let want = r#"{"1":{"0":true,"z":null},"2":[100,0,"xA"],"type":"awareness","b":3,"a":2,"4294967295":0,"01":1}"#;
        assert_eq!(parse_client_frame(text, usize::MAX), ClientFrame::Awareness { json: want.into(), len: text.len() });
    }

    const S: &str = "a\"b\\c\n\u{1}\u{1f}\u{7f} é 😀 \u{2028}\t\u{8}\u{c}\r/";
    const S_JSON: &str = "\"a\\\"b\\\\c\\n\\u0001\\u001f\u{7f} é 😀 \u{2028}\\t\\b\\f\\r/\"";

    /// R6-S (D-121.4): the split sync (head, then the shared `data`, then the tail) is the same JSON
    /// value as the whole message, for readers and writers, with and without savedSeq etc.
    #[test]
    fn the_split_sync_is_the_same_json_value_as_the_whole_message() {
        let data = bytes_json(&[0, 1, 127, 128, 255]);
        type Case<'a> = (&'a str, Option<&'a str>, Option<f64>, bool, bool);
        let cases: [Case; 5] = [
            ("L", None, None, false, false),
            (S, Some("abc"), Some(1.5), true, true),
            ("lin", Some(S), Some(42.0), false, false),
            ("lin", None, Some(1e21), false, true),
            ("lin", Some("h"), None, true, false),
        ];
        for (lineage, hash, seq, missing, read_only) in cases {
            let whole: serde_json::Value =
                serde_json::from_str(&sync_msg(&data, lineage, hash, seq, missing, read_only)).unwrap();
            let head = sync_head(lineage, hash, seq, missing, read_only, false, &[]);
            assert!(head.ends_with(r#""data":"#), "{head}");
            let joined = format!("{head}{data}{SYNC_TAIL}");
            let split: serde_json::Value = serde_json::from_str(&joined).unwrap();
            assert_eq!(split, whole, "{joined}");
            assert_eq!(joined.len(), sync_msg(&data, lineage, hash, seq, missing, read_only).len());
        }
    }

    #[test]
    fn sync_head_pins_the_recovery_field() {
        assert_eq!(sync_head("L", None, None, false, false, false, &[]), r#"{"type":"sync","lineage":"L","data":"#);
        assert_eq!(
            sync_head("L", Some("h"), Some(2.0), false, false, false, &[1700000000123, 5]),
            r#"{"type":"sync","lineage":"L","diskHash":"h","savedSeq":2,"recovery":[1700000000123,5],"data":"#
        );
        assert_eq!(
            sync_head("L", Some("h"), Some(2.0), false, false, true, &[5]),
            r#"{"type":"sync","lineage":"L","diskHash":"h","savedSeq":2,"ackApplied":true,"recovery":[5],"data":"#
        );
        assert_eq!(
            sync_head("L", None, None, false, true, true, &[]),
            r#"{"type":"sync","lineage":"L","readOnly":true,"ackApplied":true,"data":"#
        );
        assert_eq!(applied_msg(3.0), r#"{"type":"applied","seq":3}"#);
    }

    #[test]
    fn recovery_frames_parse() {
        let p = |t: &str| parse_client_frame(t, usize::MAX);
        assert_eq!(p(r#"{"type":"recovery","op":"get","at":1700000000123}"#), ClientFrame::Recovery { op: RecoveryOp::Get, at: 1700000000123 });
        assert_eq!(p(r#"{"type":"recovery","op":"discard","at":0}"#), ClientFrame::Recovery { op: RecoveryOp::Discard, at: 0 });
        assert_eq!(p(r#"{"type":"recovery","op":"delete","at":1}"#), ClientFrame::Ignore);
        assert_eq!(p(r#"{"type":"recovery","op":1,"at":1}"#), ClientFrame::Ignore);
        assert_eq!(p(r#"{"type":"recovery","op":"get"}"#), ClientFrame::Ignore);
        assert_eq!(p(r#"{"type":"recovery","op":"get","at":1.5}"#), ClientFrame::Ignore);
        assert_eq!(p(r#"{"type":"recovery","op":"get","at":-1}"#), ClientFrame::Ignore);
        assert_eq!(p(r#"{"type":"recovery","op":"get","at":"5"}"#), ClientFrame::Ignore);
        assert_eq!(p(r#"{"type":"recovery","op":"get","at":9007199254740994}"#), ClientFrame::Ignore);
    }

    #[test]
    fn builders_match_json_stringify() {
        // Expected strings printed by Node's JSON.stringify for the same values.
        assert_eq!(
            sync_msg(&bytes_json(&[0, 1, 255]), S, Some("abc"), Some(1.5), true, true),
            format!(r#"{{"type":"sync","data":[0,1,255],"lineage":{S_JSON},"diskHash":"abc","savedSeq":1.5,"missing":true,"readOnly":true}}"#)
        );
        assert_eq!(sync_msg("[]", "L", None, None, false, false), r#"{"type":"sync","data":[],"lineage":"L"}"#);
        assert_eq!(update_msg(&[0, 1, 127, 128, 255]), r#"{"type":"update","data":[0,1,127,128,255]}"#);
        assert_eq!(restore_update_msg(&[0, 255], true), r#"{"type":"update","data":[0,255],"restore":true,"replaced":true}"#);
        assert_eq!(restore_update_msg(&[], false), r#"{"type":"update","data":[],"restore":true,"replaced":false}"#);
        assert_eq!(saved_msg("L", Some(S), Some(1e21)), format!(r#"{{"type":"saved","lineage":"L","diskHash":{S_JSON},"seq":1e+21}}"#));
        assert_eq!(saved_msg("L", None, None), r#"{"type":"saved","lineage":"L"}"#);
        assert_eq!(restored_msg(true), r#"{"type":"restored","replaced":true}"#);
        assert_eq!(restored_msg(false), r#"{"type":"restored","replaced":false}"#);
        let u = |id: &str, name: &str, avatar: Option<&str>, anonymous| PresenceUser {
            user_id: id.into(), display_name: name.into(), avatar_url: avatar.map(Into::into), anonymous,
        };
        let users = [u("u1", S, Some("https://x/a.png"), false), u("u2", "B", None, false), u("__anonymous__", "3 anonymous", None, true)];
        assert_eq!(
            presence_msg(&users),
            format!(
                r#"{{"type":"presence","users":[{{"userId":"u1","displayName":{S_JSON},"avatarUrl":"https://x/a.png"}},{{"userId":"u2","displayName":"B","avatarUrl":null}},{{"userId":"__anonymous__","displayName":"3 anonymous","avatarUrl":null,"anonymous":true}}]}}"#
            )
        );
        assert_eq!(presence_msg(&[]), r#"{"type":"presence","users":[]}"#);
        assert_eq!(bytes_json(&[]), "[]");
    }

    #[test]
    fn js_number_matches_string_of_n() {
        for (n, s) in [
            (0.0, "0"), (-0.0, "0"), (1.0, "1"), (-1.0, "-1"), (1.5, "1.5"), (0.1, "0.1"), (1e21, "1e+21"),
            (1e-7, "1e-7"), (123456789012345680000.0, "123456789012345680000"), (f64::MAX, "1.7976931348623157e+308"),
            (5e-324, "5e-324"), (9007199254740992.0, "9007199254740992"), (1e-6, "0.000001"), (0.000001234, "0.000001234"),
            (100.0, "100"), (1e20, "100000000000000000000"), (123e-20, "1.23e-18"), (4.35, "4.35"), (0.5e-6, "5e-7"),
            (1234.5678, "1234.5678"), (-1e-7, "-1e-7"), (1e300, "1e+300"), (25.0, "25"), (f64::NAN, "NaN"),
            (f64::INFINITY, "Infinity"), (f64::NEG_INFINITY, "-Infinity"),
        ] {
            assert_eq!(js_number(n), s, "{n}");
        }
    }

    // RF-01 (C1): the size is checked before any `Value` is built.
    #[test]
    fn awareness_too_big_boundaries() {
        let text = r#"{"type":"awareness","a":1}"#;
        let n = text.len();
        assert_eq!(parse_client_frame(text, n), ClientFrame::Awareness { json: r#"{"type":"awareness","a":1}"#.into(), len: n });
        assert_eq!(parse_client_frame(text, n - 1), ClientFrame::AwarenessTooBig { len: n });
        // Only an awareness frame is judged by it, and a malformed one is still ignored.
        assert_eq!(parse_client_frame(r#"{"type":"update","data":[]}"#, 1), update(&[], None, None, None, false));
        assert_eq!(parse_client_frame(r#"{"type":"x","a":"bbbbbbbbbbbb"}"#, 1), ClientFrame::Ignore);
        assert_eq!(parse_client_frame(r#"{"type":"awareness","a":"#, 1), ClientFrame::Ignore);
        // A lone surrogate in a too-big awareness frame is judged the same.
        let sur = r#"{"type":"awareness","a":"\ud800"}"#;
        assert_eq!(parse_client_frame(sur, 4), ClientFrame::AwarenessTooBig { len: sur.len() });
    }

    #[test]
    fn lone_surrogate_update_equals_the_old_result() {
        let f = parse_client_frame(r#"{"type":"update","data":[1],"seq":2,"ref":"a\ud800b\udc00\ud83d\ude00"}"#, 64);
        assert_eq!(f, update(&[1], None, Some(2.0), Some("a\u{FFFD}b\u{FFFD}\u{1F600}"), false));
    }
}
