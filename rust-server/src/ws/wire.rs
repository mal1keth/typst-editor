//! `/ws/yjs` protocol v3 byte layouts (D-211, Stage C plan Q1-Q9). Pure: no actor, no tokio.
//!
//! A v3 binary frame is `[tag][u32 BE len][section]...`. Tag 1 is a sync (header JSON, update,
//! state vector), tag 2 an update (header JSON, update, optional base state vector).

use std::fmt::Write as _;

use base64::alphabet;
use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};
use base64::Engine as _;

use super::protocol::{write_js_num, write_js_str};

/// Frame tag of a sync (server to client).
pub const TAG_SYNC: u8 = 1;
/// Frame tag of an update or relay.
pub const TAG_UPDATE: u8 = 2;
/// Longest accepted `sv` query value, in characters.
pub const MAX_SV_CHARS: usize = 4096;
/// A state-vector diff sync larger than this is answered with the shared full sync (Rust-only,
/// D-226): a private diff must fit the per-socket connect-sync charge (48 KiB, D-102).
pub const DIFF_SYNC_MAX_BYTES: usize = 32 * 1024;

/// Which protocol a socket speaks (`?v=2` or `?v=3`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Wire {
    V2,
    V3,
}

/// A resume request: the lineage the client last synced with and its decoded state vector.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resume {
    pub lineage: String,
    pub sv: Vec<u8>,
}

/// The protocol of a `v` query value: "2" and "3" only, anything else is out of date.
pub fn wire_version(v: Option<&str>) -> Option<Wire> {
    match v {
        Some("2") => Some(Wire::V2),
        Some("3") => Some(Wire::V3),
        _ => None,
    }
}

fn url_safe(s: &str) -> bool {
    s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// A resume request from the `lineage` and `sv` query values: both present, lineage 1..=64 and sv
/// 1..=`MAX_SV_CHARS` characters of `[A-Za-z0-9_-]`, sv base64url (padding optional, trailing bits
/// allowed). Anything else is no resume (the answer is a full sync).
pub fn parse_resume(lineage: Option<&str>, sv: Option<&str>) -> Option<Resume> {
    let (lineage, sv) = (lineage?, sv?);
    if lineage.is_empty() || lineage.len() > 64 || !url_safe(lineage) {
        return None;
    }
    if sv.is_empty() || sv.len() > MAX_SV_CHARS || !url_safe(sv) {
        return None;
    }
    let engine = GeneralPurpose::new(
        &alphabet::URL_SAFE,
        GeneralPurposeConfig::new()
            .with_decode_allow_trailing_bits(true)
            .with_decode_padding_mode(DecodePaddingMode::Indifferent),
    );
    let sv = engine.decode(sv).ok()?;
    Some(Resume { lineage: lineage.to_owned(), sv })
}

/// Split a binary frame into its tag and length-prefixed sections. `None` when it is empty, a
/// length prefix is cut short or runs past the end, or there are more than `max_sections`
/// sections (the split stops there, so memory stays bounded). Zero sections is fine.
pub fn split_frame(bytes: &[u8], max_sections: usize) -> Option<(u8, Vec<&[u8]>)> {
    let (&tag, mut rest) = bytes.split_first()?;
    let mut sections = Vec::new();
    while !rest.is_empty() {
        if rest.len() < 4 {
            return None;
        }
        let len = u32::from_be_bytes([rest[0], rest[1], rest[2], rest[3]]) as usize;
        rest = &rest[4..];
        if len > rest.len() {
            return None;
        }
        let (s, r) = rest.split_at(len);
        sections.push(s);
        rest = r;
        if sections.len() > max_sections {
            return None;
        }
    }
    Some((tag, sections))
}

/// `[tag]` followed by each section as `u32 BE len ++ bytes`.
pub fn encode_frame(tag: u8, sections: &[&[u8]]) -> Vec<u8> {
    let mut out = Vec::with_capacity(1 + sections.iter().map(|s| 4 + s.len()).sum::<usize>());
    out.push(tag);
    for s in sections {
        debug_assert!(s.len() <= u32::MAX as usize);
        out.extend_from_slice(&(s.len() as u32).to_be_bytes());
        out.extend_from_slice(s);
    }
    out
}

/// One section: `u32 BE len ++ bytes`.
pub fn section(bytes: &[u8]) -> Vec<u8> {
    debug_assert!(bytes.len() <= u32::MAX as usize);
    let mut out = Vec::with_capacity(4 + bytes.len());
    out.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    out.extend_from_slice(bytes);
    out
}

/// A parsed v3 update frame from a writer.
#[derive(Debug, PartialEq)]
pub struct V3Update<'a> {
    /// The Yjs update.
    pub data: &'a [u8],
    /// The client's base state vector (third section), when present.
    pub base: Option<&'a [u8]>,
    /// The header's `seq`: a finite non-negative integer.
    pub seq: f64,
    /// The header's `ref`, when it is a string.
    pub ref_: Option<String>,
}

