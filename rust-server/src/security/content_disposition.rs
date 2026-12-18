//! Safe `Content-Disposition: attachment` values (lib/content-disposition.ts:9-25).

use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};

use crate::http::json::js_trim;

/// encodeURIComponent keeps A-Z a-z 0-9 - _ . ! ~ * ' ( ); RFC 5987 additionally
/// forbids * ' ( ), so those are encoded too.
const ATTR_CHAR: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'_').remove(b'.').remove(b'!').remove(b'~');

pub fn content_disposition(file_name: &str) -> String {
    let mut ascii = String::new();
    for ch in file_name.chars() {
        let c = ch as u32;
        if c <= 0x1f || c == 0x7f || ch == '"' || ch == '\\' {
            continue;
        }
        if (0x20..=0x7e).contains(&c) {
            ascii.push(ch);
        } else {
            // JS replaces each UTF-16 code unit.
            for _ in 0..ch.len_utf16() {
                ascii.push('_');
            }
        }
    }
    let ascii = js_trim(&ascii);
    let ascii = if ascii.is_empty() { "download" } else { ascii };
    let encoded = utf8_percent_encode(file_name, ATTR_CHAR);
    format!("attachment; filename=\"{ascii}\"; filename*=UTF-8''{encoded}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain() {
        assert_eq!(
            content_disposition("main.typ"),
            "attachment; filename=\"main.typ\"; filename*=UTF-8''main.typ"
        );
    }

    #[test]
    fn strips_controls() {
        let h = content_disposition("a\"b\\c\r\nd\te\x00f\x7fg.typ");
        assert!(h.starts_with("attachment; filename=\"abcdefg.typ\";"), "{h}");
        assert!(!h.contains(['\r', '\n', '\0', '\t', '\x7f']));
    }

    #[test]
    fn non_ascii_and_specials() {
        let h = content_disposition("é 😀(1)*'.typ");
        assert_eq!(
            h,
            "attachment; filename=\"_ __(1)*'.typ\"; filename*=UTF-8''%C3%A9%20%F0%9F%98%80%281%29%2A%27.typ"
        );
    }

    #[test]
    fn empty_fallback() {
        assert!(content_disposition("\"\"").starts_with("attachment; filename=\"download\";"));
        assert!(content_disposition("  ").starts_with("attachment; filename=\"download\";"));
    }
}
