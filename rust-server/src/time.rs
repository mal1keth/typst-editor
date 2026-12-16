//! Timestamps in Node's formats (JS `toISOString`, SQLite `datetime('now')` with a `Z`).

use chrono::{DateTime, FixedOffset, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Utc};

/// `2026-12-16T10:11:12.345Z`, like `new Date().toISOString()`.
pub fn now_iso() -> String {
    iso_from_millis(now_millis())
}

/// Milliseconds since the Unix epoch, like `Date.now()`.
pub fn now_millis() -> i64 {
    Utc::now().timestamp_millis()
}

/// ISO string for epoch milliseconds (`new Date(ms).toISOString()`).
pub fn iso_from_millis(ms: i64) -> String {
    match Utc.timestamp_millis_opt(ms).single() {
        Some(dt) => dt.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
        None => String::new(),
    }
}

fn digits(s: &str, min: usize, max: usize) -> Option<u32> {
    if s.len() < min || s.len() > max || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse().ok()
}

fn parse_time(t: &str) -> Option<NaiveTime> {
    let (main, frac) = match t.split_once('.') {
        Some((m, f)) => (m, Some(f)),
        None => (t, None),
    };
    let mut parts = main.split(':');
    let h = digits(parts.next()?, 2, 2)?;
    let m = digits(parts.next()?, 2, 2)?;
    let s = match parts.next() {
        Some(p) => digits(p, 2, 2)?,
        None => 0,
    };
    if parts.next().is_some() {
        return None;
    }
    let nanos = match frac {
        None => 0,
        Some(f) => {
            if f.is_empty() || !f.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let mut padded: String = f.chars().take(9).collect();
            while padded.len() < 9 {
                padded.push('0');
            }
            padded.parse::<u32>().ok()?
        }
    };
    NaiveTime::from_hms_nano_opt(h, m, s, nanos)
}

fn parse_offset(z: &str) -> Option<FixedOffset> {
    let sign = match z.as_bytes().first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let body = &z[1..];
    if !body.is_ascii() {
        return None;
    }
    let (h, m) = if let Some((h, m)) = body.split_once(':') {
        (digits(h, 2, 2)?, digits(m, 2, 2)?)
    } else if body.len() == 4 {
        (digits(&body[..2], 2, 2)?, digits(&body[2..], 2, 2)?)
    } else if body.len() == 2 {
        (digits(body, 2, 2)?, 0)
    } else {
        return None;
    };
    if h > 23 || m > 59 {
        return None;
    }
    FixedOffset::east_opt(sign * (h * 3600 + m * 60) as i32)
}

/// Parse what JS `new Date(s)` accepts from this app's data: ISO 8601 date-times with `Z` or
/// `±HH:MM`/`±HHMM` (a missing zone is read as UTC), date-only `YYYY-MM-DD` (UTC midnight) and
/// SQLite's `YYYY-MM-DD HH:MM:SS[.fff]Z`. Anything else is `None`.
pub fn parse_js_date(s: &str) -> Option<DateTime<Utc>> {
    let s = s.trim();
    let date_len = s.get(..10)?;
    let y = date_len.get(..4).and_then(|y| digits(y, 4, 4))?;
    if date_len.as_bytes()[4] != b'-' || date_len.as_bytes()[7] != b'-' {
        return None;
    }
    let mo = digits(&date_len[5..7], 2, 2)?;
    let d = digits(&date_len[8..10], 2, 2)?;
    let date = NaiveDate::from_ymd_opt(y as i32, mo, d)?;
    let rest = &s[10..];
    if rest.is_empty() {
        return Some(DateTime::from_naive_utc_and_offset(date.and_time(NaiveTime::MIN), Utc));
    }
    let rest = rest.strip_prefix('T').or_else(|| rest.strip_prefix(' '))?;
    let (time_str, offset) = if let Some(t) = rest.strip_suffix(['Z', 'z']) {
        (t, FixedOffset::east_opt(0)?)
    } else if let Some(i) = rest.rfind(['+', '-']) {
        (&rest[..i], parse_offset(&rest[i..])?)
    } else {
        (rest, FixedOffset::east_opt(0)?)
    };
    let time = parse_time(time_str)?;
    let naive: NaiveDateTime = date.and_time(time);
    offset.from_local_datetime(&naive).single().map(|dt| dt.with_timezone(&Utc))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ms(s: &str) -> Option<i64> {
        parse_js_date(s).map(|d| d.timestamp_millis())
    }

    #[test]
    fn parses_each_format() {
        let base = 1_765_879_872_345; // 2025-12-16T10:11:12.345Z
        assert_eq!(ms("2025-12-16T10:11:12.345Z"), Some(base));
        assert_eq!(ms("2025-12-16T10:11:12Z"), Some(base - 345));
        assert_eq!(ms("2025-12-16T10:11Z"), Some(base - 345 - 12_000));
        assert_eq!(ms("2025-12-16T12:11:12.345+02:00"), Some(base));
        assert_eq!(ms("2025-12-16T12:11:12.345+0200"), Some(base));
        assert_eq!(ms("2025-12-16T05:41:12.345-04:30"), Some(base));
        assert_eq!(ms("2025-12-16"), Some(1_765_843_200_000));
        assert_eq!(ms("2025-12-16 10:11:12Z"), Some(base - 345));
        assert_eq!(ms("2025-12-16 10:11:12.345Z"), Some(base));
    }

    #[test]
    fn junk_is_none() {
        for s in ["", "junk", "2025-13-01", "2025-12-16T25:00:00Z", "2025-12-16T10:11:12.Z", "12/16/2025", "2025-12-16X10:11Z"] {
            assert_eq!(parse_js_date(s), None, "{s}");
        }
    }

    #[test]
    fn iso_shape() {
        let s = now_iso();
        assert_eq!(s.len(), 24);
        assert!(s.ends_with('Z') && &s[10..11] == "T" && &s[19..20] == ".");
        assert_eq!(iso_from_millis(1_765_879_872_345), "2025-12-16T10:11:12.345Z");
        assert_eq!(iso_from_millis(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(parse_js_date(&s).unwrap().timestamp_millis() / 1000, now_millis() / 1000);
    }

    #[test]
    fn non_ascii_offset_is_none() {
        assert_eq!(parse_js_date("2025-12-16T10:00+1\u{20AC}"), None);
        assert_eq!(parse_js_date("2025-12-16T10:00+\u{20AC}1"), None);
    }
}