/// Parse a writer's binary frame. `None` is unreadable (close 1008 MALFORMED): tag not 2, not 2 or
/// 3 sections, a header that is not UTF-8 JSON object, or a `seq` that is missing or not a finite
/// non-negative integer.
pub fn parse_update_frame(bytes: &[u8]) -> Option<V3Update<'_>> {
    let (tag, sections) = split_frame(bytes, 3)?;
    if tag != TAG_UPDATE || !(2..=3).contains(&sections.len()) {
        return None;
    }
    std::str::from_utf8(sections[0]).ok()?;
    let serde_json::Value::Object(header) = crate::http::json::parse_js_json(sections[0]).ok()? else {
        return None;
    };
    let seq = header.get("seq")?.as_f64()?;
    if !(seq.is_finite() && seq.fract() == 0.0 && seq >= 0.0) {
        return None;
    }
    let ref_ = header.get("ref").and_then(|r| r.as_str()).map(str::to_owned);
    Some(V3Update { data: sections[1], base: sections.get(2).copied(), seq, ref_ })
}

/// The fields of a v3 sync header.
pub struct SyncHeader<'a> {
    pub lineage: &'a str,
    pub full: bool,
    pub disk_hash: Option<&'a str>,
    pub saved_seq: Option<f64>,
    pub missing: bool,
    pub read_only: bool,
    pub ack_applied: bool,
    pub recovery: &'a [u64],
}

/// The sync header JSON, fields in the D-211 order, as `JSON.stringify` prints them.
pub fn sync_header(h: &SyncHeader<'_>) -> String {
    let mut out = String::from("{\"lineage\":");
    write_js_str(&mut out, h.lineage);
    out.push_str(if h.full { ",\"full\":true" } else { ",\"full\":false" });
    if let Some(d) = h.disk_hash {
        out.push_str(",\"diskHash\":");
        write_js_str(&mut out, d);
    }
    if let Some(n) = h.saved_seq {
        out.push_str(",\"savedSeq\":");
        write_js_num(&mut out, n);
    }
    if h.missing {
        out.push_str(",\"missing\":true");
    }
    if h.read_only {
        out.push_str(",\"readOnly\":true");
    }
    if h.ack_applied {
        out.push_str(",\"ackApplied\":true");
    }
    if !h.recovery.is_empty() {
        out.push_str(",\"recovery\":[");
        for (i, t) in h.recovery.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            let _ = write!(out, "{t}");
        }
        out.push(']');
    }
    out.push('}');
    out
}

/// The start of a sync frame up to the update's bytes: `[1] ++ section(header) ++ u32 BE update_len`.
/// Followed by the update and `section(state vector)` it equals `encode_frame(1, [header, update, sv])`.
pub fn sync_head(header: &str, update_len: usize) -> Vec<u8> {
    debug_assert!(update_len <= u32::MAX as usize);
    let mut out = Vec::with_capacity(1 + 4 + header.len() + 4);
    out.push(TAG_SYNC);
    out.extend_from_slice(&(header.len() as u32).to_be_bytes());
    out.extend_from_slice(header.as_bytes());
    out.extend_from_slice(&(update_len as u32).to_be_bytes());
    out
}

