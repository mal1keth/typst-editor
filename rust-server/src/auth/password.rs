//! bcrypt passwords, compatible with bcryptjs both ways.

use crate::error::AppError;
use crate::http::json::js_len;

const COST: u32 = 12;

pub async fn hash_password(pw: &str) -> Result<String, AppError> {
    let pw = pw.to_owned();
    tokio::task::spawn_blocking(move || bcrypt::hash(pw, COST))
        .await
        .map_err(AppError::internal)?
        .map_err(AppError::internal)
}

/// True only for a matching hash (`$2a$`, `$2b$` or `$2y$`); any error is false.
pub async fn verify_password(pw: &str, hash: &str) -> bool {
    let (pw, hash) = (pw.to_owned(), hash.to_owned());
    tokio::task::spawn_blocking(move || bcrypt::verify(pw, &hash).unwrap_or(false))
        .await
        .unwrap_or(false)
}

/// Lengths count UTF-16 code units, like JS `String.length`.
pub fn validate_password_strength(pw: &str) -> Option<&'static str> {
    let n = js_len(pw);
    if n < 8 {
        return Some("Password must be at least 8 characters");
    }
    if n > 128 {
        return Some("Password must be at most 128 characters");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    // Generated with apps/server/node_modules/bcryptjs at cost 4 (the $2a$ one rewritten from $2b$).
    const A: &str = "$2a$04$4eI/u98ijvK/BBHnnhxxu.Dpb2uVnb8U1RVmvm6JAEk1ARrSKIw96";
    const B: &str = "$2b$04$FU8zr/7rePWwng8oAg7B1umKpV.QkeKRIBpsTkqMwOErImbaTYQRi";

    #[tokio::test]
    async fn verifies_bcryptjs_hashes() {
        assert!(verify_password("hunter22!", A).await);
        assert!(!verify_password("hunter22?", A).await);
        assert!(verify_password("pässwörd", B).await);
        assert!(!verify_password("x", "not a hash").await);
        assert!(!verify_password("x", "").await);
    }

    #[tokio::test]
    async fn our_hash_is_2b_cost_12_and_verifies() {
        let h = hash_password("correct horse").await.unwrap();
        assert!(h.starts_with("$2b$12$"), "{h}");
        assert_eq!(h.len(), 60);
        assert!(verify_password("correct horse", &h).await);
        assert!(!verify_password("wrong", &h).await);
        // bcryptjs accepts $2b$ hashes of this shape (checked once by hand with bcryptjs.compare).
    }

    #[test]
    fn strength_counts_utf16_units() {
        assert_eq!(validate_password_strength("1234567"), Some("Password must be at least 8 characters"));
        assert_eq!(validate_password_strength("12345678"), None);
        // 4 astral chars = 8 UTF-16 units (but 4 code points).
        assert_eq!(validate_password_strength("😀😀😀😀"), None);
        assert!(validate_password_strength("😀😀😀").is_some());
        assert_eq!(validate_password_strength(&"a".repeat(128)), None);
        assert_eq!(validate_password_strength(&"a".repeat(129)), Some("Password must be at most 128 characters"));
        // 65 astral chars = 130 units > 128.
        assert!(validate_password_strength(&"😀".repeat(65)).is_some());
        assert_eq!(validate_password_strength(&"😀".repeat(64)), None);
    }
}
