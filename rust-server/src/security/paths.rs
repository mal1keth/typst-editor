//! The single path/ID validation helper (lib/storage.ts:20-79). Input is never rewritten.

use std::path::{Component, Path, PathBuf};

use crate::error::AppError;

pub const MAX_PROJECT_ID_LENGTH: usize = 64;

/// nanoid alphabet, 1..=64 characters.
pub fn is_valid_project_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_PROJECT_ID_LENGTH
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Non-empty, no NUL, not absolute (leading / or \, or a drive prefix), no ".." segment
/// (split on both / and \).
pub fn assert_safe_relative_path(p: &str) -> Result<(), AppError> {
    if p.is_empty() || p.contains('\0') {
        return Err(AppError::invalid_path());
    }
    let b = p.as_bytes();
    if b[0] == b'/' || b[0] == b'\\' || (b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':') {
        return Err(AppError::invalid_path());
    }
    if p.split(['/', '\\']).any(|seg| seg == "..") {
        return Err(AppError::invalid_path());
    }
    Ok(())
}

/// Project directory, or the file path strictly inside it.
pub fn resolve_project_path(
    projects_dir: &Path,
    project_id: &str,
    file_path: Option<&str>,
) -> Result<PathBuf, AppError> {
    if !is_valid_project_id(project_id) {
        return Err(AppError::invalid_path());
    }
    let project_dir = projects_dir.join(project_id);
    let Some(file_path) = file_path else {
        return Ok(project_dir);
    };
    assert_safe_relative_path(file_path)?;
    // Lexical resolution as path.resolve does: drop "." and empty segments.
    let mut full = project_dir;
    let mut any = false;
    for comp in Path::new(file_path).components() {
        match comp {
            Component::Normal(seg) => {
                full.push(seg);
                any = true;
            }
            Component::CurDir => {}
            _ => return Err(AppError::invalid_path()),
        }
    }
    if !any {
        return Err(AppError::invalid_path());
    }
    Ok(full)
}

/// Strict one-pass percent decoder (D-027): '%' needs two hex digits, the result must be
/// UTF-8, '+' stays '+'.
pub fn decode_path_tail(raw: &str) -> Result<String, AppError> {
    let b = raw.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = |c: Option<&u8>| c.and_then(|c| (*c as char).to_digit(16));
            match (hex(b.get(i + 1)), hex(b.get(i + 2))) {
                (Some(h), Some(l)) => out.push((h * 16 + l) as u8),
                _ => return Err(AppError::invalid_path()),
            }
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| AppError::invalid_path())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_ids() {
        for ok in ["abc", "_-", "A1_b-2"] {
            assert!(is_valid_project_id(ok));
        }
        assert!(is_valid_project_id(&"x".repeat(64)));
        assert!(!is_valid_project_id(&"x".repeat(65)));
        for bad in ["../x", "a/b", "", "..", "abc%2F", ".", "a\\b", "a b", "a\0b"] {
            assert!(!is_valid_project_id(bad), "{bad:?}");
        }
    }

    #[test]
    fn safe_paths() {
        for ok in ["main.typ", "a/b.typ", "notes..old.typ", "a\\b", ".hidden", "a/./b"] {
            assert!(assert_safe_relative_path(ok).is_ok(), "{ok}");
        }
        for bad in ["", "/a", "\\a", "C:foo", "c:\\x", "../x", "a/../b", "a\\..\\b", "a\0b", ".."] {
            assert!(assert_safe_relative_path(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn resolve() {
        let root = Path::new("/data/projects");
        assert_eq!(resolve_project_path(root, "p1", None).unwrap(), root.join("p1"));
        assert_eq!(
            resolve_project_path(root, "p1", Some("notes..old.typ")).unwrap(),
            root.join("p1/notes..old.typ")
        );
        assert_eq!(resolve_project_path(root, "p1", Some("a//./b")).unwrap(), root.join("p1/a/b"));
        for fp in [".", "./", "", "../x", "/etc/passwd"] {
            assert!(resolve_project_path(root, "p1", Some(fp)).is_err(), "{fp:?}");
        }
        assert!(resolve_project_path(root, "..", None).is_err());
    }

    #[test]
    fn decode_tail() {
        for bad in ["bad%E0%A4%A.typ", "%zz.typ", "50%.typ", "%4"] {
            assert!(decode_path_tail(bad).is_err(), "{bad}");
        }
        assert_eq!(decode_path_tail("a%2Fb").unwrap(), "a/b");
        assert_eq!(decode_path_tail("50%25.typ").unwrap(), "50%.typ");
        assert_eq!(decode_path_tail("a+b%C3%A9").unwrap(), "a+bé");
        let d = decode_path_tail("%2e%2e%2Fx").unwrap();
        assert_eq!(d, "../x");
        assert!(assert_safe_relative_path(&d).is_err());
    }
}