/// The relay header: `{}`, or the restore flags (`Some(replaced)`) where D-204 sends the restore JSON.
pub fn relay_header(restore: Option<bool>) -> &'static str {
    match restore {
        None => "{}",
        Some(true) => "{\"restore\":true,\"replaced\":true}",
        Some(false) => "{\"restore\":true,\"replaced\":false}",
    }
}

/// A relay frame: `encode_frame(2, [relay_header, update])`.
pub fn relay_frame(update: &[u8], restore: Option<bool>) -> Vec<u8> {
    encode_frame(TAG_UPDATE, &[relay_header(restore).as_bytes(), update])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_and_split() {
        let f = encode_frame(2, &[b"{}", &[1, 2]]);
        assert_eq!(f, [2, 0, 0, 0, 2, b'{', b'}', 0, 0, 0, 2, 1, 2]);
        let (tag, s) = split_frame(&f, 3).unwrap();
        assert_eq!((tag, s), (2, vec![&b"{}"[..], &[1, 2][..]]));
        assert_eq!(section(&[9, 8]), [0, 0, 0, 2, 9, 8]);
        assert_eq!(split_frame(&[7], 3), Some((7, vec![])));
        assert_eq!(split_frame(&[], 3), None);
        assert_eq!(split_frame(&[2, 0, 0, 0], 3), None);
        assert_eq!(split_frame(&[2, 0, 0, 0, 5, 1], 3), None);
        let four = encode_frame(2, &[b"a", b"b", b"c", b"d"]);
        assert_eq!(split_frame(&four, 3), None);
        assert!(split_frame(&four, 4).is_some());
    }

    fn upd(header: &[u8], sections: usize) -> Vec<u8> {
        let all: [&[u8]; 4] = [header, &[1, 2], &[0], &[0]];
        encode_frame(2, &all[..sections])
    }

    #[test]
    fn update_frame_table() {
        for h in [&br#"{"seq":0}"#[..], br#"{"seq":-0}"#, br#"{"seq":1e21}"#, br#"{"seq":5,"x":[1]}"#] {
            assert!(parse_update_frame(&upd(h, 2)).is_some(), "{}", String::from_utf8_lossy(h));
            assert!(parse_update_frame(&upd(h, 3)).is_some());
        }
        let mut bom = vec![0xef, 0xbb, 0xbf];
        bom.extend_from_slice(br#"{"seq":1}"#);
        assert!(parse_update_frame(&upd(&bom, 2)).is_some());
        let f = upd(br#"{"seq":3,"ref":"h"}"#, 3);
        let u = parse_update_frame(&f).unwrap();
        assert_eq!((u.data, u.base, u.seq, u.ref_.as_deref()), (&[1u8, 2][..], Some(&[0u8][..]), 3.0, Some("h")));
        let f = upd(br#"{"seq":3,"ref":5}"#, 2);
        let u = parse_update_frame(&f).unwrap();
        assert_eq!((u.base, u.ref_), (None, None));
        // Unreadable.
        assert!(parse_update_frame(&encode_frame(1, &[br#"{"seq":1}"#, &[1]])).is_none());
        assert!(parse_update_frame(&encode_frame(2, &[br#"{"seq":1}"#])).is_none());
        assert!(parse_update_frame(&upd(br#"{"seq":1}"#, 4)).is_none());
        for h in [
            &b"[1]"[..], b"null", b"nope", &[0xff], b"{}", br#"{"seq":"1"}"#, br#"{"seq":-1}"#, br#"{"seq":1.5}"#,
            br#"{"seq":1e400}"#,
        ] {
            assert!(parse_update_frame(&upd(h, 2)).is_none(), "{}", String::from_utf8_lossy(h));
        }
    }

    fn hdr(lineage: &str) -> SyncHeader<'_> {
        SyncHeader {
            lineage,
            full: true,
            disk_hash: None,
            saved_seq: None,
            missing: false,
            read_only: false,
            ack_applied: false,
            recovery: &[],
        }
    }

    #[test]
    fn sync_header_strings() {
        assert_eq!(sync_header(&hdr("L1")), r#"{"lineage":"L1","full":true}"#);
        let all = SyncHeader {
            full: false,
            disk_hash: Some("abc"),
            saved_seq: Some(7.0),
            missing: true,
            read_only: true,
            ack_applied: true,
            recovery: &[5],
            ..hdr("L1")
        };
        assert_eq!(
            sync_header(&all),
            r#"{"lineage":"L1","full":false,"diskHash":"abc","savedSeq":7,"missing":true,"readOnly":true,"ackApplied":true,"recovery":[5]}"#
        );
        let reader = SyncHeader { missing: true, read_only: true, recovery: &[3, 1], ..hdr("L2") };
        assert_eq!(
            sync_header(&reader),
            r#"{"lineage":"L2","full":true,"missing":true,"readOnly":true,"recovery":[3,1]}"#
        );
        assert_eq!(sync_header(&hdr("a\"b\nc")), r#"{"lineage":"a\"b\nc","full":true}"#);
    }

    #[test]
    fn sync_head_joins_to_frame() {
        let header = sync_header(&hdr("L1"));
        let (update, sv) = (vec![1u8, 2, 3], vec![0u8, 9]);
        let mut joined = sync_head(&header, update.len());
        joined.extend_from_slice(&update);
        joined.extend_from_slice(&section(&sv));
        assert_eq!(joined, encode_frame(1, &[header.as_bytes(), &update, &sv]));
    }

    #[test]
    fn relay_frames() {
        assert_eq!(relay_frame(&[1], None), [&[2u8, 0, 0, 0, 2][..], b"{}", &[0, 0, 0, 1, 1]].concat());
        let h = br#"{"restore":true,"replaced":true}"#;
        let t = relay_frame(&[1], Some(true));
        assert_eq!(t, [&[2u8][..], &(h.len() as u32).to_be_bytes(), h, &[0, 0, 0, 1, 1]].concat());
        assert_eq!(relay_header(Some(true)), r#"{"restore":true,"replaced":true}"#);
        assert_eq!(relay_header(Some(false)), r#"{"restore":true,"replaced":false}"#);
        let f = relay_frame(&[9, 9], Some(false));
        let (tag, s) = split_frame(&f, 3).unwrap();
        assert_eq!((tag, s[0], s[1]), (2, relay_header(Some(false)).as_bytes(), &[9u8, 9][..]));
    }

    #[test]
    fn resume_table() {
        let r = parse_resume(Some("lin-1_x"), Some("AQID")).unwrap();
        assert_eq!((r.lineage.as_str(), r.sv), ("lin-1_x", vec![1, 2, 3]));
        assert!(parse_resume(None, Some("AQID")).is_none());
        assert!(parse_resume(Some("l"), None).is_none());
        assert!(parse_resume(Some(""), Some("AQID")).is_none());
        assert!(parse_resume(Some("l"), Some("")).is_none());
        assert!(parse_resume(Some("a b"), Some("AQID")).is_none());
        assert!(parse_resume(Some("l"), Some("AQ+D")).is_none());
        assert!(parse_resume(Some("l"), Some("A")).is_none());
        assert!(parse_resume(Some(&"a".repeat(64)), Some("AQID")).is_some());
        assert!(parse_resume(Some(&"a".repeat(65)), Some("AQID")).is_none());
        assert!(parse_resume(Some("l"), Some(&"A".repeat(4096))).is_some());
        assert!(parse_resume(Some("l"), Some(&"A".repeat(4097))).is_none());
    }

    #[test]
    fn wire_versions() {
        assert_eq!(wire_version(Some("2")), Some(Wire::V2));
        assert_eq!(wire_version(Some("3")), Some(Wire::V3));
        for v in [None, Some(""), Some("1"), Some("4"), Some("3.0"), Some("03"), Some("2.0")] {
            assert_eq!(wire_version(v), None);
        }
    }
}
